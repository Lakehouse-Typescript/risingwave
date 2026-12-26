import { randomUUID } from "node:crypto";
import { setImmediate, setTimeout as sleep } from "node:timers/promises";
import { Catalog, type Database, SYSTEM_SCHEMAS } from "../catalog/catalog.ts";
import type { StoredRelation } from "../catalog/objects.ts";
import { callback, internalError, messageOf, RisingWaveError, SqlState } from "../errors.ts";
import type { Snapshot } from "../storage/btree.ts";
import { Chunk } from "../stream/chunk.ts";
import type { Operator, StreamContext } from "../stream/operator.ts";
import { ROW_ID_EPOCH_MS } from "../types/datetime.ts";
import type { Row, Value } from "../types/value.ts";
import { Job, type JobParts, Tap } from "./job.ts";
import { Parameters } from "./settings.ts";

/** How long the thread may be held before others get a turn, in milliseconds. */
const SLICE_MS = 20;

/** Trouble that no statement has reported. */
export interface Problem {
	/** When it first came up. */
	readonly at: Date;
	/** Name of the source, sink, table or view that has it. */
	readonly source: string;
	/** What is wrong. */
	readonly message: string;
	/** How often it has come up. */
	count: number;
}

/** What wants to know when an epoch ends. */
export interface EpochListener {
	epoch(time: bigint): void;
}

/** What takes part in making epochs durable. */
export interface Persistence {
	/** Called at the end of an epoch, before anything else can change. Resolves once it is on disk. */
	checkpoint(cluster: Cluster): Promise<void>;
	add(job: Job): void;
	remove(job: Job): void;
}

/** What happens while a job loads the rows that are there already. */
export interface Loading {
	/** Throws to stop. */
	readonly check?: () => void;
	/** Relations with a higher number are loaded after those with a lower one. */
	readonly order?: ReadonlyMap<number, number>;
	/** Given once. The counts go up as rows are loaded. */
	readonly onProgress?: (parts: readonly LoadedPart[]) => void;
}

export interface LoadedPart {
	readonly relation: number;
	readonly done: number;
	readonly total: number;
}

/** How much has been loaded, such as `12.50% (25/200)`. */
export function loadedText(parts: readonly LoadedPart[]): string {
	const sum = (f: (p: LoadedPart) => number) => parts.reduce((n, p) => n + f(p), 0);
	const done = sum((p) => p.done);
	const total = sum((p) => p.total);
	return `${(total === 0 ? 0 : (done / total) * 100).toFixed(2)}% (${done}/${total})`;
}

/**
 * Runs the streaming jobs. Rows flow through the operators as they come in; at the end of
 * each epoch all jobs settle together, and only then queries see the new state.
 */
export class Cluster {
	readonly catalog: Catalog = new Catalog();
	readonly parameters: Parameters = new Parameters();
	readonly jobs = new Map<number, Job>();
	readonly listeners = new Set<EpochListener>();
	readonly problems: Problem[] = [];
	/** Told about each problem the first time it comes up. */
	onProblem: ((problem: Problem) => void) | undefined;
	readonly now: { value: Value } = { value: 0n };
	/** Kept with the data. */
	id: string = randomUUID();
	persistence: Persistence | null = null;
	/** Jobs so that each comes after those it reads from. */
	private order: Job[] = [];
	private loading = new Set<Tap>();
	private dirty = false;
	private timer: NodeJS.Timeout | null = null;
	private saving: Promise<void> = Promise.resolve();
	private flushing: Promise<void> | null = null;
	/** The last epoch that is safely stored. */
	stored = 0n;
	private readonly storedListeners = new Set<() => void>();
	/** An epoch has ended that no checkpoint has written. */
	private unsaved = false;
	private lastId = 0n;
	/** When the tables with a `dml_rate_limit` let the next rows in. */
	readonly paced: Map<number, number> = new Map();
	private readonly history = new Map<number, { time: number; rows: Snapshot }[]>();
	closed = false;
	epochs = 0;

	constructor() {
		const { catalog } = this;
		catalog.users.set("root", { id: 1, name: "root", superuser: true, createDb: true, createUser: true, login: true, password: null });
		catalog.users.set("postgres", {
			id: 2,
			name: "postgres",
			superuser: true,
			createDb: true,
			createUser: true,
			login: true,
			password: null,
		});
		catalog.users.set("rwadmin", {
			id: 3,
			name: "rwadmin",
			superuser: true,
			createDb: true,
			createUser: true,
			login: true,
			password: null,
		});
		catalog.nextId = 10;
		this.tickClock();
	}

	createDatabase(name: string, owner: string): Database {
		const db = this.catalog.addDatabase(name, owner);
		for (const s of ["public", ...SYSTEM_SCHEMAS]) this.catalog.addSchema(name, s, owner);
		return db;
	}

