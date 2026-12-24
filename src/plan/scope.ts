import { notSupported, RisingWaveError, SqlState } from "../errors.ts";
import type { BoundExpr } from "../expr/expr.ts";
import type { Name, WindowSpec } from "../sql/ast.ts";
import type { DataType } from "../types/data-type.ts";
import type { Plan } from "./plan.ts";

/** A column that expressions can name. Its position in the scope is its position in the row. */
export interface ScopeColumn {
	readonly name: string;
	readonly type: DataType;
	readonly hidden: boolean;
	/** An expression that nobody has given a name. */
	readonly nameless?: boolean;
}

/** A table, view, subquery or function in FROM, with the columns it covers. */
interface Relation {
	readonly name: string;
	readonly schema: string | null;
	readonly alias: boolean;
	/** The schema as it was written in the query. Null for a common table, whose name has to be free. */
	readonly written: string | null;
	readonly from: number;
	readonly to: number;
}

/** Columns that USING or a natural join made into one. */
interface ColumnGroup {
	readonly name: string;
	readonly columns: Set<number>;
	/** The side that is never NULL-extended, when there is one. */
	kept: number | null;
}

export interface CommonTable {
	readonly plan: Plan;
	readonly columns: readonly ScopeColumn[];
}

/** Part of a query, for error messages about what may not be used there. */
export type Clause =
	| "WHERE"
	| "GROUP BY"
	| "HAVING"
	| "FILTER"
	| "FROM"
	| "JOIN ON"
	| "VALUES"
	| "INSERT"
	| "generated column"
	| "ORDER BY"
	| "LIMIT";

let scopeIds = 0;

const undefinedColumn = (name: string) => new RisingWaveError(SqlState.UndefinedColumn, `column "${name}" does not exist`);
const missingTable = (name: string) => new RisingWaveError(SqlState.UndefinedTable, `missing FROM-clause entry for table "${name}"`);
const ambiguousColumn = (name: string) => new RisingWaveError(SqlState.AmbiguousColumn, `column reference "${name}" is ambiguous`);
const notThere = (e: unknown) =>
	e instanceof RisingWaveError && (e.code === SqlState.UndefinedColumn || e.code === SqlState.UndefinedTable);

/** The names visible in one SELECT. */
export class Scope {
	/** Outer references carry this id, so that they stay clear when plans are nested. */
	readonly id: number = ++scopeIds;
	readonly columns: ScopeColumn[] = [];
	readonly relations: Relation[] = [];
	readonly groups: ColumnGroup[] = [];
	readonly parent: Scope | null;
	/** What a subquery in FROM sees that is not LATERAL: the enclosing query, but not its neighbours. */
	readonly outside: Scope | null;
	readonly ctes = new Map<string, CommonTable>();
	windows = new Map<string, WindowSpec>();
	clause: Clause | null = null;
	/** Set while the arguments of an aggregate are bound. */
	inAggregate = false;
	/** Parameters of the lambdas and SQL functions around the current expression. */
	locals: ReadonlyMap<string, BoundExpr> | null = null;

	constructor(parent: Scope | null, outside: Scope | null = parent) {
		this.parent = parent;
		this.outside = outside;
	}

	/** Tables with one name are fine when they are written with different schemas, as in `s1.t, s2.t`. */
	private checkName(name: string, written: string | null): void {
		if (this.relations.some((r) => r.name === name && (written === null || r.written === null || r.written === written))) {
			throw new RisingWaveError(SqlState.DuplicateObject, `table name "${name}" specified more than once`);
		}
	}

	add(name: string, schema: string | null, alias: boolean, columns: readonly ScopeColumn[], written: string | null = ""): void {
		this.checkName(name, written);
		const from = this.columns.length;
		this.columns.push(...columns);
		this.relations.push({ name, schema, alias, written, from, to: this.columns.length });
	}

	/** Appends the columns of a scope whose rows are joined to the right. */
	merge(other: Scope): void {
		const base = this.columns.length;
		for (const r of other.relations) this.checkName(r.name, r.written);
		this.columns.push(...other.columns);
		for (const r of other.relations) this.relations.push({ ...r, from: r.from + base, to: r.to + base });
		for (const g of other.groups) {
			this.groups.push({
				name: g.name,
				columns: new Set([...g.columns].map((c) => c + base)),
				kept: g.kept === null ? null : g.kept + base,
			});
		}
	}

