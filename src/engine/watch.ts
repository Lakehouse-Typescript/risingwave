import type { MaterializedViewObject, TableObject } from "../catalog/objects.ts";
import type { Chunk } from "../stream/chunk.ts";
import { Operator } from "../stream/operator.ts";
import { type Key, type Row, rowKey, sameValues } from "../types/value.ts";
import type { Database } from "./database.ts";

export interface RowChange {
	/** Null for a row that is new. */
	readonly before: Row | null;
	/** Null for a row that is gone. */
	readonly after: Row | null;
}

export interface WatchedBatch {
	readonly epoch: bigint;
	readonly relation: TableObject | MaterializedViewObject;
	readonly changes: RowChange[];
	/** The rows that were there at the start. */
	readonly snapshot: boolean;
}

interface Net {
	before: Row | null;
	after: Row | null;
}

/** What rows have become, by the columns that tell them apart. */
class Changes {
	private readonly keyOf: (row: Row) => Key;
	private readonly same: (a: Row, b: Row) => boolean;
	private readonly rows = new Map<Key, Net>();

	constructor(relation: TableObject | MaterializedViewObject) {
		const types = relation.columns.map((c) => c.type);
		this.keyOf = rowKey(types, relation.streamKey);
		this.same = sameValues(types);
	}

	get size(): number {
		return this.rows.size;
	}

	add(row: Row, added: boolean): void {
		const key = this.keyOf(row);
		const net = this.rows.get(key);
		if (net === undefined) this.rows.set(key, added ? { before: null, after: row } : { before: row, after: null });
		else if (added) net.after = row;
		// The new version of a row can come before the old one goes away.
		else if (net.after !== null && this.same(net.after, row)) net.after = null;
		else if (net.before === null && net.after !== null) net.before = row;
	}

	/** Takes the changes that came after these. */
	merge(later: Changes): void {
		for (const [key, net] of later.rows) {
			const known = this.rows.get(key);
			if (known === undefined) this.rows.set(key, net);
			else known.after = net.after;
		}
	}

	take(): RowChange[] {
		const out: RowChange[] = [];
		for (const n of this.rows.values()) {
			if (n.before === null ? n.after === null : n.after !== null && this.same(n.before, n.after)) continue;
			out.push(n);
		}
		this.rows.clear();
		return out;
	}
}

/**
 * Follows the changes of a table or a materialized view for code in this process. Changes of
 * epochs that nobody has asked for yet are merged, so a slow reader costs no more memory
 * than the rows that have changed.
 */
export class Watch extends Operator {
	private readonly db: Database;
	private relation: TableObject | MaterializedViewObject;
	private open: Changes;
	private ready: Changes;
	private readonly done: WatchedBatch[] = [];
	private epoch: bigint;
	private wake: (() => void) | null = null;
	private ended = false;
	private readonly listener = { epoch: (time: bigint): void => this.settle(time) };

	constructor(db: Database, relation: TableObject | MaterializedViewObject, snapshot: boolean) {
		super("Watch");
		this.db = db;
		this.relation = relation;
		const { cluster } = db;
		if (cluster.pending) cluster.advance();
		this.epoch = cluster.now.value as bigint;
		this.open = new Changes(relation);
		this.ready = new Changes(relation);
		const from = cluster.materialized(relation.id);
		if (snapshot)
			this.done.push({
				epoch: this.epoch,
				relation,
				snapshot: true,
				changes: Array.from(from.committed.rows(), (after): RowChange => ({ before: null, after })),
			});
		from.outputs.push({ op: this, port: 0 });
		cluster.listeners.add(this.listener);
	}

	push(chunk: Chunk): void {
		for (let i = 0; i < chunk.rows.length; i++) this.open.add(chunk.rows[i]!, chunk.op(i) > 0);
	}

	get id(): number {
		return this.relation.id;
	}

	/** Ends an epoch. */
	private settle(epoch: bigint): void {
		if (this.open.size > 0) {
			this.ready.merge(this.open);
			this.epoch = epoch;
			this.open = new Changes(this.relation);
		}
		if (this.ready.size > 0) this.wake?.();
	}

	/** Tells that the columns of the table are different from now on. */
	reshaped(relation: TableObject): void {
		if (this.ready.size > 0) this.done.push(this.take());
		this.relation = relation;
		this.open = new Changes(relation);
		this.ready = new Changes(relation);
	}

	private take(): WatchedBatch {
		return { epoch: this.epoch, relation: this.relation, snapshot: false, changes: this.ready.take() };
	}

	/** The next batch. Null once the relation has been dropped or the watch has been stopped. */
	async next(): Promise<WatchedBatch | null> {
		for (;;) {
			const first = this.done.shift() ?? (this.ready.size > 0 ? this.take() : undefined);
			if (first !== undefined && (first.snapshot || first.changes.length > 0)) return first;
			if (first !== undefined) continue;
			if (this.ended) return null;
			await new Promise<void>((resolve) => {
				this.wake = resolve;
			});
			this.wake = null;
		}
	}

	stop(): void {
		if (this.ended) return;
		this.ended = true;
		this.db.watches.delete(this);
		const { cluster } = this.db;
		cluster.listeners.delete(this.listener);
		const outputs = cluster.jobs.get(this.relation.id)?.materialize?.outputs;
		const at = outputs?.findIndex((o) => o.op === this) ?? -1;
		if (at !== -1) outputs!.splice(at, 1);
		this.wake?.();
	}
}
