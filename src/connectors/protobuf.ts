import { DataType } from "../types/data-type.ts";
import { Decimal } from "../types/decimal.ts";
import type { Interval } from "../types/interval.ts";
import { formatJson, JSON_NULL, type Json, JsonObject } from "../types/jsonb.ts";
import { opsOf, type Value, valueToText } from "../types/value.ts";
import { FieldError } from "./avro.ts";
import { ByteReader, ByteWriter } from "./bytes.ts";
import type { ConnectorColumn } from "./connector.ts";
import type { ProtoField, ProtoMessage, ProtoScalar } from "./proto-schema.ts";

// Wire types.
const VARINT = 0;
const FIXED64 = 1;
const LENGTH = 2;
const GROUP = 3;
const GROUP_END = 4;
const FIXED32 = 5;

const NUMERIC: Readonly<Record<ProtoScalar, DataType>> = {
	bool: DataType.boolean,
	double: DataType.float8,
	float: DataType.float4,
	int32: DataType.int4,
	sint32: DataType.int4,
	sfixed32: DataType.int4,
	int64: DataType.int8,
	sint64: DataType.int8,
	sfixed64: DataType.int8,
	uint32: DataType.int8,
	fixed32: DataType.int8,
	uint64: DataType.numeric,
	fixed64: DataType.numeric,
	string: DataType.varchar,
	bytes: DataType.bytea,
};

/** The key and the value of the entries of a map field. */
const entryOf = (m: ProtoMessage): { key: ProtoField; value: ProtoField } => ({
	key: m.fields.find((f) => f.number === 1)!,
	value: m.fields.find((f) => f.number === 2)!,
});

const kindOf = (f: ProtoField): string => f.message?.name ?? f.enum?.name ?? f.scalar!;

/** The SQL type of a field. Messages that are named in `asJson` become jsonb. */
function fieldType(f: ProtoField, parent: ProtoMessage, asJson: ReadonlySet<string>, above: readonly string[]): DataType {
	const { message } = f;
	const place = `${f.name}(${parent.name}.${f.name})`;
	if (message === undefined) {
		const type = f.scalar === undefined ? DataType.varchar : NUMERIC[f.scalar];
		return f.repeated ? DataType.list(type) : type;
	}
	if (above.includes(place)) {
		throw new Error(
			`circular reference detected: ${above.join("->")}, conflict with ${place}. Adding "${message.name}" to "messages_as_jsonb" may help.`,
		);
	}
	const path = [...above, place];
	if (message.mapEntry) {
		const { key, value } = entryOf(message);
		return DataType.map(fieldType(key, message, asJson, path), fieldType(value, message, asJson, path));
	}
	const type = asJson.has(message.name)
		? DataType.jsonb
		: DataType.struct(message.fields.map((x) => ({ name: x.name, type: fieldType(x, message, asJson, path) })));
	return f.repeated ? DataType.list(type) : type;
}

/** The columns that a message makes. */
export const protoColumns = (m: ProtoMessage, asJson: ReadonlySet<string>): ConnectorColumn[] =>
	m.fields.map((f) => ({ name: f.name, type: fieldType(f, m, asJson, []) }));

// ---- reading ----

type Read = (r: ByteReader) => Value;

const wireOf = (s: ProtoScalar | undefined): number => {
	switch (s) {
		case "string":
		case "bytes":
			return LENGTH;
		case "double":
		case "fixed64":
		case "sfixed64":
			return FIXED64;
		case "float":
		case "fixed32":
		case "sfixed32":
			return FIXED32;
		default:
			return VARINT;
	}
};

/** The low 32 bits. */
const int32 = (n: number | bigint): number => (typeof n === "number" ? n | 0 : Number(BigInt.asIntN(32, n)));
const unsigned64 = (n: number | bigint): Decimal => new Decimal(BigInt(n), 0);

const SCALAR: Readonly<Record<ProtoScalar, Read>> = {
	bool: (r) => Number(r.varint()) !== 0,
	int32: (r) => int32(r.varint()),
	sint32: (r) => {
		const n = Number(BigInt.asUintN(32, BigInt(r.varint())));
		return (n >>> 1) ^ -(n & 1);
	},
	uint32: (r) => BigInt.asUintN(32, BigInt(r.varint())),
	int64: (r) => BigInt.asIntN(64, BigInt(r.varint())),
	sint64: (r) => r.zigzag(),
	uint64: (r) => unsigned64(r.varint()),
	fixed32: (r) => BigInt(r.uint32()),
	sfixed32: (r) => r.int32(),
	fixed64: (r) => unsigned64(r.uint64()),
	sfixed64: (r) => r.int64(),
	float: (r) => r.float(),
	double: (r) => r.double(),
	string: (r) => r.text(r.length()),
	bytes: (r) => r.bytes(r.length()),
};

