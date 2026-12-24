import type { ColumnInfo, TableObject } from "../catalog/objects.ts";
import { bindError, RisingWaveError, SqlState } from "../errors.ts";
import { Context } from "../expr/cast.ts";
import { compile } from "../expr/compile.ts";
import { type BoundExpr, type Evaluator, input, inputs, nullOf } from "../expr/expr.ts";
import { hasAgg, hasSubquery, hasWindow } from "../plan/binder.ts";
import { optimize } from "../plan/optimize.ts";
import { type Plan, project, scan, values } from "../plan/plan.ts";
import type { Binder } from "../plan/query.ts";
import type { Expr, SelectItem, Statement } from "../sql/ast.ts";
import { ChunkBuilder, DELETE, UPDATE_DELETE, UPDATE_INSERT } from "../stream/chunk.ts";
import type { DataType } from "../types/data-type.ts";
import type { Row, Value } from "../types/value.ts";
import { columnExpr, scopeColumns } from "./definitions.ts";
import type { ResultColumn, Session } from "./session.ts";

type Of<K extends Statement["kind"]> = Extract<Statement, { kind: K }>;

/** A statement that changes a table, bound and ready to run. */
export interface BoundDml {
	readonly table: TableObject;
	/** Gives the new rows, the rows to delete, or the old values followed by the new ones. */
	readonly plan: Plan;
	readonly kind: "insert" | "update" | "delete";
	readonly returning: { readonly exprs: readonly BoundExpr[]; readonly columns: readonly ResultColumn[] } | null;
}

const isDefault = (e: Expr | "default") => e === "default" || (e.kind === "column" && e.path[0] === "\0default");

export function findTable(session: Session, name: Of<"insert">["table"], verb: string): TableObject {
	const found = session.catalog.findRelation(name, session);
	if (found === undefined) throw new RisingWaveError(SqlState.UndefinedTable, `table "${name.join(".")}" does not exist`);
	if (found.kind !== "table") throw new RisingWaveError(SqlState.DatatypeMismatch, `cannot ${verb} ${found.kind} "${found.name}"`);
	session.catalog.require(session.user, found, "table", verb.split(" ")[0] as "insert" | "update" | "delete");
	return found;
}

export function defaultOf(session: Session, c: ColumnInfo): BoundExpr {
	return c.defaultSql === undefined ? nullOf(c.type) : columnExpr(session, c.defaultSql, c.type, [], "default value");
}

function returning(binder: Binder, table: TableObject, items: readonly SelectItem[], alias = table.name): BoundDml["returning"] {
	if (items.length === 0) return null;
	binder.session.catalog.require(binder.session.user, table, "table", "select");
	const list = binder.overTable(scopeColumns(table.columns), alias, null, () => binder.items(items));
	for (const { expr } of list) {
		if (hasAgg(expr) || hasWindow(expr) || hasSubquery(expr))
			throw bindError("RETURNING clause cannot have aggregates, window functions or subqueries");
	}
	return { exprs: list.map((i) => i.expr), columns: list.map((i) => ({ name: i.name, type: i.expr.type })) };
}

