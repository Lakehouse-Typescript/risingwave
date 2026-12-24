import { invalidInput } from "../errors.ts";
import { formatDate, formatTime, formatTimestamp, formatTimestamptzIso } from "./datetime.ts";
import type { Decimal } from "./decimal.ts";
import { Decimal as Numeric } from "./decimal.ts";
import { compactJson, JSON_NULL, type Json, JsonObject, parseJson } from "./jsonb.ts";
import { compareUtf8 } from "./utf8.ts";

/** The type a VARIANT value has inside, as `variant_typeof` names it. */
export type VariantTag =
	| "null"
	| "boolean"
	| "int16"
	| "int32"
	| "int64"
	| "double"
	| "decimal16"
	| "string"
	| "binary"
	| "date"
	| "time"
	| "timestamp_ntz_micros"
	| "timestamp_micros"
	| "array"
	| "object";

const I64_MAX = (1n << 63n) - 1n;
const I64_MIN = -I64_MAX - 1n;

/** A number without an exponent, as RisingWave prints the doubles of a variant. */
function plainNumber(x: number): string {
	const text = String(x);
	const at = text.indexOf("e");
	if (at === -1) return text;
	const exponent = Number(text.slice(at + 1));
	const sign = text.startsWith("-") ? "-" : "";
	const [whole = "", part = ""] = text.slice(sign.length, at).split(".");
	const digits = whole + part;
	if (exponent < 0) return `${sign}0.${"0".repeat(-exponent - 1)}${digits}`;
	return sign + digits.padEnd(whole.length + exponent, "0");
}

/** A VARIANT value: it keeps the type it was made from, and prints as JSON. */
export class Variant {
	readonly tag: VariantTag;
	/** In the form the engine has values of that type in. The fields of an object are sorted by name. */
	readonly value: unknown;

	constructor(tag: VariantTag, value: unknown) {
		this.tag = tag;
		this.value = value;
	}

	static readonly null: Variant = new Variant("null", null);

	static double(v: number): Variant {
		return new Variant("double", v === 0 ? 0 : v);
	}

	static decimal(v: Decimal): Variant {
		return v.isFinite() ? new Variant("decimal16", v.normalize()) : new Variant("string", String(v));
	}

	static object(fields: Iterable<readonly [string, Variant]>): Variant {
		const sorted = [...fields].sort((a, b) => compareUtf8(a[0], b[0]));
		for (let i = 1; i < sorted.length; i++) {
			if (sorted[i]![0] === sorted[i - 1]![0]) throw new RangeError(`variant object cannot have duplicate field name \`${sorted[i]![0]}\``);
		}
		return new Variant("object", new Map(sorted));
	}

	static fromJson(v: Json): Variant {
		if (v === JSON_NULL) return Variant.null;
		if (typeof v === "boolean") return new Variant("boolean", v);
		if (typeof v === "string") return new Variant("string", v);
		if (typeof v === "number") return Variant.double(v);
		if (typeof v === "bigint") return v <= I64_MAX && v >= I64_MIN ? new Variant("int64", v) : Variant.decimal(Numeric.fromBigInt(v));
		if (Array.isArray(v)) return new Variant("array", v.map(Variant.fromJson));
		return new Variant("object", new Map([...(v as JsonObject).entries].map(([k, x]) => [k, Variant.fromJson(x)])));
	}

	static parse(text: string): Variant {
		try {
			return Variant.fromJson(parseJson(text));
		} catch {
			throw invalidInput("variant", text);
		}
	}

	toJson(): Json {
		switch (this.tag) {
			case "null":
				return JSON_NULL;
			case "int16":
			case "int32":
				return BigInt(this.value as number);
			case "boolean":
			case "int64":
				return this.value as Json;
			case "double": {
				const v = this.value as number;
				return Number.isFinite(v) ? v : String(v);
			}
			case "decimal16": {
				const v = this.value as Decimal;
				const text = v.toString();
				return text.includes(".") ? v.toNumber() : BigInt(text);
			}
			case "array":
				return (this.value as Variant[]).map((x) => x.toJson());
			case "object":
				return new JsonObject(
					[...(this.value as Map<string, Variant>)].map(([k, x]) => [k, x.toJson()] as const),
					true,
				);
			default:
				return this.text();
		}
	}

