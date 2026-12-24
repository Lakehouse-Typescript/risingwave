import { invalidInput, notSupported, RisingWaveError, SqlState } from "../errors.ts";
import { DataType } from "../types/data-type.ts";
import { floorDiv } from "../types/datetime.ts";
import { Decimal } from "../types/decimal.ts";
import { Interval } from "../types/interval.ts";
import { compactJson, type Json, parseJson } from "../types/jsonb.ts";
import type { Row, Value } from "../types/value.ts";
import { valueToText } from "../types/value.ts";
import { Variant } from "../types/variant.ts";

const DAYS_TO_2000 = 10_957;
const USECS_TO_2000 = BigInt(DAYS_TO_2000) * 86_400_000_000n;

function sized(size: number, write: (b: Buffer) => void): Buffer {
	const b = Buffer.alloc(size);
	write(b);
	return b;
}

function numeric(d: Decimal): Buffer {
	if (d.special !== 0) return sized(8, (b) => b.writeUInt16BE(d.special === 1 ? 0xc000 : d.special === 2 ? 0xd000 : 0xf000, 4));
	const negative = d.coefficient < 0n;
	let digits = String(negative ? -d.coefficient : d.coefficient);
	const scale = Math.max(d.scale, 0);
	// Groups of four digits on both sides of the decimal point.
	digits = digits.padStart(scale + 1, "0");
	const whole = digits.slice(0, digits.length - scale);
	const left = whole.padStart(Math.ceil(whole.length / 4) * 4, "0");
	const right = digits.slice(digits.length - scale).padEnd(Math.ceil(scale / 4) * 4, "0");
	const groups = ((left + (scale > 0 ? right : "")).match(/.{4}/g) ?? []).map(Number);
	let weight = left.length / 4 - 1;
	while (groups.length > 0 && groups[0] === 0) {
		groups.shift();
		weight--;
	}
	if (groups.every((g) => g === 0)) groups.length = 0;
	return sized(8 + 2 * groups.length, (b) => {
		b.writeUInt16BE(groups.length, 0);
		b.writeInt16BE(groups.length === 0 ? 0 : weight, 2);
		b.writeUInt16BE(negative && groups.length > 0 ? 0x4000 : 0, 4);
		b.writeUInt16BE(scale, 6);
		for (const [i, g] of groups.entries()) b.writeUInt16BE(g, 8 + 2 * i);
	});
}

function readNumeric(b: Buffer): Decimal {
	const n = b.readUInt16BE(0);
	const weight = b.readInt16BE(2);
	const sign = b.readUInt16BE(4);
	const scale = b.readUInt16BE(6);
	if (sign === 0xc000) return Decimal.NaN;
	if (sign === 0xd000) return Decimal.INFINITY;
	if (sign === 0xf000) return Decimal.NEG_INFINITY;
	let digits = "";
	for (let i = 0; i < n; i++) digits += String(b.readUInt16BE(8 + 2 * i)).padStart(4, "0");
	const exponent = (weight + 1) * 4;
	const whole = exponent <= 0 ? "0" : digits.slice(0, exponent).padEnd(exponent, "0");
	const fraction = (exponent <= 0 ? "0".repeat(-exponent) + digits : digits.slice(exponent)).slice(0, scale).padEnd(scale, "0");
	return Decimal.parse(`${sign === 0x4000 ? "-" : ""}${whole}${scale > 0 ? `.${fraction}` : ""}`);
}

/** The element type of an array of any depth, and the lengths of its dimensions. */
function shape(type: DataType, v: readonly Value[]): { elem: DataType; lengths: number[]; flat: Value[] } {
	let elem = type.elem!;
	let flat: Value[] = [...v];
	const lengths = v.length === 0 ? [] : [v.length];
	while (elem.kind === "list") {
		const first = flat[0] as readonly Value[] | null | undefined;
		const n = first?.length ?? 0;
		if (flat.some((x) => x === null || (x as Row).length !== n))
			throw notSupported("an array with parts of different lengths in the binary format");
		if (flat.length > 0) lengths.push(n);
		flat = flat.flat() as Value[];
		elem = elem.elem!;
	}
	return { elem, lengths: flat.length === 0 ? [] : lengths, flat };
}

