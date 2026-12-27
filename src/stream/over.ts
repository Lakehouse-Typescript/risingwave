import type { WindowCall } from "../expr/expr.ts";
import {
	type Reach,
	type RunningWindow,
	runningWindow,
	type WindowFunction,
	windowExtent,
	windowFunction,
	windowReach,
} from "../expr/window.ts";
import { BTree } from "../storage/btree.ts";
import { DataType } from "../types/data-type.ts";
import { type Key, opsOf, type Row, rowComparator, rowKey, type SortKey, sameValues, type Value, widen } from "../types/value.ts";
import { Chunk, ChunkBuilder, DELETE, INSERT, UPDATE_DELETE, UPDATE_INSERT } from "./chunk.ts";
import { Operator } from "./operator.ts";
import { StateLog } from "./state.ts";

const ascending = (column: number): SortKey => ({ column, desc: false, nullsFirst: false });

export interface OverOptions {
	readonly types: readonly DataType[];
	readonly calls: readonly WindowCall[];
	readonly partitionBy: readonly number[];
	readonly orderBy: readonly SortKey[];
	/** Columns that tell the input rows apart. */
	readonly key: readonly number[];
	readonly zone: string;
}

interface Partition {
	readonly sample: Row;
	/** Lowest and highest place where a row came or went, as rows that stand for the place. */
	low: Row;
	high: Row;
	/** Only rows behind all others were added. */
	appended: boolean;
	dirty: boolean;
	/** State of the functions behind the last row, when it is known. */
	running: RunningWindow[] | null;
	added: number;
}

function storage(o: OverOptions): SortKey[] {
	const used = new Set([...o.partitionBy, ...o.orderBy.map((k) => k.column)]);
	return [...o.partitionBy.map(ascending), ...o.orderBy, ...o.key.filter((k) => !used.has(k)).map(ascending)];
}

/** Window functions over rows that can change anywhere. */
export class OverWindow extends Operator {
	private readonly options: OverOptions;
	/** Input rows followed by the results that were passed on. */
	private readonly tree: BTree;
	private readonly compare: (a: Row, b: Row) => number;
	private readonly comparePartition: (a: Row, b: Row) => number;
	private readonly partitionKey: (row: Row) => Key;
	private readonly partitions = new Map<Key, Partition>();
	private dirty: Partition[] = [];
	/** Rows that were not passed on yet. */
	private fresh = new Set<Row>();
	private readonly functions: readonly WindowFunction[];
	private readonly runners: readonly ((() => RunningWindow) | null)[];
	private readonly before: number;
	private readonly after: number;
	private readonly out = new ChunkBuilder();
	private readonly same: (a: Row, b: Row) => boolean;

	constructor(options: OverOptions) {
		super("StreamOverWindow");
		this.options = options;
		const { types, calls, partitionBy, orderBy, zone } = options;
		const order = storage(options);
		this.compare = rowComparator(types, order);
		this.comparePartition = partitionBy.length === 0 ? () => 0 : rowComparator(types, partitionBy.map(ascending));
		this.partitionKey = rowKey(types, partitionBy);
		this.tree = new BTree(this.compare);
		this.functions = calls.map((c) => windowFunction(c, orderBy, types, zone));
		this.runners = calls.map((c) => runningWindow(c, orderBy, types));
		const extents = calls.map(windowExtent);
		this.before = Math.max(...extents.map((e) => e.before));
		this.after = Math.max(...extents.map((e) => e.after));
		this.same = sameValues(
			calls.map((c) => c.type),
			types.length,
		);
		this.states.push(
			new StateLog(
				[...types, ...calls.map((c) => c.type)],
				order.map((o) => o.column),
				(row) => this.tree.set(row),
			),
		);
	}

	private touch(row: Row, inserted: boolean): Partition {
		const k = this.partitionKey(row);
		let p = this.partitions.get(k);
		if (p === undefined)
			this.partitions.set(k, (p = { sample: row, low: row, high: row, appended: true, dirty: false, running: null, added: 0 }));
		if (!p.dirty) {
			p.dirty = true;
			p.low = row;
			p.high = row;
			p.appended = true;
			p.added = 0;
			this.dirty.push(p);
		} else {
			if (this.compare(row, p.low) < 0) p.low = row;
			if (this.compare(row, p.high) > 0) p.high = row;
		}
		if (inserted) p.added++;
		else p.appended = false;
		return p;
	}