	/** Time of the current epoch in microseconds. Never stands still. */
	private tickClock(): void {
		const now = BigInt(Date.now()) * 1000n;
		const last = this.now.value as bigint;
		this.now.value = now > last ? now : last + 1n;
	}

	/** Time of the epoch that is being filled. It begins with the first row that asks. */
	readonly proctime = (): bigint => {
		if (!this.filling) {
			this.tickClock();
			this.filling = true;
		}
		return this.now.value as bigint;
	};
	private filling = false;

	/** Goes on after the last epoch of an earlier run of the program. */
	continueFrom(epoch: bigint): void {
		this.now.value = epoch;
		this.stored = epoch;
		this.tickClock();
	}

	/** Context for the expressions of a streaming job. */
	streamContext(zone: string, name: string): StreamContext {
		return {
			lenient: true,
			zone,
			now: this.now,
			proctime: this.proctime,
			onError: (e) => this.report(name, e.message),
			onWatermarkDrop: (reason, count) =>
				this.report(name, reason === "late" ? "row dropped before the watermark" : "row dropped with a null watermark column", count),
		};
	}

	/** Remembers a problem that did not stop anything. */
	report(source: string, message: string, count = 1): void {
		const known = this.problems.find((p) => p.source === source && p.message === message);
		if (known !== undefined) {
			known.count += count;
			return;
		}
		const problem: Problem = { at: new Date(), source, message, count };
		this.problems.push(problem);
		callback(this.onProblem, problem);
		if (this.problems.length > 1000) this.problems.shift();
	}

	/** Ids for rows without a key. They go up, so that rows stay in the order they came in, and hold the time in their upper bits. */
	readonly nextRowId = (): bigint => {
		const id = (this.proctime() / 1000n - ROW_ID_EPOCH_MS) << 22n;
		this.lastId = id > this.lastId ? id : this.lastId + 1n;
		return this.lastId;
	};

	// ---- epochs ----

	/** Says that something has been pushed. */
	touch(): void {
		this.dirty = true;
	}

	get pending(): boolean {
		return this.dirty;
	}

	/** Ends the epoch: every job settles, and queries see the result. */
	advance(): void {
		this.dirty = false;
		this.filling = false;
		this.tickClock();
		for (const job of this.order) job.barrier();
		for (const tap of this.loading) tap.barrier();
		const keep = this.parameters.number("time_travel_retention_ms");
		for (const job of this.order) {
			const before = job.materialize?.committed;
			if (job.materialize?.commit() && keep > 0) this.remember(job.id, before!, keep);
		}
		this.epochs++;
		const epoch = this.now.value as bigint;
		for (const l of this.listeners) l.epoch(epoch);
		if (this.persistence === null) this.confirm(epoch);
		else this.unsaved = true;
	}

	private confirm(epoch: bigint): void {
		this.stored = epoch;
		for (const f of this.storedListeners) f();
	}

	/** Calls back whenever an epoch has been stored, until the signal is aborted. */
	onStored(signal: AbortSignal, f: () => void): void {
		this.storedListeners.add(f);
		signal.addEventListener("abort", () => this.storedListeners.delete(f), { once: true });
	}

	private remember(id: number, rows: Snapshot, keep: number): void {
		const time = Date.now();
		let list = this.history.get(id);
		if (list === undefined) this.history.set(id, (list = []));
		// Holds until `time`, when the new state took its place.
		list.push({ time, rows });
		while (list.length > 0 && list[0]!.time < time - keep) list.shift();
	}

	/** Rows of a relation at some time in the past. */
	past(id: number, time: number): Snapshot {
		const keep = this.parameters.number("time_travel_retention_ms");
		if (time < Date.now() - keep) {
			throw new RisingWaveError(SqlState.InvalidParameterValue, "the time of FOR SYSTEM_TIME AS OF is older than what is kept", {
				hint: "ALTER SYSTEM SET time_travel_retention_ms says how long old data is kept",
			});
		}
		const found = this.history.get(id)?.find((h) => h.time > time);
		return found?.rows ?? this.materialized(id).committed;
	}

	/** Ends the epoch and waits until it is on disk. Calls at the same time share the work. */
	flush(): Promise<void> {
		this.flushing ??= (async () => {
			await setImmediate();
			this.flushing = null;
			this.advance();
			await this.save();
		})();
		return this.flushing;
	}

	private save(): Promise<void> {
		if (this.persistence === null) return Promise.resolve();
		const epoch = this.now.value as bigint;
		this.unsaved = false;
		const done = this.persistence.checkpoint(this).then(
			() => this.confirm(epoch),
			(error) => {
				this.unsaved = true;
				throw error;
			},
		);
		this.saving = done.catch(() => {});
		return done;
	}

