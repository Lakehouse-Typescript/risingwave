import { RisingWaveError } from "../errors.ts";
import { evaluate } from "../expr/compile.ts";
import { type BoundExpr, FALSE, input, inputsOf, isVolatile, literal, mapInputs, sameExpr, some, substitute, TRUE } from "../expr/expr.ts";
import { decorrelate } from "./decorrelate.ts";
import {
	aggregate,
	conjunction,
	conjuncts,
	eachExpr,
	expand,
	filter,
	hop,
	inputsOfPlan,
	isSingleRow,
	type Join,
	join,
	limit,
	mapAggCall,
	mapExprs,
	over,
	type Plan,
	project,
	projectSet,
	share,
	sort,
	topN,
	transformUp,
	unionAll,
	values,
	withInputs,
} from "./plan.ts";

// ---- expressions ----

const isTrue = (e: BoundExpr) => e.kind === "literal" && e.value === true;
const isFalse = (e: BoundExpr) => e.kind === "literal" && e.value === false;

/** Computes the parts of an expression that are constant. A part that fails is left for run time. */
export function fold(e: BoundExpr): BoundExpr {
	switch (e.kind) {
		case "cast": {
			const arg = fold(e.arg);
			const out = arg === e.arg ? e : { ...e, arg };
			return arg.kind === "literal" ? tryEvaluate(out) : out;
		}
		case "lambda": {
			const body = fold(e.body);
			return body === e.body ? e : { ...e, body };
		}
		case "set": {
			const args = e.args.map(fold);
			return args.every((a, i) => a === e.args[i]) ? e : { ...e, args };
		}
		case "call": {
			const args = e.args.map(fold);
			const out = args.every((a, i) => a === e.args[i]) ? e : { ...e, args };
			switch (e.fn.name) {
				case "and": {
					const rest = args.filter((a) => !isTrue(a));
					if (rest.some(isFalse)) return FALSE;
					if (rest.length === 0) return TRUE;
					if (rest.length === 1) return rest[0]!;
					return rest.length === args.length ? out : { ...out, args: rest };
				}
				case "or": {
					const rest = args.filter((a) => !isFalse(a));
					if (rest.some(isTrue)) return TRUE;
					if (rest.length === 0) return FALSE;
					if (rest.length === 1) return rest[0]!;
					return rest.length === args.length ? out : { ...out, args: rest };
				}
				case "case": {
					// Branches before the first one that is always taken decide.
					const kept: BoundExpr[] = [];
					for (let i = 0; i < args.length; i += 2) {
						if (i === args.length - 1) {
							kept.push(args[i]!);
							break;
						}
						const when = args[i]!;
						if (when.kind === "literal" && when.value !== true) continue;
						if (isTrue(when)) {
							kept.push(args[i + 1]!);
							break;
						}
						kept.push(when, args[i + 1]!);
					}
					if (kept.length === 0) return literal(e.type, null);
					if (kept.length === 1) return kept[0]!;
					return kept.length === args.length ? out : { ...out, args: kept };
				}
				case "coalesce": {
					const kept = args.filter((a) => a.kind !== "literal" || a.value !== null);
					const sure = kept.findIndex((a) => a.kind === "literal");
					if (sure !== -1) kept.length = sure + 1;
					if (kept.length === 0) return literal(e.type, null);
					if (kept.length === 1) return kept[0]!;
					return kept.length === args.length ? out : { ...out, args: kept };
				}
				case "not": {
					const [a] = args;
					if (a!.kind === "call" && a!.fn.name === "not") return a!.args[0]!;
					break;
				}
			}
			if (e.fn.volatile || !args.every((a) => a.kind === "literal" || a.kind === "lambda")) return out;
			if (args.some((a) => a.kind === "lambda" && !closed(a))) return out;
			return tryEvaluate(out);
		}
		default:
			return e;
	}
}

