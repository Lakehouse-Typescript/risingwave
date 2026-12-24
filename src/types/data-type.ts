import { KEYWORDS } from "./keywords.ts";
import type { ValueOps } from "./value.ts";

/** The family a {@link DataType} belongs to. */
export type TypeKind =
	| "boolean"
	| "int2"
	| "int4"
	| "int8"
	| "serial"
	| "int256"
	| "numeric"
	| "float4"
	| "float8"
	| "varchar"
	| "bytea"
	| "date"
	| "time"
	| "timestamp"
	| "timestamptz"
	| "interval"
	| "jsonb"
	| "variant"
	| "struct"
	| "list"
	| "map"
	| "vector"
	| "unknown";

/** A field of a struct type. `name` is empty for the fields of `ROW(...)`. */
export interface StructField {
	readonly name: string;
	readonly type: DataType;
}

const DISPLAY: Partial<Record<TypeKind, string>> = {
	boolean: "boolean",
	int2: "smallint",
	int4: "integer",
	int8: "bigint",
	serial: "serial",
	int256: "rw_int256",
	numeric: "numeric",
	float4: "real",
	float8: "double precision",
	varchar: "character varying",
	bytea: "bytea",
	date: "date",
	time: "time without time zone",
	timestamp: "timestamp without time zone",
	timestamptz: "timestamp with time zone",
	interval: "interval",
	jsonb: "jsonb",
	variant: "variant",
	unknown: "unknown",
};

const OIDS: Record<TypeKind, readonly [oid: number, arrayOid: number, size: number]> = {
	boolean: [16, 1000, 1],
	bytea: [17, 1001, -1],
	int8: [20, 1016, 8],
	int2: [21, 1005, 2],
	int4: [23, 1007, 4],
	float4: [700, 1021, 4],
	float8: [701, 1022, 8],
	varchar: [1043, 1015, -1],
	date: [1082, 1182, 4],
	time: [1083, 1183, 8],
	timestamp: [1114, 1115, 8],
	timestamptz: [1184, 1185, 8],
	interval: [1186, 1187, 16],
	numeric: [1700, 1231, -1],
	jsonb: [3802, 3807, -1],
	variant: [1307, 1308, -1],
	serial: [20, 1016, 8],
	int256: [1301, 1302, -1],
	map: [1303, 1304, -1],
	vector: [1305, 1306, -1],
	struct: [2249, 2287, -1],
	list: [2277, 2277, -1],
	unknown: [705, 705, -1],
};

/** A SQL data type. Compare with {@link DataType.equals}, not with `===`. */
export class DataType {
	/** Which type it is, such as `int4` or `list`. */
	readonly kind: TypeKind;
	/** Element type of a list. */
	readonly elem?: DataType;
	/** Fields of a struct. */
	readonly fields?: readonly StructField[];
	/** Key type of a map. */
	readonly key?: DataType;
	/** Value type of a map. */
	readonly value?: DataType;
	/** Length of a vector. */
	readonly dimension?: number;
	/** @internal */
	opsCache?: ValueOps;

	private constructor(
		kind: TypeKind,
		parts: {
			elem?: DataType;
			fields?: readonly StructField[];
			key?: DataType;
			value?: DataType;
			dimension?: number;
		} = {},
	) {
		this.kind = kind;
		if (parts.elem) this.elem = parts.elem;
		if (parts.fields) this.fields = parts.fields;
		if (parts.key) this.key = parts.key;
		if (parts.value) this.value = parts.value;
		if (parts.dimension !== undefined) this.dimension = parts.dimension;
	}

	/** `boolean`. */
	static readonly boolean: DataType = new DataType("boolean");
	/** `smallint`. */
	static readonly int2: DataType = new DataType("int2");
	/** `integer`. */
	static readonly int4: DataType = new DataType("int4");
	/** `bigint`. */
	static readonly int8: DataType = new DataType("int8");
	/** `serial`, the type of row ids. */
	static readonly serial: DataType = new DataType("serial");
	/** `rw_int256`. */
	static readonly int256: DataType = new DataType("int256");
	/** `numeric`. */
	static readonly numeric: DataType = new DataType("numeric");
	/** `real`. */
	static readonly float4: DataType = new DataType("float4");
	/** `double precision`. */
	static readonly float8: DataType = new DataType("float8");
	/** `character varying`. */
	static readonly varchar: DataType = new DataType("varchar");
	/** `bytea`. */
	static readonly bytea: DataType = new DataType("bytea");
	/** `date`. */
	static readonly date: DataType = new DataType("date");
	/** `time without time zone`. */
	static readonly time: DataType = new DataType("time");
	/** `timestamp without time zone`. */
	static readonly timestamp: DataType = new DataType("timestamp");
	/** `timestamp with time zone`. */
	static readonly timestamptz: DataType = new DataType("timestamptz");
	/** `interval`. */
	static readonly interval: DataType = new DataType("interval");
	/** `jsonb`. */
	static readonly jsonb: DataType = new DataType("jsonb");
	/** `variant`. */
	static readonly variant: DataType = new DataType("variant");
	/** The type of an untyped string literal or a bare NULL. */
	static readonly unknown: DataType = new DataType("unknown");

	/** A list of a type, such as `integer[]`. */
	static list(elem: DataType): DataType {
		return new DataType("list", { elem });
	}

