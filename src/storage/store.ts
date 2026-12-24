import { createHash } from "node:crypto";
import { type FileHandle, mkdir, open, readdir, readFile, rename, stat, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Worker } from "node:worker_threads";
import { closed, messageOf, RisingWaveError, SqlState } from "../errors.ts";
import type { Row } from "../types/value.ts";
import { type RowCodec, Writer } from "./codec.ts";
import { type CompactTask, compact, sectionsOf } from "./compact.ts";
import { type Lock, lock } from "./lock.ts";
import { corrupted, RECORD_SIZE, RecordReader, record, type StoredRecord } from "./records.ts";
import { Changes, GONE, merge, readSorted, type SortedFile } from "./sorted.ts";

const FORMAT = 1;
/** A log of this size is sorted into a file. */
const LOG_LIMIT = 64 << 20;
/** An older file has to be this many times larger than all newer ones, or it is merged with them. */
const FANOUT = 3;

interface Manifest {
	readonly format: number;
	/** Sorted files, the oldest first. */
	readonly files: readonly SortedFile[];
	/** Number of the first log whose changes are not in the files. */
	readonly log: number;
	/** Number of the first commit in that log. */
	readonly commit: string;
}

/** Changes to one state. */
export interface StateChanges {
	readonly run: number;
	readonly state: number;
	readonly codec: RowCodec;
	readonly rows: readonly Row[];
	/** False for a row that is gone. */
	readonly live: readonly boolean[];
}

export interface StoreOptions {
	readonly logLimit?: number;
	/** So long the worker for merges waits for more work before it stops. */
	readonly idleMs?: number;
	/** Told when the work in the background fails. It is tried again later. */
	readonly onProblem?: (message: string) => void;
}

const logName = (n: number): string => `log-${String(n).padStart(8, "0")}`;
const OURS = /^(log-\d{8}|sorted-\d{8}|MANIFEST\.tmp)$/;

async function syncDir(dir: string): Promise<void> {
	// Windows has no such thing, and does not need it.
	if (process.platform === "win32") return;
	const handle = await open(dir, "r");
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
}

/**
 * Keeps the states of the jobs in a directory. Each checkpoint appends one commit to a log
 * and syncs it. Logs that have grown are sorted into files, and those are merged from time to
 * time, by a worker so that queries go on.
 */
export class Store {
	private readonly dir: string;
	private readonly lock: Lock;
	private readonly logLimit: number;
	private readonly idleMs: number;
	private readonly onProblem: (message: string) => void;
	private files: SortedFile[] = [];
	private firstLog = 1;
	private firstCommit = 1n;
	private log!: FileHandle;
	private logNumber = 1;
	private logSize = 0;
	private commit = 1n;
	private sortedNumber = 1;
	/** Changes in the logs, until they are restored. */
	private replay = new Changes();
	/** The catalog as the last commit has it. */
	meta: string | null = null;
	/** Time of the last commit. */
	epoch = 0n;
	private queue: Promise<void> = Promise.resolve();
	private failure: Error | null = null;
	private background: Promise<void> | null = null;
	private worker: Worker | null = null;
	/** Stops the worker when it has had nothing to do for a while, which gives its memory back. */
	private idle: NodeJS.Timeout | undefined;
	private stopping: Promise<unknown> = Promise.resolve();
	private closing = false;
	/** Runs that no longer exist, whose rows can go. */
	readonly dead = new Set<number>();

	private constructor(dir: string, lock: Lock, options: StoreOptions) {
		this.dir = dir;
		this.lock = lock;
		this.logLimit = options.logLimit ?? LOG_LIMIT;
		this.idleMs = options.idleMs ?? 3000;
		this.onProblem = options.onProblem ?? (() => {});
	}

	static async open(path: string, options: StoreOptions = {}): Promise<Store> {
		const dir = resolve(path);
		const held = await (async () => {
			await mkdir(dir, { recursive: true, mode: 0o700 });
			return lock(dir);
		})().catch((error: unknown) => {
			if (error instanceof RisingWaveError) throw error;
			throw new RisingWaveError(SqlState.ConnectorError, `cannot use the data directory "${dir}": ${messageOf(error)}`, { cause: error });
		});
		const store = new Store(dir, held, options);
		try {
			await store.load();
			return store;
		} catch (error) {
			await store.log?.close();
			await store.lock.release();
			throw error;
		}
	}

