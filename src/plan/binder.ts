import type { NameContext } from "../catalog/catalog.ts";
import type { FunctionObject } from "../catalog/objects.ts";
import { bindError, invalidParam, notCollatable, notSupported, RisingWaveError, SqlState } from "../errors.ts";
import { type Aggregate, aggregateNames, aggregatesNamed, aggregateType } from "../expr/aggregates.ts";
import { Context, canCast } from "../expr/cast.ts";
import { evaluate } from "../expr/compile.ts";
import {
	type AggCall,
	type Bound,
	type BoundExpr,
	FALSE,
	type Frame,
	input,
	isConstant,
	isUntyped,
	type LambdaParam,
	literal,
	nullOf,
	type OrderExpr,
	type RankKind,
	rewrite,
	type SetCall,
	some,
	TRUE,
	type WindowCall,
} from "../expr/expr.ts";
import { quantified } from "../expr/functions/operators.ts";
import { call, castTo, lambda, quantifiedCall, typed } from "../expr/infer.ts";
import { functionNames, functionsNamed, resolveOverload } from "../expr/registry.ts";
import { type TableFunction, tableFunctionsNamed, tableFunctionType } from "../expr/table-functions.ts";
import type { Expr, FrameBound, FuncCall, OrderBy, Query, WindowFrame, WindowSpec } from "../sql/ast.ts";
import { parseSql } from "../sql/parser.ts";
import { DataType } from "../types/data-type.ts";
import { Decimal } from "../types/decimal.ts";
import { Interval } from "../types/interval.ts";
import { I32_MAX, type SortKey, type Value } from "../types/value.ts";
import type { Plan } from "./plan.ts";
import type { Scope, ScopeColumn } from "./scope.ts";
import type { BindSession } from "./session.ts";
import { BARE_FUNCTIONS, isSystemFunction, objectId, objectIdCall, systemFunction } from "./system-functions.ts";

/** Registered functions that only operators and syntax reach. */
const INTERNAL = new Set(
	"add subtract multiply divide modulus equal not_equal less_than less_than_or_equal greater_than greater_than_or_equal is_distinct_from is_not_distinct_from and or not case in row array field concat_op bytea_concat_op check_not_null is_null is_not_null is_true is_not_true is_false is_not_false is_unknown is_not_unknown neg bitwise_and bitwise_or bitwise_xor bitwise_not bitwise_shift_left bitwise_shift_right like ilike regexp_eq round_digit sec_to_timestamptz array_access array_range_access jsonb_from_array jsonb_from_pairs jsonb_extract_path_variadic".split(
		" ",
	),
);

/** SQL names of functions that are registered under another one. */
const SQL_NAMES: Record<string, string> = {
	mod: "modulus",
	jsonb_concat: "jsonb_concat",
	jsonb_delete: "subtract",
	int8send: "pgwire_send",
	int8recv: "pgwire_recv",
	booleq: "equal",
	boolne: "not_equal",
};

const VARIADIC = new Set([
	"format",
	"concat",
	"concat_ws",
	"jsonb_build_array",
	"jsonb_build_object",
	"jsonb_extract_path",
	"jsonb_extract_path_text",
]);

const RANKS = new Set(["row_number", "rank", "dense_rank", "lag", "lead"]);

const ORDERED_SET = new Set(["percentile_cont", "percentile_disc", "mode", "approx_percentile"]);

const OPERATORS: Record<string, string> = {
	"+": "add",
	"-": "subtract",
	"*": "multiply",
	"/": "divide",
	"%": "modulus",
	"^": "pow",
	"=": "equal",
	"==": "equal",
	"<>": "not_equal",
	"!=": "not_equal",
	"<": "less_than",
	"<=": "less_than_or_equal",
	">": "greater_than",
	">=": "greater_than_or_equal",
	"&": "bitwise_and",
	"|": "bitwise_or",
	"#": "bitwise_xor",
	"<<": "bitwise_shift_left",
	">>": "bitwise_shift_right",
	"^@": "starts_with",
	"~": "regexp_eq",
	"~~": "like",
	"~~*": "ilike",
	"->": "jsonb_access",
	"->>": "jsonb_access_str",
	"#-": "jsonb_delete_path",
	"#>": "jsonb_extract_path",
	"#>>": "jsonb_extract_path_text",
	"?": "jsonb_exists",
	"?|": "jsonb_exists_any",
	"?&": "jsonb_exists_all",
	"<->": "l2_distance",
	"<=>": "cosine_distance",
	"<+>": "l1_distance",
};
const NEGATED: Record<string, string> = { "!~": "~", "!~~": "~~", "!~~*": "~~*" };

const UNARY: Record<string, string> = { not: "not", "-": "neg", "~": "bitwise_not", "@": "abs", "|/": "sqrt", "||/": "cbrt" };

export interface BoundRelation {
	readonly plan: Plan;
	readonly columns: readonly ScopeColumn[];
}

/** Turns expressions of the syntax tree into typed expressions over the columns in scope. */
export abstract class ExprBinder {
	readonly session: BindSession;
	readonly zone: string;
	/** Where names are looked up. The body of a view has its own rules. */
	protected names: NameContext;
	protected scope!: Scope;
	/** Types of `$1`, `$2`, … as far as the statement tells. */
	readonly params: { type: DataType | null }[] = [];
	/** Values for the parameters when the statement runs. */
	protected readonly args: readonly { readonly type: DataType; readonly value: Value }[] | null;
	private depth = 0;

	constructor(session: BindSession, args: ExprBinder["args"] = null) {
		this.session = session;
		this.names = session;
		this.zone = session.timeZone;
		this.args = args;
	}

	/** Binds a query whose expressions can refer to the current scope. */
	protected abstract subquery(query: Query): BoundRelation;

	/** The same, with the order of the rows. The plan can have more columns, to sort by. */
	protected abstract orderedSubquery(query: Query): BoundRelation & { readonly orderBy: readonly SortKey[] };

	protected within<T>(scope: Scope, f: () => T): T {
		const old = this.scope;
		this.scope = scope;
		try {
			return f();
		} finally {
			this.scope = old;
		}
	}

	protected inClause<T>(clause: Scope["clause"], f: () => T): T {
		const { scope } = this;
		const old = scope.clause;
		scope.clause = clause;
		try {
			return f();
		} finally {
			scope.clause = old;
		}
	}

	call(name: string, ...args: BoundExpr[]): BoundExpr {
		return call(name, args, this.zone);
	}

