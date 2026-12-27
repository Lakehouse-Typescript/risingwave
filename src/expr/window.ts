import { internalError, RisingWaveError, SqlState } from "../errors.ts";
import { DataType } from "../types/data-type.ts";
import { compareNullable, opsOf, type Row, type SortKey, type Value } from "../types/value.ts";
import type { Accumulator } from "./aggregates.ts";
import { type Bound, input, type WindowCall } from "./expr.ts";
import { call } from "./infer.ts";

/** Computes one window function for all rows of a partition, which come in order. */
export type WindowFunction = (rows: readonly Row[]) => Value[];

const column = (call: WindowCall, i: number): number => {
	const arg = call.args[i];
	if (arg === undefined) return -1;
	if (arg.kind !== "input") throw internalError("the argument of a window function is not a column");
	return arg.index;
};

/** First and last position, exclusive, of the frame of each row. Both never go back. */
type Frames = (rows: readonly Row[]) => { start: (i: number) => number; end: (i: number) => number };

function rowsBound(b: Bound, last: boolean): (i: number, n: number) => number {
	const by = last ? 1 : 0;
	switch (b.kind) {
		case "unboundedPreceding":
			return () => 0;
		case "unboundedFollowing":
			return (_, n) => n;
		case "currentRow":
			return (i) => i + by;
		case "preceding":
			return (i) => Math.max(0, i - (b.offset as number) + by);
		case "following":
			return (i, n) => Math.min(n, i + (b.offset as number) + by);
	}
}

/** True if the next event or watermark is strictly beyond the session gap. */
function pastGap(type: DataType, gap: Value, desc: boolean, zone: string): (last: Value, next: Value) => boolean {
	const until = shifter(type, gap, desc ? "subtract" : "add", zone);
	const { compare } = opsOf(type);
	return (last, next) => {
		if (last === null || next === null) return last !== next;
		let edge: Value;
		try {
			edge = until(last);
		} catch (error) {
			// A gap extending beyond the numeric type's range cannot be crossed.
			if (type.isNumeric() && error instanceof RisingWaveError && error.code === SqlState.NumericValueOutOfRange) return false;
			throw error;
		}
		return desc ? compare(next, edge) < 0 : compare(next, edge) > 0;
	};
}

function framesOf(call: WindowCall, orderBy: readonly SortKey[], types: readonly DataType[], zone: string): Frames {
	const { frame } = call;
	if (frame.units === "rows") {
		const start = rowsBound(frame.start, false);
		const end = rowsBound(frame.end, true);
		return (rows) => ({ start: (i) => start(i, rows.length), end: (i) => end(i, rows.length) });
	}
	const key = orderBy[0]!;
	const type = types[key.column]!;
	const ops = opsOf(type);
	const sign = key.desc ? -1 : 1;
	const nulls = key.nullsFirst ? -1 : 1;
	const compare = (a: Value, b: Value): number => (a === null ? (b === null ? 0 : nulls) : b === null ? -nulls : sign * ops.compare(a, b));
	if (frame.units === "session") {
		const separate = pastGap(type, frame.gap!, key.desc, zone);
		return (rows) => {
			const starts = new Int32Array(rows.length);
			const ends = new Int32Array(rows.length);
			for (let from = 0; from < rows.length; ) {
				let to = from + 1;
				while (to < rows.length) {
					const before = rows[to - 1]![key.column]!;
					const here = rows[to]![key.column]!;
					if (separate(before, here)) break;
					to++;
				}
				starts.fill(from, from, to);
				ends.fill(to, from, to);
				from = to;
			}
			return { start: (i) => starts[i]!, end: (i) => ends[i]! };
		};
	}
	const bound = (b: Bound, last: boolean): ((rows: readonly Row[]) => (i: number) => number) => {
		if (b.kind === "unboundedPreceding") return () => () => 0;
		if (b.kind === "unboundedFollowing") return (rows) => () => rows.length;
		const back = b.kind === "preceding";
		const shift = "offset" in b ? shifter(type, b.offset, back !== key.desc ? "subtract" : "add", zone) : (v: Value) => v;
		return (rows) => (i) => {
			const v = rows[i]![key.column]!;
			const edge = v === null ? null : shift(v);
			// The first row that comes after the edge, or that reaches it.
			let low = 0;
			let high = rows.length;
			while (low < high) {
				const mid = (low + high) >> 1;
				const c = compare(rows[mid]![key.column]!, edge);
				if (last ? c <= 0 : c < 0) low = mid + 1;
				else high = mid;
			}
			return low;
		};
	};
	const start = bound(frame.start, false);
	const end = bound(frame.end, true);
	return (rows) => ({ start: start(rows), end: end(rows) });
}

