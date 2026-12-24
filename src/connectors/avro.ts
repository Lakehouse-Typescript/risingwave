import { inflateRawSync } from "node:zlib";
import { messageOf, notSupported } from "../errors.ts";
import { DataType } from "../types/data-type.ts";
import { floorDiv } from "../types/datetime.ts";
import { Decimal } from "../types/decimal.ts";
import { Interval } from "../types/interval.ts";
import { formatJson, JSON_NULL, type Json, JsonObject } from "../types/jsonb.ts";
import { opsOf, type Value } from "../types/value.ts";
import { ByteReader, ByteWriter, fromSignedBytes, signedBytes } from "./bytes.ts";
import type { ConnectorColumn } from "./connector.ts";

const PRIMITIVES = ["null", "boolean", "int", "long", "float", "double", "bytes", "string"] as const;

export interface AvroPrimitive {
	readonly kind: (typeof PRIMITIVES)[number];
	readonly logical?: string;
	/** Of a decimal. */
	readonly scale?: number;
}
export interface AvroFixed {
	readonly kind: "fixed";
	readonly name: string;
	readonly size: number;
	readonly logical?: string;
	readonly scale?: number;
}
export interface AvroEnum {
	readonly kind: "enum";
	readonly name: string;
	readonly symbols: readonly string[];
	readonly default?: string;
}
export interface AvroField {
	readonly name: string;
	readonly aliases: readonly string[];
	schema: AvroSchema;
	/** Undefined without a default. */
	readonly default?: unknown;
}
export interface AvroRecord {
	readonly kind: "record";
	readonly name: string;
	readonly fields: AvroField[];
}
export interface AvroArray {
	readonly kind: "array";
	readonly items: AvroSchema;
}
export interface AvroMap {
	readonly kind: "map";
	readonly values: AvroSchema;
}
export interface AvroUnion {
	readonly kind: "union";
	readonly branches: readonly AvroSchema[];
}
/** A schema in which every name has been replaced by the type it stands for. A record can contain itself. */
export type AvroSchema = AvroPrimitive | AvroFixed | AvroEnum | AvroRecord | AvroArray | AvroMap | AvroUnion;

/** The logical types that are known, with what they are stored as. */
const LOGICAL: Readonly<Record<string, readonly string[]>> = {
	decimal: ["bytes", "fixed"],
	uuid: ["string", "fixed"],
	date: ["int"],
	"time-millis": ["int"],
	"time-micros": ["long"],
	"timestamp-millis": ["long"],
	"timestamp-micros": ["long"],
	"timestamp-nanos": ["long"],
	"local-timestamp-millis": ["long"],
	"local-timestamp-micros": ["long"],
	"local-timestamp-nanos": ["long"],
	duration: ["fixed"],
};

type Written = string | Record<string, unknown> | Written[];

const VARIABLE_DECIMAL = "io.debezium.data.VariableScaleDecimal";

