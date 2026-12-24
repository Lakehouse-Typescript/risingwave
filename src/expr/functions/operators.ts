import { bindError, divisionByZero, outOfRange } from "../../errors.ts";
import { DataType } from "../../types/data-type.ts";
import { addInterval, NANOS_PER_DAY, USECS_PER_DAY_NUM } from "../../types/datetime.ts";
import { Decimal } from "../../types/decimal.ts";
import { Interval } from "../../types/interval.ts";
import { compareJson } from "../../types/jsonb.ts";
import { dateToTimestamp, I16_MAX, I32_MAX, opsOf, type Row, type Value } from "../../types/value.ts";
import { outputText } from "../cast.ts";
import type { Evaluator } from "../expr.ts";
import { type CallInfo, define, type Impl } from "../registry.ts";
import { addTimestamptz } from "./datetime.ts";

const INTS = ["int2", "int4", "int8"] as const;
const FLOATS = ["float4", "float8"] as const;

const int16 = (n: number): number => {
	if (n > I16_MAX || n < -I16_MAX - 1) throw outOfRange();
	return n;
};
const int32 = (n: number): number => {
	if (n > I32_MAX || n < -I32_MAX - 1) throw outOfRange();
	return n === 0 ? 0 : n;
};
const int64 = (n: bigint): bigint => {
	if (BigInt.asIntN(64, n) !== n) throw outOfRange();
	return n;
};
const int256 = (n: bigint): bigint => {
	if (BigInt.asIntN(256, n) !== n) throw outOfRange();
	return n;
};

/** Integer operators for every pair of widths. The result has the wider type. */
function integers(name: string, small: (a: number, b: number) => number, big: (a: bigint, b: bigint) => bigint): void {
	for (const [i, l] of INTS.entries()) {
		for (const [j, r] of INTS.entries()) {
			const ret = INTS[Math.max(i, j)]!;
			let impl: Impl;
			if (ret === "int8") {
				if (l === "int8" && r === "int8") impl = (a: bigint, b: bigint) => int64(big(a, b));
				else impl = (a: Value, b: Value) => int64(big(BigInt(a as number), BigInt(b as number)));
			} else if (ret === "int4") impl = (a: number, b: number) => int32(small(a, b));
			else impl = (a: number, b: number) => int16(small(a, b));
			define(`${name}(${l}, ${r}) -> ${ret}`, impl);
		}
	}
	define(`${name}(int256, int256) -> int256`, (a: bigint, b: bigint) => int256(big(a, b)));
}

/** Float operators for every pair of widths. As in RisingWave, a result that is too large is infinite, not an error. */
function floats(name: string, f: (a: number, b: number) => number): void {
	for (const l of FLOATS) {
		for (const r of FLOATS) {
			const single = l === "float4" && r === "float4";
			define(`${name}(${l}, ${r}) -> ${single ? "float4" : "float8"}`, single ? (a: number, b: number) => Math.fround(f(a, b)) : f, {
				safe: true,
			});
		}
	}
}

const nonZero = (b: number): number => {
	if (b === 0) throw divisionByZero();
	return b;
};
const nonZeroBig = (b: bigint): bigint => {
	if (b === 0n) throw divisionByZero();
	return b;
};

integers(
	"add",
	(a, b) => a + b,
	(a, b) => a + b,
);
integers(
	"subtract",
	(a, b) => a - b,
	(a, b) => a - b,
);
integers(
	"multiply",
	(a, b) => a * b,
	(a, b) => a * b,
);
integers(
	"divide",
	(a, b) => Math.trunc(a / nonZero(b)),
	(a, b) => a / nonZeroBig(b),
);
integers(
	"modulus",
	(a, b) => a % nonZero(b),
	(a, b) => a % nonZeroBig(b),
);
floats("add", (a, b) => a + b);
floats("subtract", (a, b) => a - b);
floats("multiply", (a, b) => a * b);
floats("divide", (a, b) => a / b);
define("divide(int256, float8) -> float8", (a: bigint, b: number) => Number(a) / b, { safe: true });
for (const r of INTS) define(`divide(int256, ${r}) -> int256`, (a: bigint, b: bigint | number) => a / nonZeroBig(BigInt(b)));

