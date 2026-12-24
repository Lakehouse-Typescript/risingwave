import { gapFiller } from "../batch/gap-fill.ts";
import type { GapFill } from "../plan/plan.ts";
import { BTree } from "../storage/btree.ts";
import type { DataType } from "../types/data-type.ts";
import type { Interval } from "../types/interval.ts";
import { opsOf, type Row, rowComparator, type SortKey, type Value } from "../types/value.ts";
import { Chunk, ChunkBuilder, DELETE, INSERT } from "./chunk.ts";
import { Operator } from "./operator.ts";
import { StateLog } from "./state.ts";

const ascending = (column: number): SortKey => ({ column, desc: false, nullsFirst: false });

/** Fills the gaps between the rows of a time series, and fills them anew when a row comes or goes. */
export class StreamGapFill extends Operator {
	private readonly tree: BTree;
	private readonly compare: (a: Row, b: Row) => number;
	private readonly partition: (a: Row, b: Row) => number;
	private readonly between: (before: Row, after: Row) => Row[];

	constructor(
		p: Pick<GapFill, "time" | "partitionBy" | "fill">,
		types: readonly DataType[],
		key: readonly number[],
		interval: Interval,
		zone: string,
	) {
		super("StreamGapFill");
		const used = new Set([...p.partitionBy, p.time]);
		const order = [...p.partitionBy, p.time, ...key.filter((k) => !used.has(k))].map(ascending);
		this.compare = rowComparator(types, order);
		this.partition = p.partitionBy.length === 0 ? () => 0 : rowComparator(types, p.partitionBy.map(ascending));
		this.tree = new BTree(this.compare);
		this.between = gapFiller({ ...p, schema: types.map((type) => ({ type })) }, interval, zone);
		this.states.push(
			new StateLog(
				types,
				order.map((o) => o.column),
				(row) => this.tree.set(row),
			),
		);
	}

	push(chunk: Chunk): void {
		const out = new ChunkBuilder();
		const fill = (a: Row | undefined, b: Row | undefined, op: typeof INSERT | typeof DELETE) => {
			if (a !== undefined && b !== undefined) for (const row of this.between(a, b)) out.add(op, row);
		};
		for (let i = 0; i < chunk.rows.length; i++) {
			const row = chunk.rows[i]!;
			const added = chunk.op(i) > 0;
			if (!added) {
				if (this.tree.delete(row) === undefined) continue;
				this.states[0]!.delete(row);
			}
			const at = this.tree.position((r) => this.compare(r, row));
			const near = (n: number) => {
				const r = this.tree.at(n);
				return r !== undefined && this.partition(r, row) === 0 ? r : undefined;
			};
			const before = near(at - 1);
			const after = near(at);
			if (added) {
				fill(before, after, DELETE);
				fill(before, row, INSERT);
				out.add(INSERT, row);
				fill(row, after, INSERT);
				this.tree.set(row);
				this.states[0]!.put(row);
			} else {
				fill(before, row, DELETE);
				out.add(DELETE, row);
				fill(row, after, DELETE);
				fill(before, after, INSERT);
			}
		}
		this.emit(out.take());
	}
}

/** Fills the gaps of rows that arrive in order. */
export class GapFillOnClose extends Operator {
	private readonly last: BTree;
	private readonly between: (before: Row, after: Row) => Row[];
	private readonly time: number;
	private readonly compare: (a: Value, b: Value) => number;

	constructor(p: Pick<GapFill, "time" | "partitionBy" | "fill">, types: readonly DataType[], interval: Interval, zone: string) {
		super("StreamEowcGapFill");
		const order = p.partitionBy.map(ascending);
		this.last = new BTree(p.partitionBy.length === 0 ? () => 0 : rowComparator(types, order));
		this.between = gapFiller({ ...p, schema: types.map((type) => ({ type })) }, interval, zone);
		this.time = p.time;
		this.compare = opsOf(types[p.time]!).compare;
		this.states.push(new StateLog(types, p.partitionBy, (row) => this.last.set(row)));
	}

	push(chunk: Chunk): void {
		const out: Row[] = [];
		for (const row of chunk.rows) {
			const before = this.last.set(row);
			if (before !== undefined) for (const r of this.between(before, row)) out.push(r);
			out.push(row);
			this.states[0]!.put(row);
		}
		out.sort((a, b) => this.compare(a[this.time]!, b[this.time]!));
		this.emit(Chunk.inserts(out));
	}
}
