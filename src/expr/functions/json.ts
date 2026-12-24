import { invalidParam, RisingWaveError, SqlState } from "../../errors.ts";
import { DataType } from "../../types/data-type.ts";
import { formatTimestampIso, formatTimestamptzIso } from "../../types/datetime.ts";
import type { Decimal } from "../../types/decimal.ts";
import { JsonPath } from "../../types/json-path.ts";
import {
	compareJson,
	JSON_NULL,
	type Json,
	JsonObject,
	jsonElement,
	jsonField,
	jsonToText,
	jsonTypeof,
	prettyJson,
} from "../../types/jsonb.ts";
import { opsOf, type Row, type Value } from "../../types/value.ts";
import type { Variant } from "../../types/variant.ts";
import { castFn } from "../cast.ts";
import { alias, define } from "../registry.ts";
import { mapSet } from "./array.ts";

const safe = { safe: true };
const orNull = (v: Json | undefined): Json | null => (v === undefined ? null : v);
const textOrNull = (v: Json | undefined): string | null => (v === undefined ? null : jsonToText(v));
const isScalar = (v: Json) => !Array.isArray(v) && !(v instanceof JsonObject);

define("jsonb_access(jsonb, varchar) -> jsonb", (v: Json, key: string) => orNull(jsonField(v, key)), safe);
define("jsonb_access(jsonb, int4) -> jsonb", (v: Json, i: number) => orNull(jsonElement(v, i)), safe);
define("jsonb_access_str(jsonb, varchar) -> varchar", (v: Json, key: string) => textOrNull(jsonField(v, key)), safe);
define("jsonb_access_str(jsonb, int4) -> varchar", (v: Json, i: number) => textOrNull(jsonElement(v, i)), safe);

function follow(v: Json, path: Row): Json | undefined {
	let at: Json | undefined = v;
	for (const key of path) {
		if (key === null || at === undefined) return undefined;
		if (Array.isArray(at)) {
			if (!/^[+-]?\d+$/.test(key as string)) return undefined;
			at = jsonElement(at, Number(key));
		} else at = jsonField(at, key as string);
	}
	return at;
}
define("jsonb_extract_path(jsonb, varchar[]) -> jsonb", (v: Json, path: Row) => orNull(follow(v, path)), safe);
define("jsonb_extract_path_text(jsonb, varchar[]) -> varchar", (v: Json, path: Row) => textOrNull(follow(v, path)), safe);

define(
	"jsonb_concat(jsonb, jsonb) -> jsonb",
	(a: Json, b: Json) => {
		if (a instanceof JsonObject && b instanceof JsonObject) return new JsonObject([...a.entries, ...b.entries]);
		return [...(Array.isArray(a) ? a : [a]), ...(Array.isArray(b) ? b : [b])];
	},
	safe,
);

const same = (a: Json, b: Json) => compareJson(a, b) === 0;
function contains(a: Json, b: Json, root: boolean): boolean {
	if (a instanceof JsonObject && b instanceof JsonObject) {
		for (const [k, v] of b.entries) {
			const x = a.entries.get(k);
			if (x === undefined || !contains(x, v, false)) return false;
		}
		return true;
	}
	if (Array.isArray(a)) {
		if (Array.isArray(b)) return b.every((y) => a.some((x) => contains(x, y, false)));
		if (b instanceof JsonObject) return false;
		if (root) return a.some((x) => same(x, b));
	}
	return same(a, b);
}
define("jsonb_contains(jsonb, jsonb) -> boolean", (a: Json, b: Json) => contains(a, b, true), safe);
define("jsonb_contained(jsonb, jsonb) -> boolean", (a: Json, b: Json) => contains(b, a, true), safe);
const exists = (v: Json, key: Value): boolean =>
	v instanceof JsonObject
		? v.entries.has(key as string)
		: Array.isArray(v)
			? v.includes(key as string)
			: typeof v === "string" && v === key;