	cast(e: BoundExpr, type: DataType, context: (typeof Context)[keyof typeof Context] = Context.Implicit): BoundExpr {
		return castTo(e, type, context, this.zone);
	}

	/** Binds a condition, which has to be boolean. */
	condition(e: Expr, clause: string): BoundExpr {
		const bound = this.bind(e);
		if (isUntyped(bound)) return this.cast(bound, DataType.boolean);
		if (bound.type.kind !== "boolean") {
			throw new RisingWaveError(SqlState.DatatypeMismatch, `argument of ${clause} must be boolean, not type ${bound.type}`);
		}
		return bound;
	}

	/** Evaluates an expression that has to be constant. */
	constant(e: Expr, type: DataType, what: string): Value {
		const bound = this.bind(e);
		if (bound.kind === "param") {
			this.cast(bound, type);
			return null;
		}
		if (!isConstant(bound)) throw bindError(`${what} must be constant`);
		return evaluate(this.cast(bound, type, Context.Assign));
	}

	bind(e: Expr): BoundExpr {
		if (++this.depth > 2000) throw new RisingWaveError(SqlState.StatementTooComplex, "expression is nested too deeply");
		try {
			return this.bindInner(e);
		} catch (error) {
			if (error instanceof RangeError && error.message.includes("call stack")) {
				throw new RisingWaveError(SqlState.StatementTooComplex, "expression is nested too deeply", { cause: error });
			}
			throw error;
		} finally {
			this.depth--;
		}
	}

	private bindInner(e: Expr): BoundExpr {
		switch (e.kind) {
			case "number":
				return number(e.text);
			case "string":
				return literal(DataType.unknown, e.value);
			case "bool":
				return e.value ? TRUE : FALSE;
			case "null":
				return nullOf(DataType.unknown);
			case "typed":
				return this.cast(literal(DataType.unknown, e.value), e.type, Context.Explicit);
			case "interval":
				return literal(DataType.interval, Interval.parse(e.value, e.unit));
			case "param": {
				const local = this.scope.local(`$${e.index}`);
				if (local === undefined && this.inlining > 0) throw bindError(`failed to find unnamed parameter $${e.index}`);
				return local ?? this.param(e.index);
			}
			case "column":
				return this.column(e.path);
			case "field":
				return this.field(this.bind(e.expr), e.name);
			case "unary": {
				if (e.op === "+") return this.bind(e.expr);
				const fn = UNARY[e.op];
				if (fn === undefined) throw notSupported(`operator ${e.op}`);
				return this.call(fn, this.bind(e.expr));
			}
			case "binary":
				return this.binary(e);
			case "quantified":
				return this.quantified(e);
			case "is":
				return this.call(`is_${e.not ? "not_" : ""}${e.test}`, e.test === "null" ? typed(this.bind(e.expr)) : this.bind(e.expr));
			case "isJson":
				return this.negate(call("is_json", [this.bind(e.expr), literal(DataType.varchar, e.type)], this.zone), e.not);
			case "distinct":
				return this.call(e.not ? "is_not_distinct_from" : "is_distinct_from", this.bind(e.left), this.bind(e.right));
			case "collate": {
				const x = this.bind(e.expr);
				if (!isUntyped(x) && x.type.kind !== "varchar") throw notCollatable(x.type);
				return x;
			}
			case "cast":
				return this.bindCast(e);
			case "case": {
				const args: BoundExpr[] = [];
				const operand = e.operand === undefined ? null : this.bind(e.operand);
				for (const w of e.whens) {
					args.push(operand === null ? this.condition(w.when, "CASE WHEN") : this.call("equal", operand, this.bind(w.when)));
					args.push(this.bind(w.then));
				}
				if (e.else !== undefined) args.push(this.bind(e.else));
				return this.call("case", ...args);
			}
			case "in": {
				const list = [e.expr, ...e.list].map((x) => this.bind(x));
				return this.negate(this.inList(list), e.not);
			}
			case "inQuery":
				return this.negate(this.inQuery(this.bind(e.expr), e.query, "equal"), e.not);
			case "between": {
				const x = this.bind(e.expr);
				const low = this.bind(e.low);
				const high = this.bind(e.high);
				const inside = (a: BoundExpr, b: BoundExpr) =>
					this.call("and", this.call("greater_than_or_equal", x, a), this.call("less_than_or_equal", x, b));
				const test = e.symmetric ? this.call("or", inside(low, high), inside(high, low)) : inside(low, high);
				return this.negate(test, e.not);
			}
			case "like": {
				const x = this.bind(e.expr);
				const pattern = this.bind(e.pattern);
				const escape = e.escape === undefined ? [] : [literal(DataType.varchar, e.escape)];
				const test =
					e.op === "similar"
						? this.call("regexp_eq", x, this.call("similar_to_escape", pattern, ...escape))
						: this.call(e.op, x, pattern, ...escape);
				return this.negate(test, e.not);
			}
			case "func":
				return this.func(e);
			case "wholeRow": {
				const { scope } = this;
				const r = scope.relation(e.path.at(-1)!, e.path.length > 1 ? e.path.at(-2)! : null);
				const shown = scope.columns
					.map((c, i) => ({ ...c, i }))
					.slice(r.from, r.to)
					.filter((c) => !c.hidden);
				return {
					...this.call("row", ...shown.map((c) => input(c.i, c.type))),
					type: DataType.struct(shown.map((c) => ({ name: c.name, type: c.type }))),
				};
			}
			case "exists": {
				const { plan } = this.subquery(e.query);
				return { kind: "subquery", mode: "exists", type: DataType.boolean, plan, scope: this.scope.id };
			}
			case "subquery": {
				const { plan, columns } = this.subquery(e.query);
				if (columns.length !== 1) throw new RisingWaveError(SqlState.SyntaxError, "subquery must return only one column");
				return { kind: "subquery", mode: "scalar", type: columns[0]!.type, plan, scope: this.scope.id };
			}
			case "arrayQuery": {
				const { plan, columns, orderBy } = this.orderedSubquery(e.query);
				if (columns.length !== 1) throw new RisingWaveError(SqlState.SyntaxError, "subquery must return only one column");
				return { kind: "subquery", mode: "array", type: DataType.list(columns[0]!.type), plan, scope: this.scope.id, orderBy };
			}
			case "array": {
				if (e.items.length === 0)
					throw bindError("cannot determine type of empty array", "Cast it to the type you need, for example ARRAY[]::integer[].");
				return this.call("array", ...e.items.map((x) => this.bind(x)));
			}
			case "row":
				return this.call("row", ...e.items.map((x) => this.bind(x)));
			case "map": {
				if (e.entries.length === 0)
					throw bindError("cannot determine type of empty map", "Cast it to the type you need, for example MAP{}::map(varchar, integer).");
				const keys = this.call("array", ...e.entries.map(([k]) => this.bind(k)));
				const values = this.call("array", ...e.entries.map(([, v]) => this.bind(v)));
				return this.call("map_from_key_values", keys, values);
			}
			case "index": {
				const x = this.bind(e.expr);
				const i = this.bind(e.index);
				if (x.type.kind === "map") return this.call("map_access", x, i);
				if (x.type.kind !== "list") throw bindError(`cannot subscript type ${x.type} because it does not support subscripting`);
				return this.call("array_access", x, this.cast(i, DataType.int4));
			}
			case "slice": {
				const bound = (x: Expr | undefined, missing: number) =>
					x === undefined ? literal(DataType.int4, missing) : this.cast(this.bind(x), DataType.int4);
				return this.call("array_range_access", this.bind(e.expr), bound(e.from, 1), bound(e.to, I32_MAX));
			}
			case "lambda":
				throw bindError("a lambda can only be an argument of a function that takes one");
			case "groupingSets":
			case "rollup":
			case "cube":
				throw bindError("grouping sets are only allowed in GROUP BY");
		}
	}

