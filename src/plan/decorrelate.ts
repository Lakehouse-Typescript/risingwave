import { notSupported } from "../errors.ts";
import { aggregatesNamed, aggregateType } from "../expr/aggregates.ts";
import {
	type AggCall,
	type BoundExpr,
	children,
	input,
	inputs,
	literal,
	mapInputs,
	nullOf,
	type OuterRef,
	rewrite,
	some,
	substitute,
	TRUE,
} from "../expr/expr.ts";
import { call } from "../expr/infer.ts";
import { DataType } from "../types/data-type.ts";
import type { SortKey } from "../types/value.ts";
import {
	type Aggregation,
	type Apply,
	aggregate,
	conjunction,
	conjuncts,
	expand,
	type Field,
	filter,
	hop,
	join,
	mapAggCall,
	ONE_ROW,
	over,
	type Plan,
	planSome,
	project,
	projectSet,
	refersTo,
	share,
	topN,
	transformUp,
	unionAll,
} from "./plan.ts";

const zone = "UTC";
const isRefTo = (scope: number) => (e: BoundExpr) => e.kind === "outer" && e.scope === scope;
const mentions = (e: BoundExpr, scope: number) => some(e, isRefTo(scope));

/** Turns every Apply into joins, so that a subquery does not run once per row. */
export function decorrelate(plan: Plan): Plan {
	return transformUp(plan, (p) => (p.kind === "apply" ? unnest(p) : p));
}

function unnest(a: Apply): Plan {
	const { left, right, scope } = a;
	const width = left.schema.length;
	if (!refersTo(right, scope)) return join(a.type, left, right, a.on);

	const simple = a.type === "left" && hasMaxOneRow(right) ? null : pull(right, scope);
	if (simple !== null) return joinPulled(a, simple);

	// Steps that only work on the row at hand run right on the rows of the left side.
	if (a.type === "inner" && isRowWise(right)) {
		const on = conjuncts(a.on);
		const plan = new Pusher(
			scope,
			left.schema.map((_, i) => i),
			left.schema,
			() => left,
		).push(right);
		return filter(plan, conjunction(on));
	}

	const columns = outerColumns(right, scope);
	const fields = columns.map((c) => left.schema[c]!);
	const shared = share(left);
	let distinct: Plan | null = null;
	const pusher = new Pusher(scope, columns, fields, () => {
		distinct ??= share(
			aggregate(
				project(
					shared,
					columns.map((c) => input(c, left.schema[c]!.type)),
				),
				columns.map((_, i) => i),
				[],
				false,
			),
		);
		return distinct;
	});
	const k = columns.length;

	// A subquery that is one aggregate over everything gives a row even when nothing matches.
	const top = a.type === "left" || a.type === "inner" ? globalAggregate(right) : null;
	if (top !== null && !top.outputs.some((e) => mentions(e, scope))) {
		const groups = pusher.aggregation({ ...top.agg, global: false });
		const base = distinct === null ? left : shared;
		const joined = join("left", base, groups, sameKeys(columns, fields, width));
		const values = withDefaults(top.agg, width + k);
		const outputs = top.outputs.map((e) => substitute(e, values));
		const plan = project(joined, [...inputs(left.schema), ...outputs], names(left, right));
		return a.type === "inner" ? filter(plan, a.on) : plan;
	}

	const pushed = pusher.push(right);
	const base = distinct === null ? left : shared;
	const on = conjunction([...conjuncts(sameKeys(columns, fields, width)), ...conjuncts(mapInputs(a.on, (i) => (i < width ? i : i + k)))]);
	const joined = join(a.type, base, pushed, on);
	if (a.type === "semi" || a.type === "anti") return joined;
	return project(joined, [...inputs(left.schema), ...inputs(right.schema, width + k)], names(left, right));
}

const names = (l: Plan, r: Plan) => [...l.schema, ...r.schema].map((f) => f.name);

function sameKeys(columns: readonly number[], fields: readonly Field[], width: number): BoundExpr {
	return conjunction(
		columns.map((c, i) => call("is_not_distinct_from", [input(c, fields[i]!.type), input(width + i, fields[i]!.type)], zone)),
	);
}

function outerColumns(p: Plan, scope: number): number[] {
	const found = new Set<number>();
	planSome(p, (e) => {
		if (e.kind === "outer" && e.scope === scope) found.add(e.index);
		return false;
	});
	return [...found].sort((x, y) => x - y);
}