export function bindInsert(session: Session, binder: Binder, stmt: Of<"insert">): BoundDml {
	const table = findTable(session, stmt.table, "insert into");
	const { columns } = table;
	const fixed = (at: number): number => {
		const c = columns[at]!;
		if (c.generatedSql !== undefined)
			throw bindError(`cannot insert a non-DEFAULT value into column "${c.name}"`, `Column "${c.name}" is a generated column.`);
		return at;
	};
	const seen = new Set<number>();
	const targets =
		stmt.columns.length === 0
			? columns.flatMap((c, i) => (c.hidden ? [] : [i]))
			: stmt.columns.map((name) => {
					const at = columns.findIndex((c) => c.name === name);
					if (at === -1) throw new RisingWaveError(SqlState.UndefinedColumn, `Column ${name} not found in table ${table.name}`);
					if (seen.has(at)) throw new RisingWaveError(SqlState.DuplicateColumn, "Column specified more than once");
					seen.add(at);
					return fixed(at);
				});
	const types = targets.map((t) => columns[t]!.type);
	let plan: Plan;
	const { query } = stmt;
	if (query === undefined) {
		plan = values([], [[]]);
	} else {
		const { body } = query;
		const plain =
			body.kind === "values" &&
			query.with.length === 0 &&
			query.orderBy.length === 0 &&
			query.limit === undefined &&
			query.offset === undefined;
		const width = (n: number) => {
			if (n > targets.length) throw bindError("INSERT has more expressions than target columns");
			if (stmt.columns.length === 0 || n === targets.length) {
				for (const at of targets.slice(0, n)) fixed(at);
				return;
			}
			throw bindError("INSERT has more target columns than expressions");
		};
		if (plain) {
			for (const r of body.rows) width(r.length);
			// The keyword DEFAULT stands for the default of the column.
			const rows = body.rows.map((r) => r.map((e) => (isDefault(e) ? null : e)));
			if (rows.some((r) => r.includes(null))) {
				const bound = rows.map((r) => {
					const given = r.map((e): Expr => e ?? { kind: "null" });
					return binder.values([given], null, types).plan;
				});
				plan = values(
					types.slice(0, rows[0]!.length).map((type, i) => ({ name: columns[targets[i]!]!.name, type })),
					bound.map((b, k) =>
						b.kind === "values" ? b.rows[0]!.map((e, i) => (rows[k]![i] === null ? defaultOf(session, columns[targets[i]!]!) : e)) : [],
					),
				);
			} else {
				plan = binder.values(body.rows, null, types).plan;
			}
		} else {
			const bound = binder.ordered(binder.query(query));
			width(bound.columns.length);
			plan = binder.retype(bound.plan, types.slice(0, bound.columns.length), Context.Assign);
		}
	}
	const given = inputs(plan.schema);
	const row = columns.map((c, i): BoundExpr => {
		const at = targets.indexOf(i);
		if (at !== -1 && at < given.length) return given[at]!;
		return c.hidden || c.generatedSql !== undefined ? nullOf(c.type) : defaultOf(session, c);
	});
	return {
		table,
		kind: "insert",
		plan: project(
			plan,
			row,
			columns.map((c) => c.name),
		),
		returning: returning(binder, table, stmt.returning),
	};
}

function source(binder: Binder, table: TableObject, where: Expr | undefined, alias: string): Plan {
	const plan = scan(table, alias);
	if (where === undefined) return plan;
	return binder.overTable(scopeColumns(table.columns), alias, "WHERE", () => binder.filtered(plan, binder.condition(where, "WHERE")));
}

export function bindDelete(session: Session, binder: Binder, stmt: Of<"delete">): BoundDml {
	const table = findTable(session, stmt.table, "delete from");
	if (table.appendOnly) throw bindError(`cannot delete from append only table "${table.name}"`);
	const alias = stmt.alias?.name ?? table.name;
	const from = source(binder, table, stmt.where, alias);
	const plan = from.schema.length === table.columns.length ? from : project(from, inputs(from.schema.slice(0, table.columns.length)));
	return { table, kind: "delete", plan, returning: returning(binder, table, stmt.returning, alias) };
}

export function bindUpdate(session: Session, binder: Binder, stmt: Of<"update">): BoundDml {
	const table = findTable(session, stmt.table, "update");
	const { columns } = table;
	if (table.appendOnly) throw bindError(`cannot update append only table "${table.name}"`);
	const alias = stmt.alias?.name ?? table.name;
	const from = source(binder, table, stmt.where, alias);
	const changed = new Map<number, BoundExpr>();
	const target = (name: string): number => {
		const at = columns.findIndex((c) => c.name === name && !c.hidden);
		if (at === -1) throw new RisingWaveError(SqlState.UndefinedColumn, `Column ${name} not found in table ${table.name}`);
		if (table.primaryKey.includes(at)) throw bindError("update modifying the PK column is unsupported");
		if (columns[at]!.generatedSql !== undefined) throw bindError("update modifying the generated column is unsupported");
		if (changed.has(at)) throw new RisingWaveError(SqlState.DuplicateColumn, `multiple assignments to the same column "${name}"`);
		return at;
	};
	const assign = (at: number, e: BoundExpr) => changed.set(at, binder.cast(e, columns[at]!.type, Context.Assign));
	binder.overTable(scopeColumns(columns), alias, null, () => {
		for (const { columns: names, value } of stmt.set) {
			if (value === "default" || (names.length === 1 && isDefault(value))) {
				for (const n of names) {
					const at = target(n);
					changed.set(at, defaultOf(session, columns[at]!));
				}
			} else if (names.length === 1) {
				const at = target(names[0]!);
				assign(at, binder.bind(value.kind === "row" && value.items.length === 1 ? value.items[0]! : value));
			} else if (value.kind === "row") {
				if (value.items.length !== names.length) throw bindError("number of columns does not match number of values");
				for (const [i, n] of names.entries()) {
					const at = target(n);
					if (isDefault(value.items[i]!)) changed.set(at, defaultOf(session, columns[at]!));
					else assign(at, binder.bind(value.items[i]!));
				}
			} else if (value.kind === "subquery") {
				const parts = binder.columnsOfSubquery(value.query, names.length);
				for (const [i, n] of names.entries()) assign(target(n), parts[i]!);
			} else {
				throw bindError("number of columns does not match number of values");
			}
		}
		for (const e of changed.values())
			if (hasAgg(e) || hasWindow(e)) throw bindError("aggregate and window functions are not allowed in UPDATE");
	});
	const order = [...changed.keys()];
	const [plan, exprs] = binder.lower(
		from,
		order.map((c) => changed.get(c)!),
	);
	const old = inputs(plan.schema.slice(0, columns.length));
	const now = columns.map((c, i) => (order.includes(i) ? exprs[order.indexOf(i)]! : input(i, c.type)));
	return {
		table,
		kind: "update",
		plan: project(
			plan,
			[...old, ...now],
			[...columns, ...columns].map((c) => c.name),
		),
		returning: returning(binder, table, stmt.returning, alias),
	};
}