	protected negate(e: BoundExpr, not: boolean): BoundExpr {
		return not ? this.call("not", e) : e;
	}

	private inList(list: BoundExpr[]): BoundExpr {
		try {
			return this.call("in", ...list);
		} catch (error) {
			// The items may each compare with the left side without having one type together.
			if (list.length < 3) throw error;
			const [x, ...items] = list as [BoundExpr, ...BoundExpr[]];
			return this.call("or", ...items.map((i) => this.call("equal", x, i)));
		}
	}

	/** `left op ANY (query)`. */
	private inQuery(left: BoundExpr, query: Query, op: string): BoundExpr {
		const { plan, columns } = this.subquery(query);
		let given = left;
		let l: BoundExpr = input(0, left.type);
		let r: BoundExpr = input(1, columns[0]!.type);
		if (columns.length !== 1) {
			if (left.kind !== "call" || left.fn.name !== "row" || left.args.length !== columns.length) {
				throw new RisingWaveError(SqlState.SyntaxError, `subquery has too ${left.type.kind === "struct" ? "few" : "many"} columns`);
			}
			r = this.call("row", ...columns.map((c, i) => input(i + 1, c.type)));
		}
		if (isUntyped(left)) {
			given = this.cast(left, columns[0]!.type);
			l = input(0, given.type);
		}
		return {
			kind: "subquery",
			mode: "in",
			type: DataType.boolean,
			plan,
			scope: this.scope.id,
			left: typed(given),
			test: this.call(op, l, r),
		};
	}

	private param(index: number): BoundExpr {
		const given = this.args?.[index - 1];
		if (given !== undefined) return literal(given.type, given.value);
		if (this.args !== null) throw new RisingWaveError(SqlState.UndefinedParameter, `there is no parameter $${index}`);
		while (this.params.length < index) this.params.push({ type: null });
		const inferred = this.params[index - 1]!;
		return { kind: "param", index, type: inferred.type ?? DataType.unknown, inferred };
	}

	protected column(path: readonly string[]): BoundExpr {
		if (path.length === 1) {
			const local = this.scope.local(path[0]!);
			if (local !== undefined) return local;
		}
		let found: { scope: Scope; columns: number[] };
		try {
			found = this.scope.lookup([...path]);
		} catch (error) {
			if (path.length === 1 && error instanceof RisingWaveError && error.code === SqlState.UndefinedColumn) {
				if (BARE_FUNCTIONS.has(path[0]!)) return this.func({ kind: "func", name: [...path], args: [], at: 0 });
				if (path[0] === "ctid") return literal(DataType.varchar, "");
			}
			throw error;
		}
		const { scope, columns } = found;
		const refs = columns.map((index): BoundExpr => {
			const { type } = scope.columns[index]!;
			return scope === this.scope ? input(index, type) : { kind: "outer", type, scope: scope.id, index };
		});
		return refs.length === 1 ? refs[0]! : this.call("coalesce", ...refs);
	}

	protected field(e: BoundExpr, name: string): BoundExpr {
		if (e.type.kind !== "struct") throw bindError(`type "${e.type}" is not composite`);
		const index = e.type.fields!.findIndex((f, i) => (f.name === "" ? `f${i + 1}` : f.name) === name);
		if (index === -1) throw bindError(`column "${name}" not found in struct type`);
		const got = this.call("field", e, literal(DataType.int4, index));
		return { ...got, type: e.type.fields![index]!.type } as BoundExpr;
	}

	private binary(e: Extract<Expr, { kind: "binary" }>): BoundExpr {
		// A chain of AND or OR can be very long, so it is not taken apart by recursion.
		if (e.op === "and" || e.op === "or") {
			const items: Expr[] = [];
			let x: Expr = e;
			for (; x.kind === "binary" && x.op === e.op; x = x.left) items.push(x.right);
			items.push(x);
			return this.call(e.op, ...items.reverse().map((i) => this.cast(this.bind(i), DataType.boolean)));
		}
		const chain: { op: string; right: Expr }[] = [];
		let first: Expr = e;
		for (; first.kind === "binary" && first.op !== "and" && first.op !== "or"; first = first.left) chain.push(first);
		let out = this.bind(first);
		for (const { op, right } of chain.reverse()) out = this.operator(op, out, this.bind(right));
		return out;
	}

