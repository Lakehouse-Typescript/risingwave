import { parseActions } from "../catalog/access.ts";
import { FIRST_SYSTEM_ID, searchPath } from "../catalog/catalog.ts";
import type { CatalogObject } from "../catalog/objects.ts";
import { bindError, invalidParam, RisingWaveError, SqlState } from "../errors.ts";
import { Context } from "../expr/cast.ts";
import { type BoundExpr, type Call, isUntyped, literal } from "../expr/expr.ts";
import { castTo } from "../expr/infer.ts";
import type { Impl, ScalarFunction } from "../expr/registry.ts";
import type { PrivilegeAction } from "../sql/ast.ts";
import { parseName } from "../sql/names.ts";
import { parseType } from "../sql/parser.ts";
import { DataType, quoteIdent } from "../types/data-type.ts";
import type { Value } from "../types/value.ts";
import type { BindSession } from "./session.ts";

export const VERSION = "3.1.2";
export const VERSION_TEXT = `PostgreSQL 13.14.0-RisingWave-${VERSION} (risingwave-typescript)`;

const { boolean, int4, int8, float8, varchar, timestamptz } = DataType;

const CACHE = new WeakMap<BindSession, Map<string, ScalarFunction>>();

/** A call of a function that is made for one session. */
function nativeCall(
	session: BindSession,
	name: string,
	ret: DataType,
	args: readonly BoundExpr[],
	impl: Impl,
	options: { strict?: boolean; volatile?: boolean } = {},
): Call {
	let cache = CACHE.get(session);
	if (cache === undefined) CACHE.set(session, (cache = new Map()));
	const key = `${name}/${args.length}`;
	let fn = cache.get(key);
	if (fn === undefined) {
		fn = {
			name,
			params: args.map((a) => a.type),
			variadic: false,
			ret,
			strict: options.strict ?? true,
			impl,
			fallible: true,
			...(options.volatile ? { volatile: true } : {}),
		};
		cache.set(key, fn);
	}
	return { kind: "call", type: ret, fn, args, zone: session.timeZone };
}

const nowMicros = (): bigint => BigInt(Date.now()) * 1000n;

/** Functions that can be written without parentheses. */
export const BARE_FUNCTIONS = new Set([
	"current_user",
	"current_role",
	"session_user",
	"user",
	"current_schema",
	"current_catalog",
	"current_timestamp",
	"current_database",
]);

type Handler = (session: BindSession, args: readonly BoundExpr[]) => BoundExpr;

const HANDLERS = new Map<string, Handler>();

function handle(names: string, handler: Handler): void {
	for (const n of names.split(" ")) HANDLERS.set(n, handler);
}

/** Registers a function with fixed argument types. A `?` marks arguments that can be left out. */
function native(
	names: string,
	params: readonly DataType[],
	optional: number,
	ret: DataType,
	impl: (s: BindSession) => Impl,
	options: { strict?: boolean; volatile?: boolean } = {},
): void {
	for (const name of names.split(" ")) {
		handle(name, (session, args) => {
			if (args.length > params.length || args.length < params.length - optional) {
				const given = args.map((a) => (isUntyped(a) ? "unknown" : String(a.type))).join(", ");
				throw new RisingWaveError(SqlState.UndefinedFunction, `function ${name}(${given}) does not exist`);
			}
			const cast = args.map((a, i) => (params[i]!.kind === "unknown" ? a : castTo(a, params[i]!, Context.Implicit, session.timeZone)));
			return nativeCall(session, name, ret, cast, impl(session), options);
		});
	}
}
const constant = (names: string, params: readonly DataType[], optional: number, ret: DataType, value: Value) =>
	native(names, params, optional, ret, () => () => value, { strict: false });

