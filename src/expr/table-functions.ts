import { bindError, invalidParam } from "../errors.ts";
import { DataType } from "../types/data-type.ts";
import { addInterval, checkZone } from "../types/datetime.ts";
import { Decimal } from "../types/decimal.ts";
import type { Interval } from "../types/interval.ts";
import { type Json, JsonObject, jsonToText, jsonTypeof } from "../types/jsonb.ts";
import type { Row, Value } from "../types/value.ts";
import { addTimestamptz } from "./functions/datetime.ts";
import { queryPath, recordReader } from "./functions/json.ts";
import "./functions/variant.ts";
import { findAll, regex } from "./functions/string.ts";
import { type CallInfo, parseSigType, type SigType } from "./registry.ts";

/** A function that returns a set of values. For a struct type each field becomes a column. */
export interface TableFunction {
	readonly name: string;
	readonly params: readonly SigType[];
	readonly ret: DataType | ((types: readonly DataType[]) => DataType);
	readonly strict: boolean;
	/** Written by a user. Nothing says that it gives the same rows again. */
	readonly external?: boolean;
	readonly make: (call: Pick<CallInfo, "types" | "ret" | "zone">) => (...args: never[]) => Iterable<Value>;
}

const REGISTRY = new Map<string, TableFunction[]>();

function defineTable(
	signature: string,
	make: TableFunction["make"],
	options: { ret?: (types: readonly DataType[]) => DataType; strict?: boolean } = {},
): void {
	const m = /^(\w+)\((.*)\)\s*->\s*(.+)$/.exec(signature)!;
	const fn: TableFunction = {
		name: m[1]!,
		params: m[2] === "" ? [] : m[2]!.split(",").map(parseSigType),
		ret: options.ret ?? (parseSigType(m[3]!) as DataType),
		strict: options.strict ?? true,
		make,
	};
	const list = REGISTRY.get(fn.name);
	if (list === undefined) REGISTRY.set(fn.name, [fn]);
	else list.push(fn);
}

export function tableFunctionsNamed(name: string): readonly TableFunction[] {
	return REGISTRY.get(name) ?? [];
}

const zeroStep = () => invalidParam("step", "step size cannot equal zero");

function* series<T>(
	start: T,
	stop: T,
	inclusive: boolean,
	sign: number,
	compare: (a: T, b: T) => number,
	next: (v: T) => T | null,
): Generator<T> {
	if (sign === 0) throw zeroStep();
	for (let v: T | null = start; v !== null; v = next(v)) {
		const c = compare(v, stop) * sign;
		if (inclusive ? c > 0 : c >= 0) return;
		yield v;
	}
}
const plain = (a: number | bigint, b: number | bigint): number => (a < b ? -1 : a > b ? 1 : 0);
/** Stops at the end of the type's range instead of failing. */
const orStop = <T>(f: () => T): T | null => {
	try {
		return f();
	} catch {
		return null;
	}
};

for (const [name, inclusive] of [
	["generate_series", true],
	["range", false],
] as const) {
	const int4 =
		() =>
		(start: number, stop: number, step = 1) =>
			series(start, stop, inclusive, Math.sign(step), plain, (v) => (Math.abs(v + step) > 2147483647 ? null : v + step));
	const int8 =
		() =>
		(start: bigint, stop: bigint, step = 1n) =>
			series(start, stop, inclusive, plain(step, 0n), plain, (v) => (BigInt.asIntN(64, v + step) === v + step ? v + step : null));
	const decimal =
		() =>
		(start: Decimal, stop: Decimal, step: Decimal = new Decimal(1n, 0)) => {
			for (const [arg, d] of Object.entries({ start, stop, step })) {
				if (!d.isFinite()) throw invalidParam(arg, `${arg} value cannot be ${Number.isNaN(d.toNumber()) ? "NaN" : "infinity"}`);
			}
			return series(
				start,
				stop,
				inclusive,
				step.signum(),
				(a, b) => a.compare(b),
				(v) => orStop(() => v.add(step)),
			);
		};
	const timestamp = () => (start: bigint, stop: bigint, step: Interval) =>
		series(start, stop, inclusive, plain(step.total(), 0n), plain, (v) => orStop(() => addInterval(v, step)));
	for (const [type, make] of [
		["int4", int4],
		["int8", int8],
		["decimal", decimal],
	] as const) {
		defineTable(`${name}(${type}, ${type}) -> ${type}`, make);
		defineTable(`${name}(${type}, ${type}, ${type}) -> ${type}`, make);
	}
	defineTable(`${name}(timestamp, timestamp, interval) -> timestamp`, timestamp);
}
const zoned = (start: bigint, stop: bigint, step: Interval, zone: string) =>
	series(start, stop, true, plain(step.total(), 0n), plain, (v) => orStop(() => addTimestamptz(v, step, zone)));
defineTable(
	"generate_series(timestamptz, timestamptz, interval) -> timestamptz",
	({ zone }) =>
		(start: bigint, stop: bigint, step: Interval) =>
			zoned(start, stop, step, zone),
);
defineTable(
	"generate_series(timestamptz, timestamptz, interval, varchar) -> timestamptz",
	() => (start: bigint, stop: bigint, step: Interval, zone: string) => zoned(start, stop, step, checkZone(zone)),
);

