import { setImmediate, setTimeout } from "node:timers/promises";
import { chooseAccess, type IndexPath, positions, readScan } from "../batch/access.ts";
import { BatchExecutor } from "../batch/execute.ts";
import { type Catalog, denied } from "../catalog/catalog.ts";
import type { FunctionObject, SourceObject, TableObject } from "../catalog/objects.ts";
import { bindError, callback, invalidParam, messageOf, notSupported, notTooDeep, RisingWaveError, SqlState } from "../errors.ts";
import type { Aggregate } from "../expr/aggregates.ts";
import type { EvalContext } from "../expr/compile.ts";
import { evaluate } from "../expr/compile.ts";
import type { BoundExpr } from "../expr/expr.ts";
import type { ScalarFunction } from "../expr/registry.ts";
import type { TableFunction } from "../expr/table-functions.ts";
import type { BoundRelation } from "../plan/binder.ts";
import { checkKeys } from "../plan/keys.ts";
import { optimize } from "../plan/optimize.ts";
import { type Plan, type Scan, visitPlan } from "../plan/plan.ts";
import { Binder } from "../plan/query.ts";
import type { BindSession } from "../plan/session.ts";
import type { Name, Query, Statement } from "../sql/ast.ts";
import { parseSql } from "../sql/parser.ts";
import type { Snapshot } from "../storage/btree.ts";
import { RowCodec, Writer } from "../storage/codec.ts";
import { Chunk, type Op, UPDATE_INSERT } from "../stream/chunk.ts";
import { DataType } from "../types/data-type.ts";
import { Interval } from "../types/interval.ts";
import type { Row, Value } from "../types/value.ts";
import type { Database } from "./database.ts";
import { Ddl } from "./ddl.ts";
import { type BoundDml, bindDelete, bindInsert, bindUpdate, type FilledColumn, findTable, RowFiller, runDml } from "./dml.ts";
import { explain, explainJob } from "./explain.ts";
import { fromJs } from "./js-values.ts";
import { Settings } from "./settings.ts";
import { showStatement } from "./show.ts";

/** How long a statement may hold the thread before others get a turn, in milliseconds. */
const SLICE_MS = 10;

/**
 * The portion of an Arrow table or record batch used by insertArrow().
 * Both arrow-typescript and Apache Arrow JS expose these fields.
 */
export interface ArrowBatch {
	readonly numRows: number;
	readonly schema: { readonly fields: readonly { readonly name: string }[] };
	getChildAt(index: number): { readonly length: number; get(index: number): unknown } | null;
}

export interface ResultColumn {
	readonly name: string;
	readonly type: DataType;
}

export interface StatementResult {
	/** Null for a statement without rows. */
	readonly columns: readonly ResultColumn[] | null;
	/** Rows in batches. A query runs while they are read. */
	readonly batches: AsyncIterable<readonly Row[]>;
	/** Such as `INSERT 0 2`. That of a query is final once all rows have been read. */
	tag: string;
}

/** Something that a statement says besides its result. */
export interface Notice {
	/** How serious it is. */
	readonly severity: "NOTICE" | "WARNING";
	/** Such as `relation "t" already exists, skipping`. */
	readonly message: string;
}

export interface SessionOptions {
	readonly user?: string;
	readonly database?: string;
	readonly settings?: Readonly<Record<string, string>>;
	readonly onNotice?: (notice: Notice) => void;
	/** Number of the connection. Taken by the server, whose clients know it as that of a process. */
	readonly processId?: number;
	/** Where the client is, for SHOW PROCESSLIST. */
	readonly peer?: string;
}

export interface Argument {
	readonly type: DataType;
	readonly value: Value;
}

interface Prepared {
	readonly statement: Statement;
	readonly types: readonly DataType[];
}

/** What binding a statement gave the last time, and the state of things it was bound in. */
interface Known {
	readonly state: string;
	/** For parameters of the types that this names. */
	described?: { readonly types: string; readonly result: Description };
	plan?: BoundRelation & { readonly plan: Plan };
}

export interface Description {
	readonly params: readonly DataType[];
	readonly columns: readonly ResultColumn[] | null;
}

