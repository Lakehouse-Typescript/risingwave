import type { CatalogObject } from "../../catalog/objects.ts";
import type { Session } from "../session.ts";
import { constraints, everyColumn, schemas } from "./pg.ts";
import { columnsOf, type Fields, relationsOf, rowsOf, systemRelations, typeName } from "./table.ts";

const TYPES: Record<string, string> = {
	table: "BASE TABLE",
	source: "SOURCE",
	"materialized view": "MATERIALIZED VIEW",
	view: "VIEW",
	index: "INDEX",
	sink: "SINK",
	subscription: "SUBSCRIPTION",
};

/** Names of the relations, by id. */
function names(s: Session): Map<number, { schema: string; name: string }> {
	const out = new Map<number, { schema: string; name: string }>();
	for (const o of [...relationsOf(s), ...systemRelations]) out.set(o.id, o);
	return out;
}

const place = (s: Session, o: { schema: string; name: string }): Fields => ({
	table_catalog: s.database,
	table_schema: o.schema,
	table_name: o.name,
});
const byName = (a: { schema: string; name: string }, b: { schema: string; name: string }) =>
	a.schema === b.schema ? (a.name < b.name ? -1 : 1) : a.schema < b.schema ? -1 : 1;

rowsOf("information_schema.tables", (s) => {
	const own = relationsOf(s).map((o) => ({
		schema: o.schema,
		name: o.name,
		table_type: TYPES[o.kind]!,
		is_insertable_into: o.kind === "table" ? "YES" : "NO",
	}));
	const system = systemRelations.map((t) => ({
		schema: t.schema,
		name: t.name,
		table_type: t.view ? "VIEW" : "SYSTEM TABLE",
		is_insertable_into: "NO",
	}));
	return [...own, ...system]
		.sort(byName)
		.map((t) => ({ ...place(s, t), table_type: t.table_type, is_insertable_into: t.is_insertable_into }));
});

rowsOf("information_schema.views", (s) =>
	relationsOf(s).flatMap((o: CatalogObject) => (o.kind === "view" ? [{ ...place(s, o), view_definition: o.sql }] : [])),
);

rowsOf("information_schema.columns", function* (s) {
	const known = names(s);
	for (const { relation, column, position } of everyColumn(s)) {
		if (column.hidden) continue;
		yield {
			...place(s, known.get(relation)!),
			column_name: column.name,
			ordinal_position: position,
			is_nullable: column.notNull === true ? "NO" : "YES",
			data_type: String(column.type),
			udt_catalog: s.database,
			udt_schema: "pg_catalog",
			udt_name: typeName(column.type),
			is_identity: "NO",
			is_generated: column.generatedSql === undefined ? "NEVER" : "ALWAYS",
			generation_expression: column.generatedSql ?? null,
		};
	}
});

rowsOf("information_schema.schemata", (s) =>
	schemas(s)
		.filter((x) => s.catalog.allows(s.user, x, "usage") && s.catalog.allows(s.user, x, "create"))
		.sort((a, b) => (a.name < b.name ? -1 : 1))
		.map((x) => ({ catalog_name: s.database, schema_name: x.name, schema_owner: x.owner })),
);

rowsOf("information_schema.table_constraints", function* (s) {
	const known = names(s);
	for (const c of constraints(s)) {
		yield {
			constraint_catalog: s.database,
			constraint_schema: c.schema,
			constraint_name: c.name,
			...place(s, known.get(c.relation)!),
			constraint_type: "PRIMARY KEY",
			is_deferrable: "NO",
			initially_deferred: "NO",
			enforced: "YES",
		};
	}
});

rowsOf("information_schema.key_column_usage", function* (s) {
	const known = names(s);
	for (const c of constraints(s)) {
		const columns = columnsOf(s.catalog.object(c.relation));
		for (const i of c.columns)
			yield {
				constraint_catalog: s.database,
				constraint_schema: c.schema,
				constraint_name: c.name,
				...place(s, known.get(c.relation)!),
				column_name: columns[i]!.name,
				ordinal_position: i + 1,
			};
	}
});