define("add(decimal, decimal) -> decimal", (a: Decimal, b: Decimal) => a.add(b));
define("subtract(decimal, decimal) -> decimal", (a: Decimal, b: Decimal) => a.sub(b));
define("multiply(decimal, decimal) -> decimal", (a: Decimal, b: Decimal) => a.mul(b));
define("divide(decimal, decimal) -> decimal", (a: Decimal, b: Decimal) => a.div(b));
define("modulus(decimal, decimal) -> decimal", (a: Decimal, b: Decimal) => a.rem(b));

define("neg(int2) -> int2", (a: number) => int16(a === 0 ? 0 : -a));
define("neg(int4) -> int4", (a: number) => int32(a === 0 ? 0 : -a));
define("neg(int8) -> int8", (a: bigint) => int64(-a));
define("neg(int256) -> int256", (a: bigint) => int256(-a));
define("neg(*float) -> auto", (a: number) => -a, { safe: true });
define("neg(decimal) -> decimal", (a: Decimal) => a.negate(), { safe: true });
define("neg(interval) -> interval", (a: Interval) => a.negate());
define("abs(int2) -> int2", (a: number) => int16(Math.abs(a)));
define("abs(int4) -> int4", (a: number) => int32(Math.abs(a)));
define("abs(int8) -> int8", (a: bigint) => int64(a < 0n ? -a : a));
define("abs(int256) -> int256", (a: bigint) => int256(a < 0n ? -a : a));
define("abs(*float) -> auto", (a: number) => Math.abs(a), { safe: true });
define("abs(decimal) -> decimal", (a: Decimal) => a.abs(), { safe: true });

// ---- bits ----

for (const [i, l] of INTS.entries()) {
	for (const [j, r] of INTS.entries()) {
		const ret = INTS[Math.max(i, j)]!;
		const big = ret === "int8";
		const pair = (small: (a: number, b: number) => number, wide: (a: bigint, b: bigint) => bigint): Impl =>
			big ? (a: Value, b: Value) => wide(BigInt(a as number), BigInt(b as number)) : small;
		define(
			`bitwise_and(${l}, ${r}) -> ${ret}`,
			pair(
				(a, b) => a & b,
				(a, b) => a & b,
			),
			{ safe: true },
		);
		define(
			`bitwise_or(${l}, ${r}) -> ${ret}`,
			pair(
				(a, b) => a | b,
				(a, b) => a | b,
			),
			{ safe: true },
		);
		define(
			`bitwise_xor(${l}, ${r}) -> ${ret}`,
			pair(
				(a, b) => a ^ b,
				(a, b) => a ^ b,
			),
			{ safe: true },
		);
	}
	const width = [16, 32, 64][i]!;
	const amount = (n: number) => {
		if (n < 0 || n >= width) throw outOfRange();
		return n;
	};
	for (const r of ["int2", "int4"]) {
		if (l === "int8") {
			define(`bitwise_shift_left(int8, ${r}) -> int8`, (a: bigint, n: number) => BigInt.asIntN(64, a << BigInt(amount(n))));
			define(`bitwise_shift_right(int8, ${r}) -> int8`, (a: bigint, n: number) => a >> BigInt(amount(n)));
		} else {
			const wrap = l === "int2" ? (x: number) => (x << 16) >> 16 : (x: number) => x | 0;
			define(`bitwise_shift_left(${l}, ${r}) -> ${l}`, (a: number, n: number) => wrap(a << amount(n)));
			define(`bitwise_shift_right(${l}, ${r}) -> ${l}`, (a: number, n: number) => a >> amount(n));
		}
	}
	define(`bitwise_not(${l}) -> ${l}`, l === "int8" ? (a: bigint) => ~a : (a: number) => ~a, { safe: true });
}

