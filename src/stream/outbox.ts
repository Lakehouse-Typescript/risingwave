import { DataType } from "../types/data-type.ts";
import type { Row, Value } from "../types/value.ts";
import type { Chunk, Op } from "./chunk.ts";
import { Operator } from "./operator.ts";
import { StateLog } from "./state.ts";

export interface OutboxEpoch {
	/** Number of the first change. */
	readonly first: bigint;
	readonly epoch: bigint;
	readonly rows: Row[];
	readonly ops: Op[];
}

/**
 * Keeps the changes of each epoch until a sink has confirmed them. They are part of the
 * state, so what a crash has kept from being delivered is delivered after it.
 */
export class Outbox extends Operator {
	private readonly now: { readonly value: Value };
	private rows: Row[] = [];
	private ops: Op[] = [];
	private next = 0n;
	/** Epochs that are complete, oldest first. */
	readonly waiting: OutboxEpoch[] = [];
	/** Called when an epoch is complete that has changes. */
	onEpoch: () => void = () => {};

	constructor(types: readonly DataType[], now: { readonly value: Value }) {
		super("StreamSink");
		this.now = now;
		this.states.push(
			new StateLog([DataType.int8, DataType.int8, DataType.int2, ...types], [0], (row) => {
				const [id, epoch, op, ...rest] = row;
				let last = this.waiting.at(-1);
				if (last?.epoch !== epoch) this.waiting.push((last = { first: id as bigint, epoch: epoch as bigint, rows: [], ops: [] }));
				this.next = (id as bigint) + 1n;
				last!.rows.push(rest);
				last!.ops.push(op as Op);
			}),
		);
	}

	push(chunk: Chunk): void {
		for (let i = 0; i < chunk.rows.length; i++) {
			this.rows.push(chunk.rows[i]!);
			this.ops.push(chunk.op(i));
		}
	}

	override barrier(): void {
		const { rows, ops } = this;
		if (rows.length === 0) return;
		const epoch = this.now.value as bigint;
		const [state] = this.states;
		const last = this.waiting.at(-1);
		const first = this.next;
		for (const [i, row] of rows.entries()) state!.put([this.next++, epoch, ops[i]!, ...row]);
		// While a sink loads, what it loads comes in parts.
		if (last?.epoch === epoch) {
			for (const [i, row] of rows.entries()) {
				last.rows.push(row);
				last.ops.push(ops[i]!);
			}
		} else this.waiting.push({ first, epoch, rows, ops });
		this.rows = [];
		this.ops = [];
		this.onEpoch();
	}

	/** Takes over what another outbox still has to deliver. */
	adopt(from: Outbox, map: (row: Row) => Row): void {
		const [state] = this.states;
		for (const { epoch, rows, ops } of from.waiting) {
			const first = this.next;
			const mapped = rows.map(map);
			for (const [i, row] of mapped.entries()) state!.put([this.next++, epoch, ops[i]!, ...row]);
			this.waiting.push({ first, epoch, rows: mapped, ops });
		}
	}

	/** Forgets the oldest epoch, which has been delivered. */
	confirm(): void {
		const done = this.waiting.shift()!;
		const [state] = this.states;
		for (const [i, row] of done.rows.entries()) state!.delete([done.first + BigInt(i), done.epoch, done.ops[i]!, ...row]);
	}
}