const EMPTY: Readonly<Record<ProtoScalar, Value>> = {
	bool: false,
	int32: 0,
	sint32: 0,
	sfixed32: 0,
	uint32: 0n,
	fixed32: 0n,
	int64: 0n,
	sint64: 0n,
	sfixed64: 0n,
	uint64: Decimal.ZERO,
	fixed64: Decimal.ZERO,
	float: 0,
	double: 0,
	string: "",
	bytes: new Uint8Array(0),
};

/** Moves over a field that is not known. */
function skip(r: ByteReader, wire: number, number: number): void {
	switch (wire) {
		case VARINT:
			r.varint();
			return;
		case FIXED64:
			r.skip(8);
			return;
		case LENGTH:
			r.skip(r.length());
			return;
		case FIXED32:
			r.skip(4);
			return;
		case GROUP:
			for (;;) {
				const tag = Number(r.varint());
				if ((tag & 7) === GROUP_END) {
					if (tag >>> 3 !== number) break;
					return;
				}
				skip(r, tag & 7, tag >>> 3);
			}
	}
	throw new Error("the message is not valid Protobuf");
}

/** A field that a column is made of. */
interface Slot {
	readonly at: number;
	readonly field: ProtoField;
	readonly map: { key: Read; value: Read; emptyKey: Value; emptyValue: () => Value; keyWire: number; valueWire: number } | null;
	/** Reads one value. */
	readonly read: Read;
	readonly wire: number;
}

/** Told about a column that cannot be read. */
export type OnBad = (column: number, error: Error) => void;

/** Runs `f` with the reader limited to the next `n` bytes. */
function within<T>(r: ByteReader, n: number, f: () => T): T {
	const { end } = r;
	r.end = r.at + n;
	try {
		const out = f();
		if (r.at !== r.end) throw new Error("a part of the message has the wrong length");
		return out;
	} finally {
		r.end = end;
	}
}

/** Reads a message up to its end as the values of some of its fields. */
function reader(
	m: ProtoMessage,
	wanted: readonly ConnectorColumn[],
	asJson: ReadonlySet<string>,
): (r: ByteReader, group: number, bad?: OnBad) => Value[] {
	const slots = new Map<number, Slot>();
	const empties: (() => Value)[] = wanted.map(() => () => null);
	for (const [at, c] of wanted.entries()) {
		const field = m.fields.find((f) => f.name === c.name);
		if (field === undefined) continue;
		const { map, read, wire } = valueReader(field, c.type, asJson);
		slots.set(field.number, { at, field, map, read, wire });
		empties[at] = field.repeated ? () => [] : field.presence ? () => null : emptyOf(field);
	}
	return (r, group, bad) => {
		const out: Value[] = new Array(wanted.length).fill(null);
		const seen: (Uint8Array | true | undefined)[] = new Array(wanted.length);
		const maps: (Map<unknown, [Value, Value]> | undefined)[] = [];
		const failed = new Set<number>();
		while (r.at < r.end) {
			const tag = Number(r.varint());
			const wire = tag & 7;
			const number = tag >>> 3;
			if (wire === GROUP_END && number === group) {
				group = 0;
				break;
			}
			const slot = slots.get(number);
			if (slot === undefined) {
				skip(r, wire, number);
				continue;
			}
			const { at, field, map } = slot;
			const from = r.at;
			try {
				if (map !== null) {
					let k: Value = map.emptyKey;
					let v: Value | undefined;
					within(r, r.length(), () => {
						while (r.at < r.end) {
							const t = Number(r.varint());
							if (t === (8 | map.keyWire)) k = map.key(r);
							else if (t === (16 | map.valueWire)) v = map.value(r);
							else skip(r, t & 7, t >>> 3);
						}
					});
					maps[at] ??= new Map();
					maps[at].set(k instanceof Decimal ? k.key() : k, [k, v === undefined ? map.emptyValue() : v]);
					seen[at] = true;
				} else if (field.repeated) {
					const list = (out[at] ??= []) as Value[];
					seen[at] = true;
					if (wire === slot.wire) list.push(slot.read(r));
					// Numbers can come packed even when the schema does not say so, and the other way round.
					else if (wire === LENGTH)
						within(r, r.length(), () => {
							while (r.at < r.end) list.push(slot.read(r));
						});
					else throw new Error("the message is not valid Protobuf");
				} else {
					if (wire !== slot.wire) throw new Error(`field ${field.name} is written as something else than its schema says`);
					// A message that comes in several parts is all of them together.
					const before = seen[at];
					if (field.message !== undefined && before instanceof Uint8Array && !field.group) {
						const n = r.length();
						const whole = Buffer.concat([before, r.view(r.at, r.at + n)]);
						r.skip(n);
						const w = new ByteWriter().varint(whole.length).raw(whole);
						out[at] = slot.read(new ByteReader(w.finish()));
						seen[at] = whole;
					} else {
						if (field.message !== undefined && !field.group) {
							const n = r.length();
							seen[at] = r.view(r.at, r.at + n);
							r.at = from;
						} else seen[at] = true;
						out[at] = slot.read(r);
					}
				}
			} catch (error) {
				if (bad === undefined) throw error;
				// The next field starts at a known place all the same.
				r.at = from;
				skip(r, wire, number);
				failed.add(at);
				bad(at, error as Error);
			}
		}
		if (group !== 0) throw new Error("the message ends too early");
		for (const [at, empty] of empties.entries()) {
			if (failed.has(at)) out[at] = null;
			else if (seen[at] === undefined) out[at] = empty();
			else if (maps[at] !== undefined) {
				const { compare } = opsOf(wanted[at]!.type.key!);
				out[at] = [...maps[at].values()].sort((a, b) => compare(a[0], b[0]));
			}
		}
		return out;
	};
}

