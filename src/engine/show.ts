import { notFound, searchPath } from "../catalog/catalog.ts";
import type { ColumnInfo, IndexObject, RelationObject, StoredRelation } from "../catalog/objects.ts";
import { notSupported, RisingWaveError, SqlState } from "../errors.ts";
import type { ShowTarget, Statement } from "../sql/ast.ts";
import { DataType, quoteIdent } from "../types/data-type.ts";
import type { Row } from "../types/value.ts";
import { loadedText } from "./cluster.ts";
import { rowsResult, type Session, type StatementResult } from "./session.ts";

const { varchar } = DataType;

const text = (...names: string[]) => names.map((name) => ({ name, type: varchar }));

function like(pattern: string | undefined): (name: string) => boolean {
	if (pattern === undefined) return () => true;
	const source = pattern
		.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
		.replaceAll("%", ".*")
		.replaceAll("_", ".");
	const re = new RegExp(`^${source}$`, "su");
	return (name) => re.test(name);
}

/** Columns, with the fields of a struct below it. */
function columnRows(columns: readonly ColumnInfo[]): Row[] {
	const out: Row[] = [];
	const add = (name: string, type: DataType, hidden: boolean, description: string | undefined) => {
		const base = type.kind === "list" ? type.elem! : type;
		const shown = base.kind === "struct" ? (type.kind === "list" ? "struct[]" : "struct") : String(type);
		out.push([name, shown, String(hidden), description ?? null]);
		if (type.kind === "list" && base.kind === "struct") add(`${name}[1]`, base, hidden, undefined);
		else if (base.kind === "struct") for (const f of base.fields!) add(`${name}.${quoteIdent(f.name)}`, f.type, hidden, undefined);
	};
	for (const c of columns) add(quoteIdent(c.name), c.type, c.hidden, c.description);
	return out;
}

const keyNames = (o: StoredRelation, columns: readonly number[]): string => columns.map((c) => o.columns[c]!.name).join(", ");

/** The parts of an index as SHOW INDEXES lists them. */
function indexParts(index: IndexObject): { key: string; include: string; distributed: string } {
	const shown = index.key.filter((k) => !index.columns[k.column]!.hidden);
	const key = shown.map((k) => `${index.columns[k.column]!.name} ${k.desc ? "DESC" : "ASC"}`);
	const include = index.columns.filter((c, i) => !c.hidden && !shown.some((k) => k.column === i)).map((c) => c.name);
	return { key: key.join(", "), include: include.join(", "), distributed: index.columns[index.key[0]!.column]!.name };
}

function showObjects(session: Session, target: ShowTarget, matches: (name: string) => boolean): StatementResult {
	const tag = "SHOW_COMMAND";
	const { catalog } = session;
	const db = catalog.database(session.database);
	const schema = "schema" in target ? target.schema : undefined;
	if (schema !== undefined) catalog.schema(db.name, schema);
	const visible = schema === undefined ? searchPath(session) : [schema];
	const objects = [...catalog.objects.values()]
		.filter((o) => o.database === db.name && visible.includes(o.schema) && matches(o.name) && catalog.shows(session.user, o))
		.sort((a, b) => a.id - b.id);
	const named = (o: { schema: string; name: string }) => `${o.schema}.${o.name}`;
	const list = (kind: string) =>
		rowsResult(
			text("Name"),
			objects.filter((o) => o.kind === kind).map((o): Row => [named(o)]),
			tag,
		);
	switch (target.what) {
		case "tables":
			return list("table");
		case "sources":
			// Also the tables that a connector feeds.
			return rowsResult(
				text("Name"),
				objects.filter((o) => o.kind === "source" || (o.kind === "table" && o.connector !== undefined)).map((o): Row => [named(o)]),
				tag,
			);
		case "views":
			return list("view");
		case "materialized views":
			return list("materialized view");
		case "sinks":
			return list("sink");
		case "secrets":
			return list("secret");
		case "indexes":
			return list("index");
		case "internal tables":
			return rowsResult(text("Name"), [], tag);
		case "subscriptions":
			return rowsResult(
				[...text("Name"), { name: "Retention Seconds", type: DataType.int8 }],
				objects.flatMap((o): Row[] => (o.kind === "subscription" ? [[named(o), BigInt(o.retentionSeconds)]] : [])),
				tag,
			);
		case "functions":
			return rowsResult(
				text("Name", "Arguments", "Return Type", "Language", "Link"),
				objects.flatMap((o): Row[] =>
					o.kind === "function" || o.kind === "aggregate"
						? [[named(o), o.args.map((a) => String(a.type)).join(", "), String(o.returns), o.language, null]]
						: [],
				),
				tag,
			);
		case "connections":
			return rowsResult(
				text("Name", "Type", "Properties"),
				objects.flatMap((o): Row[] =>
					o.kind === "connection"
						? [
								[
									named(o),
									String(o.options.type ?? ""),
									Object.entries(o.options)
										.map(([k, v]) => `${k} = ${typeof v === "string" ? v : "(secret)"}`)
										.join(", "),
								],
							]
						: [],
				),
				tag,
			);
		case "schemas":
			return rowsResult(
				text("Name"),
				[...db.schemas.keys()]
					.filter(matches)
					.sort()
					.map((n): Row => [n]),
				tag,
			);
		case "databases":
			return rowsResult(
				text("Name"),
				[...catalog.databases.keys()]
					.filter(matches)
					.sort()
					.map((n): Row => [n]),
				tag,
			);
		case "users":
			return rowsResult(
				text("Name"),
				[...catalog.users.keys()]
					.filter(matches)
					.sort()
					.map((n): Row => [n]),
				tag,
			);
		case "jobs":
			return rowsResult(
				[{ name: "Id", type: DataType.int8 }, ...text("Statement", "Create Type", "Progress")],
				session.db.creating().map((j): Row => [BigInt(j.id), j.sql, j.background ? "BACKGROUND" : "FOREGROUND", loadedText(j.parts)]),
				tag,
			);
		case "clusters":
			return rowsResult(text("Id", "Addr", "Type", "State"), [["1", "embedded", "WORKER_TYPE_COMPUTE_NODE", "RUNNING"]], tag);
		case "processlist":
			return rowsResult(
				text("Worker Id", "Id", "User", "Host", "Database", "Time", "Info"),
				[...session.db.sessions.values()].map(
					(s): Row => [
						"1",
						`1:${s.processId}`,
						s.user,
						s.peer,
						s.database,
						s.running === null ? null : `${Math.round(performance.now() - s.running.since)}ms`,
						s.running?.sql.replace(/;\s*$/, "") ?? null,
					],
				),
				tag,
			);
		case "cursors":
		case "subscription cursors": {
			const kind = target.what === "cursors" ? "query" : "subscription";
			const rows = [...session.db.sessions.values()].flatMap((s) =>
				s.cursorNames(kind).map((c): Row => ["1", String(s.processId), s.user, s.peer, s.database, c, null]),
			);
			return rowsResult(text("Worker Id", "Session Id", "User", "Host", "Database", "Cursor Name", "Info"), rows, tag);
		}
		case "columns":
		case "indexes from": {
			const o = describable(session, target.name);
			if (target.what === "columns")
				return rowsResult(
					text("Name", "Type", "Is Hidden", "Description"),
					columnRows(o.columns).filter((r) => matches(r[0] as string)),
					tag,
				);
			const rows = catalog.indexesOf(o.id).map((i): Row => {
				const { key, include, distributed } = indexParts(i);
				return [i.name, o.name, key, include, distributed];
			});
			return rowsResult(text("Name", "On", "Key", "Include", "Distributed By"), rows, tag);
		}
	}
}