	private async load(): Promise<void> {
		const { dir } = this;
		const names = new Set(await readdir(dir));
		if (!names.has("MANIFEST")) {
			const other = [...names].find((n) => n !== "LOCK" && !OURS.test(n));
			if (other !== undefined)
				throw new RisingWaveError(
					SqlState.InvalidParameterValue,
					`"${dir}" is not a data directory: it has a file "${other}" and no MANIFEST`,
					{ hint: "Use an empty directory." },
				);
			// A first start that did not get as far as the manifest leaves nothing but an empty log.
			for (const n of names)
				if (n !== "LOCK" && n !== "MANIFEST.tmp" && (await stat(join(dir, n))).size > 0) throw corrupted("MANIFEST", "the file is missing");
			for (const n of names) if (n !== "LOCK") await unlink(join(dir, n));
			this.log = await this.newLog(1);
			await this.writeManifest();
			return;
		}
		const manifest = await this.readManifest();
		this.files = [...manifest.files];
		this.firstLog = manifest.log;
		this.firstCommit = BigInt(manifest.commit);
		this.commit = this.firstCommit;
		let last = manifest.log;
		while (names.has(logName(last + 1))) last++;
		for (let n = manifest.log; n <= last; n++) await this.readLog(n, n === last);
		// What a merge has left behind that did not come to its end.
		const used = new Set(["MANIFEST", "LOCK", ...this.files.map((f) => f.name)]);
		for (let n = manifest.log; n <= last; n++) used.add(logName(n));
		for (const n of names) if (OURS.test(n) && !used.has(n)) await unlink(join(dir, n));
		for (const f of this.files) this.sortedNumber = Math.max(this.sortedNumber, Number(f.name.slice(7)) + 1);
		if (this.meta === null && (this.files.length > 0 || this.commit > 1n))
			throw corrupted(logName(manifest.log), "it does not have the catalog");
	}

	private async readManifest(): Promise<Manifest> {
		const text = await readFile(join(this.dir, "MANIFEST"), "utf8");
		const line = text.indexOf("\n");
		const body = text.slice(line + 1);
		if (line === -1 || createHash("sha256").update(body).digest("hex") !== text.slice(0, line))
			throw corrupted("MANIFEST", "the checksum does not match");
		const manifest = JSON.parse(body) as Manifest;
		if (manifest.format !== FORMAT)
			throw new RisingWaveError(
				SqlState.FeatureNotSupported,
				`the data directory has format ${manifest.format}, and this version reads format ${FORMAT}`,
			);
		return manifest;
	}

	private async writeManifest(): Promise<void> {
		await this.lock.check();
		const manifest: Manifest = { format: FORMAT, files: this.files, log: this.firstLog, commit: String(this.firstCommit) };
		const body = `${JSON.stringify(manifest, null, "\t")}\n`;
		const path = join(this.dir, "MANIFEST");
		const file = await open(`${path}.tmp`, "w", 0o600);
		try {
			await file.writeFile(`${createHash("sha256").update(body).digest("hex")}\n${body}`);
			await file.sync();
		} finally {
			await file.close();
		}
		await rename(`${path}.tmp`, path);
		await syncDir(this.dir);
	}

	private async newLog(n: number): Promise<FileHandle> {
		const file = await open(join(this.dir, logName(n)), "w+", 0o600);
		await syncDir(this.dir);
		this.logNumber = n;
		this.logSize = 0;
		return file;
	}

	/** Takes in the commits of a log. A commit that was being written at a crash is cut off. */
	private async readLog(n: number, last: boolean): Promise<void> {
		const name = logName(n);
		const file = await open(join(this.dir, name), "r+");
		// From here on the file is closed together with the store.
		this.log = file;
		const { size } = await file.stat();
		const reader = new RecordReader(file, size);
		this.replay.reserve(size);
		let good = 0;
		let open_: StoredRecord[] = [];
		for (let r = await reader.next(); r !== null; r = await reader.next()) {
			if (r.commit !== this.commit) throw corrupted(name, `commit ${this.commit} is missing before byte ${r.end}`);
			open_.push(r);
			if (!r.last) continue;
			for (const { payload } of open_) {
				const { meta, from } = sectionsOf(payload);
				if (meta !== null) this.meta = meta.toString("utf8");
				this.replay.add(payload, from);
				this.epoch = payload.readBigInt64LE(0);
			}
			open_ = [];
			good = r.end;
			this.commit++;
		}
		if (good < size) {
			if (!last) throw corrupted(name, `there is no good commit at byte ${good}`);
			// Each commit is synced before the next one starts, so nothing whole can follow a broken one.
			for (let r = reader.atEnd ? null : await reader.search(); r !== null; r = await reader.search()) {
				if (r.commit > this.commit) throw corrupted(name, `commit ${this.commit} at byte ${good} is broken, and later ones are not`);
			}
			await file.truncate(good);
			await file.sync();
		}
		if (!last) return file.close();
		this.logNumber = n;
		this.logSize = good;
	}