define("jsonb_exists(jsonb, varchar) -> boolean", exists, safe);
define("jsonb_exists_any(jsonb, varchar[]) -> boolean", (v: Json, keys: Row) => keys.some((k) => k !== null && exists(v, k)), safe);
define(
	"jsonb_exists_all(jsonb, varchar[]) -> boolean",
	(v: Json, keys: Row) =>
		(v instanceof JsonObject || Array.isArray(v) || typeof v === "string") && keys.every((k) => k === null || exists(v, k)),
	safe,
);

const removeKeys = (v: Json, keys: ReadonlySet<unknown>): Json => {
	if (v instanceof JsonObject)
		return new JsonObject(
			[...v.entries].filter(([k]) => !keys.has(k)),
			true,
		);
	if (Array.isArray(v)) return v.filter((x) => typeof x !== "string" || !keys.has(x));
	throw invalidParam("jsonb", "cannot delete from scalar");
};
const arrayIndex = (length: number, i: number): number => (i < -length || i >= length ? -1 : i < 0 ? length + i : i);
define("subtract(jsonb, varchar) -> jsonb", (v: Json, key: string) => removeKeys(v, new Set([key])));
define("subtract(jsonb, varchar[]) -> jsonb", (v: Json, keys: Row) => removeKeys(v, new Set(keys)));
define("subtract(jsonb, int4) -> jsonb", (v: Json, i: number) => {
	if (v instanceof JsonObject) throw invalidParam("jsonb", "cannot delete from object using integer index");
	if (!Array.isArray(v)) throw invalidParam("jsonb", "cannot delete from scalar");
	const at = arrayIndex(v.length, i);
	return at === -1 ? v : v.toSpliced(at, 1);
});

const pathKey = (path: Row, i: number): string => {
	const key = path[i];
	if (key === null || key === undefined) throw invalidParam("path", `path element at position ${i + 1} is null`);
	return key as string;
};
const pathIndex = (path: Row, i: number): number => {
	const key = pathKey(path, i);
	const n = Number(key);
	if (!/^[+-]?\d+$/.test(key) || Math.abs(n) > 2147483647) {
		throw invalidParam("path", `path element at position ${i + 1} is not an integer: "${key}"`);
	}
	return n;
};
function removePath(v: Json, path: Row, i: number): Json {
	const last = i === path.length - 1;
	if (v instanceof JsonObject && v.entries.size > 0) {
		const key = pathKey(path, i);
		const x = v.entries.get(key);
		if (x === undefined) return v;
		const entries = new Map(v.entries);
		if (last) entries.delete(key);
		else entries.set(key, removePath(x, path, i + 1));
		return new JsonObject(entries, true);
	}
	if (Array.isArray(v) && v.length > 0) {
		const at = arrayIndex(v.length, pathIndex(path, i));
		if (at === -1) return v;
		return last ? v.toSpliced(at, 1) : v.with(at, removePath(v[at]!, path, i + 1));
	}
	return v;
}
define("jsonb_delete_path(jsonb, varchar[]) -> jsonb", (v: Json, path: Row) => {
	if (isScalar(v)) throw invalidParam("jsonb", "cannot delete path in scalar");
	return path.length === 0 ? v : removePath(v, path, 0);
});

function setPath(v: Json, path: Row, i: number, to: Json, create: boolean): Json {
	const last = i === path.length - 1;
	if (v instanceof JsonObject) {
		const key = pathKey(path, i);
		const x = v.entries.get(key);
		if (x === undefined) return create && last ? new JsonObject([...v.entries, [key, to]]) : v;
		return new JsonObject(new Map(v.entries).set(key, last ? to : setPath(x, path, i + 1, to, create)), true);
	}
	if (Array.isArray(v)) {
		const n = pathIndex(path, i);
		const at = arrayIndex(v.length, n);
		if (at === -1) return create ? (n < 0 ? [to, ...v] : [...v, to]) : v;
		return v.with(at, last ? to : setPath(v[at]!, path, i + 1, to, create));
	}
	return v;
}
const jsonbSet = (v: Json, path: Row, to: Json, create = true): Json => {
	if (isScalar(v)) throw invalidParam("jsonb", "cannot set path in scalar");
	return path.length === 0 ? v : setPath(v, path, 0, to, create);
};
define("jsonb_set(jsonb, varchar[], jsonb) -> jsonb", jsonbSet);
define("jsonb_set(jsonb, varchar[], jsonb, boolean) -> jsonb", jsonbSet);