const closed = (e: BoundExpr) =>
	!some(
		e,
		(x) =>
			x.kind === "input" || x.kind === "outer" || x.kind === "now" || x.kind === "param" || (x.kind === "call" && x.fn.volatile === true),
	);

function tryEvaluate(e: BoundExpr): BoundExpr {
	try {
		return literal(e.type, evaluate(e));
	} catch (error) {
		if (error instanceof RisingWaveError) return e;
		throw error;
	}
}

/** True when the expression cannot be TRUE for a row in which these columns are NULL. */
function rejectsNull(e: BoundExpr, columns: (i: number) => boolean): boolean {
	const isNull = (x: BoundExpr): boolean => {
		if (x.kind === "input") return columns(x.index);
		if (x.kind === "literal") return x.value === null;
		if (x.kind === "cast") return isNull(x.arg);
		return x.kind === "call" && x.fn.strict && x.fn.build === undefined && x.args.some(isNull);
	};
	if (e.kind === "call") {
		if (e.fn.name === "and") return e.args.some((a) => rejectsNull(a, columns));
		if (e.fn.name === "or") return e.args.every((a) => rejectsNull(a, columns));
		if (e.fn.name === "is_not_null" || e.fn.name === "is_true") return isNull(e.args[0]!);
	}
	return isNull(e);
}

// ---- predicates ----

/** Moves conditions as close to the tables as they can go. */
function pushDown(p: Plan, conditions: readonly BoundExpr[]): Plan {
	const conds = conditions.flatMap((c) => conjuncts(fold(c)));
	if (conds.some((c) => c.kind === "literal" && c.value !== true)) return values(p.schema, []);
	const stay = (list: readonly BoundExpr[], q: Plan) => filter(q, conjunction(dedupe(list)));
	const only = (c: BoundExpr, test: (i: number) => boolean) => !isVolatile(c) && [...inputsOf(c)].every(test);
	switch (p.kind) {
		case "filter":
			return pushDown(p.input, [...conjuncts(p.condition), ...conds]);
		case "project": {
			const movable = (c: BoundExpr) => !isVolatile(c) && [...inputsOf(c)].every((i) => !isVolatile(p.exprs[i]!));
			const down = conds.filter(movable).map((c) => substitute(c, p.exprs));
			return stay(
				conds.filter((c) => !movable(c)),
				project(
					pushDown(p.input, down),
					p.exprs.map(fold),
					p.schema.map((f) => f.name),
				),
			);
		}
		case "join":
			return pushJoin(p, conds);
		case "agg": {
			if (p.keys.length === 0) break;
			const key = (i: number) => i < p.keys.length;
			const down = conds.filter((c) => only(c, key)).map((c) => mapInputs(c, (i) => p.keys[i]!));
			return stay(
				conds.filter((c) => !only(c, key)),
				withInputs(p, [pushDown(p.input, down)]),
			);
		}
		case "union":
			if (conds.some(isVolatile)) break;
			return withInputs(
				p,
				p.inputs.map((x) => pushDown(x, conds)),
			);
		case "over":
		case "topN": {
			const keys = p.kind === "over" ? p.partitionBy : p.group;
			const down = conds.filter((c) => only(c, (i) => keys.includes(i)));
			return stay(
				conds.filter((c) => !down.includes(c)),
				withInputs(p, [pushDown(p.input, down)]),
			);
		}
		case "projectSet":
		case "hop":
		case "expand": {
			const width = p.input.schema.length;
			const down = p.kind === "projectSet" && p.ordinality ? [] : conds.filter((c) => only(c, (i) => i < width));
			return stay(
				conds.filter((c) => !down.includes(c)),
				withInputs(p, [pushDown(p.input, down)]),
			);
		}
		case "sort":
			return withInputs(p, [pushDown(p.input, conds)]);
	}
	return stay(
		conds,
		withInputs(
			p,
			inputsOfPlan(p).map((x) => (p.kind === "share" ? x : pushDown(x, []))),
		),
	);
}

