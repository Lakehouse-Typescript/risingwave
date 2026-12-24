import type { DataType } from "../types/data-type.ts";
import type { IntervalUnit } from "../types/interval.ts";

/** A possibly qualified name, outermost part first. */
export type Name = string[];

export type Expr =
	| { kind: "number"; text: string }
	| { kind: "string"; value: string }
	| { kind: "bool"; value: boolean }
	| { kind: "null" }
	| { kind: "typed"; type: DataType; value: string }
	| { kind: "interval"; value: string; unit?: IntervalUnit }
	| { kind: "param"; index: number }
	| { kind: "column"; path: Name; at: number }
	| { kind: "field"; expr: Expr; name: string }
	| { kind: "unary"; op: string; expr: Expr }
	| { kind: "binary"; op: string; left: Expr; right: Expr }
	| { kind: "quantified"; op: string; left: Expr; right: Expr; all: boolean }
	| { kind: "is"; test: "null" | "true" | "false" | "unknown"; expr: Expr; not: boolean }
	| { kind: "isJson"; type: string; expr: Expr; not: boolean }
	| { kind: "distinct"; left: Expr; right: Expr; not: boolean }
	| { kind: "collate"; expr: Expr; collation: string }
	| { kind: "cast"; expr: Expr; type: DataType; regclass?: string; try?: boolean }
	| { kind: "case"; operand?: Expr; whens: { when: Expr; then: Expr }[]; else?: Expr }
	| { kind: "in"; expr: Expr; list: Expr[]; not: boolean }
	| { kind: "inQuery"; expr: Expr; query: Query; not: boolean }
	| { kind: "between"; expr: Expr; low: Expr; high: Expr; not: boolean; symmetric?: boolean }
	| { kind: "like"; op: "like" | "ilike" | "similar"; expr: Expr; pattern: Expr; escape?: string; not: boolean }
	| FuncCall
	/** `t.*` as an argument. */
	| { kind: "wholeRow"; path: Name; at: number }
	| { kind: "exists"; query: Query }
	| { kind: "subquery"; query: Query }
	| { kind: "arrayQuery"; query: Query }
	| { kind: "array"; items: Expr[] }
	| { kind: "row"; items: Expr[] }
	| { kind: "map"; entries: [Expr, Expr][] }
	| { kind: "index"; expr: Expr; index: Expr }
	| { kind: "slice"; expr: Expr; from?: Expr; to?: Expr }
	| { kind: "lambda"; params: string[]; body: Expr }
	| { kind: "groupingSets"; sets: Expr[][] }
	| { kind: "rollup"; sets: Expr[][] }
	| { kind: "cube"; sets: Expr[][] };

export interface FuncCall {
	kind: "func";
	name: Name;
	args: Expr[];
	/** `count(*)`. */
	star?: boolean;
	distinct?: boolean;
	variadic?: boolean;
	orderBy?: OrderBy[];
	withinGroup?: OrderBy;
	filter?: Expr;
	over?: WindowSpec | string;
	ignoreNulls?: boolean;
	/** `AGGREGATE:f(...)` applies a list function as an aggregate. */
	scalarAsAgg?: boolean;
	at: number;
}

export interface OrderBy {
	expr: Expr;
	desc: boolean;
	nullsFirst?: boolean;
}

export type FrameBound =
	| { kind: "unboundedPreceding" }
	| { kind: "unboundedFollowing" }
	| { kind: "currentRow" }
	| { kind: "preceding"; offset: Expr }
	| { kind: "following"; offset: Expr };

export interface WindowFrame {
	units: "rows" | "range" | "groups" | "session";
	start: FrameBound;
	end: FrameBound;
	gap?: Expr;
	exclusion?: "current row" | "group" | "ties" | "no others";
}

export interface WindowSpec {
	base?: string;
	partitionBy: Expr[];
	orderBy: OrderBy[];
	frame?: WindowFrame;
}

export interface TableAlias {
	name: string;
	columns: string[];
}