/** A cursor over the rows of a query. */
interface QueryCursor {
	readonly kind: "query";
	readonly columns: readonly ResultColumn[];
	readonly rows: AsyncIterator<Row>;
	done: boolean;
}

export interface CursorReader {
	readonly kind: "subscription";
	readonly columns: readonly ResultColumn[];
	/** Rows that are there now, up to a number. Waits for some when there are none and a time is given. */
	fetch(count: number, timeoutMs: number): Promise<Row[]>;
	close(): void;
}

async function* none(): AsyncGenerator<never> {}
async function* once(rows: readonly Row[]): AsyncGenerator<readonly Row[]> {
	if (rows.length > 0) yield rows;
}

export function rowsResult(columns: readonly ResultColumn[], rows: readonly Row[], tag: string): StatementResult {
	return { columns, batches: once(rows), tag };
}

const done = (tag: string): StatementResult => ({ columns: null, batches: none(), tag });

/** A connection to the database: its settings, and the statement it is running. */
export class Session implements BindSession {
	readonly db: Database;
	readonly processId: number;
	settings: Settings;
	readonly startedAt: bigint;
	readonly peer: string;
	user: string;
	database: string;
	private readonly onNotice: ((notice: Notice) => void) | undefined;
	private readonly prepared = new Map<string, Prepared>();
	private readonly cursors = new Map<string, QueryCursor | CursorReader>();
	/** Time to pause before the next step, in seconds. Set by `pg_sleep`. */
	private pause = 0;
	readonly usedObjects: Set<number> = new Set();
	onlyOnce = false;
	/** Statements that have run before. Callers keep parsed statements, and hand in the same ones. */
	private readonly known = new WeakMap<object, Known>();
	private cancelled = false;
	private deadline = Number.POSITIVE_INFINITY;
	/** What a read-only transaction sees. */
	private snapshots: Map<number, Snapshot> | null = null;
	/** The statement that runs, and since when. */
	running: { readonly sql: string; readonly since: number } | null = null;

	constructor(db: Database, processId: number, options: SessionOptions) {
		this.db = db;
		this.processId = processId;
		this.settings = new Settings(options.settings);
		this.user = options.user ?? "root";
		this.database = options.database ?? "dev";
		this.onNotice = options.onNotice;
		this.peer = options.peer ?? "";
		this.startedAt = BigInt(Date.now()) * 1000n;
	}

	get catalog(): Catalog {
		return this.db.cluster.catalog;
	}
	get timeZone(): string {
		return this.settings.get("timezone");
	}
	get searchPath(): readonly string[] {
		return this.settings
			.get("search_path")
			.split(",")
			.map((s) => s.trim().replace(/^"(.*)"$/, "$1"));
	}
	setting(name: string): string {
		return this.settings.get(name);
	}
	setSetting(name: string, value: string): string {
		return this.settings.set(name, value);
	}
	isBeingMade(id: number): boolean {
		return this.db.isBeingMade(id);
	}
	externalFunction(f: FunctionObject): ScalarFunction {
		return this.db.functions.scalar(f);
	}
	externalTableFunction(f: FunctionObject): TableFunction {
		return this.db.functions.table(f);
	}
	externalAggregate(f: FunctionObject): Aggregate {
		return this.db.functions.aggregate(f);
	}
	/** Makes the statement pause before its next step. */
	sleep(seconds: number): void {
		this.pause += seconds;
	}
	/** Stops the statement that another session runs. */
	cancel(processId: number): boolean {
		const other = this.db.sessions.get(processId);
		if (other === undefined) return false;
		other.interrupt();
		return true;
	}

	/** Asks the running statement to stop. */
	interrupt(): void {
		if (this.running !== null) this.cancelled = true;
	}

	/** True between BEGIN and its end, also when the transaction is one in name only. */
	begun = false;

	/** True inside a read-only transaction. */
	get inTransaction(): boolean {
		return this.snapshots !== null;
	}

	notice(severity: Notice["severity"], message: string): void {
		callback(this.onNotice, { severity, message });
	}

	/** Throws when the statement has to stop. */
	readonly check = (): void => {
		if (this.cancelled) throw new RisingWaveError(SqlState.QueryCanceled, "canceling statement due to user request");
		if (performance.now() > this.deadline)
			throw new RisingWaveError(SqlState.QueryCanceled, "canceling statement due to statement timeout");
	};

