import type { SourceObject, StoredRelation, SystemTable } from "../catalog/objects.ts";
import {
	type AggCall,
	type BoundExpr,
	isVolatile,
	type OrderExpr,
	type OuterRef,
	rewrite,
	type SetCall,
	some,
	TRUE,
	type WindowCall,
} from "../expr/expr.ts";
import { theFunction } from "../expr/registry.ts";
import { DataType } from "../types/data-type.ts";
import type { Row, SortKey } from "../types/value.ts";

export interface Field {
	readonly name: string;
	readonly type: DataType;
}

/** One side of a join that can be looked up by key, instead of reading all of it. */
export interface Lookup {
	readonly side: "left" | "right";
	/** That side. Its scan gets a range for the keys that are looked up. */
	readonly plan: Plan;
	readonly scan: Scan;
	/** Which of the join's equal pairs give the first key columns. */
	readonly keys: readonly number[];
}

export type JoinKind = "inner" | "left" | "right" | "full" | "semi" | "anti";

interface Node {
	readonly schema: readonly Field[];
}

/** Reads a table, a materialized view or an index. */
export interface Scan extends Node {
	readonly kind: "scan";
	readonly table: StoredRelation;
	/** Columns of the table to read, in output order. */
	readonly columns: readonly number[];
	/** Name of the relation in the query, for EXPLAIN. */
	readonly label: string;
	/** Range of the stored key, for a batch scan. Found by the optimizer. */
	readonly range?: ScanRange;
	/** Reads from the end of the key to its start. */
	readonly reverse?: boolean;
	/** Reads old data: milliseconds since the Unix epoch. */
	readonly asOf?: number;
	/** `FOR SYSTEM_TIME AS OF PROCTIME()`: the lookup side of a temporal join. */
	readonly temporal?: boolean;
}

export interface ScanBound {
	readonly value: BoundExpr;
	readonly inclusive: boolean;
}

export interface ScanRange {
	/** For each of the first key columns, the values it may have. */
	readonly equal: readonly (readonly BoundExpr[])[];
	/** Bounds on the next key column. */
	readonly low?: ScanBound;
	readonly high?: ScanBound;
}

export interface SourceScan extends Node {
	readonly kind: "sourceScan";
	readonly source: SourceObject;
	readonly columns: readonly number[];
}

export interface SystemScan extends Node {
	readonly kind: "systemScan";
	readonly table: SystemTable;
}

export interface Values extends Node {
	readonly kind: "values";
	readonly rows: readonly (readonly BoundExpr[])[];
}

export interface Project extends Node {
	readonly kind: "project";
	readonly input: Plan;
	readonly exprs: readonly BoundExpr[];
}

export interface Filter extends Node {
	readonly kind: "filter";
	readonly input: Plan;
	readonly condition: BoundExpr;
}

export interface Join extends Node {
	readonly kind: "join";
	readonly type: JoinKind;
	readonly left: Plan;
	readonly right: Plan;
	/** Over the columns of the left side followed by those of the right side. */
	readonly on: BoundExpr;
	/** Match the closest row by the inequality in `on` instead of every row. */
	readonly asOf?: boolean;
	/** The right side is a table that is looked up when a left row arrives. */
	readonly temporal?: boolean;
	/** Ways to find the matching rows of one side by key, for a query that runs once. */
	readonly lookups?: readonly Lookup[];
}

/** Runs `right` for each row of `left`. The optimizer turns it into a join. */
export interface Apply extends Node {
	readonly kind: "apply";
	readonly type: "inner" | "left" | "semi" | "anti";
	readonly left: Plan;
	readonly right: Plan;
	readonly on: BoundExpr;
	/** Outer references in `right` with this scope are columns of `left`. */
	readonly scope: number;
	/** More than one row on the right is an error. */
	readonly single: boolean;
}

export interface Aggregation extends Node {
	readonly kind: "agg";
	readonly input: Plan;
	/** Input columns to group by. Come first in the output. */
	readonly keys: readonly number[];
	readonly aggs: readonly AggCall[];
	/** With no keys: gives one row for an empty input. */
	readonly global: boolean;
}

