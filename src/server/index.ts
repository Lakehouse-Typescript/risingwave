import type { AddressInfo } from "node:net";
import type { SecureContextOptions } from "node:tls";
import {
	type AuthenticationConfig,
	type BoundParameter,
	createPostgresProtocolServer,
	PostgresError,
	type PostgresProtocolServer,
	parseScramVerifierString,
	type QueryDescription,
	type QueryResult,
	type QueryRow,
	type QueryRows,
	type ServerQueryResult,
	type SessionContext,
} from "postgres-protocol";
import { CopyIn, CopyOut } from "../engine/copy.ts";
import type { Database } from "../engine/database.ts";
import type { Argument, ResultColumn, Session, StatementResult } from "../engine/session.ts";
import { messageOf, RisingWaveError, SqlState } from "../errors.ts";
import { checkOptions, type Known } from "../options.ts";
import type { RisingWave } from "../risingwave.ts";
import type { Statement } from "../sql/ast.ts";
import { parseSql } from "../sql/parser.ts";
import type { DataType } from "../types/data-type.ts";
import type { Row, Value } from "../types/value.ts";
import { valueFromText, valueToText } from "../types/value.ts";
import { fromBinary, toBinary, typeOfOid } from "./binary.ts";

export {
	type ServeWebhooksOptions,
	serveWebhooks,
	type WebhookOptions,
	type WebhookServer,
	webhookHandler,
} from "./webhook.ts";

/** Where to listen, and who may connect. */
export interface ServeOptions {
	/** Default `127.0.0.1`, so that only programs on this machine can connect. */
	readonly host?: string;
	/** Default 4566, the port of RisingWave. 0 takes a free one. */
	readonly port?: number;
	/** Listens on a Unix socket instead of a port. */
	readonly socketPath?: string;
	/**
	 * `password` checks passwords (SCRAM-SHA-256) and refuses users without one. `trust` lets
	 * everybody in. Default: `password` as soon as a user has a password, and `trust` before
	 * that, which needs a `host` that only this machine can reach.
	 */
	readonly auth?: "password" | "trust";
	/** Certificate and key for TLS, as `tls.createSecureContext` takes them. */
	readonly tls?: SecureContextOptions;
	/** Refuses connections without TLS. */
	readonly requireTls?: boolean;
	/** Default 100. */
	readonly maxConnections?: number;
	/** Told about errors of connections. Failed statements are not among them. */
	readonly onError?: (error: Error) => void;
}

const SERVE_OPTIONS: Known<ServeOptions> = {
	host: true,
	port: true,
	socketPath: true,
	auth: true,
	tls: true,
	requireTls: true,
	maxConnections: true,
	onError: true,
};

/** A server that PostgreSQL clients can connect to. */
export interface Server extends AsyncDisposable {
	/** The address it listens on. */
	readonly host: string;
	/** The port it listens on, also when 0 was asked for. */
	readonly port: number;
	/** Such as `postgres://root@127.0.0.1:4566/dev`. */
	readonly url: string;
	/** Ends all connections. The database stays open. */
	close(): Promise<void>;
}

const VERSION = "13.14.0";
/** Rows of a result that are held to count them. */
const MAX_HELD = 1_000_000;
/** Connections above the limit that can still be told why they are refused. */
const UNKNOWN_CONNECTIONS = 20;
const LOCAL = /^(127\.\d+\.\d+\.\d+|::1|localhost)$/;

/** Errors reach the client with their SQLSTATE and hint. Others are ours, and tell no more than their message. */
function toWire(error: unknown): Error {
	if (error instanceof PostgresError) return error;
	const e = error as Error;
	if (!(e instanceof RisingWaveError)) return new PostgresError(`internal error: ${e.message}`, { code: SqlState.Internal });
	const { code, detail, hint } = e;
	// A message that shows the line needs no position, which would have clients show it again.
	const position = /^LINE \d+: /m.test(e.message) ? undefined : e.position;
	return new PostgresError(e.message, {
		code,
		...(detail === undefined ? {} : { detail }),
		...(hint === undefined ? {} : { hint }),
		...(position === undefined ? {} : { position }),
	});
}

/** A value whose text and binary forms are made when they are asked for. */
class Cell {
	private readonly type: DataType;
	private readonly value: Value;
	private readonly zone: string;
	private known: string | null = null;
	private bytes: Buffer | null = null;

