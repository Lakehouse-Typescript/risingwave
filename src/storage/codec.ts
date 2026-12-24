import { DataType } from "../types/data-type.ts";
import { floorDiv } from "../types/datetime.ts";
import { Decimal } from "../types/decimal.ts";
import { Interval } from "../types/interval.ts";
import { formatJson, JSON_NULL, type Json, parseJson } from "../types/jsonb.ts";
import { opsOf, type Row, type Value } from "../types/value.ts";
import { Variant, type VariantTag } from "../types/variant.ts";

/** Bytes that grow as they are written. */
export class Writer {
	bytes: Buffer = Buffer.allocUnsafeSlow(1 << 16);
	at = 0;

	/** Makes room for `n` more bytes. */
	room(n: number): void {
		const need = this.at + n;
		if (need <= this.bytes.length) return;
		const next = Buffer.allocUnsafeSlow(Math.max(need, this.bytes.length * 2));
		this.bytes.copy(next, 0, 0, this.at);
		this.bytes = next;
	}

	byte(v: number): void {
		this.room(1);
		this.bytes[this.at++] = v;
	}

	u32(v: number): void {
		this.room(4);
		this.at = this.bytes.writeUInt32LE(v, this.at);
	}

	/** A whole number from 0 up to 2^53. Small ones take less space. */
	varint(v: number): void {
		this.room(8);
		const { bytes } = this;
		let n = v;
		while (n >= 0x80) {
			bytes[this.at++] = (n % 0x80) | 0x80;
			n = Math.floor(n / 0x80);
		}
		bytes[this.at++] = n;
	}

	signed(v: number): void {
		this.varint(v < 0 ? -v * 2 - 1 : v * 2);
	}

	i64(v: bigint): void {
		this.room(8);
		this.at = this.bytes.writeBigInt64LE(v, this.at);
	}

	f64(v: number): void {
		this.room(8);
		this.at = this.bytes.writeDoubleLE(v, this.at);
	}

	f32(v: number): void {
		this.room(4);
		this.at = this.bytes.writeFloatLE(v, this.at);
	}

	text(v: string): void {
		const { length } = v;
		this.room(length * 3 + 8);
		// Short text of ASCII only, by far the most common.
		if (length < 40) {
			const { bytes, at } = this;
			let i = 0;
			for (; i < length; i++) {
				const c = v.charCodeAt(i);
				if (c >= 0x80) break;
				bytes[at + 1 + i] = c;
			}
			if (i === length) {
				bytes[at] = length;
				this.at = at + 1 + length;
				return;
			}
		}
		const size = Buffer.byteLength(v);
		this.varint(size);
		this.at += this.bytes.write(v, this.at, "utf8");
	}

	blob(v: Uint8Array): void {
		this.varint(v.length);
		this.room(v.length);
		this.bytes.set(v, this.at);
		this.at += v.length;
	}

	/** The bytes written so far, which are only good until more is written. */
	done(): Buffer {
		return this.bytes.subarray(0, this.at);
	}
}

export class Reader {
	private readonly bytes: Buffer;
	at: number;

	constructor(bytes: Buffer, at = 0) {
		this.bytes = bytes;
		this.at = at;
	}

	byte(): number {
		return this.bytes[this.at++]!;
	}

	u32(): number {
		const v = this.bytes.readUInt32LE(this.at);
		this.at += 4;
		return v;
	}

	varint(): number {
		let v = 0;
		for (let scale = 1; ; scale *= 0x80) {
			const b = this.bytes[this.at++]!;
			v += (b & 0x7f) * scale;
			if (b < 0x80) return v;
		}
	}

	signed(): number {
		const n = this.varint();
		return n % 2 === 0 ? n / 2 : -(n + 1) / 2;
	}

	i64(): bigint {
		const v = this.bytes.readBigInt64LE(this.at);
		this.at += 8;
		return v;
	}

	f64(): number {
		const v = this.bytes.readDoubleLE(this.at);
		this.at += 8;
		return v;
	}

	f32(): number {
		const v = this.bytes.readFloatLE(this.at);
		this.at += 4;
		return v;
	}

