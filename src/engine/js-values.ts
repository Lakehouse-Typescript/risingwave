import { bindError, RisingWaveError, SqlState } from "../errors.ts";
import { DataType } from "../types/data-type.ts";
import { floorDiv } from "../types/datetime.ts";
import { Decimal } from "../types/decimal.ts";
import { fromJson, type Json, toJson } from "../types/jsonb.ts";
import { type Value, valueFromText, valueToText } from "../types/value.ts";
import { Variant } from "../types/variant.ts";

export interface JsOptions {
	/** `number` for functions, where arithmetic matters more than the last digits. */
	readonly numeric?: "decimal" | "number";
	/** `string` keeps the microseconds that a Date does not have. */
	readonly timestamptz?: "date" | "string";
	/** `number` throws for values that a number cannot hold exactly. */
	readonly int8?: "bigint" | "number";
}

type ToJs = (v: Value) => unknown;
type FromJs = (v: unknown) => Value;

const same: ToJs = (v) => v;
const exact: ToJs = (v) => {
	const n = Number(v);
	if (!Number.isSafeInteger(n))
		throw new RisingWaveError(SqlState.NumericValueOutOfRange, `${String(v)} does not fit into a number`, {
			hint: "Read 64-bit integers as bigint.",
		});
	return n;
};
const nullable =
	(f: ToJs): ToJs =>
	(v) =>
		v === null ? null : f(v);

/** Converts values of a type to the ones JavaScript code works with. The argument is never NULL. */
export function toJs(type: DataType, options: JsOptions = { numeric: "number" }): ToJs {
	switch (type.kind) {
		case "numeric":
			return options.numeric === "number" ? (v) => (v as Decimal).toNumber() : same;
		case "int8":
		case "serial":
			return options.int8 === "number" ? exact : same;
		case "timestamptz":
			return options.timestamptz === "string" ? (v) => valueToText(type, v, "UTC") : (v) => new Date(Number(floorDiv(v as bigint, 1000n)));
		case "date":
		case "time":
		case "timestamp":
		case "interval":
			return (v) => valueToText(type, v, "UTC");
		case "jsonb":
			return (v) => fromJson(v as Json);
		case "variant":
			return (v) => fromJson((v as Variant).toJson());
		case "vector":
			return (v) => [...(v as number[])];
		case "list": {
			const elem = nullable(toJs(type.elem!, options));
			return (v) => (v as Value[]).map(elem);
		}
		case "struct": {
			const fields = type.fields!.map((f, i) => ({ name: f.name === "" ? `f${i + 1}` : f.name, convert: nullable(toJs(f.type, options)) }));
			return (v) => Object.fromEntries(fields.map((f, i) => [f.name, f.convert((v as Value[])[i]!)]));
		}
		case "bytea":
			return (v) => new Uint8Array(v as Uint8Array);
		case "map": {
			const key = toJs(type.key!, options);
			const value = nullable(toJs(type.value!, options));
			return (v) => new Map((v as [Value, Value][]).map(([k, x]) => [key(k), value(x)]));
		}
		default:
			return same;
	}
}

const LIMITS: Partial<Record<DataType["kind"], [bigint, bigint]>> = {
	int2: [-32768n, 32767n],
	int4: [-2147483648n, 2147483647n],
	int8: [-(2n ** 63n), 2n ** 63n - 1n],
	serial: [-(2n ** 63n), 2n ** 63n - 1n],
	int256: [-(2n ** 255n), 2n ** 255n - 1n],
};

