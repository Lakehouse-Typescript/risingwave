import { denied } from "../catalog/catalog.ts";
import type { FunctionObject, MaterializedViewObject, RelationObject, StoredRelation } from "../catalog/objects.ts";
import { bindError, notSupported, RisingWaveError, SqlState } from "../errors.ts";
import { Context } from "../expr/cast.ts";
import {
	type AggCall,
	type BoundExpr,
	type Call,
	input,
	inputs,
	isVolatile,
	literal,
	nullOf,
	type OrderExpr,
	rewrite,
	type SetCall,
	type Subquery,
	sameExpr,
	some,
	substitute,
	TRUE,
	type WindowCall,
} from "../expr/expr.ts";
import { commonType, typed } from "../expr/infer.ts";
import { define, type ScalarFunction, theFunction } from "../expr/registry.ts";
import type { AsOf, Expr, FuncCall, JoinRef, Name, OrderBy, Query, Select, SelectItem, SetExpr, TableAlias, TableRef } from "../sql/ast.ts";
import { reshaper } from "../types/composite.ts";
import { DataType, type TypeKind } from "../types/data-type.ts";
import { Interval } from "../types/interval.ts";
import type { SortKey, Value } from "../types/value.ts";
import { type BoundRelation, ExprBinder, hasAgg, hasSet, hasSubquery, hasWindow } from "./binder.ts";
import {
	aggregate,
	apply,
	conjunction,
	conjuncts,
	expand,
	type Field,
	filter,
	hop,
	join,
	limit,
	mapOuter,
	maxOneRow,
	ONE_ROW,
	over,
	type Plan,
	project,
	projectSet,
	refersTo,
	scan,
	share,
	sort,
	topN,
	unionAll,
	values,
} from "./plan.ts";
import { type CommonTable, Scope, type ScopeColumn } from "./scope.ts";
import type { BindSession } from "./session.ts";

/** Stands for `GROUPING(...)` until the grouping sets are known. */
define("grouping(...) -> int4", () => 0, { strict: false, safe: true });

/** A value of a struct type whose fields have changed since, in the old type. */
function reshape(e: BoundExpr, type: DataType): BoundExpr {
	const fn: ScalarFunction = {
		name: "reshape",
		params: ["any"],
		variadic: false,
		ret: type,
		strict: true,
		impl: reshaper(e.type, type)!,
		fallible: false,
	};
	return { kind: "call", type, fn, args: [e], zone: "UTC" };
}

/** A query whose last columns can be there only to sort by. */
export interface BoundQuery extends BoundRelation {
	/** Without LIMIT and without sorting. `columns` are its first columns. */
	readonly plan: Plan;
	readonly orderBy: readonly SortKey[];
	readonly limit: number | null;
	readonly offset: number;
	readonly withTies: boolean;
}

interface Body {
	readonly plan: Plan;
	readonly columns: readonly ScopeColumn[];
	readonly orderBy: readonly SortKey[];
}

interface Item {
	readonly expr: BoundExpr;
	readonly name: string;
	readonly nameless?: boolean;
}

const UNNAMED = "?column?";
const visible = (name: string, type: DataType): ScopeColumn => ({ name, type, hidden: false });
const fieldsOf = (columns: readonly ScopeColumn[]): ScopeColumn[] => columns.map((c) => visible(c.name, c.type));

const TYPE_NAMES: Partial<Record<TypeKind, string>> = {
	numeric: "numeric",
	boolean: "bool",
	list: undefined,
	struct: undefined,
	map: undefined,
};

function typeAlias(t: DataType): string | undefined {
	if (t.kind === "list") return typeAlias(t.elem!);
	return t.kind in TYPE_NAMES ? TYPE_NAMES[t.kind] : t.kind;
}

/** Name of a column from the expression that makes it. */
export function columnName(e: Expr): string | undefined {
	switch (e.kind) {
		case "column":
			return e.path.at(-1);
		case "field":
			return e.name;
		case "func":
			return e.name.at(-1);
		case "case":
		case "row":
		case "array":
		case "interval":
			return e.kind;
		case "cast":
			return columnName(e.expr) ?? e.regclass ?? typeAlias(e.type);
		case "typed":
			return typeAlias(e.type);
		case "index":
			return columnName(e.expr);
		default:
			return undefined;
	}
}

/** Plans queries. */
export class Binder extends ExprBinder {
	/** Objects the statement reads. */
	readonly dependsOn: Set<number> = new Set();
	/** Views and common table expressions that are used more than once are computed once. */
	private readonly views = new Map<number, Plan>();
	/** Set when old data was asked for, which only a batch query can read. */
	readonly streaming: boolean;
	/** The object whose definition is read. It does not see columns that were added after it was made. */
	private reader: number;

	constructor(
		session: BindSession,
		options: {
			/** Values for $1, $2 and so on, or `unknown` to find out their types. Without them a statement can have no such places. */
			args?: readonly { type: DataType; value: Value }[] | "unknown";
			streaming?: boolean;
			reader?: number;
		} = {},
	) {
		super(session, options.args === "unknown" ? null : (options.args ?? []));
		this.streaming = options.streaming ?? false;
		this.reader = options.reader ?? Number.POSITIVE_INFINITY;
		this.scope = new Scope(null);
	}

	// ---- queries ----

	query(q: Query, parent: Scope | null = null): BoundQuery {
		if (q.recursive) throw notSupported("a recursive common table expression");
		const scope = new Scope(parent);
		return this.within(scope, () => {
			const count =
				q.limit === undefined
					? null
					: (this.inClause("LIMIT", () => this.constant(q.limit!, DataType.int8, "the argument of LIMIT")) as bigint | null);
			if (count !== null && count < 0n) throw bindError("LIMIT must not be negative");
			const skip =
				q.offset === undefined
					? 0
					: Number(this.inClause("LIMIT", () => this.constant(q.offset!, DataType.int8, "the argument of OFFSET")) ?? 0);
			if (skip < 0) throw bindError("OFFSET must not be negative");
			for (const cte of q.with) {
				if (scope.ctes.has(cte.name))
					throw new RisingWaveError(SqlState.DuplicateObject, `WITH query name "${cte.name}" specified more than once`);
				scope.ctes.set(
					cte.name,
					cte.query === undefined
						? this.changelog(cte.changelogOf!, cte.changelogKey, scope)
						: this.commonTable(cte.query, cte.columns, scope),
				);
			}
			const body = this.body(q.body, q.orderBy, scope);
			if (q.withTies && q.orderBy.length === 0) throw bindError("WITH TIES cannot be specified without ORDER BY clause");
			return { ...body, limit: count === null ? null : Number(count), offset: skip, withTies: q.withTies === true };
		});
	}

	/** A query as part of another: without the columns to sort by, and in no particular order. */
	relationOf(q: BoundQuery): BoundRelation {
		const plan = this.limited(q);
		const n = q.columns.length;
		return this.settled({ plan: n === plan.schema.length ? plan : project(plan, inputs(plan.schema.slice(0, n))), columns: q.columns });
	}