	text(): string {
		const n = this.varint();
		this.at += n;
		return this.bytes.toString("utf8", this.at - n, this.at);
	}

	blob(): Uint8Array {
		const n = this.varint();
		this.at += n;
		return Uint8Array.prototype.slice.call(this.bytes, this.at - n, this.at);
	}
}

interface ValueCodec {
	write(w: Writer, v: NonNullable<Value>): void;
	read(r: Reader): Value;
}

const I64_MAX = 2n ** 63n - 1n;
const I64_MIN = -(2n ** 63n);
/** Marks NaN and the infinities in the place of the scale. */
const SPECIAL = 0x80;
const WIDE = 0x40;

const small: ValueCodec = { write: (w, v) => w.signed(v as number), read: (r) => r.signed() };
const wide: ValueCodec = { write: (w, v) => w.i64(v as bigint), read: (r) => r.i64() };
/** Microseconds and the nanoseconds after them, as nanoseconds alone end in the year 2262. */
const nanos: ValueCodec = {
	write: (w, v) => {
		const micros = floorDiv(v as bigint, 1000n);
		w.i64(micros);
		w.varint(Number((v as bigint) - micros * 1000n));
	},
	read: (r) => r.i64() * 1000n + BigInt(r.varint()),
};
const text: ValueCodec = { write: (w, v) => w.text(v as string), read: (r) => r.text() };

const interval: ValueCodec = {
	write: (w, v) => {
		const i = v as Interval;
		w.signed(i.months);
		w.signed(i.days);
		w.i64(i.usecs);
	},
	read: (r) => new Interval(r.signed(), r.signed(), r.i64()),
};

const decimal: ValueCodec = {
	write(w, v) {
		const d = v as Decimal;
		if (d.special !== 0) {
			w.byte(SPECIAL | d.special);
			return;
		}
		const { coefficient: c } = d;
		if (c >= I64_MIN && c <= I64_MAX) {
			w.byte(d.scale);
			w.i64(c);
		} else {
			w.byte(d.scale | WIDE);
			w.i64(BigInt.asIntN(64, c));
			w.i64(c >> 64n);
		}
	},
	read(r) {
		const head = r.byte();
		if ((head & SPECIAL) !== 0) return new Decimal(0n, 0, (head & 3) as 1 | 2 | 3);
		const low = r.i64();
		if ((head & WIDE) === 0) return new Decimal(low, head);
		return new Decimal((r.i64() << 64n) | BigInt.asUintN(64, low), head & 0x3f);
	},
};

const TAG = {
	null: 0,
	false: 1,
	true: 2,
	int: 3,
	float: 4,
	long: 5,
	big: 6,
	text: 7,
	bytes: 8,
	decimal: 9,
	interval: 10,
	list: 11,
	jsonNull: 12,
	jsonObject: 13,
} as const;

/** Values that carry their type with them, for what aggregates keep. */
const dynamic: ValueCodec = {
	write(w, v) {
		switch (typeof v) {
			case "boolean":
				w.byte(v ? TAG.true : TAG.false);
				return;
			case "number":
				if (Number.isSafeInteger(v) && !Object.is(v, -0)) {
					w.byte(TAG.int);
					w.signed(v);
				} else {
					w.byte(TAG.float);
					w.f64(v);
				}
				return;
			case "bigint":
				if (v >= I64_MIN && v <= I64_MAX) {
					w.byte(TAG.long);
					w.i64(v);
				} else {
					w.byte(TAG.big);
					w.text(String(v));
				}
				return;
			case "string":
				w.byte(TAG.text);
				w.text(v);
				return;
			case "symbol":
				w.byte(TAG.jsonNull);
				return;
		}
		if (v instanceof Decimal) {
			w.byte(TAG.decimal);
			decimal.write(w, v);
		} else if (Array.isArray(v)) {
			w.byte(TAG.list);
			w.varint(v.length);
			for (const x of v as Row) x === null ? w.byte(TAG.null) : dynamic.write(w, x);
		} else if (v instanceof Interval) {
			w.byte(TAG.interval);
			interval.write(w, v);
		} else if (v instanceof Uint8Array) {
			w.byte(TAG.bytes);
			w.blob(v);
		} else {
			w.byte(TAG.jsonObject);
			w.text(formatJson(v as Json));
		}
	},
	read(r) {
		switch (r.byte()) {
			case TAG.null:
				return null;
			case TAG.false:
				return false;
			case TAG.true:
				return true;
			case TAG.int:
				return r.signed();
			case TAG.float:
				return r.f64();
			case TAG.long:
				return r.i64();
			case TAG.big:
				return BigInt(r.text());
			case TAG.text:
				return r.text();
			case TAG.bytes:
				return r.blob();
			case TAG.decimal:
				return decimal.read(r);
			case TAG.interval:
				return interval.read(r);
			case TAG.list:
				return Array.from({ length: r.varint() }, () => dynamic.read(r));
			case TAG.jsonNull:
				return JSON_NULL as Value;
			default:
				return parseJson(r.text()) as Value;
		}
	},
};