/** Repeats each row once per grouping set, with the columns outside the set NULL, and adds the number of the set. */
export interface Expand extends Node {
	readonly kind: "expand";
	readonly input: Plan;
	readonly sets: readonly (readonly number[])[];
	/** Columns that any of the sets uses. */
	readonly keys: readonly number[];
}

/** Adds the results of window functions to each row. */
export interface Over extends Node {
	readonly kind: "over";
	readonly input: Plan;
	readonly calls: readonly WindowCall[];
	readonly partitionBy: readonly number[];
	readonly orderBy: readonly SortKey[];
}

/** The first rows of each group in some order. */
export interface TopN extends Node {
	readonly kind: "topN";
	readonly input: Plan;
	readonly group: readonly number[];
	readonly orderBy: readonly SortKey[];
	readonly limit: number;
	readonly offset: number;
	readonly withTies: boolean;
	/** Adds the position of each row as a column. */
	readonly rank?: "row_number" | "rank" | "dense_rank";
}

export interface Sort extends Node {
	readonly kind: "sort";
	readonly input: Plan;
	readonly orderBy: readonly SortKey[];
}

export interface Limit extends Node {
	readonly kind: "limit";
	readonly input: Plan;
	readonly limit: number;
	readonly offset: number;
}

export interface UnionAll extends Node {
	readonly kind: "union";
	readonly inputs: readonly Plan[];
}

/** Assigns each row to every hopping window it falls into. */
export interface Hop extends Node {
	readonly kind: "hop";
	readonly input: Plan;
	readonly time: number;
	readonly slide: BoundExpr;
	readonly size: BoundExpr;
	readonly offset: BoundExpr;
}

/** Runs set-returning functions side by side. Adds one column for each to the input columns. */
export interface ProjectSet extends Node {
	readonly kind: "projectSet";
	readonly input: Plan;
	readonly calls: readonly SetCall[];
	/** Adds the 1-based position of each row, for WITH ORDINALITY. */
	readonly ordinality: boolean;
}

/** One row with the current time. */
export interface NowSource extends Node {
	readonly kind: "now";
}

/** A plan that several parents read. */
export interface Share extends Node {
	readonly kind: "share";
	readonly id: number;
	readonly input: Plan;
}

export interface MaxOneRow extends Node {
	readonly kind: "maxOneRow";
	readonly input: Plan;
}

/** Turns changes into rows, with the kind of change in the last two columns. */
export interface ChangeLog extends Node {
	readonly kind: "changelog";
	readonly input: Plan;
	readonly key?: readonly number[];
}

/** Fills gaps in a time series. */
export interface GapFill extends Node {
	readonly kind: "gapFill";
	readonly input: Plan;
	readonly time: number;
	readonly interval: BoundExpr;
	readonly partitionBy: readonly number[];
	readonly fill: readonly { readonly column: number; readonly strategy: "locf" | "interpolate" | "keepnull" }[];
}

/** Rows that are already there, such as the content of a cursor. */
export interface RowsNode extends Node {
	readonly kind: "rows";
	readonly rows: readonly Row[];
}

/** Drops rows older than the watermark of a column, and tells operators above how far it got. */
export interface WatermarkFilter extends Node {
	readonly kind: "watermark";
	readonly input: Plan;
	readonly column: number;
	readonly expr: BoundExpr;
}

export type Plan =
	| Scan
	| SourceScan
	| SystemScan
	| Values
	| Project
	| Filter
	| Join
	| Apply
	| Aggregation
	| Expand
	| Over
	| TopN
	| Sort
	| Limit
	| UnionAll
	| Hop
	| ProjectSet
	| NowSource
	| Share
	| MaxOneRow
	| ChangeLog
	| GapFill
	| RowsNode
	| WatermarkFilter;

/** Lists the parts of a condition that all have to hold. */
export function conjuncts(e: BoundExpr, into: BoundExpr[] = []): BoundExpr[] {
	if (e.kind === "call" && e.fn.name === "and") for (const a of e.args) conjuncts(a, into);
	else if (e.kind !== "literal" || e.value !== true) into.push(e);
	return into;
}

export function conjunction(list: readonly BoundExpr[]): BoundExpr {
	if (list.length === 0) return TRUE;
	if (list.length === 1) return list[0]!;
	return { kind: "call", type: DataType.boolean, fn: theFunction("and"), args: list, zone: "UTC" };
}