	operator(op: string, l: BoundExpr, r: BoundExpr): BoundExpr {
		if (op in NEGATED) return this.call("not", this.operator(NEGATED[op]!, l, r));
		const kind = (e: BoundExpr) => (isUntyped(e) ? null : e.type.kind);
		const a = kind(l);
		const b = kind(r);
		const either = (k: string) => (a === k && (b === k || b === null)) || (a === null && b === k);
		const missing = () => {
			const name = (e: BoundExpr) => (isUntyped(e) ? "unknown" : String(e.type));
			return new RisingWaveError(SqlState.UndefinedFunction, `operator does not exist: ${name(l)} ${op} ${name(r)}`);
		};
		switch (op) {
			case "||":
				if (either("list")) return this.call("array_cat", l, r);
				if (a === "list") return this.call("array_append", l, r);
				if (b === "list") return this.call("array_prepend", l, r);
				if (a === "varchar" || b === "varchar") return this.call("concat_op", l, r);
				if (either("jsonb")) return this.call("jsonb_concat", l, r);
				if (either("bytea")) return this.call("bytea_concat_op", l, r);
				if (either("vector")) return this.call("vec_concat", l, r);
				if (a === null || b === null) return this.call("concat_op", l, r);
				throw missing();
			case "@>":
				if (either("list")) return this.call("array_contains", l, r);
				if (either("jsonb")) return this.call("jsonb_contains", l, r);
				throw missing();
			case "<@":
				if (either("list")) return this.call("array_contained", l, r);
				if (either("jsonb")) return this.call("jsonb_contained", l, r);
				throw missing();
			case "&&":
				if (either("list")) return this.call("array_overlaps", l, r);
				throw missing();
			case "@?":
			case "@@":
				return this.call(
					op === "@?" ? "jsonb_path_exists" : "jsonb_path_match",
					l,
					r,
					this.cast(literal(DataType.unknown, "{}"), DataType.jsonb),
					TRUE,
				);
			case "<#>":
				return this.call("neg", this.call("inner_product", l, r));
		}
		const fn = OPERATORS[op];
		if (fn === undefined) throw missing();
		try {
			return this.call(fn, l, r);
		} catch (error) {
			if (error instanceof RisingWaveError && error.code === SqlState.UndefinedFunction) throw missing();
			throw error;
		}
	}

	private quantified(e: Extract<Expr, { kind: "quantified" }>): BoundExpr {
		const left = this.bind(e.left);
		const negated = NEGATED[e.op];
		const fn = OPERATORS[negated ?? e.op];
		if (fn === undefined) throw notSupported(`operator ${e.op} with ANY or ALL`);
		if (e.right.kind === "subquery") {
			// ALL holds when no row fails the test.
			const any = this.inQuery(left, e.right.query, fn);
			if (any.kind !== "subquery") return any;
			const flip = (negated !== undefined) !== e.all;
			const test = flip ? this.call("not", any.test!) : any.test!;
			return this.negate({ ...any, test }, e.all);
		}
		const { args, test, elem } = quantifiedCall(fn, left, this.bind(e.right), this.zone);
		const types = [args[0].type, elem];
		const info = { types, ret: DataType.boolean, zone: this.zone, constants: [undefined, undefined], args: [], fail: null };
		const one = test.make !== undefined ? test.make(info) : test.impl!;
		const impl = quantified(
			e.all,
			negated === undefined
				? one
				: (a: Value, b: Value) => {
						const v = one(a, b);
						return v === null ? null : !v;
					},
		);
		return {
			kind: "call",
			type: DataType.boolean,
			fn: {
				name: `${e.op} ${e.all ? "ALL" : "ANY"}`,
				params: ["any", "anyarray"],
				variadic: false,
				ret: DataType.boolean,
				strict: true,
				impl,
				fallible: test.fallible,
			},
			args,
			zone: this.zone,
		};
	}

	private bindCast(e: Extract<Expr, { kind: "cast" }>): BoundExpr {
		if (e.regclass !== undefined) {
			const arg = this.bind(e.expr);
			if (arg.kind === "literal" && typeof arg.value === "string")
				return literal(DataType.int4, objectId(this.session, e.regclass, arg.value));
			if (arg.type.isInteger()) return this.cast(arg, DataType.int4, Context.Explicit);
			return objectIdCall(this.session, e.regclass, arg);
		}
		const { expr, type } = e;
		// The items are cast one by one, so they do not need a type in common.
		if (expr.kind === "array" && type.kind === "list") {
			if (expr.items.length === 0) return literal(type, []);
			return {
				...this.call("array", ...expr.items.map((x) => typed(this.bindCast({ ...e, expr: x, type: type.elem! })))),
				type,
			} as BoundExpr;
		}
		if (expr.kind === "map" && type.kind === "map") {
			if (expr.entries.length === 0) return literal(type, []);
			const part = (k: 0 | 1, t: DataType) =>
				this.call("array", ...expr.entries.map((x) => typed(this.bindCast({ ...e, expr: x[k], type: t }))));
			return this.call("map_from_key_values", part(0, type.key!), part(1, type.value!));
		}
		const arg = this.bind(expr);
		if (!e.try) return this.cast(arg, e.type, Context.Explicit);
		const text = typed(arg);
		if (text.type.equals(e.type)) return text;
		const out = this.cast(text, e.type, Context.Explicit);
		return out.kind === "cast" ? { ...out, try: true } : out;
	}

	// ---- functions ----

	private func(f: FuncCall): BoundExpr {
		const name = f.name.at(-1)!;
		if (f.name.length > 1 && (f.name[0] === "pg_catalog" || (f.name[0] === "information_schema" && name.startsWith("_pg_"))))
			return this.func({ ...f, name: [name] });
		if (f.scalarAsAgg === true) return this.scalarAsAggregate(f, name);
		const own = this.session.catalog.functionsNamed(f.name, this.names);
		if (own.length > 0) return this.userFunction(f, own);
		if (f.name.length > 1) throw unknownFunction(f.name.join("."), null);

		if (name === "grouping") {
			if (f.args.length === 0 || f.args.length > 31) throw bindError("GROUPING must have between 1 and 31 arguments");
			return this.grouping(f.args.map((a) => this.bind(a)));
		}
		if (f.over !== undefined) return this.window(f, name);
		if (aggregatesNamed(name).length > 0) return this.aggregate(f, name, aggregatesNamed(name));
		if (f.filter !== undefined) throw bindError(`FILTER specified, but ${name} is not an aggregate function`);
		if (f.withinGroup !== undefined) throw bindError(`WITHIN GROUP specified, but ${name} is not an aggregate function`);
		if (f.distinct === true || (f.orderBy ?? []).length > 0)
			throw bindError(`DISTINCT or ORDER BY specified, but ${name} is not an aggregate function`);
		if (f.star === true) throw bindError(`${name}(*) is not supported`);

		if (tableFunctionsNamed(name).length > 0) return this.setCall(name, f, tableFunctionsNamed(name));
		if (f.args.some((a) => a.kind === "lambda")) return this.withLambda(f, name);
		const args = f.args.map((a) => this.bind(a));
		return this.scalar(name, args, f.variadic === true);
	}

	/** Position of a grouping set in which each argument was left out. Only a grouped query knows. */
	protected abstract grouping(args: BoundExpr[]): BoundExpr;