const strip = (v: Json): Json => {
	if (v instanceof JsonObject) {
		return new JsonObject(
			[...v.entries].filter(([, x]) => x !== JSON_NULL).map(([k, x]) => [k, strip(x)] as const),
			true,
		);
	}
	return Array.isArray(v) ? v.map(strip) : v;
};
define("jsonb_strip_nulls(jsonb) -> jsonb", strip, safe);
define("jsonb_typeof(jsonb) -> varchar", jsonTypeof, safe);
define("jsonb_pretty(jsonb) -> varchar", (v: Json) => prettyJson(v), safe);
define("jsonb_array_length(jsonb) -> int4", (v: Json) => {
	if (!Array.isArray(v)) throw invalidParam("", `cannot get array length of a jsonb ${jsonTypeof(v)}`);
	return v.length;
});

const isJson = (s: string): boolean => {
	try {
		JSON.parse(s);
		return true;
	} catch {
		return false;
	}
};
define("is_json(varchar) -> boolean", isJson, safe);
define(
	"is_json(varchar, varchar) -> boolean",
	(s: string, type: string) => {
		if (!isJson(s)) return false;
		const c = s.trimStart()[0];
		return type === "array" ? c === "[" : type === "object" ? c === "{" : type === "scalar" ? c !== "[" && c !== "{" : true;
	},
	safe,
);

// ---- building ----

/** How `to_jsonb` turns a value of some type into JSON. */
export function jsonOf(type: DataType): (v: Value) => Json {
	const whole = (v: Value) => (v === null ? JSON_NULL : BigInt(v as number));
	const float = (v: number): Json => (Number.isFinite(v) ? v : String(v));
	switch (type.kind) {
		case "boolean":
		case "varchar":
		case "unknown":
		case "jsonb":
			return (v) => (v === null ? JSON_NULL : (v as Json));
		case "int2":
		case "int4":
		case "int8":
			return whole;
		case "float4":
		case "float8":
			return (v) => (v === null ? JSON_NULL : float(v as number));
		case "numeric":
			return (v) => (v === null ? JSON_NULL : float((v as Decimal).toNumber()));
		case "list": {
			const elem = jsonOf(type.elem!);
			return (v) => (v === null ? JSON_NULL : (v as Row).map(elem));
		}
		case "struct": {
			const fields = type.fields!.map((f, i) => [f.name === "" ? `f${i + 1}` : f.name, jsonOf(f.type)] as const);
			return (v) => (v === null ? JSON_NULL : new JsonObject(fields.map(([name, f], i) => [name, f((v as Row)[i]!)] as const)));
		}
		case "map": {
			const key = opsOf(type.key!);
			const value = jsonOf(type.value!);
			return (v) =>
				v === null ? JSON_NULL : new JsonObject((v as [Value, Value][]).map(([k, x]) => [key.toText(k!, "UTC"), value(x)] as const));
		}
		case "timestamp":
			return (v) => (v === null ? JSON_NULL : formatTimestampIso(v as bigint));
		case "timestamptz":
			return (v) => (v === null ? JSON_NULL : formatTimestamptzIso(v as bigint));
		case "variant":
			return (v) => (v === null ? JSON_NULL : (v as Variant).toJson());
		default: {
			const ops = opsOf(type);
			return (v) => (v === null ? JSON_NULL : ops.toText(v, "UTC"));
		}
	}
}
const loose = { strict: false, safe: true };
define("to_jsonb(any) -> jsonb", null, { ...loose, make: ({ types }) => jsonOf(types[0]!) });
define("jsonb_build_array(...) -> jsonb", null, {
	...loose,
	make: ({ types }) => {
		const f = types.map(jsonOf);
		return (...args: Value[]) => args.map((v, i) => f[i]!(v));
	},
});
const buildObject = (types: readonly DataType[]) => {
	const values = types.map(jsonOf);
	const keys = types.map((t) => opsOf(t));
	return (args: readonly Value[]): Json => {
		if (args.length % 2 === 1) throw invalidParam("args", "argument list must have even number of elements");
		const entries: [string, Json][] = [];
		for (let i = 0; i < args.length; i += 2) {
			const k = args[i]!;
			if (k === null) throw invalidParam("args", `argument ${i + 1}: key must not be null`);
			const kind = types[i]!.kind;
			if (kind === "list" || kind === "struct" || kind === "jsonb") {
				throw invalidParam("args", "key value must be scalar, not array, composite, or json");
			}
			entries.push([kind === "boolean" ? String(k) : keys[i]!.toText(k, "UTC"), values[i + 1]!(args[i + 1]!)]);
		}
		return new JsonObject(entries);
	};
};
define("jsonb_build_object(...) -> jsonb", null, {
	strict: false,
	make: ({ types }) => {
		const f = buildObject(types);
		return (...args: Value[]) => f(args);
	},
});
// `jsonb_build_array(VARIADIC list)` and `jsonb_build_object(VARIADIC list)`.
define("jsonb_from_array(anyarray) -> jsonb", null, { safe: true, make: ({ types }) => jsonOf(types[0]!) });
define("jsonb_from_pairs(anyarray) -> jsonb", null, {
	make:
		({ types }) =>
		(list: Row) =>
			buildObject(list.map(() => types[0]!.elem!))(list),
});