/** `FOR SYSTEM_TIME AS OF ...`. */
export type AsOf =
	| { kind: "proctime" }
	| { kind: "now" }
	| { kind: "seconds"; value: number }
	| { kind: "text"; value: string }
	| { kind: "interval"; value: string; unit: IntervalUnit };

export type TableRef =
	| { kind: "table"; name: Name; alias?: TableAlias; asOf?: AsOf; at: number }
	| { kind: "derived"; query: Query; lateral: boolean; alias?: TableAlias }
	| { kind: "function"; call: FuncCall; ordinality: boolean; alias?: TableAlias }
	| JoinRef;

export interface JoinRef {
	kind: "join";
	type: "inner" | "left" | "right" | "full" | "cross" | "asof" | "asofLeft";
	left: TableRef;
	right: TableRef;
	on?: Expr;
	using?: string[];
	natural?: boolean;
}

export type SelectItem =
	| { kind: "star"; except: Expr[]; at: number }
	| { kind: "qualifiedStar"; path: Name; except: Expr[]; at: number }
	| { kind: "exprStar"; expr: Expr; path: Name }
	| { kind: "expr"; expr: Expr; alias?: string };

export interface Select {
	kind: "select";
	distinct?: "all" | Expr[];
	items: SelectItem[];
	from: TableRef[];
	where?: Expr;
	groupBy: Expr[];
	having?: Expr;
	windows: { name: string; spec: WindowSpec }[];
}

export type SetExpr =
	| Select
	| { kind: "values"; rows: Expr[][] }
	| { kind: "query"; query: Query }
	| {
			kind: "setop";
			op: "union" | "intersect" | "except";
			all: boolean;
			left: SetExpr;
			right: SetExpr;
			corresponding?: string[] | true;
	  };

export interface Cte {
	name: string;
	columns: string[];
	/** Absent for `WITH x AS changelog FROM t`. */
	query?: Query;
	changelogOf?: Name;
	/** `KEY (...)`: changes to the same key come out as updates. */
	changelogKey?: string[];
}

export interface Query {
	with: Cte[];
	recursive: boolean;
	body: SetExpr;
	orderBy: OrderBy[];
	limit?: Expr;
	offset?: Expr;
	withTies?: boolean;
}

export interface ColumnDef {
	name: string;
	type?: DataType;
	notNull?: boolean;
	primaryKey?: boolean;
	default?: Expr;
	defaultSql?: string;
	generated?: Expr;
	generatedSql?: string;
	at: number;
}

export interface WatermarkDef {
	column: string;
	expr: Expr;
	sql: string;
	withTtl?: boolean;
}

export type SqlOption = string | { secret: Name };

export interface FormatEncode {
	format: string;
	encode: string;
	options: Record<string, SqlOption>;
	keyEncode?: string;
	/** Written as ROW FORMAT, the way it was before. */
	legacy?: boolean;
}

export interface IncludeColumn {
	source: "key" | "partition" | "offset" | "timestamp" | "header" | "payload" | "file" | "subject" | string;
	inner?: string;
	type?: DataType;
	alias?: string;
}

export interface CreateTable {
	kind: "createTable";
	name: Name;
	orReplace: boolean;
	ifNotExists: boolean;
	/** True for CREATE SOURCE. */
	source: boolean;
	temporary: boolean;
	columns: ColumnDef[];
	/** Position of `*` in the column list, when there is one. */
	wildcard?: number;
	primaryKey?: string[];
	watermarks: WatermarkDef[];
	appendOnly: boolean;
	onConflict?: "overwrite" | "ignore" | "doUpdateIfNotNull";
	versionColumns: string[];
	with: Record<string, SqlOption>;
	format?: FormatEncode;
	include: IncludeColumn[];
	query?: Query;
	engine?: string;
	fromSource?: { source: Name; table: string };
	/** `VALIDATE SECRET s AS expr` of a webhook table. */
	validate?: { secret?: Name; expr: Expr; sql: string };
	sql: string;
}

/** Something a user can be allowed to do. */
export type PrivilegeAction = "select" | "insert" | "update" | "delete" | "create" | "connect" | "usage" | "execute";