/** Parses a schema. The named types of `references` can be used in it. */
export function parseAvro(text: string, references: readonly string[] = []): AvroSchema {
	const names = new Map<string, AvroSchema>();
	const parse = (s: Written, space: string): AvroSchema => {
		if (typeof s === "string") {
			if ((PRIMITIVES as readonly string[]).includes(s)) return { kind: s as AvroPrimitive["kind"] };
			const found = names.get(s.includes(".") || space === "" ? s : `${space}.${s}`) ?? names.get(s);
			if (found === undefined) throw new Error(`unknown type "${s}" in the Avro schema`);
			return found;
		}
		if (Array.isArray(s)) return { kind: "union", branches: s.map((b) => parse(b, space)) };
		if (s === null || typeof s !== "object") throw new Error("the Avro schema is not valid");
		const type = s.type as Written;
		if (typeof type !== "string") {
			// The logical type may stand around the type instead of in it.
			const { logicalType, precision, scale } = s;
			return parse(
				typeof logicalType === "string" && type !== null && typeof type === "object" && !Array.isArray(type) && !("logicalType" in type)
					? { ...type, logicalType, precision, scale }
					: type,
				space,
			);
		}
		const wanted = typeof s.logicalType === "string" && LOGICAL[s.logicalType]?.includes(type) ? s.logicalType : undefined;
		const precision = Number(s.precision);
		const scale = Number(s.scale ?? 0);
		const logical = wanted === "decimal" && !(precision > 0 && scale >= 0 && scale <= precision) ? undefined : wanted;
		const extra = { ...(logical === undefined ? {} : { logical }), ...(logical === "decimal" ? { scale } : {}) };
		if ((PRIMITIVES as readonly string[]).includes(type)) return { kind: type as AvroPrimitive["kind"], ...extra };
		if (type === "array") return { kind: "array", items: parse(s.items as Written, space) };
		if (type === "map") return { kind: "map", values: parse(s.values as Written, space) };
		if (type !== "record" && type !== "error" && type !== "enum" && type !== "fixed") return parse(type, space);
		const short = String(s.name ?? "");
		if (short === "") throw new Error(`a type of the Avro schema has no name`);
		const dot = short.lastIndexOf(".");
		const inner = dot === -1 ? String(s.namespace ?? space) : short.slice(0, dot);
		const name = dot === -1 && inner !== "" ? `${inner}.${short}` : short;
		if (names.has(name)) throw new Error(`two types of the Avro schema have the name "${name}"`);
		if (type === "enum") {
			const out: AvroEnum = {
				kind: "enum",
				name,
				symbols: (s.symbols as string[]).map(String),
				...(typeof s.default === "string" ? { default: s.default } : {}),
			};
			names.set(name, out);
			return out;
		}
		if (type === "fixed") {
			const size = Number(s.size);
			if (!Number.isInteger(size) || size < 0) throw new Error(`the size of "${name}" is not valid`);
			const usable = (logical === "duration" && size !== 12) || (logical === "uuid" && size !== 16) ? {} : extra;
			const out: AvroFixed = { kind: "fixed", name, size, ...usable };
			names.set(name, out);
			return out;
		}
		const fields: AvroField[] = [];
		const out: AvroRecord = { kind: "record", name, fields };
		names.set(name, out);
		if (!Array.isArray(s.fields)) throw new Error(`the record "${name}" has no fields`);
		for (const f of s.fields as Record<string, unknown>[]) {
			fields.push({
				name: String(f.name),
				aliases: Array.isArray(f.aliases) ? f.aliases.map(String) : [],
				schema: parse(typeOf(f), inner),
				...(f.default === undefined ? {} : { default: f.default }),
			});
		}
		return out;
	};
	const read = (t: string): Written => {
		try {
			return JSON.parse(t) as Written;
		} catch (error) {
			// The name of a type alone is a schema as well.
			if (/^[A-Za-z_][\w.]*$/.test(t.trim())) return t.trim();
			throw new Error(`the Avro schema is not valid JSON: ${messageOf(error)}`);
		}
	};
	for (const r of references) parse(read(r), "");
	return parse(read(text), "");
}

/** The type of a field. RisingWave also takes a logical type that stands beside it, instead of in it. */
function typeOf({ type, logicalType, precision, scale }: Record<string, unknown>): Written {
	if (typeof logicalType !== "string" || Array.isArray(type) || (typeof type === "object" && type !== null && "logicalType" in type))
		return type as Written;
	return { ...(typeof type === "string" ? { type } : (type as object)), logicalType, precision, scale } as Written;
}

/** What a schema calls itself, for messages. */
export function avroName(s: AvroSchema): string {
	if ("name" in s) return s.name;
	if ("logical" in s && s.logical !== undefined) return s.logical;
	if (s.kind === "union") return `[${s.branches.map(avroName).join(", ")}]`;
	return s.kind === "array" ? `array of ${avroName(s.items)}` : s.kind === "map" ? `map of ${avroName(s.values)}` : s.kind;
}

const notNull = (u: AvroUnion): AvroSchema[] => u.branches.filter((b) => b.kind !== "null");

/** The type behind `["null", T]`. */
const unwrap = (s: AvroSchema): AvroSchema => {
	if (s.kind !== "union") return s;
	const rest = notNull(s);
	return rest.length === 1 ? rest[0]! : s;
};

export type MapMode = "map" | "jsonb";

const jsonable = (s: AvroSchema, seen: Set<AvroSchema>): boolean => {
	switch (s.kind) {
		case "null":
		case "boolean":
		case "int":
		case "string":
			return !("logical" in s) || s.logical === undefined;
		case "map":
			return jsonable(s.values, seen);
		case "array":
			return jsonable(s.items, seen);
		case "record":
			if (seen.has(s)) return false;
			seen.add(s);
			return s.fields.every((f) => jsonable(f.schema, seen));
		default:
			return false;
	}
};