// ---- dates, times and intervals ----

const usecsInDay = (u: bigint): number => {
	const n = Number(u);
	if (n < 0 || n >= USECS_PER_DAY_NUM) throw outOfRange();
	return n;
};
const dateRange = (d: number): number => {
	if (d > 95026601 || d < -96465658) throw outOfRange();
	return d;
};
const number = (v: Value): number => (v instanceof Decimal ? v.toNumber() : Number(v));

define("add(interval, interval) -> interval", (a: Interval, b: Interval) => a.add(b));
define("subtract(interval, interval) -> interval", (a: Interval, b: Interval) => a.sub(b));
define("add(date, int4) -> date", (d: number, n: number) => dateRange(d + n));
define("add(int4, date) -> date", (n: number, d: number) => dateRange(d + n));
define("subtract(date, int4) -> date", (d: number, n: number) => dateRange(d - n));
define("subtract(date, date) -> int4", (a: number, b: number) => a - b);
define("add(date, time) -> timestamp", (d: number, t: number) => dateToTimestamp(d) + BigInt(t) * 1000n);
define("add(time, date) -> timestamp", (t: number, d: number) => dateToTimestamp(d) + BigInt(t) * 1000n);
define("add(date, interval) -> timestamp", (d: number, i: Interval) => addInterval(dateToTimestamp(d), i));
define("add(interval, date) -> timestamp", (i: Interval, d: number) => addInterval(dateToTimestamp(d), i));
define("subtract(date, interval) -> timestamp", (d: number, i: Interval) => addInterval(dateToTimestamp(d), i, -1));
define("add(timestamp, interval) -> timestamp", (t: bigint, i: Interval) => addInterval(t, i));
define("add(interval, timestamp) -> timestamp", (i: Interval, t: bigint) => addInterval(t, i));
define("subtract(timestamp, interval) -> timestamp", (t: bigint, i: Interval) => addInterval(t, i, -1));
define("subtract(timestamp, timestamp) -> interval", (a: bigint, b: bigint) => {
	const d = a - b;
	const days = d / NANOS_PER_DAY;
	return new Interval(0, Number(days), (d - days * NANOS_PER_DAY) / 1000n);
});
define("add(time, interval) -> time", (t: number, i: Interval) => usecsInDay(BigInt(t) + i.usecs));
define("add(interval, time) -> time", (i: Interval, t: number) => usecsInDay(BigInt(t) + i.usecs));
define("subtract(time, interval) -> time", (t: number, i: Interval) => usecsInDay(BigInt(t) - i.usecs));
define("subtract(time, time) -> interval", (a: number, b: number) => new Interval(0, 0, BigInt(a - b)));
define("add(timestamptz, interval) -> timestamptz", null, {
	make:
		({ zone }) =>
		(t: bigint, i: Interval) =>
			addTimestamptz(t, i, zone),
});
define("add(interval, timestamptz) -> timestamptz", null, {
	make:
		({ zone }) =>
		(i: Interval, t: bigint) =>
			addTimestamptz(t, i, zone),
});
define("subtract(timestamptz, interval) -> timestamptz", null, {
	make:
		({ zone }) =>
		(t: bigint, i: Interval) =>
			addTimestamptz(t, i.negate(), zone),
});
define("subtract(timestamptz, timestamptz) -> interval", (a: bigint, b: bigint) => new Interval(0, 0, a - b).justifyHours());
for (const t of [...INTS]) {
	define(`multiply(interval, ${t}) -> interval`, (i: Interval, n: Value) => i.mulInt(int32(Number(n))));
	define(`multiply(${t}, interval) -> interval`, (n: Value, i: Interval) => i.mulInt(int32(Number(n))));
}
for (const t of ["float4", "float8", "decimal"]) {
	define(`multiply(interval, ${t}) -> interval`, (i: Interval, n: Value) => i.mul(number(n)));
	define(`multiply(${t}, interval) -> interval`, (n: Value, i: Interval) => i.mul(number(n)));
}
for (const t of [...INTS, "float4", "float8", "decimal"]) {
	define(`divide(interval, ${t}) -> interval`, (i: Interval, n: Value) => i.div(nonZero(number(n))));
}

