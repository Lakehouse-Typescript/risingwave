import { bindError, invalidParam } from "../../errors.ts";
import { DataType } from "../../types/data-type.ts";
import { Decimal } from "../../types/decimal.ts";
import { Interval } from "../../types/interval.ts";
import { compareNullable, opsOf, type Row, type Value } from "../../types/value.ts";
import { outputText } from "../cast.ts";
import { alias, define } from "../registry.ts";

const safe = { safe: true };
const first = (types: readonly DataType[]): DataType => types[0]!;
const elemOf = (types: readonly DataType[]): DataType => types[0]!.elem!;

const unnest = (type: DataType): DataType => (type.kind === "list" ? unnest(type.elem!) : type);
/** All values of a nested list, at any depth. */
function flatten(type: DataType, list: Row): Row {
	if (type.elem!.kind !== "list") return list;
	const out: Row = [];
	for (const x of list) if (x !== null) out.push(...flatten(type.elem!, x as Row));
	return out;
}

define("array(...) -> any", (...items: Value[]) => items, {
	strict: false,
	safe: true,
	ret: (t) => DataType.list(t[0] ?? DataType.varchar),
});

define("array_access(anyarray, int4) -> any", (list: Row, i: number) => (i < 1 ? null : (list[i - 1] ?? null)), {
	safe: true,
	ret: elemOf,
});
define(
	"array_range_access(anyarray, int4, int4) -> anyarray",
	(list: Row, from: number, to: number) => {
		const start = Math.max(from, 1);
		const end = Math.min(Math.max(to, 0), list.length);
		return start <= end ? list.slice(start - 1, end) : [];
	},
	{ safe: true, ret: first },
);
define("array_length(anyarray) -> int4", (list: Row) => list.length, safe);
define("array_length(anyarray, int4) -> int4", (list: Row, d: number) => {
	if (d > 1) throw invalidParam("dimension", "array_length for dimensions greater than 1 not supported");
	return d <= 0 ? null : list.length;
});
alias("array_length", "array_upper");
define("cardinality(anyarray) -> int4", null, {
	safe: true,
	make:
		({ types }) =>
		(list: Row) =>
			flatten(first(types), list).length,
});
define("array_dims(anyarray) -> varchar", (list: Row) => `[1:${list.length}]`, safe);

for (const withNull of [false, true]) {
	define(`array_to_string(anyarray, varchar${withNull ? ", varchar" : ""}) -> varchar`, null, {
		safe: true,
		make: ({ types, zone }) => {
			const text = outputText(unnest(first(types)), zone);
			return (list: Row, sep: string, none: string | null = null) => {
				const parts: string[] = [];
				for (const x of flatten(first(types), list)) {
					if (x !== null) parts.push(text(x));
					else if (none !== null) parts.push(none);
				}
				return parts.join(sep);
			};
		},
	});
}
alias("array_to_string", "array_join");

const loose = { strict: false, safe: true, ret: first };
define("array_cat(anyarray, anyarray) -> anyarray", null, {
	...loose,
	make: ({ types }) => {
		const [l, r] = types as [DataType, DataType];
		if (l.equals(r)) return (a: Row | null, b: Row | null) => (a === null ? b : b === null ? a : [...a, ...b]);
		// One side can be an element of the other, like `ARRAY[[1]] || ARRAY[2]`.
		if (l.elem!.equals(r)) return (a: Row | null, b: Row | null) => (b === null ? a : [...(a ?? []), b]);
		return (a: Row | null, b: Row | null) => (a === null ? b : [a, ...(b ?? [])]);
	},
	ret: (types) => (types[0]!.equals(types[1]!) || types[0]!.elem!.equals(types[1]!) ? types[0]! : types[1]!),
});
define("array_append(anyarray, any) -> anyarray", (list: Row | null, x: Value) => [...(list ?? []), x], loose);
define("array_prepend(any, anyarray) -> anyarray", (x: Value, list: Row | null) => [x, ...(list ?? [])], { ...loose, ret: (t) => t[1]! });