// ---- constructors: each works out its schema ----

export function scan(table: StoredRelation, label: string, options: Partial<Scan> = {}): Scan {
	const columns = options.columns ?? table.columns.map((_, i) => i);
	return { ...options, kind: "scan", table, label, columns, schema: columns.map((c) => table.columns[c]!) };
}

export function values(schema: readonly Field[], rows: Values["rows"]): Values {
	return { kind: "values", schema, rows };
}

/** One row without columns, the input of a SELECT without FROM. */
export const ONE_ROW: Values = values([], [[]]);

export function project(input: Plan, exprs: readonly BoundExpr[], names?: readonly string[]): Project {
	return {
		kind: "project",
		input,
		exprs,
		schema: exprs.map((e, i) => ({
			name: names?.[i] ?? (e.kind === "input" ? input.schema[e.index]!.name : `$expr${i + 1}`),
			type: e.type,
		})),
	};
}

export function filter(input: Plan, condition: BoundExpr): Plan {
	if (condition.kind === "literal" && condition.value === true) return input;
	return { kind: "filter", input, condition, schema: input.schema };
}

export function join(type: JoinKind, left: Plan, right: Plan, on: BoundExpr, options: Pick<Join, "asOf" | "temporal"> = {}): Join {
	const schema = type === "semi" || type === "anti" ? left.schema : [...left.schema, ...right.schema];
	return { ...options, kind: "join", type, left, right, on, schema };
}

export function apply(type: Apply["type"], left: Plan, right: Plan, on: BoundExpr, scope: number, single: boolean): Apply {
	const schema = type === "semi" || type === "anti" ? left.schema : [...left.schema, ...right.schema];
	return { kind: "apply", type, left, right, on, scope, single, schema };
}

export function aggregate(input: Plan, keys: readonly number[], aggs: readonly AggCall[], global = keys.length === 0): Aggregation {
	return {
		kind: "agg",
		input,
		keys,
		aggs,
		global,
		schema: [...keys.map((k) => input.schema[k]!), ...aggs.map((a) => ({ name: a.agg.name, type: a.type }))],
	};
}

export function expand(input: Plan, sets: Expand["sets"]): Expand {
	const keys = [...new Set(sets.flat())].sort((a, b) => a - b);
	return {
		kind: "expand",
		input,
		sets,
		keys,
		schema: [...input.schema, ...keys.map((k) => input.schema[k]!), { name: "flag", type: DataType.int8 }],
	};
}

export function over(input: Plan, calls: readonly WindowCall[], partitionBy: readonly number[], orderBy: readonly SortKey[]): Over {
	const name = (c: WindowCall) => (typeof c.fn === "string" ? c.fn : c.fn.name);
	return {
		kind: "over",
		input,
		calls,
		partitionBy,
		orderBy,
		schema: [...input.schema, ...calls.map((c) => ({ name: name(c), type: c.type }))],
	};
}

export function topN(input: Plan, options: Omit<TopN, "kind" | "input" | "schema">): TopN {
	const schema = options.rank === undefined ? input.schema : [...input.schema, { name: options.rank, type: DataType.int8 }];
	return { ...options, kind: "topN", input, schema };
}

export function sort(input: Plan, orderBy: readonly SortKey[]): Plan {
	return orderBy.length === 0 ? input : { kind: "sort", input, orderBy, schema: input.schema };
}

export function limit(input: Plan, count: number, offset: number): Limit {
	return { kind: "limit", input, limit: count, offset, schema: input.schema };
}

export function unionAll(inputs: readonly Plan[]): Plan {
	return inputs.length === 1 ? inputs[0]! : { kind: "union", inputs, schema: inputs[0]!.schema };
}

export function hop(input: Plan, time: number, slide: BoundExpr, size: BoundExpr, offset: BoundExpr): Hop {
	const type = input.schema[time]!.type.kind === "timestamptz" ? DataType.timestamptz : DataType.timestamp;
	return {
		kind: "hop",
		input,
		time,
		slide,
		size,
		offset,
		schema: [...input.schema, { name: "window_start", type }, { name: "window_end", type }],
	};
}