// ---- comparison ----

const COMPARISONS = {
	equal: (c: number) => c === 0,
	not_equal: (c: number) => c !== 0,
	less_than: (c: number) => c < 0,
	less_than_or_equal: (c: number) => c <= 0,
	greater_than: (c: number) => c > 0,
	greater_than_or_equal: (c: number) => c >= 0,
} as const;

const PLAIN: Record<keyof typeof COMPARISONS, Impl> = {
	// biome-ignore lint/suspicious/noDoubleEquals: a number and a bigint can be equal
	equal: (a, b) => a == b,
	// biome-ignore lint/suspicious/noDoubleEquals: a number and a bigint can differ
	not_equal: (a, b) => a != b,
	less_than: (a, b) => a < b,
	less_than_or_equal: (a, b) => a <= b,
	greater_than: (a, b) => a > b,
	greater_than_or_equal: (a, b) => a >= b,
};

/** Types whose values JavaScript operators compare the way SQL does. */
const PLAIN_KINDS = new Set(["boolean", "int2", "int4", "int8", "int256", "serial", "date", "time", "timestamp", "timestamptz"]);

function comparison(types: readonly DataType[]): (a: Value, b: Value) => number {
	const [l, r] = types as [DataType, DataType];
	if (l.kind === "date" && r.kind === "timestamp") return (a, b) => cmp(dateToTimestamp(a as number), b as bigint);
	if (l.kind === "timestamp" && r.kind === "date") return (a, b) => cmp(a as bigint, dateToTimestamp(b as number));
	if (l.kind === "time" && r.kind === "interval") return (a, b) => cmp(BigInt(a as number), (b as Interval).total());
	if (l.kind === "interval" && r.kind === "time") return (a, b) => cmp((a as Interval).total(), BigInt(b as number));
	if (l.isInteger() && r.isInteger()) return (a, b) => cmp(a as number, b as number);
	if (l.kind === "jsonb") return compareJson as (a: Value, b: Value) => number;
	return opsOf(l).compare;
}

const cmp = (a: number | bigint, b: number | bigint): number => (a < b ? -1 : a > b ? 1 : 0);

const comparable: [string, string][] = [];
for (const l of INTS) for (const r of INTS) comparable.push([l, r]);
for (const l of FLOATS) for (const r of FLOATS) comparable.push([l, r]);
for (const t of [
	"boolean",
	"decimal",
	"int256",
	"serial",
	"varchar",
	"bytea",
	"date",
	"time",
	"timestamp",
	"timestamptz",
	"interval",
	"jsonb",
	"anyarray",
	"struct",
]) {
	comparable.push([t, t]);
}
comparable.push(["date", "timestamp"], ["timestamp", "date"], ["time", "interval"], ["interval", "time"]);

