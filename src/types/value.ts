import { invalidInput, outOfRange, RisingWaveError, SqlState } from "../errors.ts";
import type { DataType } from "./data-type.ts";
import {
	formatDate,
	formatTime,
	formatTimestamp,
	formatTimestamptz,
	NANOS_PER_DAY,
	parseDate,
	parseTime,
	parseTimestamp,
	parseTimestamptz,
} from "./datetime.ts";
import { Decimal } from "./decimal.ts";
import { formatFloat, parseFloatStrict } from "./float.ts";
import { Interval } from "./interval.ts";
import { formatJson, type Json, parseJson } from "./jsonb.ts";
import { compareUtf8 } from "./utf8.ts";
import { Variant } from "./variant.ts";

/**
 * A SQL value in memory. SQL NULL is `null`. See `datetime.ts` for dates and times;
 * BIGINT is `bigint`, NUMERIC is {@link Decimal}, BYTEA is `Uint8Array`, a list or a
 * struct is an array, and a map is an array of `[key, value]` pairs sorted by key.
 */
export type Value = null | boolean | number | bigint | string | symbol | Decimal | Interval | Uint8Array | object;

export type Row = Value[];

/** A row with more columns. `[...row, ...more]` would take up memory for 16 values more. */
export const widen = (row: Row, more: Row): Row => row.concat(more);

/** A value that a `Map` finds again for every equal SQL value. */
export type Key = string | number | bigint | boolean | null;

/** What the engine needs to know to handle the values of one type. */
export interface ValueOps {
	/** Orders two values that are not NULL. */
	compare(a: Value, b: Value): number;
	/** Equal for equal values and different for different ones. */
	key(v: Value): Key;
	toText(v: Value, zone: string): string;
	fromText(text: string, zone: string): Value;
}

export const I16_MAX = 32767;
export const I32_MAX = 2147483647;
export const I64_MAX: bigint = (1n << 63n) - 1n;
export const I64_MIN: bigint = -(1n << 63n);
const I256_MAX = (1n << 255n) - 1n;

const cmpPrimitive = (a: Value, b: Value): number => {
	const x = a as number;
	const y = b as number;
	return x < y ? -1 : x > y ? 1 : 0;
};

const cmpFloat = (a: Value, b: Value): number => {
	const x = a as number;
	const y = b as number;
	if (x < y) return -1;
	if (x > y) return 1;
	if (x === y) return 0;
	const nx = Number.isNaN(x);
	return nx === Number.isNaN(y) ? 0 : nx ? 1 : -1;
};

const identity = (v: Value): Key => v as Key;
const plain = (v: Value): string => String(v);

function parseInteger(name: string, text: string): bigint {
	const t = text.trim();
	if (!/^[+-]?\d+$/.test(t)) throw invalidInput(name, text);
	return BigInt(t.startsWith("+") ? t.slice(1) : t);
}

function smallInt(name: string, max: number): (text: string) => number {
	return (text) => {
		const n = Number(parseInteger(name, text));
		if (n > max || n < -max - 1) throw outOfRange(`value ${JSON.stringify(text)} is out of range for type ${name}: Number`);
		return n;
	};
}

function checkI64(n: bigint, text: string): bigint {
	if (n > I64_MAX || n < I64_MIN) throw outOfRange(`value ${JSON.stringify(text)} is out of range for type bigint: Number`);
	return n;
}

const TRUE = new Set(["t", "tr", "tru", "true", "y", "ye", "yes", "on", "1"]);
const FALSE = new Set(["f", "fa", "fal", "fals", "false", "n", "no", "of", "off", "0"]);

function parseBoolean(text: string): boolean {
	const t = text.trim().toLowerCase();
	if (TRUE.has(t)) return true;
	if (FALSE.has(t)) return false;
	throw invalidInput("boolean", text);
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
	return Buffer.compare(a, b);
}

export function parseBytea(text: string): Uint8Array {
	if (/^\\x/i.test(text)) {
		const hex = text.slice(2).replace(/\s/g, "");
		if (hex.length % 2 === 1 || !/^[0-9a-fA-F]*$/.test(hex)) throw invalidInput("bytea", text);
		return Buffer.from(hex, "hex");
	}
	if (!text.includes("\\")) return Buffer.from(text, "utf8");
	const src = Buffer.from(text, "utf8");
	const out: number[] = [];
	for (let i = 0; i < src.length; i++) {
		if (src[i] !== 92) out.push(src[i]!);
		else if (src[i + 1] === 92) {
			out.push(92);
			i++;
		} else {
			const oct = src.toString("latin1", i + 1, i + 4);
			if (!/^[0-3][0-7]{2}$/.test(oct)) throw invalidInput("bytea", text);
			out.push(Number.parseInt(oct, 8));
			i += 3;
		}
	}
	return Buffer.from(out);
}