	/** A query whose rows come out in the order it asks for. */
	ordered(q: BoundQuery): BoundRelation {
		const plan = q.limit === null && q.offset === 0 ? sort(q.plan, q.orderBy) : this.limited(q);
		const n = q.columns.length;
		return this.settled({ plan: n === plan.schema.length ? plan : project(plan, inputs(plan.schema.slice(0, n))), columns: q.columns });
	}

	limited(q: BoundQuery): Plan {
		if (q.limit === null && q.offset === 0) return q.plan;
		const count = q.limit ?? Number.POSITIVE_INFINITY;
		return q.orderBy.length === 0
			? limit(q.plan, count, q.offset)
			: topN(q.plan, { group: [], orderBy: q.orderBy, limit: count, offset: q.offset, withTies: q.withTies });
	}

	/** Gives columns that are still without a type the type VARCHAR. */
	settled(r: BoundRelation): BoundRelation {
		if (!r.columns.some((c) => c.type.kind === "unknown")) return r;
		const types = r.columns.map((c) => (c.type.kind === "unknown" ? DataType.varchar : c.type));
		return { plan: this.retype(r.plan, types, Context.Implicit), columns: r.columns.map((c, i) => ({ ...c, type: types[i]! })) };
	}

	/** Casts the first columns of a plan. Literals take the type directly. */
	retype(plan: Plan, types: readonly DataType[], context: (typeof Context)[keyof typeof Context]): Plan {
		if (types.every((t, i) => plan.schema[i]!.type.equals(t) && t.kind !== "unknown")) return plan;
		const names = plan.schema.map((f) => f.name);
		const castAll = (list: readonly BoundExpr[]) => list.map((e, i) => (types[i] === undefined ? e : this.cast(e, types[i], context)));
		if (plan.kind === "project") return project(plan.input, castAll(plan.exprs), names);
		const schema: Field[] = plan.schema.map((f, i) => ({ name: f.name, type: types[i] ?? f.type }));
		if (plan.kind === "values") return values(schema, plan.rows.map(castAll));
		if (plan.kind === "union") return unionAll(plan.inputs.map((x) => this.retype(x, types, context)));
		if ((plan.kind === "topN" || plan.kind === "limit" || plan.kind === "sort") && plan.schema.some((f) => f.type.kind === "unknown")) {
			const from = this.retype(plan.input, types, context);
			return { ...plan, input: from, schema: from.schema };
		}
		return project(plan, castAll(inputs(plan.schema)), names);
	}

	protected subquery(q: Query): BoundRelation {
		return this.relationOf(this.query(q, this.scope));
	}

	protected orderedSubquery(q: Query): BoundRelation & { readonly orderBy: readonly SortKey[] } {
		const bound = this.query(q, this.scope);
		return { ...this.settled({ plan: this.limited(bound), columns: bound.columns }), orderBy: bound.orderBy };
	}

	private commonTable(q: Query, names: readonly string[], scope: Scope): CommonTable {
		const { plan, columns } = this.relationOf(this.query(q, scope));
		return { plan: share(plan), columns: renamed(columns, names, "WITH query") };
	}

	private changelog(name: Name, key: readonly string[] | undefined, scope: Scope): CommonTable {
		const inner = new Scope(scope);
		const plan = this.within(inner, () => this.table({ kind: "table", name, at: 0 }, inner));
		const keys = key?.map((k) => {
			const [index] = inner.resolve([k]);
			if (inner.columns[index!]!.hidden) throw bindError(`Changelog key column "${k}" must not be hidden`);
			return index!;
		});
		const kept = inner.columns.flatMap((c, i) => (c.hidden ? [] : [i]));
		const input = project(
			plan,
			kept.map((i) => inputs(plan.schema)[i]!),
		);
		const added = [visible("changelog_op", DataType.int2), { name: "_changelog_row_id", type: DataType.serial, hidden: true }];
		const node: Plan = {
			kind: "changelog",
			input,
			schema: [...input.schema, ...added.map((c) => ({ name: c.name, type: c.type }))],
			...(keys === undefined ? {} : { key: keys.map((k) => kept.indexOf(k)) }),
		};
		return { plan: share(node), columns: [...kept.map((i) => inner.columns[i]!), ...added] };
	}

	private body(body: SetExpr, orderBy: readonly OrderBy[], scope: Scope): Body {
		switch (body.kind) {
			case "select":
				return this.select(body, orderBy, scope);
			case "query": {
				const inner = this.relationOf(this.query(body.query, scope));
				return this.sorted(inner, orderBy);
			}
			case "values":
				return this.sorted(this.values(body.rows, scope), orderBy);
			case "setop":
				return this.sorted(this.setOperation(body, scope), orderBy);
		}
	}

	/** ORDER BY of something that has only output columns. */
	private sorted(r: BoundRelation, orderBy: readonly OrderBy[]): Body {
		if (orderBy.length === 0) return { ...r, orderBy: [] };
		const { plan, columns } = this.settled(r);
		const keys = orderBy.map((o): SortKey => {
			const at = outputColumn(
				o.expr,
				columns.map((c) => c.name),
				"ORDER BY",
			);
			if (at === null)
				throw new RisingWaveError(
					SqlState.UndefinedColumn,
					"ORDER BY of a set operation or of VALUES can only use the names and positions of its columns",
				);
			return { column: at, desc: o.desc, nullsFirst: o.nullsFirst ?? o.desc };
		});
		return { plan, columns, orderBy: keys };
	}

	/** Rows of VALUES, or of INSERT when the types they go into are known. */
	values(rows: readonly (readonly Expr[])[], parent: Scope | null, targets?: readonly DataType[]): BoundRelation {
		const width = rows[0]!.length;
		if (rows.some((r) => r.length !== width)) throw new RisingWaveError(SqlState.SyntaxError, "VALUES lists must all be the same length");
		const scope = new Scope(parent);
		scope.clause = targets === undefined ? "VALUES" : "INSERT";
		return this.within(scope, () => {
			const bound = rows.map((r) => r.map((e) => this.bind(e)));
			const types = targets?.slice(0, width) ?? Array.from({ length: width }, (_, i) => commonType(bound.map((r) => r[i]!.type)));
			const context = targets === undefined ? Context.Implicit : Context.Assign;
			const cast = bound.map((r) => r.map((e, i) => (types[i] === undefined ? e : this.cast(e, types[i], context))));
			const columns = types.map((t, i) => visible(`*VALUES*_0.column_${i}`, t));
			if (cast.some((r) => r.some((e) => hasSubquery(e) || hasSet(e)))) {
				const parts = cast.map((r) => {
					const [plan, exprs] = this.lower(ONE_ROW, r);
					const [set, done] = this.sets(plan, exprs);
					return project(
						set,
						done,
						columns.map((c) => c.name),
					);
				});
				return { plan: unionAll(parts), columns };
			}
			return { plan: values(columns, cast), columns };
		});
	}

