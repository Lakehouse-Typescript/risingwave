import type { Query, SqlOption } from "../sql/ast.ts";
import type { DataType } from "../types/data-type.ts";
import type { Row, SortKey, Value } from "../types/value.ts";

export interface ColumnInfo {
	readonly name: string;
	readonly type: DataType;
	/** Not shown by `SELECT *`: row ids and other columns the system adds. */
	readonly hidden: boolean;
	readonly notNull?: boolean;
	/** SQL text of the DEFAULT expression. */
	readonly defaultSql?: string;
	/** SQL text of `AS expr`. */
	readonly generatedSql?: string;
	readonly description?: string;
	/** Id of the last object made before the column was added. Objects up to it do not see the column. */
	readonly since?: number;
	/** Types it had before, with the last object that was made while it had them. */
	readonly before?: readonly { readonly type: DataType; readonly last: number }[];
}

export interface Watermark {
	readonly column: number;
	/** SQL text of the expression. */
	readonly sql: string;
	readonly withTtl?: boolean;
}

interface ObjectBase {
	readonly id: number;
	readonly database: string;
	readonly schema: string;
	readonly name: string;
	readonly owner: string;
	/** The statement that created it. */
	readonly sql: string;
	readonly createdAt: bigint;
	readonly description?: string;
	/** Functions that its expressions call. */
	readonly uses?: readonly number[];
	/** Made with `background_ddl`. */
	readonly background?: boolean;
}

export type ConflictMode = "overwrite" | "ignore" | "doUpdateIfNotNull";

/** How the names and times in a definition are understood. */
export interface DefinitionContext {
	readonly timeZone: string;
	readonly searchPath: readonly string[];
}

/** Something with rows on disk or in memory: a table, a materialized view or an index. */
export interface StoredRelation extends ObjectBase {
	readonly kind: "table" | "materialized view" | "index";
	readonly columns: readonly ColumnInfo[];
	/** Columns the rows are stored by. Together they are unique. */
	readonly key: readonly SortKey[];
	/** Columns that tell the rows apart. A changed row keeps its values there. */
	readonly streamKey: readonly number[];
	/** Rows are never changed or deleted. */
	readonly appendOnly: boolean;
	/** Column whose watermark says which rows are too old to keep. */
	readonly ttlColumn?: number;
	/** Rows are dropped this long after they were written. */
	readonly keepSeconds?: number;
}

export interface Webhook {
	/** What VALIDATE says a request has to fulfil. */
	readonly validateSql?: string;
	/** Name of the secret in it, and which one it is. */
	readonly secret?: { readonly name: string; readonly id: number };
	/** Each line of a request is a row. */
	readonly batched: boolean;
	/** A request is answered once its rows are stored. */
	readonly wait: boolean;
}

export interface TableObject extends StoredRelation, DefinitionContext {
	readonly kind: "table";
	/** Columns of the PRIMARY KEY, or empty for a table with a generated row id. */
	readonly primaryKey: readonly number[];
	readonly rowId: number | null;
	readonly conflict: ConflictMode;
	readonly versionColumns: readonly number[];
	readonly watermarks: readonly Watermark[];
	readonly with: Readonly<Record<string, SqlOption>>;
	/** Set for a table that a connector feeds. */
	readonly connector?: SourceSpec;
	/** `ENGINE = ...`, kept for SHOW CREATE. */
	readonly engine?: string;
	/** Set for a table that is filled by HTTP requests. */
	readonly webhook?: Webhook;
}

export interface MaterializedViewObject extends StoredRelation, DefinitionContext {
	readonly kind: "materialized view";
	readonly query: Query;
	readonly dependsOn: readonly number[];
	readonly emitOnWindowClose: boolean;
	/** Columns that never get a value lower than their watermark. */
	readonly watermarkColumns: readonly number[];
	/** Queries see the state of the last refresh. A refresh happens every so many seconds. */
	readonly refreshSeconds?: number;
	/** Set once the query has been replaced. Rows of the old query stay, so a change can be about a row that is not there. */
	readonly altered?: boolean;
}

