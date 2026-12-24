import { addTimestamptz } from "../expr/functions/datetime.ts";
import type { GapFill } from "../plan/plan.ts";
import type { DataType } from "../types/data-type.ts";
import { addInterval } from "../types/datetime.ts";
import { Decimal } from "../types/decimal.ts";
import type { Interval } from "../types/interval.ts";
import { type Key, type Row, rowComparator, rowKey, type Value } from "../types/value.ts";

type Spec = Pick<GapFill, "time" | "partitionBy" | "fill"> & { readonly schema: readonly { readonly type: DataType }[] };

/** Change of a column from one filled row to the next. */
function stepOf(type: DataType, a: Value, b: Value, steps: number): ((v: Value) => Value) | null {
	if (a === null || b === null) return null;
	if (type.kind === "numeric") {
		const step = (b as Decimal).sub(a as Decimal).div(new Decimal(BigInt(steps), 0));
		return (v) => (v as Decimal).add(step);
	}
	if (type.kind === "int8") {
		const d = (b as bigint) - (a as bigint);
		const n = BigInt(steps);
		const step = d / n - (d % n < 0n ? 1n : 0n);
		return (v) => (v as bigint) + step;
	}
	const step = ((b as number) - (a as number)) / steps;
	if (type.kind === "float4") return (v) => Math.fround((v as number) + Math.fround(step));
	const whole = type.kind === "float8" ? step : Math.floor(step);
	return (v) => (v as number) + whole;
}

/** Prepares the rows that go between two neighbours in time. */
export function gapFiller(spec: Spec, interval: Interval, zone: string): (before: Row, after: Row) => Row[] {
	const zoned = spec.schema[spec.time]!.type.kind === "timestamptz";
	const next = (t: bigint) => (zoned ? addTimestamptz(t, interval, zone) : addInterval(t, interval));
	return (before, after) => {
		const from = before[spec.time] as bigint | null;
		const to = after[spec.time] as bigint | null;
		if (from === null || to === null) return [];
		const times: bigint[] = [];
		for (let t = next(from); t < to; t = next(t)) times.push(t);
		if (times.length === 0) return [];
		const template: Row = spec.schema.map(() => null);
		for (const c of spec.partitionBy) template[c] = before[c]!;
		const steps: [number, (v: Value) => Value][] = [];
		for (const { column, strategy } of spec.fill) {
			if (strategy === "locf") template[column] = before[column]!;
			if (strategy !== "interpolate") continue;
			const step = stepOf(spec.schema[column]!.type, before[column]!, after[column]!, times.length + 1);
			if (step === null) continue;
			template[column] = before[column]!;
			steps.push([column, step]);
		}
		const out: Row[] = [];
		for (const t of times) {
			for (const [column, step] of steps) template[column] = step(template[column]!);
			const row = [...template];
			row[spec.time] = t;
			out.push(row);
		}
		return out;
	};
}

export function fillGaps(p: GapFill, rows: readonly Row[], interval: Interval, zone: string): Row[] {
	const types = p.schema.map((f) => f.type);
	const key = rowKey(types, p.partitionBy);
	const compare = rowComparator(types, [{ column: p.time, desc: false, nullsFirst: false }]);
	const between = gapFiller(p, interval, zone);
	const groups = new Map<Key, Row[]>();
	for (const r of rows) {
		const k = key(r);
		const list = groups.get(k);
		if (list === undefined) groups.set(k, [r]);
		else list.push(r);
	}
	const out: Row[] = [];
	for (const list of groups.values()) {
		list.sort(compare);
		for (const [i, r] of list.entries()) {
			if (i > 0) out.push(...between(list[i - 1]!, r));
			out.push(r);
		}
	}
	return out;
}