	/** Binds a scalar function by its SQL name. */
	scalar(name: string, args: BoundExpr[], variadic = false): BoundExpr {
		if (variadic) {
			if (!VARIADIC.has(name)) throw bindError(`VARIADIC argument is not allowed in function "${name}"`);
			return this.variadic(name, args);
		}
		switch (name) {
			case "now":
			case "current_timestamp":
				if (args.length > 0) throw bindError(`${name} takes no arguments`);
				if (this.scope.clause === "generated column")
					throw bindError("Cannot use `NOW()` function in generated columns. Do you want `PROCTIME()`?");
				return { kind: "now", type: DataType.timestamptz };
			case "pi":
				return literal(DataType.float8, Math.PI);
			case "round":
				return this.call(args.length === 2 ? "round_digit" : "round", ...args);
			case "to_timestamp":
				return this.call(args.length === 1 ? "sec_to_timestamptz" : "to_timestamp", ...args);
			case "date":
				if (args.length === 1) return this.cast(args[0]!, DataType.date, Context.Explicit);
				break;
			case "coalesce":
				if (args.some(hasSet)) throw notSupported("table functions in COALESCE");
				break;
			case "array_ndims": {
				const [a] = args;
				if (a?.type.kind !== "list") throw bindError("array_ndims expects an array");
				let n = 0;
				for (let t: DataType | undefined = a.type; t?.kind === "list"; t = t.elem) n++;
				return literal(DataType.int4, n);
			}
			case "array_lower": {
				const [a, d] = args;
				if (args.length !== 2 || a!.type.kind !== "list") throw bindError("array_lower expects an array and a dimension");
				let n = 0;
				for (let t: DataType | undefined = a!.type; t?.kind === "list"; t = t.elem) n++;
				const inside = this.call("and", this.call("greater_than", d!, number("0")), this.call("less_than_or_equal", d!, number(String(n))));
				return this.call("case", inside, number("1"));
			}
			case "subvector":
				return this.subvector(args);
		}
		const system = systemFunction(this.session, name, args);
		if (system !== undefined) return system;
		const target = SQL_NAMES[name] ?? name;
		if (functionsNamed(target).length === 0 || (INTERNAL.has(name) && !(name in SQL_NAMES))) throw unknownFunction(name, args);
		return call(target, args, this.zone, name);
	}

	private variadic(name: string, args: BoundExpr[]): BoundExpr {
		if (args.length === 0) throw bindError(`VARIADIC argument of "${name}" is missing`);
		const last = args.at(-1)!;
		if (!isUntyped(last) && last.type.kind !== "list") throw bindError("VARIADIC argument must be an array");
		const list = isUntyped(last) ? this.cast(last, DataType.list(DataType.varchar)) : last;
		switch (name) {
			case "jsonb_build_array":
				return this.call("jsonb_from_array", list);
			case "jsonb_build_object":
				return this.call("jsonb_from_pairs", list);
			case "jsonb_extract_path":
			case "jsonb_extract_path_text":
				return this.call(name, ...args.slice(0, -1), this.cast(list, DataType.list(DataType.varchar)));
			case "concat":
				return this.call("coalesce", this.call("array_to_string", list, literal(DataType.varchar, "")), literal(DataType.varchar, ""));
			case "concat_ws":
				return this.call("array_to_string", list, this.cast(args[0]!, DataType.varchar));
			default:
				return this.call("format_variadic", ...args.slice(0, -1), list);
		}
	}

	private subvector(args: BoundExpr[]): BoundExpr {
		const [v, from, count] = args;
		if (args.length !== 3 || v!.type.kind !== "vector") throw bindError("subvector expects a vector, a start and a count");
		if (!isConstant(from!) || !isConstant(count!)) throw bindError("start and count of subvector must be constant");
		const start = evaluate(this.cast(from!, DataType.int4)) as number;
		const n = evaluate(this.cast(count!, DataType.int4)) as number;
		const size = v!.type.dimension!;
		if (n < 1 || start < 1 || start + n - 1 > size) {
			throw invalidParam("subvector", `vector slice range out of bounds: start=${start}, count=${n}, dimension=${size}`);
		}
		const out = this.call("subvector", v!, literal(DataType.int4, start), literal(DataType.int4, n));
		return { ...out, type: DataType.vector(n) } as BoundExpr;
	}

	private withLambda(f: FuncCall, name: string): BoundExpr {
		const args = f.args.map((a) => (a.kind === "lambda" ? null : this.bind(a)));
		const first = args[0];
		const elements =
			first?.type.kind === "list" ? [first.type.elem!] : first?.type.kind === "map" ? [first.type.key!, first.type.value!] : null;
		if (elements === null || elements === undefined) throw bindError(`function ${name} does not take a lambda here`);
		const bound = f.args.map((a, i): BoundExpr => {
			if (a.kind !== "lambda") return args[i]!;
			if (a.params.length !== elements.length)
				throw bindError(`the lambda of ${name} takes ${elements.length} argument${elements.length === 1 ? "" : "s"}`);
			const params = elements.map((type): LambdaParam => ({ kind: "lambdaParam", type, cell: { value: null } }));
			const body = this.withLocals(new Map([...(this.scope.locals ?? []), ...a.params.map((p, j) => [p, params[j]!] as const)]), () =>
				this.bind(a.body),
			);
			return lambda(params, typed(body));
		});
		if (functionsNamed(name).length === 0) throw unknownFunction(name, bound);
		return call(name, bound, this.zone, name);
	}

	private withLocals<T>(locals: ReadonlyMap<string, BoundExpr>, f: () => T): T {
		const { scope } = this;
		const old = scope.locals;
		scope.locals = locals;
		try {
			return f();
		} finally {
			scope.locals = old;
		}
	}

	private userFunction(f: FuncCall, versions: readonly FunctionObject[]): BoundExpr {
		const name = f.name.at(-1)!;
		const { o, args } = this.userVersion(
			name,
			f.args.map((a) => this.bind(a)),
			versions,
		);
		return o.kind === "aggregate" ? this.aggregate(f, name, [this.session.externalAggregate(o)]) : this.userCall(o, args);
	}

	private userScalar(name: string, given: readonly BoundExpr[], versions: readonly FunctionObject[]): BoundExpr {
		const { o, args } = this.userVersion(name, given, versions);
		return this.userCall(o, args);
	}

	/** Picks the version of a function that fits the arguments. */
	private userVersion(
		name: string,
		args: readonly BoundExpr[],
		versions: readonly FunctionObject[],
	): { o: FunctionObject; args: BoundExpr[] } {
		const candidates = versions.map((v) => ({ name, params: v.args.map((a) => a.type), object: v }));
		const chosen = resolveOverload(
			name,
			candidates,
			args.map((a) => (isUntyped(a) ? null : a.type)),
		);
		const o = chosen.object;
		this.session.usedObjects.add(o.id);
		return { o, args: args.map((a, i) => this.cast(a, o.args[i]!.type)) };
	}