for (const [l, r] of comparable) {
	for (const [name, test] of Object.entries(COMPARISONS)) {
		if (l === "jsonb" && name !== "equal" && name !== "not_equal") continue;
		define(`${name}(${l}, ${r}) -> boolean`, null, {
			safe: true,
			make: ({ types }) => {
				const [a, b] = types as [DataType, DataType];
				if (PLAIN_KINDS.has(a.kind) && PLAIN_KINDS.has(b.kind) && (a.kind === b.kind || a.isInteger())) {
					return PLAIN[name as "equal"];
				}
				if (a.kind === "varchar" && (name === "equal" || name === "not_equal")) return PLAIN[name as "equal"];
				const compare = comparison(types);
				return (x: Value, y: Value) => test(compare(x, y));
			},
		});
	}
}
for (const [l, r] of [...comparable, ["vector", "vector"]] as const) {
	for (const distinct of [true, false]) {
		define(`${distinct ? "is_distinct_from" : "is_not_distinct_from"}(${l}, ${r}) -> boolean`, null, {
			strict: false,
			safe: true,
			make: ({ types }) => {
				const compare = comparison(types);
				return (a: Value, b: Value) => {
					const same = a === null || b === null ? a === b : compare(a, b) === 0;
					return same !== distinct;
				};
			},
		});
	}
}

// ---- logic ----

define("not(boolean) -> boolean", (a: boolean) => !a, { safe: true });
define("is_true(boolean) -> boolean", (a: boolean | null) => a === true, { strict: false, safe: true });
define("is_not_true(boolean) -> boolean", (a: boolean | null) => a !== true, { strict: false, safe: true });
define("is_false(boolean) -> boolean", (a: boolean | null) => a === false, { strict: false, safe: true });
define("is_not_false(boolean) -> boolean", (a: boolean | null) => a !== false, { strict: false, safe: true });
define("is_unknown(boolean) -> boolean", (a: boolean | null) => a === null, { strict: false, safe: true });
define("is_not_unknown(boolean) -> boolean", (a: boolean | null) => a !== null, { strict: false, safe: true });
define("is_null(any) -> boolean", (a: Value) => a === null, { strict: false, safe: true });
define("is_not_null(any) -> boolean", (a: Value) => a !== null, { strict: false, safe: true });

define("and(boolean, ...) -> boolean", null, {
	safe: true,
	build: (args) => {
		if (args.length === 2) {
			const [l, r] = args as [Evaluator, Evaluator];
			return (row) => {
				const a = l(row);
				if (a === false) return false;
				const b = r(row);
				if (b === false) return false;
				return a === null || b === null ? null : true;
			};
		}
		return (row) => {
			let out: boolean | null = true;
			for (const a of args) {
				const v = a(row);
				if (v === false) return false;
				if (v === null) out = null;
			}
			return out;
		};
	},
});
define("or(boolean, ...) -> boolean", null, {
	safe: true,
	build: (args) => (row) => {
		let out: boolean | null = false;
		for (const a of args) {
			const v = a(row);
			if (v === true) return true;
			if (v === null) out = null;
		}
		return out;
	},
});

/** Arguments are condition, result, condition, result, ..., and maybe a last result. */
define("case(...) -> any", null, {
	ret: () => DataType.varchar,
	build: (args) => {
		const n = args.length >> 1;
		const otherwise = args.length % 2 === 1 ? args[args.length - 1]! : null;
		return (row) => {
			for (let i = 0; i < n; i++) if (args[2 * i]!(row) === true) return args[2 * i + 1]!(row);
			return otherwise === null ? null : otherwise(row);
		};
	},
});
define("coalesce(...) -> any", null, {
	ret: () => DataType.varchar,
	build: (args) => (row) => {
		for (const a of args) {
			const v = a(row);
			if (v !== null) return v;
		}
		return null;
	},
});
define("nullif(any, any) -> any", null, {
	ret: () => DataType.varchar,
	build: (args, call) => {
		const [l, r] = args as [Evaluator, Evaluator];
		const compare = opsOf(call.types[0]!).compare;
		return (row) => {
			const a = l(row);
			if (a === null) return null;
			const b = r(row);
			return b !== null && compare(a, b) === 0 ? null : a;
		};
	},
});

