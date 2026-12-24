import { bindError, outOfRange, RisingWaveError, SqlState } from "../errors.ts";
import { DataType } from "../types/data-type.ts";
import { Decimal } from "../types/decimal.ts";
import { Interval } from "../types/interval.ts";
import { type Json, JsonObject } from "../types/jsonb.ts";
import { opsOf, type Value } from "../types/value.ts";
import { jsonOf } from "./functions/json.ts";
import { parseSigType, type SigType } from "./registry.ts";

/** Running state of one aggregate for one group. */
export interface Accumulator {
	/** Takes the arguments of one row. The second is null for functions with one argument. */
	add(a: Value, b: Value): void;
	/** Forgets a row that was added before. Only for invertible aggregates. */
	remove(a: Value, b: Value): void;
	value(): Value;
	save(): Value[];
	load(state: readonly Value[]): void;
}

export interface Aggregate {
	readonly name: string;
	readonly params: readonly SigType[];
	readonly ret: DataType | ((types: readonly DataType[]) => DataType);
	/** The state can forget a row, so a changing input needs no copy of its rows. */
	readonly invertible: boolean;
	/** The state does not grow with the input when rows only arrive. */
	readonly compact: boolean;
	/** The result depends on the order of the rows. */
	readonly ordered: boolean;
	/** Returns a factory of states. `retract` asks for states that support `remove`. */
	readonly create: (types: readonly DataType[], direct: readonly Value[], retract: boolean) => () => Accumulator;
}

const REGISTRY = new Map<string, Aggregate[]>();

interface Options {
	readonly invertible?: boolean;
	readonly compact?: boolean;
	readonly ordered?: boolean;
	readonly ret?: (types: readonly DataType[]) => DataType;
}

function defineAggregate(signature: string, create: Aggregate["create"], options: Options = {}): void {
	const m = /^(\w+)\((.*)\)\s*->\s*(.+)$/.exec(signature)!;
	const params = m[2] === "" ? [] : m[2]!.split(",").map((p) => parseSigType(p));
	const invertible = options.invertible ?? false;
	const agg: Aggregate = {
		name: m[1]!,
		params,
		ret: options.ret ?? (parseSigType(m[3]!) as DataType),
		invertible,
		compact: options.compact ?? invertible,
		ordered: options.ordered ?? false,
		create,
	};
	const list = REGISTRY.get(agg.name);
	if (list === undefined) REGISTRY.set(agg.name, [agg]);
	else list.push(agg);
}

export function aggregatesNamed(name: string): readonly Aggregate[] {
	return REGISTRY.get(name) ?? [];
}

export function aggregateNames(): string[] {
	return [...REGISTRY.keys()];
}

const cannotRemove = (): never => {
	throw new RisingWaveError(SqlState.Internal, "this aggregate state cannot forget rows");
};

class Count implements Accumulator {
	n = 0;
	add(a: Value): void {
		if (a !== null) this.n++;
	}
	remove(a: Value): void {
		if (a !== null) this.n--;
	}
	value(): Value {
		return BigInt(this.n);
	}
	save(): Value[] {
		return [this.n];
	}
	load(s: readonly Value[]): void {
		this.n = s[0] as number;
	}
}
class CountStar extends Count {
	override add(): void {
		this.n++;
	}
	override remove(): void {
		this.n--;
	}
}
const invertible = { invertible: true };
defineAggregate("count() -> int8", () => () => new CountStar(), invertible);
defineAggregate("count(any) -> int8", () => () => new Count(), invertible);

const LIMIT = 2 ** 52;

/** Sum of integers. Adds small numbers as doubles and moves them to a bigint before they can lose digits. */
class IntSum implements Accumulator {
	n = 0;
	small = 0;
	big = 0n;
	readonly finish: (sum: bigint, n: number) => Value;
	constructor(finish: (sum: bigint, n: number) => Value) {
		this.finish = finish;
	}
	add(a: Value): void {
		if (a === null) return;
		this.n++;
		if (typeof a === "bigint") {
			this.big += a;
			return;
		}
		this.small += a as number;
		if (this.small > LIMIT || this.small < -LIMIT) this.settle();
	}
	remove(a: Value): void {
		if (a === null) return;
		this.n--;
		if (typeof a === "bigint") {
			this.big -= a;
			return;
		}
		this.small -= a as number;
		if (this.small > LIMIT || this.small < -LIMIT) this.settle();
	}
	settle(): bigint {
		if (this.small !== 0) {
			this.big += BigInt(this.small);
			this.small = 0;
		}
		return this.big;
	}
	value(): Value {
		return this.n === 0 ? null : this.finish(this.settle(), this.n);
	}
	save(): Value[] {
		return [this.n, this.settle()];
	}
	load(s: readonly Value[]): void {
		this.n = s[0] as number;
		this.big = s[1] as bigint;
	}
}