	private setOperation(body: Extract<SetExpr, { kind: "setop" }>, scope: Scope): BoundRelation {
		// A long chain of UNION ALL is bound without recursion.
		const parts: SetExpr[] = [];
		let first: SetExpr = body;
		while (
			first.kind === "setop" &&
			first.op === body.op &&
			first.all === body.all &&
			first.corresponding === body.corresponding &&
			(body.op === "union" || first === body)
		) {
			parts.push(first.right);
			first = first.left;
		}
		parts.push(first);
		let sides = parts.reverse().map((p) => {
			const b = this.body(p, [], scope);
			return { plan: b.plan, columns: b.columns } as BoundRelation;
		});
		if (body.corresponding !== undefined) {
			const [left, right] = sides as [BoundRelation, BoundRelation];
			const names =
				body.corresponding === true
					? left.columns.map((c) => c.name).filter((n) => right.columns.some((c) => c.name === n))
					: body.corresponding;
			if (names.length === 0) throw bindError("CORRESPONDING found no columns with the same name on both sides");
			sides = sides.map((s) => {
				const picked = names.map((n) => {
					const i = s.columns.findIndex((c) => c.name === n);
					if (i === -1) throw bindError(`column "${n}" of CORRESPONDING is not on both sides`);
					return i;
				});
				return {
					plan: project(
						s.plan,
						picked.map((i) => inputs(s.plan.schema)[i]!),
					),
					columns: picked.map((i) => s.columns[i]!),
				};
			});
		}
		const width = sides[0]!.columns.length;
		const label = body.op.toUpperCase();
		if (sides.some((s) => s.columns.length !== width))
			throw new RisingWaveError(SqlState.SyntaxError, `each ${label} query must have the same number of columns`);
		const types = Array.from({ length: width }, (_, i) => commonType(sides.map((s) => s.columns[i]!.type)));
		const columns = sides[0]!.columns.map((c, i) => visible(c.name, types[i]!));
		const plans = sides.map((s) => this.retype(s.plan, types, Context.Implicit));
		const all = types.map((_, i) => i);
		if (body.op === "union") {
			const plan = unionAll(plans);
			return { plan: body.all ? plan : aggregate(plan, all, [], false), columns };
		}
		if (body.all) throw notSupported(`${label} ALL`);
		const on = conjunction(types.map((t, i) => this.call("is_not_distinct_from", input(i, t), input(i + width, t))));
		return { plan: aggregate(join(body.op === "except" ? "anti" : "semi", plans[0]!, plans[1]!, on), all, [], false), columns };
	}

	// ---- SELECT ----

	private select(s: Select, orderBy: readonly OrderBy[], parent: Scope): Body {
		const scope = new Scope(parent);
		let plan = this.from(s.from, scope);
		return this.within(scope, () => {
			for (const w of s.windows) {
				if (scope.windows.has(w.name)) throw bindError(`window "${w.name}" is already defined`);
				scope.windows.set(w.name, w.spec);
			}
			const items = this.items(s.items);
			const names = items.map((i) => i.name);
			const where = s.where === undefined ? null : this.inClause("WHERE", () => this.condition(s.where!, "WHERE"));
			const groups = this.inClause("GROUP BY", () => this.groups(s.groupBy, items));
			const having = s.having === undefined ? null : this.inClause("HAVING", () => this.condition(s.having!, "HAVING"));

			// Everything the output needs, in one list that later steps rewrite together.
			let exprs: BoundExpr[] = items.map((i) => i.expr);
			const extra = (e: BoundExpr): number => {
				const known = isVolatile(e) || hasSubquery(e) ? -1 : exprs.findIndex((x) => sameExpr(x, e));
				return known === -1 ? exprs.push(e) - 1 : known;
			};
			const on =
				Array.isArray(s.distinct) &&
				s.distinct.map((e) => {
					const at = outputColumn(e, names, "DISTINCT ON");
					return at ?? extra(typed(this.bind(e)));
				});
			const keys = this.inClause("ORDER BY", () =>
				orderBy.map(
					(o): SortKey => ({
						column: outputColumn(o.expr, names, "ORDER BY") ?? extra(typed(this.bind(o.expr))),
						desc: o.desc,
						nullsFirst: o.nullsFirst ?? o.desc,
					}),
				),
			);
			if (s.distinct === "all" && keys.some((k) => k.column >= items.length)) {
				throw bindError("for SELECT DISTINCT, ORDER BY expressions must appear in select list");
			}

			if (where !== null) plan = this.filtered(plan, where);
			const grouped = s.groupBy.length > 0 || having !== null || exprs.some(hasAgg);
			if (grouped) {
				[plan, exprs] = this.grouped(plan, groups, having === null ? exprs : [...exprs, having]);
				if (having !== null) plan = this.filtered(plan, exprs.pop()!);
			}
			if (exprs.some(hasWindow)) [plan, exprs] = this.windows(plan, exprs);
			if (exprs.some(hasSubquery)) [plan, exprs] = this.lower(plan, exprs);
			if (exprs.some(hasSet)) [plan, exprs] = this.sets(plan, exprs);
			const settle = s.distinct !== undefined || keys.length > 0;
			if (settle) exprs = exprs.map(typed);
			plan = project(plan, exprs, names);
			const columns = items.map(
				(item, i): ScopeColumn => ({ ...visible(item.name, exprs[i]!.type), ...(item.nameless ? { nameless: true } : {}) }),
			);
			if (s.distinct === "all")
				plan = aggregate(
					plan,
					columns.map((_, i) => i),
					[],
					false,
				);
			else if (on !== false && on !== undefined) {
				if (keys.length > 0 && !keys.slice(0, new Set(on).size).every((k) => on.includes(k.column))) {
					throw bindError("SELECT DISTINCT ON expressions must match initial ORDER BY expressions");
				}
				plan = topN(plan, {
					group: [...new Set(on)],
					orderBy: keys.filter((k) => !on.includes(k.column)),
					limit: 1,
					offset: 0,
					withTies: false,
				});
			}
			return { plan, columns, orderBy: keys };
		});
	}