const SCALAR: Partial<Record<DataType["kind"], ValueOps>> = {
	boolean: {
		compare: (a, b) => Number(a) - Number(b),
		key: identity,
		toText: (v) => (v ? "t" : "f"),
		fromText: parseBoolean,
	},
	int2: { compare: (a, b) => (a as number) - (b as number), key: identity, toText: plain, fromText: smallInt("smallint", I16_MAX) },
	int4: { compare: (a, b) => (a as number) - (b as number), key: identity, toText: plain, fromText: smallInt("integer", I32_MAX) },
	int8: {
		compare: cmpPrimitive,
		key: identity,
		toText: plain,
		fromText: (t) => checkI64(parseInteger("bigint", t), t),
	},
	int256: {
		compare: cmpPrimitive,
		key: identity,
		toText: plain,
		fromText: (t) => {
			const n = parseInteger("rw_int256", t);
			if (n > I256_MAX || n < -I256_MAX - 1n) throw outOfRange();
			return n;
		},
	},
	numeric: {
		compare: (a, b) => (a as Decimal).compare(b as Decimal),
		key: (v) => (v as Decimal).key(),
		toText: plain,
		fromText: (t) => Decimal.parse(t),
	},
	float4: {
		compare: cmpFloat,
		key: identity,
		toText: (v) => formatFloat(v as number, true),
		fromText: (t) => {
			const f = parseFloatStrict(t);
			if (f === null) throw invalidInput("real", t);
			return Math.fround(f);
		},
	},
	float8: {
		compare: cmpFloat,
		key: identity,
		toText: (v) => formatFloat(v as number),
		fromText: (t) => {
			const f = parseFloatStrict(t);
			if (f === null) throw invalidInput("double precision", t);
			return f;
		},
	},
	varchar: { compare: (a, b) => compareUtf8(a as string, b as string), key: identity, toText: plain, fromText: (t) => t },
	bytea: {
		compare: (a, b) => compareBytes(a as Uint8Array, b as Uint8Array),
		key: (v) => Buffer.from(v as Uint8Array).toString("latin1"),
		toText: (v) => `\\x${Buffer.from(v as Uint8Array).toString("hex")}`,
		fromText: parseBytea,
	},
	date: { compare: cmpPrimitive, key: identity, toText: (v) => formatDate(v as number), fromText: parseDate },
	time: { compare: cmpPrimitive, key: identity, toText: (v) => formatTime(v as number), fromText: parseTime },
	timestamp: { compare: cmpPrimitive, key: identity, toText: (v) => formatTimestamp(v as bigint), fromText: parseTimestamp },
	timestamptz: {
		compare: cmpPrimitive,
		key: identity,
		toText: (v, zone) => formatTimestamptz(v as bigint, zone),
		fromText: parseTimestamptz,
	},
	interval: {
		compare: (a, b) => cmpPrimitive((a as Interval).total(), (b as Interval).total()),
		key: (v) => (v as Interval).total(),
		toText: plain,
		fromText: (t) => Interval.parse(t),
	},
	// Sorting and grouping go by the text. The operator `=` uses `compareJson`.
	jsonb: {
		compare: (a, b) => compareUtf8(formatJson(a as Json), formatJson(b as Json)),
		key: (v) => formatJson(v as Json),
		toText: (v) => formatJson(v as Json),
		fromText: parseJson as (t: string) => Value,
	},
	variant: {
		compare: (a, b) => compareUtf8((a as Variant).key(), (b as Variant).key()),
		key: (v) => (v as Variant).key(),
		toText: plain,
		fromText: Variant.parse,
	},
};
SCALAR.serial = SCALAR.int8!;
SCALAR.unknown = SCALAR.varchar!;

/**
 * Makes values that count as equal the same, such as 1.0 and 1.00, or 30 days and 1 month.
 * The keys of a group go through this, so that a result does not depend on which row came first.
 * Null for a type where equal values are always the same.
 */
