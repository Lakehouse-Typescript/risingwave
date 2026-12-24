import type { MaterializedViewObject, TableObject } from "./catalog/objects.ts";
import type { SinkConnector, SourceConnector } from "./connectors/connector.ts";
import type { Problem } from "./engine/cluster.ts";
import { Database } from "./engine/database.ts";
import type { FunctionBody } from "./engine/functions.ts";
import { fromJs, type JsOptions, toJs } from "./engine/js-values.ts";
import type { Argument, Notice, ResultColumn, Session, StatementResult } from "./engine/session.ts";
import type { Watch } from "./engine/watch.ts";
import { bindError, closed, notTooDeep, RisingWaveError, SqlState } from "./errors.ts";
import { checkOptions, type Known } from "./options.ts";
import type { Name, Statement } from "./sql/ast.ts";
import { parseExpr, parseSql } from "./sql/parser.ts";
import type { Row } from "./types/value.ts";

/** How values of SQL types come out as JavaScript values. */
export interface ValueOptions {
	/** `bigint` (default), or `number`, which throws for values that a number cannot hold exactly. */
	readonly int8?: "bigint" | "number";
	/** `decimal` for a {@link Decimal} (default), or `number`, which rounds. */
	readonly numeric?: "decimal" | "number";
	/** `date` for a Date (default), or `string`, which keeps the microseconds. */
	readonly timestamptz?: "date" | "string";
}

/** How a database is opened. */
export interface OpenOptions {
	/** Where the data is kept. Without it everything is in memory and gone after `close()`. */
	readonly dataDir?: string;
	/** Connectors of the program that `CREATE SOURCE ... WITH (connector = 'name')` can use. */
	readonly sources?: Readonly<Record<string, SourceConnector>>;
	/** Connectors of the program that `CREATE SINK ... WITH (connector = 'name')` can use. */
	readonly sinks?: Readonly<Record<string, SinkConnector>>;
	/** Functions of the program that `CREATE FUNCTION ... LANGUAGE typescript AS 'name'` can use. */
	readonly functions?: Readonly<Record<string, FunctionBody>>;
	/**
	 * Lets SQL read and write files: the directory it may use, or true for all files of this
	 * machine. Default false.
	 */
	readonly files?: string | boolean;
	/**
	 * Allows `CREATE FUNCTION ... LANGUAGE javascript` with the code in SQL. It runs with the rights
	 * of this process, so leave it off when others can send SQL. Default false.
	 */
	readonly javascript?: boolean;
	/** How often an epoch ends and materialized views show new data, in milliseconds. Default 1000. */
	readonly epochMs?: number;
	/** Settings that sessions start with, as `SET` takes them. */
	readonly settings?: Readonly<Record<string, string>>;
	/** How values come out. */
	readonly values?: ValueOptions;
	/** Told about trouble that no statement reports: a connector that fails, or a value it cannot read. */
	readonly onProblem?: (problem: Problem) => void;
	/** Told about the notices of statements, such as `relation "t" already exists, skipping`. */
	readonly onNotice?: (notice: Notice) => void;
}

/** What a connection has of its own. */
export interface ConnectOptions {
	/** Default `root`, who may do everything. */
	readonly user?: string;
	/** Default `dev`. */
	readonly database?: string;
	/** Settings to start with, as `SET` takes them. Added to those of the database. */
	readonly settings?: Readonly<Record<string, string>>;
	/** How values come out. Default: as for the database. */
	readonly values?: ValueOptions;
	/** Told about the notices of statements. Default: as for the database. */
	readonly onNotice?: (notice: Notice) => void;
}

/** Options for one or more statements. */
export interface StatementOptions {
	/** Stops the statement when it is aborted. */
	readonly signal?: AbortSignal;
}

/** Options for a statement whose rows are objects. */
export interface QueryOptions extends StatementOptions {
	/** `object`, or `array` as in `ArrayOptions`, which also keeps columns with the same name apart. */
	readonly rowMode?: "object";
}

/** Options for a statement whose rows are arrays, in the order of `columns`. */
export interface ArrayOptions extends StatementOptions {
	/** Gives each row as an array. */
	readonly rowMode: "array";
}

/** A column of a result. */
export interface Column {
	/** The name, which is the one after AS if there is one. */
	readonly name: string;
	/** The SQL type, such as `integer` or `struct<a integer>`. */
	readonly type: string;
}