	constructor(type: DataType, value: Value, zone: string) {
		this.type = type;
		this.value = value;
		this.zone = zone;
	}
	get text(): string {
		this.known ??= textOf(this.type, this.value, this.zone);
		return this.known;
	}
	get binary(): Buffer {
		this.bytes ??= toBinary(this.type, this.value, this.zone);
		return this.bytes;
	}
}

const textOf = (type: DataType, v: Value, zone: string): string => (type.kind === "boolean" ? (v ? "t" : "f") : valueToText(type, v, zone));
const describeColumns = (columns: readonly ResultColumn[]) =>
	columns.map((c) => ({ name: c.name, typeOid: c.type.oid, typeSize: c.type.size }));

const shapeOf = (columns: readonly ResultColumn[]) => JSON.stringify(columns.map((c) => [c.name, c.type.oid]));

/** One client. */
class Client {
	readonly session: Session;
	private readonly parsed = new Map<string, readonly Statement[]>();
	/** What clients were told about the columns of prepared statements. */
	private readonly described = new Map<string, string>();

	constructor(session: Session) {
		this.session = session;
	}

	private parse(sql: string): readonly Statement[] {
		let found = this.parsed.get(sql);
		if (found === undefined) {
			found = parseSql(sql);
			if (sql.length < 10_000) this.parsed.set(sql, found);
			if (this.parsed.size > 100) this.parsed.delete(this.parsed.keys().next().value!);
		}
		return found;
	}

	private one(sql: string): Statement | null {
		const statements = this.parse(sql);
		if (statements.length > 1) throw new RisingWaveError(SqlState.SyntaxError, "cannot insert multiple commands into a prepared statement");
		return statements[0] ?? null;
	}

	describe(sql: string, oids: readonly number[]): QueryDescription {
		const statement = this.one(sql);
		if (statement === null || statement.kind === "copyFrom" || statement.kind === "copyTo") return { parameterTypes: oids };
		const { params, columns } = this.session.describe(statement, oids.map(typeOfOid));
		if (columns !== null) {
			this.described.delete(sql);
			this.described.set(sql, shapeOf(columns));
			if (this.described.size > 1000) this.described.delete(this.described.keys().next().value!);
		}
		return { parameterTypes: params.map((t, i) => oids[i] || t.oid), ...(columns === null ? {} : { columns: describeColumns(columns) }) };
	}

	private args(statement: Statement, given: readonly BoundParameter[]): Argument[] | undefined {
		if (given.length === 0) return undefined;
		const { params } = this.session.describe(
			statement,
			given.map((p) => typeOfOid(p.typeOid)),
		);
		if (params.length !== given.length)
			throw new RisingWaveError(
				SqlState.SyntaxError,
				`wrong number of parameters: the statement has ${params.length}, and ${given.length} were given`,
			);
		return params.map((type, i) => {
			const { value, format } = given[i]!;
			return {
				type,
				value:
					value === null
						? null
						: format === 1
							? fromBinary(type, value)
							: valueFromText(type, value.toString("utf8"), this.session.timeZone),
			};
		});
	}

	private async *cells(result: StatementResult): AsyncGenerator<readonly (Cell | null)[]> {
		const types = result.columns!.map((c) => c.type);
		const zone = this.session.timeZone;
		for await (const batch of result.batches)
			for (const row of batch) yield row.map((v, i) => (v === null ? null : new Cell(types[i]!, v, zone)));
	}

	/**
	 * The result of a query in a simple message. Its tag, which has the number of rows, has to be
	 * known before the first row is sent, so the rows are read first unless there are very many.
	 */
	private async texts(result: StatementResult): Promise<{ rows: QueryRows; tag: string }> {
		const types = result.columns!.map((c) => c.type);
		const zone = this.session.timeZone;
		const text = (row: Row) => row.map((v, i) => (v === null ? null : textOf(types[i]!, v, zone)));
		const read: (readonly Row[])[] = [];
		const batches = result.batches[Symbol.asyncIterator]();
		let count = 0;
		let done = false;
		while (!done && count < MAX_HELD) {
			const next = await batches.next();
			if (next.done) done = true;
			else count += read.push(next.value) && next.value.length;
		}
		if (done && count < 10_000) return { rows: read.flatMap((batch) => batch.map(text)), tag: result.tag };
		const rows = (async function* () {
			try {
				for (const batch of read) for (const row of batch) yield text(row);
				for (let next = done ? null : await batches.next(); next !== null && !next.done; next = await batches.next())
					for (const row of next.value) yield text(row);
			} finally {
				await batches.return?.();
			}
		})();
		return { rows, tag: done ? result.tag : "SELECT" };
	}