class DecimalSum implements Accumulator {
	n = 0;
	sum = Decimal.ZERO;
	readonly finish: (sum: Decimal, n: number) => Value;
	/** NaN and infinities cannot be subtracted again, so they are counted. */
	special: number[] = [0, 0, 0];
	constructor(finish: (sum: Decimal, n: number) => Value) {
		this.finish = finish;
	}
	add(a: Value): void {
		if (a === null) return;
		this.n++;
		const d = a as Decimal;
		if (d.isFinite()) this.sum = this.sum.add(d);
		else this.special[specialSlot(d)]!++;
	}
	remove(a: Value): void {
		if (a === null) return;
		this.n--;
		const d = a as Decimal;
		if (d.isFinite()) this.sum = this.sum.sub(d);
		else this.special[specialSlot(d)]!--;
	}
	value(): Value {
		if (this.n === 0) return null;
		const [nan, plus, minus] = this.special as [number, number, number];
		if (nan > 0 || (plus > 0 && minus > 0)) return Decimal.NaN;
		if (plus > 0) return Decimal.INFINITY;
		if (minus > 0) return Decimal.NEG_INFINITY;
		return this.finish(this.sum, this.n);
	}
	save(): Value[] {
		return [this.n, this.sum, ...this.special];
	}
	load(s: readonly Value[]): void {
		this.n = s[0] as number;
		this.sum = s[1] as Decimal;
		this.special = s.slice(2) as number[];
	}
}
const specialSlot = (d: Decimal): number => {
	const n = d.toNumber();
	return Number.isNaN(n) ? 0 : n > 0 ? 1 : 2;
};

class FloatSum implements Accumulator {
	n = 0;
	sum = 0;
	special: number[] = [0, 0, 0];
	readonly finish: (sum: number, n: number) => Value;
	constructor(finish: (sum: number, n: number) => Value) {
		this.finish = finish;
	}
	add(a: Value): void {
		if (a === null) return;
		this.n++;
		const x = Number(a);
		if (Number.isFinite(x)) this.sum += x;
		else this.special[Number.isNaN(x) ? 0 : x > 0 ? 1 : 2]!++;
	}
	remove(a: Value): void {
		if (a === null) return;
		this.n--;
		const x = Number(a);
		if (Number.isFinite(x)) this.sum -= x;
		else this.special[Number.isNaN(x) ? 0 : x > 0 ? 1 : 2]!--;
		// Errors of earlier rounding should not outlive the rows they came from.
		if (this.n === 0) this.sum = 0;
	}
	value(): Value {
		if (this.n === 0) return null;
		const [nan, plus, minus] = this.special as [number, number, number];
		if (nan > 0 || (plus > 0 && minus > 0)) return Number.NaN;
		if (plus > 0 || minus > 0) return plus > 0 ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY;
		return this.finish(this.sum, this.n);
	}
	save(): Value[] {
		return [this.n, this.sum, ...this.special];
	}
	load(s: readonly Value[]): void {
		this.n = s[0] as number;
		this.sum = s[1] as number;
		this.special = s.slice(2) as number[];
	}
}

class IntervalSum implements Accumulator {
	n = 0;
	sum = Interval.ZERO;
	readonly finish: (sum: Interval, n: number) => Value;
	constructor(finish: (sum: Interval, n: number) => Value) {
		this.finish = finish;
	}
	add(a: Value): void {
		if (a === null) return;
		this.n++;
		this.sum = this.sum.add(a as Interval);
	}
	remove(a: Value): void {
		if (a === null) return;
		this.n--;
		this.sum = this.sum.sub(a as Interval);
	}
	value(): Value {
		return this.n === 0 ? null : this.finish(this.sum, this.n);
	}
	save(): Value[] {
		return [this.n, this.sum];
	}
	load(s: readonly Value[]): void {
		this.n = s[0] as number;
		this.sum = s[1] as Interval;
	}
}

