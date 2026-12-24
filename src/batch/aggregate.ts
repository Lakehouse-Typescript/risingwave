import type { Accumulator } from "../expr/aggregates.ts";
import { compile, type EvalContext } from "../expr/compile.ts";
import type { AggCall, Evaluator } from "../expr/expr.ts";
import { compareNullable, type Key, opsOf, type Row, type Value } from "../types/value.ts";

/** Collects the rows of one group for one aggregate. */
export interface AggState {
	add(row: Row): void;
	value(): Value;
}

const NOTHING: Evaluator = () => null;

/** Prepares an aggregate with its DISTINCT, FILTER and ORDER BY. */
export function aggregateState(call: AggCall, ctx: EvalContext): () => AggState {
	const types = call.args.map((a) => a.type);
	const create = call.agg.create(types, call.direct, false);
	const [a = NOTHING, b = NOTHING] = call.args.map((e) => compile(e, ctx));
	const filter = call.filter === undefined ? null : compile(call.filter, ctx);
	const orders = call.orderBy.map((o) => ({ get: compile(o.expr, ctx), ops: opsOf(o.expr.type), desc: o.desc, nullsFirst: o.nullsFirst }));

	const plain = (acc: Accumulator): AggState => ({
		add: filter === null ? (row) => acc.add(a(row), b(row)) : (row) => filter(row) === true && acc.add(a(row), b(row)),
		value: () => acc.value(),
	});
	if (!call.distinct && orders.length === 0) return () => plain(create());

	const compare = (x: Row, y: Row): number => {
		for (const [i, o] of orders.entries()) {
			const p = x[i + 2]!;
			const q = y[i + 2]!;
			if (p === null || q === null) {
				if (p === q) continue;
				return (p === null) === o.nullsFirst ? -1 : 1;
			}
			const c = compareNullable(o.ops, p, q);
			if (c !== 0) return o.desc ? -c : c;
		}
		return 0;
	};
	const key = types.length === 0 ? () => null : opsOf(types[0]!).key;
	return () => {
		const seen = call.distinct ? new Set<Key>() : null;
		const rows: Row[] = [];
		return {
			add(row) {
				if (filter !== null && filter(row) !== true) return;
				const v = a(row);
				if (seen !== null) {
					const k = v === null ? null : key(v);
					if (seen.has(k)) return;
					seen.add(k);
				}
				rows.push([v, b(row), ...orders.map((o) => o.get(row))]);
			},
			value() {
				if (orders.length > 0) rows.sort(compare);
				const acc = create();
				for (const r of rows) acc.add(r[0]!, r[1]!);
				return acc.value();
			},
		};
	};
}