	/** Binds a select list. */
	items(list: readonly SelectItem[]): Item[] {
		const { scope } = this;
		const out: Item[] = [];
		const column = (i: number): Item => ({ expr: input(i, scope.columns[i]!.type), name: scope.columns[i]!.name });
		const excluded = (except: readonly Expr[]): Set<number> => {
			const set = new Set<number>();
			for (const e of except) {
				const bound = this.bind(e);
				if (bound.kind !== "input") throw bindError("Only support column name in except list");
				if (set.has(bound.index)) throw bindError("Duplicate entry in except list");
				set.add(bound.index);
			}
			return set;
		};
		for (const item of list) {
			switch (item.kind) {
				case "star": {
					if (scope.relations.length === 0) throw bindError("SELECT * with no tables specified is not valid");
					const skip = excluded(item.except);
					// Columns that a join made one come first.
					const merged = new Set<number>();
					for (const g of [...scope.groups].reverse()) {
						for (const c of g.columns) merged.add(c);
						const refs = scope.groupColumns(g).map((i) => input(i, scope.columns[i]!.type));
						if (![...g.columns].some((c) => skip.has(c)))
							out.push({ expr: refs.length === 1 ? refs[0]! : this.call("coalesce", ...refs), name: g.name });
					}
					for (const [i, c] of scope.columns.entries()) if (!c.hidden && !merged.has(i) && !skip.has(i)) out.push(column(i));
					break;
				}
				case "qualifiedStar": {
					const skip = excluded(item.except);
					const r = scope.relation(item.path.at(-1)!, item.path.length > 1 ? item.path.at(-2)! : null);
					for (let i = r.from; i < r.to; i++) if (!scope.columns[i]!.hidden && !skip.has(i)) out.push(column(i));
					break;
				}
				case "exprStar": {
					let e = this.bind(item.expr);
					for (const name of item.path) e = this.field(e, name);
					if (e.type.kind !== "struct") throw bindError(`type "${e.type}" is not composite`);
					for (const [i, f] of e.type.fields!.entries()) {
						const name = f.name === "" ? `f${i + 1}` : f.name;
						out.push({ expr: this.field(e, name), name });
					}
					break;
				}
				case "expr": {
					const name = item.alias ?? columnName(item.expr);
					const expr = this.bind(item.expr);
					out.push(name === undefined ? { expr, name: UNNAMED, nameless: true } : { expr, name });
				}
			}
		}
		return out;
	}

	/** GROUP BY: the expressions, and which of them each grouping set uses. */
	private groups(list: readonly Expr[], items: readonly Item[]): { keys: BoundExpr[]; sets: number[][] | null } {
		const keys: BoundExpr[] = [];
		const add = (e: BoundExpr): number => {
			const known = keys.findIndex((k) => sameExpr(k, e));
			return known === -1 ? keys.push(e) - 1 : known;
		};
		const bind = (e: Expr): number => {
			let bound: BoundExpr;
			try {
				bound = this.bind(e);
			} catch (error) {
				if (e.kind !== "column" || e.path.length !== 1) throw error;
				const matches = items.filter((i) => i.name === e.path[0]);
				if (matches.length === 0) throw error;
				if (matches.length > 1) throw new RisingWaveError(SqlState.AmbiguousColumn, `GROUP BY "${e.path[0]}" is ambiguous`);
				bound = matches[0]!.expr;
			}
			if (bound.kind === "literal" && e.kind !== "column") {
				if (bound.type.kind !== "int4") throw bindError("non-integer constant in GROUP BY");
				const item = items[(bound.value as number) - 1];
				if (item === undefined) throw bindError(`GROUP BY position ${String(bound.value)} is not in select list`);
				bound = item.expr;
			}
			if (hasAgg(bound)) throw new RisingWaveError(SqlState.GroupingError, "aggregate functions are not allowed in GROUP BY");
			if (hasWindow(bound)) throw new RisingWaveError(SqlState.WindowingError, "window functions are not allowed in GROUP BY");
			return add(typed(bound));
		};
		const special = list.find((e) => e.kind === "groupingSets" || e.kind === "rollup" || e.kind === "cube");
		if (special === undefined) {
			for (const e of list) bind(e);
			return { keys, sets: null };
		}
		if (list.length > 1) throw notSupported("more than one grouping item in GROUP BY");
		const parts = (special as Extract<Expr, { kind: "cube" }>).sets.map((set) => set.map(bind));
		const sets: number[][] = [];
		if (special.kind === "groupingSets") sets.push(...parts);
		else if (special.kind === "rollup") for (let n = parts.length; n >= 0; n--) sets.push(parts.slice(0, n).flat());
		else {
			if (parts.length > 12) throw notSupported("CUBE of more than 12 elements");
			for (let mask = 2 ** parts.length - 1; mask >= 0; mask--)
				sets.push(parts.filter((_, i) => mask & (2 ** (parts.length - 1 - i))).flat());
		}
		return { keys, sets: sets.map((x) => [...new Set(x)]) };
	}

	protected grouping(args: BoundExpr[]): BoundExpr {
		return { kind: "call", type: DataType.int4, fn: theFunction("grouping"), args, zone: this.zone };
	}

	/** Groups the rows, and rewrites expressions to read the groups. */
	private grouped(
		plan: Plan,
		{ keys, sets }: { keys: BoundExpr[]; sets: number[][] | null },
		exprs: readonly BoundExpr[],
	): [Plan, BoundExpr[]] {
		const { scope } = this;
		const calls: AggCall[] = [];
		const collect = (e: BoundExpr): void => {
			some(e, (x) => {
				if (x.kind === "agg" && !calls.some((c) => sameExpr(c, x))) calls.push(x);
				return false;
			});
		};
		for (const e of exprs) collect(e);

		const columns: BoundExpr[] = [...keys];
		const add = (e: BoundExpr): BoundExpr => {
			let at = isVolatile(e) ? -1 : columns.findIndex((c) => sameExpr(c, e));
			if (at === -1) at = columns.push(e) - 1;
			return input(at, e.type);
		};
		const orders = (list: readonly OrderExpr[]) => list.map((o) => ({ ...o, expr: add(o.expr) }));
		const aggs = calls.map(
			(c): AggCall => ({
				...c,
				args: c.args.map(add),
				orderBy: orders(c.orderBy),
				...(c.filter === undefined ? {} : { filter: add(c.filter) }),
			}),
		);
		if (columns.some(hasSet)) throw notSupported("table functions in GROUP BY or in the arguments of an aggregate");
		const [base, lowered] = this.lower(plan, columns);
		let from: Plan = project(base, lowered);
		const n = keys.length;
		let groupKeys = keys.map((_, i) => i);
		if (sets !== null) {
			// Keys that no set uses stay out.
			const e = expand(from, sets);
			from = e;
			groupKeys = keys.map((_, i) => (e.keys.includes(i) ? columns.length + e.keys.indexOf(i) : i));
			groupKeys.push(e.schema.length - 1);
		}
		const grouped = aggregate(from, groupKeys, aggs, sets === null && n === 0);
		const flag = n;
		const firstAgg = groupKeys.length;
		const missing = (name: string) =>
			new RisingWaveError(
				SqlState.GroupingError,
				`column "${name}" must appear in the GROUP BY clause or be used in an aggregate function`,
			);
		const change = (e: BoundExpr): BoundExpr =>
			rewrite(e, (x) => {
				if (x.kind === "agg") return input(firstAgg + calls.findIndex((c) => sameExpr(c, x)), x.type);
				if (x.kind === "call" && x.fn === theFunction("grouping")) {
					const at = x.args.map((a) => keys.findIndex((k) => sameExpr(k, a)));
					if (at.includes(-1) || sets === null)
						throw new RisingWaveError(
							SqlState.GroupingError,
							"arguments to GROUPING must be grouping expressions of the associated query level",
						);
					const masks = sets.map((set) => at.reduce((mask, k) => mask * 2 + (set.includes(k) ? 0 : 1), 0));
					const pick = { ...theFunction("grouping"), params: [DataType.int8], strict: true, impl: (f: bigint) => masks[Number(f)]! };
					return { ...x, fn: pick, args: [input(flag, DataType.int8)] };
				}
				const key = keys.findIndex((k) => sameExpr(k, x));
				if (key !== -1) return input(key, x.type);
				if (x.kind === "input") throw missing(scope.columns[x.index]?.name ?? "?");
				if (x.kind === "subquery") {
					const inner = mapOuter(x.plan, scope.id, (index, type) => {
						const at = keys.findIndex((k) => k.kind === "input" && k.index === index);
						if (at === -1) throw missing(scope.columns[index]?.name ?? "?");
						return { kind: "outer", type, scope: scope.id, index: at };
					});
					return { ...x, plan: inner, ...(x.left === undefined ? {} : { left: change(x.left) }) };
				}
				return undefined;
			});
		return [grouped, exprs.map(change)];
	}

