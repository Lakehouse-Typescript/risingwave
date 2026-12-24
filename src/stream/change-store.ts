import { DataType } from "../types/data-type.ts";
import type { Row } from "../types/value.ts";
import type { Chunk, Op } from "./chunk.ts";
import { Operator, type StreamContext } from "./operator.ts";
import { StateLog } from "./state.ts";

/** One change of a relation, with the time of the epoch it belongs to, in milliseconds. */
export interface Change {
	readonly op: Op;
	readonly row: Row;
	readonly time: number;
}

/** Keeps the changes of a relation for some time, for those who follow it. */
export class ChangeStore extends Operator {
	/** Changes in order. The first one has the number `first`. */
	private changes: Change[] = [];
	private first = 0;
	private readonly ctx: StreamContext;
	private readonly retentionMs: number;
	private readonly waiting = new Set<() => void>();
	/** Number of changes whose epoch is over. */
	private ready = 0;

	constructor(types: readonly DataType[], retentionSeconds: number, ctx: StreamContext) {
		super("StreamChangeLog");
		this.ctx = ctx;
		this.retentionMs = retentionSeconds * 1000;
		this.states.push(
			new StateLog([DataType.int8, DataType.int8, DataType.int2, ...types], [0], (row) => {
				const n = Number(row[0]);
				if (this.changes.length === 0) this.first = n;
				this.changes[n - this.first] = { time: Number(row[1]), op: row[2] as Op, row: row.slice(3) };
				this.ready = Math.max(this.ready, n + 1);
			}),
		);
	}

	push(chunk: Chunk): void {
		for (let i = 0; i < chunk.rows.length; i++) this.changes.push({ op: chunk.op(i), row: chunk.rows[i]!, time: 0 });
	}

	override barrier(): void {
		const time = Number((this.ctx.now.value as bigint) / 1000n);
		const end = this.first + this.changes.length;
		const [state] = this.states;
		for (let n = this.ready; n < end; n++) {
			const c = { ...this.changes[n - this.first]!, time };
			this.changes[n - this.first] = c;
			state!.put([BigInt(n), BigInt(time), c.op, ...c.row]);
		}
		let old = 0;
		while (old < this.changes.length && this.changes[old]!.time < time - this.retentionMs) old++;
		if (old > 0) {
			for (const [i, c] of this.changes.slice(0, old).entries()) state!.delete([BigInt(this.first + i), BigInt(c.time), c.op, ...c.row]);
			this.changes = this.changes.slice(old);
			this.first += old;
		}
		if (end === this.ready) return;
		this.ready = end;
		const waiting = [...this.waiting];
		this.waiting.clear();
		for (const wake of waiting) wake();
	}

	/** Number the next change will get. */
	get end(): number {
		return this.ready;
	}

	get begin(): number {
		return this.first;
	}

	/** Number of the first change at or after a time. */
	since(ms: number): number {
		const at = this.changes.findIndex((c, i) => this.first + i < this.ready && c.time >= ms);
		return at === -1 ? this.ready : this.first + at;
	}

	/** Changes from a number on. Undefined when they are not kept any more. */
	read(from: number, count: number): Change[] | undefined {
		if (from < this.first) return undefined;
		return this.changes.slice(from - this.first, Math.min(from + count, this.ready) - this.first);
	}

	/** Resolves when there are new changes, or when the signal says to stop. */
	wait(signal: AbortSignal): Promise<void> {
		return new Promise((resolve) => {
			const wake = () => {
				this.waiting.delete(wake);
				signal.removeEventListener("abort", wake);
				resolve();
			};
			if (signal.aborted) return resolve();
			this.waiting.add(wake);
			signal.addEventListener("abort", wake);
		});
	}
}
