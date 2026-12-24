import { addTimestamptz } from "../expr/functions/datetime.ts";
import { DataType } from "../types/data-type.ts";
import type { Interval } from "../types/interval.ts";
import type { Row } from "../types/value.ts";
import { Chunk } from "./chunk.ts";
import { Operator, type StreamContext } from "./operator.ts";
import { StateLog } from "./state.ts";

const BATCH = 4096;

/** `generate_series(start, now(), step)`: a row for every step, as time passes. */
export class NowSeries extends Operator {
	private readonly ctx: StreamContext;
	private readonly step: Interval | null;
	private next: bigint | null;

	constructor(start: bigint | null, step: Interval | null, ctx: StreamContext) {
		super("StreamNow");
		this.ctx = ctx;
		this.next = start;
		this.step = step;
		this.states.push(
			new StateLog([DataType.int4, DataType.timestamptz], [0], (row) => {
				this.next = row[1] as bigint;
			}),
		);
	}

	push(): void {}

	override barrier(): void {
		const now = this.ctx.now.value as bigint;
		if (this.next === null || this.step === null || this.next > now) return;
		let rows: Row[] = [];
		while (this.next <= now) {
			rows.push([this.next]);
			this.next = addTimestamptz(this.next, this.step, this.ctx.zone);
			if (rows.length === BATCH) {
				this.emit(Chunk.inserts(rows));
				rows = [];
			}
		}
		this.emit(Chunk.inserts(rows));
		this.states[0]!.put([0, this.next]);
		this.emitWatermark(0, this.next);
	}
}