	private userCall(o: FunctionObject, cast: BoundExpr[]): BoundExpr {
		if (o.language === "sql") return this.inline(o, cast);
		if (o.returnsTable !== undefined)
			return { kind: "set", type: o.returns, fn: this.session.externalTableFunction(o), args: cast, zone: this.zone };
		return { kind: "call", type: o.returns, fn: this.session.externalFunction(o), args: cast, zone: this.zone };
	}

	private inlining = 0;

	/** Puts the body of a SQL function in place of the call. */
	protected inline(o: FunctionObject, args: BoundExpr[]): BoundExpr {
		if (++this.inlining > 32)
			throw new RisingWaveError(SqlState.StatementTooComplex, `function ${o.name} calls itself, or calls are nested too deeply`);
		try {
			const [statement, ...more] = parseSql(o.body);
			if (statement?.kind !== "query" || more.length > 0) throw bindError(`the body of function ${o.name} is not a query`);
			const locals = new Map<string, BoundExpr>();
			for (const [i, a] of args.entries()) {
				locals.set(`$${i + 1}`, a);
				if (o.args[i]!.name !== "") locals.set(o.args[i]!.name, a);
			}
			const q = statement.query;
			const body = q.body;
			const simple =
				body.kind === "select" &&
				body.from.length === 0 &&
				body.where === undefined &&
				body.items.length === 1 &&
				q.limit === undefined &&
				q.with.length === 0;
			const item = simple ? body.items[0]! : null;
			if (item === null && args.some((a) => some(a, (x) => x.kind === "agg" || x.kind === "window"))) {
				throw notSupported(
					`an aggregate as argument of ${o.name}, which is more than one expression,`,
					"Compute the aggregate in a subquery first.",
				);
			}
			const result =
				item?.kind === "expr"
					? this.withLocals(locals, () => this.bind(item.expr))
					: this.withLocals(new Map([...locals].map(([k, v]) => [k, toOuter(v, this.scope.id)])), () =>
							this.bind({ kind: "subquery", query: q }),
						);
			const { type } = typed(result);
			const fits =
				type.equals(o.returns) ||
				(result.kind === "literal" && result.type.kind === "unknown" && result.value === null) ||
				(type.kind === "struct" && canCast(type, o.returns, Context.Implicit));
			if (!fits)
				throw bindError(
					`return type mismatch detected\nexpected: [${o.returns}]\nactual: [${type}]\nplease adjust your function definition accordingly`,
				);
			return this.cast(result, o.returns);
		} finally {
			this.inlining--;
		}
	}

	private setCall(name: string, f: FuncCall, versions: readonly TableFunction[]): SetCall {
		const { clause } = this.scope;
		if (clause !== null && clause !== "FROM" && clause !== "INSERT" && clause !== "VALUES" && clause !== "ORDER BY") {
			throw bindError(`table functions are not allowed in ${clause}`);
		}
		const args = f.args.map((a) => this.bind(a));
		const fn = resolveOverload(
			name,
			versions,
			args.map((a) => (isUntyped(a) ? null : a.type)),
		);
		const cast = args.map((a, i) => {
			const p = fn.params[i]!;
			return typeof p === "string" ? typed(a) : this.cast(a, p);
		});
		return {
			kind: "set",
			type: tableFunctionType(
				fn,
				cast.map((a) => a.type),
			),
			fn,
			args: cast,
			zone: this.zone,
		};
	}

	// ---- aggregates and windows ----

	orderExpr(o: OrderBy): OrderExpr {
		return { expr: typed(this.bind(o.expr)), desc: o.desc, nullsFirst: o.nullsFirst ?? o.desc };
	}

	private scalarAsAggregate(f: FuncCall, name: string): BoundExpr {
		const { scalarAsAgg: _, ...rest } = f;
		if (f.args.length < 1) throw bindError(`AGGREGATE:${name} takes at least 1 argument`);
		const [list, ...others] = rest.args as [Expr, ...Expr[]];
		const collected = this.func({ ...rest, name: ["array_agg"], args: [list] });
		const bound = [collected, ...others.map((a) => this.bind(a))];
		const own = this.session.catalog.functionsNamed(f.name, this.names);
		return own.length > 0 ? this.userScalar(name, bound, own) : this.scalar(name, bound);
	}

	private aggregate(f: FuncCall, name: string, versions: readonly Aggregate[]): BoundExpr {
		const { scope } = this;
		const { clause } = scope;
		if (clause !== null && clause !== "HAVING" && clause !== "FILTER" && clause !== "GROUP BY" && clause !== "ORDER BY") {
			throw new RisingWaveError(SqlState.GroupingError, `aggregate functions are not allowed in ${clause}`);
		}
		if (scope.inAggregate) throw new RisingWaveError(SqlState.GroupingError, "aggregate function calls cannot be nested");
		if (f.star === true && name !== "count") throw bindError(`${name}(*) is not supported`);
		scope.inAggregate = true;
		try {
			let args = f.args.map((a) => this.bind(a));
			let orderBy = (f.orderBy ?? []).map((o) => this.orderExpr(o));
			let direct: Value[] = [];
			if (ORDERED_SET.has(name)) {
				if (orderBy.length > 0) throw bindError(`ORDER BY is not allowed for ordered-set aggregation ${name}`);
				if (f.distinct === true) throw bindError(`DISTINCT is not allowed for ordered-set aggregation ${name}`);
				if (f.withinGroup === undefined) throw bindError(`WITHIN GROUP is expected for ordered-set aggregation ${name}`);
				if (args.length < (name === "mode" ? 0 : 1) || args.length > (name === "mode" ? 0 : name === "approx_percentile" ? 2 : 1)) {
					throw bindError(`invalid direct arguments for ${name}`);
				}
				direct = args.map((a) => this.fraction(a, name));
				if (name === "approx_percentile" && direct.length === 1) direct.push(0.01);
				const by = this.orderExpr(f.withinGroup);
				args = [by.expr];
				orderBy = name === "approx_percentile" ? [] : [by];
				if (name === "approx_percentile" && by.desc && direct[0] !== null) direct[0] = 1 - (direct[0] as number);
			} else if (f.withinGroup !== undefined) {
				throw bindError(`WITHIN GROUP is not allowed for non-ordered-set aggregation ${name}`);
			}
			const agg = resolveOverload(
				name,
				versions,
				args.map((a) => (isUntyped(a) ? null : a.type)),
			);
			const cast = args.map((a, i) => {
				const p = agg.params[i]!;
				return typeof p === "string" ? typed(a) : this.cast(a, p);
			});
			if (ORDERED_SET.has(name) && orderBy.length > 0) orderBy = [{ ...orderBy[0]!, expr: cast[0]! }];
			if (f.distinct === true) {
				if (name.startsWith("approx_")) throw bindError(`DISTINCT is not allowed for approximate aggregation ${name}`);
				if (cast.length === 0) throw bindError(`DISTINCT is not allowed for aggregate function ${name} without arguments`);
				if (cast.slice(1).some((a) => !isConstant(a)))
					throw notSupported("arguments other than the first one that are not constant for DISTINCT aggregation");
				if (orderBy.some((o) => !args.some((a) => a === o.expr || sameColumn(a, o.expr)))) {
					throw bindError("ORDER BY expressions must match regular arguments of the aggregate when DISTINCT is provided");
				}
			}
			let filter: BoundExpr | undefined;
			if (f.filter !== undefined) {
				filter = this.inClause("FILTER", () => this.condition(f.filter!, "FILTER"));
				if (some(filter, (x) => x.kind === "subquery")) throw notSupported("a subquery in FILTER");
			}
			return this.aggCall(agg, cast, { distinct: f.distinct === true, orderBy, direct, ...(filter === undefined ? {} : { filter }) });
		} finally {
			scope.inAggregate = false;
		}
	}