export type ObjectKind =
	| "table"
	| "source"
	| "materialized view"
	| "view"
	| "sink"
	| "index"
	| "schema"
	| "database"
	| "user"
	| "function"
	| "aggregate"
	| "connection"
	| "secret"
	| "subscription";

export interface CreateFunction {
	kind: "createFunction";
	name: Name;
	orReplace: boolean;
	ifNotExists: boolean;
	args: { name?: string; type: DataType; default?: Expr }[];
	returns?: DataType;
	returnsTable?: { name: string; type: DataType }[];
	language?: string;
	body?: string;
	link?: string;
	aggregate: boolean;
	alwaysNullOnNull: boolean;
	with: Record<string, SqlOption>;
	sql: string;
}

export interface CreateSink {
	kind: "createSink";
	name: Name;
	/** `REPLACE SINK`, which puts the sink in the place of one that is there. */
	replace: boolean;
	ifNotExists: boolean;
	into?: Name;
	columns: string[];
	from?: Name;
	query?: Query;
	with: Record<string, SqlOption>;
	format?: FormatEncode;
	emitOnWindowClose: boolean;
	sql: string;
}

export interface IndexColumn {
	expr: Expr;
	desc: boolean;
	nullsFirst?: boolean;
	/** It says ASC, DESC or where NULLs go. */
	ordered: boolean;
	/** SQL text of the expression. */
	sql: string;
}

export type AlterAction =
	| { kind: "query"; query: Query; sql: string }
	| { kind: "rename"; to: string }
	| { kind: "renameColumn"; from: string; to: string }
	| { kind: "addColumn"; column: ColumnDef; ifNotExists: boolean }
	| { kind: "dropColumn"; name: string; ifExists: boolean; cascade: boolean }
	| {
			kind: "alterColumn";
			name: string;
			change: "type" | "setDefault" | "dropDefault" | "setNotNull" | "dropNotNull";
			type?: DataType;
			expr?: Expr;
			exprSql?: string;
	  }
	| { kind: "setSchema"; schema: string }
	| { kind: "swap"; with: Name }
	| { kind: "owner"; to: string }
	| { kind: "set"; options: Record<string, SqlOption> }
	| { kind: "reset"; names: string[] }
	| { kind: "asQuery"; query: Query; sql: string }
	| { kind: "setParameter"; name: string; value: string }
	| { kind: "refreshSchema" }
	| { kind: "dropConnector" }
	| { kind: "connector"; options: Record<string, SqlOption> }
	| { kind: "format"; format: FormatEncode; sql: string }
	| { kind: "watermark"; def: WatermarkDef }
	| { kind: "secret"; options: Record<string, SqlOption>; value: string };

export type ShowTarget =
	| {
			what:
				| "tables"
				| "sources"
				| "sinks"
				| "materialized views"
				| "views"
				| "indexes"
				| "internal tables"
				| "functions"
				| "connections"
				| "secrets"
				| "subscriptions";
			schema?: string;
	  }
	| { what: "schemas" | "databases" | "users" | "clusters" | "jobs" | "processlist" | "cursors" | "subscription cursors" }
	| { what: "columns" | "indexes from"; name: Name };