function hasMaxOneRow(p: Plan): boolean {
	return p.kind === "maxOneRow" || ((p.kind === "project" || p.kind === "filter") && hasMaxOneRow(p.input));
}

/** Only steps that look at one row at a time, on top of the row of a SELECT without FROM. */
function isRowWise(p: Plan): boolean {
	if (p.kind === "values") return p === ONE_ROW || (p.schema.length === 0 && p.rows.length === 1);
	return (
		(p.kind === "project" || p.kind === "filter" || p.kind === "projectSet") &&
		!(p.kind === "projectSet" && p.ordinality && p.input.kind !== "values") &&
		isRowWise(p.input)
	);
}

/** Finds an aggregate without GROUP BY under projections. */
function globalAggregate(p: Plan): { agg: Aggregation; outputs: BoundExpr[] } | null {
	if (p.kind === "agg") return p.global ? { agg: p, outputs: inputs(p.schema) } : null;
	if (p.kind !== "project") return null;
	const inner = globalAggregate(p.input);
	return inner === null ? null : { agg: inner.agg, outputs: p.exprs.map((e) => substitute(e, inner.outputs)) };
}

/** Values of aggregates after an outer join: NULL stands for no input, for which some have a value. */
function withDefaults(agg: Aggregation, at: number): BoundExpr[] {
	return agg.aggs.map((a, i) => {
		const value = input(at + i, a.type);
		const empty = a.agg
			.create(
				a.args.map((x) => x.type),
				a.direct,
				false,
			)()
			.value();
		return empty === null ? value : call("coalesce", [value, literal(a.type, empty)], zone);
	});
}

interface Pulled {
	readonly plan: Plan;
	/** Over the columns of `plan`, and outer references. */
	readonly conditions: readonly BoundExpr[];
	readonly outputs: readonly BoundExpr[];
}

/** Moves the conditions that use outer columns to the top, when nothing in between minds. */
function pull(p: Plan, scope: number): Pulled | null {
	if (!refersTo(p, scope)) return { plan: p, conditions: [], outputs: inputs(p.schema) };
	switch (p.kind) {
		case "filter": {
			const below = pull(p.input, scope);
			if (below === null) return null;
			const all = conjuncts(p.condition).map((c) => substitute(c, below.outputs));
			const free = all.filter((c) => !mentions(c, scope));
			return {
				plan: filter(below.plan, conjunction(free)),
				conditions: [...below.conditions, ...all.filter((c) => mentions(c, scope))],
				outputs: below.outputs,
			};
		}
		case "project": {
			const below = pull(p.input, scope);
			return below === null ? null : { ...below, outputs: p.exprs.map((e) => substitute(e, below.outputs)) };
		}
		case "join": {
			if (p.asOf || p.temporal || (p.type !== "inner" && p.type !== "left" && p.type !== "semi" && p.type !== "anti")) return null;
			const l = pull(p.left, scope);
			const r =
				p.type === "inner"
					? pull(p.right, scope)
					: refersTo(p.right, scope)
						? null
						: { plan: p.right, conditions: [], outputs: inputs(p.right.schema) };
			if (l === null || r === null) return null;
			const width = l.plan.schema.length;
			const shifted = r.outputs.map((e) => mapInputs(e, (i) => i + width));
			const on = conjuncts(p.on).map((c) => substitute(c, [...l.outputs, ...shifted]));
			if (p.type !== "inner" && on.some((c) => mentions(c, scope))) return null;
			const free = on.filter((c) => !mentions(c, scope));
			return {
				plan: join(p.type, l.plan, r.plan, conjunction(free)),
				conditions: [...l.conditions, ...r.conditions.map((c) => mapInputs(c, (i) => i + width)), ...on.filter((c) => mentions(c, scope))],
				outputs: p.type === "inner" || p.type === "left" ? [...l.outputs, ...shifted] : l.outputs,
			};
		}
		default:
			return null;
	}
}

