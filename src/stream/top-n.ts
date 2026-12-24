import { LazyTree } from "../storage/btree.ts";
import { Heap } from "../storage/heap.ts";
import type { DataType } from "../types/data-type.ts";
import { type Key, opsOf, type Row, rowComparator, rowKey, type SortKey, sameValues, type Value, widen } from "../types/value.ts";
import type { Chunk } from "./chunk.ts";
import { Difference } from "./difference.ts";
import { Operator } from "./operator.ts";
import { StateLog } from "./state.ts";

const ascending = (column: number): SortKey => ({ column, desc: false, nullsFirst: false });

export interface TopNOptions {
	readonly types: readonly DataType[];
	readonly group: readonly number[];
	readonly orderBy: readonly SortKey[];
	readonly limit: number;
	readonly offset: number;
	readonly withTies: boolean;
	readonly rank?: "row_number" | "rank" | "dense_rank";
	/** Columns that tell the input rows apart. */
	readonly key: readonly number[];
	/** Columns that tell the output rows apart. */
	readonly outputKey: readonly number[];
	readonly appendOnly: boolean;
	/** Position in `group` of a column with a watermark. */
	readonly window: number | null;
}

interface Group {
	/** A row of the group, to look the others up by. */
	readonly sample: Row;
	/** What was passed on last. */
	last: Row[];
	/** The first rows as they are now, and those behind them. Null when the tree has them all. */
	readonly top: Row[] | null;
	readonly rest: Heap | null;
	dirty: boolean;
}

/** Up to this many rows the first ones of a group are kept in a list of their own. */
const SHORT = 1000;

/** Keeps the first rows of each group. */
export class TopN extends Operator {
	private readonly options: TopNOptions;
	private readonly tree: LazyTree;
	/** Number of first rows that each group keeps in a list, or null when the tree has all rows. */
	private readonly short: number | null;
	private readonly groups = new Map<Key, Group>();
	private readonly groupKey: (row: Row) => Key;
	private readonly compare: (a: Row, b: Row) => number;
	private readonly compareGroup: (a: Row, b: Row) => number;
	private readonly compareOrder: (a: Row, b: Row) => number;
	private readonly allKey: (row: Row) => Key;
	private dirty: Group[] = [];
	private readonly out: Difference;
	private restored = false;
	private closed: Value = null;
	private pending: [number, Value][] = [];

	constructor(options: TopNOptions) {
		super(options.group.length === 0 ? "StreamTopN" : "StreamGroupTopN");
		this.options = options;
		const { types, group, orderBy, key } = options;
		const groupOrder = group.map(ascending);
		const used = new Set([...group, ...orderBy.map((o) => o.column)]);
		const order = [...groupOrder, ...orderBy, ...key.filter((k) => !used.has(k)).map(ascending)];
		this.compare = rowComparator(types, order);
		this.tree = new LazyTree(this.compare);
		const { limit, offset, withTies, rank } = options;
		const plain = !withTies && (rank === undefined || rank === "row_number");
		this.short = plain && limit > 0 && limit + offset <= SHORT ? limit + offset : null;
		this.allKey = rowKey(
			types,
			types.map((_, i) => i),
		);
		this.groupKey = rowKey(types, group);
		this.compareGroup = group.length === 0 ? () => 0 : rowComparator(types, groupOrder);
		this.compareOrder = orderBy.length === 0 ? () => 0 : rowComparator(types, orderBy);
		const same = sameValues(types);
		this.out = new Difference(
			rowKey(types, options.outputKey),
			options.rank === undefined ? same : (a, b) => a.at(-1) === b.at(-1) && same(a, b),
		);
		this.states.push(
			new StateLog(
				types,
				order.map((o) => o.column),
				(row) => {
					const group = this.group(row);
					if (group.top === null) this.tree.add(row);
					else this.add(group, row);
					this.restored = true;
				},
			),
		);
	}

	private group(row: Row): Group {
		const k = this.groupKey(row);
		let group = this.groups.get(k);
		if (group === undefined) {
			const short = this.short !== null;
			group = { sample: row, last: [], top: short ? [] : null, rest: short ? new Heap(this.compare, this.allKey) : null, dirty: false };
			this.groups.set(k, group);
		}
		return group;
	}

	/** Works out what had been passed on before a restart. */
	private settle(): void {
		this.restored = false;
		for (const g of this.groups.values()) g.last = this.window(g);
	}

	/** Adds a row to a group with a list. Returns one that can never get to the front any more. */
	private add(group: Group, row: Row): Row | undefined {
		const top = group.top!;
		const { compare } = this;
		let behind: Row | undefined;
		if (top.length >= this.short! && compare(row, top.at(-1)!) > 0) behind = row;
		else {
			top.splice(this.place(top, row), 0, row);
			if (top.length > this.short!) behind = top.pop();
		}
		// No row goes away from an input that only grows.
		if (behind !== undefined && !this.options.appendOnly) group.rest!.add(behind);
		return this.options.appendOnly ? behind : undefined;
	}