const branchName = (s: AvroSchema): string => {
	if ("name" in s) throw notSupported(`the named Avro type "${s.name}" in a union of several types`);
	if ("logical" in s && s.logical !== undefined) throw notSupported(`the logical Avro type ${s.logical} in a union of several types`);
	return s.kind;
};

/** The SQL type of what a schema describes. */
function avroType(s: AvroSchema, maps: MapMode, above: readonly string[] = []): DataType {
	const inner = (x: AvroSchema) => avroType(x, maps, above);
	switch (s.kind) {
		case "boolean":
			return DataType.boolean;
		case "string":
			return DataType.varchar;
		case "float":
			return DataType.float4;
		case "double":
			return DataType.float8;
		case "enum":
			return DataType.varchar;
		case "bytes":
			return s.logical === "decimal" ? DataType.numeric : DataType.bytea;
		case "fixed":
			return s.logical === "decimal"
				? DataType.numeric
				: s.logical === "duration"
					? DataType.interval
					: s.logical === "uuid"
						? DataType.varchar
						: DataType.bytea;
		case "int":
			return s.logical === "date" ? DataType.date : s.logical === "time-millis" ? DataType.time : DataType.int4;
		case "long":
			if (s.logical === undefined) return DataType.int8;
			return s.logical.startsWith("time-") ? DataType.time : s.logical.startsWith("local-") ? DataType.timestamp : DataType.timestamptz;
		case "array":
			return DataType.list(inner(s.items));
		case "map":
			if (maps === "map") return DataType.map(DataType.varchar, inner(s.values));
			if (!jsonable(s.values, new Set())) throw notSupported(`an Avro ${avroName(s)} as jsonb`);
			return DataType.jsonb;
		case "record": {
			if (s.name === VARIABLE_DECIMAL) return DataType.numeric;
			if (above.includes(s.name)) throw new Error(`circular reference detected in Avro schema: ${[...above, s.name].join(" -> ")}`);
			const path = [...above, s.name];
			return DataType.struct(s.fields.map((f) => ({ name: f.name, type: avroType(f.schema, maps, path) })));
		}
		case "union": {
			const rest = notNull(s);
			if (rest.length === 1) return inner(rest[0]!);
			return DataType.struct(rest.map((b) => ({ name: branchName(b), type: inner(b) })));
		}
		default:
			throw notSupported("the Avro type null");
	}
}

/** The columns that a record makes. */
export function avroColumns(s: AvroSchema, maps: MapMode): ConnectorColumn[] {
	const { fields } = avroType(s, maps);
	if (s.kind !== "record" || fields === undefined) throw new Error("schema invalid, record type required at top level of the schema.");
	return fields.map(({ name, type }) => ({ name, type }));
}

type Read = (r: ByteReader) => Value;

/** Goes over the blocks of an array or a map. */
function blocks(r: ByteReader, each: () => void): void {
	for (;;) {
		let n = r.small();
		if (n === 0) return;
		if (n < 0) {
			n = -n;
			r.small();
		}
		for (; n > 0; n--) each();
	}
}

const skips = new WeakMap<AvroSchema, (r: ByteReader) => void>();

/** Moves over a value that nobody asked for. */
function skipper(s: AvroSchema): (r: ByteReader) => void {
	const known = skips.get(s);
	if (known !== undefined) return known;
	// A record can contain itself, so its function is made when it is first used.
	skips.set(s, (r) => made(r));
	const make = (): ((r: ByteReader) => void) => {
		switch (s.kind) {
			case "null":
				return () => {};
			case "boolean":
				return (r) => r.skip(1);
			case "int":
			case "long":
				return (r) => r.varint();
			case "float":
				return (r) => r.skip(4);
			case "double":
				return (r) => r.skip(8);
			case "bytes":
			case "string":
				return (r) => r.skip(r.small());
			case "fixed":
				return (r) => r.skip(s.size);
			case "enum":
				return (r) => r.varint();
			case "array": {
				const item = skipper(s.items);
				return (r) => blocks(r, () => item(r));
			}
			case "map": {
				const value = skipper(s.values);
				return (r) =>
					blocks(r, () => {
						r.skip(r.small());
						value(r);
					});
			}
			case "union": {
				const branches = s.branches.map(skipper);
				return (r) => pick(branches, r)(r);
			}
			case "record": {
				const fields = s.fields.map((f) => skipper(f.schema));
				return (r) => {
					for (const f of fields) f(r);
				};
			}
		}
	};
	const made = make();
	return made;
}