/** `unnest` takes every array apart, however deep it is nested. */
function* leaves(type: DataType, list: Row): Generator<Value> {
	if (type.elem!.kind !== "list") yield* list;
	else for (const x of list) if (x !== null) yield* leaves(type.elem!, x as Row);
}
const leafType = (t: DataType): DataType => (t.kind === "list" ? leafType(t.elem!) : t);
defineTable(
	"unnest(anyarray) -> boolean",
	({ types }) =>
		(list: Row) =>
			leaves(types[0]!, list),
	{ ret: ([t]) => leafType(t!) },
);
defineTable("_pg_expandarray(anyarray) -> boolean", () => (list: Row) => list.map((x, i) => [x, i + 1]), {
	ret: ([t]) =>
		DataType.struct([
			{ name: "x", type: t!.elem! },
			{ name: "n", type: DataType.int4 },
		]),
});
const subscripts = () =>
	function* (list: Row, dimension: number, reverse = false): Generator<Value> {
		let at: Value = dimension < 1 ? null : list;
		for (let d = 1; d < dimension && Array.isArray(at); d++) at = (at as Row)[0] ?? null;
		if (!Array.isArray(at)) return;
		for (let i = 1; i <= at.length; i++) yield reverse ? at.length + 1 - i : i;
	};
defineTable("generate_subscripts(anyarray, int4) -> int4", subscripts);
defineTable("generate_subscripts(anyarray, int4, boolean) -> int4", subscripts);

// For psql 18 and later. There are no partitions and no extensions.
defineTable("pg_partition_ancestors(int4) -> int4", () => () => []);
defineTable("pg_available_extensions() -> boolean", () => () => [], {
	ret: () =>
		DataType.struct([
			{ name: "name", type: DataType.varchar },
			{ name: "default_version", type: DataType.varchar },
			{ name: "comment", type: DataType.varchar },
		]),
});

const elements = (v: Json): Json[] => {
	if (!Array.isArray(v)) throw invalidParam("", `cannot extract elements from a jsonb ${jsonTypeof(v)}`);
	return v;
};
const entries = (v: Json): [string, Json][] => {
	if (!(v instanceof JsonObject)) throw invalidParam("", `cannot deconstruct a jsonb ${jsonTypeof(v)}`);
	return [...v.entries];
};
const keyValue = (value: DataType) => () =>
	DataType.struct([
		{ name: "key", type: DataType.varchar },
		{ name: "value", type: value },
	]);
defineTable("jsonb_array_elements(jsonb) -> jsonb", () => elements);
defineTable("jsonb_array_elements_text(jsonb) -> varchar", () => (v: Json) => elements(v).map(jsonToText));
defineTable("jsonb_each(jsonb) -> boolean", () => entries, { ret: keyValue(DataType.jsonb) });
defineTable("jsonb_each_text(jsonb) -> boolean", () => (v: Json) => entries(v).map(([k, x]) => [k, jsonToText(x)]), {
	ret: keyValue(DataType.varchar),
});
defineTable("jsonb_object_keys(jsonb) -> varchar", () => (v: Json) => entries(v).map(([k]) => k));
const path =
	() =>
	(v: Json, text: string, vars?: Json, silent = false) =>
		queryPath(v, text, vars, silent) ?? [];
defineTable("jsonb_path_query(jsonb, varchar) -> jsonb", path);
defineTable("jsonb_path_query(jsonb, varchar, jsonb) -> jsonb", path);
defineTable("jsonb_path_query(jsonb, varchar, jsonb, boolean) -> jsonb", path);
defineTable(
	"jsonb_populate_recordset(struct, jsonb) -> boolean",
	({ types }) => {
		const read = recordReader(types[0]!);
		return (base: Row | null, v: Json | null) => (v === null ? [] : elements(v).map((x) => read(x, base)));
	},
	{ ret: ([t]) => t!, strict: false },
);
defineTable(
	"jsonb_to_recordset(jsonb) -> boolean",
	({ ret }) => {
		const read = recordReader(ret);
		return (v: Json) => elements(v).map((x) => read(x, null));
	},
	{
		ret: () => {
			throw bindError('a column definition list is required for functions returning "record"');
		},
	},
);

/** Matches of a pattern, one row each. */
const matches =
	() =>
	(text: string, pattern: string, flags = "") => {
		return Array.from(findAll(regex(pattern, flags), text), (m) => (m.length > 1 ? m.slice(1).map((g) => g ?? null) : [m[0]]));
	};
defineTable("regexp_matches(varchar, varchar) -> varchar[]", matches);
defineTable("regexp_matches(varchar, varchar, varchar) -> varchar[]", matches);

const KEYWORDS =
	"all and any array as asc between both by case cast collate column constraint create cross current_date default delete desc distinct drop else end except exists false filter for from full group having in inner insert intersect into is join left like limit materialized natural not null offset on or order outer primary references right select set some source sink table then to true union unique update using values view when where window with";
defineTable("pg_get_keywords() -> boolean", () => () => KEYWORDS.split(" ").map((w) => [w, "R", "reserved"]), {
	ret: () =>
		DataType.struct([
			{ name: "word", type: DataType.varchar },
			{ name: "catcode", type: DataType.varchar },
			{ name: "catdesc", type: DataType.varchar },
		]),
});

export function tableFunctionType(fn: TableFunction, types: readonly DataType[]): DataType {
	return typeof fn.ret === "function" ? fn.ret(types) : fn.ret;
}