function dedupe(list: readonly BoundExpr[]): BoundExpr[] {
	const out: BoundExpr[] = [];
	for (const c of list) if (!out.some((o) => sameExpr(o, c))) out.push(c);
	return out;
}

function pushJoin(p: Join, conds: readonly BoundExpr[]): Plan {
	const width = p.left.schema.length;
	const inLeft = (i: number) => i < width;
	const inRight = (i: number) => i >= width;
	const side = (c: BoundExpr): "left" | "right" | "both" | "none" => {
		if (isVolatile(c) && !some(c, (x) => x.kind === "now")) return "both";
		const used = [...inputsOf(c)];
		return used.length === 0 ? "none" : used.every(inLeft) ? "left" : used.every(inRight) ? "right" : "both";
	};
	let { type } = p;
	if (type === "left" && conds.some((c) => rejectsNull(c, inRight))) type = "inner";
	if (type === "right" && conds.some((c) => rejectsNull(c, inLeft))) type = "inner";
	if (type === "full") {
		const l = conds.some((c) => rejectsNull(c, inRight));
		const r = conds.some((c) => rejectsNull(c, inLeft));
		type = l && r ? "inner" : l ? "right" : r ? "left" : "full";
	}
	if (p.asOf || p.temporal) type = p.type;
	const on = conjuncts(fold(p.on));
	const left: BoundExpr[] = [];
	const right: BoundExpr[] = [];
	const both: BoundExpr[] = [];
	const above: BoundExpr[] = [];
	const down = (c: BoundExpr) => mapInputs(c, (i) => i - width);
	for (const c of on) {
		const s = side(c);
		if (s === "left" && (type === "inner" || type === "semi" || type === "right")) left.push(c);
		else if (s === "right" && type !== "right" && type !== "full" && !p.asOf && !p.temporal) right.push(down(c));
		else both.push(c);
	}
	for (const c of conds) {
		const s = side(c);
		if (s === "left" && type !== "right" && type !== "full") left.push(c);
		else if (s === "right" && (type === "inner" || type === "right") && !p.asOf && !p.temporal) right.push(down(c));
		else if (type === "inner" && !p.asOf && !p.temporal) both.push(c);
		else above.push(c);
	}
	return filter(join(type, pushDown(p.left, left), pushDown(p.right, right), conjunction(dedupe(both)), p), conjunction(above));
}

// ---- join order ----

/** Rearranges inner joins so that each one has a condition, where the query allows it. */
function orderJoins(p: Plan): Plan {
	if (p.kind !== "join" || p.type !== "inner" || p.asOf || p.temporal) return p;
	const leaves: { plan: Plan; at: number }[] = [];
	const conditions: BoundExpr[] = [];
	const collect = (x: Plan, at: number): void => {
		if (x.kind === "join" && x.type === "inner" && !x.asOf && !x.temporal) {
			collect(x.left, at);
			collect(x.right, at + x.left.schema.length);
			for (const c of conjuncts(x.on)) conditions.push(mapInputs(c, (i) => i + at));
		} else if (x.schema.length > 0 || x.kind !== "values") {
			leaves.push({ plan: x, at });
		} else leaves.push({ plan: x, at });
	};
	collect(p, 0);
	if (leaves.length < 3) return p;
	const owner = p.schema.map((_, i) => leaves.findIndex((l) => i >= l.at && i < l.at + l.plan.schema.length));
	const uses = conditions.map((c) => new Set([...inputsOf(c)].map((i) => owner[i]!)));
	const isEqual = (c: BoundExpr) => c.kind === "call" && (c.fn.name === "equal" || c.fn.name === "is_not_distinct_from");

	const order = [0];
	const placed = new Set(order);
	while (order.length < leaves.length) {
		const candidates = leaves.map((_, i) => i).filter((i) => !placed.has(i));
		const joined = (i: number, test: (c: BoundExpr) => boolean) =>
			conditions.some((c, k) => uses[k]!.has(i) && uses[k]!.size > 1 && test(c) && [...uses[k]!].every((u) => u === i || placed.has(u)));
		const next = candidates.find((i) => joined(i, isEqual)) ?? candidates.find((i) => joined(i, () => true)) ?? candidates[0]!;
		order.push(next);
		placed.add(next);
	}
	if (order.every((x, i) => x === i) && p.left.kind !== "join" && p.right.kind !== "join") return p;

	// Where each original column is in the new order.
	const place = new Array<number>(p.schema.length);
	let width = 0;
	let plan: Plan | null = null;
	const open = new Set(conditions.map((_, i) => i));
	const have = new Set<number>();
	for (const i of order) {
		const leaf = leaves[i]!;
		for (let c = 0; c < leaf.plan.schema.length; c++) place[leaf.at + c] = width + c;
		width += leaf.plan.schema.length;
		have.add(i);
		const ready = [...open].filter((k) => [...uses[k]!].every((u) => have.has(u)));
		for (const k of ready) open.delete(k);
		const on = conjunction(ready.map((k) => mapInputs(conditions[k]!, (c) => place[c]!)));
		plan = plan === null ? filter(leaf.plan, on) : join("inner", plan, leaf.plan, on);
	}
	if (place.every((x, i) => x === i)) return plan!;
	return project(
		plan!,
		p.schema.map((f, i) => input(place[i]!, f.type)),
		p.schema.map((f) => f.name),
	);
}

