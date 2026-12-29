import type { Catalog } from "../catalog/catalog.ts";
import type {
	ColumnInfo,
	DefinitionContext,
	FunctionObject,
	IndexObject,
	MaterializedViewObject,
	SinkObject,
	SourceObject,
	TableObject,
	Watermark,
} from "../catalog/objects.ts";
import { ignoresDeletes } from "../connectors/options.ts";
import { bindError, RisingWaveError, SqlState } from "../errors.ts";
import type { Aggregate } from "../expr/aggregates.ts";
import { Context } from "../expr/cast.ts";
import { compile } from "../expr/compile.ts";
import { type BoundExpr, type Evaluator, input, inputs, inputsOf } from "../expr/expr.ts";
import type { ScalarFunction } from "../expr/registry.ts";
import type { TableFunction } from "../expr/table-functions.ts";
import { hasAgg, hasSet, hasSubquery, hasWindow } from "../plan/binder.ts";
import { checkKeys, hasVariant, variantKey } from "../plan/keys.ts";
import { fold, optimize } from "../plan/optimize.ts";
import { conjuncts, type Plan, project, scan, visitPlan } from "../plan/plan.ts";
import { Binder } from "../plan/query.ts";
import type { ScopeColumn } from "../plan/scope.ts";
import type { BindSession } from "../plan/session.ts";
import type { Query } from "../sql/ast.ts";
import { parseExpr } from "../sql/parser.ts";
import { type Leaf, StreamBuilder } from "../stream/build.ts";
import type { Chunk } from "../stream/chunk.ts";
import { Ingest, IntoTable } from "../stream/ingest.ts";
import { Materialize } from "../stream/materialize.ts";
import type { Operator } from "../stream/operator.ts";
import { Outbox } from "../stream/outbox.ts";
import { OnlyInserts, WatermarkFilter } from "../stream/simple.ts";
import { StateLog } from "../stream/state.ts";
import { DataType } from "../types/data-type.ts";
import type { Row, SortKey, Value } from "../types/value.ts";
import type { Cluster } from "./cluster.ts";
import type { JobInput, JobParts } from "./job.ts";

/** A source that a job reads from by itself. */
export interface Feed {
	source: SourceObject | TableObject;
	readonly ingest: Ingest;
	/** How far each split has been read. */
	readonly offsets: Map<string, string>;
	readonly log: StateLog;
}

export interface Definition extends JobParts {
	readonly feeds: readonly Feed[];
	/** Changes for a connector to write out. */
	readonly outbox?: Outbox;
}

/** A session for binding the definition of an object the way it was meant when it was made. */
export class DefinitionSession implements BindSession {
	readonly usedObjects: Set<number> = new Set();
	isBeingMade(): boolean {
		return false;
	}
	/** A query that uses a view depends on what the view depends on. */
	get onlyOnce(): boolean {
		return this.base.onlyOnce;
	}
	set onlyOnce(value: boolean) {
		this.base.onlyOnce = value;
	}
	private readonly base: BindSession;
	readonly database: string;
	readonly searchPath: readonly string[];
	readonly user: string;
	readonly timeZone: string;

	constructor(base: BindSession, o: DefinitionContext & { readonly database: string; readonly owner: string }) {
		this.base = base;
		this.database = o.database;
		this.searchPath = o.searchPath;
		this.user = o.owner;
		this.timeZone = o.timeZone;
	}

	get catalog(): Catalog {
		return this.base.catalog;
	}
	get processId(): number {
		return this.base.processId;
	}
	get startedAt(): bigint {
		return this.base.startedAt;
	}
	get clusterId(): string {
		return this.base.clusterId;
	}
	relationSize(id: number): bigint {
		return this.base.relationSize(id);
	}
	setting(name: string): string {
		return this.base.setting(name);
	}
	setSetting(name: string, value: string): string {
		return this.base.setSetting(name, value);
	}
	externalFunction(f: FunctionObject): ScalarFunction {
		return this.base.externalFunction(f);
	}
	externalTableFunction(f: FunctionObject): TableFunction {
		return this.base.externalTableFunction(f);
	}
	externalAggregate(f: FunctionObject): Aggregate {
		return this.base.externalAggregate(f);
	}
	sleep(): void {
		throw bindError("pg_sleep() cannot be used in a streaming query");
	}
	cancel(processId: number): boolean {
		return this.base.cancel(processId);
	}
}