/** Fills in what the table computes for a row, and checks that no value is missing. */
export function completer(session: Session, table: TableObject): (row: Row) => Row {
	const { ingest } = session.db.cluster.job(table.id);
	const required = table.columns.flatMap((c, i) => (c.notNull ? [i] : []));
	return (row) => {
		const out = ingest!.complete(row);
		for (const i of required) {
			if (out[i] !== null) continue;
			throw new RisingWaveError(
				SqlState.NotNullViolation,
				`null value in column "${table.columns[i]!.name}" of relation "${table.name}" violates not-null constraint`,
				{
					detail: `Failing row contains (${out
						.filter((_, k) => !table.columns[k]!.hidden)
						.map((v) => (v === null ? "null" : String(v)))
						.join(", ")}).`,
				},
			);
		}
		return out;
	};
}

export interface FilledColumn {
	readonly at: number;
	readonly type: DataType;
}

/** Makes rows of a table from the values of some columns. */
export class RowFiller {
	readonly table: TableObject;
	private readonly finish: (row: Row) => Row;
	private readonly defaults: readonly { readonly at: number; readonly value: Evaluator }[];

	constructor(session: Session, table: TableObject) {
		this.table = table;
		this.finish = completer(session, table);
		this.defaults = table.columns.flatMap((c, at) =>
			c.defaultSql === undefined ? [] : [{ at, value: compile(defaultOf(session, c), session.evalContext()) }],
		);
	}

	/** Places of columns in a row. Without names, those of all columns that can be given. */
	columns(names: readonly string[]): FilledColumn[] {
		const free = this.table.columns.flatMap((c, at) =>
			c.hidden || c.generatedSql !== undefined ? [] : [{ name: c.name, at, type: c.type }],
		);
		if (names.length === 0) return free;
		return names.map((name) => {
			const found = free.find((c) => c.name === name);
			if (found === undefined) throw new RisingWaveError(SqlState.UndefinedColumn, `Column ${name} not found in table ${this.table.name}`);
			return found;
		});
	}

	empty(): Value[] {
		return new Array<Value>(this.table.columns.length).fill(null);
	}

	/** Computes the columns that were not given. */
	complete(row: Value[], given: readonly FilledColumn[]): Row {
		for (const d of this.defaults) if (!given.some((g) => g.at === d.at)) row[d.at] = d.value(row);
		return this.finish(row);
	}
}

/** Runs a bound statement. Resolves once its changes have been handed to the table. */
export async function runDml(session: Session, dml: BoundDml): Promise<{ count: number; rows: Row[] }> {
	const { table, returning: output } = dml;
	const width = table.columns.length;
	const rows = await session.collect(optimize(dml.plan));
	const complete = completer(session, table);
	let shown: Row[];
	if (dml.kind === "insert") {
		shown = rows.map(complete);
		await session.write(table, shown);
	} else if (dml.kind === "delete") {
		shown = rows;
		await session.write(
			table,
			rows,
			rows.map(() => DELETE),
		);
	} else {
		const out = new ChunkBuilder();
		shown = rows.map((r) => {
			const now = complete(r.slice(width));
			out.add(UPDATE_DELETE, r.slice(0, width));
			out.add(UPDATE_INSERT, now);
			return now;
		});
		const chunk = out.take();
		await session.write(table, chunk.rows, chunk.ops ?? undefined);
	}
	if (output === null) return { count: rows.length, rows: [] };
	const map = output.exprs.map((e): Evaluator => compile(e, session.evalContext()));
	return { count: rows.length, rows: shown.map((r) => map.map((f): Value => f(r))) };
}