const count = (n: number) => new Decimal(BigInt(n), 0);
const bits = (width: number) => (s: bigint) => {
	if (BigInt.asIntN(width, s) !== s) throw outOfRange();
	return s;
};
const int8 = bits(64);
const toDecimal = (s: bigint) => Decimal.fromBigInt(s);
defineAggregate("sum(int2) -> int8", () => () => new IntSum(int8), invertible);
defineAggregate("sum(int4) -> int8", () => () => new IntSum(int8), invertible);
defineAggregate("sum(int8) -> decimal", () => () => new IntSum(toDecimal), invertible);
defineAggregate("sum(int256) -> int256", () => () => new IntSum(bits(256)), invertible);
defineAggregate("sum(decimal) -> decimal", () => () => new DecimalSum((s) => s), invertible);
defineAggregate("sum(float4) -> float4", () => () => new FloatSum((s) => Math.fround(s)), invertible);
defineAggregate("sum(float8) -> float8", () => () => new FloatSum((s) => s), invertible);
defineAggregate("sum(interval) -> interval", () => () => new IntervalSum((s) => s), invertible);
for (const t of ["int2", "int4", "int8"]) {
	defineAggregate(`avg(${t}) -> decimal`, () => () => new IntSum((s, n) => toDecimal(s).div(count(n))), invertible);
}
defineAggregate("avg(int256) -> float8", () => () => new IntSum((s, n) => Number(s) / n), invertible);
defineAggregate("avg(decimal) -> decimal", () => () => new DecimalSum((s, n) => s.div(count(n))), invertible);
for (const t of ["float4", "float8"]) defineAggregate(`avg(${t}) -> float8`, () => () => new FloatSum((s, n) => s / n), invertible);
defineAggregate("avg(interval) -> interval", () => () => new IntervalSum((s, n) => s.div(n)), invertible);

/** Variance and standard deviation, from the sum of values and of squares as in RisingWave. */
class Spread implements Accumulator {
	n = 0;
	readonly exact: boolean;
	readonly sample: boolean;
	readonly root: boolean;
	private sum: Accumulator;
	private squares: Accumulator;
	private readonly square: (v: Value) => Value;
	constructor(type: DataType, sample: boolean, root: boolean) {
		this.sample = sample;
		this.root = root;
		if (type.kind === "numeric") {
			this.exact = true;
			this.square = (v) => (v as Decimal).mul(v as Decimal);
		} else if (type.isInteger()) {
			this.exact = true;
			this.square = (v) => BigInt(v as number) ** 2n;
		} else {
			this.exact = false;
			this.square = (v) => Number(v) ** 2;
		}
		const make = () => (type.kind === "numeric" ? new DecimalSum((s) => s) : this.exact ? new IntSum(toDecimal) : new FloatSum((s) => s));
		this.sum = make();
		this.squares = make();
	}
	add(a: Value): void {
		if (a === null) return;
		this.n++;
		this.sum.add(a, null);
		this.squares.add(this.square(a), null);
	}
	remove(a: Value): void {
		if (a === null) return;
		this.n--;
		this.sum.remove(a, null);
		this.squares.remove(this.square(a), null);
	}
	value(): Value {
		if (this.n < (this.sample ? 2 : 1)) return null;
		const divisor = this.sample ? this.n - 1 : this.n;
		if (this.exact) {
			const s = this.sum.value() as Decimal;
			const q = this.squares.value() as Decimal;
			let r = q.sub(s.mul(s).div(count(this.n)));
			if (r.signum() < 0) r = Decimal.ZERO;
			const v = r.div(count(divisor));
			return this.root ? v.sqrt() : v;
		}
		const s = this.sum.value() as number;
		const v = Math.max((this.squares.value() as number) - (s * s) / this.n, 0) / divisor;
		return this.root ? Math.sqrt(v) : v;
	}
	save(): Value[] {
		return [this.n, this.sum.save(), this.squares.save()];
	}
	load(s: readonly Value[]): void {
		this.n = s[0] as number;
		this.sum.load(s[1] as Value[]);
		this.squares.load(s[2] as Value[]);
	}
}
for (const [names, sample, root] of [
	[["stddev_pop"], false, true],
	[["stddev_samp", "stddev"], true, true],
	[["var_pop"], false, false],
	[["var_samp", "variance"], true, false],
] as const) {
	for (const name of names) {
		for (const t of ["int2", "int4", "int8", "decimal", "float4", "float8", "int256"]) {
			const ret = t.startsWith("float") || t === "int256" ? "float8" : "decimal";
			defineAggregate(
				`${name}(${t}) -> ${ret}`,
				([type]) =>
					() =>
						new Spread(t === "int256" ? DataType.float8 : type!, sample, root),
				invertible,
			);
		}
	}
}