handle("version", () => literal(varchar, VERSION_TEXT));
handle("rw_cluster_id", (s) => literal(varchar, s.clusterId));
handle("rw_license", () => literal(varchar, "Apache-2.0"));
handle("current_user current_role session_user user", (s) => literal(varchar, s.user));
handle("current_catalog current_database", (s) => literal(varchar, s.database));
handle("current_schema", (s) => {
	const db = s.catalog.database(s.database);
	return literal(varchar, searchPath(s).find((n) => db.schemas.has(n)) ?? null);
});
handle("current_schemas", (s, args) => {
	if (args.length !== 1 || args[0]!.kind !== "literal") throw bindError("current_schemas takes one constant argument");
	if (args[0]!.value === null) return literal(DataType.list(varchar), null);
	const implicit = args[0]!.value === true || args[0]!.value === "true";
	const db = s.catalog.database(s.database);
	const path = searchPath(s).filter((n) => db.schemas.has(n));
	return literal(DataType.list(varchar), implicit ? ["pg_catalog", "rw_catalog", ...path] : path);
});
handle("pg_typeof", (_, args) => {
	if (args.length !== 1) throw bindError("pg_typeof takes 1 argument");
	return literal(varchar, isUntyped(args[0]!) ? "unknown" : String(args[0]!.type));
});
handle("current_setting", (s, args) => {
	const [name, missingOk] = args;
	if (name?.kind !== "literal" || typeof name.value !== "string") throw bindError("current_setting takes a constant name");
	try {
		return literal(varchar, s.setting(name.value));
	} catch (error) {
		if (missingOk?.kind === "literal" && missingOk.value === true) return literal(varchar, null);
		throw error;
	}
});
handle("set_config", (s, args) => {
	const [name, value, local] = args;
	if (args.length !== 3 || name!.kind !== "literal" || value!.kind !== "literal" || local!.kind !== "literal") {
		throw bindError("set_config takes a constant name, value and is_local");
	}
	if (local!.value === true) throw new RisingWaveError(SqlState.FeatureNotSupported, "`is_local = true` is not supported");
	return literal(varchar, s.setSetting(name!.value as string, value!.value as string));
});

native("proctime clock_timestamp", [], 0, timestamptz, () => () => nowMicros(), { volatile: true });
native("random", [], 0, float8, () => () => Math.random(), { volatile: true });
native("pg_postmaster_start_time", [], 0, timestamptz, (s) => () => s.startedAt);
native("pg_backend_pid", [], 0, int4, (s) => () => s.processId);
native("pg_cancel_backend pg_terminate_backend", [int4], 0, boolean, (s) => (pid: number) => s.cancel(pid), { volatile: true });
const sleeping = (s: BindSession, seconds: number): null => {
	s.sleep(seconds);
	return null;
};
native("pg_sleep", [float8], 0, DataType.int4, (s) => (seconds: number) => sleeping(s, seconds), { volatile: true });
native("pg_sleep_for", [DataType.interval], 0, DataType.int4, (s) => (i: { total(): bigint }) => sleeping(s, Number(i.total()) / 1e6), {
	volatile: true,
});
/** Accepts an object id or a name. */
const objectArg = DataType.unknown;
constant("pg_is_in_recovery", [], 0, boolean, false);
constant("rw_recovery_status", [], 0, varchar, "RUNNING");
constant("pg_type_is_visible pg_function_is_visible pg_opclass_is_visible pg_operator_is_visible", [int4], 0, boolean, true);
constant("pg_get_constraintdef pg_get_partkeydef pg_get_ruledef pg_get_triggerdef", [int4, boolean], 1, varchar, null);
// The catalog holds expressions as text.
native("pg_get_expr", [varchar, int4, boolean], 1, varchar, () => (text: string | null) => text ?? "", { strict: false });
constant("pg_get_serial_sequence", [varchar, varchar], 0, varchar, null);
constant("pg_tablespace_location", [int4], 0, varchar, null);
constant("pg_stat_get_numscans", [int4], 0, int8, 0n);
constant("pg_my_temp_schema", [], 0, int4, 0);
constant("pg_relation_is_publishable", [objectArg], 0, boolean, false);
constant("shobj_description", [int4, varchar], 0, varchar, "");
native("pg_encoding_to_char", [int4], 0, varchar, () => (n: number) => (n === 6 ? "UTF8" : ""));
constant("pg_char_to_encoding", [varchar], 0, int4, 6);