function pick<T>(branches: readonly T[], r: ByteReader): T {
	const found = branches[r.small()];
	if (found === undefined) throw new Error("a union has no such branch");
	return found;
}

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const uuidText = (b: Uint8Array) => hex(b).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");

/** How many of the units of a type one unit of a logical type is. */
const NANOS: Readonly<Record<string, bigint>> = { millis: 1_000_000n, micros: 1000n, nanos: 1n };
const unitOf = (logical: string | undefined): bigint => NANOS[logical?.split("-").at(-1) ?? ""] ?? 1000n;

const compareText = opsOf(DataType.varchar).compare;

const jsonReader = (s: AvroSchema): ((r: ByteReader) => Json) => {
	switch (s.kind) {
		case "null":
			return () => JSON_NULL;
		case "boolean":
			return (r) => r.byte() === 1;
		case "int":
		case "long":
			return (r) => r.zigzag();
		case "float":
			return (r) => r.float();
		case "double":
			return (r) => r.double();
		case "string":
			return (r) => r.text(r.small());
		case "enum":
			return (r) => pick(s.symbols, r);
		case "array": {
			const item = jsonReader(s.items);
			return (r) => {
				const out: Json[] = [];
				blocks(r, () => out.push(item(r)));
				return out;
			};
		}
		case "map": {
			const value = jsonReader(s.values);
			return (r) => {
				const out: [string, Json][] = [];
				blocks(r, () => out.push([r.text(r.small()), value(r)]));
				return new JsonObject(out);
			};
		}
		case "record": {
			const fields = s.fields.map((f) => ({ name: f.name, read: jsonReader(f.schema) }));
			return (r) => new JsonObject(fields.map((f) => [f.name, f.read(r)] as const));
		}
		case "union": {
			const branches = s.branches.map(jsonReader);
			return (r) => pick(branches, r)(r);
		}
		default:
			throw notSupported(`the Avro type ${avroName(s)} in jsonb`);
	}
};

/** The value of a DEFAULT in a schema. */
function defaultOf(s: AvroSchema, type: DataType, v: unknown): Value {
	const schema = s.kind === "union" ? (s.branches.length === 0 ? s : unwrap(s)) : s;
	if (v === null) return null;
	if (schema.kind === "union") {
		// It belongs to the first branch.
		const first = schema.branches[0]!;
		const at = notNull(schema).indexOf(first);
		return type.fields!.map((f, i) => (i === at ? defaultOf(first, f.type, v) : null));
	}
	const w = new ByteWriter();
	writeDefault(w, schema, v);
	return compile(schema, schema, type)(new ByteReader(w.finish()));
}

function writeDefault(w: ByteWriter, s: AvroSchema, v: unknown): void {
	switch (s.kind) {
		case "null":
			return;
		case "boolean":
			w.byte(v ? 1 : 0);
			return;
		case "int":
		case "long":
			w.zigzag(BigInt(v as number));
			return;
		case "float":
			w.float(Number(v));
			return;
		case "double":
			w.double(Number(v));
			return;
		case "string": {
			const b = Buffer.from(String(v));
			w.zigzag(b.length).raw(b);
			return;
		}
		case "bytes":
		case "fixed": {
			const b = Buffer.from(String(v), "latin1");
			if (s.kind === "bytes") w.zigzag(b.length);
			w.raw(b);
			return;
		}
		case "enum":
			w.zigzag(s.symbols.indexOf(String(v)));
			return;
		case "array": {
			const items = v as unknown[];
			if (items.length > 0) w.zigzag(items.length);
			for (const i of items) writeDefault(w, s.items, i);
			w.zigzag(0);
			return;
		}
		case "map": {
			const entries = Object.entries(v as object);
			if (entries.length > 0) w.zigzag(entries.length);
			for (const [k, x] of entries) {
				const b = Buffer.from(k);
				w.zigzag(b.length).raw(b);
				writeDefault(w, s.values, x);
			}
			w.zigzag(0);
			return;
		}
		case "record":
			for (const f of s.fields) writeDefault(w, f.schema, (v as Record<string, unknown>)[f.name] ?? f.default ?? null);
			return;
		case "union": {
			const at = v === null ? s.branches.findIndex((b) => b.kind === "null") : 0;
			w.zigzag(at);
			writeDefault(w, s.branches[at]!, v);
		}
	}
}