/** Keeps one value; `choose` tells whether a new one replaces it. */
class Keep implements Accumulator {
	best: Value = null;
	readonly better: (a: Value, best: Value) => boolean;
	constructor(better: (a: Value, best: Value) => boolean) {
		this.better = better;
	}
	add(a: Value): void {
		if (a !== null && (this.best === null || this.better(a, this.best))) this.best = a;
	}
	remove = cannotRemove;
	value(): Value {
		return this.best;
	}
	save(): Value[] {
		return [this.best];
	}
	load(s: readonly Value[]): void {
		this.best = s[0]!;
	}
}
const first = (types: readonly DataType[]): DataType => types[0]!;
for (const [name, sign] of [
	["min", -1],
	["max", 1],
] as const) {
	defineAggregate(
		`${name}(any) -> boolean`,
		([type]) => {
			if (type!.kind === "variant") throw new RisingWaveError(SqlState.UndefinedFunction, `function ${name}(variant) does not exist`);
			const { compare } = opsOf(type!);
			// Of values that are equal but look different, like 1.5 and 1.50, min takes the first and max the last.
			return () => new Keep(sign < 0 ? (a, best) => compare(a, best) < 0 : (a, best) => compare(a, best) >= 0);
		},
		{ compact: true, ret: first },
	);
}

/** arg_min and arg_max: the first argument of the row with the least or greatest second one. */
class KeepBy implements Accumulator {
	best: Value = null;
	by: Value = null;
	readonly better: (a: Value, best: Value) => boolean;
	constructor(better: (a: Value, best: Value) => boolean) {
		this.better = better;
	}
	add(a: Value, b: Value): void {
		if (a === null || b === null) return;
		if (this.by === null || this.better(b, this.by)) {
			this.best = a;
			this.by = b;
		}
	}
	remove = cannotRemove;
	value(): Value {
		return this.best;
	}
	save(): Value[] {
		return [this.best, this.by];
	}
	load(s: readonly Value[]): void {
		this.best = s[0]!;
		this.by = s[1]!;
	}
}
for (const [name, sign] of [
	["arg_min", -1],
	["arg_max", 1],
] as const) {
	defineAggregate(
		`${name}(any, any) -> boolean`,
		(types) => {
			const by = types[1]!;
			if (["struct", "list", "map", "vector", "jsonb", "variant"].includes(by.kind))
				throw bindError(`${name} does not support struct, array, map, vector, jsonb for comparison argument, got ${by}`);
			const { compare } = opsOf(by);
			return () => new KeepBy((a, best) => compare(a, best) * sign > 0);
		},
		{ compact: true, ordered: true, ret: first },
	);
}

class FirstValue implements Accumulator {
	seen = false;
	first: Value = null;
	add(a: Value): void {
		if (this.seen) return;
		this.seen = true;
		this.first = a;
	}
	remove = cannotRemove;
	value(): Value {
		return this.first;
	}
	save(): Value[] {
		return [this.seen, this.first];
	}
	load(s: readonly Value[]): void {
		this.seen = s[0] as boolean;
		this.first = s[1]!;
	}
}
class LastValue implements Accumulator {
	last: Value = null;
	add(a: Value): void {
		this.last = a;
	}
	remove = cannotRemove;
	value(): Value {
		return this.last;
	}
	save(): Value[] {
		return [this.last];
	}
	load(s: readonly Value[]): void {
		this.last = s[0]!;
	}
}
defineAggregate("first_value(any) -> boolean", () => () => new FirstValue(), { compact: true, ordered: true, ret: first });
defineAggregate("last_value(any) -> boolean", () => () => new LastValue(), { compact: true, ordered: true, ret: first });