/** An object from its id, or from its name as in `'t'::regclass`. */
function target(s: BindSession, v: Value): CatalogObject | undefined {
	if (typeof v === "number" || typeof v === "bigint") return s.catalog.objects.get(Number(v));
	const text = v as string;
	if (/^\d+$/.test(text)) return s.catalog.objects.get(Number(text));
	const path = parseName(text);
	const found = s.catalog.findRelation(path, s);
	if (found === undefined) throw new RisingWaveError(SqlState.UndefinedTable, `relation "${text}" does not exist`);
	return found;
}
native("pg_get_userbyid", [int4], 0, varchar, (s) => (id: number) => [...s.catalog.users.values()].find((u) => u.id === id)?.name ?? null);
native("pg_table_is_visible", [int4], 0, boolean, (s) => (id: number) => {
	const o = s.catalog.objects.get(id);
	return o === undefined ? null : o.database === s.database && searchPath(s).includes(o.schema);
});
native("pg_get_viewdef", [objectArg, boolean], 1, varchar, (s) => (v: Value) => {
	const o = target(s, v);
	if (o?.kind !== "view" && o?.kind !== "materialized view")
		throw invalidParam("oid", `view or materialized view does not exist: ${String(v)}`);
	return o.sql.replace(/^.*?\bas\b\s*/is, "");
});
native("pg_get_indexdef", [objectArg, int4, boolean], 2, varchar, (s) => (v: Value, column = 0) => {
	const o = target(s, v);
	// The primary key has the id of its table.
	if (o?.kind === "table" && o.primaryKey.length > 0) {
		const names = o.primaryKey.map((c) => quoteIdent(o.columns[c]!.name));
		if (column !== 0) return names[column - 1] ?? "";
		return `CREATE UNIQUE INDEX ${quoteIdent(`${o.name}_pkey`)} ON ${quoteIdent(o.schema)}.${quoteIdent(o.name)} USING btree (${names.join(", ")})`;
	}
	if (o?.kind !== "index") throw invalidParam("oid", `index not found: ${String(v)}`);
	if (column === 0) return o.sql;
	const c = o.columns[column - 1];
	return c === undefined || c.hidden ? "" : (c.generatedSql ?? c.name);
});
native("pg_get_functiondef", [int4], 0, varchar, (s) => (id: number) => s.catalog.objects.get(id)?.sql ?? null);
native("pg_index_column_has_property", [int4, int4, varchar], 0, boolean, (s) => (id: number, column: number, property: string) => {
	const o = s.catalog.objects.get(id);
	const key = o?.kind === "index" ? o.key[column - 1] : undefined;
	if (key === undefined) return null;
	const known: Record<string, boolean> = {
		asc: !key.desc,
		desc: key.desc,
		nulls_first: key.nullsFirst,
		nulls_last: !key.nullsFirst,
		orderable: true,
		distance_orderable: false,
		returnable: true,
		search_array: false,
		search_nulls: true,
	};
	return known[property.toLowerCase()] ?? null;
});
native("pg_table_size pg_total_relation_size", [objectArg], 0, int8, (s) => (v: Value) => s.relationSize(target(s, v)!.id));
native("pg_relation_size", [objectArg, varchar], 1, int8, (s) => (v: Value, fork = "main") => {
	if (!["main", "fsm", "vm", "init"].includes(fork)) throw invalidParam("fork", `invalid fork name: ${fork}`);
	return fork === "main" ? s.relationSize(target(s, v)!.id) : 0n;
});
native(
	"pg_indexes_size",
	[objectArg],
	0,
	int8,
	(s) => (v: Value) => s.catalog.indexesOf(target(s, v)!.id).reduce((n, i) => n + s.relationSize(i.id), 0n),
);
native("pg_size_pretty", [int8], 0, varchar, () => (bytes: bigint) => {
	const units = ["bytes", "kB", "MB", "GB", "TB", "PB"];
	let size = Number(bytes);
	let unit = 0;
	while (Math.abs(size) >= 10239.5 && unit < units.length - 1) {
		size /= 1024;
		unit++;
	}
	return `${Math.sign(size) * Math.round(Math.abs(size))} ${units[unit]}`;
});
native("obj_description", [int4, varchar], 1, varchar, (s) => (id: number) => s.catalog.objects.get(id)?.description ?? "");
native("col_description", [int4, int4], 0, varchar, (s) => (id: number, column: number) => {
	const o = s.catalog.objects.get(id);
	return o !== undefined && "columns" in o ? (o.columns[column - 1]?.description ?? "") : "";
});

interface Owned {
	readonly id: number;
	readonly name: string;
	readonly owner: string;
}

const byKey = <T extends Owned>(list: Iterable<T>, key: Value): T | undefined =>
	[...list].find((x) => x.name === key || x.id === Number(key));