	push(chunk: Chunk): void {
		const [state] = this.states;
		const blank = this.options.calls.map(() => null);
		for (let i = 0; i < chunk.rows.length; i++) {
			const row = chunk.rows[i]!;
			if (chunk.op(i) > 0) {
				const stored = widen(row, blank);
				const old = this.tree.set(stored);
				if (old !== undefined && !this.fresh.delete(old)) this.out.add(DELETE, old);
				this.fresh.add(stored);
				this.touch(stored, true);
			} else {
				const old = this.tree.delete(row);
				if (old === undefined) continue;
				if (!this.fresh.delete(old)) this.out.add(DELETE, old);
				state!.delete(old);
				this.touch(old, false);
			}
		}
	}

	override barrier(): void {
		for (const p of this.dirty) {
			p.dirty = false;
			this.recompute(p);
		}
		this.dirty = [];
		this.fresh.clear();
		this.emit(this.out.take());
	}

	private recompute(p: Partition): void {
		const { tree, before, after, compare, comparePartition } = this;
		const start = tree.position((r) => comparePartition(r, p.sample));
		const end = tree.position((r) => (comparePartition(r, p.sample) > 0 ? 1 : -1));
		if (start === end) {
			this.partitions.delete(this.partitionKey(p.sample));
			return;
		}
		const low = tree.position((r) => compare(r, p.low));
		const high = tree.position((r) => compare(r, p.high));
		// New rows at the end only need the state behind the row before them.
		if (
			p.appended &&
			low === end - p.added &&
			before === Number.POSITIVE_INFINITY &&
			after === 0 &&
			this.runners.every((r) => r !== null)
		) {
			let { running } = p;
			let from = low;
			if (running === null) {
				running = this.runners.map((r) => r!());
				from = start;
			}
			p.running = running;
			let at = from;
			const rows = [...tree.rows(from, end)];
			for (const row of rows)
				this.store(
					row,
					running.map((f) => f(row)),
					at++ >= low,
				);
			return;
		}
		p.running = null;
		const first = Math.max(start, low - after);
		const last = Math.min(end, high + before + 1);
		const from = Math.max(start, first - before);
		const rows = [...tree.rows(from, Math.min(end, last + after))];
		const results = this.functions.map((f) => f(rows));
		for (let i = first; i < last; i++)
			this.store(
				rows[i - from]!,
				results.map((r) => r[i - from]!),
				true,
			);
	}

	private store(old: Row, results: Row, check: boolean): void {
		if (!check) return;
		const width = this.options.types.length;
		const now = old.slice(0, width).concat(results);
		const fresh = this.fresh.has(old);
		if (!fresh && this.same(old, now)) return;
		if (fresh) this.out.add(INSERT, now);
		else {
			this.out.add(UPDATE_DELETE, old);
			this.out.add(UPDATE_INSERT, now);
		}
		this.tree.set(now);
		this.states[0]!.put(now);
	}

	override watermark(column: number, value: Value): void {
		if (this.options.partitionBy.includes(column)) this.emitWatermark(column, value);
	}
}

/** Holds rows back until the watermark has passed them, and then lets them go in order. */
export class SortOnClose extends Operator {
	private readonly column: number;
	private readonly tree: BTree;
	private readonly compare: (a: Value, b: Value) => number;
	private closed: Value = null;
	private others: [number, Value][] = [];

	constructor(types: readonly DataType[], column: number, key: readonly number[]) {
		super("StreamEowcSort");
		this.column = column;
		const order = [ascending(column), ...key.filter((k) => k !== column).map(ascending)];
		this.tree = new BTree(rowComparator(types, order));
		this.compare = opsOf(types[column]!).compare;
		this.states.push(
			new StateLog(
				types,
				order.map((o) => o.column),
				(row) => this.tree.set(row),
			),
		);
	}

	push(chunk: Chunk): void {
		for (let i = 0; i < chunk.rows.length; i++) {
			const row = chunk.rows[i]!;
			// A row without a time never closes.
			if (row[this.column] === null) continue;
			if (chunk.op(i) > 0) {
				this.tree.set(row);
				this.states[0]!.put(row);
			} else if (this.tree.delete(row) !== undefined) this.states[0]!.delete(row);
		}
	}

	override watermark(column: number, value: Value): void {
		if (column === this.column) this.closed = value;
		else this.others.push([column, value]);
	}

	override barrier(): void {
		if (this.closed !== null) {
			const { closed } = this;
			const done = [
				...this.tree.rows(
					0,
					this.tree.position((r) => (this.compare(r[this.column]!, closed) < 0 ? -1 : 1)),
				),
			];
			for (const row of done) {
				this.tree.delete(row);
				this.states[0]!.delete(row);
			}
			this.emit(Chunk.inserts(done));
			this.emitWatermark(this.column, closed);
			this.closed = null;
		}
		this.others = [];
	}
}