export const scopeColumns = (columns: readonly ColumnInfo[]): ScopeColumn[] =>
	columns.map((c) => ({ name: c.name, type: c.type, hidden: c.hidden }));

/** Binds an expression in the definition of a column. Columns that may not be used have to be left out of `columns`. */
export function columnExpr(
	session: BindSession,
	sql: string,
	type: DataType,
	columns: readonly ColumnInfo[],
	what: "generated column" | "default value" | "watermark" | "VALIDATE",
): BoundExpr {
	const binder = new Binder(session);
	const bound = binder.overTable(scopeColumns(columns), "", what === "generated column" ? "generated column" : null, () =>
		binder.bind(parseExpr(sql)),
	);
	if (hasSubquery(bound) || hasAgg(bound) || hasWindow(bound) || hasSet(bound)) {
		const kind = hasSubquery(bound)
			? "subqueries"
			: hasAgg(bound)
				? "aggregate functions"
				: hasWindow(bound)
					? "window functions"
					: "table functions";
		throw new RisingWaveError(SqlState.GroupingError, `${kind} are not allowed in ${what.toUpperCase()}`);
	}
	return fold(binder.cast(bound, type, Context.Assign));
}

/** The result of planning a query as a stream. */
export interface PlannedQuery {
	readonly builder: StreamBuilder;
	readonly output: Operator;
	/** Visible columns first. */
	readonly columns: readonly ColumnInfo[];
	readonly key: readonly SortKey[];
	readonly streamKey: readonly number[];
	readonly appendOnly: boolean;
	readonly watermarkColumns: readonly number[];
	readonly dependsOn: readonly number[];
}

export interface PlanOptions {
	readonly names?: readonly string[];
	readonly onClose?: boolean;
	/** Id of the object the query defines, when it exists already. */
	readonly reader?: number;
	/** Columns do not need names, because the rows go into the columns of a table. */
	readonly nameless?: boolean;
	/** Shown with errors. */
	readonly label: string;
}

/**
 * The indexes that a delta join would read both sides from. Views are kept up to date without them here,
 * but as in RisingWave they cannot be dropped while such a view is there.
 */
function joinIndexes(plan: Plan, catalog: Catalog): number[] {
	const out = new Set<number>();
	/** The table a side comes from, and the columns of it. */
	const table = (p: Plan, columns: readonly number[]): { id: number; columns: number[] } | null => {
		if (p.kind === "scan") return { id: p.table.id, columns: columns.map((c) => p.columns[c]!) };
		if (p.kind === "filter") return table(p.input, columns);
		if (p.kind !== "project") return null;
		const inner = columns.map((c) => p.exprs[c]!);
		return inner.every((e) => e.kind === "input")
			? table(
					p.input,
					inner.map((e) => e.index),
				)
			: null;
	};
	visitPlan(plan, (p) => {
		if (p.kind !== "join" || p.type !== "inner") return;
		const width = p.left.schema.length;
		const left: number[] = [];
		const right: number[] = [];
		for (const c of conjuncts(p.on)) {
			if (c.kind !== "call" || c.fn.name !== "equal") continue;
			const [a, b] = c.args as [BoundExpr, BoundExpr];
			if (a.kind !== "input" || b.kind !== "input" || a.index < width === b.index < width) continue;
			left.push(Math.min(a.index, b.index));
			right.push(Math.max(a.index, b.index) - width);
		}
		if (left.length === 0) return;
		const sides = [table(p.left, left), table(p.right, right)].map((side) => {
			if (side === null) return undefined;
			const wanted = new Set(side.columns);
			return catalog.indexesOf(side.id).find(
				(i) =>
					i.vector === undefined &&
					new Set(
						i.key
							.slice(0, wanted.size)
							.map((k) => i.tableColumns[k.column])
							.filter((c) => c !== null && wanted.has(c!)),
					).size === wanted.size,
			);
		});
		if (sides.every((i) => i !== undefined)) for (const i of sides) out.add(i.id);
	});
	return [...out];
}

/** Builds the operators for the tables, views, indexes and sinks of the catalog. */
export class Definitions {
	private readonly cluster: Cluster;

