import { notFound } from "../catalog/catalog.ts";
import type { ColumnInfo, TableObject, Webhook } from "../catalog/objects.ts";
import { jsonRules } from "../connectors/decode.ts";
import { fieldOf, jsonReader, PLAIN_RULES, parseDocument } from "../connectors/json-decode.ts";
import { bindError, messageOf, RisingWaveError, SqlState, type SqlStateCode } from "../errors.ts";
import { compile, type EvalContext } from "../expr/compile.ts";
import type { Evaluator } from "../expr/expr.ts";
import type { BindSession } from "../plan/session.ts";
import type { CreateTable } from "../sql/ast.ts";
import { DataType } from "../types/data-type.ts";
import { type Json, toJson } from "../types/jsonb.ts";
import type { Row, Value } from "../types/value.ts";
import type { Database } from "./database.ts";
import { columnExpr } from "./definitions.ts";
import type { Session } from "./session.ts";

/** A request that is refused, with the status of the answer. */
export class WebhookError extends RisingWaveError {
	override readonly name = "WebhookError";
	readonly status: number;

	constructor(status: number, code: SqlStateCode, message: string, cause?: unknown) {
		super(code, message, cause === undefined ? {} : { cause });
		this.status = status;
	}
}

/** What VALIDATE can use: the headers, the secret, and the request as it came. */
function parts(secret: string | undefined, columns: readonly { readonly name: string; readonly type: DataType }[]): ColumnInfo[] {
	const single = columns.length === 1 && columns[0]!.type.kind === "jsonb";
	return [
		{ name: "headers", type: DataType.jsonb, hidden: false },
		...(secret === undefined ? [] : [{ name: secret, type: DataType.varchar, hidden: false }]),
		{ name: single ? columns[0]!.name : "payload", type: DataType.bytea, hidden: false },
	];
}

const yes = (v: unknown, otherwise: boolean) => (v === undefined ? otherwise : String(v).toLowerCase() === "true");

/** Checks the definition of a table that HTTP requests fill. Null for other tables. */
export function webhookOf(session: BindSession, stmt: CreateTable): Webhook | null {
	if (String(stmt.with.connector).toLowerCase() !== "webhook") {
		if (stmt.validate !== undefined)
			throw new RisingWaveError(SqlState.SyntaxError, "VALIDATE is only supported for tables created with webhook source");
		return null;
	}
	if (stmt.source) {
		throw new RisingWaveError(
			SqlState.SyntaxError,
			"Source with webhook connector is not supported. Please use the `CREATE TABLE ... WITH ...` statement instead.",
		);
	}
	if (stmt.format !== undefined) throw bindError("a table with webhook has no FORMAT ... ENCODE ...", "The requests hold JSON.");
	if (stmt.include.length > 0) throw bindError("INCLUDE cannot be used with a webhook");
	if (stmt.query !== undefined) throw bindError("a table with webhook cannot be created from a query");
	for (const c of stmt.columns) {
		if (c.generatedSql !== undefined) throw bindError("generated columns are not supported for webhook tables");
		if (c.defaultSql !== undefined) throw bindError("default values are not supported for webhook tables");
		if (c.notNull) throw bindError("only NULL column option is supported for webhook tables");
	}
	const { validate } = stmt;
	const made = { batched: yes(stmt.with.is_batched, false), wait: yes(stmt.with["webhook.wait_for_persistence"], true) };
	if (validate === undefined) return made;
	if (validate.expr.kind !== "func" || validate.expr.name.at(-1) !== "secure_compare")
		throw bindError("The signature verification function must be SECURE_COMPARE()");
	let secret: Webhook["secret"];
	if (validate.secret !== undefined) {
		const found = session.catalog.named("secret", validate.secret, session);
		if (found === undefined) throw notFound("secret", validate.secret);
		session.usedObjects.add(found.id);
		secret = { name: found.name, id: found.id };
	}
	const columns = stmt.columns.map((c) => ({ name: c.name, type: c.type! }));
	columnExpr(session, validate.sql, DataType.boolean, parts(secret?.name, columns), "VALIDATE");
	return { ...made, validateSql: validate.sql, ...(secret === undefined ? {} : { secret }) };
}

export interface WebhookRequest {
	readonly database: string;
	readonly schema: string;
	readonly table: string;
	/** Names in lower case. */
	readonly headers: Readonly<Record<string, string>>;
	readonly body: Uint8Array;
}

const OPTION = "x-rw-webhook-";
const JSON_OPTIONS: Readonly<Record<string, readonly string[]>> = {
	"timestamp.handling.mode": ["milli", "guess_number_unit"],
	"timestamptz.handling.mode": ["guess_number_unit", "micro", "milli", "utc_string", "utc_without_suffix"],
	"time.handling.mode": ["milli", "micro"],
	"bigint.unsigned.handling.mode": ["long", "precise"],
	handle_toast_columns: ["true", "false"],
};