const NUMBERS = ["int", "long", "float", "double"];

/** Whether a value written as `w` can be read as `r`. */
const fits = (w: AvroSchema, r: AvroSchema): boolean => {
	if (w.kind === r.kind) return !("name" in w) || w.name.split(".").at(-1) === (r as AvroEnum).name.split(".").at(-1);
	const [from, to] = [NUMBERS.indexOf(w.kind), NUMBERS.indexOf(r.kind)];
	if (from !== -1 && to !== -1) return from <= to;
	return (w.kind === "bytes" && r.kind === "string") || (w.kind === "string" && r.kind === "bytes");
};

/**
 * A function that reads what was written with one schema into a column. The type of the
 * column comes from the reader's schema, which also has the defaults of fields that are missing.
 */
function compile(writer: AvroSchema, reader: AvroSchema, type: DataType): Read {
	const wrong = (): Error => new Error(`cannot read the Avro type ${avroName(writer)} as ${type}`);
	if (writer.kind === "union") {
		const branches = writer.branches.map((b): Read => {
			if (b.kind === "null") return () => null;
			try {
				return compile(b, reader, type);
			} catch (error) {
				// This matters only when a message uses the branch.
				return () => {
					throw error;
				};
			}
		});
		return (r) => pick(branches, r)(r);
	}
	if (writer.kind === "null") return () => null;
	if (reader.kind === "union") {
		const rest = notNull(reader);
		if (rest.length === 1) return compile(writer, rest[0]!, type);
		const same = rest.findIndex((b) => b.kind === writer.kind && fits(writer, b));
		const at = same === -1 ? rest.findIndex((b) => fits(writer, b)) : same;
		if (at === -1) throw wrong();
		const { fields } = type;
		const read = compile(writer, rest[at]!, fields![at]!.type);
		return (r) => {
			const out: Value[] = new Array(fields!.length).fill(null);
			out[at] = read(r);
			return out;
		};
	}
	if (type.kind === "jsonb") return jsonReader(writer) as Read;
	switch (writer.kind) {
		case "boolean":
			if (type.kind !== "boolean") throw wrong();
			return (r) => r.byte() === 1;
		case "int":
		case "long": {
			const unit = unitOf(writer.logical ?? ("logical" in reader ? reader.logical : undefined));
			switch (type.kind) {
				case "int2":
				case "int4": {
					const limit = type.kind === "int2" ? 32768 : 2147483648;
					return (r) => {
						const n = r.small();
						if (n >= limit || n < -limit) throw new Error(`${n} is out of range for ${type}`);
						return n;
					};
				}
				case "int8":
				case "serial":
					return (r) => r.zigzag();
				case "float4":
					return (r) => Math.fround(Number(r.zigzag()));
				case "float8":
					return (r) => Number(r.zigzag());
				case "numeric":
					return (r) => Decimal.fromBigInt(r.zigzag());
				case "date":
					return (r) => r.small();
				case "time":
					return (r) => Number((r.zigzag() * unit) / 1000n);
				case "timestamp":
					return (r) => r.zigzag() * unit;
				case "timestamptz":
					return unit === 1n ? (r) => BigInt.asIntN(64, r.zigzag()) / 1000n : (r) => (r.zigzag() * unit) / 1000n;
				default:
					throw wrong();
			}
		}
		case "float":
		case "double": {
			const read: (r: ByteReader) => number = writer.kind === "float" ? (r) => r.float() : (r) => r.double();
			if (type.kind === "float8") return read;
			if (type.kind === "float4") return (r) => Math.fround(read(r));
			throw wrong();
		}
		case "string":
			if (type.kind === "varchar") return (r) => r.text(r.small());
			if (type.kind === "bytea") return (r) => r.bytes(r.small());
			throw wrong();
		case "bytes":
		case "fixed": {
			const read: (r: ByteReader) => Uint8Array = writer.kind === "fixed" ? (r) => r.bytes(writer.size) : (r) => r.bytes(r.small());
			// A writer may leave out what the bytes stand for. The reader's schema tells it as well.
			const meant = writer.logical === undefined && (reader.kind === "bytes" || reader.kind === "fixed") ? reader : writer;
			switch (type.kind) {
				case "numeric": {
					if (meant.logical !== "decimal") throw wrong();
					const { scale = 0 } = meant;
					return (r) => Decimal.fit(fromSignedBytes(read(r)), scale);
				}
				case "interval":
					if (meant.logical !== "duration" || writer.kind !== "fixed" || writer.size !== 12) throw wrong();
					return (r) => new Interval(r.uint32(), r.uint32(), BigInt(r.uint32()) * 1000n);
				case "varchar":
					return meant.logical === "uuid" ? (r) => uuidText(read(r)) : (r) => new TextDecoder("utf-8", { fatal: true }).decode(read(r));
				case "bytea":
					return read;
				default:
					throw wrong();
			}
		}
		case "enum": {
			if (type.kind !== "varchar") throw wrong();
			if (reader.kind !== "enum") return (r) => pick(writer.symbols, r);
			const known = writer.symbols.map((s) => (reader.symbols.includes(s) ? s : reader.default));
			return (r) => {
				const n = r.small();
				const symbol = known[n];
				if (symbol === undefined) throw new Error(`the enum "${reader.name}" has no symbol "${writer.symbols[n] ?? n}"`);
				return symbol;
			};
		}
		case "array": {
			if (type.kind !== "list") throw wrong();
			const item = compile(writer.items, reader.kind === "array" ? reader.items : writer.items, type.elem!);
			return (r) => {
				const out: Value[] = [];
				blocks(r, () => out.push(item(r)));
				return out;
			};
		}
		case "map": {
			if (type.kind !== "map") throw wrong();
			const value = compile(writer.values, reader.kind === "map" ? reader.values : writer.values, type.value!);
			return (r) => {
				const out = new Map<string, Value>();
				blocks(r, () => out.set(r.text(r.small()), value(r)));
				return [...out].sort((a, b) => compareText(a[0], b[0]));
			};
		}
		case "record": {
			if (type.kind === "numeric" && writer.name === VARIABLE_DECIMAL) {
				const [first, second] = writer.fields;
				if (first?.name !== "scale" || second?.name !== "value") throw wrong();
				return (r) => {
					const scale = r.small();
					const n = fromSignedBytes(r.bytes(r.small()));
					return scale < 0 ? Decimal.fromBigInt(n * 10n ** BigInt(-scale)) : Decimal.fit(n, scale);
				};
			}
			if (type.kind !== "struct") throw wrong();
			return compileRecord(writer, reader.kind === "record" ? reader : writer, type.fields!);
		}
	}
}

