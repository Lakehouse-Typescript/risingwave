import { invalidInput } from "../errors.ts";
import { formatJsonFloat } from "./float.ts";
import { compareUtf8 } from "./utf8.ts";

/**
 * A JSONB value in memory. Whole numbers are `bigint` and other numbers `number`,
 * so `1` and `1.0` stay apart the way RisingWave prints them. Object keys are sorted.
 */
export type Json = typeof JSON_NULL | boolean | bigint | number | string | Json[] | JsonObject;

/** The JSON value `null`, which is not the same as SQL NULL. */
export const JSON_NULL: unique symbol = Symbol("json null");

export class JsonObject {
	readonly entries: Map<string, Json>;

	/** Sorts the keys. For a repeated key the last value wins. */
	constructor(entries: Iterable<readonly [string, Json]>, sorted = false) {
		const map = new Map(entries);
		if (!sorted && map.size > 1) {
			this.entries = new Map([...map].sort((a, b) => compareUtf8(a[0], b[0])));
		} else {
			this.entries = map;
		}
	}
}

const I64_MIN = -(1n << 63n);
const U64_MAX = (1n << 64n) - 1n;

class Parser {
	readonly text: string;
	pos = 0;
	constructor(text: string) {
		this.text = text;
	}

	fail(): never {
		throw invalidInput("json", this.text.length > 200 ? `${this.text.slice(0, 200)}...` : this.text);
	}

	space(): void {
		for (;;) {
			const c = this.text.charCodeAt(this.pos);
			if (c === 32 || c === 10 || c === 13 || c === 9) this.pos++;
			else return;
		}
	}

	value(depth: number): Json {
		if (depth > 1000) this.fail();
		this.space();
		const c = this.text[this.pos];
		if (c === "{") {
			this.pos++;
			const entries: [string, Json][] = [];
			this.space();
			if (this.text[this.pos] === "}") {
				this.pos++;
				return new JsonObject(entries, true);
			}
			for (;;) {
				this.space();
				if (this.text[this.pos] !== '"') this.fail();
				const key = this.string();
				this.space();
				if (this.text[this.pos++] !== ":") this.fail();
				entries.push([key, this.value(depth + 1)]);
				this.space();
				const d = this.text[this.pos++];
				if (d === "}") return new JsonObject(entries);
				if (d !== ",") this.fail();
			}
		}
		if (c === "[") {
			this.pos++;
			const items: Json[] = [];
			this.space();
			if (this.text[this.pos] === "]") {
				this.pos++;
				return items;
			}
			for (;;) {
				items.push(this.value(depth + 1));
				this.space();
				const d = this.text[this.pos++];
				if (d === "]") return items;
				if (d !== ",") this.fail();
			}
		}
		if (c === '"') return this.string();
		if (c === "t" && this.word("true")) return true;
		if (c === "f" && this.word("false")) return false;
		if (c === "n" && this.word("null")) return JSON_NULL;
		return this.number();
	}

	word(w: string): boolean {
		if (!this.text.startsWith(w, this.pos)) return false;
		this.pos += w.length;
		return true;
	}

	string(): string {
		const start = this.pos;
		let i = start + 1;
		for (;;) {
			const c = this.text.charCodeAt(i);
			if (c === 34) break;
			if (c === 92) i += 2;
			else if (c >= 32) i++;
			else this.fail();
			if (i >= this.text.length) this.fail();
		}
		this.pos = i + 1;
		const raw = this.text.slice(start, i + 1);
		if (!raw.includes("\\")) return raw.slice(1, -1);
		try {
			return JSON.parse(raw) as string;
		} catch {
			return this.fail();
		}
	}