/** The value of the only row. A subquery used as a value may not return more. */
class SingleValue implements Accumulator {
	rows: Value[] = [];
	add(a: Value): void {
		this.rows.push(a);
	}
	remove = cannotRemove;
	value(): Value {
		if (this.rows.length > 1)
			throw new RisingWaveError(SqlState.CardinalityViolation, "more than one row returned by a subquery used as an expression");
		return this.rows[0] ?? null;
	}
	save(): Value[] {
		return this.rows;
	}
	load(s: readonly Value[]): void {
		this.rows = [...s];
	}
}
defineAggregate("single_value(any) -> boolean", () => () => new SingleValue(), { ret: first });

/** bool_and counts the values that are false, bool_or those that are true. */
class BoolCount implements Accumulator {
	n = 0;
	hits = 0;
	readonly and: boolean;
	constructor(and: boolean) {
		this.and = and;
	}
	add(a: Value): void {
		if (a === null) return;
		this.n++;
		if (a !== this.and) this.hits++;
	}
	remove(a: Value): void {
		if (a === null) return;
		this.n--;
		if (a !== this.and) this.hits--;
	}
	value(): Value {
		return this.n === 0 ? null : this.hits === 0 ? this.and : !this.and;
	}
	save(): Value[] {
		return [this.n, this.hits];
	}
	load(s: readonly Value[]): void {
		this.n = s[0] as number;
		this.hits = s[1] as number;
	}
}
defineAggregate("bool_and(boolean) -> boolean", () => () => new BoolCount(true), invertible);
defineAggregate("every(boolean) -> boolean", () => () => new BoolCount(true), invertible);
defineAggregate("bool_or(boolean) -> boolean", () => () => new BoolCount(false), invertible);

/** Counts how often each bit was set, so that rows can be taken back. */
class BitCount implements Accumulator {
	n = 0;
	counts: number[];
	readonly width: number;
	readonly wide: boolean;
	readonly op: "and" | "or" | "xor";
	constructor(op: "and" | "or" | "xor", width: number) {
		this.op = op;
		this.width = width;
		this.wide = width === 64;
		this.counts = new Array<number>(width).fill(0);
	}
	private change(a: Value, by: number): void {
		if (a === null) return;
		this.n += by;
		let x = BigInt.asUintN(this.width, BigInt(a as number));
		for (let i = 0; x !== 0n; i++, x >>= 1n) if (x & 1n) this.counts[i]! += by;
	}
	add(a: Value): void {
		this.change(a, 1);
	}
	remove(a: Value): void {
		this.change(a, -1);
	}
	value(): Value {
		if (this.n === 0) return null;
		let out = 0n;
		for (const [i, c] of this.counts.entries()) {
			if (this.op === "and" ? c === this.n : this.op === "or" ? c > 0 : c % 2 === 1) out |= 1n << BigInt(i);
		}
		const signed = BigInt.asIntN(this.width, out);
		return this.wide ? signed : Number(signed);
	}
	save(): Value[] {
		return [this.n, ...this.counts];
	}
	load(s: readonly Value[]): void {
		this.n = s[0] as number;
		this.counts = s.slice(1) as number[];
	}
}
for (const op of ["and", "or", "xor"] as const) {
	for (const [t, width] of [
		["int2", 16],
		["int4", 32],
		["int8", 64],
	] as const) {
		defineAggregate(`bit_${op}(${t}) -> ${t}`, () => () => new BitCount(op, width), invertible);
	}
}