interface Waiting {
	/** Rows without a result yet, after those that are only needed for the frames of others. */
	rows: Row[];
	done: number;
	/** State of the functions behind the last row that has a result. */
	running: RunningWindow[] | null;
}

/** Window functions over rows that arrive in order. Passes on a row once its result is final. */
export class OverWindowOnClose extends Operator {
	private readonly options: OverOptions;
	private readonly functions: readonly WindowFunction[];
	/** Null when a function needs more than the rows up to its own. */
	private readonly runners: readonly (() => RunningWindow)[] | null;
	private readonly reaches: readonly Reach[];
	private readonly partitionKey: (row: Row) => Key;
	private readonly partitions = new Map<Key, Waiting>();
	/** Partitions with rows that have no result yet. */
	private readonly waiting = new Set<Waiting>();
	private mark: Value = null;
	private moved = false;
	private restored = false;

	constructor(options: OverOptions) {
		super("StreamEowcOverWindow");
		this.options = options;
		const { types, calls, partitionBy, orderBy, zone, key } = options;
		this.partitionKey = rowKey(types, partitionBy);
		this.functions = calls.map((c) => windowFunction(c, orderBy, types, zone));
		const runners = calls.map((c) => runningWindow(c, orderBy, types));
		this.runners = runners.every((r) => r !== null) ? runners : null;
		this.reaches = calls.map((c) => windowReach(c, orderBy, types, zone));
		const n = types.length;
		this.states.push(
			// The last column says whether the row has its result.
			new StateLog([...types, DataType.boolean], [...partitionBy, ...orderBy.map((o) => o.column), ...key], (row) => {
				const p = this.partition(row);
				p.rows.push(row.slice(0, n));
				if (row[n] === true) p.done++;
				this.restored = true;
			}),
		);
	}

	private partition(row: Row): Waiting {
		const k = this.partitionKey(row);
		let p = this.partitions.get(k);
		if (p === undefined) this.partitions.set(k, (p = { rows: [], done: 0, running: null }));
		return p;
	}

	private settle(): void {
		this.restored = false;
		const compare = rowComparator(this.options.types, storage(this.options));
		for (const p of this.partitions.values()) {
			p.rows.sort(compare);
			if (p.rows.length > p.done) this.waiting.add(p);
		}
	}

	push(chunk: Chunk): void {
		if (this.restored) this.settle();
		for (const row of chunk.rows) {
			const p = this.partition(row);
			p.rows.push(row);
			this.states[0]!.put(widen(row, [false]));
			this.waiting.add(p);
		}
	}

	override watermark(column: number, value: Value): void {
		if (column !== this.options.orderBy[0]!.column) return;
		if (this.restored) this.settle();
		this.mark = value;
		this.moved = true;
	}

	/** Results of the rows from the first without one up to `ready`. */
	private results(p: Waiting, ready: number): (readonly Value[])[] {
		if (this.runners === null) {
			const all = this.functions.map((f) => f(p.rows));
			return Array.from({ length: ready - p.done }, (_, i) => all.map((r) => r[p.done + i]!));
		}
		if (p.running === null) {
			const running = this.runners.map((r) => r());
			for (const row of p.rows.slice(0, p.done)) for (const f of running) f(row);
			p.running = running;
		}
		const { running } = p;
		return p.rows.slice(p.done, ready).map((row) => running.map((f) => f(row)));
	}

	override barrier(): void {
		const out: Row[] = [];
		const [state] = this.states;
		for (const p of this.waiting) {
			const { rows } = p;
			const ready = Math.min(...this.reaches.map((r) => r.ready(rows, this.mark)));
			if (ready <= p.done) continue;
			const drop = Math.min(ready, ...this.reaches.map((r) => r.first(rows, ready)));
			for (const [i, result] of this.results(p, ready).entries()) {
				const row = rows[p.done + i]!;
				out.push(row.concat(result));
				if (p.done + i >= drop) state!.put(widen(row, [true]));
			}
			p.done = ready;
			if (ready === rows.length) this.waiting.delete(p);
			if (drop === rows.length) this.partitions.delete(this.partitionKey(rows[0]!));
			if (drop > 0) {
				for (const row of rows.splice(0, drop)) state!.delete(row);
				p.done -= drop;
			}
		}
		const at = this.options.orderBy[0]!.column;
		const { compare } = opsOf(this.options.types[at]!);
		out.sort((a, b) => compare(a[at]!, b[at]!));
		this.emit(Chunk.inserts(out));
		if (!this.moved) return;
		this.moved = false;
		// Rows that still wait hold the watermark back.
		let least = this.mark!;
		for (const p of this.waiting) {
			const v = p.rows[p.done]![at]!;
			if (compare(v, least) < 0) least = v;
		}
		this.emitWatermark(at, least);
	}
}