const OPEN_OPTIONS: Known<OpenOptions> = {
	dataDir: true,
	sources: true,
	sinks: true,
	functions: true,
	files: true,
	javascript: true,
	epochMs: true,
	settings: true,
	values: true,
	onProblem: true,
	onNotice: true,
};
const STATEMENT_OPTIONS: Known<StatementOptions> = { signal: true };
const QUERY_OPTIONS: Known<QueryOptions> = { signal: true, rowMode: true };
const SUBSCRIBE_OPTIONS: Known<SubscribeOptions> = { snapshot: true, signal: true };
const CONNECT_OPTIONS: Known<ConnectOptions> = { user: true, database: true, settings: true, values: true, onNotice: true };

/** Any row, by column name. */
export type AnyRow = Record<string, unknown>;

/** An object of any type, also of an interface, that is not a list. */
export type RowObject = AnyRow | (object & { readonly [Symbol.iterator]?: never });

/** What a statement gives. */
export interface QueryResult<R = AnyRow> {
	/** The rows as objects. Of two columns with the same name, only the last is there: see `rowMode`. */
	readonly rows: R[];
	/** Empty for a statement that gives no rows. */
	readonly columns: readonly Column[];
	/** What the statement did, such as `INSERT 0 2`. */
	readonly command: string;
	/** Rows that were read or changed. */
	readonly rowCount: number;
}

/** How a table or a view is followed. */
export interface SubscribeOptions {
	/** Starts with the rows that are there now. Default true. */
	readonly snapshot?: boolean;
	/** Stops when it is aborted. */
	readonly signal?: AbortSignal;
}

/** A change to a row. */
export type Change<R = AnyRow> =
	| { readonly op: "insert"; readonly row: R }
	| { readonly op: "update"; readonly row: R; readonly before: R }
	/** `row` is the one that has gone. */
	| { readonly op: "delete"; readonly row: R };

/** The changes of an epoch, which belong together. For a slow reader, epochs are merged. */
export interface ChangeBatch<R = AnyRow> {
	/** Time of the epoch in microseconds since 1970. */
	readonly epoch: bigint;
	/** True for the rows that were there at the start. */
	readonly snapshot: boolean;
	/** At most one for each row. */
	readonly changes: Change<R>[];
}

const MAX_PARSED = 500;

/** Statements that have been parsed before. */
class Parsed {
	private readonly known = new Map<string, readonly Statement[]>();

	get(sql: string): readonly Statement[] {
		const found = this.known.get(sql);
		if (found !== undefined) {
			this.known.delete(sql);
			this.known.set(sql, found);
			return found;
		}
		const statements = parseSql(sql);
		if (sql.length < 10_000) this.known.set(sql, statements);
		if (this.known.size > MAX_PARSED) this.known.delete(this.known.keys().next().value!);
		return statements;
	}
}

/** Makes objects of rows. */
function reader<R>(columns: readonly ResultColumn[], options: ValueOptions, mode: "object" | "array" = "object"): (row: Row) => R {
	const read = columns.map((c) => ({ name: c.name, convert: toJs(c.type, { numeric: "decimal", ...options } as JsOptions) }));
	if (mode === "array") return (row) => read.map(({ convert }, i) => (row[i] === null ? null : convert(row[i]!))) as R;
	return (row) => {
		const out: AnyRow = {};
		for (let i = 0; i < read.length; i++) {
			const v = row[i]!;
			const { name, convert } = read[i]!;
			const value = v === null ? null : convert(v);
			// Setting this one would give the object another prototype.
			if (name === "__proto__") Object.defineProperty(out, name, { value, enumerable: true, writable: true, configurable: true });
			else out[name] = value;
		}
		return out as R;
	};
}

/** A controller in place of its signal would never stop anything. */
function checkSignal(signal: AbortSignal | undefined): void {
	if (signal !== undefined && typeof signal.throwIfAborted !== "function") throw new TypeError("signal has to be an AbortSignal");
}

function nameOf(text: string): Name {
	const e = parseExpr(text);
	if (e.kind !== "column") throw new RisingWaveError(SqlState.InvalidName, `"${text}" is not the name of a table`);
	return e.path;
}

/**
 * A session with settings of its own. Its statements run one after the other; use several
 * connections for statements that have to run at the same time.
 */
export class Connection implements AsyncDisposable {
	/** @internal */
	protected readonly session: Session;
	private readonly values: ValueOptions;
	private readonly parsed: Parsed;
	private tail: Promise<unknown> = Promise.resolve();
	private over = false;
	/** Streams that are being read. */
	private readonly streams = new Set<Session>();