	close(): void {
		for (const c of this.cursors.values()) if (c.kind === "subscription") c.close();
		this.cursors.clear();
		this.db.sessions.delete(this.processId);
	}

	// ---- running queries ----

	evalContext(): EvalContext {
		return { lenient: !this.settings.flag("batch_expr_strict_mode"), now: { value: this.statementTime } };
	}
	private statementTime: bigint = 0n;

	bindQuery(query: Query, args: readonly Argument[] = []): BoundRelation & { readonly plan: Plan } {
		const binder = new Binder(this, { args });
		const bound = binder.ordered(binder.query(query));
		return { plan: optimize(bound.plan), columns: bound.columns };
	}

	/** Plans a query without parameters, or takes the plan it had before if nothing has changed since. */
	private planOf(query: Query): BoundRelation & { readonly plan: Plan } {
		const known = this.knownOf(query);
		if (known.plan !== undefined) return known.plan;
		this.onlyOnce = false;
		const bound = this.bindQuery(query);
		if (!this.onlyOnce) known.plan = bound;
		return bound;
	}

	private knownOf(key: object): Known {
		const state = `${this.catalog.version} ${this.settings.version} ${this.user} ${this.database}`;
		let known = this.known.get(key);
		if (known?.state !== state) this.known.set(key, (known = { state }));
		return known;
	}

	/** Chooses the indexes that a query uses. */
	access(plan: Plan): Plan {
		checkKeys(plan, "variant");
		const known = new Map<number, IndexPath[]>();
		return chooseAccess(plan, (table) => {
			let list = known.get(table.id);
			if (list === undefined) {
				list = this.catalog
					.indexesOf(table.id)
					.filter((i) => this.db.isReady(i.id))
					.map((index) => ({ index, exprs: this.db.definitions.indexExprs(this, index, table as TableObject) }));
				known.set(table.id, list);
			}
			return list;
		});
	}

	/** Runs a plan on the data as it is now. */
	execute(query: Plan): AsyncGenerator<readonly Row[]> {
		const plan = this.access(query);
		// All reads see the same moment, also those that come late.
		const rows = new Map<string, Snapshot>();
		const at = (p: Scan) => `${p.table.id} ${p.asOf}`;
		visitPlan(plan, (p) => {
			if (p.kind === "scan") rows.set(at(p), this.snapshot(p));
			if (p.kind === "join") for (const l of p.lookups ?? []) rows.set(at(l.scan), this.snapshot(l.scan));
		});
		const sources = new Map<SourceObject, readonly Row[]>();
		visitPlan(plan, (p) => {
			if (p.kind === "sourceScan") sources.set(p.source, []);
		});
		const context = this.evalContext();
		const executor = new BatchExecutor({
			...context,
			zone: this.timeZone,
			scan: (p) => readScan(rows.get(at(p))!, p, context),
			source: (p) => [sources.get(p.source)!],
			system: (t) => t.rows(this as never),
			rowCount: (p) => positions(rows.get(at(p))!, p, context).reduce((n, [from, to]) => n + to - from, 0),
		});
		return sources.size === 0 ? this.drive(executor.run(plan)) : this.withSources(sources, executor.run(plan));
	}

	/** Reads the sources that a plan needs, and runs it. */
	private async *withSources(sources: Map<SourceObject, readonly Row[]>, steps: Generator<readonly Row[]>): AsyncGenerator<readonly Row[]> {
		const stop = new AbortController();
		const watch = setInterval(() => {
			if (this.cancelled || performance.now() > this.deadline) stop.abort();
		}, 50);
		try {
			for (const source of sources.keys()) {
				const rows = await this.db.runner.snapshot(source, stop.signal);
				sources.set(source, rows.map(this.db.definitions.completer(this, source)));
			}
		} finally {
			clearInterval(watch);
			this.check();
		}
		yield* this.drive(steps);
	}

	get clusterId(): string {
		return this.db.cluster.id;
	}

