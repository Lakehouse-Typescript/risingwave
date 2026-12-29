import type { ConflictMode, StoredRelation } from "../catalog/objects.ts";
import { BTree, type Snapshot } from "../storage/btree.ts";
import { opsOf, type Row, rowComparator, type SortKey, sameValues, type Value } from "../types/value.ts";
import { type Chunk, ChunkBuilder, DELETE, INSERT, type Op, UPDATE_DELETE, UPDATE_INSERT } from "./chunk.ts";
import { Operator } from "./operator.ts";
import { StateLog } from "./state.ts";

export interface ConflictOptions {
	readonly mode: ConflictMode;
	/** A row only replaces one whose version is not higher. */
	readonly versionColumns: readonly number[];
}

/** Holds the rows of a table, a materialized view or an index, and tells others what changed. */
export class Materialize extends Operator {
	readonly tree: BTree;
	/** The rows that queries see: those of the last finished epoch. */
	committed: Snapshot;
	private changed = false;
	private readonly same: (a: Row, b: Row) => boolean;
	private readonly compare: (a: Row, b: Row) => number;
	/** Null for a query result, whose changes are consistent already. */
	private readonly conflict: ConflictOptions | null;
	private readonly older: ((a: Row, b: Row) => boolean) | null;
	private readonly out = new ChunkBuilder();
	/** How far each column with a watermark has got, for those who start reading later. */
	readonly marks = new Map<number, Value>();
	/** Column whose watermark says which rows are gone. */
	private readonly ttl: number | null;
	/** The rows by age, to find those that are gone. */
	private readonly byAge: BTree | null;
	/** Compares a value of that column with its watermark. */
	private readonly age: (a: Value, b: Value) => number;
	/** The rows of each epoch, for a table that keeps rows for some time after they were written. */
	private readonly written: { time: number; rows: Row[] }[] | null;
	private readonly keepMs: number;
	/** Queries get to see changes this often. Zero for right away. */
	private readonly refreshMs: number;
	private refreshed = 0;

	constructor(
		relation: Pick<StoredRelation, "columns" | "key" | "ttlColumn" | "keepSeconds"> & { readonly refreshSeconds?: number },
		conflict: ConflictOptions | null,
	) {
		super("StreamMaterialize");
		const types = relation.columns.map((c) => c.type);
		this.compare = relation.key.length === 0 ? () => 0 : rowComparator(types, relation.key);
		this.tree = new BTree(this.compare);
		this.committed = this.tree.snapshot();
		this.same = sameValues(types);
		this.conflict = conflict;
		const ttl = relation.ttlColumn ?? null;
		this.ttl = ttl;
		this.byAge =
			ttl === null
				? null
				: new BTree(
						rowComparator(types, [
							{ column: ttl, desc: false, nullsFirst: true },
							...relation.key.filter((k: SortKey) => k.column !== ttl),
						]),
					);
		this.age = ttl === null ? () => 0 : opsOf(types[ttl]!).compare;
		this.keepMs = (relation.keepSeconds ?? 0) * 1000;
		this.written = this.keepMs === 0 ? null : [{ time: 0, rows: [] }];
		this.refreshMs = (relation.refreshSeconds ?? 0) * 1000;
		const versions = conflict?.versionColumns ?? [];
		this.older =
			versions.length === 0
				? null
				: (a, b) => {
						for (const c of versions) {
							const x = a[c]!;
							const y = b[c]!;
							// NULL is the lowest version.
							const order = x === null || y === null ? Number(x !== null) - Number(y !== null) : opsOf(types[c]!).compare(x, y);
							if (order !== 0) return order < 0;
						}
						return false;
					};
		this.states.push(
			new StateLog(
				types,
				relation.key.map((k) => k.column),
				(row) => {
					this.set(row);
					this.changed = true;
				},
			),
		);
	}

	/** True when rows go away as time passes, or when queries see changes later. */
	get timed(): boolean {
		return this.written !== null || this.refreshMs > 0;
	}

	private set(row: Row): Row | undefined {
		const old = this.tree.set(row);
		if (this.byAge !== null) {
			if (old !== undefined) this.byAge.delete(old);
			this.byAge.set(row);
		}
		this.written?.at(-1)?.rows.push(row);
		return old;
	}

	private remove(row: Row): Row | undefined {
		const old = this.tree.delete(row);
		if (old !== undefined) this.byAge?.delete(old);
		return old;
	}

	/** True for a row that is older than the watermark allows. */
	private expired(row: Row): boolean {
		if (this.ttl === null) return false;
		const mark = this.marks.get(this.ttl);
		if (mark === undefined || mark === null) return false;
		const v = row[this.ttl]!;
		return v === null || this.age(v, mark) < 0;
	}

	/** Forgets old rows. Those who read this relation are not told, and keep theirs. */
	private expire(): void {
		const { byAge, written } = this;
		const gone: Row[] = [];
		if (byAge !== null) {
			for (const run of byAge.snapshot().runs()) {
				let more = true;
				for (const row of run) {
					more = this.expired(row);
					if (!more) break;
					gone.push(row);
				}
				if (!more) break;
			}
		}
		if (written !== null) {
			const now = Date.now();
			const last = written.at(-1)!;
			last.time = now;
			if (last.rows.length > 0) written.push({ time: now, rows: [] });
			// A row that was written again since is another object.
			while (written.length > 1 && written[0]!.time <= now - this.keepMs)
				for (const row of written.shift()!.rows) if (this.tree.get(row) === row) gone.push(row);
		}
		for (const row of gone) {
			this.remove(row);
			this.states[0]!.delete(row);
		}
		if (gone.length > 0) this.changed = true;
	}

