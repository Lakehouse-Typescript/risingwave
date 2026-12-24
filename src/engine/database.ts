import type {
	CatalogObject,
	IndexObject,
	MaterializedViewObject,
	RelationObject,
	SinkObject,
	SubscriptionObject,
	TableObject,
} from "../catalog/objects.ts";
import { type ConnectorOptions, Connectors } from "../connectors/registry.ts";
import { Runner } from "../connectors/runner.ts";
import { closed, internalError, messageOf, RisingWaveError, SqlState } from "../errors.ts";
import type { StoreOptions } from "../storage/store.ts";
import { Materialize } from "../stream/materialize.ts";
import { Outbox } from "../stream/outbox.ts";
import { Input } from "../stream/simple.ts";
import type { Row } from "../types/value.ts";
import { Cluster, type LoadedPart } from "./cluster.ts";
import { type Definition, Definitions } from "./definitions.ts";
import { Durable } from "./durable.ts";
import { type FunctionOptions, Functions } from "./functions.ts";
import { Renamer } from "./renamer.ts";
import { Session, type SessionOptions } from "./session.ts";
import { Subscriptions } from "./subscriptions.ts";
import { addSystemTables } from "./system/index.ts";
import { Watch } from "./watch.ts";

export interface DatabaseOptions {
	readonly functions?: FunctionOptions;
	readonly connectors?: ConnectorOptions;
}

type JobObject = TableObject | MaterializedViewObject | IndexObject | SinkObject | SubscriptionObject;

interface Creation {
	readonly id: number;
	readonly sql: string;
	readonly background: boolean;
	readonly parts: readonly LoadedPart[];
	/** When it began, in microseconds. */
	readonly since: bigint;
}

/** Everything that belongs to one running database: the jobs, the catalog and the sessions. */
export class Database {
	readonly cluster: Cluster = new Cluster();
	readonly definitions: Definitions = new Definitions(this.cluster);
	readonly connectors: Connectors;
	readonly runner: Runner;
	readonly watches = new Set<Watch>();
	readonly functions: Functions;
	readonly renamer: Renamer = new Renamer(this.cluster.catalog);
	readonly sessions = new Map<number, Session>();
	readonly subscriptions: Subscriptions = new Subscriptions(this);
	private readonly building = new Set<Promise<void>>();
	private readonly creations = new Map<number, Creation>();
	private dml: Promise<unknown> = Promise.resolve();
	private lastSession = 0;
	private durable: Durable | null = null;
	/** For work that no client has asked for. */
	readonly internal: Session = new Session(this, 0, {});
	readonly startedAt: bigint = BigInt(Date.now()) * 1000n;
	private ending: Promise<void> | null = null;
	/** Statements that change the catalog run one after the other. */
	private ddl: Promise<unknown> = Promise.resolve();

	constructor(options: DatabaseOptions = {}) {
		this.functions = new Functions(options.functions);
		this.connectors = new Connectors(this.cluster.catalog, options.connectors);
		this.runner = new Runner(this.cluster, this.connectors);
		addSystemTables(this.cluster.catalog);
		this.cluster.createDatabase("dev", "root");
	}

	session(options: SessionOptions = {}): Session {
		const s = new Session(this, options.processId ?? ++this.lastSession, {
			...options,
			settings: { ...this.cluster.parameters.sessionDefaults, ...options.settings },
		});
		this.sessions.set(s.processId, s);
		return s;
	}

	/** Waits for the statements before, and keeps those after waiting. */
	exclusive<T>(f: () => Promise<T>): Promise<T> {
		const run = this.ddl.then(f, f);
		this.ddl = run.catch(() => {});
		return run;
	}

	/** Opens the data directory. Without one, everything is in memory. */
	async open(dataDir?: string, options: Omit<StoreOptions, "onProblem"> = {}): Promise<void> {
		if (dataDir !== undefined) this.durable = await Durable.open(this, dataDir, options);
	}

	/** Objects that are being made by a statement that has not returned. After a crash they are not there. */
	unfinished(): Set<number> {
		return new Set([...this.creations.values()].flatMap((c) => (c.background ? [] : [c.id])));
	}

	/** Runs the job of a new object. */
	async launch(
		o: JobObject,
		definition: Definition,
		options: { readonly check?: () => void; readonly order?: ReadonlyMap<number, number>; readonly background: boolean },
	): Promise<void> {
		const { background, order } = options;
		const job = this.cluster.makeJob(o.id, o.name, definition);
		const creation = { id: o.id, sql: o.sql, background, parts: [] as readonly LoadedPart[], since: BigInt(Date.now()) * 1000n };
		this.creations.set(o.id, creation);
		this.cluster.catalog.version++;
		const check = () => {
			if (!this.cluster.catalog.objects.has(o.id))
				throw new RisingWaveError(SqlState.QueryCanceled, `${o.kind} "${o.name}" has been dropped`);
			options.check?.();
		};
		try {
			await this.cluster.run(job, { check, ...(order === undefined ? {} : { order }), onProgress: (parts) => (creation.parts = parts) });
			this.runner.start(o.id, definition);
		} finally {
			if (!this.cluster.closed) this.creations.delete(o.id);
			this.cluster.catalog.version++;
		}
	}

	/** True when a job has all its rows and still runs. */
	isReady(id: number): boolean {
		return !this.creations.has(id) && this.cluster.jobs.get(id)?.error === null;
	}