const emptyOf = (f: ProtoField): (() => Value) => (f.scalar === undefined ? () => f.enum?.first ?? null : () => EMPTY[f.scalar!]);

function valueReader(f: ProtoField, type: DataType, asJson: ReadonlySet<string>): Pick<Slot, "map" | "read" | "wire"> {
	const { message } = f;
	const wrong = () => new Error(`cannot read the Protobuf type ${kindOf(f)} as ${type}`);
	if (message?.mapEntry === true) {
		if (type.kind !== "map") throw wrong();
		const { key, value } = entryOf(message);
		const k = valueReader(key, type.key!, asJson);
		const v = valueReader(value, type.value!, asJson);
		const none = () => {
			throw wrong();
		};
		// A map whose value is a message has an empty one when it is missing.
		const emptyValue = value.message === undefined ? emptyOf(value) : () => v.read(new ByteReader(new Uint8Array(1)));
		return {
			read: none,
			wire: LENGTH,
			map: { key: k.read, value: v.read, emptyKey: emptyOf(key)(), emptyValue, keyWire: k.wire, valueWire: v.wire },
		};
	}
	const one = f.repeated ? type.elem : type;
	if (one === undefined || (f.repeated && type.kind !== "list")) throw wrong();
	if (message !== undefined) {
		const wire = f.group ? GROUP : LENGTH;
		if (one.kind === "jsonb")
			return {
				map: null,
				wire,
				read: f.group ? (r) => jsonOf(message, r, f.number) as Value : (r) => within(r, r.length(), () => jsonOf(message, r, 0)) as Value,
			};
		if (one.kind !== "struct") throw wrong();
		const read = reader(message, one.fields!, asJson);
		return { map: null, wire, read: f.group ? (r) => read(r, f.number) : (r) => within(r, r.length(), () => read(r, 0)) };
	}
	if (f.enum !== undefined) {
		const { names, name } = f.enum;
		if (one.kind !== "varchar") throw wrong();
		return {
			map: null,
			wire: VARINT,
			read: (r) => {
				const n = int32(r.varint());
				const found = names.get(n);
				if (found === undefined) throw new Error(`unknown enum index ${n} of enum ${name}`);
				return found;
			},
		};
	}
	if (!one.equals(NUMERIC[f.scalar!])) throw wrong();
	return { map: null, wire: wireOf(f.scalar), read: SCALAR[f.scalar!] };
}

