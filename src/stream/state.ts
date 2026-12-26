import type { DataType } from "../types/data-type.ts";
import type { Row } from "../types/value.ts";

/**
 * Notes down the changes to one piece of state, so that a checkpoint can write them out.
 * The state itself lives in the operator, in whatever form suits it.
 */
export class StateLog {
	readonly types: readonly DataType[];
	/** Columns that tell the rows apart. */
	readonly key: readonly number[];
	/** Puts back a row that a checkpoint has saved. */
	readonly restore: (row: Row) => void;
	/** Null when nothing is written to disk. */
	private log: { rows: Row[]; live: boolean[] } | null = null;

	constructor(types: readonly DataType[], key: readonly number[], restore: (row: Row) => void) {
		this.types = types;
		this.key = key;
		this.restore = restore;
	}

	/** Starts taking notes. */
	open(): void {
		this.log ??= { rows: [], live: [] };
	}

	/** Whether it is necessary to build rows for the next checkpoint. */
	get recording(): boolean {
		return this.log !== null;
	}

	put(row: Row): void {
		if (this.log === null) return;
		this.log.rows.push(row);
		this.log.live.push(true);
	}

	delete(row: Row): void {
		if (this.log === null) return;
		this.log.rows.push(row);
		this.log.live.push(false);
	}

	/** Gives what is known here to the state that takes the place of this one. */
	copyTo(other: StateLog): void {
		for (const row of this.current?.() ?? []) {
			other.restore(row);
			other.put(row);
		}
	}

	/** Lists the rows of a small state that has to survive a change of its table. */
	current: (() => Iterable<Row>) | null = null;

	get pending(): number {
		return this.log?.rows.length ?? 0;
	}

	/** Changes since the last call, oldest first. */
	take(): { rows: Row[]; live: boolean[] } | null {
		const { log } = this;
		if (log === null || log.rows.length === 0) return null;
		this.log = { rows: [], live: [] };
		return log;
	}
}
