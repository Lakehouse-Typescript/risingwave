import type { Accumulator } from "../expr/aggregates.ts";
import { compile } from "../expr/compile.ts";
import type { AggCall, BoundExpr, Evaluator } from "../expr/expr.ts";
import { LazyTree } from "../storage/btree.ts";
import { Heap } from "../storage/heap.ts";
import { DataType } from "../types/data-type.ts";
import {
	groupRow,
	type Key,
	keyPart,
	opsOf,
	type Row,
	rowComparator,
	rowKey,
	type SortKey,
	sameValues,
	type Value,
	type ValueOps,
	widen,
} from "../types/value.ts";
import { type Chunk, ChunkBuilder, DELETE, INSERT, UPDATE_DELETE, UPDATE_INSERT } from "./chunk.ts";
import { Operator, type StreamContext } from "./operator.ts";
import { StateLog } from "./state.ts";

interface Group {
	/** Values of the GROUP BY columns. */
	readonly row: Row;
	readonly key: Key;
	/** Number of input rows. */
	count: number;
	/** One for each aggregate that can be kept up to date in place, null for the others. */
	readonly accumulators: (Accumulator | null)[];
	/** The rows of each aggregate that takes its result from the first one, null for the others. */
	readonly heaps: readonly (Heap | null)[];
	/** The row that was passed on last. */
	last: Row | null;
	dirty: boolean;
}

const NOTHING: Evaluator = () => null;
const NO_HEAPS: readonly null[] = [];

/** Input rows of one aggregate, by group and then in the order the aggregate wants. */
class SortedRows {
	readonly tree: LazyTree;
	private readonly compare: (a: Row, b: Row) => number;

	constructor(types: readonly DataType[], width: number, order: readonly SortKey[]) {
		const groups = Array.from({ length: width }, (_, column): SortKey => ({ column, desc: false, nullsFirst: false }));
		this.tree = new LazyTree(rowComparator(types, [...groups, ...order]));
		this.compare = width === 0 ? () => 0 : rowComparator(types, groups);
	}

	private readonly probe = (group: Row) => (row: Row) => this.compare(row, group);

	of(group: Row): Iterable<Row> {
		return this.tree.rows.matching(this.probe(group));
	}
}

/** One aggregate that needs the rows of the group to forget one of them. */
interface Materialized {
	readonly state: StateLog;
	/** Builds the stored row, or null for a row that does not count. */
	readonly make: (group: Row, row: Row) => Row | null;
	/** Set when the first row of a group has the result. */
	readonly first: { heap(): Heap; readonly at: number } | null;
	/** Set when all rows of a group are needed, in their order. */
	readonly all: { readonly rows: SortedRows; read(group: Row): Value } | null;
}

/** Counts how often each value occurs, so that DISTINCT passes on only the first and the last. */
class Distinct {
	readonly state: StateLog;
	private readonly counts = new Map<Key, number>();
	/** Windowed groups can go away without individual retractions. Keep their values together for deletion. */
	private readonly byGroup: Map<Key, Map<Key, { value: Value; count: number }>> | null;
	private readonly value: Evaluator;
	private readonly ops: ValueOps;

	constructor(groupTypes: readonly DataType[], arg: BoundExpr, ctx: StreamContext, windowGroups: ReadonlyMap<Key, Group> | null) {
		this.value = compile(arg, ctx);
		this.ops = opsOf(arg.type);
		this.byGroup = windowGroups === null ? null : new Map();
		const types = [...groupTypes, arg.type, DataType.float8];
		const n = groupTypes.length;
		const columns = Array.from({ length: n }, (_, i) => i);
		const groupKey = rowKey(types, columns);
		this.state = new StateLog(types, [...columns, n], (row) => {
			const group = groupKey(row);
			// Groups restore first. Older checkpoints kept counters for windows that had already closed.
			if (windowGroups !== null && !windowGroups.has(group)) {
				this.state.open();
				this.state.delete(row);
				return;
			}
			this.adjust(group, row[n]!, row[n + 1] as number);
		});
	}

	private adjust(group: Key, v: Value, delta: number): number {
		if (this.byGroup === null) {
			const prefix = typeof group === "string" ? `${group.length}:${group}` : `${String(group)};`;
			const k = prefix + keyPart(this.ops, v);
			const count = (this.counts.get(k) ?? 0) + delta;
			if (count > 0) this.counts.set(k, count);
			else this.counts.delete(k);
			return count;
		}
		let counts = this.byGroup.get(group);
		if (counts === undefined) this.byGroup.set(group, (counts = new Map()));
		const k = v === null ? null : this.ops.key(v);
		const entry = counts.get(k);
		const count = (entry?.count ?? 0) + delta;
		if (count <= 0) {
			counts.delete(k);
			if (counts.size === 0) this.byGroup.delete(group);
		} else if (entry === undefined) counts.set(k, { value: v, count });
		else entry.count = count;
		return count;
	}