	protected constructor(session: Session, values: ValueOptions, parsed: Parsed) {
		this.session = session;
		this.values = values;
		this.parsed = parsed;
	}

	/** @internal */
	protected static make(session: Session, values: ValueOptions, parsed: Parsed): Connection {
		return new Connection(session, values, parsed);
	}

	/** Runs something when the statements before it are done. */
	private async turn<T>(signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
		checkSignal(signal);
		const before = this.tail;
		const { promise, resolve } = Promise.withResolvers<void>();
		this.tail = promise;
		await before;
		const stop = () => this.session.interrupt();
		try {
			this.checkOpen();
			signal?.throwIfAborted();
			signal?.addEventListener("abort", stop, { once: true });
			return await run();
		} catch (error) {
			throw signal?.aborted ? signal.reason : notTooDeep(error);
		} finally {
			signal?.removeEventListener("abort", stop);
			resolve();
		}
	}

	private checkOpen(): void {
		if (this.session.db.cluster.closed) throw closed();
		if (this.over) throw closed("connection");
	}

	private args(statement: Statement, params: readonly unknown[]): Argument[] | undefined {
		const { params: types } = this.session.describe(statement);
		if (types.length !== params.length)
			throw new RisingWaveError(
				SqlState.SyntaxError,
				`wrong number of parameters: the statement has ${types.length}, and ${params.length} were given`,
			);
		return types.map((type, i) => {
			const v = params[i];
			return { type, value: v === null || v === undefined ? null : fromJs(type)(v) };
		});
	}

	private one(sql: string): Statement {
		const statements = this.parsed.get(sql);
		if (statements.length !== 1)
			throw new RisingWaveError(SqlState.SyntaxError, statements.length === 0 ? "there is no statement" : "query() runs one statement", {
				hint: "exec() runs several.",
			});
		return statements[0]!;
	}

	private async collect<R>(result: StatementResult, mode?: "object" | "array"): Promise<QueryResult<R>> {
		const { columns } = result;
		const rows: R[] = [];
		if (columns !== null) {
			const read = reader<R>(columns, this.values, mode);
			for await (const batch of result.batches) for (const row of batch) rows.push(read(row));
		}
		const count = /(\d+)$/.exec(result.tag);
		return {
			rows,
			columns: (columns ?? []).map((c) => ({ name: c.name, type: String(c.type) })),
			command: result.tag,
			rowCount: count === null ? rows.length : Number(count[1]),
		};
	}

	/**
	 * Runs one statement. `$1` in it stands for the first of `params`.
	 *
	 * ```ts
	 * const { rows } = await db.query<{ id: number }>("SELECT id FROM users WHERE name = $1", ["Ada"]);
	 * ```
	 */
	query<R extends readonly unknown[] = unknown[]>(sql: string, params: readonly unknown[], options: ArrayOptions): Promise<QueryResult<R>>;
	query<R = AnyRow>(sql: string, params?: readonly unknown[], options?: QueryOptions): Promise<QueryResult<R>>;
	query<R>(sql: string, params: readonly unknown[] = [], options: QueryOptions | ArrayOptions = {}): Promise<QueryResult<R>> {
		return this.turn(options.signal, async () => {
			checkOptions("query", options, QUERY_OPTIONS);
			const statement = this.one(sql);
			return this.collect<R>(await this.session.statement(statement, this.args(statement, params), sql), options.rowMode);
		});
	}

	/** Runs statements that are separated by `;` and stops at the first that fails. */
	exec(sql: string, options: StatementOptions = {}): Promise<QueryResult[]> {
		return this.turn(options.signal, async () => {
			checkOptions("exec", options, STATEMENT_OPTIONS);
			const out: QueryResult[] = [];
			for (const statement of this.parsed.get(sql)) out.push(await this.collect(await this.session.statement(statement, undefined, sql)));
			return out;
		});
	}