const equality = (type: DataType) => {
	const ops = opsOf(type);
	return (a: Value, b: Value) => (a === null || b === null ? a === b : ops.compare(a, b) === 0);
};
define("array_remove(anyarray, any) -> anyarray", null, {
	...loose,
	make: ({ types }) => {
		const eq = equality(elemOf(types));
		return (list: Row | null, x: Value) => (list === null ? null : list.filter((v) => !eq(v, x)));
	},
});
define("array_replace(anyarray, any, any) -> anyarray", null, {
	...loose,
	make: ({ types }) => {
		const eq = equality(elemOf(types));
		return (list: Row | null, from: Value, to: Value) => (list === null ? null : list.map((v) => (eq(v, from) ? to : v)));
	},
});
define("array_position(anyarray, any) -> int4", null, {
	strict: false,
	safe: true,
	make: ({ types }) => {
		const eq = equality(elemOf(types));
		return (list: Row | null, x: Value) => (list === null ? null : list.findIndex((v) => eq(v, x)) + 1 || null);
	},
});
define("array_position(anyarray, any, int4) -> int4", null, {
	strict: false,
	make: ({ types }) => {
		const eq = equality(elemOf(types));
		return (list: Row | null, x: Value, start: number | null) => {
			if (list === null) return null;
			if (start === null) throw invalidParam("start", "initial position must not be null");
			for (let i = Math.max(start, 1) - 1; i < list.length; i++) if (eq(list[i]!, x)) return i + 1;
			return null;
		};
	},
});
define("array_positions(anyarray, any) -> int4[]", null, {
	strict: false,
	safe: true,
	make: ({ types }) => {
		const eq = equality(elemOf(types));
		return (list: Row | null, x: Value) => {
			if (list === null) return null;
			const out: number[] = [];
			for (const [i, v] of list.entries()) if (eq(v, x)) out.push(i + 1);
			return out;
		};
	},
});
define("array_distinct(anyarray) -> anyarray", null, {
	safe: true,
	ret: first,
	make: ({ types }) => {
		const ops = opsOf(elemOf(types));
		return (list: Row) => {
			const seen = new Set<unknown>();
			return list.filter((v) => {
				const k = v === null ? null : ops.key(v);
				return !seen.has(k) && seen.add(k);
			});
		};
	},
});
define("array_sort(anyarray) -> anyarray", null, {
	safe: true,
	ret: first,
	make: ({ types }) => {
		const ops = opsOf(elemOf(types));
		return (list: Row) => [...list].sort((a, b) => compareNullable(ops, a, b));
	},
});
define("array_reverse(anyarray) -> anyarray", (list: Row) => [...list].reverse(), { safe: true, ret: first });
for (const [name, sign] of [
	["array_min", -1],
	["array_max", 1],
] as const) {
	define(`${name}(anyarray) -> any`, null, {
		safe: true,
		ret: elemOf,
		make: ({ types }) => {
			const { compare } = opsOf(elemOf(types));
			return (list: Row) => {
				let best: Value = null;
				for (const v of list) if (v !== null && (best === null || compare(v, best) * sign > 0)) best = v;
				return best;
			};
		},
	});
}

const sum =
	<A, S extends Value>(zero: S, add: (s: S, v: A) => S) =>
	(list: Row): Value => {
		let s = zero;
		let any = false;
		for (const v of list) {
			if (v === null) continue;
			any = true;
			s = add(s, v as A);
		}
		return any ? s : null;
	};
define(
	"array_sum(int2[]) -> int8",
	sum(0n, (s: bigint, v: number) => s + BigInt(v)),
);
define(
	"array_sum(int4[]) -> int8",
	sum(0n, (s: bigint, v: number) => s + BigInt(v)),
);
define(
	"array_sum(int8[]) -> decimal",
	sum(Decimal.ZERO, (s: Decimal, v: bigint) => s.add(Decimal.fromBigInt(v))),
);
define(
	"array_sum(decimal[]) -> decimal",
	sum(Decimal.ZERO, (s: Decimal, v: Decimal) => s.add(v)),
);
define(
	"array_sum(float4[]) -> float4",
	sum(0, (s: number, v: number) => Math.fround(s + v)),
);
define(
	"array_sum(float8[]) -> float8",
	sum(0, (s: number, v: number) => s + v),
);
define(
	"array_sum(interval[]) -> interval",
	sum(Interval.ZERO, (s: Interval, v: Interval) => s.add(v)),
);

for (const [name, test] of [
	["array_contains", (l: Set<unknown>, r: unknown[]) => r.every((k) => k !== null && l.has(k))],
	["array_overlaps", (l: Set<unknown>, r: unknown[]) => r.some((k) => k !== null && l.has(k))],
] as const) {
	const register = (as: string, swap: boolean) =>
		define(`${as}(anyarray, anyarray) -> boolean`, null, {
			safe: true,
			make: ({ types }) => {
				const [a, b] = swap ? [types[1]!, types[0]!] : [types[0]!, types[1]!];
				const ops = opsOf(unnest(a));
				const keys = (type: DataType, list: Row) => flatten(type, list).map((v) => (v === null ? null : ops.key(v)));
				return (x: Row, y: Row) => {
					const [l, r] = swap ? [y, x] : [x, y];
					return test(new Set(keys(a, l)), keys(b, r));
				};
			},
		});
	register(name, false);
	if (name === "array_contains") register("array_contained", true);
}
alias("array_contains", "arraycontains");
alias("array_contained", "arraycontained");
alias("array_overlaps", "array_is_overlap", "array_is_intersect");