const pairs = (entries: [Value, Value][], name: string): Json =>
	new JsonObject(
		entries.map(([k, v]) => {
			if (k === null) throw invalidParam(name, "null value not allowed for object key");
			return [k as string, v === null ? JSON_NULL : (v as string)] as const;
		}),
	);
define("jsonb_object(varchar[]) -> jsonb", (list: Row) => {
	if (list.length % 2 === 1) throw invalidParam("array", "array must have even number of elements");
	return pairs(
		Array.from({ length: list.length / 2 }, (_, i) => [list[2 * i]!, list[2 * i + 1]!]),
		"array",
	);
});
define("jsonb_object(varchar[][]) -> jsonb", (list: Row) =>
	pairs(
		list.map((kv) => {
			if (kv === null) throw invalidParam("array", "Unexpected array element.");
			if ((kv as Row).length !== 2) throw invalidParam("array", "array must have two columns");
			return kv as [Value, Value];
		}),
		"array",
	),
);
define("jsonb_object(varchar[], varchar[]) -> jsonb", (keys: Row, values: Row) => {
	if (keys.length !== values.length) throw invalidParam("values", "mismatched array dimensions");
	return pairs(
		keys.map((k, i) => [k, values[i]!]),
		"keys",
	);
});

// ---- JSON to rows ----

const parseError = (message: string) => new RisingWaveError(SqlState.InvalidParameterValue, `Parse error: ${message}`);

/** Reads JSON as a value of an SQL type, the way jsonb_populate_record does. */
function jsonTo(type: DataType): (v: Json) => Value {
	if (type.kind === "jsonb") return (v) => (v === JSON_NULL ? null : (v as Value));
	if (type.kind === "list") {
		const elem = jsonTo(type.elem!);
		return (v) => {
			if (v === JSON_NULL) return null;
			if (!Array.isArray(v)) throw parseError(`expected JSON array, but found ${jsonToText(v)}`);
			return v.map(elem);
		};
	}
	if (type.kind === "struct") {
		const read = recordReader(type);
		return (v) => (v === JSON_NULL ? null : read(v, null));
	}
	const cast = castFn(DataType.varchar, type, "UTC");
	return (v) => {
		const text = jsonToText(v);
		return text === null ? null : cast(text);
	};
}