/** Only the topmost join of a chain is rearranged, since it takes the whole chain apart. */
function orderAll(p: Plan, inside = false, shared: Map<number, Plan> = new Map()): Plan {
	if (p.kind === "share") {
		let done = shared.get(p.id);
		if (done === undefined) {
			const from = orderAll(p.input, false, shared);
			done = from === p.input ? p : share(from);
			shared.set(p.id, done);
		}
		return done;
	}
	const inner = p.kind === "join" && p.type === "inner" && !p.asOf && !p.temporal;
	const next = withInputs(
		p,
		inputsOfPlan(p).map((x) => orderAll(x, inner, shared)),
	);
	return inner && !inside ? orderJoins(next) : next;
}

// ---- top-N ----

/** `row_number() ... <= 3` above a window function only needs the first rows of each partition. */
function rankFilter(p: Plan): Plan {
	if (p.kind !== "filter") return p;
	let below = p.input;
	let conds = conjuncts(p.condition);
	let outputs: readonly BoundExpr[] | null = null;
	const outer = p.input;
	if (below.kind === "project") {
		const { exprs } = below;
		if (exprs.some((e) => e.kind !== "input" && inputsOf(e).size > 0 && isVolatile(e))) return p;
		conds = conds.map((c) => substitute(c, exprs));
		outputs = exprs;
		below = below.input;
	}
	if (below.kind !== "over" || below.calls.length !== 1) return p;
	const [callOf] = below.calls;
	const { fn } = callOf!;
	if (fn !== "row_number" && fn !== "rank" && fn !== "dense_rank") return p;
	const rank = below.input.schema.length;
	let high: number | null = null;
	let low = 1;
	const rest: BoundExpr[] = [];
	for (const c of conds) {
		const bound = rankBound(c, rank);
		if (bound === null) {
			rest.push(c);
			continue;
		}
		if (bound.high !== undefined) high = Math.min(high ?? Number.POSITIVE_INFINITY, bound.high);
		if (bound.low !== undefined) low = Math.max(low, bound.low);
	}
	// Only the first rows by rank are cheap to keep up to date.
	if (high === null || fn === "dense_rank" || (fn === "rank" && low > 1)) return p;
	if (high < low) return values(p.schema, []);
	const used = outputs === null || rest.some((c) => inputsOf(c).has(rank)) || outputs.some((e) => inputsOf(e).has(rank));
	const top = topN(below.input, {
		group: below.partitionBy,
		orderBy: below.orderBy,
		limit: high - low + 1,
		offset: low - 1,
		withTies: fn === "rank",
		...(used ? { rank: fn } : {}),
	});
	const kept = filter(top, conjunction(rest));
	return outputs === null
		? kept
		: project(
				kept,
				outputs,
				outer.schema.map((f) => f.name),
			);
}

