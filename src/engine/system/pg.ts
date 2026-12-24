import { cpus } from "node:os";
import type { ColumnInfo } from "../../catalog/objects.ts";
import type { DataType } from "../../types/data-type.ts";
import { DataType as T } from "../../types/data-type.ts";
import type { Value } from "../../types/value.ts";
import type { Session } from "../session.ts";
import {
	columnsOf,
	type Fields,
	isStored,
	keyColumns,
	objectsOf,
	ofKind,
	relationsOf,
	rowsOf,
	schemaId,
	systemRelations,
	TABLES_ID,
	typeName,
	userId,
} from "./table.ts";

/** Types with their arrays, by oid. */
function types(): { type: DataType; name: string; input: string; elem: number; array: number }[] {
	const base = [
		T.boolean,
		T.bytea,
		T.int8,
		T.int2,
		T.int4,
		T.float4,
		T.float8,
		T.varchar,
		T.date,
		T.time,
		T.timestamp,
		T.timestamptz,
		T.interval,
		T.int256,
		T.numeric,
		T.jsonb,
		T.variant,
	];
	const INPUT: Record<string, string> = {
		boolean: "boolin",
		date: "date_in",
		time: "time_in",
		timestamp: "timestamp_in",
		timestamptz: "timestamptz_in",
		interval: "interval_in",
		int256: "rw_int256_in",
		numeric: "numeric_in",
		jsonb: "jsonb_in",
		variant: "variant_in",
	};
	const out = base.flatMap((type) => {
		const name = type.kind === "boolean" ? "bool" : typeName(type);
		const array = T.list(type);
		const one = { type, name, input: INPUT[type.kind] ?? `${name}in`, elem: 0, array: type.kind === "int256" ? 0 : array.oid };
		return type.kind === "int256" ? [one] : [one, { type: array, name: `_${name}`, input: "array_in", elem: type.oid, array: 0 }];
	});
	return out.sort((a, b) => a.type.oid - b.type.oid);
}

rowsOf("pg_catalog.pg_type", (s) => {
	const pg = s.catalog.schema(s.database, "pg_catalog").id;
	const text = { oid: 25, typname: "text", typarray: 1009, typinput: "textin", typelem: 0 };
	const rows = types().map((t) => ({ oid: t.type.oid, typname: t.name, typarray: t.array, typinput: t.input, typelem: t.elem }));
	rows.splice(
		rows.findIndex((r) => r.oid > 25),
		0,
		text,
	);
	return rows.map((r) => ({
		...r,
		typnotnull: false,
		typbasetype: 0,
		typtypmod: -1,
		typcollation: 0,
		typlen: 0,
		typnamespace: pg,
		typtype: "b",
		typdelim: ",",
		typrelid: 0,
	}));
});
rowsOf("rw_catalog.rw_types", () =>
	types().map((t) => ({ id: t.type.oid, name: t.name, input_oid: t.input, typelem: t.elem, typarray: t.array })),
);

/** From, to and context of the casts, as oids. */
const CASTS =
	"16 23 e;16 1043 a;21 23 i;21 20 i;21 700 i;21 701 i;21 1700 i;21 1043 a;21 1301 i;23 16 e;23 21 a;23 20 i;23 700 i;23 701 i;23 1700 i;23 1043 a;23 1301 i;20 21 a;20 23 a;20 700 i;20 701 i;20 1700 i;20 1043 a;20 1301 i;700 21 a;700 23 a;700 20 a;700 701 i;700 1700 a;700 1043 a;701 21 a;701 23 a;701 20 a;701 700 a;701 1700 a;701 1043 a;1700 21 a;1700 23 a;1700 20 a;1700 700 i;1700 701 i;1700 1043 a;1082 1043 a;1082 1114 i;1082 1184 i;1043 16 e;1043 21 e;1043 23 e;1043 20 e;1043 700 e;1043 701 e;1043 1700 e;1043 1082 e;1043 1083 e;1043 1114 e;1043 1184 e;1043 1186 e;1043 17 e;1043 3802 e;1043 1301 e;1083 1043 a;1083 1186 i;1114 1082 a;1114 1043 a;1114 1083 a;1114 1184 i;1184 1082 a;1184 1043 a;1184 1083 a;1184 1114 a;1186 1043 a;1186 1083 a;17 1043 a;3802 16 e;3802 21 e;3802 23 e;3802 20 e;3802 700 e;3802 701 e;3802 1700 e;3802 1043 a;1301 701 e;1301 1043 a";