function joinPulled(a: Apply, pulled: Pulled): Plan {
	const { left } = a;
	const width = left.schema.length;
	const local = (e: BoundExpr) =>
		rewrite(e, (x) => {
			if (x.kind === "input") return input(x.index + width, x.type);
			if (x.kind === "outer" && x.scope === a.scope) return input(x.index, x.type);
			return undefined;
		});
	let { plan } = pulled;
	const plainOutputs = pulled.outputs.every((e) => e.kind === "input");
	let outputs = pulled.outputs.map(local);
	const on = conjunction([...conjuncts(substitute(a.on, [...inputs(left.schema), ...outputs])), ...pulled.conditions.map(local)]);
	if (a.type === "left" && !plainOutputs) {
		// A constant would survive the outer join, so a marker tells whether there was a match.
		const marker = width + plan.schema.length;
		plan = project(plan, [...inputs(plan.schema), TRUE]);
		const matched = call("is_not_null", [input(marker, DataType.boolean)], zone);
		outputs = outputs.map((e) => (e.kind === "input" && e.index >= width ? e : call("case", [matched, e, nullOf(e.type)], zone)));
	}
	const joined = join(a.type, left, plan, on);
	if (a.type === "semi" || a.type === "anti") return joined;
	return project(joined, [...inputs(left.schema), ...outputs], names(left, a.right));
}

/**
 * Computes a correlated plan for all values of the outer columns at once.
 * Results start with those columns.
 */
class Pusher {
	readonly scope: number;
	/** Outer columns that the plan uses. */
	readonly columns: readonly number[];
	readonly fields: readonly Field[];
	/** The values the outer columns take. */
	readonly domain: () => Plan;
	readonly k: number;

	constructor(scope: number, columns: readonly number[], fields: readonly Field[], domain: () => Plan) {
		this.scope = scope;
		this.columns = columns;
		this.fields = fields;
		this.domain = domain;
		this.k = columns.length;
	}

	/** Moves an expression behind the outer columns, and reads those instead of outer references. */
	private readonly shift = (e: BoundExpr): BoundExpr =>
		rewrite(e, (x) => {
			if (x.kind === "input") return input(x.index + this.k, x.type);
			if (x.kind === "outer" && x.scope === this.scope) return input(this.columns.indexOf(x.index), x.type);
			return undefined;
		});

	private get own(): number[] {
		return this.columns.map((_, i) => i);
	}

	private readonly keys = (list: readonly SortKey[]) => list.map((s) => ({ ...s, column: s.column + this.k }));

	private readonly at = (list: readonly number[]) => [...this.own, ...list.map((c) => c + this.k)];

	private refers(p: Plan): boolean {
		return refersTo(p, this.scope);
	}

	push(p: Plan): Plan {
		const { k } = this;
		if (!this.refers(p)) {
			if (p.kind === "values" && p.schema.length === 0 && p.rows.length === 1) return this.domain();
			return join("inner", this.domain(), p, TRUE);
		}
		switch (p.kind) {
			case "filter":
				return this.covered(p.input, p.condition) ?? filter(this.push(p.input), this.shift(p.condition));
			case "project": {
				const from = this.push(p.input);
				return project(
					from,
					[...inputs(this.fields), ...p.exprs.map(this.shift)],
					[...this.fields.map((f) => f.name), ...p.schema.map((f) => f.name)],
				);
			}
			case "agg":
				return this.aggregation(p);
			case "expand": {
				const from = this.push(p.input);
				return expand(
					from,
					p.sets.map((s) => s.map((c) => c + k)),
				);
			}
			case "join":
				return this.join(p);
			case "union":
				return unionAll(p.inputs.map((x) => this.push(x)));
			case "topN":
				return topN(this.push(p.input), { ...p, group: this.at(p.group), orderBy: this.keys(p.orderBy) });
			case "limit":
				return topN(this.push(p.input), { group: this.own, orderBy: [], limit: p.limit, offset: p.offset, withTies: false });
			case "sort":
			case "share":
				return this.push(p.input);
			case "over": {
				const calls = p.calls.map((c) => ({ ...c, args: c.args.map(this.shift) }));
				return over(this.push(p.input), calls, this.at(p.partitionBy), this.keys(p.orderBy));
			}
			case "projectSet":
				if (p.ordinality && p.input.kind !== "values") throw notSupported("WITH ORDINALITY in this correlated subquery");
				return projectSet(
					this.push(p.input),
					p.calls.map((c) => ({ ...c, args: c.args.map(this.shift) })),
					p.ordinality,
				);
			case "hop":
				return hop(this.push(p.input), p.time + k, p.slide, p.size, p.offset);
			case "values":
				return unionAll(
					p.rows.map((r) =>
						project(
							this.domain(),
							[...inputs(this.fields), ...r.map(this.shift)],
							[...this.fields, ...p.schema].map((f) => f.name),
						),
					),
				);
			case "maxOneRow": {
				const from = this.push(p.input);
				const single = aggregatesNamed("single_value")[0]!;
				const aggs = p.schema.map(
					(f, i): AggCall => ({
						kind: "agg",
						type: aggregateType(single, [f.type]),
						agg: single,
						args: [input(k + i, f.type)],
						distinct: false,
						orderBy: [],
						direct: [],
					}),
				);
				return aggregate(from, this.own, aggs, false);
			}
			default:
				throw notSupported(`a correlated subquery with ${p.kind}`);
		}
	}