/** A function that reads whole messages. A column that cannot be read is NULL, and `bad` is told why. */
export function protoReader(
	m: ProtoMessage,
	columns: readonly ConnectorColumn[],
	asJson: ReadonlySet<string>,
): (bytes: Uint8Array, start: number, bad: OnBad) => Value[] {
	const read = reader(m, columns, asJson);
	return (bytes, start, bad) => read(new ByteReader(bytes, start), 0, bad);
}

// ---- JSON ----

const jsonFloat = (n: number): Json => (Number.isNaN(n) ? "NaN" : n === Infinity ? "Infinity" : n === -Infinity ? "-Infinity" : n);

const jsonScalar = (s: ProtoScalar, v: Value): Json => {
	switch (s) {
		case "int64":
		case "sint64":
		case "sfixed64":
		case "uint64":
		case "fixed64":
			return String(v);
		case "bytes":
			return Buffer.from(v as Uint8Array).toString("base64");
		case "float":
		case "double":
			return jsonFloat(v as number);
		case "int32":
		case "sint32":
		case "sfixed32":
			return BigInt(v as number);
		default:
			return v as Json;
	}
};

/** Fraction of a second with 0, 3, 6 or 9 digits. */
const fraction = (nanos: number): string => {
	if (nanos === 0) return "";
	const digits = String(nanos).padStart(9, "0");
	return `.${digits.endsWith("000000") ? digits.slice(0, 3) : digits.endsWith("000") ? digits.slice(0, 6) : digits}`;
};

const WRAPPERS = new Set(
	["DoubleValue", "FloatValue", "Int64Value", "UInt64Value", "Int32Value", "UInt32Value", "BoolValue", "StringValue", "BytesValue"].map(
		(n) => `google.protobuf.${n}`,
	),
);

/** A message in the JSON form that Protobuf defines. */
function jsonOf(m: ProtoMessage, r: ByteReader, group: number): Json {
	const values = new Map<ProtoField, Json>();
	let ended = group === 0;
	const enumJson = (f: ProtoField, n: number): Json =>
		f.enum!.name === "google.protobuf.NullValue" ? JSON_NULL : (f.enum!.names.get(n) ?? BigInt(n));
	const one = (f: ProtoField): Json => {
		if (f.message !== undefined) return f.group ? jsonOf(f.message, r, f.number) : within(r, r.length(), () => jsonOf(f.message!, r, 0));
		return f.enum !== undefined ? enumJson(f, int32(r.varint())) : jsonScalar(f.scalar!, SCALAR[f.scalar!](r));
	};
	while (r.at < r.end) {
		const tag = Number(r.varint());
		const wire = tag & 7;
		if (wire === GROUP_END && tag >>> 3 === group) {
			ended = true;
			break;
		}
		const f = m.fields.find((x) => x.number === tag >>> 3);
		if (f === undefined) {
			skip(r, wire, tag >>> 3);
			continue;
		}
		const own = f.message === undefined ? wireOf(f.scalar) : f.group ? GROUP : LENGTH;
		if (f.message?.mapEntry === true) {
			const { key, value } = entryOf(f.message);
			let k = String(jsonScalar(key.scalar!, EMPTY[key.scalar!]));
			let v: Json | undefined;
			within(r, r.length(), () => {
				while (r.at < r.end) {
					const t = Number(r.varint());
					if (t >>> 3 === 1) k = String(one(key));
					else if (t >>> 3 === 2) v = one(value);
					else skip(r, t & 7, t >>> 3);
				}
			});
			v ??=
				value.message !== undefined
					? jsonOf(value.message, new ByteReader(new Uint8Array(0)), 0)
					: value.enum !== undefined
						? value.enum.first
						: jsonScalar(value.scalar!, EMPTY[value.scalar!]);
			const before = values.get(f) as JsonObject | undefined;
			values.set(f, new JsonObject([...(before?.entries ?? []), [k, v]]));
		} else if (f.repeated) {
			const list = (values.get(f) as Json[] | undefined) ?? [];
			if (wire === own) list.push(one(f));
			else if (wire === LENGTH)
				within(r, r.length(), () => {
					while (r.at < r.end) list.push(one(f));
				});
			else throw new Error("the message is not valid Protobuf");
			values.set(f, list);
		} else if (wire !== own) throw new Error(`field ${f.name} is written as something else than its schema says`);
		else values.set(f, one(f));
	}
	if (!ended) throw new Error("the message ends too early");
	const by = (name: string): Json | undefined => [...values].find(([f]) => f.name === name)?.[1];
	switch (m.name) {
		case "google.protobuf.Timestamp":
			return `${new Date(Number(by("seconds") ?? 0) * 1000).toISOString().slice(0, 19)}${fraction(Number(by("nanos") ?? 0))}Z`;
		case "google.protobuf.Duration": {
			const [seconds, nanos] = [Number(by("seconds") ?? 0), Number(by("nanos") ?? 0)];
			return `${seconds < 0 || nanos < 0 ? "-" : ""}${Math.abs(seconds)}${fraction(Math.abs(nanos))}s`;
		}
		case "google.protobuf.FieldMask":
			return ((by("paths") as string[] | undefined) ?? []).map((p) => p.replace(/_(.)/g, (_, c: string) => c.toUpperCase())).join(",");
		case "google.protobuf.Struct":
			return by("fields") ?? new JsonObject([]);
		case "google.protobuf.ListValue":
			return by("values") ?? [];
		case "google.protobuf.Value":
			return [...values.values()].at(-1) ?? JSON_NULL;
	}
	if (WRAPPERS.has(m.name)) return by("value") ?? jsonScalar(m.fields[0]!.scalar!, EMPTY[m.fields[0]!.scalar!]);
	// What has its default and cannot tell that it was given is left out.
	const given = [...values].filter(([f, v]) => {
		if (f.presence) return true;
		if (f.repeated) return Array.isArray(v) ? v.length > 0 : true;
		return f.enum !== undefined ? v !== f.enum.first : formatJson(v) !== formatJson(jsonScalar(f.scalar!, EMPTY[f.scalar!]));
	});
	return new JsonObject(given.map(([f, v]) => [f.jsonName, v] as const));
}

