import type { DataType } from "../types/data-type.ts";
import { floorDiv, parseTimestamp } from "../types/datetime.ts";
import { Decimal } from "../types/decimal.ts";
import { formatJsonFloat } from "../types/float.ts";
import { formatJson, JSON_NULL, type Json, JsonObject, parseJson } from "../types/jsonb.ts";
import { opsOf, type Value, valueFromText } from "../types/value.ts";
import { fromSignedBytes } from "./bytes.ts";

/** How values that JSON has no type of its own for are written. */
export interface JsonRules {
	readonly timestamptz: "guess" | "micro" | "milli" | "utc_string" | "utc_without_suffix";
	readonly timestamp: "guess" | "milli";
	readonly time: "micro" | "milli";
	/** A decimal that is text, but not a number, is a whole number in bytes. */
	readonly decimalInBytes?: boolean;
	readonly bytea: "text" | "base64";
	/** Numbers can also be text. */
	readonly numbersAsText: boolean;
	/** What booleans can also be: 0 and 1, or text too. */
	readonly booleans: "strict" | "numbers" | "text";
	/** Text can also come from a number or a boolean. */
	readonly simpleAsText: boolean;
	/** A struct can also be text with JSON in it. */
	readonly structAsText: boolean;
	/** Values of jsonb are text with JSON in it. */
	readonly jsonAsText: boolean;
}

export const PLAIN_RULES: JsonRules = {
	timestamptz: "guess",
	timestamp: "guess",
	time: "micro",
	bytea: "text",
	numbersAsText: true,
	booleans: "strict",
	simpleAsText: true,
	structAsText: true,
	jsonAsText: false,
};
export const DEBEZIUM_RULES: JsonRules = {
	timestamptz: "guess",
	timestamp: "guess",
	time: "micro",
	bytea: "base64",
	numbersAsText: false,
	booleans: "numbers",
	simpleAsText: false,
	structAsText: false,
	jsonAsText: true,
};
export const CANAL_RULES: JsonRules = { ...PLAIN_RULES, booleans: "text", simpleAsText: false, structAsText: false };

/** A value of parsed JSON. Whole numbers are `bigint`, and other numbers `number`. */
type Reader = (v: Json) => Value;

/** Parses JSON. A field that is there twice has the last value. */
export const parseDocument = (text: string): Json => parseJson(text);

/** The field of an object, whatever the case of its name. */
export function fieldOf(v: Json, name: string): Json | undefined {
	if (!(v instanceof JsonObject)) return undefined;
	const found = v.entries.get(name);
	if (found !== undefined) return found;
	const lower = name.toLowerCase();
	for (const [k, x] of v.entries) if (k.toLowerCase() === lower) return x;
	return undefined;
}

const LIMITS: Partial<Record<DataType["kind"], bigint>> = { int2: 1n << 15n, int4: 1n << 31n, int8: 1n << 63n };

/** Microseconds of a number of which only the size tells the unit. */
function guessMicros(n: bigint): bigint {
	const size = n < 0n ? -n : n;
	if (size < 100_000_000_000n) return n * 1_000_000n;
	if (size < 100_000_000_000_000n) return n * 1000n;
	if (size < 100_000_000_000_000_000n) return n;
	return n / 1000n;
}

