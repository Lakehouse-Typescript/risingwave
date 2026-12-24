import type { Key, Row } from "../types/value.ts";
import type { Compare } from "./btree.ts";

/**
 * Rows of which only the first one matters. Putting one in takes two or three comparisons on
 * average, where a tree needs as many as it is deep.
 */
export class Heap {
	private readonly compare: Compare;
	/** Tells a row apart from all others, by all of its values. */
	private readonly key: (row: Row) => Key;
	/** No row comes before the one at half its place. */
	private rows: Row[] = [];
	/** Rows that are gone, but still in the list. They are taken out when they come first. */
	private readonly gone = new Set<Key>();

	constructor(compare: Compare, key: (row: Row) => Key) {
		this.compare = compare;
		this.key = key;
	}

	get size(): number {
		return this.rows.length - this.gone.size;
	}

	add(row: Row): void {
		// It may be back before it was taken out.
		if (this.gone.size > 0 && this.gone.delete(this.key(row))) return;
		const { rows, compare } = this;
		let at = rows.length;
		rows.push(row);
		while (at > 0) {
			const up = (at - 1) >> 1;
			if (compare(rows[up]!, row) <= 0) break;
			rows[at] = rows[up]!;
			at = up;
		}
		rows[at] = row;
	}

	/** Takes out a row that is in it. */
	delete(row: Row): void {
		if (this.size === 0) return;
		this.gone.add(this.key(row));
		if (this.gone.size * 2 <= this.rows.length || this.gone.size < 64) return;
		this.rows = [...this];
		this.gone.clear();
		for (let i = (this.rows.length >> 1) - 1; i >= 0; i--) this.sink(this.rows[i]!, i);
	}

	/** The first row. */
	peek(): Row | undefined {
		while (this.gone.size > 0 && this.rows.length > 0 && this.gone.delete(this.key(this.rows[0]!))) this.pop();
		return this.rows[0];
	}

	/** Takes out the first row. */
	take(): Row | undefined {
		const row = this.peek();
		if (row !== undefined) this.pop();
		return row;
	}

	private pop(): void {
		const last = this.rows.pop()!;
		if (this.rows.length > 0) this.sink(last, 0);
	}

	/** Puts a row at a place or further down. */
	private sink(row: Row, from: number): void {
		const { rows, compare } = this;
		let at = from;
		for (;;) {
			let next = 2 * at + 1;
			if (next >= rows.length) break;
			if (next + 1 < rows.length && compare(rows[next + 1]!, rows[next]!) < 0) next++;
			if (compare(row, rows[next]!) <= 0) break;
			rows[at] = rows[next]!;
			at = next;
		}
		rows[at] = row;
	}

	/** All rows, in no order. */
	*[Symbol.iterator](): Generator<Row> {
		for (const row of this.rows) if (this.gone.size === 0 || !this.gone.has(this.key(row))) yield row;
	}
}