/** `has_table_privilege` and its siblings. */
function privilege(
	kind: string,
	allowed: readonly PrivilegeAction[],
	find: (s: BindSession, v: Value) => Owned | "system" | undefined,
): void {
	const name = `has_${kind}_privilege`;
	handle(name, (s, args) => {
		if (args.length < 2 || args.length > 3) throw bindError(`${name} takes 2 or 3 arguments`);
		const [object, wanted] = args.slice(-2) as [BoundExpr, BoundExpr];
		const user =
			args.length === 3
				? castTo(args[0]!, args[0]!.type.isInteger() ? int4 : varchar, Context.Implicit, s.timeZone)
				: literal(varchar, s.user);
		const list = [
			user,
			object.type.isInteger() ? object : castTo(object, varchar, Context.Implicit, s.timeZone),
			castTo(wanted, varchar, Context.Implicit, s.timeZone),
		];
		return nativeCall(s, name, boolean, list, (who: Value, what: Value, asked: string) => {
			const known = [...s.catalog.users.values()].find((u) => u.id === who || u.name === who);
			if (known === undefined) throw invalidParam("user", `User ${String(who)} not found`);
			const actions = parseActions(asked);
			const wrong = actions.find((a) => !allowed.includes(a.action));
			if (wrong !== undefined) throw invalidParam("privilege", `unrecognized privilege type: "${wrong.action.toUpperCase()}"`);
			const on = find(s, what);
			// An index can be read like its table, and is changed by nobody.
			const index = kind === "table" || kind === "any_column" ? target(s, what) : undefined;
			if (index?.kind === "index" && actions.some((a) => a.action !== "select")) return s.catalog.owns(known.name, index);
			if (on === undefined) throw invalidParam(kind, `${kind} ${String(what)} not found`);
			return on === "system" || actions.every((a) => s.catalog.allows(known.name, on, a.action, a.option));
		});
	});
}
const relationOrSystem = (s: BindSession, v: Value): Owned | "system" | undefined => {
	const system = typeof v === "string" ? s.catalog.findSystemTable(parseName(v), s) !== undefined : Number(v) >= FIRST_SYSTEM_ID;
	if (system) return "system";
	const o = target(s, v);
	return o?.kind === "index" ? s.catalog.object(o.table) : o;
};
privilege("table", ["select", "insert", "update", "delete"], relationOrSystem);
privilege("any_column", ["select", "insert", "update"], relationOrSystem);
privilege("database", ["create", "connect"], (s, v) => byKey(s.catalog.databases.values(), v));
privilege("schema", ["create", "usage"], (s, v) => byKey(s.catalog.database(s.database).schemas.values(), v));
privilege("function", ["execute"], (s, v) => {
	if (typeof v !== "string") return s.catalog.objects.get(Number(v));
	const m = /^\s*([^(]+?)\s*(?:\((.*)\))?\s*$/s.exec(v);
	const types = m?.[2] === undefined || m[2].trim() === "" ? [] : m[2].split(",").map((t) => parseType(t));
	return m === null
		? undefined
		: s.catalog
				.functionsNamed(parseName(m[1]!), s)
				.find((f) => m[2] === undefined || (f.args.length === types.length && f.args.every((a, i) => a.type.equals(types[i]!))));
});

/** `'t'::regclass`: the id of an object. */
export function objectId(s: BindSession, kind: string, text: string): number {
	if (/^\d+$/.test(text)) return Number(text);
	const path = parseName(text);
	if (kind === "regproc") {
		const found = s.catalog.functionsNamed(path, s)[0];
		if (found !== undefined) return found.id;
		throw new RisingWaveError(SqlState.UndefinedFunction, `function "${text}" does not exist`);
	}
	const system = s.catalog.findRelation(path, s) === undefined ? s.catalog.findSystemTable(path, s) : undefined;
	return system?.id ?? target(s, text)!.id;
}

/** `::regclass` of a value that is known only when the query runs. */
export const objectIdCall = (s: BindSession, kind: string, arg: BoundExpr): BoundExpr =>
	nativeCall(s, kind, int4, [castTo(arg, varchar, Context.Implicit, s.timeZone)], (text: string) => objectId(s, kind, text));

/** Binds a function that depends on the session or on the catalog. */
export function systemFunction(session: BindSession, name: string, args: readonly BoundExpr[]): BoundExpr | undefined {
	const handler = HANDLERS.get(name);
	if (handler === undefined) return undefined;
	session.onlyOnce = true;
	return handler(session, args);
}

export function isSystemFunction(name: string): boolean {
	return HANDLERS.has(name);
}