const VARIANT_TYPES: Partial<Record<VariantTag, DataType>> = {
	boolean: DataType.boolean,
	int16: DataType.int2,
	int32: DataType.int4,
	int64: DataType.int8,
	double: DataType.float8,
	decimal16: DataType.numeric,
	string: DataType.varchar,
	binary: DataType.bytea,
	date: DataType.date,
	time: DataType.time,
	timestamp_ntz_micros: DataType.timestamp,
	timestamp_micros: DataType.timestamptz,
};

function writeVariant(w: Writer, v: Value): void {
	const { tag, value } = v as Variant;
	w.text(tag);
	if (tag === "array") {
		w.varint((value as Variant[]).length);
		for (const x of value as Variant[]) writeVariant(w, x);
	} else if (tag === "object") {
		const fields = value as Map<string, Variant>;
		w.varint(fields.size);
		for (const [name, x] of fields) {
			w.text(name);
			writeVariant(w, x);
		}
	} else if (tag !== "null") valueCodec(VARIANT_TYPES[tag]!).write(w, value as NonNullable<Value>);
}

function readVariant(r: Reader): Variant {
	const tag = r.text() as VariantTag;
	if (tag === "null") return Variant.null;
	if (tag === "array")
		return new Variant(
			tag,
			Array.from({ length: r.varint() }, () => readVariant(r)),
		);
	if (tag === "object") return new Variant(tag, new Map(Array.from({ length: r.varint() }, () => [r.text(), readVariant(r)] as const)));
	return new Variant(tag, valueCodec(VARIANT_TYPES[tag]!).read(r));
}

function valueCodec(type: DataType): ValueCodec {
	switch (type.kind) {
		case "unknown":
			return dynamic;
		case "boolean":
			return { write: (w, v) => w.byte(v === true ? 1 : 0), read: (r) => r.byte() === 1 };
		case "int2":
		case "int4":
		case "date":
			return small;
		case "time":
			return { write: (w, v) => w.varint(v as number), read: (r) => r.varint() };
		case "int8":
		case "serial":
		case "timestamptz":
			return wide;
		case "timestamp":
			return nanos;
		case "int256":
			return { write: (w, v) => w.text(String(v)), read: (r) => BigInt(r.text()) };
		case "float4":
			return { write: (w, v) => w.f32(v as number), read: (r) => r.f32() };
		case "float8":
			return { write: (w, v) => w.f64(v as number), read: (r) => r.f64() };
		case "numeric":
			return decimal;
		case "interval":
			return interval;
		case "bytea":
			return { write: (w, v) => w.blob(v as Uint8Array), read: (r) => r.blob() };
		case "jsonb":
			return { write: (w, v) => w.text(formatJson(v as Json)), read: (r) => parseJson(r.text()) as Value };
		case "variant":
			return { write: writeVariant, read: readVariant };
		case "list": {
			const elem = nullable(valueCodec(type.elem!));
			return {
				write: (w, v) => {
					w.varint((v as Row).length);
					for (const x of v as Row) elem.write(w, x);
				},
				read: (r) => Array.from({ length: r.varint() }, () => elem.read(r)),
			};
		}
		case "struct": {
			const fields = type.fields!.map((f) => nullable(valueCodec(f.type)));
			return {
				write: (w, v) => {
					for (const [i, f] of fields.entries()) f.write(w, (v as Row)[i]!);
				},
				read: (r) => fields.map((f) => f.read(r)),
			};
		}
		case "map": {
			const key = valueCodec(type.key!);
			const value = nullable(valueCodec(type.value!));
			return {
				write: (w, v) => {
					const entries = v as [NonNullable<Value>, Value][];
					w.varint(entries.length);
					for (const [k, x] of entries) {
						key.write(w, k);
						value.write(w, x);
					}
				},
				read: (r) => Array.from({ length: r.varint() }, (): [Value, Value] => [key.read(r), value.read(r)]),
			};
		}
		case "vector":
			return {
				write: (w, v) => {
					w.varint((v as number[]).length);
					for (const x of v as number[]) w.f32(x);
				},
				read: (r) => Array.from({ length: r.varint() }, () => r.f32()),
			};
		default:
			return text;
	}
}

