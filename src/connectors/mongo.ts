import type { DataType } from "../types/data-type.ts";
import { Decimal } from "../types/decimal.ts";
import { formatJson, JSON_NULL, type Json, JsonObject, jsonField } from "../types/jsonb.ts";
import { type Value, valueFromText } from "../types/value.ts";
import { type JsonRules, jsonReader, PLAIN_RULES } from "./json-decode.ts";

/** The names under which MongoDB's Extended JSON has numbers. */
const NUMBERS = ["$numberInt", "$numberLong", "$numberDouble", "$numberDecimal"];

const RULES: JsonRules = { ...PLAIN_RULES, bytea: "base64", simpleAsText: false, structAsText: false };

/** What stands behind a key such as `$date`. */
const special = (v: Json, key: string): Json | undefined => (v instanceof JsonObject ? jsonField(v, key) : undefined);

/** Milliseconds of a `$date` or a `$timestamp`. */
function millis(v: Json): bigint | null {
	const seconds = special(special(v, "$timestamp") ?? JSON_NULL, "t");
	if (typeof seconds === "bigint") return seconds * 1000n;
	const date = special(v, "$date");
	if (date === undefined) return null;
	if (typeof date === "bigint") return date;
	if (typeof date === "string") {
		const parsed = Date.parse(date);
		return Number.isNaN(parsed) ? null : BigInt(parsed);
	}
	const long = special(date, "$numberLong");
	return typeof long === "string" && /^-?\d+$/.test(long) ? BigInt(long) : null;
}

/** Reads values of a type from the Extended JSON that MongoDB writes its documents in. */
export function mongoReader(type: DataType): (v: Json) => Value {
	const wrong = (v: Json) => new Error(`expected ${type}, got ${formatJson(v).slice(0, 100)}`);
	const plain = jsonReader(type, RULES);
	switch (type.kind) {
		case "jsonb":
			return (v) => v as Value;
		case "varchar":
			return (v) => {
				const text = typeof v === "string" ? v : special(v, "$oid");
				if (typeof text !== "string") throw wrong(v);
				return text;
			};
		case "int2":
		case "int4":
		case "int8":
		case "int256":
		case "float4":
		case "float8":
		case "numeric":
			return (v) => {
				if (!(v instanceof JsonObject)) return plain(v);
				const [name, x] = [...v.entries][0] ?? [];
				if (name === undefined || !NUMBERS.includes(name) || typeof x !== "string") throw wrong(v);
				return type.kind === "numeric" ? Decimal.parse(x) : valueFromText(type, x, "UTC");
			};
		case "date":
		case "time":
		case "timestamp":
		case "timestamptz":
			return (v) => {
				const ms = millis(v);
				if (ms === null) throw wrong(v);
				if (type.kind === "timestamptz") return ms * 1000n;
				if (type.kind === "timestamp") return ms * 1_000_000n;
				const day = ((ms % 86_400_000n) + 86_400_000n) % 86_400_000n;
				return type.kind === "time" ? Number(day) * 1000 : Number((ms - day) / 86_400_000n);
			};
		case "bytea":
			return (v) => {
				const binary = special(v, "$binary") ?? JSON_NULL;
				const text = typeof binary === "string" ? binary : (special(binary, "base64") ?? special(binary, "$base64"));
				if (typeof text !== "string") throw wrong(v);
				return new Uint8Array(Buffer.from(text, "base64"));
			};
		case "struct": {
			const fields = type.fields!.map((f) => ({ name: f.name, read: nullable(f.type) }));
			return (v) => {
				if (!(v instanceof JsonObject)) throw wrong(v);
				return fields.map((f) => f.read(jsonField(v, f.name) ?? JSON_NULL));
			};
		}
		case "list": {
			const item = nullable(type.elem!);
			return (v) => {
				if (!Array.isArray(v)) throw wrong(v);
				return v.map(item);
			};
		}
		default:
			return plain;
	}
}

const nullable = (type: DataType): ((v: Json) => Value) => {
	const read = mongoReader(type);
	return (v) => (v === JSON_NULL ? null : read(v));
};