	/** A struct, such as `struct<a integer>`. */
	static struct(fields: readonly StructField[]): DataType {
		return new DataType("struct", { fields });
	}

	/** A map, such as `map(varchar,integer)`. */
	static map(key: DataType, value: DataType): DataType {
		return new DataType("map", { key, value });
	}

	/** A vector of a length, such as `vector(3)`. */
	static vector(dimension: number): DataType {
		return new DataType("vector", { dimension });
	}

	/** The SQL name, such as `character varying` or `integer[]`. */
	toString(): string {
		switch (this.kind) {
			case "list":
				return `${this.elem}[]`;
			case "struct":
				if (this.fields!.every((f) => f.name === "")) return "record";
				return `struct<${this.fields!.map((f) => `${quoteIdent(f.name)} ${f.type}`).join(", ")}>`;
			case "map":
				return `map(${this.key},${this.value})`;
			case "vector":
				return `vector(${this.dimension})`;
			default:
				return DISPLAY[this.kind]!;
		}
	}

	/** Same type, ignoring struct field names. */
	equals(other: DataType): boolean {
		if (this === other) return true;
		if (this.kind !== other.kind) return false;
		switch (this.kind) {
			case "list":
				return this.elem!.equals(other.elem!);
			case "struct":
				return this.fields!.length === other.fields!.length && this.fields!.every((f, i) => f.type.equals(other.fields![i]!.type));
			case "map":
				return this.key!.equals(other.key!) && this.value!.equals(other.value!);
			case "vector":
				return this.dimension === other.dimension;
			default:
				return true;
		}
	}

	/** Same type, including struct field names. */
	identical(other: DataType): boolean {
		return this.equals(other) && this.toString() === other.toString();
	}

	/** The PostgreSQL type OID sent to clients. */
	get oid(): number {
		if (this.kind === "list") {
			let elem = this.elem!;
			while (elem.kind === "list") elem = elem.elem!;
			return OIDS[elem.kind][1];
		}
		return OIDS[this.kind][0];
	}

	/** Size in bytes, or -1 for types of variable length. */
	get size(): number {
		return this.kind === "list" ? -1 : OIDS[this.kind][2];
	}

	/** The short catalog name, such as `int4` or `_varchar`. */
	get typname(): string {
		switch (this.kind) {
			case "list": {
				let elem = this.elem!;
				while (elem.kind === "list") elem = elem.elem!;
				return `_${elem.typname}`;
			}
			case "boolean":
				return "bool";
			case "int256":
				return "rw_int256";
			default:
				return this.kind;
		}
	}

	/** True for the types that one can calculate with. */
	isNumeric(): boolean {
		switch (this.kind) {
			case "int2":
			case "int4":
			case "int8":
			case "numeric":
			case "float4":
			case "float8":
			case "int256":
				return true;
			default:
				return false;
		}
	}

	/** True for whole numbers. */
	isInteger(): boolean {
		return this.kind === "int2" || this.kind === "int4" || this.kind === "int8";
	}
}

const BY_OID = new Map<number, DataType>();
for (const kind of [
	"boolean",
	"bytea",
	"int8",
	"int2",
	"int4",
	"float4",
	"float8",
	"varchar",
	"date",
	"time",
	"timestamp",
	"timestamptz",
	"interval",
	"numeric",
	"jsonb",
	"variant",
] as const) {
	const type = DataType[kind];
	BY_OID.set(OIDS[kind][0], type);
	BY_OID.set(OIDS[kind][1], DataType.list(type));
}
BY_OID.set(25, DataType.varchar);
BY_OID.set(1009, DataType.list(DataType.varchar));
BY_OID.set(1301, DataType.int256);
BY_OID.set(1302, DataType.list(DataType.int256));

/** The type for a PostgreSQL OID, or undefined when there is none. */
export function typeByOid(oid: number): DataType | undefined {
	return BY_OID.get(oid);
}

const PLAIN_IDENT = /^[a-z_][a-z0-9_]*$/;

/** Adds double quotes when the name needs them. */
export function quoteIdent(name: string): string {
	return PLAIN_IDENT.test(name) && !KEYWORDS.has(name) ? name : `"${name.replaceAll('"', '""')}"`;
}

const NAMES: Record<string, DataType> = {
	boolean: DataType.boolean,
	bool: DataType.boolean,
	smallint: DataType.int2,
	int2: DataType.int2,
	integer: DataType.int4,
	int: DataType.int4,
	int4: DataType.int4,
	bigint: DataType.int8,
	int8: DataType.int8,
	serial: DataType.serial,
	rw_int256: DataType.int256,
	numeric: DataType.numeric,
	decimal: DataType.numeric,
	dec: DataType.numeric,
	real: DataType.float4,
	float4: DataType.float4,
	float8: DataType.float8,
	float: DataType.float8,
	double: DataType.float8,
	varchar: DataType.varchar,
	string: DataType.varchar,
	text: DataType.varchar,
	bytea: DataType.bytea,
	date: DataType.date,
	time: DataType.time,
	timestamp: DataType.timestamp,
	timestamptz: DataType.timestamptz,
	interval: DataType.interval,
	jsonb: DataType.jsonb,
	variant: DataType.variant,
};

/** @internal The type for a one-word name, or undefined. */
export function typeByName(name: string): DataType | undefined {
	return Object.hasOwn(NAMES, name) ? NAMES[name] : undefined;
}