	/** True when the change makes a value appear or disappear. */
	change(group: Group, row: Row, added: boolean): boolean {
		const v = this.value(row);
		const count = this.adjust(group.key, v, added ? 1 : -1);
		if (this.state.recording) {
			if (count > 0) this.state.put([...group.row, v, count]);
			else this.state.delete([...group.row, v]);
		}
		return added ? count === 1 : count === 0;
	}

	forget(group: Group): void {
		if (this.byGroup === null) return;
		const counts = this.byGroup.get(group.key);
		if (counts === undefined) return;
		this.byGroup.delete(group.key);
		if (!this.state.recording) return;
		for (const { value } of counts.values()) this.state.delete([...group.row, value]);
	}
}

interface Call {
	readonly filter: Evaluator | null;
	readonly a: Evaluator;
	readonly b: Evaluator;
	readonly distinct: Distinct | null;
	readonly create: (() => Accumulator) | null;
	readonly materialized: Materialized | null;
}

export interface AggregateOptions {
	readonly keys: readonly number[];
	readonly calls: readonly AggCall[];
	readonly global: boolean;
	readonly input: { readonly types: readonly DataType[]; readonly key: readonly number[]; readonly appendOnly: boolean };
	/** Position in `keys` of a column with a watermark. Groups below it are complete. */
	readonly window: number | null;
	/** Passes a group on only once it is complete. */
	readonly onClose: boolean;
}

/** GROUP BY. Keeps one state per group and passes on the groups that changed at the end of an epoch. */
export class Aggregate extends Operator {
	private readonly options: AggregateOptions;
	private readonly groups = new Map<Key, Group>();
	private readonly calls: readonly Call[];
	private readonly hasHeaps: boolean;
	private readonly keyOf: (row: Row) => Key;
	private readonly groupOf: (row: Row) => Row;
	private dirty: Group[] = [];
	private readonly out = new ChunkBuilder();
	private readonly same: (a: Row, b: Row) => boolean;
	/** Groups by the value of the watermark column. */
	private readonly windows: Map<Key, { value: Value; groups: Set<Group> }> | null;
	private readonly windowOps: ValueOps | null;
	private closed: Value = null;
	private pending: [number, Value][] = [];
	private started = false;
	/** Groups from a checkpoint, whose last row can only be computed when all state is back. */
	private restored: Group[] = [];

	constructor(options: AggregateOptions, ctx: StreamContext) {
		super(options.global ? "StreamSimpleAgg" : "StreamHashAgg");
		this.options = options;
		const { keys, calls, input } = options;
		const groupTypes = keys.map((k) => input.types[k]!);
		this.keyOf = rowKey(input.types, keys);
		this.groupOf = groupRow(input.types, keys);
		this.calls = calls.map((c, i) => this.prepare(c, i, groupTypes, ctx));
		this.hasHeaps = this.calls.some((c) => c.materialized?.first);
		this.same = sameValues(
			calls.map((c) => c.type),
			keys.length,
		);
		this.windows = options.window === null ? null : new Map();
		this.windowOps = options.window === null ? null : opsOf(groupTypes[options.window]!);

		const n = keys.length;
		const columns = groupTypes.map((_, i) => i);
		const storedKey = rowKey(groupTypes, columns);
		const main = new StateLog([...groupTypes, DataType.float8, ...calls.map(() => DataType.unknown)], columns, (row) => {
			const group = this.add(storedKey(row), row.slice(0, n));
			group.count = row[n] as number;
			for (const [i, acc] of group.accumulators.entries()) acc?.load(row[n + 1 + i] as Row);
			this.restored.push(group);
		});
		this.states.push(main);
		for (const c of this.calls) {
			if (c.distinct !== null) this.states.push(c.distinct.state);
			if (c.materialized !== null) this.states.push(c.materialized.state);
		}
	}

