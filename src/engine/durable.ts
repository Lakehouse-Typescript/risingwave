import type {
	CatalogObject,
	IndexObject,
	MaterializedViewObject,
	SinkObject,
	SubscriptionObject,
	TableObject,
} from "../catalog/objects.ts";
import { messageOf, RisingWaveError, SqlState } from "../errors.ts";
import { RowCodec } from "../storage/codec.ts";
import { type StateChanges, Store, type StoreOptions } from "../storage/store.ts";
import type { StateLog } from "../stream/state.ts";
import type { Cluster, Persistence } from "./cluster.ts";
import type { Database } from "./database.ts";
import type { Definition } from "./definitions.ts";
import type { Job } from "./job.ts";
import { loadCatalog, type SavedJob, saveCatalog } from "./saved.ts";

type JobObject = TableObject | MaterializedViewObject | IndexObject | SinkObject | SubscriptionObject;

interface Tracked {
	/** Number under which the states of the job are stored. A job that is made anew gets another one. */
	readonly run: number;
	readonly codecs: readonly RowCodec[];
	/** What the numbers of the stored states stand for. */
	readonly states: readonly string[];
	/** The number under which each state of the job is stored. */
	readonly numbers: readonly number[];
}

const codecOf = (s: StateLog) => new RowCodec(s.types, s.key);

/** Connects the running jobs with the files they are kept in. */
export class Durable implements Persistence {
	private readonly db: Database;
	private readonly store: Store;
	private readonly tracked = new Map<Job, Tracked>();
	private nextRun = 1;
	private savedVersion = -1;
	/** Set when something has changed that the version of the catalog does not tell. */
	private changed = true;

	private constructor(db: Database, store: Store) {
		this.db = db;
		this.store = store;
	}

	/** Opens a data directory, and brings back what is in it. */
	static async open(db: Database, dir: string, options: Omit<StoreOptions, "onProblem"> = {}): Promise<Durable> {
		const store = await Store.open(dir, { ...options, onProblem: (message) => db.cluster.report("storage", message) });
		const durable = new Durable(db, store);
		try {
			if (store.meta !== null) await durable.recover(store.meta);
			db.cluster.persistence = durable;
			await db.cluster.flush();
			return durable;
		} catch (error) {
			await store.close();
			throw error;
		}
	}

	add(job: Job): void {
		this.track(job, this.nextRun++);
	}

	private track(job: Job, run: number, before: readonly string[] = []): void {
		for (const s of job.states) s.open();
		const now = job.stateNames();
		const states = [...before, ...now.filter((s) => !before.includes(s))];
		this.tracked.set(job, { run, codecs: job.states.map(codecOf), states, numbers: now.map((s) => states.indexOf(s)) });
		this.changed = true;
	}

	remove(job: Job): void {
		const t = this.tracked.get(job);
		if (t === undefined) return;
		this.tracked.delete(job);
		this.store.dead.add(t.run);
		this.changed = true;
	}

	/** Has the catalog written with the next checkpoint. */
	touch(): void {
		this.changed = true;
	}

	checkpoint(cluster: Cluster): Promise<void> {
		const changes: StateChanges[] = [];
		for (const [job, t] of this.tracked) {
			if (job.error !== null && cluster.catalog.objects.get(job.id)?.kind !== "table") {
				// What it holds is not consistent, so it is made anew at the next start.
				this.remove(job);
				continue;
			}
			for (const [state, log] of job.states.entries()) {
				const taken = log.take();
				if (taken !== null && job.error === null)
					changes.push({ run: t.run, state: t.numbers[state]!, codec: t.codecs[state]!, rows: taken.rows, live: taken.live });
			}
		}
		let meta: string | null = null;
		const { version } = cluster.catalog;
		if (this.changed || version !== this.savedVersion) {
			this.changed = false;
			this.savedVersion = version;
			const jobs: SavedJob[] = [];
			for (const job of cluster.jobs.values()) {
				const t = this.tracked.get(job);
				if (t !== undefined) jobs.push({ id: job.id, run: t.run, states: t.states });
			}
			meta = saveCatalog(cluster, jobs, this.nextRun, this.db.unfinished());
		}
		return this.store.write(cluster.now.value as bigint, meta, changes);
	}

	async close(): Promise<void> {
		await this.store.close();
	}

	// ---- coming back ----

