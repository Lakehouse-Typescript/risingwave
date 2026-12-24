import type { Plan } from "../plan/plan.ts";
import type { DataType } from "../types/data-type.ts";
import { DataType as T } from "../types/data-type.ts";
import type { Row, SortKey, Value } from "../types/value.ts";
import type { Aggregate } from "./aggregates.ts";
import type { ScalarFunction } from "./registry.ts";
import type { TableFunction } from "./table-functions.ts";

/** Evaluates an expression for one row. */
export type Evaluator = (row: Row) => Value;

export interface Literal {
	readonly kind: "literal";
	readonly type: DataType;
	readonly value: Value;
}

export interface InputRef {
	readonly kind: "input";
	readonly type: DataType;
	readonly index: number;
}

/** A column of the row an enclosing query is at. `scope` names that query. */
export interface OuterRef {
	readonly kind: "outer";
	readonly type: DataType;
	readonly scope: number;
	readonly index: number;
}

export interface Call {
	readonly kind: "call";
	readonly type: DataType;
	readonly fn: ScalarFunction;
	readonly args: readonly BoundExpr[];
	/** Session time zone, for functions that depend on it. */
	readonly zone: string;
}

export interface CastExpr {
	readonly kind: "cast";
	readonly type: DataType;
	readonly arg: BoundExpr;
	readonly zone: string;
	/** `TRY_CAST`: a value that cannot be cast becomes NULL. */
	readonly try: boolean;
}

/** The body is evaluated with `params` bound to the arguments of the lambda. */
export interface Lambda {
	readonly kind: "lambda";
	readonly type: DataType;
	readonly params: readonly LambdaParam[];
	readonly body: BoundExpr;
}

export interface LambdaParam {
	readonly kind: "lambdaParam";
	readonly type: DataType;
	/** Holds the current argument while the body runs. */
	readonly cell: { value: Value };
}

export interface Now {
	readonly kind: "now";
	readonly type: DataType;
}

/** `$1` of a statement that is only prepared. When it runs, a literal takes its place. */
export interface Param {
	readonly kind: "param";
	readonly index: number;
	readonly type: DataType;
	/** The type that the places it is used in ask for. */
	readonly inferred: { type: DataType | null };
}

export interface Subquery {
	readonly kind: "subquery";
	readonly mode: "scalar" | "exists" | "in" | "array";
	/** For an array: the order of its items. */
	readonly orderBy?: readonly SortKey[];
	readonly type: DataType;
	readonly plan: Plan;
	/** The row scope whose columns the subquery can refer to. */
	readonly scope: number;
	/** `left IN (subquery)`: `test` compares input 0, the left side, with input 1, a row of the subquery. */
	readonly left?: BoundExpr;
	readonly test?: BoundExpr;
}

export interface AggCall {
	readonly kind: "agg";
	readonly type: DataType;
	readonly agg: Aggregate;
	readonly args: readonly BoundExpr[];
	readonly distinct: boolean;
	readonly filter?: BoundExpr;
	readonly orderBy: readonly OrderExpr[];
	/** Fraction of `percentile_cont`, and other arguments that are constant. */
	readonly direct: readonly Value[];
}

export interface OrderExpr {
	readonly expr: BoundExpr;
	readonly desc: boolean;
	readonly nullsFirst: boolean;
}

export type Bound =
	| { readonly kind: "unboundedPreceding" | "currentRow" | "unboundedFollowing" }
	| { readonly kind: "preceding" | "following"; readonly offset: Value };

export interface Frame {
	readonly units: "rows" | "range" | "groups" | "session";
	readonly start: Bound;
	readonly end: Bound;
	readonly gap?: Value;
	readonly exclude: "none" | "current row" | "group" | "ties";
}

export type RankKind =
	| "row_number"
	| "rank"
	| "dense_rank"
	| "lag"
	| "lead"
	| "first_value"
	| "last_value"
	| "nth_value"
	| "ntile"
	| "percent_rank"
	| "cume_dist";

export interface WindowCall {
	readonly kind: "window";
	readonly type: DataType;
	/** A ranking or navigation function, or an aggregate over the frame. */
	readonly fn: RankKind | Aggregate;
	readonly args: readonly BoundExpr[];
	readonly partitionBy: readonly BoundExpr[];
	readonly orderBy: readonly OrderExpr[];
	readonly frame: Frame;
	readonly ignoreNulls: boolean;
	readonly filter?: BoundExpr;
	readonly direct: readonly Value[];
}