	/** Text of a value that JSON has as a string. */
	private text(): string {
		switch (this.tag) {
			case "binary":
				return Buffer.from(this.value as Uint8Array).toString("base64");
			case "date":
				return formatDate(this.value as number);
			case "time": {
				const text = formatTime(this.value as number);
				return text.includes(".") ? text : `${text}.0`;
			}
			case "timestamp_ntz_micros": {
				const [day, time] = formatTimestamp(this.value as bigint).split(" ") as [string, string];
				const [clock, part = ""] = time.split(".");
				return `${day}T${clock}.${part.padEnd(part.length > 6 ? 9 : 6, "0")}`;
			}
			case "timestamp_micros":
				return formatTimestamptzIso(this.value as bigint);
			default:
				return this.value as string;
		}
	}

	private isFinite(): boolean {
		if (this.tag === "double") return Number.isFinite(this.value);
		if (this.tag === "array") return (this.value as Variant[]).every((x) => x.isFinite());
		if (this.tag === "object") return [...(this.value as Map<string, Variant>).values()].every((x) => x.isFinite());
		return true;
	}

	private print(): string {
		switch (this.tag) {
			case "double":
				return plainNumber(this.value as number);
			case "decimal16":
				return String(this.value);
			case "array":
				return `[${(this.value as Variant[]).map((x) => x.print()).join(",")}]`;
			case "object":
				return `{${[...(this.value as Map<string, Variant>)].map(([k, x]) => `${JSON.stringify(k)}:${x.print()}`).join(",")}}`;
			default:
				return compactJson(this.toJson());
		}
	}

	toString(): string {
		return this.isFinite() ? this.print() : compactJson(this.toJson());
	}

	/** Equal for equal values of the same types. */
	key(): string {
		switch (this.tag) {
			case "array":
				return `[${(this.value as Variant[]).map((x) => x.key()).join(",")}]`;
			case "object":
				return `{${[...(this.value as Map<string, Variant>)].map(([k, x]) => `${JSON.stringify(k)}:${x.key()}`).join(",")}}`;
			default:
				return `${this.tag} ${this.toString()}`;
		}
	}

	/** The part at a path such as `$.a[0]`, or undefined when there is none. */
	at(path: readonly (string | number)[]): Variant | undefined {
		let v: Variant | undefined = this;
		for (const step of path) {
			if (v === undefined) return undefined;
			if (typeof step === "string") v = v.tag === "object" ? (v.value as Map<string, Variant>).get(step) : undefined;
			else v = v.tag === "array" ? (v.value as Variant[]).at(step) : undefined;
		}
		return v;
	}
}

/** Reads a path of names and indexes: `$.a[0]["b"]`. Throws a RangeError when it is wrong. */
export function variantPath(path: string): (string | number)[] {
	const wrong = (why = "") => new RangeError(`invalid variant path \`${path}\`${why}`);
	const steps: (string | number)[] = [];
	const token = /\.([^.[]+)|\[(?:'([^']*)'|"([^"]*)"|([^\]]*))\]|([^.[][^.[]*)/y;
	token.lastIndex = path.startsWith("$") ? 1 : 0;
	while (token.lastIndex < path.length) {
		const found = token.exec(path);
		if (found === null) throw wrong();
		const [, field, single, double, index, bare] = found;
		if (bare !== undefined && steps.length > 0) throw wrong();
		if (index === undefined) steps.push((field ?? single ?? double ?? bare)!);
		else if (/^[+-]?\d{1,10}$/.test(index)) steps.push(Number(index));
		else if (/^['"]/.test(index)) throw wrong();
		else throw wrong(index === "" ? ": cannot parse integer from empty string" : ": invalid digit found in string");
	}
	return steps;
}