	/** Estimated from the first rows, as they are stored. */
	relationSize(id: number): bigint {
		const { cluster } = this.db;
		const o = cluster.catalog.object(id);
		if (!("key" in o)) return 0n;
		const count = cluster.rowCount(o);
		if (count === 0) return 0n;
		const codec = new RowCodec(
			o.columns.map((c) => c.type),
			[],
		);
		const w = new Writer();
		let n = 0;
		for (const rows of cluster.materialized(id).committed.runs()) {
			for (const row of rows) {
				codec.writeRow(w, row);
				if (++n === 100) break;
			}
			if (n >= 100) break;
		}
		return BigInt(Math.ceil((w.at / Math.max(n, 1)) * count));
	}

	private snapshot(p: Scan): Snapshot {
		const { cluster } = this.db;
		const { id } = p.table;
		if (p.asOf !== undefined) return cluster.past(id, p.asOf);
		const now = cluster.materialized(id).committed;
		if (this.snapshots === null) return now;
		// The transaction started when all tables were in the state they had then.
		return this.snapshots.get(id) ?? now;
	}

	/** Runs a plan step by step, so that others get a turn. */
	private async *drive(steps: Generator<readonly Row[]>): AsyncGenerator<readonly Row[]> {
		let since = performance.now();
		for (const batch of steps) {
			if (this.pause > 0) await this.wait();
			if (performance.now() - since > SLICE_MS) {
				await setImmediate();
				this.check();
				since = performance.now();
			}
			if (batch.length > 0) yield batch;
		}
	}

	/** Waits as long as `sleep` asked for, unless the statement is cancelled. */
	async wait(): Promise<void> {
		const until = performance.now() + this.pause * 1000;
		this.pause = 0;
		for (let left = until - performance.now(); left > 0; left = until - performance.now()) {
			await setTimeout(Math.min(left, 100));
			this.check();
		}
	}

	async collect(plan: Plan): Promise<Row[]> {
		const out: Row[] = [];
		for await (const batch of this.execute(plan)) for (const row of batch) out.push(row);
		return out;
	}

	/** Computes an expression without columns. */
	async evaluate(e: BoundExpr): Promise<Value> {
		return evaluate(e, this.evalContext());
	}

	interval(text: string): Interval {
		try {
			return Interval.parse(text);
		} catch (error) {
			throw invalidParam("interval", messageOf(error));
		}
	}

	checkSqlFunction(f: FunctionObject): void {
		const binder = new Binder(this);
		binder.checkFunction(f);
	}

	filler(table: TableObject): RowFiller {
		return new RowFiller(this, table);
	}

	/** Adds rows given as objects, by column name. Columns that are left out get their default. */
	async insertObjects(name: Name, objects: Iterable<Readonly<Record<string, unknown>>>): Promise<number> {
		this.begin("");
		try {
			const filler = this.filler(findTable(this, name, "insert into"));
			const known = new Map<string, FilledColumn & { readonly read: (v: unknown) => Value }>();
			const rows: Row[] = [];
			for (const o of objects) {
				const row = filler.empty();
				const given: FilledColumn[] = [];
				for (const key in o) {
					const v = o[key];
					let c = known.get(key);
					if (c === undefined) {
						const [found] = filler.columns([key]);
						known.set(key, (c = { ...found!, read: fromJs(found!.type) }));
					}
					if (v === undefined) continue;
					given.push(c);
					if (v !== null) row[c.at] = c.read(v);
				}
				rows.push(filler.complete(row, given));
			}
			await this.store(filler.table, rows);
			return rows.length;
		} finally {
			this.end();
		}
	}