/** A set-returning function in a select list. */
export interface SetCall {
	readonly kind: "set";
	readonly type: DataType;
	readonly fn: TableFunction;
	readonly args: readonly BoundExpr[];
	readonly zone: string;
}

export type BoundExpr =
	| Literal
	| InputRef
	| OuterRef
	| Call
	| CastExpr
	| Lambda
	| LambdaParam
	| Now
	| Param
	| Subquery
	| AggCall
	| WindowCall
	| SetCall;

export const TRUE: Literal = { kind: "literal", type: T.boolean, value: true };
export const FALSE: Literal = { kind: "literal", type: T.boolean, value: false };

export function literal(type: DataType, value: Value): Literal {
	return { kind: "literal", type, value };
}

export function nullOf(type: DataType): Literal {
	return { kind: "literal", type, value: null };
}

export function input(index: number, type: DataType): InputRef {
	return { kind: "input", type, index };
}

export function inputs(fields: readonly { type: DataType }[], offset = 0): InputRef[] {
	return fields.map((f, i) => input(i + offset, f.type));
}

/** True for a string literal or NULL that has not been given a type yet. */
export function isUntyped(e: BoundExpr): boolean {
	return e.type.kind === "unknown";
}

export function children(e: BoundExpr): readonly BoundExpr[] {
	switch (e.kind) {
		case "call":
		case "set":
			return e.args;
		case "cast":
			return [e.arg];
		case "lambda":
			return [e.body];
		case "subquery":
			return e.left === undefined ? [] : [e.left];
		case "agg":
			return [...e.args, ...(e.filter ? [e.filter] : []), ...e.orderBy.map((o) => o.expr)];
		case "window":
			return [...e.args, ...(e.filter ? [e.filter] : []), ...e.partitionBy, ...e.orderBy.map((o) => o.expr)];
		default:
			return [];
	}
}

/**
 * Rewrites a tree from the top. `f` returns a replacement, which is not visited again,
 * or undefined to go on with the children.
 */
export function rewrite(e: BoundExpr, f: (e: BoundExpr) => BoundExpr | undefined): BoundExpr {
	const replaced = f(e);
	if (replaced !== undefined) return replaced;
	const all = (list: readonly BoundExpr[]): readonly BoundExpr[] => {
		let changed = false;
		const out = list.map((x) => {
			const y = rewrite(x, f);
			if (y !== x) changed = true;
			return y;
		});
		return changed ? out : list;
	};
	const orders = (list: readonly OrderExpr[]): readonly OrderExpr[] => list.map((o) => ({ ...o, expr: rewrite(o.expr, f) }));
	switch (e.kind) {
		case "call":
		case "set": {
			const args = all(e.args);
			return args === e.args ? e : { ...e, args };
		}
		case "cast": {
			const arg = rewrite(e.arg, f);
			return arg === e.arg ? e : { ...e, arg };
		}
		case "lambda": {
			const body = rewrite(e.body, f);
			return body === e.body ? e : { ...e, body };
		}
		case "subquery":
			return e.left === undefined ? e : { ...e, left: rewrite(e.left, f) };
		case "agg":
			return { ...e, args: all(e.args), orderBy: orders(e.orderBy), ...(e.filter ? { filter: rewrite(e.filter, f) } : {}) };
		case "window":
			return {
				...e,
				args: all(e.args),
				partitionBy: all(e.partitionBy),
				orderBy: orders(e.orderBy),
				...(e.filter ? { filter: rewrite(e.filter, f) } : {}),
			};
		default:
			return e;
	}
}

/** True when some node of the tree passes the test. Does not look into subquery plans. */
export function some(e: BoundExpr, test: (e: BoundExpr) => boolean): boolean {
	// Without recursion, as this runs on every level of an expression.
	const rest = [e];
	for (let x = rest.pop(); x !== undefined; x = rest.pop()) {
		if (test(x)) return true;
		rest.push(...children(x));
	}
	return false;
}

/** Renumbers input columns. */
export function mapInputs(e: BoundExpr, f: (index: number) => number): BoundExpr {
	return rewrite(e, (x) => {
		if (x.kind !== "input") return undefined;
		const index = f(x.index);
		return index === x.index ? x : { ...x, index };
	});
}