export function recordReader(type: DataType): (v: Json, base: Row | null) => Row {
	const fields = type.fields!.map((f) => ({
		name: f.name,
		read: jsonTo(f.type),
		nested: f.type.kind === "struct" ? recordReader(f.type) : null,
	}));
	return (v, base) => {
		if (!(v instanceof JsonObject)) throw parseError(`cannot call populate_composite on a jsonb ${jsonTypeof(v)}`);
		return fields.map((f, i) => {
			const x = v.entries.get(f.name);
			if (x === undefined) return base === null ? null : base[i]!;
			return f.nested !== null && base !== null ? f.nested(x, base[i] as Row | null) : f.read(x);
		});
	};
}
define("jsonb_populate_record(struct, jsonb) -> struct", null, {
	strict: false,
	ret: (t) => t[0]!,
	make: ({ types }) => {
		const read = recordReader(types[0]!);
		return (base: Row | null, v: Json | null) => (v === null ? null : read(v, base));
	},
});
define("jsonb_to_record(jsonb) -> any", null, {
	ret: () => DataType.jsonb,
	make: ({ ret }) => {
		const read = recordReader(ret);
		return (v: Json) => read(v, null);
	},
});
/** `jsonb::map` and `jsonb_populate_map`. */
function jsonToMap(type: DataType): (v: Json) => [Value, Value][] {
	const value = jsonTo(type.value!);
	return (v) => {
		if (!(v instanceof JsonObject)) throw parseError(`cannot convert to map from a jsonb ${jsonTypeof(v)}`);
		if (type.key!.kind !== "varchar") throw parseError("cannot convert jsonb to a map with non-string keys");
		return [...v.entries].map(([k, x]) => [k, value(x)]);
	};
}
define("jsonb_populate_map(anymap, jsonb) -> anymap", null, {
	strict: false,
	ret: (t) => t[0]!,
	make: ({ types }) => {
		const read = jsonToMap(types[0]!);
		return (base: [Value, Value][] | null, v: Json | null) => {
			if (v === null) return null;
			return base === null ? read(v) : mapSet(types[0]!, base, read(v));
		};
	},
});

// ---- paths ----

const paths = new Map<string, JsonPath>();
function jsonPath(text: string): JsonPath {
	let p = paths.get(text);
	if (p === undefined) {
		p = new JsonPath(text);
		if (paths.size >= 256) paths.clear();
		paths.set(text, p);
	}
	return p;
}
/** Runs a path query. Evaluation errors give null when `silent`. */
export function queryPath(v: Json, path: string, vars: Json | undefined, silent: boolean): Json[] | null {
	const p = jsonPath(path);
	try {
		if (vars !== undefined && !(vars instanceof JsonObject)) {
			throw new RisingWaveError(SqlState.InvalidParameterValue, '"vars" argument is not an object');
		}
		return p.query(v, vars);
	} catch (error) {
		if (silent && error instanceof RisingWaveError) return null;
		throw error;
	}
}
const pathExists = (v: Json, path: string, vars?: Json, silent = false): boolean | null => {
	const found = queryPath(v, path, vars, silent);
	return found === null ? null : found.length > 0;
};
const pathMatch = (v: Json, path: string, vars?: Json, silent = false): boolean | null => {
	const found = queryPath(v, path, vars, silent);
	if (found === null) return null;
	const [first] = found;
	if (found.length !== 1 || (typeof first !== "boolean" && first !== JSON_NULL)) {
		if (silent) return null;
		throw invalidParam("jsonb_path_match", "single boolean result is expected");
	}
	return first === JSON_NULL ? null : (first as boolean);
};
const pathArray = (v: Json, path: string, vars?: Json, silent = false): Json | null => queryPath(v, path, vars, silent);
const pathFirst = (v: Json, path: string, vars?: Json, silent = false): Json | null => queryPath(v, path, vars, silent)?.[0] ?? null;
for (const [name, ret, f] of [
	["jsonb_path_exists", "boolean", pathExists],
	["jsonb_path_match", "boolean", pathMatch],
	["jsonb_path_query_array", "jsonb", pathArray],
	["jsonb_path_query_first", "jsonb", pathFirst],
] as const) {
	define(`${name}(jsonb, varchar) -> ${ret}`, f);
	define(`${name}(jsonb, varchar, jsonb) -> ${ret}`, f);
	define(`${name}(jsonb, varchar, jsonb, boolean) -> ${ret}`, f);
}

alias("jsonb_access", "jsonb_object_field", "jsonb_array_element");
alias("jsonb_access_str", "jsonb_object_field_text", "jsonb_array_element_text");