	/** Resolve the field order and readers once, then fill native rows directly from vectors. */
	async insertArrow(name: Name, batch: ArrowBatch): Promise<number> {
		this.begin("");
		try {
			const filler = this.filler(findTable(this, name, "insert into"));
			if (
				!Number.isSafeInteger(batch?.numRows) ||
				batch.numRows < 0 ||
				!Array.isArray(batch.schema?.fields) ||
				typeof batch.getChildAt !== "function"
			) {
				throw invalidParam("batch", "expected an Arrow table or record batch");
			}
			const { numRows } = batch;
			const names = batch.schema.fields.map((field) => field?.name);
			if (names.some((name) => typeof name !== "string") || new Set(names).size !== names.length) {
				throw invalidParam("batch", "Arrow column names must be distinct strings");
			}
			const given = names.length === 0 ? [] : filler.columns(names);
			const columns = given.map(({ at, type }, i) => {
				const vector = batch.getChildAt(i);
				if (!vector || vector.length !== numRows || typeof vector.get !== "function") {
					throw invalidParam("batch", `expected ${numRows} values in Arrow column ${names[i]}`);
				}
				return { at, vector, read: fromJs(type) };
			});
			const rows: Row[] = [];
			for (let i = 0; i < numRows; ++i) {
				const row = filler.empty();
				for (const { at, vector, read } of columns) {
					const value = vector.get(i);
					if (value === undefined) throw invalidParam("batch", `undefined value in Arrow row ${i}`);
					if (value !== null) row[at] = read(value);
				}
				rows.push(filler.complete(row, given));
			}
			await this.store(filler.table, rows);
			return rows.length;
		} finally {
			this.end();
		}
	}

	/** Adds complete rows to a table. */
	async store(table: TableObject, rows: Row[]): Promise<void> {
		await this.write(table, rows);
		await this.flushIfAsked();
	}

	/** Hands changes with complete rows to a table, no faster than its `dml_rate_limit` lets them in. */
	async write(table: TableObject, rows: Row[], ops?: Op[]): Promise<void> {
		const limit = () => this.catalog.rateLimits.get(table.id)?.dml ?? null;
		if (limit() === null || rows.length === 0) return this.hand(table, rows, ops);
		for (let from = 0; from < rows.length; ) {
			const most = limit() ?? rows.length;
			if (most === 0) {
				await setTimeout(50);
				this.check();
				continue;
			}
			let to = Math.min(from + most, rows.length);
			// Both halves of an update go together.
			if (ops?.[to] === UPDATE_INSERT) to++;
			// All sessions share what the table lets in.
			const { paced } = this.db.cluster;
			const now = performance.now();
			const turn = Math.max(paced.get(table.id) ?? 0, now);
			paced.set(table.id, turn + ((to - from) / most) * 1000);
			this.pause = (turn - now) / 1000;
			await this.wait();
			this.hand(table, rows.slice(from, to), ops?.slice(from, to));
			from = to;
		}
	}

	private hand(table: TableObject, rows: Row[], ops?: Op[]): void {
		if (rows.length === 0) return;
		const { cluster } = this.db;
		const job = cluster.job(table.id);
		job.check();
		job.guard(() => {
			const size = 4096;
			for (let i = 0; i < rows.length; i += size)
				job.ingest!.push(
					new Chunk(rows.length <= size ? rows : rows.slice(i, i + size), ops === undefined ? null : ops.slice(i, i + size)),
				);
		});
		cluster.touch();
		job.check();
	}

	// ---- statements ----

	/** Parses statements and runs them one after the other. */
	async *run(sql: string): AsyncGenerator<StatementResult> {
		for (const statement of parseSql(sql)) yield await this.statement(statement, undefined, sql);
	}

	/** Runs one statement. The rows of a query come while they are read. */
	async statement(statement: Statement, args: readonly Argument[] = [], sql = ""): Promise<StatementResult> {
		this.begin(sql);
		try {
			const result = await this.dispatch(statement, args);
			if (statement.kind !== "query") this.end();
			else {
				const query: StatementResult = {
					columns: result.columns,
					tag: result.tag,
					batches: this.finishing(result.batches, (tag) => (query.tag = tag)),
				};
				return query;
			}
			return result;
		} catch (error) {
			this.end();
			throw notTooDeep(error);
		}
	}

	/** A session for one query that is read while this one goes on. */
	fork(): Session {
		const s = this.db.session({
			user: this.user,
			database: this.database,
			peer: this.peer,
			...(this.onNotice && { onNotice: this.onNotice }),
		});
		s.settings = this.settings.copy();
		s.snapshots = this.snapshots;
		return s;
	}

	private begin(sql: string): void {
		this.cancelled = false;
		this.pause = 0;
		this.statementTime = BigInt(Date.now()) * 1000n;
		this.running = { sql, since: performance.now() };
		this.usedObjects.clear();
		const timeout = Number.parseInt(this.settings.get("statement_timeout"), 10);
		this.deadline = timeout > 0 ? performance.now() + timeout : Number.POSITIVE_INFINITY;
	}