/** An aggregate that needs all of its input rows, in order. */
class Collect implements Accumulator {
	items: Value[] = [];
	readonly finish: (items: Value[]) => Value;
	readonly take: (items: Value[], a: Value, b: Value) => void;
	constructor(take: (items: Value[], a: Value, b: Value) => void, finish: (items: Value[]) => Value) {
		this.take = take;
		this.finish = finish;
	}
	add(a: Value, b: Value): void {
		this.take(this.items, a, b);
	}
	remove = cannotRemove;
	value(): Value {
		return this.finish(this.items);
	}
	save(): Value[] {
		return this.items;
	}
	load(s: readonly Value[]): void {
		this.items = [...s];
	}
}
const ordered = { ordered: true };
defineAggregate(
	"array_agg(any) -> boolean",
	() => () =>
		new Collect(
			(items, a) => items.push(a),
			(items) => (items.length === 0 ? null : [...items]),
		),
	{ ordered: true, ret: (t) => DataType.list(t[0]!) },
);
defineAggregate(
	"string_agg(varchar, varchar) -> varchar",
	() => () =>
		new Collect(
			(items, a, sep) => {
				if (a !== null) items.push(items.length === 0 ? "" : sep, a);
			},
			(items) => (items.length === 0 ? null : items.join("")),
		),
	ordered,
);
// Over no rows these give [] and {}, where PostgreSQL gives NULL.
defineAggregate(
	"jsonb_agg(any) -> jsonb",
	([type]) => {
		const json = jsonOf(type!);
		return () =>
			new Collect(
				(items, a) => items.push(json(a)),
				(items) => [...items],
			);
	},
	ordered,
);
defineAggregate(
	"jsonb_object_agg(varchar, any) -> jsonb",
	(types) => {
		const json = jsonOf(types[1]!);
		return () =>
			new Collect(
				(items, key, v) => {
					if (key === null) throw new RisingWaveError(SqlState.InvalidParameterValue, "field name must not be null");
					items.push([key, json(v)]);
				},
				(items) => new JsonObject(items as [string, Json][]),
			);
	},
	ordered,
);

const notNull = (items: Value[], a: Value) => {
	if (a !== null) items.push(a);
};
defineAggregate(
	"percentile_cont(float8) -> float8",
	(_, [fraction]) =>
		() =>
			new Collect(notNull, (items) => {
				if (items.length === 0 || fraction === null) return null;
				const at = (fraction as number) * (items.length - 1);
				const low = Math.floor(at);
				const high = Math.ceil(at);
				if (low === high) return items[low]!;
				return (high - at) * (items[low] as number) + (at - low) * (items[high] as number);
			}),
	ordered,
);
defineAggregate(
	"percentile_disc(any) -> boolean",
	(_, [fraction]) =>
		() =>
			new Collect(notNull, (items) => {
				if (items.length === 0 || fraction === null) return null;
				return items[fraction === 0 ? 0 : Math.ceil((fraction as number) * items.length) - 1]!;
			}),
	{ ordered: true, ret: first },
);
defineAggregate(
	"mode(any) -> boolean",
	([type]) => {
		const { compare } = opsOf(type!);
		return () =>
			new Collect(notNull, (items) => {
				let best: Value = null;
				let most = 0;
				for (let i = 0; i < items.length; ) {
					let j = i + 1;
					while (j < items.length && compare(items[i]!, items[j]!) === 0) j++;
					if (j - i > most) {
						most = j - i;
						best = items[i]!;
					}
					i = j;
				}
				return best;
			});
	},
	{ ordered: true, ret: first },
);

/** A whole power by repeated squaring, with the same rounding as RisingWave. */
function powi(base: number, exponent: number): number {
	let r = 1;
	let b = base;
	for (let n = Math.abs(exponent); ; b *= b) {
		if (n % 2 === 1) r *= b;
		n = Math.floor(n / 2);
		if (n === 0) return exponent < 0 ? 1 / r : r;
	}
}