export function canonical(type: DataType): ((v: Value) => Value) | null {
	const nullable = (f: ((v: Value) => Value) | null) => (f === null ? null : (v: Value) => (v === null ? null : f(v)));
	switch (type.kind) {
		case "numeric":
			return (v) => (v as Decimal).normalize();
		case "float4":
		case "float8":
			return (v) => (v === 0 ? 0 : v);
		case "interval":
			return (v) => Interval.ofTotal((v as Interval).total());
		case "list": {
			const f = nullable(canonical(type.elem!));
			return f === null ? null : (v) => (v as Row).map(f);
		}
		case "struct": {
			const fs = type.fields!.map((x) => nullable(canonical(x.type)));
			return fs.every((f) => f === null) ? null : (v) => (v as Row).map((x, i) => fs[i]?.(x) ?? x);
		}
		default:
			return null;
	}
}

/** Picks the columns of a group from a row, in the form of `canonical`. */
export function groupRow(types: readonly DataType[], columns: readonly number[]): (row: Row) => Row {
	const fs = columns.map((c) => canonical(types[c]!));
	if (fs.every((f) => f === null)) return (row) => columns.map((c) => row[c]!);
	return (row) =>
		columns.map((c, i) => {
			const v = row[c]!;
			const f = fs[i]!;
			return v === null || f === null ? v : f(v);
		});
}

/** The operations for a type. Cached on the type. */
export function opsOf(type: DataType): ValueOps {
	return (type.opsCache ??= SCALAR[type.kind] ?? compositeOps(type));
}

/** Orders two values with NULL after everything else. */
export function compareNullable(ops: ValueOps, a: Value, b: Value): number {
	if (a === null) return b === null ? 0 : 1;
	if (b === null) return -1;
	return ops.compare(a, b);
}

/** One part of a composite key. The length prefix keeps `('a', 'bc')` and `('ab', 'c')` apart. */
export function keyPart(ops: ValueOps, v: Value): string {
	if (v === null) return "~";
	const k = ops.key(v);
	if (typeof k === "string") return `${k.length}:${k}`;
	return `${k === 0 ? 0 : k};`;
}

function compositeOps(type: DataType): ValueOps {
	switch (type.kind) {
		case "list": {
			const elem = type.elem!;
			const ops = opsOf(elem);
			return {
				compare: (a, b) => {
					const x = a as Row;
					const y = b as Row;
					const n = Math.min(x.length, y.length);
					for (let i = 0; i < n; i++) {
						const c = compareNullable(ops, x[i]!, y[i]!);
						if (c !== 0) return c;
					}
					return x.length - y.length;
				},
				key: (v) => (v as Row).map((x) => keyPart(ops, x)).join(""),
				toText: (v, zone) => {
					const nested = elem.kind === "list";
					return `{${(v as Row)
						.map((x) => {
							if (x === null) return "NULL";
							const t = ops.toText(x, zone);
							return nested ? t : quoteListItem(t);
						})
						.join(",")}}`;
				},
				fromText: (t, zone) => parseList(type, t, zone),
			};
		}
		case "struct": {
			const ops = type.fields!.map((f) => opsOf(f.type));
			return {
				compare: (a, b) => {
					for (let i = 0; i < ops.length; i++) {
						const c = compareNullable(ops[i]!, (a as Row)[i]!, (b as Row)[i]!);
						if (c !== 0) return c;
					}
					return 0;
				},
				key: (v) => ops.map((o, i) => keyPart(o, (v as Row)[i]!)).join(""),
				toText: (v, zone) => `(${(v as Row).map((x, i) => (x === null ? "" : quoteStructItem(ops[i]!.toText(x, zone)))).join(",")})`,
				fromText: (t, zone) => parseStruct(type, t, zone),
			};
		}
		case "map": {
			const kOps = opsOf(type.key!);
			const vOps = opsOf(type.value!);
			// The order of the entries shows in the text of a map, but does not make it a different one.
			const sorted = (v: Value): [Value, Value][] => {
				const entries = v as [Value, Value][];
				const less = (i: number) => kOps.compare(entries[i - 1]![0]!, entries[i]![0]!) <= 0;
				return entries.every((_, i) => i === 0 || less(i)) ? entries : [...entries].sort((a, b) => kOps.compare(a[0]!, b[0]!));
			};
			return {
				compare: (a, b) => {
					const x = sorted(a);
					const y = sorted(b);
					const n = Math.min(x.length, y.length);
					for (let i = 0; i < n; i++) {
						const c = compareNullable(kOps, x[i]![0], y[i]![0]) || compareNullable(vOps, x[i]![1], y[i]![1]);
						if (c !== 0) return c;
					}
					return x.length - y.length;
				},
				key: (v) =>
					sorted(v)
						.map((e) => keyPart(kOps, e[0]) + keyPart(vOps, e[1]))
						.join(""),
				toText: (v, zone) =>
					`{${(v as [Value, Value][]).map(([k, x]) => `${kOps.toText(k, zone)}:${x === null ? "NULL" : vOps.toText(x, zone)}`).join(",")}}`,
				fromText: (t) => {
					throw invalidInput(type.toString(), t);
				},
			};
		}
		case "vector":
			return {
				compare: (a, b) => {
					const x = a as number[];
					const y = b as number[];
					for (let i = 0; i < x.length; i++) {
						const c = cmpFloat(x[i]!, y[i]!);
						if (c !== 0) return c;
					}
					return 0;
				},
				key: (v) => (v as number[]).join(","),
				toText: (v) => `[${(v as number[]).map((x) => formatFloat(x, true)).join(",")}]`,
				fromText: (t) => parseVector(type.dimension!, t),
			};
		default:
			throw new RisingWaveError(SqlState.Internal, `no value operations for type ${type}`);
	}
}