export type Statement =
	| { kind: "query"; query: Query; sql: string }
	| { kind: "insert"; table: Name; columns: string[]; query?: Query; returning: SelectItem[] }
	| {
			kind: "update";
			table: Name;
			alias?: TableAlias;
			set: { columns: string[]; value: Expr | "default" }[];
			where?: Expr;
			returning: SelectItem[];
	  }
	| { kind: "delete"; table: Name; alias?: TableAlias; where?: Expr; returning: SelectItem[] }
	| CreateTable
	| CreateFunction
	| CreateSink
	| {
			kind: "createView";
			name: Name;
			materialized: boolean;
			orReplace: boolean;
			ifNotExists: boolean;
			columns: string[];
			query: Query;
			/** Where the query is in the text. */
			queryAt: [from: number, to: number];
			with: Record<string, SqlOption>;
			emitOnWindowClose: boolean;
			sql: string;
	  }
	| {
			kind: "createIndex";
			name?: Name;
			ifNotExists: boolean;
			table: Name;
			columns: IndexColumn[];
			include: string[];
			distributedBy: Expr[];
			with: Record<string, SqlOption>;
			method?: string;
			sql: string;
	  }
	| { kind: "createSchema"; name: Name; ifNotExists: boolean; owner?: string }
	| { kind: "createDatabase"; name: string; ifNotExists: boolean; with: Record<string, SqlOption> }
	| { kind: "createUser"; name: string; options: UserOptions }
	| { kind: "createConnection"; name: Name; ifNotExists: boolean; with: Record<string, SqlOption>; sql: string }
	| { kind: "createSecret"; name: Name; ifNotExists: boolean; with: Record<string, SqlOption>; value: string }
	| { kind: "createSubscription"; name: Name; ifNotExists: boolean; from: Name; with: Record<string, SqlOption>; sql: string }
	| { kind: "drop"; object: ObjectKind; ifExists: boolean; names: Name[]; cascade: boolean; args?: DataType[] }
	| { kind: "alter"; object: ObjectKind; name: Name; args?: DataType[]; ifExists: boolean; action: AlterAction }
	| { kind: "alterUser"; name: string; options: UserOptions; rename?: string }
	| { kind: "alterSystem"; name: string; value: string | null }
	| { kind: "show"; target: ShowTarget; like?: string; where?: Expr }
	| { kind: "showCreate"; object: ObjectKind; name: Name }
	| { kind: "showVariable"; name: string }
	| { kind: "setVariable"; name: string; value: string | null; local: boolean }
	| { kind: "describe"; name: Name; fragments?: boolean }
	| { kind: "explain"; statement: Statement; options: Record<string, string>; analyze: boolean }
	/** `EXPLAIN ANALYZE MATERIALIZED VIEW mv`: what a running job has done so far. */
	| { kind: "explainJob"; job: "table" | "materialized view" | "sink" | "index"; name: Name; options: Record<string, string> }
	| { kind: "transaction"; action: "begin" | "commit" | "rollback"; readOnly?: boolean }
	| { kind: "flush" }
	| { kind: "wait" }
	| { kind: "cancelJobs"; ids: number[] }
	| { kind: "discard" }
	| {
			kind: "declareCursor";
			name: string;
			query?: Query;
			subscription?: Name;
			since?: { kind: "now" | "begin" } | { kind: "full" } | { kind: "at"; ms: number };
	  }
	| { kind: "fetch"; name: string; count: number; timeoutMs?: number }
	| { kind: "closeCursor"; name: string | null }
	| { kind: "comment"; object: "table" | "column"; name: Name; comment: string | null }
	| { kind: "prepare"; name: string; types: DataType[]; statement: Statement; sql: string }
	| { kind: "execute"; name: string; args: Expr[] }
	| { kind: "deallocate"; name: string | null }
	| { kind: "copyFrom"; table: Name; columns: string[]; options: Record<string, string> }
	| { kind: "copyTo"; query: Query; options: Record<string, string> }
	| { kind: "truncate"; table: Name }
	| { kind: "refresh"; table: Name }
	| {
			kind: "privileges";
			grant: boolean;
			actions: PrivilegeAction[] | "all";
			object: ObjectKind;
			names: Name[];
			/** Argument types of the functions in `names`. */
			args: (DataType[] | undefined)[];
			/** Set for ALL ... IN SCHEMA. */
			schemas?: Name[];
			users: string[];
			/** WITH GRANT OPTION, or GRANT OPTION FOR. */
			option: boolean;
			by?: string;
	  }
	| {
			kind: "defaultPrivileges";
			grant: boolean;
			actions: PrivilegeAction[] | "all";
			object: ObjectKind;
			users: string[];
			option: boolean;
			owners?: string[];
			schemas?: Name[];
	  }
	| { kind: "use"; database: string }
	| { kind: "noop"; tag: string };

export interface UserOptions {
	superuser?: boolean;
	createDb?: boolean;
	createUser?: boolean;
	login?: boolean;
	admin?: boolean;
	/** Null removes the password. */
	password?: string | null;
}