	/** Computes window functions and rewrites expressions to read their results. */
	private windows(plan: Plan, exprs: readonly BoundExpr[]): [Plan, BoundExpr[]] {
		const calls: WindowCall[] = [];
		for (const e of exprs) {
			some(e, (x) => {
				if (x.kind === "window" && !calls.some((c) => sameExpr(c, x))) calls.push(x);
				return false;
			});
		}
		const columns: BoundExpr[] = inputs(plan.schema);
		const add = (e: BoundExpr): number => {
			if (hasWindow(e)) throw new RisingWaveError(SqlState.WindowingError, "window function calls cannot be nested");
			const at = isVolatile(e) ? -1 : columns.findIndex((c) => sameExpr(c, e));
			return at === -1 ? columns.push(e) - 1 : at;
		};
		const ready = calls.map((c) => ({
			call: { ...c, args: c.args.map((a) => input(add(a), a.type)) } as WindowCall,
			partition: [...new Set(c.partitionBy.map(add))],
			order: c.orderBy.map((o): SortKey => ({ column: add(o.expr), desc: o.desc, nullsFirst: o.nullsFirst })),
		}));
		const width = plan.schema.length;
		const [base, lowered] = this.lower(plan, columns);
		let current: Plan = lowered.length === width && base === plan ? plan : project(base, lowered);
		const place = new Map<number, number>();
		const same = (a: (typeof ready)[number], b: (typeof ready)[number]) =>
			a.partition.length === b.partition.length &&
			a.partition.every((p, i) => p === b.partition[i]) &&
			a.order.length === b.order.length &&
			a.order.every((k, i) => k.column === b.order[i]!.column && k.desc === b.order[i]!.desc && k.nullsFirst === b.order[i]!.nullsFirst);
		for (const [i, r] of ready.entries()) {
			if (place.has(i)) continue;
			const together = ready.flatMap((x, j) => (!place.has(j) && same(x, r) ? [j] : []));
			for (const [k, j] of together.entries()) place.set(j, current.schema.length + k);
			current = over(
				current,
				together.map((j) => ready[j]!.call),
				r.partition,
				r.order,
			);
		}
		const change = (e: BoundExpr) =>
			rewrite(e, (x) => (x.kind === "window" ? input(place.get(calls.findIndex((c) => sameExpr(c, x)))!, x.type) : undefined));
		return [current, exprs.map(change)];
	}

	/** Runs set-returning functions, innermost first. */
	private sets(plan: Plan, exprs: readonly BoundExpr[]): [Plan, BoundExpr[]] {
		let current = plan;
		let rest = [...exprs];
		while (rest.some(hasSet)) {
			const calls: SetCall[] = [];
			for (const e of rest) {
				some(e, (x) => {
					if (x.kind === "set" && !x.args.some(hasSet)) calls.push(x);
					return false;
				});
			}
			const width = current.schema.length;
			current = projectSet(current, calls);
			rest = rest.map((e) =>
				rewrite(e, (x) => (x.kind === "set" && calls.includes(x) ? input(width + calls.indexOf(x), x.type) : undefined)),
			);
		}
		return [current, rest];
	}

	// ---- subqueries in expressions ----

	/** Joins the subqueries of expressions to the plan. Columns that are there keep their places. */
	lower(plan: Plan, exprs: readonly BoundExpr[]): [Plan, BoundExpr[]] {
		if (!exprs.some(hasSubquery)) return [plan, [...exprs]];
		let current = plan;
		const single = (right: Plan, scope: number, type: DataType): BoundExpr => {
			const at = current.schema.length;
			current = apply("left", current, right, TRUE, scope, true);
			return input(at, type);
		};
		const change = (e: BoundExpr): BoundExpr =>
			rewrite(e, (x) => {
				if (x.kind !== "subquery") return undefined;
				const zero = literal(DataType.int8, 0n);
				const { type } = x.plan.schema[0] ?? { type: DataType.int4 };
				switch (x.mode) {
					case "scalar":
						return single(maxOneRow(x.plan), x.scope, x.type);
					case "exists":
						return this.call("greater_than", single(aggregate(x.plan, [], [this.builtinAgg("count", [])]), x.scope, DataType.int8), zero);
					case "array": {
						const order = x.orderBy!.map((k) => ({
							expr: input(k.column, x.plan.schema[k.column]!.type),
							desc: k.desc,
							nullsFirst: k.nullsFirst,
						}));
						const list = single(
							aggregate(x.plan, [], [{ ...this.builtinAgg("array_agg", [input(0, type)]), orderBy: order }]),
							x.scope,
							x.type,
						);
						return this.call("coalesce", list, literal(x.type, []));
					}
					case "in": {
						const left = this.outerCopy(change(x.left!), x.scope);
						const fits = substitute(x.test!, [left, ...inputs(x.plan.schema)]);
						const test = project(x.plan, [fits]);
						const t = input(0, DataType.boolean);
						const counts = aggregate(test, [], [this.builtinAgg("bool_or", [t]), this.builtinAgg("count", [], this.call("is_unknown", t))]);
						const any = single(counts, x.scope, DataType.boolean) as Extract<BoundExpr, { kind: "input" }>;
						const unknown = this.call("greater_than", input(any.index + 1, DataType.int8), zero);
						return this.call(
							"case",
							this.call("is_true", any),
							TRUE,
							unknown,
							literal(DataType.boolean, null),
							literal(DataType.boolean, false),
						);
					}
				}
			});
		const out = exprs.map(change);
		return [current, out];
	}

	private outerCopy(e: BoundExpr, scope: number): BoundExpr {
		return rewrite(e, (x) => (x.kind === "input" ? { kind: "outer", type: x.type, scope, index: x.index } : undefined));
	}