	aggCall(
		agg: Aggregate,
		args: readonly BoundExpr[],
		options: Partial<Pick<AggCall, "distinct" | "orderBy" | "direct" | "filter">> = {},
	): AggCall {
		return {
			kind: "agg",
			type: aggregateType(
				agg,
				args.map((a) => a.type),
			),
			agg,
			args,
			distinct: false,
			orderBy: [],
			direct: [],
			...options,
		};
	}

	/** An aggregate that the planner adds. */
	builtinAgg(name: string, args: readonly BoundExpr[], filter?: BoundExpr): AggCall {
		const agg = resolveOverload(
			name,
			aggregatesNamed(name),
			args.map((a) => a.type),
		);
		return this.aggCall(agg, args, filter === undefined ? {} : { filter });
	}

	private fraction(e: BoundExpr, name: string): Value {
		if (!isConstant(e)) throw notSupported("a variable as direct argument of an ordered-set aggregate");
		const v = evaluate(this.cast(e, DataType.float8));
		if (v !== null && !((v as number) >= 0 && (v as number) <= 1)) throw bindError(`direct arg in ${name} must be between 0.0 and 1.0`);
		return v;
	}

	private window(f: FuncCall, name: string): WindowCall {
		const { scope } = this;
		if (scope.clause !== null && scope.clause !== "ORDER BY")
			throw new RisingWaveError(SqlState.WindowingError, `window functions are not allowed in ${scope.clause}`);
		if (scope.inAggregate)
			throw new RisingWaveError(SqlState.GroupingError, "aggregate function calls cannot contain window function calls");
		const spec = this.windowSpec(f.over!);
		const args = f.args.map((a) => typed(this.bind(a)));
		const partitionBy = spec.partitionBy.map((e) => typed(this.bind(e)));
		const orderBy = spec.orderBy.map((o) => this.orderExpr(o));
		if (f.filter !== undefined) throw notSupported("FILTER in a window function");
		if (f.distinct === true) throw notSupported("DISTINCT in a window function");
		if (f.ignoreNulls === true && name !== "first_value" && name !== "last_value")
			throw bindError(`IGNORE NULLS is not allowed for ${name}`);
		const common = { kind: "window" as const, partitionBy, orderBy, ignoreNulls: f.ignoreNulls === true, direct: [] as Value[] };
		if (RANKS.has(name)) {
			if (name === "lag" || name === "lead") return this.navigate(name, args, common);
			if (args.length > 0) throw bindError(`${name} takes no arguments`);
			if (orderBy.length === 0) throw bindError(`window function ${name} without ORDER BY is not supported`);
			return { ...common, type: DataType.int8, fn: name as RankKind, args: [], frame: UNBOUNDED };
		}
		const versions = aggregatesNamed(name);
		if (versions.length === 0) throw unknownFunction(name, args);
		if (ORDERED_SET.has(name)) throw bindError(`WITHIN GROUP is required for ordered-set aggregate ${name}`);
		const agg = resolveOverload(
			name,
			versions,
			args.map((a) => a.type),
		);
		const cast = args.map((a, i) => {
			const p = agg.params[i]!;
			return typeof p === "string" ? a : this.cast(a, p);
		});
		const frame = spec.frame === undefined ? (orderBy.length === 0 ? UNBOUNDED : RUNNING) : this.frame(spec.frame, orderBy);
		return {
			...common,
			type: aggregateType(
				agg,
				cast.map((a) => a.type),
			),
			fn: agg,
			args: cast,
			frame,
		};
	}

	/** `lag` and `lead` are the value in a frame of one row. */
	private navigate(name: string, args: BoundExpr[], common: Omit<WindowCall, "type" | "fn" | "args" | "frame">): WindowCall {
		if (args.length === 0 || args.length > 3) throw bindError(`${name} takes 1 or 2 arguments`);
		if (args.length === 3) throw notSupported(`the default argument of ${name}`);
		let offset = 1;
		if (args[1] !== undefined) {
			if (!args[1].type.isInteger()) throw bindError(`the offset of ${name} should be an integer`);
			if (!isConstant(args[1])) throw notSupported(`an offset of ${name} that is not constant`);
			offset = Number(evaluate(args[1]) ?? 0);
		}
		const back = name === "lag" ? offset : -offset;
		const at: Bound = back === 0 ? { kind: "currentRow" } : { kind: back > 0 ? "preceding" : "following", offset: Math.abs(back) };
		const agg = aggregatesNamed("first_value")[0]!;
		return { ...common, type: args[0]!.type, fn: agg, args: [args[0]!], frame: { units: "rows", start: at, end: at, exclude: "none" } };
	}

	private windowSpec(over: WindowSpec | string): WindowSpec {
		const named = (name: string) => {
			const spec = this.scope.windows.get(name);
			if (spec === undefined) throw bindError(`window "${name}" does not exist`);
			return this.windowSpec(spec);
		};
		if (typeof over === "string") return named(over);
		if (over.base === undefined) return over;
		const base = named(over.base);
		if (over.partitionBy.length > 0) throw bindError(`cannot override PARTITION BY clause of window "${over.base}"`);
		if (over.orderBy.length > 0 && base.orderBy.length > 0) throw bindError(`cannot override ORDER BY clause of window "${over.base}"`);
		return { ...over, partitionBy: base.partitionBy, orderBy: over.orderBy.length > 0 ? over.orderBy : base.orderBy };
	}