interface NullableCodec {
	write(w: Writer, v: Value): void;
	read(r: Reader): Value;
}

function nullable(codec: ValueCodec): NullableCodec {
	return {
		write: (w, v) => {
			if (v === null) w.byte(0);
			else {
				w.byte(1);
				codec.write(w, v);
			}
		},
		read: (r) => (r.byte() === 0 ? null : codec.read(r)),
	};
}

/** Writes a part of a key. Whole numbers and times are in order when compared as bytes. */
function keyWriter(type: DataType): (w: Writer, v: NonNullable<Value>) => void {
	switch (type.kind) {
		case "int2":
		case "int4":
		case "date":
			return (w, v) => {
				w.room(4);
				w.at = w.bytes.writeUInt32BE((v as number) + 0x8000_0000, w.at);
			};
		case "int8":
		case "serial":
		case "timestamptz":
			return (w, v) => {
				w.room(8);
				w.at = w.bytes.writeBigUInt64BE((v as bigint) + 0x8000_0000_0000_0000n, w.at);
			};
		case "timestamp":
			return (w, v) => {
				const micros = floorDiv(v as bigint, 1000n);
				w.room(10);
				w.at = w.bytes.writeBigUInt64BE(micros + 0x8000_0000_0000_0000n, w.at);
				w.at = w.bytes.writeUInt16BE(Number((v as bigint) - micros * 1000n), w.at);
			};
		case "varchar":
			return (w, v) => w.text(v as string);
		default: {
			// Values that are equal can differ in how they are written, such as 1.0 and 1.00.
			const { key } = opsOf(type);
			return (w, v) => w.text(String(key(v)));
		}
	}
}

/** Turns the rows of a state into bytes and back. */
export class RowCodec {
	private readonly codecs: readonly ValueCodec[];
	private readonly key: readonly { readonly column: number; readonly write: (w: Writer, v: NonNullable<Value>) => void }[];
	private readonly nullBytes: number;

	constructor(types: readonly DataType[], key: readonly number[]) {
		this.codecs = types.map(valueCodec);
		this.key = key.map((column) => ({ column, write: keyWriter(types[column]!) }));
		this.nullBytes = (types.length + 7) >> 3;
	}

	writeKey(w: Writer, row: Row): void {
		for (const { column, write } of this.key) {
			const v = row[column]!;
			w.byte(v === null ? 0 : 1);
			if (v !== null) write(w, v);
		}
	}

	writeRow(w: Writer, row: Row): void {
		const { codecs, nullBytes } = this;
		w.room(nullBytes);
		const nulls = w.at;
		w.bytes.fill(0, nulls, nulls + nullBytes);
		w.at += nullBytes;
		for (let i = 0; i < codecs.length; i++) {
			const v = row[i]!;
			if (v === null) w.bytes[nulls + (i >> 3)]! |= 1 << (i & 7);
			else codecs[i]!.write(w, v);
		}
	}

	read(bytes: Buffer, at: number): Row {
		const { codecs, nullBytes } = this;
		const r = new Reader(bytes, at + nullBytes);
		const out: Value[] = new Array(codecs.length);
		for (let i = 0; i < codecs.length; i++) out[i] = (bytes[at + (i >> 3)]! & (1 << (i & 7))) === 0 ? codecs[i]!.read(r) : null;
		return out;
	}
}
