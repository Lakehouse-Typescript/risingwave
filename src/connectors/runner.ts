import { setImmediate, setTimeout } from "node:timers/promises";
import type { SinkObject, SourceObject } from "../catalog/objects.ts";
import type { Cluster } from "../engine/cluster.ts";
import type { Definition, Feed } from "../engine/definitions.ts";
import type { Job } from "../engine/job.ts";
import { messageOf, notSupported } from "../errors.ts";
import { Chunk, DELETE, INSERT, type Op } from "../stream/chunk.ts";
import { type Key, type Row, rowKey } from "../types/value.ts";
import type { SinkWriter, SourceBatch } from "./connector.ts";
import type { DecodedRow, Decoder, KeyMove } from "./decode.ts";
import type { Encoder } from "./encode.ts";
import type { Connectors } from "./registry.ts";

const FIRST_DELAY_MS = 100;
const LAST_DELAY_MS = 30_000;
/** An epoch ends early when this many rows have come in, so that not too much waits to be stored. */
const MAX_ROWS_PER_EPOCH = 200_000;
/** How long closing waits for sinks that still have something to write. */
const CLOSE_MS = 5000;
/** How long it waits for a connector that does not notice that it has to stop. */
const STOP_MS = 1000;

interface Task {
	readonly definition: Definition;
	readonly stop: AbortController;
	readonly done: Promise<void>[];
	/** One for each feed: resolves when what its source had at the start has come in, or when that cannot be waited for. */
	readonly current: Promise<void>[];
	/** Tries to write what is left. */
	drain?: () => Promise<void>;
}

/** Waits for work to end, but not for long. */
async function soon(work: (Promise<void> | undefined)[], ms = CLOSE_MS): Promise<void> {
	const late = new AbortController();
	await Promise.race([Promise.all(work), setTimeout(ms, undefined, { signal: late.signal }).catch(() => {})]);
	late.abort();
}

/** Keeps the connectors of the running jobs going: reads from the sources and writes to the sinks. */
export class Runner {
	private readonly cluster: Cluster;
	private readonly connectors: Connectors;
	private readonly tasks = new Map<number, Task>();
	private taken = 0;

	constructor(cluster: Cluster, connectors: Connectors) {
		this.cluster = cluster;
		this.connectors = connectors;
	}

	/** Starts the connectors of a job that is in place. */
	start(id: number, definition: Definition): void {
		if (definition.feeds.length === 0 && definition.outbox === undefined) return;
		const task: Task = { definition, stop: new AbortController(), done: [], current: [] };
		this.tasks.set(id, task);
		for (const feed of definition.feeds) {
			const { promise, resolve } = Promise.withResolvers<void>();
			task.current.push(promise);
			task.stop.signal.addEventListener("abort", () => resolve(), { once: true });
			task.done.push(this.read(id, feed, task.stop.signal, resolve).finally(resolve));
		}
		if (definition.outbox !== undefined) this.write(this.cluster.catalog.object<SinkObject>(id), definition.outbox, task);
	}

	/** Resolves when the sources of a job have given what they had when it was started. Undefined for a job without sources. */
	caughtUp(id: number): Promise<unknown> | undefined {
		const task = this.tasks.get(id);
		return task === undefined || task.current.length === 0 ? undefined : Promise.all(task.current);
	}

	/** Stops the connectors of a job. Nothing of it comes in once this has returned. */
	stop(id: number): void {
		this.tasks.get(id)?.stop.abort();
		this.tasks.delete(id);
	}

	/** Starts the connector of a sink again, with the options it has now. */
	restart(id: number): void {
		const task = this.tasks.get(id);
		if (task === undefined) return;
		this.stop(id);
		this.start(id, task.definition);
	}

	/** Lets the jobs that read from a source go on with the options it has now. */
	refeed(source: SourceObject): void {
		for (const [id, { definition }] of [...this.tasks]) {
			const feeds = definition.feeds.filter((f) => f.source.kind === "source" && f.source.id === source.id);
			if (feeds.length === 0) continue;
			this.stop(id);
			for (const f of feeds)
				f.source = { ...f.source, connector: { ...f.source.connector!, options: source.connector.options } } as SourceObject;
			this.start(id, definition);
		}
	}

	/** Gives a sink some time to write what is stored. */
	async drain(id: number): Promise<void> {
		await soon([this.tasks.get(id)?.drain?.()]);
	}