	/**
	 * Runs a query and gives its rows one by one, without holding all of them. The rows are those
	 * of the moment when it starts, and other statements can run meanwhile.
	 */
	stream<R extends readonly unknown[] = unknown[]>(
		sql: string,
		params: readonly unknown[],
		options: ArrayOptions,
	): AsyncGenerator<R, void, undefined>;
	stream<R = AnyRow>(sql: string, params?: readonly unknown[], options?: QueryOptions): AsyncGenerator<R, void, undefined>;
	async *stream<R>(
		sql: string,
		params: readonly unknown[] = [],
		options: QueryOptions | ArrayOptions = {},
	): AsyncGenerator<R, void, undefined> {
		checkOptions("stream", options, QUERY_OPTIONS);
		const { signal } = options;
		// A session of its own, so that the next statements do not have to wait for the end of the loop.
		let side: Session | null = null;
		const stop = () => side?.interrupt();
		try {
			const result = await this.turn(signal, () => {
				const statement = this.one(sql);
				const args = this.args(statement, params);
				side = this.session.fork();
				this.streams.add(side);
				return (statement.kind === "query" ? side : this.session).statement(statement, args, sql);
			});
			signal?.addEventListener("abort", stop, { once: true });
			if (result.columns === null) return;
			const read = reader<R>(result.columns, this.values, options.rowMode);
			for await (const batch of result.batches) {
				for (const row of batch) {
					yield read(row);
					signal?.throwIfAborted();
					this.checkOpen();
				}
			}
		} catch (error) {
			throw signal?.aborted ? signal.reason : notTooDeep(error);
		} finally {
			signal?.removeEventListener("abort", stop);
			if (side !== null) this.endStream(side);
		}
	}

	private endStream(side: Session): void {
		this.streams.delete(side);
		side.close();
	}

	/**
	 * Adds rows to a table, given by column name. Faster than INSERT for many rows. Columns that
	 * are left out get their default. Returns how many rows there were.
	 */
	insert(table: string, rows: Iterable<RowObject>): Promise<number>;
	/** Adds rows whose columns have to be those of a type. */
	insert<R extends object = never>(table: string, rows: Iterable<NoInfer<Partial<R>>>): Promise<number>;
	insert(table: string, rows: Iterable<object>): Promise<number> {
		if (typeof rows?.[Symbol.iterator] !== "function" || typeof rows === "string")
			return Promise.reject(new RisingWaveError(SqlState.InvalidParameterValue, "insert() takes a list of rows, such as [{ id: 1 }]"));
		return this.turn(undefined, () => this.session.insertObjects(nameOf(table), rows as Iterable<AnyRow>));
	}

	/**
	 * Follows a table or a materialized view: first the rows that are there, and then the changes
	 * of each epoch. It counts from this call, also when the loop starts later. Ends when the
	 * relation is dropped, when the database closes, or when the loop is left.
	 *
	 * ```ts
	 * for await (const { changes } of db.subscribe("totals")) {
	 *   for (const c of changes) console.log(c.op, c.row);
	 * }
	 * ```
	 */
	subscribe<R = AnyRow>(relation: string, options: SubscribeOptions = {}): AsyncGenerator<ChangeBatch<R>, void, undefined> {
		let watch: Watch | null = null;
		let failure: unknown;
		try {
			checkOptions("subscribe", options, SUBSCRIBE_OPTIONS);
			watch = this.watch(relation, options);
		} catch (error) {
			failure = error;
		}
		const { signal } = options;
		const stop = () => watch?.stop();
		const changes = async function* (this: Connection): AsyncGenerator<ChangeBatch<R>, void, undefined> {
			if (watch === null) throw failure;
			try {
				yield* this.changes<R>(watch, signal);
			} finally {
				signal?.removeEventListener("abort", stop);
				stop();
			}
		}.call(this);
		if (watch !== null) signal?.addEventListener("abort", stop, { once: true });
		// A loop that never started has no `finally` that could run.
		const end = changes.return.bind(changes);
		changes.return = (value) => {
			stop();
			return end(value);
		};
		return changes;
	}

	private watch(relation: string, { snapshot = true, signal }: SubscribeOptions): Watch {
		const { session } = this;
		checkSignal(signal);
		this.checkOpen();
		signal?.throwIfAborted();
		const found = session.catalog.findRelation(nameOf(relation), session);
		if (found === undefined) throw new RisingWaveError(SqlState.UndefinedTable, `relation "${relation}" does not exist`);
		if (found.kind !== "table" && found.kind !== "materialized view")
			throw bindError(`cannot follow the ${found.kind} "${relation}"`, "Create a materialized view of it.");
		session.catalog.require(session.user, found, found.kind, "select");
		return session.db.watch(found, snapshot);
	}