	/** Keeps the rows for which a condition holds. EXISTS and IN become semi joins. */
	filtered(plan: Plan, condition: BoundExpr): Plan {
		const plain: BoundExpr[] = [];
		const joins: { sub: Subquery; anti: boolean }[] = [];
		const mixed: BoundExpr[] = [];
		for (const c of conjuncts(condition)) {
			const negated = c.kind === "call" && c.fn.name === "not";
			const sub = negated ? (c as Call).args[0]! : c;
			const simple =
				sub.kind === "subquery" &&
				(sub.mode === "exists" || (sub.mode === "in" && !hasSubquery(sub.left!) && (!negated || (sub.test as Call).fn.name === "equal")));
			if (simple) joins.push({ sub, anti: negated });
			else if (hasSubquery(c)) mixed.push(c);
			else plain.push(c);
		}
		let out = filter(plan, conjunction(plain));
		for (const { sub, anti } of joins) {
			let on = sub.mode === "exists" ? TRUE : substitute(sub.test!, [sub.left!, ...inputs(sub.plan.schema, out.schema.length)]);
			// NOT IN passes only when every comparison is false. Both true and unknown exclude the outer row.
			if (anti && sub.mode === "in") on = this.call("is_not_false", on);
			out = apply(anti ? "anti" : "semi", out, sub.plan, on, sub.scope, false);
		}
		if (mixed.length === 0) return out;
		const [lowered, rest] = this.lower(out, mixed);
		return filter(lowered, conjunction(rest));
	}

	// ---- FROM ----

	from(refs: readonly TableRef[], scope: Scope): Plan {
		let plan: Plan | null = null;
		for (const ref of refs) {
			const inner = new Scope(scope, scope.outside);
			const right = this.relation(ref, inner);
			plan = plan === null ? right : this.combine("inner", plan, right, TRUE, scope.id);
			scope.merge(inner);
		}
		return plan ?? ONE_ROW;
	}

	private combine(
		type: "inner" | "left" | "right" | "full",
		left: Plan,
		right: Plan,
		on: BoundExpr,
		scope: number,
		options: { asOf?: boolean } = {},
	): Plan {
		const temporal = right.kind === "scan" && right.temporal === true;
		if (!refersTo(right, scope)) return join(type, left, right, on, { ...options, ...(temporal ? { temporal } : {}) });
		if (type !== "inner" && type !== "left") throw bindError("The combining JOIN type must be INNER or LEFT for a LATERAL reference.");
		return apply(type, left, right, on, scope, false);
	}

	/** Binds one item of FROM and adds its columns to the scope. */
	private relation(ref: TableRef, scope: Scope): Plan {
		switch (ref.kind) {
			case "table":
				return this.table(ref, scope);
			case "derived": {
				const bound = this.relationOf(this.query(ref.query, ref.lateral ? scope : scope.outside));
				const columns = renamed(fieldsOf(bound.columns), ref.alias?.columns ?? [], "table");
				scope.add(ref.alias?.name ?? "", null, true, columns);
				return bound.plan;
			}
			case "function":
				return this.function(ref.call, ref.ordinality, ref.alias, scope);
			case "join":
				return this.join(ref, scope);
		}
	}

	private join(ref: JoinRef, scope: Scope): Plan {
		const left = this.relation(ref.left, scope);
		const inner = new Scope(scope, scope.outside);
		const right = this.relation(ref.right, inner);
		const width = scope.columns.length;
		const kind = ref.type === "cross" || ref.type === "asof" ? "inner" : ref.type === "asofLeft" ? "left" : ref.type;
		const options = ref.type === "asof" || ref.type === "asofLeft" ? { asOf: true } : {};
		if (ref.using === undefined && ref.natural !== true) {
			scope.merge(inner);
			const on = ref.on === undefined ? TRUE : this.within(scope, () => this.inClause("JOIN ON", () => this.condition(ref.on!, "JOIN ON")));
			if (!hasSubquery(on)) return this.combine(kind, left, right, on, scope.id, options);
			if (kind !== "inner" || ref.type === "asof") throw notSupported("a subquery in the condition of an outer join");
			return this.filtered(this.combine(kind, left, right, TRUE, scope.id), on);
		}
		const shown = (s: Scope) => new Set(s.columns.filter((c) => !c.hidden).map((c) => c.name));
		const names = ref.using ?? [...shown(inner)].filter((n) => shown(scope).has(n)).sort();
		const pairs: { l: number[]; r: number[]; all: [number, number] }[] = [];
		for (const n of names) {
			for (const [s, side] of [
				[scope, "left"],
				[inner, "right"],
			] as const) {
				if (!s.columns.some((c) => c.name === n)) {
					throw new RisingWaveError(SqlState.UndefinedColumn, `column "${n}" specified in USING clause does not exist in ${side} table`);
				}
			}
			const l = scope.find(n);
			const r = inner.find(n);
			pairs.push({ l, r, all: [scope.columns.findIndex((c) => c.name === n), width + inner.columns.findIndex((c) => c.name === n)] });
		}
		scope.merge(inner);
		const value = (at: number[], shift: number) => {
			const refs = at.map((i) => input(i + shift, scope.columns[i + shift]!.type));
			return refs.length === 1 ? refs[0]! : this.call("coalesce", ...refs);
		};
		const on = conjunction(pairs.map((p) => this.call("equal", value(p.l, 0), value(p.r, width))));
		for (const p of pairs) scope.unite(p.all[0], p.all[1], kind === "full" ? null : kind === "right" ? p.all[1] : p.all[0]);
		return this.combine(kind, left, right, on, scope.id, options);
	}

	private table(ref: Extract<TableRef, { kind: "table" }>, scope: Scope): Plan {
		const alias = ref.alias?.name;
		const add = (columns: readonly ScopeColumn[], name: string, schema: string | null, common = false) => {
			const written = common ? null : alias === undefined && ref.name.length > 1 ? ref.name.at(-2)! : "";
			scope.add(
				alias ?? name,
				alias === undefined ? schema : null,
				alias !== undefined,
				renamed(columns, ref.alias?.columns ?? [], "table"),
				written,
			);
		};
		if (ref.name.length === 1) {
			const cte = scope.cte(ref.name[0]!);
			if (cte !== undefined) {
				add(cte.columns, ref.name[0]!, null, true);
				return cte.plan;
			}
		}
		const { catalog } = this.session;
		const found = catalog.findRelation(ref.name, this.names);
		const system = ref.name.length === 1 || found === undefined ? catalog.findSystemTable(ref.name, this.names) : undefined;
		if (system !== undefined) {
			add(system.columns, system.name, system.schema);
			return { kind: "systemScan", table: system, schema: system.columns };
		}
		if (found === undefined || found.kind === "sink" || found.kind === "subscription" || this.session.isBeingMade(found.id)) {
			throw new RisingWaveError(SqlState.UndefinedTable, `table or source not found: ${ref.name.join(".")}`);
		}
		const known = found.columns.flatMap((c, i) => (c.since === undefined || c.since < this.reader ? [i] : []));
		// Definitions that exist already were allowed when they were made.
		if (this.reader === Number.POSITIVE_INFINITY) this.checkRead(found);
		// A definition goes on with the types that the columns had when it was made.
		const types = known.map((i) => found.columns[i]!.before?.find((b) => this.reader <= b.last)?.type ?? found.columns[i]!.type);
		add(
			known.map((c, i) => ({ name: found.columns[c]!.name, type: types[i]!, hidden: found.columns[c]!.hidden })),
			found.name,
			found.schema,
		);
		const plan = this.object(found, alias ?? found.name, known, ref.asOf);
		if (known.every((c, i) => found.columns[c]!.type === types[i])) return plan;
		return project(
			plan,
			inputs(plan.schema).map((e, i) => (e.type === types[i] ? e : reshape(e, types[i]!))),
		);
	}