for (const [name, sign] of [
	["greatest", 1],
	["least", -1],
] as const) {
	define(`${name}(...) -> any`, null, {
		strict: false,
		safe: true,
		ret: () => DataType.varchar,
		make: ({ types }) => {
			const { compare } = opsOf(types[0]!);
			return (...args: Value[]) => {
				let best: Value = null;
				// Of equal values, such as 1.5 and 1.50, greatest takes the last and least the first.
				for (const a of args) if (a !== null && (best === null || compare(a, best) * sign > (sign > 0 ? -1 : 0))) best = a;
				return best;
			};
		},
	});
}

/** `x IN (a, b, ...)` where every argument has the type of `x`. */
define("in(any, ...) -> boolean", null, {
	safe: true,
	ret: () => DataType.boolean,
	build: (args, { types, constants }) => {
		const type = types[0]!;
		const ops = type.kind === "jsonb" ? { key: opsOf(type).key, compare: compareJson as (a: Value, b: Value) => number } : opsOf(type);
		const x = args[0]!;
		const rest = args.slice(1);
		if (type.kind !== "jsonb" && constants.slice(1).every((c) => c !== undefined)) {
			const set = new Set<unknown>();
			let hasNull = false;
			for (const c of constants.slice(1)) {
				if (c === null) hasNull = true;
				else set.add(ops.key(c!));
			}
			return (row) => {
				const v = x(row);
				if (v === null) return null;
				return set.has(ops.key(v)) ? true : hasNull ? null : false;
			};
		}
		return (row) => {
			const v = x(row);
			if (v === null) return null;
			let out: boolean | null = false;
			for (const a of rest) {
				const w = a(row);
				if (w === null) out = null;
				else if (ops.compare(v, w) === 0) return true;
			}
			return out;
		};
	},
});

/** `x op ANY(list)` and `x op ALL(list)`. The binder supplies the operator as `apply`. */
export function quantified(all: boolean, test: Impl): Impl {
	return (x: Value, list: Row | null) => {
		if (list === null) return null;
		let out: boolean | null = all;
		for (const item of list) {
			const v = x === null || item === null ? null : test(x, item);
			if (v === !all) return !all;
			if (v === null) out = null;
		}
		return out;
	};
}

// ---- text of values ----

define("concat_op(varchar, varchar) -> varchar", (a: string, b: string) => a + b, { safe: true });
define("bytea_concat_op(bytea, bytea) -> bytea", (a: Uint8Array, b: Uint8Array) => Buffer.concat([a, b]), { safe: true });

const texts = ({ types, zone }: CallInfo) => types.map((t) => outputText(t, zone));

define("concat(any, ...) -> varchar", null, {
	strict: false,
	safe: true,
	make: (call) => {
		const text = texts(call);
		return (...args: Value[]) => {
			let out = "";
			for (let i = 0; i < args.length; i++) if (args[i] !== null) out += text[i]!(args[i]!);
			return out;
		};
	},
});
define("concat_ws(varchar, any, ...) -> varchar", null, {
	strict: false,
	safe: true,
	make: (call) => {
		const text = texts(call);
		return (sep: string | null, ...args: Value[]) => {
			if (sep === null) return null;
			const parts: string[] = [];
			for (let i = 0; i < args.length; i++) if (args[i] !== null) parts.push(text[i + 1]!(args[i]!));
			return parts.join(sep);
		};
	},
});

// ---- rows and fields ----

define("row(...) -> struct", (...args: Value[]) => args, {
	strict: false,
	safe: true,
	ret: (types) => DataType.struct(types.map((type) => ({ name: "", type }))),
});
define("field(struct, int4) -> any", (row: Row, i: number) => row[i] ?? null, { safe: true, ret: () => DataType.varchar });

/** Fails when a value for a NOT NULL column is NULL. */
define(
	"check_not_null(any, varchar, varchar) -> any",
	(v: Value, column: string, table: string) => {
		if (v === null) throw bindError(`null value in column "${column}" of relation "${table}" violates not-null constraint`);
		return v;
	},
	{ strict: false, ret: (types) => types[0]! },
);
