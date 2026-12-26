import type { EvalContext } from "../expr/compile.ts";
import type { Value } from "../types/value.ts";
import type { Chunk } from "./chunk.ts";
import type { StateLog } from "./state.ts";

export interface StreamContext extends EvalContext {
	readonly lenient: true;
	readonly onWatermarkDrop?: (reason: "late" | "null", count: number) => void;
	readonly zone: string;
}

/**
 * One step of a running query. Changes are pushed in as they come. At the end of an epoch
 * `barrier` is called on all operators, each one after those it reads from, so that an
 * operator knows it has seen everything of the epoch and can pass on what it held back.
 */
export abstract class Operator {
	/** Shown by EXPLAIN. */
	readonly name: string;
	details = "";
	readonly inputs: Operator[] = [];
	readonly outputs: { readonly op: Operator; readonly port: number }[] = [];
	readonly states: StateLog[] = [];
	/** Rows passed on so far, for EXPLAIN ANALYZE. */
	emitted = 0;

	constructor(name: string) {
		this.name = name;
	}

	/** Makes this operator read from others, one per port. */
	from(...inputs: Operator[]): this {
		for (const input of inputs) {
			input.outputs.push({ op: this, port: this.inputs.length });
			this.inputs.push(input);
		}
		return this;
	}

	abstract push(chunk: Chunk, port: number): void;

	/** Ends an epoch. */
	barrier(): void {}

	/** No later row has a value below this in the column. Arrives before `barrier`. */
	watermark(_column: number, _value: Value, _port: number): void {}

	protected emit(chunk: Chunk): void {
		if (chunk.rows.length === 0) return;
		this.emitted += chunk.rows.length;
		for (const o of this.outputs) o.op.push(chunk, o.port);
	}

	protected emitWatermark(column: number, value: Value): void {
		for (const o of this.outputs) o.op.watermark(column, value, o.port);
	}
}