rowsOf("pg_catalog.pg_cast", () =>
	CASTS.split(";").map((c, oid) => {
		const [from, to, context] = c.split(" ") as [string, string, string];
		return { oid, castsource: Number(from), casttarget: Number(to), castcontext: context };
	}),
);

const RELKIND: Record<string, string> = {
	table: "r",
	source: "x",
	"materialized view": "m",
	view: "v",
	index: "i",
	sink: "s",
	subscription: "u",
};

rowsOf("pg_catalog.pg_class", function* (s) {
	const rest = {
		relpersistence: "p",
		relpages: 0,
		relam: 0,
		reltablespace: 0,
		reloptions: [],
		relispartition: false,
		reltoastrelid: 0,
		reltuples: -1,
		relhasindex: false,
		relisshared: false,
		relchecks: 0,
		relhasrules: false,
		relhastriggers: false,
		relhassubclass: false,
		relrowsecurity: false,
		relforcerowsecurity: false,
		relispopulated: true,
		relreplident: "d",
		reloftype: 0,
		relfilenode: 0,
	};
	for (const o of relationsOf(s))
		yield {
			oid: o.id,
			relname: o.name,
			relnamespace: schemaId(s, o),
			relowner: userId(s, o.owner),
			relkind: RELKIND[o.kind]!,
			...rest,
			relhasindex: (o.kind === "table" && o.primaryKey.length > 0) || s.catalog.indexesOf(o.id).length > 0,
		};
	for (const t of systemRelations)
		yield {
			oid: t.id,
			relname: t.name,
			relnamespace: s.catalog.schema(s.database, t.schema).id,
			relowner: 1,
			relkind: t.view ? "v" : "r",
			...rest,
		};
});

/** Every column of every relation, with its position from 1. */
export function* everyColumn(s: Session): Generator<{
	relation: number;
	column: Pick<ColumnInfo, "name" | "type" | "hidden"> & Partial<ColumnInfo>;
	position: number;
	primary: boolean;
	distribution: boolean;
}> {
	for (const o of relationsOf(s)) {
		if (o.kind === "subscription") continue;
		const key = keyColumns(o);
		const distribution =
			o.kind === "index" ? key.slice(0, 1) : o.kind === "table" && o.primaryKey.length === 0 && o.rowId !== null ? [o.rowId] : key;
		for (const [i, column] of columnsOf(o).entries())
			yield { relation: o.id, column, position: i + 1, primary: key.includes(i), distribution: distribution.includes(i) };
	}
	for (const t of systemRelations)
		for (const [i, c] of t.columns.entries())
			if (!c.hidden) yield { relation: t.id, column: c, position: i + 1, primary: false, distribution: false };
}

rowsOf("pg_catalog.pg_attribute", function* (s) {
	for (const { relation, column, position } of everyColumn(s)) {
		if (column.hidden) continue;
		yield {
			attrelid: relation,
			attname: column.name,
			atttypid: column.type.oid,
			attndims: column.type.kind === "list" ? 1 : 0,
			attlen: column.type.size,
			attnum: position,
			attnotnull: column.notNull === true,
			atthasdef: column.defaultSql !== undefined,
			attisdropped: false,
			attidentity: "",
			attgenerated: column.generatedSql === undefined ? "" : "s",
			atttypmod: -1,
			attcollation: 0,
			attstorage: column.type.size < 0 ? "x" : "p",
			attstattarget: -1,
			attislocal: true,
			attinhcount: 0,
		};
	}
});
rowsOf("pg_catalog.pg_attrdef", function* (s) {
	for (const { relation, column, position } of everyColumn(s)) {
		const sql = column.defaultSql ?? column.generatedSql;
		if (sql !== undefined) yield { oid: relation * 1000 + position, adrelid: relation, adnum: position, adbin: sql };
	}
});