	private checkRead(o: RelationObject): void {
		const { catalog } = this.session;
		catalog.require(this.names.user, o, o.kind, "select");
		if (o.database === this.session.database) return;
		if (this.streaming && o.kind === "source") throw denied(`SOURCE "${o.name}" is not allowed for cross-db access`);
		catalog.require(this.names.user, catalog.database(o.database), "database", "connect");
	}

	/** Plan that reads a table, view or source of the catalog. */
	object(o: Exclude<RelationObject, { kind: "sink" | "subscription" }>, label: string, columns: readonly number[], asOf?: AsOf): Plan {
		this.dependsOn.add(o.id);
		if (o.kind === "view") {
			if (asOf !== undefined) throw notSupported("FOR SYSTEM_TIME AS OF on a view");
			let plan = this.views.get(o.id);
			if (plan === undefined) {
				const { names, scope, reader } = this;
				this.names = { database: o.database, searchPath: o.searchPath, user: o.owner };
				this.reader = o.id;
				plan = share(this.relationOf(this.query(o.query, null)).plan);
				this.names = names;
				this.scope = scope;
				this.reader = reader;
				this.views.set(o.id, plan);
			}
			return plan;
		}
		if (o.kind === "source") {
			if (asOf !== undefined) throw notSupported("FOR SYSTEM_TIME AS OF on a source");
			return { kind: "sourceScan", source: o, columns, schema: columns.map((c) => o.columns[c]!) };
		}
		const table: StoredRelation = o as StoredRelation | MaterializedViewObject;
		if (asOf === undefined) return scan(table, label, { columns });
		if (asOf.kind === "proctime") {
			if (!this.streaming) throw notSupported("a temporal join in a batch query", "Use it in a materialized view or a sink.");
			return scan(table, label, { columns, temporal: true });
		}
		if (this.streaming) throw notSupported("reading old data in a streaming query");
		if (asOf.kind !== "seconds" && asOf.kind !== "text") this.session.onlyOnce = true;
		return scan(table, label, { columns, asOf: pastTime(asOf) });
	}

	/** A function in FROM. */
	private function(call: FuncCall, ordinality: boolean, alias: TableAlias | undefined, scope: Scope): Plan {
		const name = call.name.at(-1)!;
		if (call.name.length === 1) {
			if (name === "tumble" || name === "hop") return this.timeWindow(name, call, alias, scope);
			if (name === "gap_fill") return this.gapFill(call, alias, scope);
			if (name === "watermark") return this.watermark(call, alias, scope);
		}
		const inner = new Scope(scope, scope.outside);
		inner.clause = "FROM";
		const e = this.within(inner, () => typed(this.bind(call)));
		if (hasSubquery(e)) throw notSupported("a subquery as argument of a table function");
		let plan: Plan;
		if (e.kind === "set") {
			const [base, args] = this.sets(ONE_ROW, e.args);
			plan = projectSet(base, [{ ...e, args }], ordinality);
			if (base !== ONE_ROW) plan = project(plan, inputs(plan.schema).slice(base.schema.length));
		} else {
			if (hasSet(e)) throw notSupported("a table function inside a scalar function in FROM");
			plan = project(ONE_ROW, ordinality ? [e, literal(DataType.int8, 1n)] : [e]);
		}
		const value = input(0, e.type);
		let columns: ScopeColumn[];
		if (e.type.kind === "struct") {
			const names = e.type.fields!.map((f, i) => (f.name === "" ? `f${i + 1}` : f.name));
			columns = names.map((n, i) => visible(n, e.type.fields![i]!.type));
			plan = project(
				plan,
				[...names.map((n) => this.field(value, n)), ...(ordinality ? [input(1, DataType.int8)] : [])],
				[...names, "ordinality"],
			);
		} else {
			columns = [visible(alias?.name ?? name, e.type)];
		}
		if (ordinality) columns.push(visible("ordinality", DataType.int8));
		scope.add(alias?.name ?? name, null, alias !== undefined, renamed(columns, alias?.columns ?? [], "table"));
		return plan;
	}

	/** First argument of a function that takes a table. */
	private tableArgument(call: FuncCall, scope: Scope): { plan: Plan; scope: Scope; name: string } {
		const [arg] = call.args;
		if (arg?.kind !== "column") {
			throw bindError(
				`The 1st arg of window table function should be a table name (incl. source, CTE, view) but not complex structure (subquery, join, another table function). Consider using an intermediate CTE or view as workaround.`,
			);
		}
		const inner = new Scope(scope.outside);
		const plan = this.within(inner, () => this.table({ kind: "table", name: arg.path, at: arg.at }, inner));
		return { plan, scope: inner, name: arg.path.at(-1)! };
	}

	private timeColumn(call: FuncCall, scope: Scope): number {
		const [, arg] = call.args;
		const e = arg?.kind === "column" ? this.within(scope, () => this.bind(arg)) : null;
		if (e?.kind !== "input") {
			throw bindError(
				"The 2st arg of window table function should be a column name but not complex expression. Consider using an intermediate CTE or view as workaround.",
			);
		}
		if (!["timestamptz", "timestamp", "date"].includes(e.type.kind)) {
			throw bindError("The 2st arg of window table function should be a column of type timestamp with time zone, timestamp or date.");
		}
		return e.index;
	}

	private timeWindow(name: string, call: FuncCall, alias: TableAlias | undefined, scope: Scope): Plan {
		const from = this.tableArgument(call, scope);
		const time = this.timeColumn(call, from.scope);
		if (from.scope.columns.some((c) => c.name === "window_start" || c.name === "window_end")) {
			throw bindError("column names `window_start` and `window_end` are not allowed in window table function's input.");
		}
		const intervals = call.args.slice(2).map((a) => {
			const v = this.constant(a, DataType.interval, `the arguments of ${name}`);
			if (v === null) throw bindError(`the arguments of ${name} must not be NULL`);
			return literal(DataType.interval, v);
		});
		const least = name === "tumble" ? 1 : 2;
		if (intervals.length < least || intervals.length > least + 1) throw bindError(`${name} takes ${least + 2} or ${least + 3} arguments`);
		const offset = intervals[least] ?? literal(DataType.interval, Interval.ZERO);
		const { type } = from.scope.columns[time]!;
		const windowType = type.kind === "timestamptz" ? DataType.timestamptz : DataType.timestamp;
		let plan: Plan;
		if (name === "tumble") {
			const start = this.call("tumble_start", input(time, type), intervals[0]!, offset);
			const end = this.call("add", start, intervals[0]!);
			plan = project(
				from.plan,
				[...inputs(from.plan.schema), start, end],
				[...from.plan.schema.map((f) => f.name), "window_start", "window_end"],
			);
		} else {
			// A row without a time is in no window. TUMBLE keeps it, with a window that is NULL.
			plan = filter(hop(from.plan, time, intervals[0]!, intervals[1]!, offset), this.call("is_not_null", input(time, type)));
			const [slide, size] = intervals.map((i) => (i.value as Interval).total()) as [bigint, bigint];
			if (slide <= 0n || size <= 0n || size % slide !== 0n)
				throw bindError(
					`Invalid arguments for HOP window function: window_size ${String(intervals[1]!.value)} cannot be divided by window_slide ${String(intervals[0]!.value)}`,
				);
		}
		const columns = [...from.scope.columns, visible("window_start", windowType), visible("window_end", windowType)];
		scope.add(alias?.name ?? from.name, null, alias !== undefined, renamed(columns, alias?.columns ?? [], "table"));
		return plan;
	}