	private remove(group: Group, row: Row): void {
		const top = group.top!;
		const at = this.place(top, row);
		if (at === top.length || this.compare(top[at]!, row) !== 0) {
			group.rest!.delete(row);
			return;
		}
		top.splice(at, 1);
		const next = group.rest!.take();
		if (next !== undefined) top.push(next);
	}

	/** Where a row is in a list, or where it belongs. */
	private place(rows: readonly Row[], row: Row): number {
		let low = 0;
		let high = rows.length;
		while (low < high) {
			const mid = (low + high) >> 1;
			if (this.compare(rows[mid]!, row) < 0) low = mid + 1;
			else high = mid;
		}
		return low;
	}

	push(chunk: Chunk): void {
		if (this.restored) this.settle();
		const state = this.states[0]!;
		for (let i = 0; i < chunk.rows.length; i++) {
			const row = chunk.rows[i]!;
			const group = this.group(row);
			if (chunk.op(i) > 0) {
				state.put(row);
				if (group.top === null) this.tree.add(row);
				else {
					const never = this.add(group, row);
					if (never !== undefined) state.delete(never);
				}
			} else {
				state.delete(row);
				if (group.top === null) this.tree.rows.delete(row);
				else this.remove(group, row);
			}
			if (!group.dirty) {
				group.dirty = true;
				this.dirty.push(group);
			}
		}
	}

	private window(group: Group): Row[] {
		const { limit, offset, withTies, rank } = this.options;
		if (limit <= 0) return [];
		if (group.top !== null) {
			const rows = group.top.slice(offset);
			return rank === undefined ? rows : rows.map((r, i) => widen(r, [BigInt(offset + i + 1)]));
		}
		const { compareOrder } = this;
		const tree = this.tree.rows;
		const from = tree.position((r) => this.compareGroup(r, group.sample));
		const out: Row[] = [];
		let at = 0;
		let number = 0;
		let previous: Row | null = null;
		// Ranks count from the first row, also when the first rows are left out.
		const start = rank === undefined || rank === "row_number" ? offset : 0;
		at = start;
		for (const row of tree.rows(from + start)) {
			if (this.compareGroup(row, group.sample) !== 0) break;
			const peer = previous !== null && compareOrder(previous, row) === 0;
			if (at >= offset + limit && !(withTies && peer)) break;
			if (rank !== undefined) number = rank === "row_number" ? at + 1 : peer ? number : rank === "rank" ? at + 1 : number + 1;
			if (at >= offset) out.push(rank === undefined ? row : widen(row, [BigInt(number)]));
			previous = row;
			at++;
		}
		return out;
	}

	override barrier(): void {
		if (this.restored) this.settle();
		for (const g of this.dirty) {
			g.dirty = false;
			const now = this.window(g);
			this.out.add(g.last, now);
			g.last = now;
			if (g.top === null ? now.length === 0 && this.options.offset === 0 : g.top.length === 0) this.groups.delete(this.groupKey(g.sample));
			else if (g.top === null && this.options.appendOnly) this.trim(g);
		}
		this.dirty = [];
		if (this.closed !== null) this.close();
		this.emit(this.out.take());
		for (const [column, value] of this.pending) this.emitWatermark(column, value);
		this.pending = [];
	}

	/** Rows behind the last one can never move up when no row goes away. */
	private trim(group: Group): void {
		const { limit, offset, withTies } = this.options;
		if (withTies) return;
		const from = this.tree.rows.position((r) => this.compareGroup(r, group.sample)) + offset + limit;
		const extra: Row[] = [];
		for (const row of this.tree.rows.rows(from)) {
			if (this.compareGroup(row, group.sample) !== 0) break;
			extra.push(row);
		}
		for (const row of extra) {
			this.tree.rows.delete(row);
			this.states[0]!.delete(row);
		}
	}

	/** Lets go of groups that get no more rows. What was passed on stays. */
	private close(): void {
		const c = this.options.group[this.options.window!]!;
		const { compare } = opsOf(this.options.types[c]!);
		for (const [k, g] of this.groups) {
			const v = g.sample[c]!;
			if (v === null || compare(v, this.closed) >= 0) continue;
			const rows = g.top === null ? this.tree.rows.matching((r) => this.compareGroup(r, g.sample)) : [...g.top, ...g.rest!];
			for (const row of [...rows]) {
				if (g.top === null) this.tree.rows.delete(row);
				this.states[0]!.delete(row);
			}
			this.groups.delete(k);
		}
		this.closed = null;
	}

	override watermark(column: number, value: Value): void {
		const { group, window } = this.options;
		if (!group.includes(column)) return;
		if (window !== null && group[window] === column) this.closed = value;
		this.pending.push([column, value]);
	}
}