	number(): Json {
		const re = /-?(?:0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/y;
		re.lastIndex = this.pos;
		const m = re.exec(this.text);
		if (m === null) return this.fail();
		this.pos = re.lastIndex;
		if (m[1] === undefined && m[2] === undefined) {
			if (m[0] === "-0") return -0;
			const n = BigInt(m[0]);
			return n >= I64_MIN && n <= U64_MAX ? n : Number(m[0]);
		}
		const f = Number(m[0]);
		if (!Number.isFinite(f)) this.fail();
		return f;
	}
}

export function parseJson(text: string): Json {
	const p = new Parser(text);
	const v = p.value(0);
	p.space();
	if (p.pos !== text.length) p.fail();
	return v;
}

/** Prints like PostgreSQL's jsonb: a space after each colon and comma. */
export const formatJson = (v: Json): string => print(v, " ");

/** Prints without spaces. */
export const compactJson = (v: Json): string => print(v, "");

function print(v: Json, space: "" | " "): string {
	if (typeof v === "string") return JSON.stringify(v);
	if (typeof v === "bigint" || typeof v === "boolean") return v.toString();
	if (typeof v === "number") return formatJsonFloat(v);
	if (v === JSON_NULL) return "null";
	if (Array.isArray(v)) return `[${v.map((x) => print(x, space)).join(`,${space}`)}]`;
	const parts: string[] = [];
	for (const [k, x] of (v as JsonObject).entries) parts.push(`${JSON.stringify(k)}:${space}${print(x, space)}`);
	return `{${parts.join(`,${space}`)}}`;
}

export function prettyJson(v: Json, indent = ""): string {
	const inner = `${indent}    `;
	if (Array.isArray(v)) {
		if (v.length === 0) return "[]";
		return `[\n${v.map((x) => inner + prettyJson(x, inner)).join(",\n")}\n${indent}]`;
	}
	if (v instanceof JsonObject) {
		if (v.entries.size === 0) return "{}";
		const items = [...v.entries].map(([k, x]) => `${inner}${JSON.stringify(k)}: ${prettyJson(x, inner)}`);
		return `{\n${items.join(",\n")}\n${indent}}`;
	}
	return formatJson(v);
}

/** The value of an object field, or undefined. */
export function jsonField(v: Json, key: string): Json | undefined {
	return v instanceof JsonObject ? v.entries.get(key) : undefined;
}

/** The element at `index`, counting from the end when it is negative, or undefined. */
export function jsonElement(v: Json, index: number): Json | undefined {
	return Array.isArray(v) ? v[index < 0 ? v.length + index : index] : undefined;
}

/** `->>`: text without quotes, or null for a JSON null. */
export function jsonToText(v: Json): string | null {
	return v === JSON_NULL ? null : typeof v === "string" ? v : formatJson(v);
}

export function jsonTypeof(v: Json): string {
	if (v === JSON_NULL) return "null";
	if (Array.isArray(v)) return "array";
	if (v instanceof JsonObject) return "object";
	return typeof v === "bigint" ? "number" : typeof v;
}

const rank = (v: Json): number =>
	v === JSON_NULL
		? 1
		: typeof v === "string"
			? 2
			: typeof v === "bigint" || typeof v === "number"
				? 3
				: typeof v === "boolean"
					? 4
					: Array.isArray(v)
						? v.length === 0
							? 0
							: 5
						: 6;

/** PostgreSQL's order: null, strings, numbers, booleans, arrays, objects. */
export function compareJson(a: Json, b: Json): number {
	if (a === b) return 0;
	const ra = rank(a);
	const rb = rank(b);
	if (ra !== rb) return ra - rb;
	switch (ra) {
		case 2:
			return compareUtf8(a as string, b as string);
		case 3: {
			const x = a as number;
			const y = b as number;
			return x < y ? -1 : x > y ? 1 : 0;
		}
		case 4:
			return Number(a) - Number(b);
		case 0:
		case 5: {
			const x = a as Json[];
			const y = b as Json[];
			if (x.length !== y.length) return x.length - y.length;
			for (let i = 0; i < x.length; i++) {
				const c = compareJson(x[i]!, y[i]!);
				if (c !== 0) return c;
			}
			return 0;
		}
		case 6: {
			const x = (a as JsonObject).entries;
			const y = (b as JsonObject).entries;
			if (x.size !== y.size) return x.size - y.size;
			const iy = y.entries();
			for (const [k, v] of x) {
				const [k2, v2] = iy.next().value!;
				const c = compareUtf8(k, k2) || compareJson(v, v2);
				if (c !== 0) return c;
			}
			return 0;
		}
		default:
			return 0;
	}
}

/** Converts plain JavaScript data, such as the result of `JSON.parse`. */
export function toJson(v: unknown): Json {
	if (v === null || v === undefined) return JSON_NULL;
	switch (typeof v) {
		case "string":
		case "boolean":
		case "bigint":
			return v;
		case "symbol":
			return JSON_NULL;
		case "number":
			return Number.isInteger(v) && Math.abs(v) < 1e21 ? BigInt(v) : v;
		case "object": {
			if (v instanceof JsonObject) return v;
			if (Array.isArray(v)) return v.map(toJson);
			if (typeof (v as { toJSON?: unknown }).toJSON === "function") {
				return toJson((v as { toJSON(): unknown }).toJSON());
			}
			if (v instanceof Map) return new JsonObject([...v].map(([k, x]) => [String(k), toJson(x)] as const));
			return new JsonObject(
				Object.entries(v)
					.filter(([, x]) => x !== undefined)
					.map(([k, x]) => [k, toJson(x)] as const),
			);
		}
		default:
			throw invalidInput("json", String(v));
	}
}

/** Converts to plain JavaScript data. Whole numbers become `number` when that is exact. */
export function fromJson(v: Json): unknown {
	if (v === JSON_NULL) return null;
	if (typeof v === "bigint") {
		const n = Number(v);
		return Number.isSafeInteger(n) ? n : v;
	}
	if (Array.isArray(v)) return v.map(fromJson);
	if (v instanceof JsonObject) {
		const out: Record<string, unknown> = {};
		for (const [k, x] of v.entries) {
			Object.defineProperty(out, k, { value: fromJson(x), enumerable: true, writable: true, configurable: true });
		}
		return out;
	}
	return v;
}