const field = (v: Buffer | null): Buffer => {
	const length = Buffer.alloc(4);
	length.writeInt32BE(v === null ? -1 : v.length);
	return v === null ? length : Buffer.concat([length, v]);
};

/** A value in the binary format of PostgreSQL. */
export function toBinary(type: DataType, v: Value, zone: string): Buffer {
	switch (type.kind) {
		case "boolean":
			return Buffer.from([v ? 1 : 0]);
		case "int2":
			return sized(2, (b) => b.writeInt16BE(v as number));
		case "int4":
			return sized(4, (b) => b.writeInt32BE(v as number));
		case "int8":
		case "serial":
			return sized(8, (b) => b.writeBigInt64BE(v as bigint));
		case "float4":
			return sized(4, (b) => b.writeFloatBE(v as number));
		case "float8":
			return sized(8, (b) => b.writeDoubleBE(v as number));
		case "numeric":
			return numeric(v as Decimal);
		case "bytea":
			return Buffer.from(v as Uint8Array);
		case "date":
			return sized(4, (b) => b.writeInt32BE((v as number) - DAYS_TO_2000));
		case "time":
			return sized(8, (b) => b.writeBigInt64BE(BigInt(v as number)));
		case "timestamp":
			return sized(8, (b) => b.writeBigInt64BE(floorDiv(v as bigint, 1000n) - USECS_TO_2000));
		case "timestamptz":
			return sized(8, (b) => b.writeBigInt64BE((v as bigint) - USECS_TO_2000));
		case "interval": {
			const i = v as Interval;
			return sized(16, (b) => {
				b.writeBigInt64BE(i.usecs);
				b.writeInt32BE(i.days, 8);
				b.writeInt32BE(i.months, 12);
			});
		}
		case "jsonb":
			return Buffer.concat([Buffer.from([1]), Buffer.from(compactJson(v as Json))]);
		case "variant":
			return Buffer.from(String(v));
		case "list": {
			const { elem, lengths, flat } = shape(type, v as Row);
			const head = Buffer.alloc(12 + 8 * lengths.length);
			head.writeInt32BE(lengths.length);
			head.writeInt32BE(flat.includes(null) ? 1 : 0, 4);
			head.writeUInt32BE(elem.oid, 8);
			for (const [i, n] of lengths.entries()) {
				head.writeInt32BE(n, 12 + 8 * i);
				head.writeInt32BE(1, 16 + 8 * i);
			}
			return Buffer.concat([head, ...flat.map((x) => field(x === null ? null : toBinary(elem, x, zone)))]);
		}
		case "struct": {
			const fields = type.fields!;
			const head = sized(4, (b) => b.writeInt32BE(fields.length));
			const parts = fields.map((f, i) => {
				const x = (v as Row)[i]!;
				return Buffer.concat([sized(4, (b) => b.writeUInt32BE(f.type.oid)), field(x === null ? null : toBinary(f.type, x, zone))]);
			});
			return Buffer.concat([head, ...parts]);
		}
		default:
			return Buffer.from(valueToText(type, v, zone));
	}
}

function need(b: Buffer, size: number, type: DataType): void {
	if (b.length !== size)
		throw new RisingWaveError(SqlState.InvalidTextRepresentation, `a binary value of type ${type} has ${size} bytes, not ${b.length}`);
}

