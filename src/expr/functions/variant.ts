import { invalidParam } from "../../errors.ts";
import type { DataType } from "../../types/data-type.ts";
import type { Decimal } from "../../types/decimal.ts";
import type { Json } from "../../types/jsonb.ts";
import { opsOf, type Row, type Value } from "../../types/value.ts";
import { Variant, type VariantTag, variantPath } from "../../types/variant.ts";
import { define } from "../registry.ts";

const TAGS: Partial<Record<DataType["kind"], VariantTag>> = {
	boolean: "boolean",
	int2: "int16",
	int4: "int32",
	int8: "int64",
	serial: "int64",
	varchar: "string",
	bytea: "binary",
	date: "date",
	time: "time",
	timestamp: "timestamp_ntz_micros",
	timestamptz: "timestamp_micros",
};

/** How a value of a type becomes a VARIANT. It keeps the type where a variant has it, and is text otherwise. */
function variantOf(type: DataType): (v: Value) => Variant {
	const { kind } = type;
	const orNull = (f: (v: NonNullable<Value>) => Variant) => (v: Value) => (v === null ? Variant.null : f(v));
	const tag = TAGS[kind];
	if (tag !== undefined) return orNull((v) => new Variant(tag, v));
	switch (kind) {
		case "float4":
		case "float8":
			return orNull((v) => Variant.double(v as number));
		case "numeric":
			return orNull((v) => Variant.decimal(v as Decimal));
		case "jsonb":
			return orNull((v) => Variant.fromJson(v as Json));
		case "variant":
			return orNull((v) => v as Variant);
		case "list": {
			const elem = variantOf(type.elem!);
			return orNull((v) => new Variant("array", (v as Row).map(elem)));
		}
		case "struct": {
			const fields = type.fields!.map((f, i) => [f.name === "" ? `f${i + 1}` : f.name, variantOf(f.type)] as const);
			return orNull((v) => Variant.object(fields.map(([name, f], i) => [name, f((v as Row)[i]!)] as const)));
		}
		case "map": {
			const key = opsOf(type.key!);
			const value = variantOf(type.value!);
			return orNull((v) => Variant.object((v as [NonNullable<Value>, Value][]).map(([k, x]) => [key.toText(k, "UTC"), value(x)] as const)));
		}
		default: {
			const ops = opsOf(type);
			return orNull((v) => new Variant("string", ops.toText(v, "UTC")));
		}
	}
}

/** Reports what is wrong with an argument the way RisingWave does. */
function checked<T>(name: string, f: () => T): T {
	try {
		return f();
	} catch (error) {
		throw error instanceof RangeError ? invalidParam(name, error.message) : error;
	}
}

define("to_variant(any) -> variant", null, {
	strict: false,
	make: ({ types }) => {
		const convert = variantOf(types[0]!);
		return (v: Value) => checked("to_variant", () => convert(v));
	},
});
define(
	"variant_get(variant, varchar) -> variant",
	(v: Variant, path: string) => checked("variant_get", () => v.at(variantPath(path))) ?? null,
);
define(
	"try_variant_get(variant, varchar) -> variant",
	(v: Variant, path: string) => {
		try {
			return v.at(variantPath(path)) ?? null;
		} catch {
			return null;
		}
	},
	{ safe: true },
);
define("variant_typeof(variant) -> varchar", (v: Variant) => v.tag, { safe: true });
