import type { Key, Row } from "../types/value.ts";
import { type Chunk, ChunkBuilder, DELETE, INSERT, UPDATE_DELETE, UPDATE_INSERT } from "./chunk.ts";

/**
 * Collects what changed in several groups of rows. A row can go from one group to another,
 * and those who read the changes may not know the groups, so all that goes away comes first.
 */
export class Difference {
	private readonly key: (row: Row) => Key;
	private readonly same: (a: Row, b: Row) => boolean;
	private readonly gone = new ChunkBuilder();
	private updates: [Row, Row][] = [];
	private fresh: Row[] = [];

	constructor(key: (row: Row) => Key, same: (a: Row, b: Row) => boolean) {
		this.key = key;
		this.same = same;
	}

	/** Takes in two versions of a group. */
	add(before: readonly Row[], after: readonly Row[]): void {
		if (before.length === 0) {
			for (const r of after) this.fresh.push(r);
			return;
		}
		const next = new Map(after.map((r) => [this.key(r), r]));
		for (const old of before) {
			const k = this.key(old);
			const now = next.get(k);
			if (now === undefined) this.gone.add(DELETE, old);
			else {
				next.delete(k);
				if (old !== now && !this.same(old, now)) this.updates.push([old, now]);
			}
		}
		for (const r of next.values()) this.fresh.push(r);
	}

	take(): Chunk {
		const { gone: out } = this;
		for (const [old, now] of this.updates) {
			out.add(UPDATE_DELETE, old);
			out.add(UPDATE_INSERT, now);
		}
		for (const r of this.fresh) out.add(INSERT, r);
		this.updates = [];
		this.fresh = [];
		return out.take();
	}
}