function quoteListItem(t: string): string {
	if (t === "" || /^null$/i.test(t) || /["\\{},\s]/.test(t)) return `"${t.replace(/["\\]/g, "\\$&")}"`;
	return t;
}

function quoteStructItem(t: string): string {
	if (t === "" || /["\\(),\s]/.test(t)) return `"${t.replace(/["\\]/g, "$&$&")}"`;
	return t;
}

function parseVector(dimension: number, text: string): number[] {
	const m = /^\s*\[(.*)\]\s*$/s.exec(text);
	if (m === null) throw invalidInput("vector", text);
	const items = m[1]!.trim() === "" ? [] : m[1]!.split(",");
	const out = items.map((s) => {
		const f = parseFloatStrict(s);
		if (f === null || !Number.isFinite(Math.fround(f))) throw invalidInput("vector", text);
		return Math.fround(f);
	});
	if (out.length !== dimension) {
		throw new RisingWaveError(SqlState.DataException, `expected ${dimension} dimensions, not ${out.length}`);
	}
	return out;
}

function parseList(type: DataType, text: string, zone: string): Value {
	let pos = 0;
	const fail = (): never => {
		throw invalidInput(type.toString(), text);
	};
	const space = () => {
		while (/\s/.test(text[pos] ?? "")) pos++;
	};
	const list = (t: DataType): Value => {
		if (text[pos++] !== "{") fail();
		const elem = t.elem!;
		const ops = opsOf(elem);
		const out: Value[] = [];
		space();
		if (text[pos] === "}") {
			pos++;
			return out;
		}
		for (;;) {
			space();
			if (text[pos] === "{" && elem.kind === "list") out.push(list(elem));
			else if (text[pos] === '"') {
				let s = "";
				pos++;
				while (text[pos] !== '"') {
					if (pos >= text.length) fail();
					if (text[pos] === "\\") pos++;
					s += text[pos++];
				}
				pos++;
				out.push(ops.fromText(s, zone));
			} else {
				let s = "";
				let escaped = false;
				while (pos < text.length && text[pos] !== "," && text[pos] !== "}") {
					if (text[pos] === "{" || text[pos] === '"') fail();
					if (text[pos] === "\\") {
						escaped = true;
						pos++;
					}
					s += text[pos++] ?? fail();
				}
				if (!escaped) s = s.trimEnd();
				if (s === "") fail();
				if (elem.kind === "list" && !/^null$/i.test(s)) fail();
				out.push(!escaped && /^null$/i.test(s) ? null : ops.fromText(s, zone));
			}
			space();
			const c = text[pos++];
			if (c === "}") return out;
			if (c !== ",") fail();
		}
	};
	space();
	const v = list(type);
	space();
	if (pos !== text.length) fail();
	return v;
}

function parseStruct(type: DataType, text: string, zone: string): Value {
	const fail = (): never => {
		throw invalidInput(type.toString(), text);
	};
	const t = text.trim();
	if (!t.startsWith("(") || !t.endsWith(")")) fail();
	const parts: (string | null)[] = [];
	let pos = 1;
	for (;;) {
		let s = "";
		let quoted = false;
		while (pos < t.length - 1 && t[pos] !== ",") {
			if (t[pos] === '"') {
				quoted = true;
				pos++;
				for (;;) {
					if (pos >= t.length - 1) fail();
					if (t[pos] === '"') {
						if (t[pos + 1] !== '"') break;
						pos++;
					} else if (t[pos] === "\\") pos++;
					s += t[pos++];
				}
				pos++;
			} else {
				if (t[pos] === "\\") pos++;
				s += t[pos++];
			}
		}
		parts.push(s === "" && !quoted ? null : s);
		if (t[pos] !== ",") break;
		pos++;
	}
	const fields = type.fields!;
	if (parts.length !== fields.length) fail();
	return parts.map((p, i) => (p === null ? null : opsOf(fields[i]!.type).fromText(p, zone)));
}

/** Text of a value for a client. NULL is the caller's to handle. */
export function valueToText(type: DataType, v: Value, zone: string): string {
	return opsOf(type).toText(v, zone);
}

export function valueFromText(type: DataType, text: string, zone: string): Value {
	return opsOf(type).fromText(text, zone);
}

/** Nanoseconds since the epoch at the start of a date. */
export function dateToTimestamp(days: number): bigint {
	return BigInt(days) * NANOS_PER_DAY;
}

/** Builds a key function over some columns of a row. NULLs count as equal. */
export function rowKey(types: readonly DataType[], columns: readonly number[]): (row: Row) => Key {
	const ops = columns.map((c) => opsOf(types[c]!));
	if (columns.length === 0) return () => "";
	if (columns.length === 1) {
		const c = columns[0]!;
		const o = ops[0]!;
		const kind = types[c]!.kind;
		if (o.key === identity) return (row) => row[c] as Key;
		// A string key could collide with the key of nothing else here, but NULL must stay apart.
		if (kind !== "interval") return (row) => (row[c] === null ? null : o.key(row[c]!));
		return (row) => (row[c] === null ? null : o.key(row[c]!));
	}
	if (columns.length === 2) {
		const [c0, c1] = columns as [number, number];
		const [o0, o1] = ops as [ValueOps, ValueOps];
		return (row) => keyPart(o0, row[c0]!) + keyPart(o1, row[c1]!);
	}
	return (row) => {
		let k = "";
		for (let i = 0; i < columns.length; i++) k += keyPart(ops[i]!, row[columns[i]!]!);
		return k;
	};
}

export interface SortKey {
	readonly column: number;
	readonly desc: boolean;
	readonly nullsFirst: boolean;
}

/** Orders rows by some columns. */
export function rowComparator(types: readonly DataType[], keys: readonly SortKey[]): (a: Row, b: Row) => number {
	const n = keys.length;
	const columns = keys.map((k) => k.column);
	// The order of plain values is spelled out here, since a call for each takes longer.
	const others = keys.map((k) => {
		const { compare } = opsOf(types[k.column]!);
		return compare === cmpPrimitive ? null : compare;
	});
	const before = keys.map((k) => (k.desc ? 1 : -1));
	const nulls = keys.map((k) => (k.nullsFirst ? -1 : 1));
	return (a, b) => {
		for (let i = 0; i < n; i++) {
			const c = columns[i]!;
			const x = a[c]!;
			const y = b[c]!;
			if (x === y) continue;
			if (x === null) return nulls[i]!;
			if (y === null) return -nulls[i]!;
			const other = others[i]!;
			if (other === null) return (x as number) < (y as number) ? before[i]! : -before[i]!;
			const order = other(x, y);
			if (order !== 0) return order < 0 ? before[i]! : -before[i]!;
		}
		return 0;
	};
}

/** Tells whether two rows are equal from some column on. */
export function sameValues(types: readonly DataType[], from = 0): (a: Row, b: Row) => boolean {
	const ops = types.map(opsOf);
	return (a, b) => {
		for (let i = 0; i < ops.length; i++) {
			const x = a[from + i]!;
			const y = b[from + i]!;
			if (x === y) continue;
			if (x === null || y === null || ops[i]!.compare(x, y) !== 0) return false;
		}
		return true;
	};
}