	private prepare(call: AggCall, index: number, groupTypes: readonly DataType[], ctx: StreamContext): Call {
		const { agg, args } = call;
		const { input, window } = this.options;
		const filter = call.filter === undefined ? null : compile(call.filter, ctx);
		const [a = NOTHING, b = NOTHING] = args.map((e) => compile(e, ctx));
		const distinct = call.distinct ? new Distinct(groupTypes, args[0]!, ctx, window === null ? null : this.groups) : null;
		const types = args.map((e) => e.type);
		const inPlace = call.orderBy.length === 0 && (agg.invertible || (agg.compact && input.appendOnly && !agg.ordered));
		if (inPlace) return { filter, a, b, distinct, create: agg.create(types, call.direct, agg.invertible), materialized: null };
		return { filter, a, b, distinct, create: null, materialized: this.materialize(call, index, groupTypes, ctx) };
	}

	/** Keeps the input rows of an aggregate in the order it reads them. */
	private materialize(call: AggCall, index: number, groupTypes: readonly DataType[], ctx: StreamContext): Materialized {
		const { agg, args } = call;
		const { input } = this.options;
		const n = groupTypes.length;
		const { name } = agg;
		// The first row in the right order has the result.
		let order = call.orderBy;
		let first = false;
		let needed: readonly BoundExpr[] = args;
		let skipNull: readonly number[] = [];
		if (name === "min" || name === "max") {
			order = [{ expr: args[0]!, desc: name === "max", nullsFirst: false }];
			first = true;
			skipNull = [0];
		} else if (name === "arg_min" || name === "arg_max") {
			order = [{ expr: args[1]!, desc: name === "arg_max", nullsFirst: false }, ...order];
			first = true;
			skipNull = [0, 1];
			needed = args;
		} else if (name === "first_value") {
			first = true;
		} else if (name === "last_value" && order.length > 0) {
			order = order.map((o) => ({ ...o, desc: !o.desc, nullsFirst: !o.nullsFirst }));
			first = true;
		}
		const orders = order.map((o) => compile(o.expr, ctx));
		const values = needed.map((e) => compile(e, ctx));
		const at = n + orders.length;
		// With DISTINCT, rows are told apart by their value.
		const tail = call.distinct ? [] : input.key;
		const types = [...groupTypes, ...order.map((o) => o.expr.type), ...needed.map((e) => e.type), ...tail.map((k) => input.types[k]!)];
		const sorting: SortKey[] = order.map((o, i) => ({ column: n + i, desc: o.desc, nullsFirst: o.nullsFirst }));
		for (let c = call.distinct ? at : at + needed.length; c < types.length; c++)
			sorting.push({ column: c, desc: false, nullsFirst: false });
		const stateKey = [...groupTypes.map((_, i) => i), ...sorting.map((s) => s.column)];
		const make = (group: Row, row: Row) => {
			const v = values.map((f) => f(row));
			if (skipNull.some((i) => v[i] === null)) return null;
			return group.concat(
				orders.map((f) => f(row)),
				v,
				tail.map((k) => row[k]!),
			);
		};
		if (first) {
			const compare = rowComparator(types, sorting);
			const all = rowKey(
				types,
				types.map((_, i) => i),
			);
			const groupKey = rowKey(
				types,
				groupTypes.map((_, i) => i),
			);
			const state = new StateLog(types, stateKey, (row) => this.groups.get(groupKey(row))?.heaps[index]?.add(row));
			return { state, make, first: { heap: () => new Heap(compare, all), at }, all: null };
		}
		const rows = new SortedRows(types, n, sorting);
		const create = agg.create(
			args.map((e) => e.type),
			call.direct,
			false,
		);
		const read = (group: Row) => {
			const acc = create();
			for (const row of rows.of(group)) acc.add(row[at] ?? null, row[at + 1] ?? null);
			return acc.value();
		};
		return { state: new StateLog(types, stateKey, (row) => rows.tree.add(row)), make, first: null, all: { rows, read } };
	}

	private add(key: Key, row: Row): Group {
		const group: Group = {
			row,
			key,
			count: 0,
			accumulators: this.calls.map((c) => c.create?.() ?? null),
			heaps: this.hasHeaps ? this.calls.map((c) => c.materialized?.first?.heap() ?? null) : NO_HEAPS,
			last: null,
			dirty: false,
		};
		this.groups.set(key, group);
		if (this.windows !== null) {
			const value = row[this.options.window!]!;
			if (value !== null) {
				const k = this.windowOps!.key(value);
				let window = this.windows.get(k);
				if (window === undefined) this.windows.set(k, (window = { value, groups: new Set() }));
				window.groups.add(group);
			}
		}
		return group;
	}

	private mark(group: Group): void {
		if (group.dirty) return;
		group.dirty = true;
		this.dirty.push(group);
	}