/** Converts what JavaScript code gives to a value of a type. The argument is never null or undefined. */
export function fromJs(type: DataType): FromJs {
	const wrong = (v: unknown) => bindError(`cannot use ${describe(v)} as ${type}`);
	const text = (v: unknown): Value => valueFromText(type, String(v), "UTC");
	const inner = (t: DataType): FromJs => {
		const f = fromJs(t);
		return (v) => (v === null || v === undefined ? null : f(v));
	};
	switch (type.kind) {
		case "boolean":
			return (v) => {
				if (typeof v === "boolean") return v;
				if (typeof v === "string") return text(v);
				throw wrong(v);
			};
		case "int2":
		case "int4":
		case "int8":
		case "serial":
		case "int256": {
			const [low, high] = LIMITS[type.kind]!;
			const small = type.kind === "int2" || type.kind === "int4";
			return (v) => {
				if (typeof v === "string") return text(v);
				if (typeof v !== "bigint" && !(typeof v === "number" && Number.isInteger(v))) throw wrong(v);
				const n = BigInt(v);
				if (n < low || n > high) throw bindError(`${v} is out of range for ${type}`);
				return small ? Number(n) : n;
			};
		}
		case "float4":
		case "float8":
			return (v) => {
				if (typeof v === "number") return type.kind === "float4" ? Math.fround(v) : v;
				if (typeof v === "bigint" || typeof v === "string" || v instanceof Decimal) return text(v);
				throw wrong(v);
			};
		case "numeric":
			return (v) => {
				if (v instanceof Decimal) return v;
				if (typeof v === "number" || typeof v === "bigint" || typeof v === "string") return text(v);
				throw wrong(v);
			};
		case "varchar":
			return (v) => {
				if (typeof v === "string") return v;
				if (typeof v === "number" || typeof v === "bigint" || typeof v === "boolean" || v instanceof Decimal) return String(v);
				throw wrong(v);
			};
		case "bytea":
			return (v) => {
				// The program may change its bytes later.
				if (v instanceof Uint8Array) return new Uint8Array(v);
				if (typeof v === "string") return text(v);
				throw wrong(v);
			};
		case "date":
		case "time":
		case "timestamp":
		case "timestamptz":
			return (v) => {
				if (typeof v === "string") return text(v);
				if (!(v instanceof Date) || Number.isNaN(v.getTime())) throw wrong(v);
				const iso = v.toISOString();
				if (type.kind === "timestamptz") return BigInt(v.getTime()) * 1000n;
				return text(
					type.kind === "date" ? iso.slice(0, 10) : type.kind === "time" ? iso.slice(11, 23) : iso.slice(0, 23).replace("T", " "),
				);
			};
		case "interval":
			return (v) => {
				if (typeof v === "string") return text(v);
				throw wrong(v);
			};
		case "jsonb":
			return (v) => toJson(v) as Value;
		case "variant":
			return (v) => Variant.fromJson(toJson(v));
		case "list":
		case "vector": {
			const elem = type.kind === "list" ? inner(type.elem!) : fromJs(DataType.float4);
			return (v) => {
				if (typeof v === "string") return text(v);
				if (!(Symbol.iterator in Object(v))) throw wrong(v);
				const out = Array.from(v as Iterable<unknown>, (x) => elem(x));
				if (type.kind === "vector" && out.length !== type.dimension) throw bindError(`cannot use ${out.length} numbers as ${type}`);
				return out as Value;
			};
		}
		case "struct": {
			const fields = type.fields!.map((f, i) => ({ name: f.name === "" ? `f${i + 1}` : f.name, convert: inner(f.type) }));
			return (v) => {
				if (typeof v === "string") return text(v);
				if (typeof v !== "object" || v === null) throw wrong(v);
				const at = Array.isArray(v)
					? (_: string, i: number) => (v as unknown[])[i]
					: (name: string) => (v as Record<string, unknown>)[name];
				return fields.map((f, i) => f.convert(at(f.name, i)));
			};
		}
		case "map": {
			const key = fromJs(type.key!);
			const value = inner(type.value!);
			return (v) => {
				if (typeof v === "string") return text(v);
				if (typeof v !== "object" || v === null) throw wrong(v);
				const entries = v instanceof Map ? [...v] : Object.entries(v);
				return entries.map(([k, x]): [Value, Value] => [key(k), value(x)]);
			};
		}
		default:
			return (v) => text(v);
	}
}

function describe(v: unknown): string {
	if (typeof v === "string") return JSON.stringify(v);
	if (typeof v === "object" && v !== null) return `an object of class ${v.constructor?.name ?? "Object"}`;
	return `${typeof v} ${String(v)}`;
}