/** Reads the options that a request has among its headers. */
function rulesOf(headers: WebhookRequest["headers"]) {
	const refuse = (message: string) => new WebhookError(400, SqlState.InvalidParameterValue, message);
	const format = headers[`${OPTION}format`] ?? "plain";
	if (format.toLowerCase() !== "plain") throw refuse(`unsupported webhook payload format \`${format}\``);
	const encode = headers[`${OPTION}encode`] ?? "json";
	if (encode.toLowerCase() !== "json") throw refuse(`unsupported webhook payload encoding \`${encode}\``);
	const options: Record<string, string> = {};
	for (const [name, allowed] of Object.entries(JSON_OPTIONS)) {
		const header = `${OPTION}json-${name.replace(/[._]/g, "-")}`;
		const v = headers[header];
		if (v === undefined) continue;
		if (!allowed.includes(v)) {
			const what = `unrecognized value \`${v}\` for \`${header}\``;
			throw refuse(name.startsWith("timestamptz") ? `invalid webhook JSON decoder option: ${what}` : what);
		}
		options[name] = v;
	}
	return jsonRules(options, PLAIN_RULES);
}

/** Splits a request into its rows. */
function* lines(body: Uint8Array): Generator<Uint8Array> {
	for (let from = 0; from < body.length; ) {
		const end = body.indexOf(10, from);
		const to = end === -1 ? body.length : end;
		if (to > from) yield body.subarray(from, to);
		from = to + 1;
	}
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

/** Puts what HTTP requests bring into the tables that they name. */
export class Webhooks {
	private readonly db: Database;
	private readonly context: EvalContext = { lenient: false, now: { value: 0n } };
	private readonly checks = new WeakMap<TableObject, Evaluator>();

	constructor(db: Database) {
		this.db = db;
	}

	/** Checks a request and adds its rows. Resolves once they are stored, unless the table does not wait. Returns how many there were. */
	async receive(request: WebhookRequest): Promise<number> {
		const { database, schema, table: name } = request;
		const { catalog } = this.db.cluster;
		const found = catalog.databases.has(database)
			? catalog.findRelation([database, schema, name], { database, searchPath: [], user: "root" })
			: undefined;
		if (found === undefined)
			throw new WebhookError(404, SqlState.UndefinedTable, `table or source not found: ${database}.${schema}.${name}`);
		if (found.kind !== "table" || found.webhook === undefined)
			throw new WebhookError(403, SqlState.WrongObjectType, `Table \`${name}\` is not backed by a webhook source`);
		const session = this.db.session({ user: "root", database, settings: { implicit_flush: String(found.webhook.wait) } });
		try {
			this.authenticate(session, found, request);
			const rows = this.rows(session, found, request);
			await session.store(found, rows);
			return rows.length;
		} finally {
			session.close();
		}
	}

	private authenticate(session: Session, table: TableObject, { headers, body }: WebhookRequest): void {
		const { validateSql, secret } = table.webhook!;
		if (validateSql === undefined) return;
		let check = this.checks.get(table);
		if (check === undefined) {
			const columns = parts(
				secret?.name,
				table.columns.filter((c) => !c.hidden),
			);
			check = compile(columnExpr(session, validateSql, DataType.boolean, columns, "VALIDATE"), this.context);
			this.checks.set(table, check);
		}
		let key: Value[] = [];
		if (secret !== undefined) {
			const found = this.db.cluster.catalog.object(secret.id);
			key = [found.kind === "secret" ? found.value : null];
		}
		this.context.now.value = BigInt(Date.now()) * 1000n;
		const valid = check([toJson({ ...headers }) as Value, ...key, body]);
		if (valid === null) throw new WebhookError(400, SqlState.InvalidParameterValue, "`SECURE_COMPARE()` failed");
		if (valid !== true) throw new WebhookError(401, SqlState.InvalidAuthorization, "Signature verification failed");
	}

	private rows(session: Session, table: TableObject, { headers, body }: WebhookRequest): Row[] {
		const filler = session.filler(table);
		const columns = filler.columns([]);
		const documents = table.webhook!.batched ? [...lines(body)] : [body];
		const whole = columns.length === 1 && columns[0]!.type.kind === "jsonb";
		const refuse = (error: unknown) =>
			new WebhookError(
				422,
				SqlState.InvalidTextRepresentation,
				`${whole ? "failed to parse request body" : "failed to decode webhook JSON payload"}: ${messageOf(error)}`,
				error,
			);
		const parse = (bytes: Uint8Array): Json => {
			try {
				return parseDocument(utf8.decode(bytes));
			} catch (error) {
				throw refuse(error);
			}
		};
		if (whole) {
			const { at } = columns[0]!;
			return documents.map((d) => {
				const row = filler.empty();
				row[at] = parse(d) as Value;
				return filler.complete(row, columns);
			});
		}
		const rules = rulesOf(headers);
		const fields = columns.map(({ at, type }) => ({
			at,
			name: table.columns[at]!.name,
			read: jsonReader(type, rules),
			key: table.primaryKey.includes(at),
		}));
		return documents.map((d) => {
			const document = parse(d);
			const row = filler.empty();
			for (const { name, at, read, key } of fields) {
				try {
					const v = fieldOf(document, name);
					if (v === undefined) throw new Error(`missing field "${name}"`);
					row[at] = read(v);
				} catch (error) {
					// As for other sources, a value that does not fit is NULL. A row without a key cannot be stored.
					if (key) throw refuse(error);
				}
			}
			return filler.complete(row, columns);
		});
	}
}