	private async *changes<R>(watch: Watch, signal: AbortSignal | undefined): AsyncGenerator<ChangeBatch<R>, void, undefined> {
		let shape: TableObject | MaterializedViewObject | null = null;
		let read: (row: Row) => R = () => ({}) as R;
		for (let batch = await watch.next(); batch !== null; batch = await watch.next()) {
			signal?.throwIfAborted();
			if (batch.relation !== shape) {
				shape = batch.relation;
				const shown = shape.columns.flatMap((c, i) => (c.hidden ? [] : [i]));
				const make = reader<R>(
					shown.map((i) => shape!.columns[i]!),
					this.values,
				);
				read = (row) => make(shown.map((i) => row[i]!));
			}
			const changes = batch.changes.map(({ before, after }): Change<R> => {
				if (after === null) return { op: "delete", row: read(before!) };
				return before === null ? { op: "insert", row: read(after) } : { op: "update", row: read(after), before: read(before) };
			});
			yield { epoch: batch.epoch, snapshot: batch.snapshot, changes };
			signal?.throwIfAborted();
		}
		signal?.throwIfAborted();
	}

	/** Waits until everything written so far can be read, and is on disk when there is a `dataDir`. */
	async flush(): Promise<void> {
		this.checkOpen();
		await this.session.db.cluster.flush();
	}

	/** Waits for the statements that run, and ends the connection. */
	async close(): Promise<void> {
		await this.tail;
		this.over = true;
		for (const s of this.streams) s.interrupt();
		this.session.close();
	}

	[Symbol.asyncDispose](): Promise<void> {
		return this.close();
	}
}

/**
 * A database in this process.
 *
 * ```ts
 * await using db = await RisingWave.open({ dataDir: "./data" });
 * ```
 */
export class RisingWave extends Connection {
	private readonly database: Database;
	private readonly options: OpenOptions;

	private constructor(database: Database, options: OpenOptions) {
		const { onNotice } = options;
		super(
			database.session({ settings: { implicit_flush: "true", ...options.settings }, ...(onNotice === undefined ? {} : { onNotice }) }),
			options.values ?? {},
			new Parsed(),
		);
		this.database = database;
		this.options = options;
	}

	/** Opens a database, and goes on with what is in its `dataDir`. */
	static async open(options: OpenOptions = {}): Promise<RisingWave> {
		checkOptions("open", options, OPEN_OPTIONS);
		const database = new Database({
			functions: { ...(options.javascript === undefined ? {} : { javascript: options.javascript }) },
			connectors: { ...(options.files === undefined ? {} : { files: options.files }) },
		});
		for (const [name, c] of Object.entries(options.sources ?? {})) database.connectors.addSource(name.toLowerCase(), c);
		for (const [name, c] of Object.entries(options.sinks ?? {})) database.connectors.addSink(name.toLowerCase(), c);
		for (const [name, f] of Object.entries(options.functions ?? {})) database.functions.host(name, f);
		database.cluster.onProblem = options.onProblem;
		await database.open(options.dataDir);
		try {
			if (options.epochMs !== undefined) database.cluster.parameters.set("barrier_interval_ms", String(options.epochMs));
			const db = new RisingWave(database, options);
			database.cluster.start();
			return db;
		} catch (error) {
			await database.close();
			throw error;
		}
	}

	/** Opens another connection, with settings and a user of its own. */
	connect(options: ConnectOptions = {}): Connection {
		checkOptions("connect", options, CONNECT_OPTIONS);
		const { user, database } = options;
		const { catalog, closed: over } = this.database.cluster;
		if (over) throw closed();
		if (user !== undefined && !catalog.users.has(user))
			throw new RisingWaveError(SqlState.InvalidAuthorization, `user "${user}" does not exist`);
		if (database !== undefined) catalog.database(database);
		const onNotice = options.onNotice ?? this.options.onNotice;
		const session = this.database.session({
			...(user === undefined ? {} : { user }),
			...(database === undefined ? {} : { database }),
			...(onNotice === undefined ? {} : { onNotice }),
			settings: { implicit_flush: "true", ...this.options.settings, ...options.settings },
		});
		return Connection.make(session, options.values ?? this.options.values ?? {}, new Parsed());
	}

	/** Trouble that no statement has reported, oldest first. */
	get problems(): readonly Problem[] {
		return this.database.cluster.problems;
	}

	/** The engine, for the server of this package. Not part of the public interface. @internal */
	get engine(): Database {
		return this.database;
	}

	/** Stores what has come in, stops the connectors and closes the files. */
	override async close(): Promise<void> {
		try {
			await super.close();
		} finally {
			await this.database.close();
		}
	}
}