	constructor(cluster: Cluster) {
		this.cluster = cluster;
	}

	/** Plans a query of which the result is kept up to date. */
	query(session: BindSession, query: Query, options: PlanOptions): PlannedQuery {
		const binder = new Binder(session, { streaming: true, ...(options.reader === undefined ? {} : { reader: options.reader }) });
		const bound = binder.query(query);
		const n = bound.columns.length;
		const { names = [] } = options;
		if (names.length > 0 && names.length !== n)
			throw new RisingWaveError(SqlState.SyntaxError, "number of column names does not match number of columns");
		const nameless = names.length > 0 || options.nameless ? -1 : bound.columns.findIndex((c) => c.nameless);
		if (nameless !== -1)
			throw bindError(`An alias must be specified for the ${ordinal(nameless + 1)} expression (counting from 1) in result relation`);
		const shown = bound.columns.map((c, i) => names[i] ?? c.name);
		const plan = binder.settled({ plan: binder.limited(bound), columns: bound.columns }).plan;
		return this.stream(session, plan, shown, bound.orderBy, [...binder.dependsOn], options);
	}

	/** Builds the operators of a plan whose first columns get the given names. */
	stream(
		session: BindSession,
		plan: Plan,
		shown: readonly string[],
		orderBy: readonly SortKey[],
		dependsOn: readonly number[],
		options: PlanOptions,
	): PlannedQuery {
		const builder = new StreamBuilder(
			this.cluster.streamContext(session.timeZone, options.label),
			this.cluster.nextRowId,
			options.onClose ?? false,
			options.reader !== undefined || session.setting("streaming_unsafe_allow_unmaterialized_impure_expr") === "true",
		);
		const optimized = optimize(plan);
		if (options.reader === undefined) {
			checkKeys(optimized, "variant");
			if (session.setting("streaming_allow_jsonb_in_stream_key") !== "true") checkKeys(optimized, "jsonb");
		}
		const s = builder.output(optimized);
		const used = new Set(shown);
		const columns = s.types.map((type, i): ColumnInfo => {
			if (i < shown.length) return { name: shown[i]!, type, hidden: false };
			const base = s.names[i]!.includes(".") || s.names[i]!.startsWith("_") ? s.names[i]! : `_${s.names[i]}`;
			let name = base;
			for (let k = 1; used.has(name); k++) name = `${base}_${k}`;
			used.add(name);
			return { name, type, hidden: true };
		});
		const key: SortKey[] = [];
		for (const k of [...orderBy, ...s.key.map((column) => ({ column, desc: false, nullsFirst: false }))])
			if (!key.some((x) => x.column === k.column)) key.push(k);
		const wrong = key.find((k) => hasVariant(columns[k.column]!.type));
		if (wrong !== undefined) throw variantKey(`"${columns[wrong.column]!.name}" is part of the storage primary key`);
		const indexes = session.setting("streaming_enable_delta_join") === "true" ? joinIndexes(optimized, this.cluster.catalog) : [];
		return {
			builder,
			output: s.op,
			columns,
			key,
			streamKey: s.key,
			appendOnly: s.appendOnly,
			watermarkColumns: [...s.marks.keys()].sort((a, b) => a - b),
			dependsOn: [...dependsOn, ...indexes],
		};
	}

	/** Connects what a query reads from: relations by their id, and sources by reading them. */
	private connect(session: BindSession, leaves: readonly Leaf[]): { before: Operator[]; inputs: JobInput[]; feeds: Feed[] } {
		const before: Operator[] = [];
		const inputs: JobInput[] = [];
		const feeds: Feed[] = [];
		for (const leaf of leaves) {
			if (leaf.relation !== undefined) {
				inputs.push({ relation: leaf.relation.id, target: leaf.op, first: leaf.first });
				continue;
			}
			const source = leaf.source!;
			const { ingest, last, operators } = this.intake(new DefinitionSession(session, source), source, source.name);
			before.push(...operators);
			if (source.primaryKey.length === 0) leaf.op.from(last);
			else {
				// A row can take the place of one with the same key.
				const key = source.primaryKey.map((column) => ({ column, desc: false, nullsFirst: false }));
				const latest = new Materialize({ columns: source.columns, key }, { mode: "overwrite", versionColumns: [] }).from(last);
				before.push(latest);
				leaf.op.from(latest);
			}
			feeds.push(this.feed(source, ingest));
		}
		return { before, inputs, feeds };
	}