export function projectSet(input: Plan, calls: readonly SetCall[], ordinality = false): ProjectSet {
	return {
		kind: "projectSet",
		input,
		calls,
		ordinality,
		schema: [
			...input.schema,
			...calls.map((c) => ({ name: c.fn.name, type: c.type })),
			...(ordinality ? [{ name: "ordinality", type: DataType.int8 }] : []),
		],
	};
}

let shareIds = 0;
export function share(input: Plan): Share {
	if (input.kind === "share") return input;
	return { kind: "share", id: ++shareIds, input, schema: input.schema };
}

/**
 * True when a plan never gives more than one row. The columns in `fixed` have one value only,
 * and so have those that a filter compares with a constant or a value from outside.
 */
export function isSingleRow(p: Plan, fixed: ReadonlySet<number> = NONE): boolean {
	switch (p.kind) {
		case "agg":
			return p.global || p.keys.every((_, i) => fixed.has(i));
		case "maxOneRow":
		case "now":
			return true;
		case "values":
			return p.rows.length <= 1;
		case "scan": {
			const known = (column: number) => p.columns.some((c, i) => c === column && fixed.has(i));
			return p.table.streamKey.length > 0 && p.table.streamKey.every(known);
		}
		case "topN":
			return (p.limit <= 1 && !p.withTies && p.group.every((c) => fixed.has(c))) || isSingleRow(p.input, fixed);
		case "limit":
			return p.limit <= 1 || isSingleRow(p.input, fixed);
		case "project":
			return isSingleRow(p.input, new Set(p.exprs.flatMap((e, i) => (e.kind === "input" && fixed.has(i) ? [e.index] : []))));
		case "filter":
			return isSingleRow(p.input, settled(p.condition, fixed));
		case "sort":
		case "share":
			return isSingleRow(p.input, fixed);
		case "join": {
			if (p.type === "full" || p.type === "right") return false;
			const width = p.left.schema.length;
			const known = p.type === "inner" ? settled(p.on, fixed) : fixed;
			if (!isSingleRow(p.left, new Set([...known].filter((i) => i < width)))) return false;
			if (p.type === "semi" || p.type === "anti") return true;
			const all = settled(p.on, new Set([...known, ...p.left.schema.keys()]));
			return isSingleRow(p.right, new Set([...all].filter((i) => i >= width).map((i) => i - width)));
		}
		default:
			return false;
	}
}

const NONE: ReadonlySet<number> = new Set();

/** Adds the columns that a condition sets equal to something that is the same for all rows. */
function settled(condition: BoundExpr, fixed: ReadonlySet<number>): Set<number> {
	const out = new Set(fixed);
	for (const c of conjuncts(condition)) {
		if (c.kind !== "call" || (c.fn.name !== "equal" && c.fn.name !== "is_not_distinct_from")) continue;
		for (const [x, y] of [c.args, [...c.args].reverse()] as [BoundExpr, BoundExpr][]) {
			if (x.kind === "input" && !isVolatile(y) && !some(y, (e) => e.kind === "subquery" || (e.kind === "input" && !fixed.has(e.index))))
				out.add(x.index);
		}
	}
	return out;
}

export function maxOneRow(input: Plan): Plan {
	if (isSingleRow(input)) return input;
	return { kind: "maxOneRow", input, schema: input.schema };
}

// ---- traversal ----

export function inputsOfPlan(p: Plan): readonly Plan[] {
	switch (p.kind) {
		case "scan":
		case "sourceScan":
		case "systemScan":
		case "values":
		case "now":
		case "rows":
			return [];
		case "join":
		case "apply":
			return [p.left, p.right];
		case "union":
			return p.inputs;
		default:
			return [p.input];
	}
}

/** The same node with other inputs. Keeps the node when nothing changed. */
export function withInputs(p: Plan, inputs: readonly Plan[]): Plan {
	const old = inputsOfPlan(p);
	if (old.every((x, i) => x === inputs[i])) return p;
	switch (p.kind) {
		case "join":
		case "apply":
			return { ...p, left: inputs[0]!, right: inputs[1]! };
		case "union":
			return { ...p, inputs };
		default:
			return { ...p, input: inputs[0]! } as Plan;
	}
}

const orderExprs = (list: readonly OrderExpr[], f: (e: BoundExpr) => BoundExpr) => list.map((o) => ({ ...o, expr: f(o.expr) }));