rowsOf("pg_catalog.pg_namespace", (s) =>
	schemas(s).map((x) => ({
		oid: x.id,
		nspname: x.name,
		nspowner: userId(s, x.owner),
		nspacl: s.catalog.access.list(x.id, "schema", x.owner),
	})),
);

export const schemas = (s: Session) => [...s.catalog.database(s.database).schemas.values()];

rowsOf("pg_catalog.pg_database", (s) =>
	[...s.catalog.databases.values()].map((d) => ({
		oid: d.id,
		datname: d.name,
		datdba: userId(s, d.owner),
		encoding: 6,
		datcollate: "C",
		datctype: "C",
		datistemplate: false,
		datallowconn: true,
		datconnlimit: -1,
		dattablespace: 1663,
		datacl: s.catalog.access.list(d.id, "database", d.owner),
	})),
);

rowsOf("pg_catalog.pg_index", function* (s) {
	const rest = {
		indoption: [],
		indclass: [],
		indisexclusion: false,
		indimmediate: true,
		indisclustered: false,
		indisvalid: true,
		indcheckxmin: false,
		indisready: true,
		indislive: true,
		indisreplident: false,
	};
	for (const o of ofKind(s, "index", "table")) {
		if (o.kind === "index") {
			const columns = o.tableColumns.map((c) => (c === null ? 0 : c + 1));
			yield {
				indexrelid: o.id,
				indrelid: o.table,
				indnatts: columns.length,
				indnkeyatts: o.keyCount,
				indisunique: false,
				indkey: columns,
				indisprimary: false,
				...rest,
			};
		} else if (o.primaryKey.length > 0) {
			yield {
				indexrelid: o.id,
				indrelid: o.id,
				indnatts: o.primaryKey.length,
				indnkeyatts: o.primaryKey.length,
				indisunique: true,
				indkey: o.primaryKey.map((c) => c + 1),
				indisprimary: true,
				...rest,
			};
		}
	}
});
rowsOf("pg_catalog.pg_indexes", function* (s) {
	for (const o of ofKind(s, "index", "table")) {
		if (o.kind === "index") yield { schemaname: o.schema, tablename: s.catalog.object(o.table).name, indexname: o.name, indexdef: o.sql };
		else if (o.primaryKey.length > 0) yield { schemaname: o.schema, tablename: o.name, indexname: `${o.name}_pkey`, indexdef: "" };
	}
});

/** Primary keys as constraints. */
export function* constraints(s: Session): Generator<{ relation: number; schema: string; name: string; columns: readonly number[] }> {
	for (const o of objectsOf(s)) if (isStored(o)) yield { relation: o.id, schema: o.schema, name: `${o.name}_pkey`, columns: keyColumns(o) };
}
rowsOf("pg_catalog.pg_constraint", function* (s) {
	for (const c of constraints(s)) {
		yield {
			oid: c.relation,
			conname: c.name,
			connamespace: s.catalog.schema(s.database, c.schema).id,
			contype: "p",
			condeferrable: false,
			condeferred: false,
			convalidated: true,
			conrelid: c.relation,
			contypid: 0,
			conindid: c.relation,
			conparentid: 0,
			confrelid: 0,
			confupdtype: " ",
			confdeltype: " ",
			confmatchtype: " ",
			conislocal: true,
			coninhcount: 0,
			connoinherit: true,
			conkey: c.columns.map((x) => x + 1),
		};
	}
});

/** Comments, with position 0 for those on the relation itself. */
export function* comments(s: Session): Generator<Fields> {
	for (const o of relationsOf(s)) {
		if (o.description !== undefined) yield { objoid: o.id, classoid: TABLES_ID, objsubid: 0, description: o.description };
		for (const [i, c] of columnsOf(o).entries())
			if (c.description !== undefined)
				yield { objoid: o.id, classoid: TABLES_ID, objsubid: c.hidden ? -1 : i + 1, description: c.description };
	}
}
rowsOf("pg_catalog.pg_description", comments);