	private transactionStatus(): "I" | "T" {
		// RisingWave says I in a transaction that may write. With T, portals live as long as clients expect.
		return this.session.begun ? "T" : "I";
	}

	private async run(statement: Statement, args: Argument[] | undefined, sql: string, extended: boolean): Promise<ServerQueryResult> {
		if (statement.kind === "copyFrom") {
			const copy = new CopyIn(this.session, statement);
			return {
				copy: "in",
				columnFormats: statement.columns.map(() => 0 as const),
				write: (chunk) => guard(() => copy.write(chunk)),
				finish: () => guarded(copy.finish()),
			};
		}
		const result = await this.session.statement(statement, args, sql);
		if (statement.kind === "copyTo") {
			const copy = new CopyOut(result, statement.options, this.session.timeZone);
			return {
				copy: "out",
				source: failing(copy.lines()),
				get commandTag() {
					return `COPY ${copy.rows}`;
				},
			};
		}
		if (result.columns === null) return { commandTag: result.tag, transactionStatus: this.transactionStatus() };
		if (!extended) {
			const { rows, tag } = await this.texts(result);
			return {
				columns: describeColumns(result.columns),
				rows: Array.isArray(rows) ? rows : failing(rows as AsyncIterable<QueryRow>),
				commandTag: tag,
				transactionStatus: this.transactionStatus(),
			};
		}
		// A table can have changed since. Drivers know this error, and prepare the statement again.
		if ((this.described.get(sql) ?? shapeOf(result.columns)) !== shapeOf(result.columns))
			throw new RisingWaveError(SqlState.FeatureNotSupported, "cached plan must not change result type");
		return {
			columns: describeColumns(result.columns),
			rows: failing(this.cells(result)),
			// Known when the last row has been read.
			get commandTag() {
				return result.tag;
			},
			transactionStatus: this.transactionStatus(),
		} as QueryResult;
	}

	async execute(
		mode: "simple" | "extended",
		sql: string,
		parameters: readonly BoundParameter[],
		signal: AbortSignal,
	): Promise<ServerQueryResult[]> {
		const stop = () => this.session.interrupt();
		signal.addEventListener("abort", stop, { once: true });
		if (mode === "extended") {
			const statement = this.one(sql);
			if (statement === null) return [];
			return [await this.run(statement, this.args(statement, parameters), sql, true)];
		}
		const out: ServerQueryResult[] = [];
		const statements = this.parse(sql);
		for (const [i, statement] of statements.entries()) {
			try {
				const result = await this.run(statement, undefined, sql, false);
				// The next statement may change what this one reads.
				out.push(
					i === statements.length - 1 || !("rows" in result) || result.rows === undefined
						? result
						: { ...result, rows: await all(result.rows) },
				);
			} catch (error) {
				if (out.length === 0) throw error;
				// The results before the failure reach the client first.
				out.push({ rows: rejected(error), commandTag: "" });
				break;
			}
		}
		return out;
	}
}

async function all<T>(rows: AsyncIterable<T> | readonly T[]): Promise<T[]> {
	const out: T[] = [];
	for await (const r of rows) out.push(r);
	return out;
}

/** Rows that end with an error before the first one. */
const rejected = (error: unknown): AsyncIterable<never> => ({
	[Symbol.asyncIterator]: () => ({ next: () => Promise.reject(toWire(error)) }),
});

async function* failing<T>(rows: AsyncIterable<T>): AsyncGenerator<T> {
	try {
		yield* rows;
	} catch (error) {
		throw toWire(error);
	}
}

function guard<T>(f: () => T): T {
	try {
		return f();
	} catch (error) {
		throw toWire(error);
	}
}

const guarded = <T>(work: Promise<T>): Promise<T> =>
	work.catch((error) => {
		throw toWire(error);
	});

/**
 * Lets PostgreSQL clients such as `psql` and `pg` use a database.
 *
 * ```ts
 * const server = await serve(db, { port: 4566 });
 * console.log(server.url);
 * ```
 */