/** Reads a value in the binary format of PostgreSQL. */
export function fromBinary(type: DataType, b: Buffer): Value {
	switch (type.kind) {
		case "boolean":
			need(b, 1, type);
			return b[0] !== 0;
		case "int2":
			need(b, 2, type);
			return b.readInt16BE();
		case "int4":
			need(b, 4, type);
			return b.readInt32BE();
		case "int8":
		case "serial":
			need(b, 8, type);
			return b.readBigInt64BE();
		case "float4":
			need(b, 4, type);
			return b.readFloatBE();
		case "float8":
			need(b, 8, type);
			return b.readDoubleBE();
		case "numeric":
			if (b.length < 8 || b.length !== 8 + 2 * b.readUInt16BE(0)) throw invalidInput("numeric", b.toString("hex"));
			return readNumeric(b);
		case "bytea":
			return new Uint8Array(b);
		case "date":
			need(b, 4, type);
			return b.readInt32BE() + DAYS_TO_2000;
		case "time":
			need(b, 8, type);
			return Number(b.readBigInt64BE());
		case "timestamp":
			need(b, 8, type);
			return (b.readBigInt64BE() + USECS_TO_2000) * 1000n;
		case "timestamptz":
			need(b, 8, type);
			return b.readBigInt64BE() + USECS_TO_2000;
		case "interval":
			need(b, 16, type);
			return new Interval(b.readInt32BE(12), b.readInt32BE(8), b.readBigInt64BE());
		case "jsonb":
			if (b[0] !== 1) throw invalidInput("jsonb", b.toString("hex"));
			return parseJson(b.toString("utf8", 1)) as Value;
		case "variant":
			return Variant.parse(b.toString("utf8"));
		case "varchar":
			return b.toString("utf8");
		case "list":
			return readArray(type, b);
		default:
			throw notSupported(`a parameter of type ${type} in the binary format`, "Send it as text.");
	}
}

function readArray(type: DataType, b: Buffer): Value {
	const damaged = () => new RisingWaveError(SqlState.InvalidTextRepresentation, `not a binary value of type ${type}`);
	if (b.length < 12) throw damaged();
	const dimensions = b.readInt32BE();
	let at = 12 + 8 * dimensions;
	if (dimensions < 0 || dimensions > 6 || b.length < at) throw damaged();
	const lengths = Array.from({ length: dimensions }, (_, i) => b.readInt32BE(12 + 8 * i));
	const read = (t: DataType, depth: number): Value[] => {
		const n = lengths[depth] ?? 0;
		if (n < 0 || n > b.length) throw damaged();
		const out: Value[] = [];
		for (let i = 0; i < n; i++) {
			if (t.elem!.kind === "list") {
				out.push(read(t.elem!, depth + 1));
				continue;
			}
			if (at + 4 > b.length) throw damaged();
			const size = b.readInt32BE(at);
			at += 4;
			if (size < -1 || at + size > b.length) throw damaged();
			out.push(size === -1 ? null : fromBinary(t.elem!, b.subarray(at, at + size)));
			at += Math.max(size, 0);
		}
		return out;
	};
	return read(type, 0);
}

const BY_OID = new Map<number, DataType>();
for (const t of [
	DataType.boolean,
	DataType.bytea,
	DataType.int8,
	DataType.int2,
	DataType.int4,
	DataType.float4,
	DataType.float8,
	DataType.varchar,
	DataType.date,
	DataType.time,
	DataType.timestamp,
	DataType.timestamptz,
	DataType.interval,
	DataType.numeric,
	DataType.jsonb,
]) {
	BY_OID.set(t.oid, t);
	BY_OID.set(DataType.list(t).oid, DataType.list(t));
}
// text, name, json, bpchar and their arrays
for (const [oid, array, t] of [
	[25, 1009, DataType.varchar],
	[19, 1003, DataType.varchar],
	[1042, 1014, DataType.varchar],
	[114, 199, DataType.jsonb],
] as const) {
	BY_OID.set(oid, t);
	BY_OID.set(array, DataType.list(t));
}

/** The type that a client means by a number, or null when the statement has to tell. */
export const typeOfOid = (oid: number): DataType | null => BY_OID.get(oid) ?? null;