function rankBound(c: BoundExpr, rank: number): { low?: number; high?: number } | null {
	if (c.kind !== "call" || c.args.length !== 2) return null;
	const strip = (e: BoundExpr): BoundExpr => (e.kind === "cast" && e.type.isInteger() ? strip(e.arg) : e);
	let [l, r] = c.args.map(strip) as [BoundExpr, BoundExpr];
	let op = c.fn.name;
	if (r.kind === "input" && l.kind === "literal") {
		[l, r] = [r, l];
		op = op.startsWith("less") ? op.replace("less", "greater") : op.replace("greater", "less");
	}
	if (l.kind !== "input" || l.index !== rank || r.kind !== "literal" || r.value === null || !r.type.isInteger()) return null;
	const n = Number(r.value);
	switch (op) {
		case "equal":
			return { low: n, high: n };
		case "less_than":
			return { high: n - 1 };
		case "less_than_or_equal":
			return { high: n };
		case "greater_than":
			return { low: n + 1 };
		case "greater_than_or_equal":
			return { low: n };
		default:
			return null;
	}
}

// ---- small steps ----

function tidy(p: Plan): Plan {
	if (p.kind === "project") {
		const from = p.input;
		if (from.kind === "project" && canMerge(p.exprs, from.exprs)) {
			return tidy(
				project(
					from.input,
					p.exprs.map((e) => fold(substitute(e, from.exprs))),
					p.schema.map((f) => f.name),
				),
			);
		}
		if (
			from.kind === "values" &&
			from.rows.length === 1 &&
			from.schema.length === 0 &&
			p.exprs.every((e) => !some(e, (x) => x.kind === "outer"))
		) {
			return values(p.schema, [p.exprs.map(fold)]);
		}
		const same = from.schema.length === p.exprs.length && p.exprs.every((e, i) => e.kind === "input" && e.index === i);
		if (same && p.schema.every((f, i) => f.name === from.schema[i]!.name)) return from;
	}
	if (
		p.kind === "join" &&
		p.type === "inner" &&
		p.left.kind === "values" &&
		p.left.rows.length === 1 &&
		p.left.schema.length === 0 &&
		isTrue(p.on)
	)
		return p.right;
	if (
		p.kind === "join" &&
		p.type === "inner" &&
		p.right.kind === "values" &&
		p.right.rows.length === 1 &&
		p.right.schema.length === 0 &&
		isTrue(p.on)
	)
		return p.left;
	return p;
}

/** Merging projections must not compute something costly or random twice. */
function canMerge(outer: readonly BoundExpr[], inner: readonly BoundExpr[]): boolean {
	const count = new Map<number, number>();
	const visit = (e: BoundExpr): void => {
		if (e.kind === "input") count.set(e.index, (count.get(e.index) ?? 0) + 1);
		else if (e.kind === "call" || e.kind === "set") e.args.forEach(visit);
		else for (const i of inputsOf(e)) count.set(i, (count.get(i) ?? 0) + 1);
	};
	outer.forEach(visit);
	return inner.every((e, i) => {
		const n = count.get(i) ?? 0;
		return e.kind === "input" || e.kind === "literal" || (n <= 1 && (!isVolatile(e) || n === 1) && !some(e, (x) => x.kind === "now"));
	});
}

