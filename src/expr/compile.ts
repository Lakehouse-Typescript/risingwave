import { internalError, RisingWaveError } from "../errors.ts";
import type { Row, Value } from "../types/value.ts";
import { castFn } from "./cast.ts";
import type { BoundExpr, Call, Evaluator, SetCall } from "./expr.ts";
import type { CallInfo, Impl } from "./registry.ts";

/** What an expression can see besides the row. */
export interface EvalContext {
	/** In a stream an error does not stop the job: the failing part becomes NULL. */
	readonly lenient: boolean;
	/** Holds the time of the statement or of the epoch, in microseconds. */
	readonly now: { value: Value };
	/** Time for `proctime()` in a stream, where all rows of an epoch have one time. */
	readonly proctime?: () => bigint;
	/** Told about errors that became NULL. */
	readonly onError?: (error: RisingWaveError) => void;
	/** Rows of enclosing queries, for a subquery that runs once per outer row. */
	readonly outer?: ReadonlyMap<number, { row: Row }>;
}

export const STRICT: EvalContext = { lenient: false, now: { value: null } };

function guard(f: Evaluator, ctx: EvalContext): Evaluator {
	return (row) => {
		try {
			return f(row);
		} catch (error) {
			if (!(error instanceof RisingWaveError)) throw error;
			ctx.onError?.(error);
			return null;
		}
	};
}

const constantOf = (e: BoundExpr): Value | undefined => (e.kind === "literal" ? e.value : undefined);

/** A strict function of two arguments. Columns and literals are read without a call. */
function binary(f: Impl, x: BoundExpr, y: BoundExpr, ctx: EvalContext): Evaluator {
	if (x.kind === "input" && y.kind === "literal" && y.value !== null) {
		const i = x.index;
		const b = y.value;
		return (row) => {
			const a = row[i]!;
			return a === null ? null : f(a, b);
		};
	}
	if (x.kind === "input" && y.kind === "input") {
		const i = x.index;
		const j = y.index;
		return (row) => {
			const a = row[i]!;
			const b = row[j]!;
			return a === null || b === null ? null : f(a, b);
		};
	}
	const l = compile(x, ctx);
	const r = compile(y, ctx);
	return (row) => {
		const a = l(row);
		if (a === null) return null;
		const b = r(row);
		return b === null ? null : f(a, b);
	};
}

function compileCall(e: Call, ctx: EvalContext): Evaluator {
	const { fn } = e;
	const info: CallInfo = {
		types: e.args.map((a) => a.type),
		ret: e.type,
		zone: e.zone,
		constants: e.args.map(constantOf),
		args: e.args,
		fail: null,
	};
	if (fn.build !== undefined) {
		return fn.build(
			e.args.map((a) => compile(a, ctx)),
			info,
		);
	}
	const f = fn.make !== undefined ? fn.make(info) : fn.impl!;
	if (!fn.strict) {
		const args = e.args.map((a) => compile(a, ctx));
		if (args.length === 1) {
			const x = args[0]!;
			return (row) => f(x(row));
		}
		if (args.length === 2) {
			const [x, y] = args as [Evaluator, Evaluator];
			return (row) => f(x(row), y(row));
		}
		return (row) => f(...args.map((a) => a(row)));
	}
	if (e.args.length === 0) return fn.name === "proctime" && ctx.proctime !== undefined ? ctx.proctime : () => f();
	if (e.args.length === 1) {
		const x = compile(e.args[0]!, ctx);
		return (row) => {
			const a = x(row);
			return a === null ? null : f(a);
		};
	}
	if (e.args.length === 2) return binary(f, e.args[0]!, e.args[1]!, ctx);
	const args = e.args.map((a) => compile(a, ctx));
	return (row) => {
		const values = new Array<Value>(args.length);
		for (let i = 0; i < args.length; i++) {
			const v = args[i]!(row);
			if (v === null) return null;
			values[i] = v;
		}
		return f(...values);
	};
}

/** Turns an expression into a function of a row. */
export function compile(e: BoundExpr, ctx: EvalContext): Evaluator {
	switch (e.kind) {
		case "literal": {
			const { value } = e;
			return () => value;
		}
		case "input": {
			const { index } = e;
			return (row) => row[index]!;
		}
		case "call": {
			const f = compileCall(e, ctx);
			return ctx.lenient && e.fn.fallible ? guard(f, ctx) : f;
		}
		case "cast": {
			const arg = compile(e.arg, ctx);
			const cast = castFn(e.arg.type, e.type, e.zone);
			const f: Evaluator = (row) => {
				const v = arg(row);
				return v === null ? null : cast(v);
			};
			return ctx.lenient || e.try ? guard(f, e.try ? { ...ctx, onError: () => {} } : ctx) : f;
		}
		case "now": {
			const { now } = ctx;
			return () => now.value;
		}
		case "lambdaParam": {
			const { cell } = e;
			return () => cell.value;
		}
		case "lambda":
			return compile(e.body, ctx);
		case "outer": {
			const cell = ctx.outer?.get(e.scope);
			if (cell === undefined) throw internalError("a column of an outer query is not available here");
			const { index } = e;
			return () => cell.row[index]!;
		}
		default:
			throw internalError(`a ${e.kind} expression reached evaluation`);
	}
}

/** A condition: true only when the expression is true, not when it is NULL. */
export function compileCondition(e: BoundExpr, ctx: EvalContext): (row: Row) => boolean {
	const f = compile(e, ctx);
	return (row) => f(row) === true;
}

export function evaluate(e: BoundExpr, ctx: EvalContext = STRICT): Value {
	return compile(e, ctx)([]);
}

/** The rows a table function returns for one input row. */
export function compileSet(e: SetCall, ctx: EvalContext): (row: Row) => Iterable<Value> {
	const args = e.args.map((a) => compile(a, ctx));
	const f = e.fn.make({ types: e.args.map((a) => a.type), ret: e.type, zone: e.zone }) as (...args: Value[]) => Iterable<Value>;
	const call = (row: Row): Iterable<Value> => {
		const values = args.map((a) => a(row));
		return e.fn.strict && values.includes(null) ? [] : f(...values);
	};
	if (!ctx.lenient) return call;
	return function* (row) {
		try {
			yield* call(row);
		} catch (error) {
			if (!(error instanceof RisingWaveError)) throw error;
			ctx.onError?.(error);
		}
	};
}