/** Reads a record as the values of some of its fields. */
export function compileRecord(writer: AvroRecord, reader: AvroRecord, wanted: readonly ConnectorColumn[]): (r: ByteReader) => Value[] {
	const missing = new Map(wanted.map((c, i) => [i, c]));
	const steps = writer.fields.map((f): { at: number; read: (r: ByteReader) => Value } => {
		const target = reader.fields.find((x) => x.name === f.name) ?? reader.fields.find((x) => x.aliases.includes(f.name));
		const at = wanted.findIndex((c) => c.name === (target ?? f).name);
		if (at === -1) {
			const skip = skipper(f.schema);
			return {
				at,
				read: (r) => {
					skip(r);
					return null;
				},
			};
		}
		missing.delete(at);
		return { at, read: compile(f.schema, target?.schema ?? f.schema, wanted[at]!.type) };
	});
	const start: Value[] = new Array(wanted.length).fill(null);
	for (const [i, c] of missing) {
		const f = reader.fields.find((x) => x.name === c.name);
		if (f?.default !== undefined) start[i] = defaultOf(f.schema, c.type, f.default);
	}
	return (r) => {
		const out = start.slice();
		for (const s of steps) {
			const v = s.read(r);
			if (s.at !== -1) out[s.at] = v;
		}
		return out;
	};
}

/** The first value in a file of Avro's own format, with the schema the file has. */
export function openAvroFile(bytes: Uint8Array): { schema: AvroSchema; data: Uint8Array } {
	const r = new ByteReader(bytes);
	if (Buffer.from(r.bytes(4)).toString("latin1") !== "Obj\u0001") throw new Error("not an Avro file");
	const meta = new Map<string, string>();
	blocks(r, () => meta.set(r.text(r.small()), Buffer.from(r.bytes(r.small())).toString("utf8")));
	r.skip(16);
	r.small();
	const data = r.bytes(r.small());
	const codec = meta.get("avro.codec") ?? "null";
	if (codec !== "null" && codec !== "deflate") throw notSupported(`the Avro codec ${codec}`);
	return { schema: parseAvro(meta.get("avro.schema") ?? ""), data: codec === "null" ? data : inflateRawSync(data) };
}