define(
	"trim_array(anyarray, int4) -> anyarray",
	(list: Row, n: number) => {
		if (n < 0) throw invalidParam("n", "less than zero");
		if (n > list.length) throw invalidParam("n", "more than array length");
		return list.slice(0, list.length - n);
	},
	{ ret: first },
);
define("array_flatten(anyarray) -> anyarray", (list: Row) => list.flatMap((x) => (x === null ? [] : (x as Row))), {
	safe: true,
	ret: (types) => {
		const elem = types[0]!.elem!;
		if (elem.kind !== "list") throw bindError("function array_flatten requires an array of arrays");
		return elem;
	},
});

// ---- maps ----

type Entry = [Value, Value];
const entryType = (map: DataType) =>
	DataType.struct([
		{ name: "key", type: map.key! },
		{ name: "value", type: map.value! },
	]);

const KEY_KINDS = new Set(["int2", "int4", "int8", "varchar"]);

/** The type of a map, or an error when a key type cannot be a map key. */
function mapType(key: DataType, value: DataType): DataType {
	if (!KEY_KINDS.has(key.kind)) throw bindError(`invalid map key type: ${key}`);
	return DataType.map(key, value);
}

function buildMap(key: DataType, entries: Entry[]): Entry[] {
	const ops = opsOf(key);
	const seen = new Set<unknown>();
	for (const [k] of entries) {
		if (k === null) throw invalidParam("map key", "map keys must not be NULL");
		const id = ops.key(k);
		if (seen.has(id)) throw invalidParam("map keys", "map keys must be unique");
		seen.add(id);
	}
	return entries;
}

define("map_from_key_values(anyarray, anyarray) -> anymap", null, {
	ret: ([k, v]) => mapType(k!.elem!, v!.elem!),
	make:
		({ types }) =>
		(keys: Row, values: Row) => {
			if (keys.length !== values.length) throw invalidParam("map", "map keys and values have different length");
			return buildMap(
				elemOf(types),
				keys.map((k, i) => [k, values[i]!]),
			);
		},
});
define("map_from_entries(anyarray) -> anymap", null, {
	ret: ([list]) => {
		const f = list!.elem!.fields;
		if (f === undefined || f.length !== 2) throw bindError("map_from_entries needs an array of (key, value) rows");
		return mapType(f[0]!.type, f[1]!.type);
	},
	make:
		({ types }) =>
		(entries: Row) => {
			if (entries.includes(null)) throw invalidParam("map entries", "map entries must not be NULL");
			return buildMap(
				elemOf(types).fields![0]!.type,
				entries.map((e) => [...(e as Entry)] as Entry),
			);
		},
});
define("map_access(anymap, any) -> any", null, {
	safe: true,
	ret: (t) => t[0]!.value!,
	make: ({ types }) => {
		const eq = opsOf(first(types).key!);
		return (map: Entry[], k: Value) => map.find((e) => eq.compare(e[0], k) === 0)?.[1] ?? null;
	},
});
define("map_contains(anymap, any) -> boolean", null, {
	safe: true,
	make: ({ types }) => {
		const eq = opsOf(first(types).key!);
		return (map: Entry[], k: Value) => map.some((e) => eq.compare(e[0], k) === 0);
	},
});
define("map_keys(anymap) -> anyarray", (map: Entry[]) => map.map((e) => e[0]), { safe: true, ret: (t) => DataType.list(t[0]!.key!) });
define("map_values(anymap) -> anyarray", (map: Entry[]) => map.map((e) => e[1]), { safe: true, ret: (t) => DataType.list(t[0]!.value!) });
define("map_entries(anymap) -> anyarray", (map: Entry[]) => map.map((e) => [...e]), {
	safe: true,
	ret: (t) => DataType.list(entryType(t[0]!)),
});
define("map_length(anymap) -> int4", (map: Entry[]) => map.length, safe);
const mapSet = (type: DataType, map: Entry[], add: Entry[]): Entry[] => {
	const ops = opsOf(type.key!);
	const kept = map.filter((e) => !add.some((a) => ops.compare(a[0], e[0]) === 0));
	return [...kept, ...add];
};
define("map_cat(anymap, anymap) -> anymap", null, {
	...loose,
	make:
		({ types }) =>
		(a: Entry[] | null, b: Entry[] | null) =>
			a === null ? b : b === null ? a : mapSet(first(types), a, b),
});
define("map_insert(anymap, any, any) -> anymap", null, {
	...loose,
	make:
		({ types }) =>
		(map: Entry[] | null, k: Value, v: Value) =>
			map === null ? null : k === null ? map : mapSet(first(types), map, [[k, v]]),
});
define("map_delete(anymap, any) -> anymap", null, {
	...loose,
	make: ({ types }) => {
		const ops = opsOf(first(types).key!);
		return (map: Entry[] | null, k: Value) => (map === null || k === null ? map : map.filter((e) => ops.compare(e[0], k) !== 0));
	},
});

export { mapSet };