	/** Lets queries see what has changed. */
	commit(): boolean {
		if (this.byAge !== null || this.written !== null) this.expire();
		if (!this.changed) return false;
		if (this.refreshMs > 0) {
			const now = Date.now();
			if (now < this.refreshed + this.refreshMs) return false;
			this.refreshed = now;
		}
		this.changed = false;
		this.committed = this.tree.snapshot();
		return true;
	}

	/** Fills an empty table. */
	load(rows: Iterable<Row>, map: (row: Row) => Row): void {
		for (const old of rows) {
			const row = map(old);
			this.set(row);
			this.states[0]!.put(row);
		}
		this.changed = true;
	}

	push(chunk: Chunk): void {
		if (chunk.rows.length === 0) return;
		this.changed = true;
		if (this.conflict === null) this.apply(chunk);
		else this.resolve(chunk, this.conflict);
	}

	/** Changes of a query result. */
	private apply(chunk: Chunk): void {
		const { rows, ops } = chunk;
		const { tree, out } = this;
		const [state] = this.states;
		const listeners = this.outputs.length > 0;
		if (ops === null) {
			let clean = true;
			for (let i = 0; i < rows.length; i++) {
				const old = this.set(rows[i]!);
				state!.put(rows[i]!);
				if (old !== undefined && clean) {
					clean = false;
					if (listeners) for (let j = 0; j < i; j++) out.add(INSERT, rows[j]!);
				}
				if (!clean && listeners) this.replaced(old, rows[i]!);
			}
			this.emit(clean ? chunk : out.take());
			return;
		}
		for (let i = 0; i < rows.length; i++) {
			const row = rows[i]!;
			const op = ops[i]!;
			if (op > 0) {
				const old = this.set(row);
				state!.put(row);
				if (listeners) old === undefined ? out.add(op, row) : this.replaced(old, row);
				continue;
			}
			if (i + 1 < rows.length && ops[i + 1]! > 0 && this.compare(row, rows[i + 1]!) === 0) {
				const now = rows[++i]!;
				const old = this.set(now);
				state!.put(now);
				if (listeners) this.replaced(old, now);
				continue;
			}
			const old = tree.get(row);
			// The new version of a row can arrive before the old one goes away.
			if (old === undefined || (old !== row && !this.same(old, row))) continue;
			this.remove(row);
			state!.delete(old);
			if (listeners) out.add(op, old);
		}
		this.emit(out.take());
	}

	private replaced(old: Row | undefined, now: Row): void {
		if (old === undefined) {
			this.out.add(INSERT, now);
		} else if (!this.same(old, now)) {
			this.out.add(UPDATE_DELETE, old);
			this.out.add(UPDATE_INSERT, now);
		}
	}

	/** Check both keys against the state just before a connector moves a row. */
	canMove(before: Row, after: Row): boolean {
		const destination = this.tree.get(after);
		if (destination !== undefined && !this.expired(destination)) {
			if (this.conflict?.mode === "ignore" || this.older?.(after, destination)) return false;
		}
		const source = this.tree.get(before);
		return source === undefined || this.expired(source) || !this.older?.(after, source);
	}

	/** Changes that come from outside, where a key can be there already. */
	private resolve(chunk: Chunk, { mode }: ConflictOptions): void {
		const { tree, out, ttl } = this;
		const [state] = this.states;
		for (let i = 0; i < chunk.rows.length; i++) {
			let row = chunk.rows[i]!;
			const op: Op = chunk.op(i);
			if (op < 0) {
				// The new row of an update takes the place of the old one.
				const next = chunk.rows[i + 1];
				if (next !== undefined && chunk.op(i + 1) > 0 && mode !== "ignore" && this.older === null && this.compare(row, next) === 0)
					continue;
				const old = this.remove(row);
				if (old === undefined) continue;
				state!.delete(old);
				if (!this.expired(old)) out.add(DELETE, old);
				continue;
			}
			let old = tree.get(row);
			if (ttl !== null) {
				if (old !== undefined && this.expired(old)) old = undefined;
				if (this.expired(row)) {
					// A row that got too old by this change goes away.
					if (old !== undefined && mode !== "ignore") {
						this.remove(old);
						state!.delete(old);
						out.add(DELETE, old);
					}
					continue;
				}
			}
			if (old !== undefined) {
				if (mode === "ignore" || this.older?.(row, old)) continue;
				if (mode === "doUpdateIfNotNull") row = row.map((v, c) => v ?? old[c]!);
				if (this.same(old, row)) continue;
				// Together with the column for the age, the key says which row it is.
				const moved = ttl !== null && this.age(old[ttl]!, row[ttl]!) !== 0;
				out.add(moved ? DELETE : UPDATE_DELETE, old);
				out.add(moved ? INSERT : UPDATE_INSERT, row);
			} else {
				out.add(INSERT, row);
			}
			this.set(row);
			state!.put(row);
		}
		this.emit(out.take());
	}

	override watermark(column: number, value: Value): void {
		this.marks.set(column, value);
		this.emitWatermark(column, value);
	}
}