// ---- writing ----

type Write = (w: ByteWriter, v: Value) => void;

/** Tells which column cannot be written. */
export class FieldError extends Error {
	readonly reason: string;
	readonly path: readonly string[];

	constructor(reason: string, path: readonly string[] = []) {
		super(path.length === 0 ? reason : `encode '${path.join(".")}' error: ${reason}`);
		this.name = "FieldError";
		this.reason = reason;
		this.path = path;
	}

	/** Runs something for a field, and adds its name to the error. */
	static at<T>(name: string, f: () => T): T {
		try {
			return f();
		} catch (error) {
			if (error instanceof FieldError) throw new FieldError(error.reason, [name, ...error.path]);
			throw error;
		}
	}
}

const bytesWriter = (size: number | null) => (w: ByteWriter, b: Uint8Array) => {
	if (size === null) w.zigzag(b.length);
	w.raw(b);
};

/** The schema as text without anything that does not matter, for messages. */
function shown(s: AvroSchema): string {
	const seen = new Set<string>();
	const plain = (x: AvroSchema): unknown => {
		if (x.kind === "union") return x.branches.map(plain);
		if (x.kind === "array") return { type: "array", items: plain(x.items) };
		if (x.kind === "map") return { type: "map", values: plain(x.values) };
		const logical =
			"logical" in x && x.logical !== undefined ? { logicalType: x.logical, ...(x.logical === "decimal" ? { scale: x.scale } : {}) } : {};
		if (!("name" in x)) return x.logical === undefined ? x.kind : { type: x.kind, ...logical };
		if (seen.has(x.name)) return x.name;
		seen.add(x.name);
		if (x.kind === "enum") return { name: x.name, type: "enum", symbols: x.symbols };
		if (x.kind === "fixed") return { name: x.name, type: "fixed", size: x.size, ...logical };
		return { name: x.name, type: "record", fields: x.fields.map((f) => ({ name: f.name, type: plain(f.schema) })) };
	};
	return JSON.stringify(plain(s));
}

function writerOf(type: DataType, schema: AvroSchema): Write {
	if (schema.kind === "union") {
		const { branches } = schema;
		const nullAt = branches.findIndex((b) => b.kind === "null");
		const rest = notNull(schema);
		if (rest.length !== 1 || branches.length > 2) throw new FieldError(`cannot encode ${type} column as ${shown(schema)} field`);
		const at = branches.indexOf(rest[0]!);
		const inner = writerOf(type, rest[0]!);
		return (w, v) => {
			if (v !== null) inner(w.zigzag(at), v);
			else if (nullAt === -1) throw new FieldError("found null but required");
			else w.zigzag(nullAt);
		};
	}
	const inner = present(type, schema);
	return (w, v) => {
		if (v === null) throw new FieldError("found null but required");
		inner(w, v);
	};
}