type Describable = Exclude<RelationObject, { kind: "subscription" }>;

function describable(session: Session, name: readonly string[]): Describable {
	const o = session.catalog.findRelation([...name], session);
	if (o !== undefined && o.kind !== "subscription" && session.catalog.shows(session.user, o)) return o;
	const system = session.catalog.findSystemTable([...name], session);
	if (system !== undefined)
		return { kind: "view", name: system.name, columns: system.columns.filter((c) => !c.hidden) } as unknown as Describable;
	throw notFound("table or source", [...name]);
}

/** Runs SHOW and DESCRIBE. Null for other statements. */
export function showStatement(session: Session, s: Statement, describing = false): StatementResult | null {
	switch (s.kind) {
		case "show":
			return showObjects(session, s.target, like(s.like));
		case "describe": {
			if (s.fragments === true) throw notSupported("DESCRIBE FRAGMENTS", "A job here has no fragments. EXPLAIN shows how a query is run.");
			const o = describable(session, s.name);
			const rows = columnRows(o.columns);
			if (o.kind === "source")
				rows.push(["primary key", (o.rowId === null ? o.primaryKey : [o.rowId]).map((k) => o.columns[k]!.name).join(", "), null, null]);
			if ("key" in o) {
				rows.push(["primary key", o.key.map((k) => o.columns[k.column]!.name).join(", "), null, null]);
				rows.push(["distribution key", keyNames(o, o.streamKey.slice(0, 1)), null, null]);
				for (const i of session.catalog.indexesOf(o.id)) {
					const { key, include, distributed } = indexParts(i);
					rows.push([i.name, `index(${key})${include === "" ? "" : ` include(${include})`} distributed by(${distributed})`, null, null]);
				}
			}
			if (o.kind === "sink") {
				if (o.type === "upsert" && o.options.primary_key !== undefined)
					rows.push(["primary key", o.primaryKey.map((k) => o.columns[k]!.name).join(", "), null, null]);
				const key = o.options.primary_key === undefined ? o.streamKey.slice(0, 1) : o.primaryKey;
				if (key.length > 0) rows.push(["distribution key", key.map((k) => o.columns[k]!.name).join(", "), null, null]);
			}
			rows.push(["table description", o.name, null, ("description" in o ? o.description : undefined) ?? null]);
			return rowsResult(text("Name", "Type", "Is Hidden", "Description"), rows, "DESCRIBE");
		}
		case "showCreate": {
			const o =
				s.object === "connection" || s.object === "secret"
					? session.catalog.named(s.object, s.name, session)
					: session.catalog.findRelation(s.name, session);
			if (o === undefined || !session.catalog.shows(session.user, o)) {
				if (describing) return rowsResult(text("Name", "Create Sql"), [], "");
				throw notFound(s.object, s.name);
			}
			if (o.kind !== s.object) throw new RisingWaveError(SqlState.DatatypeMismatch, `"${s.name.join(".")}" is not a ${s.object}`);
			return rowsResult(text("Name", "Create Sql"), [[`${o.schema}.${o.name}`, o.sql]], "SHOW_COMMAND");
		}
		case "showVariable": {
			if (s.name === "all")
				return rowsResult(
					text("Name", "Setting", "Description"),
					session.settings.all().map((v): Row => [v.name, v.value, v.description]),
					"SHOW_VARIABLE",
				);
			if (s.name === "parameters")
				return rowsResult(text("Name", "Value", "Description", "Mutable"), session.db.cluster.parameters.rows() as Row[], "SHOW_VARIABLE");
			return rowsResult(text("Name"), [[session.settings.get(s.name)]], "SHOW_VARIABLE");
		}
		default:
			return null;
	}
}