	private watermark(call: FuncCall, alias: TableAlias | undefined, scope: Scope): Plan {
		const from = this.tableArgument(call, scope);
		const time = this.timeColumn(call, from.scope);
		const [, , delay] = call.args;
		if (delay === undefined || call.args.length !== 3) throw bindError("watermark takes a table, a time column and an expression");
		const { type } = from.scope.columns[time]!;
		const expr = this.cast(
			this.within(from.scope, () => this.bind(delay)),
			type,
		);
		scope.add(alias?.name ?? from.name, null, alias !== undefined, renamed(from.scope.columns, alias?.columns ?? [], "table"));
		return { kind: "watermark", input: from.plan, column: time, expr, schema: from.plan.schema };
	}

	private gapFill(call: FuncCall, alias: TableAlias | undefined, scope: Scope): Plan {
		if (call.args.length < 3) throw bindError("GAP_FILL requires at least 3 arguments: input, time_col, interval");
		const from = this.tableArgument(call, scope);
		const time = this.timeColumn(call, from.scope);
		if (from.scope.columns[time]!.type.kind === "date")
			throw bindError("The 2nd arg of GAP_FILL should be a column of type timestamp or timestamptz");
		const step = this.constant(call.args[2]!, DataType.interval, "the interval of GAP_FILL");
		if (step === null || (step as Interval).total() <= 0n) throw bindError("The gap fill interval must be positive");
		const column = (e: Expr, what: string): number => {
			const bound = this.within(from.scope, () => this.bind(e));
			if (bound.kind !== "input") throw bindError(`${what} argument must be a column reference`);
			return bound.index;
		};
		const fill: { column: number; strategy: "locf" | "interpolate" | "keepnull" }[] = [];
		const partitionBy: number[] = [];
		for (const a of call.args.slice(3)) {
			if (a.kind !== "func") throw bindError("Fill strategy must be a function call like LOCF(col) or PARTITION_BY(col)");
			const strategy = a.name.at(-1)!;
			if (strategy === "partition_by") {
				if (a.args.length === 0) throw bindError("PARTITION_BY requires at least one column argument");
				for (const e of a.args) {
					const c = column(e, "PARTITION_BY");
					if (c === time) throw bindError("PARTITION_BY cannot include the time column");
					if (!partitionBy.includes(c)) partitionBy.push(c);
				}
				continue;
			}
			if (strategy !== "locf" && strategy !== "interpolate" && strategy !== "keepnull")
				throw bindError(`Unsupported fill strategy: ${strategy}`);
			if (a.args.length !== 1) throw bindError(`Fill strategy function ${strategy} expects exactly one argument`);
			const c = column(a.args[0]!, "Fill strategy");
			if (c === time) throw bindError("Cannot apply a fill strategy to the time column");
			const { type } = from.scope.columns[c]!;
			if (strategy === "interpolate" && (!type.isNumeric() || type.kind === "serial"))
				throw bindError(`INTERPOLATE only supports numeric types, got ${type}`);
			fill.push({ column: c, strategy });
		}
		if (fill.some((f) => partitionBy.includes(f.column))) throw bindError("Cannot apply a fill strategy to a PARTITION_BY column");
		scope.add(alias?.name ?? from.name, null, alias !== undefined, renamed(from.scope.columns, alias?.columns ?? [], "table"));
		return {
			kind: "gapFill",
			input: from.plan,
			time,
			interval: literal(DataType.interval, step),
			partitionBy,
			fill,
			schema: from.plan.schema,
		};
	}

	/** Checks the body of a SQL function when it is created. */
	checkFunction(o: FunctionObject): void {
		this.within(new Scope(null), () =>
			this.inline(
				o,
				o.args.map((a) => nullOf(a.type)),
			),
		);
	}

	/** The columns of a subquery that gives a single row, as in `SET (a, b) = (SELECT ...)`. */
	columnsOfSubquery(q: Query, width: number): BoundExpr[] {
		const { plan } = this.subquery(q);
		if (plan.schema.length !== width) throw bindError("number of columns does not match number of values");
		const all = inputs(plan.schema);
		return all.map((e) => ({ kind: "subquery", mode: "scalar", type: e.type, plan: project(plan, [e]), scope: this.scope.id }));
	}

	/** Binds an expression over the columns of one table, for DML and column definitions. */
	overTable<T>(columns: readonly ScopeColumn[], name: string, clause: Scope["clause"], f: (scope: Scope) => T): T {
		const scope = new Scope(null);
		scope.add(name, null, true, columns);
		scope.clause = clause;
		return this.within(scope, () => f(scope));
	}
}

/** Position of the output column that ORDER BY or DISTINCT ON names, or null for another expression. */
function outputColumn(e: Expr, names: readonly string[], clause: string): number | null {
	if (e.kind === "number") {
		const n = Number(e.text);
		if (!Number.isInteger(n) || n < 1 || n > names.length) throw bindError(`Invalid ordinal number in ${clause}: ${e.text}`);
		return n - 1;
	}
	if (e.kind !== "column" || e.path.length !== 1) return null;
	const first = names.indexOf(e.path[0]!);
	if (first === -1) return null;
	if (names.indexOf(e.path[0]!, first + 1) !== -1)
		throw new RisingWaveError(SqlState.AmbiguousColumn, `${clause} "${e.path[0]}" is ambiguous`);
	return first;
}

/** Applies the column names of an alias. */
function renamed(columns: readonly ScopeColumn[], names: readonly string[], what: string): readonly ScopeColumn[] {
	if (names.length === 0) return columns;
	let next = 0;
	const out = columns.map((c) => (c.hidden || next >= names.length ? c : { ...c, name: names[next++]! }));
	if (next < names.length)
		throw new RisingWaveError(SqlState.SyntaxError, `${what} has ${next} columns available but ${names.length} columns specified`);
	return out;
}

function pastTime(asOf: AsOf): number {
	switch (asOf.kind) {
		case "seconds":
			return asOf.value * 1000;
		case "text": {
			const ms = /^\d+$/.test(asOf.value) ? Number(asOf.value) * 1000 : Date.parse(asOf.value);
			if (Number.isNaN(ms)) throw bindError(`invalid time "${asOf.value}" in FOR SYSTEM_TIME AS OF`);
			return ms;
		}
		case "interval":
			return Date.now() - Number(Interval.parse(asOf.value, asOf.unit).total() / 1000n);
		default:
			return Date.now();
	}
}