	/** Stops reading, lets the sinks write what has been read, and stops them. */
	async close(): Promise<void> {
		const tasks = [...this.tasks.values()];
		for (const t of tasks) if (t.drain === undefined) t.stop.abort();
		await soon(
			tasks.flatMap((t) => (t.drain === undefined ? t.done : [])),
			STOP_MS,
		);
		if (tasks.some((t) => t.drain !== undefined)) {
			if (this.cluster.pending) await this.cluster.flush();
			await soon(tasks.map((t) => t.drain?.()));
		}
		for (const id of [...this.tasks.keys()]) this.stop(id);
		await soon(
			tasks.flatMap((t) => t.done),
			STOP_MS,
		);
	}

	/** Runs something again and again until it ends by itself, and waits longer after each failure. */
	private async persist(name: string, signal: AbortSignal, run: (working: () => void) => Promise<void>, failed = () => {}): Promise<void> {
		let delay = FIRST_DELAY_MS;
		while (!signal.aborted) {
			try {
				await run(() => (delay = FIRST_DELAY_MS));
				return;
			} catch (error) {
				if (signal.aborted) return;
				failed();
				this.cluster.report(name, `the connector failed and is started again: ${messageOf(error)}`);
				await setTimeout(delay, undefined, { signal }).catch(() => {});
				delay = Math.min(delay * 2, LAST_DELAY_MS);
			}
		}
	}

	// ---- sources ----

	private read(id: number, feed: Feed, signal: AbortSignal, current: () => void): Promise<void> {
		const { cluster, connectors } = this;
		const { source } = feed;
		let caughtUp = false;
		const limit = () => this.sourceLimit(id, feed, caughtUp);
		return this.persist(
			source.name,
			signal,
			async (working) => {
				const spec = source.connector!;
				const config = connectors.config(source);
				const report = (message: string) => cluster.report(source.name, message);
				const decoder = await connectors.decoder(source, report, feed.ingest);
				const connector = connectors.source(spec.connector);
				// A source that may not be read now is not waited for.
				if (connector.catchesUp !== true || limit() === 0) current();
				const start = source.kind === "source" ? Object.entries(source.start ?? {}) : [];
				for await (const batch of connector.read({ ...config, offsets: new Map([...start, ...feed.offsets]), signal, report })) {
					await this.unpaused(limit, signal);
					if (signal.aborted) return;
					const job = cluster.jobs.get(id);
					if (job === undefined || job.error !== null) return;
					if (batch.current === true) {
						caughtUp = true;
						current();
						continue;
					}
					await decoder.prepare(batch);
					if (signal.aborted) return;
					const rows = this.take(feed, decoder, batch, job);
					working();
					this.taken += rows;
					if (this.taken >= MAX_ROWS_PER_EPOCH) {
						this.taken = 0;
						await cluster.flush();
					} else await setImmediate();
					await this.pace(limit(), rows, signal);
				}
			},
			current,
		);
	}

	/** Hands a batch to the job, together with how far it goes. */
	private take(feed: Feed, decoder: Decoder, batch: SourceBatch, job: Job): number {
		let count = 0;
		job.guard(() => {
			const { source } = feed;
			const check = source.kind === "table" && (source.versionColumns.length > 0 || source.conflict === "ignore");
			const moves: KeyMove[] | undefined = check ? [] : undefined;
			const decoded = decoder.batch(batch, moves);
			count = decoded.length;
			const send = (part: DecodedRow[]) => {
				if (part.length === 0) return;
				const rows = part.map((d) => d.row);
				const ops: Op[] | null = part.some((d) => d.deleted) ? part.map((d) => (d.deleted ? DELETE : INSERT)) : null;
				feed.ingest.push(new Chunk(rows, ops));
			};
			// Earlier messages in this batch may have changed either key. Check
			// every pair in a move before publishing any of its deletions.
			let at = 0;
			for (const { start, end, pairs } of moves ?? []) {
				send(decoded.slice(at, start));
				if (pairs.every(([before, after]) => job.materialize!.canMove(before, after))) send(decoded.slice(start, end));
				at = end;
			}
			send(at === 0 ? decoded : decoded.slice(at));
			if (batch.offset !== undefined) {
				const split = batch.split ?? "0";
				feed.offsets.set(split, batch.offset);
				feed.log.put([split, batch.offset]);
			}
		});
		this.cluster.touch();
		return count;
	}

	/** Rows per second. Null without a limit, and 0 while nothing may pass. */
	private limit(id: number, what: "source" | "sink"): number | null {
		return this.cluster.catalog.rateLimits.get(id)?.[what] ?? null;
	}