	private end(): void {
		this.running = null;
		this.deadline = Number.POSITIVE_INFINITY;
	}

	private async *finishing(batches: StatementResult["batches"], setTag: (tag: string) => void): AsyncGenerator<readonly Row[]> {
		let count = 0;
		try {
			for await (const batch of batches) {
				count += batch.length;
				yield batch;
			}
			setTag(`SELECT ${count}`);
		} finally {
			this.end();
		}
	}

	private async flushIfAsked(): Promise<void> {
		if (this.settings.flag("implicit_flush")) await this.db.cluster.flush();
	}

	private bindDml(s: Statement, args: readonly Argument[], binder: Binder = new Binder(this, { args })): BoundDml {
		if (s.kind === "insert") return bindInsert(this, binder, s);
		if (s.kind === "update") return bindUpdate(this, binder, s);
		if (s.kind === "delete") return bindDelete(this, binder, s);
		throw bindError("not a statement that changes a table");
	}

	/** Types of the parameters of a statement, and the columns of its result. */
	describe(statement: Statement, types: readonly (DataType | null)[] = []): Description {
		const known = this.knownOf(statement);
		const names = types.join();
		if (known.described?.types !== names) known.described = { types: names, result: this.describeAnew(statement, types) };
		return known.described.result;
	}

	private describeAnew(statement: Statement, types: readonly (DataType | null)[]): Description {
		try {
			return this.bindShape(statement, types);
		} catch (error) {
			throw notTooDeep(error);
		}
	}

	private bindShape(statement: Statement, types: readonly (DataType | null)[]): Description {
		const binder = new Binder(this, { args: "unknown" });
		for (const type of types) binder.params.push({ type });
		let columns: readonly ResultColumn[] | null = null;
		if (statement.kind === "query") {
			({ columns } = binder.ordered(binder.query(statement.query)));
		} else if (statement.kind === "insert" || statement.kind === "update" || statement.kind === "delete") {
			columns = this.bindDml(statement, [], binder).returning?.columns ?? null;
		} else {
			columns = showStatement(this, statement, true)?.columns ?? null;
		}
		return { params: binder.params.map((p) => p.type ?? DataType.varchar), columns };
	}

	/** Waits until a new view has what its sources had when it was made. A view whose creation is cancelled goes away. */
	private async catchUp(id: number): Promise<void> {
		const current = this.db.runner.caughtUp(id);
		if (current === undefined) return;
		let ready = false;
		current.then(() => (ready = true));
		try {
			while (!ready) {
				await Promise.race([current, setTimeout(100)]);
				this.check();
			}
			await this.db.cluster.flush();
		} catch (error) {
			await this.db.exclusive(async () => {
				if (!this.catalog.objects.has(id)) return;
				await this.db.removeAll([id]);
				await this.db.saveCatalog();
			});
			throw error;
		}
	}