/** Writes values that are not NULL. */
function present(type: DataType, s: AvroSchema): Write {
	const wrong = () => new FieldError(`cannot encode ${type} column as ${shown(s)} field`);
	const { kind } = s;
	const logical = "logical" in s ? s.logical : undefined;
	const text: Write = (w, v) => {
		const b = Buffer.from(v as string);
		w.zigzag(b.length).raw(b);
	};
	const plain = logical === undefined;
	switch (type.kind) {
		case "boolean":
			if (kind === "boolean") return (w, v) => w.byte(v === true ? 1 : 0);
			break;
		case "varchar":
			if (kind === "string") return text;
			if (kind === "enum") {
				return (w, v) => {
					const at = s.symbols.indexOf(v as string);
					if (at === -1)
						throw new FieldError(
							`Value '${String(v)}' is not a valid enum symbol. Valid symbols are: [${s.symbols.map((x) => JSON.stringify(x)).join(", ")}]`,
						);
					w.zigzag(at);
				};
			}
			break;
		case "jsonb":
			if (kind === "string") return (w, v) => text(w, formatJson(v as Json));
			break;
		case "bytea":
			if (kind === "bytes" && plain) return (w, v) => bytesWriter(null)(w, v as Uint8Array);
			break;
		case "float4":
			if (kind === "float") return (w, v) => w.float(v as number);
			break;
		case "float8":
			if (kind === "double") return (w, v) => w.double(v as number);
			break;
		case "int2":
		case "int4":
			if (kind === "int" && plain) return (w, v) => w.zigzag(v as number);
			break;
		case "int8":
		case "serial":
			if (kind === "long" && plain) return (w, v) => w.zigzag(v as bigint);
			break;
		case "date":
			if (logical === "date") return (w, v) => w.zigzag(v as number);
			break;
		case "time":
			if (logical === "time-micros") return (w, v) => w.zigzag(v as number);
			if (logical === "time-millis") return (w, v) => w.zigzag(Math.floor((v as number) / 1000));
			break;
		case "timestamptz":
			if (logical === "timestamp-micros") return (w, v) => w.zigzag(v as bigint);
			if (logical === "timestamp-millis") return (w, v) => w.zigzag(floorDiv(v as bigint, 1000n));
			break;
		case "interval":
			if (logical === "duration") {
				return (w, v) => {
					const { months, days, usecs } = v as Interval;
					const parts = [months, days, Number(usecs / 1000n)];
					if (parts.some((p) => p < 0 || p > 0xffffffff)) throw new FieldError(`${String(v)} overflows avro duration`);
					for (const p of parts) w.uint32(p);
				};
			}
			break;
		case "numeric":
			if (logical === "decimal" && (kind === "bytes" || kind === "fixed")) {
				const size = kind === "fixed" ? s.size : null;
				const { scale = 0 } = s;
				const put = bytesWriter(size);
				return (w, v) => {
					const d = v as Decimal;
					if (!d.isFinite()) throw new FieldError(`Avro Decimal does not support NaN or Inf, but got ${d}`);
					// Digits that the schema has no room for are dropped.
					const n = d.scale > scale ? d.coefficient / 10n ** BigInt(d.scale - scale) : d.coefficient * 10n ** BigInt(scale - d.scale);
					put(w, signedBytes(n, size ?? undefined));
				};
			}
			break;
		case "struct":
			if (kind === "record") {
				const write = recordWriter(type.fields!, s);
				return (w, v) => write(w, v as Value[]);
			}
			break;
		case "list":
		case "vector":
			if (kind === "array") {
				const item = writerOf(type.kind === "vector" ? DataType.float4 : type.elem!, s.items);
				return (w, v) => {
					const items = v as Value[];
					if (items.length > 0) w.zigzag(items.length);
					for (const i of items) item(w, i);
					w.zigzag(0);
				};
			}
			break;
		case "map":
			if (kind === "map" && type.key!.kind === "varchar") {
				const value = writerOf(type.value!, s.values);
				return (w, v) => {
					const entries = v as [string, Value][];
					if (entries.length > 0) w.zigzag(entries.length);
					for (const [k, x] of entries) {
						text(w, k);
						value(w, x);
					}
					w.zigzag(0);
				};
			}
			break;
	}
	throw wrong();
}

/** Writes a row as a record. Checks first that every column has a field of its type, and that nothing required is missing. */
export function recordWriter(columns: readonly ConnectorColumn[], schema: AvroSchema): (w: ByteWriter, row: readonly Value[]) => void {
	if (schema.kind !== "record") throw new FieldError(`expect avro record but got ${shown(schema)}`);
	const steps: (Write | null)[] = schema.fields.map(() => null);
	const from: number[] = schema.fields.map(() => -1);
	for (const [i, c] of columns.entries()) {
		FieldError.at(c.name, () => {
			const at = schema.fields.findIndex((f) => f.name === c.name);
			if (at === -1) throw new FieldError("field not in avro");
			from[at] = i;
			steps[at] = writerOf(c.type, schema.fields[at]!.schema);
		});
	}
	for (const [i, f] of schema.fields.entries()) {
		if (steps[i] !== null) continue;
		const empty = f.schema.kind === "null" ? 0 : f.schema.kind === "union" ? f.schema.branches.findIndex((b) => b.kind === "null") : -1;
		if (empty === -1)
			FieldError.at(f.name, () => {
				throw new FieldError("field not present but required");
			});
		steps[i] = f.schema.kind === "null" ? () => {} : (w) => w.zigzag(empty);
	}
	return (w, row) => {
		for (const [i, step] of steps.entries()) {
			const at = from[i]!;
			if (at === -1) step!(w, null);
			else FieldError.at(columns[at]!.name, () => step!(w, row[at]!));
		}
	};
}