	private frame(f: WindowFrame, orderBy: readonly OrderExpr[]): Frame {
		if (f.units === "groups") throw notSupported("window frame in GROUPS mode");
		if (f.exclusion === "group" || f.exclusion === "ties") throw notSupported(`window frame exclusion ${f.exclusion}`);
		const exclude = f.exclusion === "current row" ? "current row" : "none";
		if (f.units === "rows") {
			const bound = (b: FrameBound): Bound => {
				if (b.kind !== "preceding" && b.kind !== "following") return { kind: b.kind };
				const offset = Number(this.offset(b.offset, DataType.int8));
				if (offset < 0) throw bindError("offset in window frame bounds must be non-negative");
				return { kind: b.kind, offset };
			};
			return checkFrame({ units: "rows", start: bound(f.start), end: bound(f.end), exclude });
		}
		const unit = f.units.toUpperCase();
		if (orderBy.length !== 1) throw bindError(`there should be exactly one ordering column for ${unit} frame`);
		const { type } = orderBy[0]!.expr;
		const numeric = type.isNumeric();
		if (type.kind === "date" || type.kind === "time")
			throw notSupported(`${unit} frame with offset of type ${type}, please cast the ORDER BY column to timestamp`);
		if (!numeric && type.kind !== "timestamp" && type.kind !== "timestamptz")
			throw notSupported(`${unit} frame with offset of type ${type}`);
		const offsetType = numeric ? type : DataType.interval;
		const positive = (e: Expr): Value => {
			const v = this.offset(e, offsetType);
			const sign = v instanceof Interval ? (v.total() < 0n ? -1 : 1) : v instanceof Decimal ? v.signum() : (v as number) < 0 ? -1 : 1;
			if (sign < 0) throw bindError("offset/gap in window frame bounds must be non-negative");
			return v;
		};
		if (f.units === "session") {
			return {
				units: "session",
				start: { kind: "unboundedPreceding" },
				end: { kind: "unboundedFollowing" },
				gap: positive(f.gap!),
				exclude,
			};
		}
		const bound = (b: FrameBound): Bound =>
			b.kind === "preceding" || b.kind === "following" ? { kind: b.kind, offset: positive(b.offset) } : { kind: b.kind };
		return checkFrame({ units: "range", start: bound(f.start), end: bound(f.end), exclude });
	}

	private offset(e: Expr, type: DataType): Value {
		const bound = this.bind(e);
		if (!isConstant(bound)) throw bindError("offset/gap in window frame bounds must be constant");
		const v = evaluate(this.cast(bound, type));
		if (v === null) throw bindError("offset/gap in window frame bounds must not be NULL");
		return v;
	}
}

const UNBOUNDED: Frame = { units: "rows", start: { kind: "unboundedPreceding" }, end: { kind: "unboundedFollowing" }, exclude: "none" };
const RUNNING: Frame = { units: "rows", start: { kind: "unboundedPreceding" }, end: { kind: "currentRow" }, exclude: "none" };

function checkFrame(f: Frame): Frame {
	if (f.start.kind === "unboundedFollowing") throw bindError("frame start cannot be UNBOUNDED FOLLOWING");
	if (f.end.kind === "unboundedPreceding") throw bindError("frame end cannot be UNBOUNDED PRECEDING");
	const at = { unboundedPreceding: 0, preceding: 1, currentRow: 2, following: 3, unboundedFollowing: 4 };
	if (at[f.start.kind] > at[f.end.kind]) throw bindError(`frame starting from ${words(f.start.kind)} cannot end with ${words(f.end.kind)}`);
	return f;
}
const words = (s: string) => s.replace(/[A-Z]/g, (c) => ` ${c}`).toUpperCase();

/** A number takes the smallest type that holds it. */
export function number(text: string): BoundExpr {
	const clean = text.replaceAll("_", "");
	if (/^[+-]?\d+$/.test(clean) || /^-?0[xob]/i.test(clean)) {
		const n = clean.startsWith("-0") && /[xob]/i.test(clean) ? -BigInt(clean.slice(1)) : BigInt(clean.replace(/^\+/, ""));
		if (n >= -2147483648n && n <= 2147483647n) return literal(DataType.int4, Number(n));
		if (BigInt.asIntN(64, n) === n) return literal(DataType.int8, n);
		return literal(DataType.numeric, Decimal.parse(n.toString()));
	}
	return literal(DataType.numeric, Decimal.parse(clean));
}

export const hasSet = (e: BoundExpr): boolean => some(e, (x) => x.kind === "set");
export const hasAgg = (e: BoundExpr): boolean => some(e, (x) => x.kind === "agg");
export const hasWindow = (e: BoundExpr): boolean => some(e, (x) => x.kind === "window");
export const hasSubquery = (e: BoundExpr): boolean => some(e, (x) => x.kind === "subquery");

const sameColumn = (a: BoundExpr, b: BoundExpr) => a.kind === "input" && b.kind === "input" && a.index === b.index;

/** Makes the columns of a scope reachable from a query nested in it. */
function toOuter(e: BoundExpr, scope: number): BoundExpr {
	return rewrite(e, (x) => (x.kind === "input" ? { kind: "outer", type: x.type, scope, index: x.index } : undefined));
}

function distance(a: string, b: string): number {
	let row = Array.from({ length: b.length + 1 }, (_, i) => i);
	for (let i = 1; i <= a.length; i++) {
		const next = [i];
		for (let j = 1; j <= b.length; j++) next.push(Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)));
		row = next;
	}
	return row[b.length]!;
}

function unknownFunction(name: string, args: readonly BoundExpr[] | null): RisingWaveError {
	const limit = name.length <= 3 ? 1 : 2;
	const close = [...new Set([...functionNames(), ...aggregateNames()])]
		.filter((n) => !INTERNAL.has(n) && !isSystemFunction(n) && distance(name, n) <= limit)
		.slice(0, 5);
	const types = args === null ? "" : `(${args.map((a) => (isUntyped(a) ? "unknown" : String(a.type))).join(", ")})`;
	return new RisingWaveError(
		SqlState.UndefinedFunction,
		`function ${name}${types} does not exist`,
		close.length > 0 ? { hint: `Did you mean ${close.map((c) => `"${c}"`).join(" or ")}?` } : {},
	);
}