rowsOf("pg_catalog.pg_matviews", (s) =>
	ofKind(s, "materialized view").map((o) => ({
		schemaname: o.schema,
		matviewname: o.name,
		matviewowner: userId(s, o.owner),
		hasindexes: s.catalog.indexesOf(o.id).length > 0,
		ispopulated: true,
		definition: o.sql,
	})),
);
rowsOf("pg_catalog.pg_views", (s) =>
	ofKind(s, "view").map((o) => ({ schemaname: o.schema, viewname: o.name, viewowner: o.owner, definition: o.sql })),
);
rowsOf("pg_catalog.pg_tables", function* (s) {
	for (const o of ofKind(s, "table")) yield { schemaname: o.schema, tablename: o.name, tableowner: o.owner };
	for (const t of systemRelations)
		if (t.schema === "pg_catalog" && !t.view) yield { schemaname: t.schema, tablename: t.name, tableowner: "root" };
});
rowsOf("pg_catalog.pg_stat_user_tables", (s) =>
	relationsOf(s).flatMap((o) =>
		o.kind === "view" || o.kind === "subscription" ? [] : [{ relid: o.id, schemaname: o.schema, relname: o.name }],
	),
);

const users = (s: Session) => [...s.catalog.users.values()];
/** Only superusers get to see passwords, which are stored as SCRAM verifiers. */
const secret = (s: Session, v: string | null): Value =>
	s.catalog.users.get(s.user)?.superuser === true ? v : v === null ? null : "********";
rowsOf("pg_catalog.pg_roles", (s) =>
	users(s).map((u) => ({
		oid: u.id,
		rolname: u.name,
		rolsuper: u.superuser,
		rolinherit: true,
		rolcreaterole: u.createUser,
		rolcreatedb: u.createDb,
		rolcanlogin: u.login,
		rolreplication: true,
		rolconnlimit: -1,
		rolbypassrls: true,
		rolpassword: "********",
	})),
);
rowsOf("pg_catalog.pg_user", (s) =>
	users(s).map((u) => ({ usesysid: u.id, usename: u.name, usecreatedb: u.createDb, usesuper: u.superuser, passwd: "********" })),
);
rowsOf("pg_catalog.pg_shadow", (s) =>
	users(s).map((u) => ({
		usename: u.name,
		usesysid: u.id,
		usecreatedb: u.createDb,
		usesuper: u.superuser,
		userepl: false,
		usebypassrls: false,
		passwd: secret(s, u.password),
	})),
);
rowsOf("rw_catalog.rw_users", (s) =>
	users(s).map((u) => ({
		id: u.id,
		name: u.name,
		is_super: u.superuser,
		create_db: u.createDb,
		create_user: u.createUser,
		can_login: u.login,
		is_admin: u.name === "rwadmin",
	})),
);
rowsOf("rw_catalog.rw_user_secrets", (s) => users(s).map((u) => ({ id: u.id, password: secret(s, u.password) })));

rowsOf("pg_catalog.pg_settings", (s) => [
	...s.settings.all().map((x) => ({ name: x.name, setting: x.value, short_desc: x.description, context: "user" })),
	...s.db.cluster.parameters
		.rows()
		.map(([name, setting, short_desc, mutable]) => ({ name, setting, short_desc, context: mutable === "t" ? "postmaster" : "internal" })),
]);
rowsOf("pg_catalog.pg_stat_activity", (s) =>
	[...s.db.sessions.values()].map((x) => ({
		pid: x.processId,
		datid: s.catalog.databases.get(x.database)?.id ?? null,
		datname: x.database,
		usesysid: userId(s, x.user),
		usename: x.user,
		application_name: x.settings.get("application_name"),
		client_addr: x.peer === "" ? null : x.peer,
	})),
);

export const coreCount = cpus().length;