	private async dispatch(s: Statement, args: readonly Argument[]): Promise<StatementResult> {
		const { cluster } = this.db;
		const ddl = (f: (ddl: Ddl) => Promise<string> | string) => {
			// A statement that finds nothing to do is allowed.
			const idle =
				(s.kind === "createTable" || s.kind === "createView") && s.ifNotExists && this.catalog.findRelation(s.name, this) !== undefined;
			if (this.inTransaction && !idle) throw new RisingWaveError(SqlState.ReadOnlyTransaction, "cannot execute in a read-only transaction");
			return this.db.exclusive(async () => {
				const tag = await f(new Ddl(this));
				this.catalog.version++;
				await this.db.saveCatalog();
				if (tag.startsWith("INSERT")) await this.flushIfAsked();
				return done(tag);
			});
		};
		switch (s.kind) {
			case "query": {
				const { plan, columns } = args.length === 0 ? this.planOf(s.query) : this.bindQuery(s.query, args);
				return { columns, batches: this.execute(plan), tag: "SELECT 0" };
			}
			case "insert":
			case "update":
			case "delete": {
				if (this.inTransaction) throw new RisingWaveError(SqlState.ReadOnlyTransaction, "cannot execute in a read-only transaction");
				const run = async () => {
					// An UPDATE sees what earlier statements have written.
					if (cluster.pending && (s.kind !== "insert" || s.query?.body.kind !== "values")) cluster.advance();
					const dml = this.bindDml(s, args);
					return { dml, ...(await runDml(this, dml)) };
				};
				const { dml, count, rows } = s.kind === "insert" ? await run() : await this.db.writing(run);
				await this.flushIfAsked();
				const tag = s.kind === "insert" ? `INSERT 0 ${count}` : `${s.kind.toUpperCase()} ${count}`;
				return dml.returning === null ? done(tag) : rowsResult(dml.returning.columns, rows, tag);
			}
			case "createTable":
				return ddl((d) => d.createTable(s));
			case "createView": {
				let id: number | undefined;
				const result = await ddl(async (d) => {
					const tag = await d.createView(s);
					id = this.catalog.findRelation(s.name, this)?.id;
					return tag;
				});
				if (s.materialized && id !== undefined && !this.settings.flag("background_ddl")) await this.catchUp(id);
				return result;
			}
			case "createIndex":
				return ddl((d) => d.createIndex(s));
			case "createSink":
				return ddl((d) => d.createSink(s));
			case "createFunction":
				return ddl((d) => d.createFunction(s));
			case "createSchema":
				return ddl((d) => d.createSchema(s));
			case "createDatabase":
				return ddl((d) => d.createDatabase(s));
			case "createUser":
				return ddl((d) => d.createUser(s));
			case "createSubscription":
				return ddl((d) => d.createSubscription(s));
			case "createSecret":
				return ddl((d) => d.createSecret(s));
			case "createConnection":
				return ddl((d) => d.createConnection(s));
			case "drop":
				return ddl((d) => d.drop(s));
			case "alter":
				return ddl((d) => d.alter(s));
			case "alterUser":
				return ddl((d) => d.alterUser(s));
			case "comment":
				return ddl((d) => d.comment(s));
			case "alterSystem":
				return ddl(() => {
					if (this.catalog.users.get(this.user)?.superuser !== true) throw denied("must be superuser to use ALTER SYSTEM");
					cluster.parameters.set(s.name, s.value);
					// A setting of sessions also changes in this one.
					if (this.settings.has(s.name)) this.settings.set(s.name, s.value);
					return "ALTER_SYSTEM";
				});
			case "privileges":
				return ddl((d) => d.privileges(s));
			case "defaultPrivileges":
				return ddl((d) => d.defaultPrivileges(s));
			case "setVariable":
				if (s.name === "database" && s.value !== null) this.switchTo(s.value);
				else this.settings.set(s.name, s.value);
				return done("SET_VARIABLE");
			case "flush":
				await cluster.flush();
				return done("FLUSH");
			case "wait":
				await this.db.settled();
				return done("WAIT");
			case "cancelJobs":
				await new Ddl(this).cancel(s.ids);
				return rowsResult(
					[{ name: "Id", type: DataType.varchar }],
					s.ids.map((id): Row => [String(id)]),
					"CANCEL_COMMAND",
				);
			case "transaction":
				return done(this.transaction(s));
			case "discard":
				return done("DISCARD");
			case "use":
				this.switchTo(s.database);
				return done("USE");
			case "prepare":
				if (this.prepared.has(s.name)) throw new RisingWaveError(SqlState.DuplicateObject, `prepared statement "${s.name}" already exists`);
				this.describe(s.statement, s.types);
				this.prepared.set(s.name, { statement: s.statement, types: s.types });
				return done("PREPARE");
			case "execute": {
				const p = this.prepared.get(s.name);
				if (p === undefined) throw new RisingWaveError(SqlState.UndefinedObject, `prepared statement "${s.name}" does not exist`);
				const { params } = this.describe(p.statement, p.types);
				if (params.length !== s.args.length)
					throw new RisingWaveError(SqlState.SyntaxError, `wrong number of parameters for prepared statement "${s.name}"`, {
						detail: `Expected ${params.length} parameters but got ${s.args.length}.`,
					});
				const binder = new Binder(this);
				return this.dispatch(
					p.statement,
					s.args.map((a, i): Argument => ({ type: params[i]!, value: binder.constant(a, params[i]!, "a parameter of EXECUTE") })),
				);
			}
			case "deallocate":
				if (s.name === null) this.prepared.clear();
				else if (!this.prepared.delete(s.name))
					throw new RisingWaveError(SqlState.UndefinedObject, `prepared statement "${s.name}" does not exist`);
				return done("DEALLOCATE");
			case "declareCursor":
				return this.declareCursor(s);
			case "fetch":
				return this.fetch(s);
			case "closeCursor": {
				if (s.name === null) this.cursors.clear();
				else {
					const c = this.cursor(s.name);
					if (c.kind === "subscription") c.close();
					this.cursors.delete(s.name);
				}
				return done("CLOSE_CURSOR");
			}
			case "explain":
				return explain(this, s);
			case "explainJob":
				return explainJob(this, s);
			case "copyFrom":
				throw notSupported("COPY FROM without a client that sends data");
			case "copyTo": {
				const { plan, columns } = this.bindQuery(s.query, args);
				return { columns, batches: this.execute(plan), tag: "COPY 0" };
			}
			case "truncate":
				throw notSupported("TRUNCATE", "Use DELETE FROM");
			case "refresh":
				throw notSupported("REFRESH TABLE");
			case "noop":
				return done(s.tag);
		}
		const shown = showStatement(this, s);
		if (shown === null) throw notSupported(`the statement ${s.kind}`);
		return shown;
	}