/** Quantile sketch with buckets that grow by a constant factor (DDSketch). */
class ApproxPercentile implements Accumulator {
	/** Bucket number to count; negative values use the key `-1 - bucket` in `below`. */
	above = new Map<number, number>();
	below = new Map<number, number>();
	zeros = 0;
	n = 0;
	readonly quantile: number;
	readonly base: number;
	constructor(quantile: number, base: number) {
		this.quantile = quantile;
		this.base = base;
	}
	private change(a: Value, by: number): void {
		if (a === null) return;
		const x = a as number;
		this.n += by;
		if (x === 0) {
			this.zeros += by;
			return;
		}
		const side = x < 0 ? this.below : this.above;
		const bucket = Math.ceil(Math.log(Math.abs(x)) / Math.log(this.base));
		const c = (side.get(bucket) ?? 0) + by;
		if (c === 0) side.delete(bucket);
		else side.set(bucket, c);
	}
	add(a: Value): void {
		this.change(a, 1);
	}
	remove(a: Value): void {
		this.change(a, -1);
	}
	value(): Value {
		const rank = Math.floor(Math.max(this.n - 1, 0) * this.quantile);
		const middle = (bucket: number) => (2 * powi(this.base, bucket)) / (this.base + 1);
		let seen = 0;
		for (const [bucket, c] of [...this.below].sort((a, b) => b[0] - a[0])) {
			seen += c;
			if (seen > rank) return -middle(bucket);
		}
		seen += this.zeros;
		if (seen > rank) return 0;
		for (const [bucket, c] of [...this.above].sort((a, b) => a[0] - b[0])) {
			seen += c;
			if (seen > rank) return middle(bucket);
		}
		return null;
	}
	save(): Value[] {
		return [this.n, this.zeros, [...this.below].flat(), [...this.above].flat()];
	}
	load(s: readonly Value[]): void {
		const pairs = (list: number[]) => new Map(Array.from({ length: list.length / 2 }, (_, i) => [list[2 * i]!, list[2 * i + 1]!] as const));
		this.n = s[0] as number;
		this.zeros = s[1] as number;
		this.below = pairs(s[2] as number[]);
		this.above = pairs(s[3] as number[]);
	}
}
defineAggregate(
	"approx_percentile(float8) -> float8",
	(_, [quantile, error]) => {
		const e = error as number;
		if (!(e > 0 && e < 1)) throw bindError(`relative_error must be in the range (0, 1), got ${e}`);
		return () => new ApproxPercentile(quantile as number, (1 + e) / (1 - e));
	},
	invertible,
);

const REGISTER_BITS = 16;
const REGISTERS = 1 << REGISTER_BITS;

/** Two independent 32-bit hashes of a key. */
function hash(key: string): [number, number] {
	let a = 0xdeadbeef;
	let b = 0x41c6ce57;
	for (let i = 0; i < key.length; i++) {
		const c = key.charCodeAt(i);
		a = Math.imul(a ^ c, 2654435761);
		b = Math.imul(b ^ c, 1597334677);
	}
	a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
	b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
	return [a >>> 0, b >>> 0];
}

/** HyperLogLog. Each register counts its leading-zero lengths so that rows can be taken back. */
class HyperLogLog implements Accumulator {
	/** Register times 64 plus the length, to the number of rows. */
	cells = new Map<number, number>();
	readonly key: (v: Value) => unknown;
	constructor(key: (v: Value) => unknown) {
		this.key = key;
	}
	private change(a: Value, by: number): void {
		if (a === null) return;
		const [x, y] = hash(String(this.key(a)));
		const cell = (x & (REGISTERS - 1)) * 64 + Math.clz32(y) + 1;
		const c = (this.cells.get(cell) ?? 0) + by;
		if (c === 0) this.cells.delete(cell);
		else this.cells.set(cell, c);
	}
	add(a: Value): void {
		this.change(a, 1);
	}
	remove(a: Value): void {
		this.change(a, -1);
	}
	value(): Value {
		const longest = new Map<number, number>();
		for (const cell of this.cells.keys()) {
			const register = cell >> 6;
			longest.set(register, Math.max(longest.get(register) ?? 0, cell & 63));
		}
		const m = REGISTERS;
		const empty = m - longest.size;
		let mean = empty;
		for (const n of longest.values()) mean += 2 ** -n;
		const raw = ((0.7213 / (1 + 1.079 / m)) * m * m) / mean;
		return BigInt(Math.round(raw <= 2.5 * m && empty > 0 ? m * Math.log(m / empty) : raw));
	}
	save(): Value[] {
		return [...this.cells].flat();
	}
	load(s: readonly Value[]): void {
		this.cells = new Map();
		for (let i = 0; i < s.length; i += 2) this.cells.set(s[i] as number, s[i + 1] as number);
	}
}
defineAggregate(
	"approx_count_distinct(any) -> int8",
	([type]) => {
		const { key } = opsOf(type!);
		return () => new HyperLogLog(key);
	},
	invertible,
);

export function aggregateType(agg: Aggregate, types: readonly DataType[]): DataType {
	return typeof agg.ret === "function" ? agg.ret(types) : agg.ret;
}