function shifter(type: DataType, by: Value, op: "add" | "subtract", zone: string): (v: Value) => Value {
	const byType = type.isNumeric() ? type : DataType.interval;
	const { fn } = call(op, [input(0, type), input(1, byType)], zone);
	const f =
		fn.make !== undefined
			? fn.make({ types: [type, byType], ret: type, zone, constants: [undefined, undefined], args: [], fail: null })
			: fn.impl!;
	return (v) => f(v, by);
}

/** Prepares a window function for rows of some types. */
export function windowFunction(call: WindowCall, orderBy: readonly SortKey[], types: readonly DataType[], zone: string): WindowFunction {
	const { fn } = call;
	if (typeof fn === "string") {
		const order = orderBy.map((k) => ({ column: k.column, ops: opsOf(types[k.column]!) }));
		const peers = (a: Row, b: Row) => order.every((o) => compareNullable(o.ops, a[o.column]!, b[o.column]!) === 0);
		switch (fn) {
			case "row_number":
				return (rows) => rows.map((_, i) => BigInt(i + 1));
			case "rank":
			case "dense_rank":
				return (rows) => {
					let rank = 0;
					return rows.map((r, i) => {
						if (i === 0 || !peers(rows[i - 1]!, r)) rank = fn === "rank" ? i + 1 : rank + 1;
						return BigInt(rank);
					});
				};
			default:
				throw internalError(`window function ${fn}`);
		}
	}
	const frames = framesOf(call, orderBy, types, zone);
	const a = column(call, 0);
	const b = column(call, 1);
	const { exclude } = call.frame;
	const without = exclude === "current row";

	if (fn.name === "first_value" || fn.name === "last_value") {
		const fromStart = fn.name === "first_value";
		return (rows) => {
			const { start, end } = frames(rows);
			return rows.map((_, i) => {
				const from = start(i);
				const to = Math.min(end(i), rows.length);
				for (let j = fromStart ? from : to - 1; fromStart ? j < to : j >= from; j += fromStart ? 1 : -1) {
					if (without && j === i) continue;
					const v = rows[j]![a]!;
					if (v !== null || !call.ignoreNulls) return v;
				}
				return null;
			});
		};
	}

	const create = fn.create(
		call.args.map((x) => x.type),
		call.direct,
		fn.invertible,
	);
	const fixedStart = call.frame.start.kind === "unboundedPreceding" && call.frame.units !== "session";
	const get = (r: Row, c: number): Value => (c === -1 ? null : r[c]!);
	return (rows) => {
		const { start, end } = frames(rows);
		const out = new Array<Value>(rows.length);
		let acc: Accumulator = create();
		let low = 0;
		let high = 0;
		for (let i = 0; i < rows.length; i++) {
			const from = start(i);
			const to = Math.max(from, Math.min(end(i), rows.length));
			if (fn.invertible) {
				while (high < to) {
					const r = rows[high++]!;
					acc.add(get(r, a), get(r, b));
				}
				while (low < from) {
					const r = rows[low++]!;
					if (low <= high) acc.remove(get(r, a), get(r, b));
				}
				if (high < low) high = low;
				const self = without && i >= from && i < to;
				if (self) acc.remove(get(rows[i]!, a), get(rows[i]!, b));
				out[i] = acc.value();
				if (self) acc.add(get(rows[i]!, a), get(rows[i]!, b));
				continue;
			}
			if ((!fixedStart && from !== low) || without || i === 0) {
				acc = create();
				low = from;
				high = from;
			}
			for (; high < to; high++) {
				if (without && high === i) continue;
				acc.add(get(rows[high]!, a), get(rows[high]!, b));
			}
			out[i] = acc.value();
		}
		return out;
	};
}

/** How many rows before and after a row its result depends on. */
export interface Extent {
	readonly before: number;
	readonly after: number;
}