	/** Gives the rows of all states that are wanted, in the order of their keys. */
	async restore(
		target: (run: number, state: number) => { readonly codec: RowCodec; readonly restore: (row: Row) => void } | null,
	): Promise<void> {
		const inputs = [...this.files.map((f) => readSorted(join(this.dir, f.name), f)), this.replay.sorted()];
		this.replay = new Changes();
		let run = -1;
		let state = -1;
		let to: ReturnType<typeof target> = null;
		for await (const batch of merge(inputs, { dead: new Set(), oldest: true })) {
			for (const e of batch) {
				if (e.run !== run || e.state !== state) {
					({ run, state } = e);
					to = target(run, state);
				}
				if (to !== null) to.restore(to.codec.read(e.row!, 0));
			}
		}
	}

	/** Writes a commit. Resolves when it is on disk. */
	write(epoch: bigint, meta: string | null, changes: readonly StateChanges[]): Promise<void> {
		if (this.closing) return Promise.reject(closed("data directory"));
		const run = this.queue.then(async () => {
			if (this.failure !== null) throw this.failure;
			try {
				await this.lock.check();
				await this.append(epoch, meta, changes);
				if (this.logSize > this.logLimit && this.background === null && !this.closing) await this.rotate(epoch);
			} catch (error) {
				// Nobody knows what is on disk now, and going on could hide a loss.
				this.failure = new RisingWaveError(SqlState.Internal, `cannot write to the data directory: ${messageOf(error)}`, {
					cause: error,
					hint: "Changes are no longer stored. Fix the problem and open the database again.",
				});
				throw this.failure;
			}
		});
		this.queue = run.catch(() => {});
		return run;
	}

	private async append(epoch: bigint, meta: string | null, changes: readonly StateChanges[]): Promise<void> {
		const w = new Writer();
		const begin = (text: string | null) => {
			w.at = 0;
			w.i64(epoch);
			if (text === null) w.u32(0);
			else {
				const bytes = Buffer.from(text);
				w.u32(bytes.length);
				w.room(bytes.length);
				w.at += bytes.copy(w.bytes, w.at);
			}
		};
		const put = async (last: boolean) => {
			const bytes = record(this.commit, last, w.done());
			let done = 0;
			while (done < bytes.length) done += (await this.log.write(bytes, done, bytes.length - done, this.logSize + done)).bytesWritten;
			this.logSize += bytes.length;
		};
		begin(meta);
		for (const { run, state, codec, rows, live } of changes) {
			let section = -1;
			for (let i = 0; i < rows.length; i++) {
				if (section === -1) {
					w.u32(run);
					w.u32(state);
					section = w.at;
					w.u32(0);
				}
				const at = w.at;
				w.room(8);
				w.at += 8;
				codec.writeKey(w, rows[i]!);
				const middle = w.at;
				w.bytes.writeUInt32LE(middle - at - 8, at);
				if (live[i]) {
					codec.writeRow(w, rows[i]!);
					w.bytes.writeUInt32LE(w.at - middle, at + 4);
				} else w.bytes.writeUInt32LE(GONE, at + 4);
				if (w.at < RECORD_SIZE) continue;
				w.bytes.writeUInt32LE(w.at - section - 4, section);
				section = -1;
				await put(false);
				begin(null);
			}
			if (section !== -1) w.bytes.writeUInt32LE(w.at - section - 4, section);
		}
		await put(true);
		await this.log.datasync();
		this.commit++;
		this.epoch = epoch;
		if (meta !== null) this.meta = meta;
	}

