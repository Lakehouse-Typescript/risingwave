import type { Row } from "../types/value.ts";

/** What happened to a row. The two parts of an update follow each other, the old row first. */
export type Op = typeof INSERT | typeof DELETE | typeof UPDATE_INSERT | typeof UPDATE_DELETE;
export const INSERT = 1;
export const DELETE = -1;
export const UPDATE_INSERT = 2;
export const UPDATE_DELETE = -2;

/** Changes to a set of rows, in the order they happened. */
export class Chunk {
	readonly rows: Row[];
	/** Null when every row was inserted. */
	readonly ops: Op[] | null;

	constructor(rows: Row[], ops: Op[] | null) {
		this.rows = rows;
		this.ops = ops;
	}

	static inserts(rows: Row[]): Chunk {
		return new Chunk(rows, null);
	}

	get length(): number {
		return this.rows.length;
	}

	op(i: number): Op {
		return this.ops === null ? INSERT : this.ops[i]!;
	}

	/** The same changes to other rows. */
	map(f: (row: Row) => Row): Chunk {
		return new Chunk(this.rows.map(f), this.ops);
	}
}

/** Collects changes. */
export class ChunkBuilder {
	rows: Row[] = [];
	ops: Op[] = [];
	private onlyInserts = true;

	add(op: Op, row: Row): void {
		this.rows.push(row);
		this.ops.push(op);
		if (op !== INSERT) this.onlyInserts = false;
	}

	get length(): number {
		return this.rows.length;
	}

	take(): Chunk {
		const chunk = new Chunk(this.rows, this.onlyInserts ? null : this.ops);
		this.rows = [];
		this.ops = [];
		this.onlyInserts = true;
		return chunk;
	}
}