	private settle(): void {
		for (const g of this.restored) if (!this.options.onClose) g.last = this.result(g);
		if (this.restored.length > 0) this.started = true;
		this.restored = [];
	}

	push(chunk: Chunk): void {
		if (this.restored.length > 0) this.settle();
		const { calls, keyOf } = this;
		const { rows } = chunk;
		for (let i = 0; i < rows.length; i++) {
			const row = rows[i]!;
			const added = chunk.op(i) > 0;
			const k = keyOf(row);
			let group = this.groups.get(k);
			if (group === undefined) {
				if (!added) continue;
				group = this.add(k, this.groupOf(row));
			}
			group.count += added ? 1 : -1;
			for (let j = 0; j < calls.length; j++) {
				const call = calls[j]!;
				if (call.filter !== null && call.filter(row) !== true) continue;
				if (call.distinct !== null && !call.distinct.change(group, row, added)) continue;
				const acc = group.accumulators[j]!;
				if (acc !== null) {
					if (added) acc.add(call.a(row), call.b(row));
					else acc.remove(call.a(row), call.b(row));
					continue;
				}
				const { make, state, all } = call.materialized!;
				const stored = make(group.row, row);
				if (stored === null) continue;
				if (added) {
					if (all === null) group.heaps[j]!.add(stored);
					else all.rows.tree.add(stored);
					state.put(stored);
				} else {
					if (all === null) group.heaps[j]!.delete(stored);
					else all.rows.tree.rows.delete(stored);
					state.delete(stored);
				}
			}
			if (!group.dirty) this.mark(group);
		}
	}

	private result(group: Group): Row {
		const values = this.calls.map((call, i) => {
			const acc = group.accumulators[i]!;
			if (acc !== null) return acc.value();
			const { first, all } = call.materialized!;
			return first === null ? all!.read(group.row) : (group.heaps[i]!.peek()?.[first.at] ?? null);
		});
		return widen(group.row, values);
	}

	private save(group: Group): void {
		this.states[0]!.put([...group.row, group.count, ...group.accumulators.map((a) => a?.save() ?? null)]);
	}

	override barrier(): void {
		if (this.restored.length > 0) this.settle();
		const { global, onClose } = this.options;
		if (global && !this.started) {
			this.started = true;
			if (this.groups.size === 0) this.mark(this.add("", []));
		}
		const { out, same } = this;
		for (const g of this.dirty) {
			g.dirty = false;
			if (g.count <= 0 && !global) {
				if (g.last !== null) out.add(DELETE, g.last);
				this.forget(g);
				continue;
			}
			this.save(g);
			if (onClose) continue;
			const now = this.result(g);
			const { last } = g;
			if (last === null) out.add(INSERT, now);
			else if (!same(last, now)) {
				out.add(UPDATE_DELETE, last);
				out.add(UPDATE_INSERT, now);
			}
			g.last = now;
		}
		this.dirty = [];
		if (this.windows !== null && this.closed !== null) this.close();
		this.emit(out.take());
		// Watermarks follow the rows they close.
		for (const [at, value] of this.pending) this.emitWatermark(at, value);
		this.pending = [];
	}

	private forget(group: Group): void {
		this.groups.delete(group.key);
		this.states[0]!.delete([...group.row]);
		if (this.windows === null) return;
		const value = group.row[this.options.window!]!;
		if (value === null) return;
		const k = this.windowOps!.key(value);
		const window = this.windows.get(k);
		window?.groups.delete(group);
		if (window?.groups.size === 0) this.windows.delete(k);
	}

	/** Lets go of the groups that cannot change any more. */
	private close(): void {
		const { compare } = this.windowOps!;
		const done = [...this.windows!.values()].filter((w) => compare(w.value, this.closed) < 0).sort((a, b) => compare(a.value, b.value));
		for (const w of done) {
			for (const g of [...w.groups]) {
				if (this.options.onClose) this.out.add(INSERT, this.result(g));
				for (const [i, { distinct, materialized }] of this.calls.entries()) {
					distinct?.forget(g);
					if (materialized === null) continue;
					const { state, all } = materialized;
					for (const row of all === null ? g.heaps[i]! : [...all.rows.of(g.row)]) {
						all?.rows.tree.rows.delete(row);
						state.delete(row);
					}
				}
				this.forget(g);
			}
		}
	}

	override watermark(column: number, value: Value): void {
		const at = this.options.keys.indexOf(column);
		if (at === -1) return;
		if (at === this.options.window) this.closed = value;
		if (!this.options.onClose || at === this.options.window) this.pending.push([at, value]);
	}
}