/** A shared part that only one parent reads need not be shared. */
function unshare(p: Plan): Plan {
	const uses = new Map<number, number>();
	const count = (x: Plan, seen: Set<number>): void => {
		if (x.kind === "share") {
			uses.set(x.id, (uses.get(x.id) ?? 0) + 1);
			if (seen.has(x.id)) return;
			seen.add(x.id);
		}
		for (const y of inputsOfPlan(x)) count(y, seen);
	};
	count(p, new Set());
	return transformUp(p, (x) => (x.kind === "share" && (uses.get(x.id) ?? 1) === 1 ? x.input : x));
}

// ---- columns ----

/** Removes columns that nothing reads. */
function pruneColumns(plan: Plan): Plan {
	const need = new Map<number, Set<number>>();
	const shares: Extract<Plan, { kind: "share" }>[] = [];
	const seen = new Set<number>();
	const order = (p: Plan): void => {
		if (p.kind === "share") {
			if (seen.has(p.id)) return;
			seen.add(p.id);
		}
		for (const x of inputsOfPlan(p)) order(x);
		if (p.kind === "share") shares.push(p);
	};
	order(plan);
	const visit = (p: Plan, wanted: ReadonlySet<number>): void => {
		if (p.kind === "share") {
			const all = need.get(p.id) ?? new Set();
			for (const c of wanted) all.add(c);
			need.set(p.id, all);
			return;
		}
		const wants = childNeeds(p, wanted);
		for (const [i, x] of inputsOfPlan(p).entries()) visit(x, wants[i]!);
	};
	const everything = new Set(plan.schema.map((_, i) => i));
	visit(plan, everything);
	for (const s of shares.reverse()) visit(s.input, need.get(s.id) ?? new Set());
	const done = new Map<number, Pruned>();
	const run = (p: Plan, wanted: ReadonlySet<number>): Pruned => {
		if (p.kind === "share") {
			let out = done.get(p.id);
			if (out === undefined) {
				const from = run(p.input, need.get(p.id)!);
				out = { plan: share(from.plan), place: from.place };
				done.set(p.id, out);
			}
			return out;
		}
		const wants = childNeeds(p, wanted);
		return rebuild(
			p,
			wanted,
			inputsOfPlan(p).map((x, i) => run(x, wants[i]!)),
		);
	};
	const { plan: out, place } = run(plan, everything);
	if (out.schema.length === plan.schema.length && plan.schema.every((_, i) => place(i) === i)) return out;
	return project(
		out,
		plan.schema.map((f, i) => input(place(i), f.type)),
		plan.schema.map((f) => f.name),
	);
}

interface Pruned {
	readonly plan: Plan;
	/** New position of an old column that was asked for. */
	readonly place: (i: number) => number;
}

const refs = (list: Iterable<BoundExpr>, into: Set<number> = new Set()): Set<number> => {
	for (const e of list) inputsOf(e, into);
	return into;
};

/** The input columns a node reads to give the wanted output columns. */
function childNeeds(p: Plan, wanted: ReadonlySet<number>): Set<number>[] {
	const below = (width: number, extra: Iterable<number> = []) => new Set([...[...wanted].filter((i) => i < width), ...extra]);
	switch (p.kind) {
		case "project":
			return [refs(p.exprs.filter((_, i) => wanted.has(i)))];
		case "filter":
			return [refs([p.condition], new Set(wanted))];
		case "join":
		case "apply": {
			const width = p.left.schema.length;
			const all = refs([p.on], new Set(wanted));
			return [new Set([...all].filter((i) => i < width)), new Set([...all].filter((i) => i >= width).map((i) => i - width))];
		}
		case "agg": {
			const k = p.keys.length;
			const out = new Set<number>(p.keys);
			for (const [i, a] of p.aggs.entries()) {
				if (!wanted.has(k + i)) continue;
				mapAggCall(a, (e) => {
					inputsOf(e, out);
					return e;
				});
			}
			return [out];
		}
		case "expand": {
			const width = p.input.schema.length;
			const out = below(width);
			for (const k of p.keys) out.add(k);
			return [out];
		}
		case "over": {
			const width = p.input.schema.length;
			const used = p.calls.filter((_, i) => wanted.has(width + i));
			const out = below(width, used.length > 0 ? [...p.partitionBy, ...p.orderBy.map((o) => o.column)] : []);
			return [
				refs(
					used.flatMap((c) => c.args),
					out,
				),
			];
		}
		case "topN":
			return [below(p.input.schema.length, [...p.group, ...p.orderBy.map((o) => o.column)])];
		case "sort":
			return [new Set([...wanted, ...p.orderBy.map((o) => o.column)])];
		case "union":
			return p.inputs.map(() => new Set(wanted));
		case "hop":
			return [below(p.input.schema.length, [p.time])];
		case "projectSet":
			return [
				refs(
					p.calls.flatMap((c) => c.args),
					below(p.input.schema.length),
				),
			];
		case "limit":
		case "maxOneRow":
			return [new Set(wanted)];
		case "watermark":
			return [refs([p.expr], new Set([...wanted, p.column]))];
		case "changelog":
		case "gapFill":
			return [new Set(p.input.schema.map((_, i) => i))];
		case "share":
			return [new Set(wanted)];
		default:
			return [];
	}
}