	isBeingMade(id: number): boolean {
		return this.creations.has(id);
	}

	/** Jobs that are still loading what was there before. */
	creating(): Creation[] {
		return [...this.creations.values()];
	}

	/** Runs statements that read a table and change it one after the other. */
	writing<T>(f: () => Promise<T>): Promise<T> {
		const run = this.dml.then(f, f);
		this.dml = run.catch(() => {});
		return run;
	}

	/** Resolves when the catalog is on disk, if there is a data directory. */
	async saveCatalog(): Promise<void> {
		if (this.durable === null) return;
		if (this.cluster.closed) throw closed();
		this.durable.touch();
		await this.cluster.flush();
	}

	inBackground(work: Promise<void>): void {
		const run = async () => {
			try {
				await work;
				await this.saveCatalog();
			} catch (error) {
				// Somebody has dropped it, and knows.
				const wanted = !(error instanceof RisingWaveError && error.code === SqlState.QueryCanceled);
				if (wanted && !this.cluster.closed) this.cluster.report("background DDL", messageOf(error));
			} finally {
				this.building.delete(done);
			}
		};
		const done = run();
		this.building.add(done);
	}

	/** Resolves when no job is being created any more. */
	async settled(): Promise<void> {
		while (this.building.size > 0) await Promise.all(this.building);
	}

	/** Removes objects, those that use others first. */
	async removeAll(ids: readonly number[]): Promise<void> {
		for (const id of ids) {
			this.runner.stop(id);
			this.cluster.stop(id);
			this.subscriptions.forget(id);
			this.cluster.catalog.remove(id);
			this.creations.delete(id);
			for (const w of this.watches) if (w.id === id) w.stop();
		}
	}

	/** Objects that read a column of a table. */
	usersOfColumn(table: TableObject, column: number): RelationObject[] {
		const out: RelationObject[] = [];
		for (const o of this.cluster.catalog.dependents(table.id)) {
			if (o.kind === "view") {
				if (o.sql.toLowerCase().includes(table.columns[column]!.name.toLowerCase())) out.push(o);
				continue;
			}
			if (o.kind === "sink" && o.into === table.id && o.intoColumns!.includes(column)) {
				out.push(o);
				continue;
			}
			const job = this.cluster.jobs.get(o.id);
			if (job?.inputs.some((i) => i.relation === table.id && i.target instanceof Input && i.target.columns.includes(column)))
				out.push(o as RelationObject);
		}
		return out;
	}

	/** Replaces the job of a table by one with other columns, and connects those who read it. */
	reshape(
		session: Session,
		table: TableObject,
		map: (row: Row) => Row,
		adapt?: (reader: Input) => void,
		moved: (column: number) => number = (c) => c,
	): void {
		const { cluster } = this;
		this.runner.stop(table.id);
		if (cluster.pending) cluster.advance();
		const old = cluster.job(table.id);
		const definition = this.definitions.table(session, table);
		const job = cluster.makeJob(table.id, table.name, definition);
		if (!(definition.materialize instanceof Materialize) || old.materialize === null)
			throw internalError("a table without rows of its own");
		cluster.replace(
			old,
			job,
			map,
			(target) => {
				if (!(target instanceof Input)) return;
				adapt?.(target);
				target.resize(table.columns.length);
			},
			moved,
		);
		cluster.catalog.replace(table);
		this.runner.start(table.id, definition);
		for (const w of this.watches) if (w.id === table.id) w.reshaped(table);
	}

	/** Replaces the job of a view by one for another query. */
	redefine(view: MaterializedViewObject, definition: Definition): void {
		const { cluster } = this;
		this.runner.stop(view.id);
		cluster.redefine(cluster.job(view.id), cluster.makeJob(view.id, view.name, definition));
		cluster.catalog.replace(view);
		this.runner.start(view.id, definition);
	}

	/** Puts a sink in the place of another. It delivers what the old one has not delivered yet. */
	succeed(old: SinkObject, sink: SinkObject, definition: Definition): void {
		const { cluster } = this;
		if (cluster.pending) cluster.advance();
		this.runner.stop(old.id);
		const columns = sink.columns.map((c) => old.columns.findIndex((o) => o.name === c.name && o.type === c.type));
		const waiting = cluster.job(old.id).operators.find((o) => o instanceof Outbox);
		cluster.succeed(cluster.job(old.id), cluster.makeJob(sink.id, sink.name, definition));
		if (waiting !== undefined) definition.outbox!.adopt(waiting, (row) => columns.map((c) => (c === -1 ? null : row[c]!)));
		cluster.catalog.replace(sink, old.id);
		cluster.touch();
		this.runner.start(sink.id, definition);
	}

	/** Follows a table or a materialized view until the watch is stopped. */
	watch(relation: TableObject | MaterializedViewObject, snapshot: boolean): Watch {
		const watch = new Watch(this, relation, snapshot);
		this.watches.add(watch);
		return watch;
	}

	/** Stops the connectors and the jobs. What has come in is stored first. */
	close(): Promise<void> {
		this.ending ??= this.end();
		return this.ending;
	}

	private async end(): Promise<void> {
		try {
			await this.runner.close();
			await this.cluster.close();
		} finally {
			for (const w of this.watches) w.stop();
			await this.settled();
			await this.durable?.close();
		}
	}

	object<T extends CatalogObject>(id: number): T {
		return this.cluster.catalog.object<T>(id);
	}
}