	/** The operators of an object, and for a changed plan the object that goes with them. */
	private define(o: JobObject): { readonly o: JobObject; readonly definition: Definition } {
		const { db } = this;
		const { definitions } = db;
		const session = db.internal;
		switch (o.kind) {
			case "table":
				return { o, definition: definitions.table(session, o) };
			case "materialized view": {
				const planned = definitions.planView(session, o);
				const now: MaterializedViewObject = {
					...o,
					columns: planned.columns,
					key: planned.key,
					streamKey: planned.streamKey,
					appendOnly: planned.appendOnly,
					watermarkColumns: planned.watermarkColumns,
				};
				// Columns keep what is not in the query, such as comments.
				const same =
					o.columns.length === now.columns.length &&
					o.columns.every((c, i) => c.type.equals(now.columns[i]!.type)) &&
					JSON.stringify(o.key) === JSON.stringify(now.key) &&
					String(o.streamKey) === String(now.streamKey);
				const used = same ? o : now;
				return { o: used, definition: definitions.view(session, used, planned) };
			}
			case "index": {
				const table = db.object<TableObject | MaterializedViewObject>(o.table);
				return { o, definition: definitions.index(session, o, table, definitions.indexExprs(session, o, table)) };
			}
			case "sink":
				return { o, definition: definitions.sink(session, o, definitions.planSink(session, o)) };
			case "subscription":
				return { o, definition: db.subscriptions.define(o) };
		}
	}

	private async recover(meta: string): Promise<void> {
		const { db, store } = this;
		const { cluster } = db;
		const saved = loadCatalog(cluster, meta);
		this.nextRun = saved.nextRun;
		cluster.continueFrom(store.epoch);
		const known = new Map(saved.jobs.map((j) => [j.id, j]));
		const jobs: { readonly o: JobObject; readonly definition: Definition; readonly job: Job; readonly was: SavedJob | null }[] = [];
		/** States by run and number, with the number they have now. */
		const places = new Map<number, (StateLog | null)[]>();
		const fresh = new Set<number>();
		for (const found of [...cluster.catalog.objects.values()].sort((a, b) => a.id - b.id)) {
			if (!isJob(found)) continue;
			let made: ReturnType<Durable["define"]>;
			try {
				made = this.define(found);
			} catch (error) {
				throw new RisingWaveError(SqlState.DataCorrupted, `cannot bring back the ${found.kind} "${found.name}": ${messageOf(error)}`, {
					cause: error,
					hint: "Open the database with the functions it had, and with the version of the package that wrote it.",
				});
			}
			const { o, definition } = made;
			if (o !== found) cluster.catalog.replace(o);
			const job = cluster.makeJob(o.id, o.name, definition);
			const was = known.get(o.id);
			const states = job.stateNames();
			const same = was !== undefined && states.every((s) => was.states.includes(s));
			// The rows of a table are nowhere else, so those are taken over in any case.
			const usable = was !== undefined && (o.kind === "table" || (same && !job.inputs.some((i) => fresh.has(i.relation))));
			if (!usable) {
				fresh.add(o.id);
				jobs.push({ o, definition, job, was: null });
				continue;
			}
			places.set(
				was.run,
				was.states.map((s) => job.states[states.indexOf(s)] ?? null),
			);
			if (o.kind === "table" && states.some((s) => s.startsWith("StreamMaterialize") && !was.states.includes(s))) {
				throw new RisingWaveError(SqlState.DataCorrupted, `the rows of table "${o.name}" were stored with other columns`);
			}
			jobs.push({ o, definition, job, was });
		}
		const codecs = new Map<StateLog, RowCodec>();
		await store.restore((run, state) => {
			const log = places.get(run)?.[state];
			if (log === undefined || log === null) return null;
			let codec = codecs.get(log);
			if (codec === undefined) codecs.set(log, (codec = codecOf(log)));
			return { codec, restore: log.restore };
		});
		const live = new Set(jobs.flatMap((j) => (j.was === null ? [] : [j.was.run])));
		for (let run = 1; run < this.nextRun; run++) if (!live.has(run)) store.dead.add(run);
		for (const { o, job, was } of jobs) {
			if (was === null) {
				if (known.has(o.id)) cluster.report(o.name, `the ${o.kind} is computed anew, because its state could not be used`);
				this.add(job);
				await cluster.run(job);
			} else {
				this.track(job, was.run, was.states);
				cluster.resume(job);
			}
		}
		for (const { o, definition } of jobs) db.runner.start(o.id, definition);
	}
}

function isJob(o: CatalogObject): o is JobObject {
	return o.kind === "table" || o.kind === "materialized view" || o.kind === "index" || o.kind === "sink" || o.kind === "subscription";
}