export function mapAggCall(a: AggCall, f: (e: BoundExpr) => BoundExpr): AggCall {
	return { ...a, args: a.args.map(f), orderBy: orderExprs(a.orderBy, f), ...(a.filter ? { filter: f(a.filter) } : {}) };
}

/** Rewrites the expressions of one node, not those of its inputs. */
export function mapExprs(p: Plan, f: (e: BoundExpr) => BoundExpr): Plan {
	switch (p.kind) {
		case "scan": {
			if (p.range === undefined) return p;
			const { equal, low, high } = p.range;
			return {
				...p,
				range: {
					equal: equal.map((v) => v.map(f)),
					...(low ? { low: { ...low, value: f(low.value) } } : {}),
					...(high ? { high: { ...high, value: f(high.value) } } : {}),
				},
			};
		}
		case "values":
			return { ...p, rows: p.rows.map((r) => r.map(f)) };
		case "project":
			return { ...p, exprs: p.exprs.map(f) };
		case "filter":
			return { ...p, condition: f(p.condition) };
		case "join":
		case "apply":
			return { ...p, on: f(p.on) };
		case "agg":
			return { ...p, aggs: p.aggs.map((a) => mapAggCall(a, f)) };
		case "over":
			return {
				...p,
				calls: p.calls.map((c) => ({
					...c,
					args: c.args.map(f),
					partitionBy: c.partitionBy.map(f),
					orderBy: orderExprs(c.orderBy, f),
					...(c.filter ? { filter: f(c.filter) } : {}),
				})),
			};
		case "hop":
			return { ...p, slide: f(p.slide), size: f(p.size), offset: f(p.offset) };
		case "projectSet":
			return { ...p, calls: p.calls.map((c) => ({ ...c, args: c.args.map(f) })) };
		case "gapFill":
			return { ...p, interval: f(p.interval) };
		case "watermark":
			return { ...p, expr: f(p.expr) };
		default:
			return p;
	}
}

/** Calls `visit` with every expression of a node. */
export function eachExpr(p: Plan, visit: (e: BoundExpr) => void): void {
	mapExprs(p, (e) => {
		visit(e);
		return e;
	});
}

/**
 * Rewrites a plan from the leaves up. A shared part is rewritten once, and gets another
 * identity when it changes, since other plans may still use the old one.
 */
export function transformUp(p: Plan, f: (p: Plan) => Plan, shared: Map<number, Plan> = new Map()): Plan {
	if (p.kind === "share") {
		let done = shared.get(p.id);
		if (done === undefined) {
			const input = transformUp(p.input, f, shared);
			done = f(input === p.input ? p : share(input));
			shared.set(p.id, done);
		}
		return done;
	}
	return f(
		withInputs(
			p,
			inputsOfPlan(p).map((x) => transformUp(x, f, shared)),
		),
	);
}

/** Visits every node, parents first. Shared parts are visited once. */
export function visitPlan(p: Plan, visit: (p: Plan) => void, seen: Set<number> = new Set()): void {
	if (p.kind === "share") {
		if (seen.has(p.id)) return;
		seen.add(p.id);
	}
	visit(p);
	for (const x of inputsOfPlan(p)) visitPlan(x, visit, seen);
}

/** True when some expression of the plan passes the test. */
export function planSome(p: Plan, test: (e: BoundExpr) => boolean): boolean {
	let found = false;
	visitPlan(p, (node) => {
		if (!found) eachExpr(node, (e) => (found ||= some(e, test)));
	});
	return found;
}

export function refersTo(p: Plan, scope: number): boolean {
	return planSome(p, (e) => e.kind === "outer" && e.scope === scope);
}

/** Rewrites the references of a plan to the columns of an enclosing scope. */
export function mapOuter(p: Plan, scope: number, f: (index: number, type: DataType) => BoundExpr): Plan {
	const isRef = (e: BoundExpr) => e.kind === "outer" && e.scope === scope;
	const change = (e: BoundExpr) => rewrite(e, (x) => (isRef(x) ? f((x as OuterRef).index, x.type) : undefined));
	return transformUp(p, (node) => {
		let used = false;
		eachExpr(node, (e) => (used ||= some(e, isRef)));
		return used ? mapExprs(node, change) : node;
	});
}