export async function serve(db: RisingWave, options: ServeOptions = {}): Promise<Server> {
	checkOptions("serve", options, SERVE_OPTIONS);
	const { host = "127.0.0.1", port = 4566, socketPath, auth, tls, requireTls, maxConnections = 100, onError } = options;
	const engine: Database = db.engine;
	const { catalog } = engine.cluster;
	const withPassword = () => [...catalog.users.values()].some((u) => u.password !== null);
	if (auth === undefined && socketPath === undefined && !LOCAL.test(host) && !withPassword()) {
		throw new RisingWaveError(SqlState.InvalidAuthorization, `everybody who can reach ${host} could connect, as no user has a password`, {
			hint: "Give root a password with ALTER USER root WITH PASSWORD '...', or say auth: \"trust\" if that is what you want.",
		});
	}
	const checked: AuthenticationConfig = {
		mode: "scram-sha-256",
		getVerifier: ({ user }) => {
			const found = catalog.users.get(user);
			return found === undefined || found.password === null || !found.login ? null : parseScramVerifierString(found.password);
		},
	};
	const clients = new Map<number, Client>();
	const clientOf = (context: SessionContext) => clients.get(context.processId)!;

	const server: PostgresProtocolServer = createPostgresProtocolServer({
		...(socketPath === undefined ? { host, port } : { socketPath }),
		get authentication(): AuthenticationConfig {
			return (auth ?? (withPassword() ? "password" : "trust")) === "trust" ? { mode: "trust" } : checked;
		},
		...(tls === undefined ? {} : { tls }),
		...(requireTls === undefined ? {} : { requireTls }),
		// Those who have not logged in yet count here. Beyond this, connections are cut without a word.
		maxConnections: maxConnections + UNKNOWN_CONNECTIONS,
		serverVersion: VERSION,
		onConnect: (context) => {
			const { user, database, processId, startupParameters: p } = context;
			const fatal = (code: string, message: string) => new PostgresError(message, { code, severity: "FATAL" });
			if (clients.size >= maxConnections) throw fatal(SqlState.TooManyConnections, "sorry, too many clients already");
			const found = catalog.users.get(user);
			if (found === undefined) throw fatal(SqlState.InvalidAuthorization, `user "${user}" does not exist`);
			if (!found.login) throw fatal(SqlState.InvalidAuthorization, `user "${user}" is not allowed to log in`);
			if (!catalog.databases.has(database)) throw fatal(SqlState.InvalidCatalogName, `database "${database}" does not exist`);
			if (!catalog.allows(user, catalog.database(database), "connect"))
				throw fatal(SqlState.InsufficientPrivilege, `permission denied for database "${database}"`);
			const settings: Record<string, string> = {};
			for (const [k, v] of Object.entries(p))
				if (!["user", "database", "client_encoding", "replication", "options"].includes(k.toLowerCase())) settings[k] = v;
			for (const m of (p.options ?? "").matchAll(/(?:^|\s)(?:-c\s*|--)([\w.-]+)=((?:\\.|\S)*)/g))
				settings[m[1]!.replaceAll("-", "_")] = m[2]!.replaceAll(/\\(.)/g, "$1");
			let session: Session;
			try {
				session = engine.session({
					user,
					database,
					processId,
					settings,
					onNotice: (n) => void context.sendNotice(n.message, { severity: n.severity }).catch(() => {}),
				});
			} catch (error) {
				throw fatal(SqlState.InvalidParameterValue, messageOf(error));
			}
			clients.set(processId, new Client(session));
		},
		onClose: (context) => {
			const client = clients.get(context.processId);
			clients.delete(context.processId);
			client?.session.interrupt();
			client?.session.close();
		},
		describe: ({ query, parameterTypes, context }) => guard(() => clientOf(context).describe(query, parameterTypes)),
		execute: ({ input, context, signal }) => guarded(clientOf(context).execute(input.mode, input.query, input.parameters, signal)),
		onError: (error, context) => {
			// Failed statements have been reported to the client.
			if (context !== undefined && clients.has(context.processId) && error instanceof PostgresError) return;
			onError?.(error);
		},
	});
	const address = await server.listen();
	const close = async () => {
		for (const c of clients.values()) c.session.interrupt();
		await server.close();
	};
	const at = typeof address === "object" && address !== null ? (address as AddressInfo) : null;
	return {
		host: socketPath ?? host,
		port: at?.port ?? 0,
		url:
			at === null
				? `postgres:///dev?host=${encodeURIComponent(socketPath!)}&user=root`
				: `postgres://root@${host.includes(":") ? `[${host}]` : host}:${at.port}/dev`,
		close,
		[Symbol.asyncDispose]: close,
	};
}
