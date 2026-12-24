import type { DataType } from "../types/data-type.ts";
import { formatDate } from "../types/datetime.ts";
import type { Decimal } from "../types/decimal.ts";
import { formatJsonFloat } from "../types/float.ts";
import type { Interval } from "../types/interval.ts";
import { formatJson, type Json } from "../types/jsonb.ts";
import { type Row, type Value, valueToText } from "../types/value.ts";
import type { ConnectorColumn, SinkConfig } from "./connector.ts";
import { oneOf } from "./options.ts";

type Write = (v: NonNullable<Value>) => string;

export interface JsonStyle {
	/** Days since 0001-01-01, counted from 1, or since 1970-01-01. */
	readonly date: "ce" | "epoch";
	readonly timestamptz: "utc_string" | "utc_without_suffix" | "micro" | "milli";
	readonly jsonb: "string" | "dynamic";
}

const CE_DAYS = 719_163;

/** A float as JSON, which has neither NaN nor infinity. */
const float = (v: number): string => (Number.isFinite(v) ? formatJsonFloat(v) : "null");

/** Writes values of a type the way RisingWave's sinks do. */
function jsonWriter(type: DataType, style: JsonStyle): Write {
	const inner = (t: DataType) => {
		const f = jsonWriter(t, style);
		return (v: Value) => (v === null ? "null" : f(v));
	};
	switch (type.kind) {
		case "boolean":
		case "int2":
		case "int4":
		case "int8":
			return (v) => String(v);
		case "serial":
			// As text, because a JSON number would lose digits in most readers.
			return (v) => `"0x${(v as bigint).toString(16).padStart(16, "0")}"`;
		case "float4":
		case "float8":
			return (v) => float(v as number);
		case "numeric":
			return (v) => `"${(v as Decimal).toString()}"`;
		case "date":
			return (v) => String((v as number) + (style.date === "ce" ? CE_DAYS : 0));
		case "time":
			return (v) => String(Math.floor((v as number) / 1_000_000) * 1000);
		case "timestamp":
			return (v) => String((v as bigint) / 1_000_000n);
		case "timestamptz":
			return (v) => {
				const micros = v as bigint;
				if (style.timestamptz === "micro") return String(micros);
				if (style.timestamptz === "milli") return String(micros / 1000n);
				const days = Number((micros - (((micros % 86_400_000_000n) + 86_400_000_000n) % 86_400_000_000n)) / 86_400_000_000n);
				const rest = Number(((micros % 86_400_000_000n) + 86_400_000_000n) % 86_400_000_000n);
				const pad = (n: number, width = 2) => String(n).padStart(width, "0");
				const time = `${pad(Math.floor(rest / 3_600_000_000))}:${pad(Math.floor(rest / 60_000_000) % 60)}:${pad(Math.floor(rest / 1_000_000) % 60)}.${pad(rest % 1_000_000, 6)}`;
				return style.timestamptz === "utc_string" ? `"${formatDate(days)}T${time}Z"` : `"${formatDate(days)} ${time}"`;
			};
		case "interval":
			return (v) => `"${(v as Interval).toIso()}"`;
		case "bytea":
			return (v) => `"${Buffer.from(v as Uint8Array).toString("base64")}"`;
		case "jsonb":
			return style.jsonb === "string" ? (v) => JSON.stringify(formatJson(v as Json)) : (v) => formatJson(v as Json);
		case "list": {
			const elem = inner(type.elem!);
			return (v) => `[${(v as Row).map(elem).join(",")}]`;
		}
		case "vector":
			return (v) => `[${(v as number[]).map(float).join(",")}]`;
		case "struct":
			return rowWriter(type.fields!, style) as Write;
		case "map": {
			const value = inner(type.value!);
			return (v) =>
				`{${(v as [Value, Value][]).map(([k, x]) => `${JSON.stringify(valueToText(type.key!, k, "UTC"))}:${value(x)}`).join(",")}}`;
		}
		default:
			return (v) => JSON.stringify(valueToText(type, v, "UTC"));
	}
}

/** Writes rows as objects, with the fields in alphabetical order as RisingWave has them. */
export function rowWriter(
	columns: readonly ConnectorColumn[],
	style: JsonStyle,
	only: readonly number[] = columns.map((_, i) => i),
): (row: Row) => string {
	const fields = only
		.map((at) => ({ at, name: columns[at]!.name, write: jsonWriter(columns[at]!.type, style) }))
		.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
		.map((f, i) => ({ ...f, name: `${i === 0 ? "" : ","}${JSON.stringify(f.name)}:` }));
	return (row) => {
		let out = "{";
		for (const f of fields) {
			const v = row[f.at]!;
			out += f.name + (v === null ? "null" : f.write(v));
		}
		return `${out}}`;
	};
}

const CONNECT_TYPES: Partial<Record<DataType["kind"], string>> = {
	boolean: "boolean",
	int2: "int16",
	int4: "int32",
	int8: "int64",
	float4: "float",
	float8: "double",
	date: "int32",
	time: "int64",
	timestamp: "int64",
	struct: "struct",
	list: "array",
	vector: "array",
	bytea: "bytes",
	map: "map",
};

/** Describes a value the way the JSON converter of Kafka Connect does. */
const connectSchema = (type: DataType, field?: string): object => ({
	...(field === undefined ? {} : { field }),
	...(type.kind === "struct" ? { fields: type.fields!.map((f) => connectSchema(f.type, f.name)) } : {}),
	...(type.kind === "list" ? { items: connectSchema(type.elem!) } : {}),
	optional: true,
	type: CONNECT_TYPES[type.kind] ?? "string",
});

/** Writes rows together with their schema, for `schemas.enable`. */
export function rowWriterWithSchema(
	name: string,
	columns: readonly ConnectorColumn[],
	style: JsonStyle,
	only: readonly number[] = columns.map((_, i) => i),
): (row: Row) => string {
	const schema = JSON.stringify({
		fields: only.map((at) => connectSchema(columns[at]!.type, columns[at]!.name)),
		name,
		optional: false,
		type: "struct",
	});
	const write = rowWriter(columns, style, only);
	return (row) => `{"payload":${write(row)},"schema":${schema}}`;
}

export function styleOf(config: Pick<SinkConfig, "encodeOptions" | "format">): JsonStyle {
	const o = config.encodeOptions;
	if (config.format === "debezium") return { date: "epoch", timestamptz: "utc_string", jsonb: "string" };
	return {
		date: "ce",
		timestamptz: oneOf(o, "timestamptz.handling.mode", ["utc_string", "utc_without_suffix", "micro", "milli"], "utc_string"),
		jsonb: oneOf(o, "jsonb.handling.mode", ["string", "dynamic"], "string"),
	};
}