	/** The limit for a feed. A view on a shared source has its own until it has caught up. */
	private sourceLimit(id: number, { source }: Feed, current: boolean): number | null {
		if (source.kind === "source" && source.shared)
			return current ? this.limit(source.id, "source") : (this.cluster.catalog.rateLimits.get(id)?.backfill ?? null);
		return this.limit(id, "source") ?? this.limit(source.id, "source");
	}

	/** Waits as long as nothing may pass. */
	private async unpaused(limit: () => number | null, signal: AbortSignal): Promise<void> {
		while (limit() === 0 && !signal.aborted) await setTimeout(100, undefined, { signal }).catch(() => {});
	}

	private async pace(limit: number | null, rows: number, signal: AbortSignal): Promise<void> {
		if (limit !== null && limit > 0) await setTimeout((rows / limit) * 1000, undefined, { signal }).catch(() => {});
	}

	/** Reads what a source has right now. */
	async snapshot(source: SourceObject, signal: AbortSignal): Promise<Row[]> {
		const spec = source.connector;
		const connector = this.connectors.source(spec.connector);
		const config = this.connectors.config(source);
		if (connector.snapshot === undefined)
			throw notSupported(`reading source "${source.name}" in a query that is not a stream`, "Create a materialized view on it.");
		const report = (message: string) => this.cluster.report(source.name, message);
		const decoder = await this.connectors.decoder(source, report);
		const out: Row[] = [];
		const keyed = new Map<Key, Row>();
		const types = source.columns.map((c) => c.type);
		const key = source.primaryKey.length === 0 ? null : rowKey(types, source.primaryKey);
		for await (const batch of connector.snapshot({ ...config, offsets: new Map(), signal, report })) {
			await decoder.prepare(batch);
			for (const { row, deleted } of decoder.batch(batch)) {
				if (key === null) out.push(row);
				else if (deleted) keyed.delete(key(row));
				else keyed.set(key(row), row);
			}
		}
		return key === null ? out : [...keyed.values()];
	}

	// ---- sinks ----

	private write(sink: SinkObject, outbox: NonNullable<Definition["outbox"]>, task: Task): void {
		const { cluster, connectors } = this;
		const { signal } = task.stop;
		const shown = sink.columns.flatMap((c, i) => (c.hidden ? [] : [i]));
		const all = shown.length === sink.columns.length;
		let writer: SinkWriter | null = null;
		let encoder: Encoder | null = null;
		let wake = Promise.withResolvers<void>();
		let failing = false;
		signal.addEventListener("abort", () => wake.resolve(), { once: true });
		cluster.onStored(signal, () => wake.resolve());
		/** Name of the relation that the rows come from. */
		const from = () => (sink.dependsOn.length === 1 ? cluster.catalog.objects.get(sink.dependsOn[0]!)?.name : undefined) ?? sink.name;
		/** Writes the epochs that are stored. */
		const deliver = async (): Promise<void> => {
			while (!signal.aborted) {
				const next = outbox.waiting[0];
				if (next === undefined || next.epoch > cluster.stored) return;
				encoder ??= await connectors.encoder(sink, from());
				writer ??= await connectors.sink(sink.connector).open(connectors.sinkConfig(sink));
				const rows = all ? next.rows : next.rows.map((r) => shown.map((i) => r[i]!));
				const batch = encoder.batch(next.epoch, rows, next.ops);
				await this.unpaused(() => this.limit(sink.id, "sink"), signal);
				if (signal.aborted) return;
				if (batch.size > 0) await writer.write(batch);
				if (signal.aborted) return;
				outbox.confirm();
				cluster.touch();
				await this.pace(this.limit(sink.id, "sink"), rows.length, signal);
			}
		};
		const release = async () => {
			const old = writer;
			writer = null;
			try {
				await old?.close?.();
			} catch (error) {
				cluster.report(sink.name, `the connector failed to close: ${messageOf(error)}`);
			}
		};
		const run = this.persist(
			sink.name,
			signal,
			async (working) => {
				try {
					while (!signal.aborted) {
						wake = Promise.withResolvers<void>();
						await deliver();
						working();
						failing = false;
						await wake.promise;
					}
				} catch (error) {
					await release();
					encoder = null;
					throw error;
				}
			},
			() => (failing = true),
		).finally(() => release());
		task.done.push(run);
		task.drain = async () => {
			// What a sink does not take now stays in the outbox, and is written after the next start.
			while (!failing && !signal.aborted && outbox.waiting.length > 0 && outbox.waiting[0]!.epoch <= cluster.stored) {
				wake.resolve();
				await setTimeout(2);
			}
		};
	}
}