	private feed(source: SourceObject | TableObject, ingest: Ingest): Feed {
		const offsets = new Map<string, string>();
		const log = new StateLog([DataType.varchar, DataType.varchar], [0], (row) => void offsets.set(row[0] as string, row[1] as string));
		log.current = () => [...offsets].map(([split, offset]): Row => [split, offset]);
		ingest.states.push(log);
		return { source, ingest, offsets, log };
	}

	/** The operators that take in the rows of a table or a source. */
	private intake(
		session: BindSession,
		o: {
			readonly appendOnly?: boolean;
			readonly columns: readonly ColumnInfo[];
			readonly primaryKey: readonly number[];
			readonly rowId: number | null;
			readonly watermarks: readonly Watermark[];
		},
		label: string,
	): { ingest: Ingest; last: Operator; operators: Operator[] } {
		const ctx = this.cluster.streamContext(session.timeZone, label);
		const { columns } = o;
		const plain = columns.map((c) => (c.generatedSql === undefined ? c : { ...c, name: `\0${c.name}` }));
		const generated: { column: number; value: Evaluator; keyValue?: Evaluator }[] = [];
		const keyInputs = new Set(o.primaryKey);
		for (const [column, c] of columns.entries()) {
			if (c.generatedSql === undefined) continue;
			const expr = columnExpr(session, c.generatedSql, c.type, plain, "generated column");
			const value = compile(expr, ctx);
			if (keyInputs.has(column)) {
				inputsOf(expr, keyInputs);
				// A failed key expression must never identify a row whose key is NULL.
				generated.push({ column, value, keyValue: compile(expr, { ...ctx, lenient: false }) });
			} else generated.push({ column, value });
		}
		const ingest = new Ingest({
			keyInputs,
			rowId: o.rowId,
			nextId: this.cluster.nextRowId,
			generated,
			notNull: columns.flatMap((c, i) => (c.notNull ? [i] : [])),
			onReject: (c) => this.cluster.report(label, `left out a row with NULL in column "${columns[c]!.name}"`),
		});
		const operators: Operator[] = [ingest];
		let last: Operator = ingest;
		for (const w of o.watermarks) {
			const expr = columnExpr(session, w.sql, columns[w.column]!.type, columns, "watermark");
			last = new WatermarkFilter(w.column, expr, ctx, w.withTtl === true && o.appendOnly === false).from(last);
			operators.push(last);
		}
		return { ingest, last, operators };
	}

	/** Fills in what a source computes, for rows that a query reads straight from it. */
	completer(base: BindSession, source: SourceObject): (row: Row) => Row {
		const { ingest } = this.intake(new DefinitionSession(base, source), { ...source, watermarks: [] }, source.name);
		return (row) => ingest.complete(row);
	}

	table(base: BindSession, table: TableObject): Definition {
		const session = new DefinitionSession(base, table);
		const { ingest, last, operators } = this.intake(session, table, table.name);
		const conflict =
			table.primaryKey.length === 0 && (table.ttlColumn === undefined || table.appendOnly)
				? null
				: { mode: table.conflict, versionColumns: table.versionColumns };
		const materialize = new Materialize(table, conflict).from(last);
		const feeds = table.connector === undefined ? [] : [this.feed(table, ingest)];
		return { operators: [...operators, materialize], inputs: [], ingest, materialize, feeds };
	}

	view(session: BindSession, view: MaterializedViewObject, planned: PlannedQuery): Definition {
		const { before, inputs, feeds } = this.connect(session, planned.builder.leaves);
		const materialize = new Materialize(view, view.altered ? { mode: "overwrite", versionColumns: [] } : null).from(planned.output);
		return { operators: [...before, ...planned.builder.operators, materialize], inputs, materialize, feeds };
	}

	planView(base: BindSession, view: MaterializedViewObject): PlannedQuery {
		const names = view.columns.filter((c) => !c.hidden).map((c) => c.name);
		return this.query(new DefinitionSession(base, view), view.query, {
			names,
			onClose: view.emitOnWindowClose,
			reader: view.id,
			label: view.name,
		});
	}