function rebuild(p: Plan, wanted: ReadonlySet<number>, from: readonly Pruned[]): Pruned {
	const identity = (i: number) => i;
	const [x, y] = from as [Pruned, Pruned];
	const move = (e: BoundExpr) => mapInputs(e, x.place);
	const keys = <T extends { column: number }>(list: readonly T[]) => list.map((o) => ({ ...o, column: x.place(o.column) }));
	/** For nodes that add columns behind those of their input. */
	const after = (plan: Plan, width: number, added: (i: number) => number = identity): Pruned => ({
		plan,
		place: (i) => (i < width ? x.place(i) : x.plan.schema.length + added(i - width)),
	});
	switch (p.kind) {
		case "scan":
		case "sourceScan": {
			const kept = p.columns.map((_, i) => i).filter((i) => wanted.has(i));
			if (kept.length === p.columns.length) return { plan: p, place: identity };
			const plan = { ...p, columns: kept.map((i) => p.columns[i]!), schema: kept.map((i) => p.schema[i]!) };
			return { plan, place: (i) => kept.indexOf(i) };
		}
		case "values": {
			const kept = p.schema.map((_, i) => i).filter((i) => wanted.has(i));
			if (kept.length === p.schema.length) return { plan: p, place: identity };
			return {
				plan: values(
					kept.map((i) => p.schema[i]!),
					p.rows.map((r) => kept.map((i) => r[i]!)),
				),
				place: (i) => kept.indexOf(i),
			};
		}
		case "project": {
			const kept = p.exprs.map((_, i) => i).filter((i) => wanted.has(i));
			return {
				plan: tidy(
					project(
						x.plan,
						kept.map((i) => move(p.exprs[i]!)),
						kept.map((i) => p.schema[i]!.name),
					),
				),
				place: (i) => kept.indexOf(i),
			};
		}
		case "filter":
			return { plan: filter(x.plan, move(p.condition)), place: x.place };
		case "join": {
			const width = p.left.schema.length;
			const place = (i: number) => (i < width ? x.place(i) : x.plan.schema.length + y.place(i - width));
			if (p.type === "inner" && !p.asOf && !p.temporal && !isTrue(p.on) && isSingleRow(p.right) && ![...wanted].some((i) => i >= width)) {
				// Only asks whether the condition holds, so the row itself is not needed.
				return { plan: join("semi", x.plan, y.plan, mapInputs(p.on, place)), place };
			}
			return { plan: join(p.type, x.plan, y.plan, mapInputs(p.on, place), p), place };
		}
		case "agg": {
			const k = p.keys.length;
			const kept = p.aggs.map((_, i) => i).filter((i) => wanted.has(k + i));
			const plan = aggregate(
				x.plan,
				p.keys.map(x.place),
				kept.map((i) => mapAggCall(p.aggs[i]!, move)),
				p.global,
			);
			return { plan, place: (i) => (i < k ? i : k + kept.indexOf(i - k)) };
		}
		case "expand": {
			const plan = expand(
				x.plan,
				p.sets.map((s) => s.map(x.place)),
			);
			const width = p.input.schema.length;
			return after(plan, width, (i) => (i < p.keys.length ? plan.keys.indexOf(x.place(p.keys[i]!)) : plan.keys.length));
		}
		case "over": {
			const width = p.input.schema.length;
			const kept = p.calls.map((_, i) => i).filter((i) => wanted.has(width + i));
			if (kept.length === 0) return x;
			const calls = kept.map((i) => ({ ...p.calls[i]!, args: p.calls[i]!.args.map(move) }));
			return after(over(x.plan, calls, p.partitionBy.map(x.place), keys(p.orderBy)), width, (i) => kept.indexOf(i));
		}
		case "topN":
			return after(topN(x.plan, { ...p, group: p.group.map(x.place), orderBy: keys(p.orderBy) }), p.input.schema.length);
		case "sort":
			return { plan: sort(x.plan, keys(p.orderBy)), place: x.place };
		case "limit":
			return { plan: limit(x.plan, p.limit, p.offset), place: x.place };
		case "maxOneRow":
			return { plan: { ...p, input: x.plan, schema: x.plan.schema }, place: x.place };
		case "union": {
			// The inputs have to agree on their columns.
			const kept = p.schema.map((_, i) => i).filter((i) => wanted.has(i));
			const parts = from.map((f) =>
				tidy(
					project(
						f.plan,
						kept.map((i) => input(f.place(i), p.schema[i]!.type)),
						kept.map((i) => p.schema[i]!.name),
					),
				),
			);
			return { plan: unionAll(parts), place: (i) => kept.indexOf(i) };
		}
		case "hop":
			return after(hop(x.plan, x.place(p.time), p.slide, p.size, p.offset), p.input.schema.length);
		case "projectSet":
			return after(
				projectSet(
					x.plan,
					p.calls.map((c) => ({ ...c, args: c.args.map(move) })),
					p.ordinality,
				),
				p.input.schema.length,
			);
		case "watermark":
			return { plan: { ...p, input: x.plan, column: x.place(p.column), expr: move(p.expr), schema: x.plan.schema }, place: x.place };
		case "changelog":
		case "gapFill":
			return {
				plan: withInputs(p, [
					project(
						x.plan,
						p.input.schema.map((f, i) => input(x.place(i), f.type)),
						p.input.schema.map((f) => f.name),
					),
				]),
				place: identity,
			};
		default:
			return { plan: p, place: identity };
	}
}

/** Makes a plan cheaper to run without changing its result. */
export function optimize(plan: Plan): Plan {
	let p = unshare(plan);
	p = decorrelate(p);
	p = unshare(p);
	p = pushAll(p);
	p = orderAll(p);
	p = pushAll(p);
	p = transformUp(p, rankFilter);
	p = pruneColumns(p);
	return transformUp(p, tidy);
}

/** Pushes conditions down in the plan and in every shared part. */
function pushAll(p: Plan): Plan {
	const done = new Map<number, Plan>();
	const inside = (x: Plan): Plan => {
		if (x.kind === "share") {
			let out = done.get(x.id);
			if (out === undefined) {
				const from = inside(pushDown(x.input, []));
				out = from === x.input ? x : share(from);
				done.set(x.id, out);
			}
			return out;
		}
		return withInputs(x, inputsOfPlan(x).map(inside));
	};
	return transformUp(inside(pushDown(p, [])), (x) => foldAll(tidy(x)));
}

function foldAll(p: Plan): Plan {
	let changed = false;
	eachExpr(p, (e) => {
		if (fold(e) !== e) changed = true;
	});
	return changed ? mapExprs(p, fold) : p;
}
