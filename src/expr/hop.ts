import { invalidParam } from "../errors.ts";
import type { DataType } from "../types/data-type.ts";
import { floorDiv } from "../types/datetime.ts";
import type { Interval } from "../types/interval.ts";
import { dateToTimestamp, type Value } from "../types/value.ts";
import { tumbleStart, windowUsecs } from "./functions/datetime.ts";

/** Start and end of every hopping window a time falls into, earliest first. */
export function hopWindows(type: DataType, slide: Interval, size: Interval, offset: Interval): (time: Value) => [Value, Value][] {
	const step = windowUsecs(slide);
	const width = windowUsecs(size);
	if (width % step !== 0n) throw invalidParam("window", `window_size ${String(size)} cannot be divided by window_slide ${String(slide)}`);
	const count = Number(width / step);
	// Timestamps count nanoseconds; those with a time zone count microseconds.
	const unit = type.kind === "timestamptz" ? 1n : 1000n;
	return (time) => {
		const usecs =
			type.kind === "timestamptz"
				? (time as bigint)
				: type.kind === "date"
					? dateToTimestamp(time as number) / 1000n
					: floorDiv(time as bigint, 1000n);
		const last = tumbleStart(usecs, slide, offset);
		const out: [Value, Value][] = [];
		for (let i = count - 1; i >= 0; i--) {
			const start = last - BigInt(i) * step;
			out.push([start * unit, (start + width) * unit]);
		}
		return out;
	};
}