	/** Reads the columns of an index from its table. Expressions of the index are given as SQL. */
	index(session: BindSession, index: IndexObject, table: TableObject | MaterializedViewObject, exprs: readonly BoundExpr[]): Definition {
		const from = scan(table, table.name);
		const plan = project(
			from,
			exprs,
			index.columns.map((c) => c.name),
		);
		const planned = this.stream(
			session,
			plan,
			index.columns.map((c) => c.name),
			[],
			[table.id],
			{ label: index.name },
		);
		const { before, inputs, feeds } = this.connect(session, planned.builder.leaves);
		const materialize = new Materialize(index, null).from(planned.output);
		return { operators: [...before, ...planned.builder.operators, materialize], inputs, materialize, feeds };
	}

	sink(session: BindSession, sink: SinkObject, planned: PlannedQuery): Definition {
		const { before, inputs: all, feeds } = this.connect(session, planned.builder.leaves);
		const inputs = sink.options.snapshot === "false" ? all.map((i) => ({ ...i, skipSnapshot: true })) : all;
		const operators = [...before, ...planned.builder.operators];
		let last = planned.output;
		if (!planned.appendOnly && (sink.type === "append-only" || ignoresDeletes(sink.options) || ignoresDeletes(sink.encodeOptions))) {
			last = new OnlyInserts().from(last);
			operators.push(last);
		}
		if (sink.into !== undefined) {
			const table = this.cluster.catalog.object<TableObject>(sink.into);
			const into = new IntoTable(this.intoTable(session, sink, table), (chunk: Chunk) => {
				this.cluster.touch();
				this.cluster.job(table.id).ingest!.receive(chunk);
			}).from(last);
			return { operators: [...operators, into], inputs, feeds, into: table.id };
		}
		const outbox = new Outbox(
			sink.columns.map((c) => c.type),
			this.cluster.now,
		).from(last);
		return { operators: [...operators, outbox], inputs, feeds, outbox };
	}

	planSink(base: BindSession, sink: SinkObject): PlannedQuery {
		const names = sink.columns.filter((c) => !c.hidden).map((c) => c.name);
		return this.query(new DefinitionSession(base, sink), sink.query, {
			names,
			onClose: sink.emitOnWindowClose,
			reader: sink.id,
			label: sink.name,
		});
	}

	/** Puts the columns of a sink in the places of the table, and defaults in the others. */
	private intoTable(session: BindSession, sink: SinkObject, table: TableObject): (row: Row) => Row {
		const ctx = this.cluster.streamContext(session.timeZone, sink.name);
		const targets = sink.intoColumns!;
		const fillOf = (o: TableObject) =>
			o.columns.map((c, i): Evaluator => {
				const from = targets.indexOf(i);
				if (from !== -1) return compile(fold(castAssign(session, input(from, sink.columns[from]!.type), c.type)), ctx);
				return c.defaultSql === undefined ? () => null : compile(columnExpr(session, c.defaultSql, c.type, [], "default value"), ctx);
			});
		let known = table;
		let fill = fillOf(table);
		return (row) => {
			// The table can have got other columns or defaults since the sink was made.
			const now = this.cluster.catalog.objects.get(table.id) as TableObject | undefined;
			if (now !== undefined && now !== known) {
				known = now;
				fill = fillOf(now);
			}
			return fill.map((f): Value => f(row));
		};
	}

	/** Expressions over the columns of a table that make up the columns of an index. */
	indexExprs(session: BindSession, index: IndexObject, table: TableObject | MaterializedViewObject): BoundExpr[] {
		const refs = inputs(table.columns);
		return index.columns.map((c, i) => {
			const at = index.tableColumns[i];
			return at === null || at === undefined ? columnExpr(session, c.generatedSql!, c.type, table.columns, "generated column") : refs[at]!;
		});
	}
}

export function castAssign(session: BindSession, e: BoundExpr, type: DataType): BoundExpr {
	return new Binder(session).cast(e, type, Context.Assign);
}

const ORDINALS = ["th", "st", "nd", "rd"];
function ordinal(n: number): string {
	const tens = n % 100;
	return `${n}${tens > 10 && tens < 14 ? "th" : (ORDINALS[n % 10] ?? "th")}`;
}