/** Reads values of a type from JSON. Throws when a value does not fit. */
export function jsonReader(type: DataType, rules: JsonRules = PLAIN_RULES): Reader {
	const wrong = (v: Json) => new Error(`expected ${type}, got ${formatJson(v).slice(0, 100)}`);
	const text = (v: string): Value => valueFromText(type, v, "UTC");
	const inner = (t: DataType): Reader => {
		const f = jsonReader(t, rules);
		return (v) => (v === JSON_NULL ? null : f(v));
	};
	switch (type.kind) {
		case "boolean":
			return (v) => {
				if (typeof v === "boolean") return v;
				if (rules.booleans !== "strict" && (v === 0n || v === 1n)) return v === 1n;
				const word = rules.booleans === "text" && typeof v === "string" ? v.toLowerCase() : "";
				if (word === "true" || word === "1") return true;
				if (word === "false" || word === "0") return false;
				throw wrong(v);
			};
		case "int2":
		case "int4":
		case "int8":
		case "serial": {
			const limit = LIMITS[type.kind] ?? 1n << 63n;
			const small = type.kind === "int2" || type.kind === "int4";
			return (v) => {
				const n = typeof v === "bigint" ? v : typeof v === "string" && rules.numbersAsText && /^[+-]?\d+$/.test(v) ? BigInt(v) : null;
				if (n === null || n >= limit || n < -limit) throw wrong(v);
				return small ? Number(n) : n;
			};
		}
		case "float4":
		case "float8":
			return (v) => {
				if (typeof v === "string" && rules.numbersAsText) return text(v);
				if (typeof v !== "number" && typeof v !== "bigint") throw wrong(v);
				return type.kind === "float4" ? Math.fround(Number(v)) : Number(v);
			};
		case "numeric":
			return (v) => {
				if (typeof v === "bigint" || typeof v === "number") return Decimal.parse(String(v));
				if (typeof v === "string") {
					try {
						return text(v === "POSITIVE_INFINITY" ? "Infinity" : v === "NEGATIVE_INFINITY" ? "-Infinity" : v);
					} catch (error) {
						if (rules.decimalInBytes !== true) throw error;
						return Decimal.fit(fromSignedBytes(Buffer.from(v, "base64")), 0);
					}
				}
				// Debezium writes a decimal of any scale as a whole number in bytes, and its scale.
				const [scale, digits] = [fieldOf(v, "scale"), fieldOf(v, "value")];
				if (typeof scale === "bigint" && typeof digits === "string")
					return Decimal.fit(fromSignedBytes(Buffer.from(digits, "base64")), Number(scale));
				throw wrong(v);
			};
		case "varchar":
			return (v) => {
				if (typeof v === "string") return v;
				if (!rules.simpleAsText) throw wrong(v);
				if (typeof v === "boolean" || typeof v === "bigint") return String(v);
				if (typeof v === "number") return formatJsonFloat(v);
				throw wrong(v);
			};
		case "bytea":
			return (v) => {
				if (typeof v !== "string") throw wrong(v);
				return rules.bytea === "base64" ? Buffer.from(v, "base64") : text(v);
			};
		case "date":
			return (v) => {
				if (typeof v === "bigint") return Number(v);
				if (typeof v === "string") return text(v);
				throw wrong(v);
			};
		case "time":
			return (v) => {
				if (typeof v === "bigint") return Number(v) * (rules.time === "milli" ? 1000 : 1);
				if (typeof v === "string") return text(v);
				throw wrong(v);
			};
		case "timestamp":
			return (v) => {
				if (typeof v === "bigint") return rules.timestamp === "milli" ? v * 1_000_000n : guessMicros(v) * 1000n;
				if (typeof v === "string") return text(v);
				throw wrong(v);
			};
		case "timestamptz":
			return (v) => {
				if (typeof v === "string") {
					if (rules.timestamptz === "utc_without_suffix") return floorDiv(parseTimestamp(v), 1000n);
					if (!/(z|[+-]\d\d(:?\d\d)?)$/i.test(v)) throw wrong(v);
					return text(v);
				}
				if (typeof v !== "bigint") throw wrong(v);
				if (rules.timestamptz === "micro") return v;
				if (rules.timestamptz === "milli") return v * 1000n;
				if (rules.timestamptz === "guess") return guessMicros(v);
				throw wrong(v);
			};
		case "jsonb":
			if (!rules.jsonAsText) return (v) => v as Value;
			return (v) => {
				if (typeof v !== "string") throw wrong(v);
				return parseJson(v) as Value;
			};
		case "list": {
			const elem = inner(type.elem!);
			return (v) => {
				if (!Array.isArray(v)) throw wrong(v);
				return v.map(elem);
			};
		}
		case "vector":
			return (v) => {
				if (typeof v === "string") return text(v);
				if (!Array.isArray(v)) throw wrong(v);
				return text(formatJson(v));
			};
		case "struct": {
			const fields = type.fields!.map((f) => ({ name: f.name, read: inner(f.type) }));
			return (v) => {
				const object = typeof v === "string" && rules.structAsText ? parseJson(v) : v;
				if (!(object instanceof JsonObject)) throw wrong(v);
				return fields.map((f) => f.read(fieldOf(object, f.name) ?? JSON_NULL));
			};
		}
		case "map": {
			const { compare } = opsOf(type.key!);
			const key = (k: string) => valueFromText(type.key!, k, "UTC");
			const value = inner(type.value!);
			return (v) => {
				if (!(v instanceof JsonObject)) throw wrong(v);
				return [...v.entries].map(([k, x]): [Value, Value] => [key(k), value(x)]).sort((a, b) => compare(a[0], b[0]));
			};
		}
		default:
			return (v) => {
				if (typeof v !== "string") throw wrong(v);
				return text(v);
			};
	}
}