/** Replaces input columns by expressions. */
export function substitute(e: BoundExpr, by: readonly BoundExpr[]): BoundExpr {
	return rewrite(e, (x) => (x.kind === "input" ? by[x.index] : undefined));
}

/** Input columns an expression reads. */
export function inputsOf(e: BoundExpr, into: Set<number> = new Set()): Set<number> {
	if (e.kind === "input") into.add(e.index);
	for (const c of children(e)) inputsOf(c, into);
	return into;
}

export function isVolatile(e: BoundExpr): boolean {
	return some(e, (x) => (x.kind === "call" && x.fn.volatile === true) || x.kind === "now");
}

/** Name of a function that can give another result when it is asked again. */
export function impureName(e: BoundExpr): string | undefined {
	let name: string | undefined;
	some(e, (x) => {
		if (x.kind === "call" && x.fn.external === true) name = `user-defined function \`${x.fn.name}\``;
		else if (x.kind === "call" && x.fn.volatile === true) name = x.fn.name.toUpperCase();
		return name !== undefined;
	});
	return name;
}

/** True when the value does not depend on a row, on time or on chance. */
export function isConstant(e: BoundExpr): boolean {
	return !some(e, (x) => {
		switch (x.kind) {
			case "literal":
			case "cast":
			case "lambda":
			case "lambdaParam":
				return false;
			case "call":
				return x.fn.volatile === true;
			default:
				return true;
		}
	});
}

/** Structural equality, for matching GROUP BY expressions and removing duplicates. */
export function sameExpr(a: BoundExpr, b: BoundExpr): boolean {
	if (a === b) return true;
	if (a.kind !== b.kind || !a.type.equals(b.type)) return false;
	const lists = (x: readonly BoundExpr[], y: readonly BoundExpr[]) => x.length === y.length && x.every((e, i) => sameExpr(e, y[i]!));
	const orders = (x: readonly OrderExpr[], y: readonly OrderExpr[]) =>
		x.length === y.length && x.every((o, i) => o.desc === y[i]!.desc && o.nullsFirst === y[i]!.nullsFirst && sameExpr(o.expr, y[i]!.expr));
	const optional = (x: BoundExpr | undefined, y: BoundExpr | undefined) => (x === undefined || y === undefined ? x === y : sameExpr(x, y));
	switch (a.kind) {
		case "literal":
			return sameValue(a.value, (b as Literal).value);
		case "input":
			return a.index === (b as InputRef).index;
		case "outer":
			return a.index === (b as OuterRef).index && a.scope === (b as OuterRef).scope;
		case "call":
			return a.fn === (b as Call).fn && a.fn.volatile !== true && lists(a.args, (b as Call).args);
		case "cast":
			return a.try === (b as CastExpr).try && sameExpr(a.arg, (b as CastExpr).arg);
		case "agg": {
			const o = b as AggCall;
			return (
				a.agg === o.agg &&
				a.distinct === o.distinct &&
				lists(a.args, o.args) &&
				optional(a.filter, o.filter) &&
				orders(a.orderBy, o.orderBy) &&
				a.direct.length === o.direct.length &&
				a.direct.every((v, i) => sameValue(v, o.direct[i]!))
			);
		}
		case "window": {
			const o = b as WindowCall;
			return (
				a.fn === o.fn &&
				a.ignoreNulls === o.ignoreNulls &&
				lists(a.args, o.args) &&
				lists(a.partitionBy, o.partitionBy) &&
				orders(a.orderBy, o.orderBy) &&
				optional(a.filter, o.filter) &&
				sameFrame(a.frame, o.frame)
			);
		}
		case "now":
			return true;
		case "lambdaParam":
			return a.cell === (b as LambdaParam).cell;
		case "param":
			return a.index === (b as Param).index;
		default:
			return false;
	}
}

function sameFrame(a: Frame, b: Frame): boolean {
	const bound = (x: Bound, y: Bound) => x.kind === y.kind && sameValue("offset" in x ? x.offset : null, "offset" in y ? y.offset : null);
	return (
		a.units === b.units &&
		a.exclude === b.exclude &&
		bound(a.start, b.start) &&
		bound(a.end, b.end) &&
		sameValue(a.gap ?? null, b.gap ?? null)
	);
}

function sameValue(a: Value, b: Value): boolean {
	if (Object.is(a, b)) return true;
	if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
	return String(a) === String(b) && a.constructor === b.constructor;
}