	aggregation(p: Aggregation): Plan {
		const from = this.push(p.input);
		const groups = aggregate(
			from,
			this.at(p.keys),
			p.aggs.map((a) => mapAggCall(a, this.shift)),
			false,
		);
		if (!p.global) return groups;
		// Every value of the outer columns has a row, also when nothing matches it.
		const { k } = this;
		const joined = join("left", this.domain(), groups, sameKeys(this.own, this.fields, k));
		return project(
			joined,
			[...inputs(this.fields), ...withDefaults(p, 2 * k)],
			[...this.fields, ...p.schema].map((f) => f.name),
		);
	}

	private join(p: Extract<Plan, { kind: "join" }>): Plan {
		const { k } = this;
		const l = this.refers(p.left);
		const r = this.refers(p.right);
		const width = p.left.schema.length;
		const on = some(p.on, isRefTo(this.scope));
		if (p.type === "full" || p.asOf || p.temporal) throw notSupported("this kind of join in a correlated subquery");
		const outer = p.type === "right";
		if (!r && !outer) return join(p.type, this.push(p.left), p.right, this.shift(p.on));
		if (!l && !on && (p.type === "inner" || outer)) {
			// Only the right side depends on the outer row.
			const right = this.push(p.right);
			const cond = mapInputs(p.on, (i) => (i < width ? i : i + k));
			const joined = join(p.type, p.left, right, cond);
			return project(
				joined,
				[...inputs(this.fields, width), ...inputs(p.left.schema), ...inputs(p.right.schema, width + k)],
				[...this.fields, ...p.schema].map((f) => f.name),
			);
		}
		const left = this.push(p.left);
		const right = this.push(p.right);
		const cond = rewrite(p.on, (x) => {
			if (x.kind === "input") return input(x.index < width ? x.index + k : x.index + 2 * k, x.type);
			if (x.kind === "outer" && x.scope === this.scope) return input(this.columns.indexOf(x.index) + (outer ? k + width : 0), x.type);
			return undefined;
		});
		const joined = join(p.type, left, right, conjunction([...conjuncts(sameKeys(this.own, this.fields, k + width)), ...conjuncts(cond)]));
		if (p.type === "semi" || p.type === "anti") return joined;
		return project(
			joined,
			[...inputs(this.fields, outer ? k + width : 0), ...inputs(p.left.schema, k), ...inputs(p.right.schema, 2 * k + width)],
			[...this.fields, ...p.schema].map((f) => f.name),
		);
	}

	/**
	 * When a filter sets every outer column equal to something of the row, the outer columns
	 * can be read off the row, and their values need not be joined in.
	 */
	private covered(from: Plan, condition: BoundExpr): Plan | null {
		if (this.refers(from)) return null;
		const found = new Map<number, BoundExpr>();
		const rest: BoundExpr[] = [];
		for (const c of conjuncts(condition)) {
			const equal = c.kind === "call" && c.fn.name === "equal" ? children(c) : null;
			const side = equal?.findIndex((x, i) => x.kind === "outer" && x.scope === this.scope && !mentions(equal[1 - i]!, this.scope)) ?? -1;
			const ref = side === -1 ? null : (equal![side] as OuterRef);
			const other = side === -1 ? null : equal![1 - side]!;
			if (ref !== null && !found.has(ref.index) && other!.type.equals(ref.type)) found.set(ref.index, other!);
			else rest.push(c);
		}
		if (!this.columns.every((c) => found.has(c))) return null;
		const known = (e: BoundExpr) => rewrite(e, (x) => (x.kind === "outer" && x.scope === this.scope ? found.get(x.index) : undefined));
		const present = this.columns.map((c) => call("is_not_null", [found.get(c)!], zone));
		const kept = filter(from, conjunction([...present, ...rest.map(known)]));
		return project(
			kept,
			[...this.columns.map((c) => found.get(c)!), ...inputs(from.schema)],
			[...this.fields, ...from.schema].map((f) => f.name),
		);
	}
}