export interface IndexObject extends StoredRelation, DefinitionContext {
	readonly kind: "index";
	readonly table: number;
	/** For each column of the index, the column of the table, or null for an expression. */
	readonly tableColumns: readonly (number | null)[];
	readonly dependsOn: readonly number[];
	/** How many columns, counted from the first, make up the key as it was written. */
	readonly keyCount: number;
	readonly vector?: { readonly column: number; readonly distance: string };
}

/** How a connector is configured. */
export interface SourceSpec {
	readonly connector: string;
	readonly options: Readonly<Record<string, SqlOption>>;
	readonly format: string;
	readonly encode: string;
	readonly encodeOptions: Readonly<Record<string, SqlOption>>;
	/** INCLUDE columns, by column position. */
	readonly include: readonly { readonly column: number; readonly source: string; readonly inner?: string }[];
}

export interface SourceObject extends ObjectBase, DefinitionContext {
	readonly kind: "source";
	readonly columns: readonly ColumnInfo[];
	readonly rowId: number | null;
	readonly primaryKey: readonly number[];
	readonly watermarks: readonly Watermark[];
	readonly with: Readonly<Record<string, SqlOption>>;
	readonly connector: SourceSpec;
	/** All readers of a shared source see the same rows, from where it was when it was made. */
	readonly shared: boolean;
	/** The offset before the first one to read, by split. */
	readonly start?: Readonly<Record<string, string>>;
}

export interface ViewObject extends ObjectBase, DefinitionContext {
	readonly kind: "view";
	readonly columns: readonly ColumnInfo[];
	readonly query: Query;
	readonly dependsOn: readonly number[];
}

export interface SinkObject extends ObjectBase, DefinitionContext {
	readonly kind: "sink";
	readonly columns: readonly ColumnInfo[];
	readonly query: Query;
	readonly dependsOn: readonly number[];
	readonly connector: string;
	readonly options: Readonly<Record<string, SqlOption>>;
	readonly format: string;
	readonly encode: string;
	readonly encodeOptions: Readonly<Record<string, SqlOption>>;
	/** What KEY ENCODE says. */
	readonly keyEncode?: string;
	/** `append-only`, `upsert`, `debezium` or `retract`. */
	readonly type: string;
	readonly primaryKey: readonly number[];
	/** Columns that tell the rows of the query apart. */
	readonly streamKey: readonly number[];
	readonly into?: number;
	/** Columns of the target table that the sink fills. */
	readonly intoColumns?: readonly number[];
	readonly emitOnWindowClose: boolean;
}

export interface SubscriptionObject extends ObjectBase {
	readonly kind: "subscription";
	readonly relation: number;
	readonly retentionSeconds: number;
}

export interface FunctionObject extends ObjectBase {
	readonly kind: "function" | "aggregate";
	readonly args: readonly { readonly name: string; readonly type: DataType }[];
	readonly returns: DataType;
	readonly returnsTable?: readonly { readonly name: string; readonly type: DataType }[];
	readonly language: string;
	readonly body: string;
	readonly strict: boolean;
	/** A JavaScript function that takes a list of values for each argument. */
	readonly batch?: boolean;
	readonly volatile: boolean;
}

export interface ConnectionObject extends ObjectBase {
	readonly kind: "connection";
	readonly options: Readonly<Record<string, SqlOption>>;
}

export interface SecretObject extends ObjectBase {
	readonly kind: "secret";
	readonly value: string;
}

export type CatalogObject =
	| TableObject
	| MaterializedViewObject
	| IndexObject
	| SourceObject
	| ViewObject
	| SinkObject
	| SubscriptionObject
	| FunctionObject
	| ConnectionObject
	| SecretObject;

/** Objects that share a name space with tables. */
export type RelationObject = Exclude<CatalogObject, FunctionObject | ConnectionObject | SecretObject>;

/** A table whose rows the system computes when they are read. */
export interface SystemTable {
	readonly id: number;
	readonly schema: string;
	readonly name: string;
	readonly columns: readonly { readonly name: string; readonly type: DataType; readonly hidden: boolean }[];
	/** What it computes the rows from is up to the engine that adds the table. */
	readonly rows: (session: never) => Iterable<Row>;
}

export type { Row, Value };