	/** Starts ending an epoch every now and then. This keeps the process running until `close()`. */
	start(): void {
		const run = async () => {
			this.timer = null;
			if (this.closed) return;
			try {
				if (this.dirty || this.unsaved || this.order.some((j) => j.timed) || this.loading.size > 0) await this.flush();
			} catch (error) {
				this.report("checkpoint", messageOf(error));
			}
			if (!this.closed) schedule();
		};
		const schedule = () => {
			this.timer = setTimeout(run, this.parameters.number("barrier_interval_ms"));
		};
		schedule();
	}

	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		if (this.timer !== null) clearTimeout(this.timer);
		if (this.dirty || this.unsaved) await this.flush();
		await this.saving;
	}

	// ---- jobs ----

	job(id: number): Job {
		const job = this.jobs.get(id);
		if (job === undefined) throw internalError(`object ${id} has no job`);
		return job;
	}

	/** The stored rows of a relation. */
	materialized(id: number): NonNullable<Job["materialize"]> {
		const job = this.job(id);
		job.check();
		return job.materialize!;
	}

	makeJob(id: number, name: string, parts: JobParts): Job {
		return new Job(id, name, parts, (job, error) => this.report(job.name, `the job stopped: ${error.message}`));
	}

	/** Puts the jobs in order. Throws when a sink would feed its own input. */
	private sorted(jobs: Iterable<Job>): Job[] {
		const all = new Map([...jobs].map((j) => [j.id, j]));
		const after = new Map<number, number[]>();
		for (const j of all.values()) {
			after.set(j.id, [...(after.get(j.id) ?? []), ...j.inputs.map((i) => i.relation)]);
			if (j.into !== null) after.set(j.into, [...(after.get(j.into) ?? []), j.id]);
		}
		const out: Job[] = [];
		const state = new Map<number, "open" | "done">();
		const visit = (id: number) => {
			if (state.get(id) === "done") return;
			if (state.get(id) === "open")
				throw new RisingWaveError(SqlState.InvalidTableDefinition, "Creating such a sink will result in circular dependency.");
			state.set(id, "open");
			for (const d of after.get(id) ?? []) visit(d);
			state.set(id, "done");
			const job = all.get(id);
			if (job !== undefined) out.push(job);
		};
		for (const id of [...all.keys()].sort((a, b) => a - b)) visit(id);
		return out;
	}

	/** Checks that a job can be added. */
	checkOrder(job: Job): void {
		this.sorted([...this.jobs.values(), job]);
	}

	/** Loads what a job reads, and lets it follow the changes from then on. */
	async run(job: Job, loading: Loading = {}): Promise<void> {
		const { check = () => {}, order = new Map<number, number>(), onProgress } = loading;
		this.checkOrder(job);
		this.persistence?.add(job);
		if (this.dirty) this.advance();
		// What the job sends out while it loads belongs to an epoch that is not stored yet.
		this.proctime();
		const inputs = job.inputs.map((input) => {
			const from = this.materialized(input.relation);
			const tap = new Tap(job, input.target);
			from.outputs.push({ op: tap, port: 0 });
			this.loading.add(tap);
			return { ...input, tap, rows: from.committed, marks: [...from.marks] };
		});
		job.taps = inputs.map((i) => i.tap);
		try {
			let since = performance.now();
			const pause = async () => {
				if (performance.now() - since < SLICE_MS) return;
				await setImmediate();
				check();
				if (this.closed) throw new RisingWaveError(SqlState.QueryCanceled, "the database is closing");
				since = performance.now();
			};
			const level = (i: { readonly relation: number }) => order.get(i.relation) ?? 0;
			const parts = inputs.filter((i) => !i.skipSnapshot).map((i) => ({ relation: i.relation, done: 0, total: i.rows.size }));
			onProgress?.(parts);
			let failed = false;
			const load = async (i: { readonly relation: number; readonly target: Operator; readonly rows: Snapshot }, part: { done: number }) => {
				let at = 0;
				for (const run of i.rows.runs()) {
					for (let from = 0; from < run.length && !failed; ) {
						const limit = this.catalog.rateLimits.get(job.id)?.backfill;
						if (limit !== undefined && (limit === 0 || performance.now() < at)) {
							await sleep(limit === 0 ? 50 : Math.min(at - performance.now(), 50));
							since = 0;
							await pause();
							continue;
						}
						const rows = limit === undefined && from === 0 ? run : run.slice(from, from + (limit ?? run.length));
						i.target.push(Chunk.inserts(rows as Chunk["rows"]), 0);
						from += rows.length;
						part.done += rows.length;
						if (limit !== undefined) at = performance.now() + (rows.length / limit) * 1000;
						await pause();
					}
				}
			};
			const steps = inputs
				.filter((i) => !i.skipSnapshot)
				.map((i, n) => ({ level: i.first ? -1 : level(i), run: () => load(i, parts[n]!) }))
				.sort((a, b) => a.level - b.level);
			while (steps.length > 0) {
				// A limit is for each relation, so those go on side by side.
				const paced = this.catalog.rateLimits.get(job.id)?.backfill !== undefined;
				const next = steps.splice(0, paced ? steps.findLastIndex((x) => x.level === steps[0]!.level) + 1 : 1);
				try {
					await Promise.all(next.map((x) => x.run()));
				} catch (error) {
					failed = true;
					throw error;
				}
			}
			for (const i of inputs) for (const [column, value] of i.marks) i.target.watermark(column, value, 0);
			for (const op of job.operators) op.barrier();
			await pause();
			// Epochs that ended meanwhile.
			while (job.taps.some((t) => t.behind > 1)) {
				this.replay(job);
				await pause();
			}
			if (this.dirty) this.advance();
			while (job.taps.some((t) => t.behind > 0)) this.replay(job);
		} catch (error) {
			this.detach(job);
			this.persistence?.remove(job);
			throw error;
		}
		for (const t of job.taps) {
			t.open();
			this.loading.delete(t);
		}
		job.materialize?.commit();
		this.jobs.set(job.id, job);
		this.order = this.sorted(this.jobs.values());
		this.touch();
	}

	private replay(job: Job): void {
		for (const t of job.taps) t.replay();
		for (const op of job.operators) op.barrier();
	}

	/** Puts a job in place that has its state already. */
	resume(job: Job): void {
		this.follow(job);
		job.materialize?.commit();
		this.jobs.set(job.id, job);
		this.order = this.sorted(this.jobs.values());
	}

	/** Puts a job with another query in place. It goes on with the rows of the old one, and sees what changes from now on. */
	redefine(old: Job, job: Job): void {
		if (this.dirty) this.advance();
		this.sorted([...[...this.jobs.values()].filter((j) => j !== old), job]);
		this.detach(old);
		this.replace(
			old,
			job,
			(row) => row,
			() => {},
			undefined,
			false,
		);
		this.follow(job);
	}

	/** Connects a job to what it reads, without the rows that are there already. */
	private follow(job: Job): void {
		job.taps = job.inputs.map((input) => {
			const tap = new Tap(job, input.target);
			this.job(input.relation).materialize!.outputs.push({ op: tap, port: 0 });
			tap.open();
			return tap;
		});
	}

	/** Puts another job for the same relation in place, with the rows changed to fit. */
	replace(
		old: Job,
		job: Job,
		map: (row: Row) => Row,
		adapt: (reader: Operator) => void,
		moved: (column: number) => number = (c) => c,
		states = true,
	): void {
		const from = old.materialize!;
		const to = job.materialize!;
		this.persistence?.add(job);
		to.load(from.committed.rows(), map);
		for (const [column, value] of from.marks) to.marks.set(moved(column), value);
		if (states) {
			// An operator may have come or gone, so what belongs together goes by name.
			const names = job.stateNames();
			for (const [i, name] of old.stateNames().entries()) {
				const at = names.indexOf(name);
				if (at !== -1 && old.states[i] !== from.states[0] && job.states[at] !== to.states[0]) old.states[i]!.copyTo(job.states[at]!);
			}
		}
		for (const reader of this.jobs.values()) for (const i of reader.inputs) if (i.relation === old.id) adapt(i.target);
		to.outputs.push(...from.outputs);
		from.outputs.length = 0;
		to.commit();
		this.persistence?.remove(old);
		this.history.delete(old.id);
		this.jobs.set(job.id, job);
		this.order = this.sorted(this.jobs.values());
	}

	/** Puts a job without rows of its own in the place of another. It sees what changes from now on. */
	succeed(old: Job, job: Job): void {
		if (this.dirty) this.advance();
		const order = this.sorted([...[...this.jobs.values()].filter((j) => j !== old), job]);
		this.stop(old.id);
		this.persistence?.add(job);
		this.jobs.set(job.id, job);
		this.follow(job);
		this.order = order;
	}

	private detach(job: Job): void {
		for (const [i, input] of job.inputs.entries()) {
			const tap = job.taps[i];
			if (tap === undefined) continue;
			this.loading.delete(tap);
			const outputs = this.jobs.get(input.relation)?.materialize?.outputs;
			const at = outputs?.findIndex((o) => o.op === tap) ?? -1;
			if (at !== -1) outputs!.splice(at, 1);
		}
	}

	stop(id: number): void {
		const job = this.jobs.get(id);
		if (job === undefined) return;
		this.detach(job);
		this.jobs.delete(id);
		this.history.delete(id);
		this.order = this.order.filter((j) => j !== job);
		this.persistence?.remove(job);
	}

	rowCount(table: StoredRelation): number {
		return this.jobs.get(table.id)?.materialize?.committed.size ?? 0;
	}
}