	/** Starts a new log, and has the old one sorted. */
	private async rotate(epoch: bigint): Promise<void> {
		await this.log.close();
		this.log = await this.newLog(this.logNumber + 1);
		const number = this.logNumber;
		const commit = this.commit;
		// So that the logs before this one are not needed for the catalog.
		await this.append(epoch, this.meta, []);
		this.background = this.tidy(number, commit)
			.catch((error: Error) => {
				if (!this.closing) this.onProblem(`merging files in the data directory failed: ${error.message}`);
			})
			.finally(() => (this.background = null));
	}

	private async tidy(nextLog: number, commit: bigint): Promise<void> {
		await this.lock.check();
		// Logs of earlier attempts that failed come first.
		for (let n = this.firstLog; n < nextLog; n++) {
			const file = await this.compact({ log: logName(n), oldest: this.files.length === 0 });
			this.files = [...this.files, file];
			this.firstLog = n + 1;
			this.firstCommit = n + 1 === nextLog ? commit : await this.commitOf(n + 1);
			await this.writeManifest();
			await unlink(join(this.dir, logName(n)));
		}
		const { files } = this;
		let from = files.length - 1;
		let sum = files[from]!.size;
		while (from > 0 && files[from - 1]!.size < FANOUT * sum) sum += files[--from]!.size;
		if (from === files.length - 1) return;
		const old = files.slice(from);
		const file = await this.compact({ files: old, oldest: from === 0 });
		this.files = [...files.slice(0, from), file];
		await this.writeManifest();
		for (const f of old) await unlink(join(this.dir, f.name));
	}

	private async commitOf(n: number): Promise<bigint> {
		const file = await open(join(this.dir, logName(n)), "r");
		try {
			const first = await new RecordReader(file, (await file.stat()).size).next();
			if (first === null) throw corrupted(logName(n), "it does not start with a commit");
			return first.commit;
		} finally {
			await file.close();
		}
	}

	private newWorker(): Worker {
		const worker = new Worker(new URL(`./compact-worker.${import.meta.url.endsWith(".ts") ? "ts" : "js"}`, import.meta.url), {
			// Its objects live for a moment only, and without a limit they would take a lot of memory before they are cleared away.
			resourceLimits: { maxYoungGenerationSizeMb: 8 },
		});
		const gone = () => {
			if (this.worker === worker) this.worker = null;
		};
		return worker.on("error", gone).on("exit", gone);
	}

	private compact(what: Pick<CompactTask, "log" | "files" | "oldest">): Promise<SortedFile> {
		const task: CompactTask = {
			...what,
			dir: this.dir,
			to: `sorted-${String(this.sortedNumber++).padStart(8, "0")}`,
			dead: [...this.dead],
		};
		return new Promise((resolve, reject) => {
			// The worker is gone then, and would never answer.
			if (this.closing) return reject(closed("data directory"));
			clearTimeout(this.idle);
			let worker: Worker;
			try {
				worker = this.worker ??= this.newWorker();
			} catch {
				// Not every place that runs this has workers.
				compact(task).then(resolve, reject);
				return;
			}
			// Taking away all listeners would also take those that Node itself needs for the next message.
			const settle = () => {
				worker.off("message", message);
				worker.off("error", failed);
				worker.off("exit", stopped);
				// While it is being stopped, the program has to wait for it.
				if (this.closing) return;
				worker.unref();
				clearTimeout(this.idle);
				this.idle = setTimeout(() => {
					this.stopping = worker.terminate();
					if (this.worker === worker) this.worker = null;
				}, this.idleMs).unref();
			};
			const message = (m: { file?: SortedFile; error?: string }) => {
				settle();
				if (m.file === undefined) reject(new Error(m.error));
				else resolve(m.file);
			};
			const failed = (error: unknown) => {
				settle();
				if (this.closing) reject(error);
				else compact(task).then(resolve, reject);
			};
			const stopped = () => {
				settle();
				reject(new Error("the worker has stopped"));
			};
			worker.on("message", message);
			worker.on("error", failed);
			worker.on("exit", stopped);
			worker.ref();
			worker.postMessage(task);
		});
	}

	/** Waits for the commits, and gives the directory free. */
	async close(): Promise<void> {
		if (this.closing) return;
		this.closing = true;
		try {
			await this.queue;
			clearTimeout(this.idle);
			await this.worker?.terminate();
			await this.stopping;
			await this.background;
			await this.log.close();
		} finally {
			await this.lock.release();
		}
	}
}