export function windowExtent(call: WindowCall): Extent {
	if (typeof call.fn === "string") return { before: Number.POSITIVE_INFINITY, after: 0 };
	const { start, end, units } = call.frame;
	if (units !== "rows") return { before: Number.POSITIVE_INFINITY, after: Number.POSITIVE_INFINITY };
	const reach = (b: Bound, forward: boolean): number => {
		switch (b.kind) {
			case "unboundedPreceding":
				return forward ? 0 : Number.POSITIVE_INFINITY;
			case "unboundedFollowing":
				return forward ? Number.POSITIVE_INFINITY : 0;
			case "currentRow":
				return 0;
			case "preceding":
				return forward ? 0 : (b.offset as number);
			case "following":
				return forward ? (b.offset as number) : 0;
		}
	};
	return { before: Math.max(reach(start, false), reach(end, false)), after: Math.max(reach(start, true), reach(end, true)) };
}

/** Computes a window function for rows that are only added at the end of a partition. */
export type RunningWindow = (row: Row) => Value;

/** Null when the result for a row can depend on more than the rows up to it. */
export function runningWindow(call: WindowCall, orderBy: readonly SortKey[], types: readonly DataType[]): (() => RunningWindow) | null {
	const { fn, frame } = call;
	if (typeof fn === "string") {
		const order = orderBy.map((k) => ({ column: k.column, ops: opsOf(types[k.column]!) }));
		return () => {
			let at = 0;
			let rank = 0;
			let last: Row | null = null;
			return (row) => {
				at++;
				if (fn === "row_number") return BigInt(at);
				if (last === null || !order.every((o) => compareNullable(o.ops, last![o.column]!, row[o.column]!) === 0))
					rank = fn === "rank" ? at : rank + 1;
				last = row;
				return BigInt(rank);
			};
		};
	}
	if (
		frame.units !== "rows" ||
		frame.start.kind !== "unboundedPreceding" ||
		frame.end.kind !== "currentRow" ||
		frame.exclude !== "none" ||
		call.ignoreNulls
	)
		return null;
	const create = fn.create(
		call.args.map((x) => x.type),
		call.direct,
		fn.invertible,
	);
	const a = column(call, 0);
	const b = column(call, 1);
	return () => {
		const acc = create();
		return (row) => {
			acc.add(a === -1 ? null : row[a]!, b === -1 ? null : row[b]!);
			return acc.value();
		};
	};
}

/** What the results of rows that arrive in order depend on. */
export interface Reach {
	/** How many of the rows have a final result, when all rows whose order value is below `closed` are there. */
	ready(rows: readonly Row[], closed: Value): number;
	/** First row to keep for the next result, which may be beyond the buffered rows. */
	first(rows: readonly Row[], next: number): number;
}

export function windowReach(call: WindowCall, orderBy: readonly SortKey[], types: readonly DataType[], zone: string): Reach {
	const { frame } = call;
	if (typeof call.fn === "string" || frame.units === "rows") {
		const { before, after } = windowExtent(call);
		return { ready: (rows) => rows.length - after, first: (_, i) => Math.max(0, i - before) };
	}
	const frames = framesOf(call, orderBy, types, zone);
	const { column } = orderBy[0]!;
	if (frame.units === "session") {
		const separate = pastGap(types[column]!, frame.gap!, false, zone);
		return {
			first: (rows, next) => (next === rows.length ? next : frames(rows).start(next)),
			ready: (rows, closed) => {
				const last = rows.at(-1);
				if (last === undefined) return 0;
				// An event exactly at the watermark can still join a session at its gap boundary.
				if (closed !== null && separate(last[column]!, closed)) return rows.length;
				return frames(rows).start(rows.length - 1);
			},
		};
	}
	// Without a next order value, keep the last RANGE frame.
	const first = (rows: readonly Row[], next: number) => frames(rows).start(Math.min(next, rows.length - 1));
	const { end } = frame;
	if (end.kind !== "following") return { first, ready: (rows) => (end.kind === "unboundedFollowing" ? 0 : rows.length) };
	const { compare } = opsOf(types[column]!);
	const until = shifter(types[column]!, end.offset, "add", zone);
	return {
		first,
		ready: (rows, closed) => {
			let n = rows.length;
			while (n > 0 && (closed === null || compare(until(rows[n - 1]![column]!), closed) >= 0)) n--;
			return n;
		},
	};
}