	private switchTo(database: string): void {
		const { catalog } = this;
		catalog.require(this.user, catalog.database(database), "database", "connect");
		this.database = database;
	}

	private transaction(s: Extract<Statement, { kind: "transaction" }>): string {
		this.begun = s.action === "begin";
		if (s.action === "begin") {
			if (this.inTransaction) this.notice("WARNING", "there is already a transaction in progress");
			else if (s.readOnly === true) {
				this.snapshots = new Map();
				for (const [id, job] of this.db.cluster.jobs) if (job.materialize !== null) this.snapshots.set(id, job.materialize.committed);
			} else {
				this.notice(
					"NOTICE",
					"Read-write transaction is not supported yet. Please specify `READ ONLY` to start a read-only transaction.\nFor compatibility, this statement will still succeed but no transaction is actually started.",
				);
			}
			return "BEGIN";
		}
		if (!this.inTransaction) this.notice("WARNING", "there is no transaction in progress");
		this.snapshots = null;
		for (const [name, c] of this.cursors) if (c.kind === "query") this.cursors.delete(name);
		return s.action.toUpperCase();
	}

	// ---- cursors ----

	private cursor(name: string): QueryCursor | CursorReader {
		const c = this.cursors.get(name);
		if (c === undefined) throw new RisingWaveError(SqlState.InvalidCursorName, `cursor "${name}" does not exist`);
		return c;
	}

	private async declareCursor(s: Extract<Statement, { kind: "declareCursor" }>): Promise<StatementResult> {
		if (this.cursors.has(s.name)) throw new RisingWaveError(SqlState.DuplicateCursor, `cursor "${s.name}" already exists`);
		if (s.query === undefined) {
			this.cursors.set(s.name, this.db.subscriptions.open(this, s.subscription!, s.since));
			return done("DECLARE_CURSOR");
		}
		const { plan, columns } = this.bindQuery(s.query);
		const batches = this.execute(plan);
		const rows = (async function* () {
			for await (const b of batches) yield* b;
		})();
		this.cursors.set(s.name, { kind: "query", columns, rows, done: false });
		return done("DECLARE_CURSOR");
	}

	private async fetch(s: Extract<Statement, { kind: "fetch" }>): Promise<StatementResult> {
		const c = this.cursor(s.name);
		const rows: Row[] = [];
		if (c.kind === "subscription") {
			rows.push(...(await c.fetch(s.count, s.timeoutMs ?? 0)));
		} else {
			while (rows.length < s.count && !c.done) {
				const next = await c.rows.next();
				if (next.done) c.done = true;
				else rows.push(next.value);
			}
		}
		return rowsResult(c.columns, rows, `FETCH_CURSOR`);
	}

	/** Names of the open cursors, by kind. */
	cursorNames(kind: "query" | "subscription"): string[] {
		return [...this.cursors].filter(([, c]) => c.kind === kind).map(([n]) => n);
	}
}