	/** Makes two columns one. */
	unite(left: number, right: number, kept: number | null): void {
		const a = this.groups.find((g) => g.columns.has(left));
		const b = this.groups.find((g) => g.columns.has(right));
		if (a === undefined && b === undefined) {
			this.groups.push({ name: this.columns[left]!.name, columns: new Set([left, right]), kept });
			return;
		}
		if (a !== undefined && b !== undefined) {
			if (a === b) return;
			for (const c of b.columns) a.columns.add(c);
			a.kept ??= b.kept ?? kept;
			this.groups.splice(this.groups.indexOf(b), 1);
			return;
		}
		const group = (a ?? b)!;
		group.columns.add(a === undefined ? left : right);
		group.kept ??= kept;
	}

	/** Columns to read for a merged column: one, or all of them for COALESCE. */
	groupColumns(g: ColumnGroup): number[] {
		return g.kept !== null ? [g.kept] : [...g.columns].sort((a, b) => a - b);
	}

	relation(name: string, schema: string | null): Relation {
		const all = this.relations.filter((r) => r.name === name && (schema === null || r.schema === schema));
		const aliases = all.filter((r) => r.alias);
		const chosen = aliases.length > 0 ? aliases : all;
		if (chosen.length === 0) throw missingTable(name);
		if (chosen.length > 1) throw new RisingWaveError(SqlState.AmbiguousColumn, `table reference "${name}" is ambiguous`);
		return chosen[0]!;
	}

	/** Positions of a column by its unqualified name. More than one stands for COALESCE of them. */
	find(name: string): number[] {
		const all: number[] = [];
		for (const [i, c] of this.columns.entries()) if (c.name === name) all.push(i);
		if (all.length === 0) throw undefinedColumn(name);
		if (all.length === 1) return all;
		const group = this.groups.find((g) => g.columns.has(all[0]!));
		if (group !== undefined && all.every((i) => group.columns.has(i))) return this.groupColumns(group);
		throw ambiguousColumn(name);
	}

	/** Resolves `column`, `table.column` or `schema.table.column` in this scope only. */
	resolve(path: Name): number[] {
		const name = path.at(-1)!;
		if (path.length === 1) return this.find(name);
		const r = this.relation(path.at(-2)!, path.length > 2 ? path.at(-3)! : null);
		let found = -1;
		for (let i = r.from; i < r.to; i++) {
			if (this.columns[i]!.name !== name) continue;
			if (found !== -1) throw ambiguousColumn(name);
			found = i;
		}
		if (found === -1) throw undefinedColumn(path.join("."));
		return [found];
	}

	/** Resolves a name here or in an enclosing query. */
	lookup(path: Name): { scope: Scope; columns: number[] } {
		let first: unknown;
		// The condition of a join sees its two sides, but not what comes before them in FROM.
		for (let scope: Scope | null = this; scope !== null; scope = scope.clause === "JOIN ON" ? scope.outside : scope.parent) {
			try {
				return { scope, columns: scope.resolve(path) };
			} catch (error) {
				if (!notThere(error)) throw error;
				// A table that is known but lacks the column says more than one that is not known.
				if (first === undefined || (first as RisingWaveError).code === SqlState.UndefinedTable) first = error;
			}
		}
		throw first;
	}

	cte(name: string): CommonTable | undefined {
		for (let scope: Scope | null = this; scope !== null; scope = scope.parent) {
			const found = scope.ctes.get(name);
			if (found !== undefined) return found;
		}
		return undefined;
	}

	/** A parameter with this name, unless a column that is closer has the name too. */
	local(name: string): BoundExpr | undefined {
		for (let scope: Scope | null = this; scope !== null; scope = scope.clause === "JOIN ON" ? scope.outside : scope.parent) {
			const found = scope.locals?.get(name);
			if (found !== undefined) {
				if (scope !== this && found.kind === "lambdaParam") throw notSupported("the parameter of a lambda inside a subquery");
				return found;
			}
			if (scope.columns.some((c) => c.name === name)) return undefined;
		}
		return undefined;
	}
}