// ---- writing ----

type Write = (w: ByteWriter, v: Value) => void;

const tagOf = (f: ProtoField, wire: number): number => f.number * 8 + wire;

/** Writes one value of a field, without its tag. */
function valueWriter(type: DataType, f: ProtoField): Write {
	const wrong = () =>
		new FieldError(`cannot encode ${type} column as ${f.repeated && f.message?.mapEntry !== true ? "repeated " : ""}${kindOf(f)} field`);
	const { scalar: s } = f;
	const text: Write = (w, v) => {
		const b = Buffer.from(v as string);
		w.varint(b.length).raw(b);
	};
	const shown: Write = (w, v) => text(w, valueToText(type, v, "UTC"));
	const whole = (): Write => {
		if (s === "int32" || s === "int64") return (w, v) => w.varint(BigInt(v as number | bigint));
		if (s === "sint32" || s === "sint64") return (w, v) => w.zigzag(BigInt(v as number | bigint));
		return s === "sfixed32" ? (w, v) => w.int32(Number(v)) : (w, v) => w.int64(BigInt(v as number | bigint));
	};
	const small = s === "int32" || s === "sint32" || s === "sfixed32";
	const large = s === "int64" || s === "sint64" || s === "sfixed64";
	switch (type.kind) {
		case "boolean":
			if (s === "bool") return (w, v) => w.byte(v === true ? 1 : 0);
			break;
		case "varchar":
			if (s === "string") return text;
			if (f.enum !== undefined) {
				const { numbers, name } = f.enum;
				return (w, v) => {
					const n = numbers.get(v as string);
					if (n === undefined) throw new FieldError(`'${String(v)}' not in enum ${name.split(".").at(-1)}`);
					w.varint(BigInt(n));
				};
			}
			break;
		case "bytea":
			if (s === "bytes") return (w, v) => w.varint((v as Uint8Array).length).raw(v as Uint8Array);
			break;
		case "float4":
			if (s === "float") return (w, v) => w.float(v as number);
			break;
		case "float8":
			if (s === "double") return (w, v) => w.double(v as number);
			break;
		case "int4":
			if (small) return whole();
			break;
		case "int2":
			if (s === "int64") return whole();
			break;
		case "int8":
			if (large) return whole();
			break;
		case "serial":
			if (s === "int64") return whole();
			break;
		case "date":
			if (s === "int32") return whole();
			break;
		case "jsonb":
			if (s === "string") return (w, v) => text(w, formatJson(v as Json));
			break;
		case "timestamptz":
			if (f.message?.name === "google.protobuf.Timestamp") {
				return (w, v) => {
					const micros = v as bigint;
					const rest = ((micros % 1_000_000n) + 1_000_000n) % 1_000_000n;
					const inner = new ByteWriter();
					const seconds = (micros - rest) / 1_000_000n;
					if (seconds !== 0n) inner.byte(8).varint(seconds);
					if (rest !== 0n) inner.byte(16).varint(rest * 1000n);
					w.varint(inner.length).raw(inner.finish());
				};
			}
			if (s === "string") return shown;
			break;
		case "time":
		case "timestamp":
		case "numeric":
			if (s === "string") return shown;
			break;
		case "interval":
			if (s === "string") return (w, v) => text(w, (v as Interval).toIso());
			break;
		case "struct":
			if (f.message !== undefined && !f.message.mapEntry) {
				const write = protoWriter(type.fields!, f.message);
				return (w, v) => {
					const inner = new ByteWriter();
					write(inner, v as Value[]);
					w.varint(inner.length).raw(inner.finish());
				};
			}
			break;
	}
	throw wrong();
}

