import { FIRST_SYSTEM_ID } from "../../catalog/catalog.ts";
import type { CatalogObject, ColumnInfo, RelationObject, StoredRelation, SystemTable } from "../../catalog/objects.ts";
import { parseType } from "../../sql/parser.ts";
import type { DataType } from "../../types/data-type.ts";
import type { Row, Value } from "../../types/value.ts";
import type { Session } from "../session.ts";
import { HIDDEN_TABLES, SYSTEM_TABLES } from "./columns.ts";

/** A row by column name. Columns that are left out are NULL. */
export type Fields = Readonly<Record<string, Value>>;
export type Rows = (session: Session) => Iterable<Fields>;

export interface SystemRelation extends SystemTable {
	readonly id: number;
	/** RisingWave defines it as a view. */
	readonly view: boolean;
}

const makers = new Map<string, Rows>();

/** Tells how to compute the rows of a system table. Those without this are empty. */
export function rowsOf(name: string, rows: Rows): void {
	makers.set(name, rows);
}

const types = new Map<string, DataType>();
function typeNamed(name: string): DataType {
	const known = types.get(name) ?? parseType(name);
	types.set(name, known);
	return known;
}

/** The names and columns of a list of tables. */
const tablesIn = (text: string): [path: string, columns: string][] =>
	text
		.trim()
		.split("\n")
		.map((line) => line.split(": ") as [string, string]);

const columnsIn = (text: string | undefined, hidden: boolean): SystemTable["columns"] =>
	(text?.split(", ") ?? []).map((c) => {
		const at = c.lastIndexOf(" ");
		return { name: c.slice(0, at), type: typeNamed(c.slice(at + 1)), hidden };
	});

function systemRelation(id: number, path: string, view: boolean, columns: SystemTable["columns"]): SystemRelation {
	const [schema, name] = path.split(".") as [string, string];
	const rows = function* (session: Session): Iterable<Row> {
		for (const f of makers.get(path)?.(session) ?? []) yield columns.map((c) => f[c.name] ?? null);
	};
	return { id, schema, name, view, columns, rows };
}

const more = new Map(tablesIn(HIDDEN_TABLES));

export const systemRelations: readonly SystemRelation[] = tablesIn(SYSTEM_TABLES).map(([marked, columns], i) => {
	const path = marked.replace("*", "");
	const all = [...columnsIn(columns, false), ...columnsIn(more.get(path), true)];
	more.delete(path);
	return systemRelation(FIRST_SYSTEM_ID + i, path, marked !== path, all);
});

/** Tables that are only found by name. */
export const hiddenRelations: readonly SystemRelation[] = [...more].map(([path, columns], i) =>
	systemRelation(FIRST_SYSTEM_ID + systemRelations.length + i, path, false, columnsIn(columns, false)),
);

/** The table with descriptions of tables refers to this one. */
export const TABLES_ID = systemRelations.find((t) => t.name === "rw_tables")!.id;

/** Objects of the current database that the user may see. */
export function objectsOf(s: Session): CatalogObject[] {
	return [...s.catalog.objects.values()].filter((o) => o.database === s.database && s.catalog.shows(s.user, o));
}

export function ofKind<K extends CatalogObject["kind"]>(s: Session, ...kinds: readonly K[]): Extract<CatalogObject, { kind: K }>[] {
	return objectsOf(s).filter((o): o is Extract<CatalogObject, { kind: K }> => (kinds as readonly string[]).includes(o.kind));
}

export const relationsOf = (s: Session): RelationObject[] =>
	ofKind(s, "table", "materialized view", "index", "source", "view", "sink", "subscription");

export const isStored = (o: CatalogObject): o is StoredRelation & CatalogObject =>
	o.kind === "table" || o.kind === "materialized view" || o.kind === "index";

export const columnsOf = (o: CatalogObject): readonly ColumnInfo[] => ("columns" in o ? o.columns : []);

export const schemaId = (s: Session, o: { readonly database: string; readonly schema: string }): number =>
	s.catalog.schema(o.database, o.schema).id;

export const userId = (s: Session, name: string): number => s.catalog.users.get(name)?.id ?? 1;

/** Name of a type in `pg_type`. */
export function typeName(type: DataType): string {
	return type.kind === "list" ? `_${typeName(type.elem!)}` : type.kind === "int256" ? "rw_int256" : type.kind;
}

/** Positions of the columns that the rows of a relation are stored by. */
export const keyColumns = (o: CatalogObject): readonly number[] =>
	o.kind === "table" && o.primaryKey.length > 0 ? o.primaryKey : isStored(o) ? o.key.map((k) => k.column) : [];