/** Writes a field with its tag, or nothing when it has its default. */
function fieldWriter(type: DataType, f: ProtoField): Write {
	if (f.group) throw new FieldError("proto group not supported yet");
	const wrong = () =>
		new FieldError(`cannot encode ${type} column as ${f.repeated && f.message?.mapEntry !== true ? "repeated " : ""}${kindOf(f)} field`);
	const wire = f.message === undefined ? wireOf(f.scalar) : LENGTH;
	if (f.message?.mapEntry === true) {
		if (type.kind !== "map") throw wrong();
		const { key, value } = entryOf(f.message);
		const k = valueWriter(type.key!, key);
		const v = valueWriter(type.value!, value);
		return (w, pairs) => {
			for (const [a, b] of pairs as [Value, Value][]) {
				if (b === null) throw new FieldError("map containing null not allowed");
				const inner = new ByteWriter();
				k(inner.varint(tagOf(key, wireOf(key.scalar))), a);
				v(inner.varint(tagOf(value, value.message === undefined ? wireOf(value.scalar) : LENGTH)), b);
				w.varint(tagOf(f, LENGTH)).varint(inner.length).raw(inner.finish());
			}
		};
	}
	if (f.repeated) {
		if (type.kind !== "list" && type.kind !== "vector") throw wrong();
		const one = valueWriter(type.kind === "vector" ? DataType.float4 : type.elem!, f);
		return (w, items) => {
			const list = items as Value[];
			if (list.includes(null)) throw new FieldError("array containing null not allowed as repeated field");
			if (list.length === 0) return;
			if (!f.packed) {
				for (const v of list) one(w.varint(tagOf(f, wire)), v);
				return;
			}
			const inner = new ByteWriter();
			for (const v of list) one(inner, v);
			w.varint(tagOf(f, LENGTH)).varint(inner.length).raw(inner.finish());
		};
	}
	const one = valueWriter(type, f);
	if (f.presence) return (w, v) => one(w.varint(tagOf(f, wire)), v);
	return (w, v) => {
		const inner = new ByteWriter();
		one(inner, v);
		const bytes = inner.finish();
		// Zero, false and the empty text are what a reader has for a missing field.
		if (bytes.every((b) => b === 0)) return;
		w.varint(tagOf(f, wire)).raw(bytes);
	};
}

/** Writes a row as a message. Checks first that every column has a field of its type. */
export function protoWriter(columns: readonly ConnectorColumn[], m: ProtoMessage): (w: ByteWriter, row: readonly Value[]) => void {
	const steps = columns.map((c) =>
		FieldError.at(c.name, () => {
			const f = m.fields.find((x) => x.name === c.name);
			if (f === undefined) throw new FieldError("field not in proto");
			if (f.required) throw new FieldError("`required` not supported");
			return { number: f.number, write: fieldWriter(c.type, f) };
		}),
	);
	const order = steps.map((_, i) => i).sort((a, b) => steps[a]!.number - steps[b]!.number);
	return (w, row) => {
		for (const i of order) {
			const v = row[i]!;
			if (v !== null) FieldError.at(columns[i]!.name, () => steps[i]!.write(w, v));
		}
	};
}
