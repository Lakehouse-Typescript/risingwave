import { createReadStream } from "node:fs";
import { mkdir, open, readdir, realpath, rename, stat } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { setTimeout } from "node:timers/promises";
import { createGunzip } from "node:zlib";
import { RisingWaveError, SqlState } from "../errors.ts";
import type { ConnectorConfig, ReadConfig, SinkConnector, SourceBatch, SourceConnector, SourceMessage } from "./connector.ts";
import { RecordSplitter } from "./csv.ts";
import { csvOptions } from "./decode.ts";
import { required, whole } from "./options.ts";

const MAX_BATCH = 1024;

/** A pattern such as `data/*.csv` as a regular expression. */
function matcher(pattern: string): RegExp {
	let out = "";
	for (let i = 0; i < pattern.length; i++) {
		const c = pattern[i]!;
		if (c === "*") {
			if (pattern[i + 1] !== "*") out += "[^/]*";
			else {
				i++;
				if (pattern[i + 1] === "/") {
					i++;
					out += "(?:.*/)?";
				} else out += ".*";
			}
		} else if (c === "?") out += "[^/]";
		else if (c === "{") out += "(?:";
		else if (c === "}") out += ")";
		else if (c === "," && /\{[^}]*$/.test(pattern.slice(0, i))) out += "|";
		else out += c.replace(/[.+^$()|[\]\\]/g, "\\$&");
	}
	return new RegExp(`^${out}$`);
}

/** Which directories of this machine SQL may read and write. */
export class FileAccess {
	private readonly allowed: string | boolean;

	/** `false` for none, `true` for all, or the directory that everything has to be in. */
	constructor(allowed: string | boolean) {
		this.allowed = allowed;
	}

	private denied(connector: string, path?: string): RisingWaveError {
		if (path === undefined)
			return new RisingWaveError(SqlState.InsufficientPrivilege, `local filesystem connector '${connector}' is disabled`, {
				hint: "Start the database with the option `files`, set to the directory that may be used.",
			});
		return new RisingWaveError(
			SqlState.InsufficientPrivilege,
			`"${path}" is outside of the directory that connector '${connector}' may use`,
		);
	}

	check(connector: string): void {
		if (this.allowed === false) throw this.denied(connector);
	}

	/** The path a connector may use, with links followed. */
	async resolve(connector: string, path: string): Promise<string> {
		this.check(connector);
		if (this.allowed === true) return resolve(path);
		const root = await realpath(this.allowed as string);
		const real = await realpath(resolve(root, path)).catch((error: NodeJS.ErrnoException) => {
			throw new RisingWaveError(SqlState.ConnectorError, `cannot open "${path}": ${error.code ?? error.message}`);
		});
		if (real !== root && !real.startsWith(root + sep)) throw this.denied(connector, path);
		return real;
	}

	/** Makes a directory below one that may be used. */
	async create(connector: string, path: string): Promise<string> {
		this.check(connector);
		const target = this.allowed === true ? resolve(path) : resolve(this.allowed as string, path);
		if (this.allowed !== true) {
			const root = resolve(this.allowed as string);
			if (target !== root && !target.startsWith(root + sep)) throw this.denied(connector, path);
			// A link on the way may lead out, so what is there already is looked at before anything is made.
			let there = target;
			while (there !== root && (await realpath(there).catch(() => null)) === null) there = dirname(there);
			await this.resolve(connector, there);
		}
		await mkdir(target, { recursive: true });
		return this.resolve(connector, target);
	}
}

/** A last line without a line break may still be written to, until the file has not changed for this long. */
const SETTLED_MS = 10_000;

/** The first record of a file, which has the names of the columns. */
async function firstRecord(path: string, signal: AbortSignal): Promise<Buffer | undefined> {
	const splitter = new RecordSplitter(true);
	for await (const bytes of createReadStream(path, { signal })) for (const record of splitter.push(bytes as Buffer)) return record;
	return undefined;
}

/** True when there is a line break right before a place in a file. */
async function atLineStart(path: string, at: number): Promise<boolean> {
	const file = await open(path);
	try {
		return (await file.read(Buffer.alloc(1), 0, 1, at - 1)).buffer[0] === 10;
	} finally {
		await file.close();
	}
}

/** Reads the files of a directory, and those that are added later. Each file is a split. */
export function filesSource(access: FileAccess): SourceConnector {
	const name = "posix_fs";
	/** Reads what is new. Returns true when a file has a line that may still be written to. */
	async function* once(config: ReadConfig, offsets: Map<string, string>, settledMs: number): AsyncGenerator<SourceBatch, boolean> {
		const root = await access.resolve(name, required(config.options, "posix_fs.root"));
		const pattern = matcher(config.options.match_pattern ?? "**");
		const entries = await readdir(root, { recursive: true, withFileTypes: true });
		const files = entries
			.filter((e) => e.isFile())
			.map((e) => join(e.parentPath, e.name))
			.filter((f) => pattern.test(relative(root, f).split(sep).join("/")))
			.sort();
		let unfinished = false;
		for (const path of files) {
			const file = relative(root, path).split(sep).join("/");
			await access.resolve(name, path);
			const saved = offsets.get(file);
			let from = Number(saved ?? 0);
			if (path.endsWith(".gz")) {
				// Only an EOF marker has a compressed size to compare with the file.
				// A numeric offset is a decompressed prefix, including on older checkpoints.
				if (saved?.startsWith("gzip:")) {
					const [, compressed, decompressed] = saved.split(":");
					if (Number(compressed) >= (await stat(path)).size) continue;
					from = Number(decompressed);
				}
			} else if (from >= (await stat(path)).size) continue;
			if (yield* records(config, path, file, from, offsets, settledMs)) unfinished = true;
		}
		return unfinished;
	}
	async function* records(
		config: ReadConfig,
		path: string,
		file: string,
		from: number,
		offsets: Map<string, string>,
		settledMs: number,
	): AsyncGenerator<SourceBatch, boolean> {
		const { signal } = config;
		const zipped = path.endsWith(".gz");
		const csv = config.encode === "csv";
		const header = csv && csvOptions(config.encodeOptions).header;
		const at = from > 0 && !zipped && (await atLineStart(path, from)) ? from : 0;
		const splitter = new RecordSplitter(csv, at);
		const raw = createReadStream(path, { signal, start: at });
		const stream = zipped ? raw.pipe(createGunzip()) : raw;
		if (zipped) raw.on("error", (error) => stream.destroy(error));
		let messages: SourceMessage[] = [];
		let named = false;
		// The first line says what the others mean, also when some of them have been read before.
		const names = (record: Buffer): void => {
			named = true;
			messages.push({ value: record, offset: String(splitter.end) });
		};
		if (header && at > 0) {
			const record = await firstRecord(path, signal);
			if (record !== undefined) names(record);
		}
		const take = (record: Buffer): void => {
			if (header && splitter.start === 0) {
				names(record);
				return;
			}
			if (record.length === 0 || splitter.end <= from) return;
			if (splitter.start < from) {
				// The last time this line had no line break yet.
				if (splitter.start + record.length <= from) return;
				config.report(`${file}: the line at byte ${splitter.start} was read before it was complete, and is now read again`);
			}
			messages.push({ value: record, offset: String(splitter.end) });
		};
		const batch = (offset: string): SourceBatch => {
			const out = { split: file, file, offset, messages, header: named };
			messages = [];
			named = false;
			offsets.set(file, offset);
			return out;
		};
		for await (const bytes of stream) {
			for (const record of splitter.push(bytes as Buffer)) {
				take(record);
				if (messages.length >= MAX_BATCH) yield batch(String(splitter.end));
			}
		}
		const unfinished = splitter.pending > 0 && !zipped && Math.abs(Date.now() - (await stat(path)).mtimeMs) < settledMs;
		if (!unfinished && splitter.open) {
			// The rest of the file is one field, which is of no use to anybody.
			for (const _ of splitter.finish()) config.report(`${file}: left out the line at byte ${splitter.start}, where a quote is not closed`);
		} else if (!unfinished) for (const record of splitter.finish()) take(record);
		yield batch(zipped ? `gzip:${raw.bytesRead}:${splitter.end}` : String(splitter.end));
		return unfinished;
	}
	const start = (config: ReadConfig) => new Map(config.offsets);
	return {
		formats: { plain: ["csv", "json"] },
		includes: ["file", "offset", "payload"],
		async check(config: ConnectorConfig) {
			access.check(name);
			await access.resolve(name, required(config.options, "posix_fs.root"));
			whole(config.options, "refresh.interval.sec", 60, 1);
			if (config.encode === "csv") csvOptions(config.encodeOptions);
		},
		catchesUp: true,
		async *read(config) {
			const offsets = start(config);
			const wait = whole(config.options, "refresh.interval.sec", 60, 1) * 1000;
			const begin = performance.now();
			for (;;) {
				const unfinished = yield* once(config, offsets, SETTLED_MS);
				if (!unfinished || performance.now() - begin > SETTLED_MS) yield { current: true };
				await setTimeout(unfinished ? 1000 : wait, undefined, { signal: config.signal });
			}
		},
		snapshot: (config) => once(config, start(config), 0),
	};
}

/** Writes a file for each epoch that has changes. */
export function filesSink(access: FileAccess): SinkConnector {
	const name = "fs";
	return {
		formats: { plain: ["json", "csv"] },
		async check(config) {
			await access.create(name, required(config.options, "fs.path"));
		},
		async open(config) {
			const dir = await access.create(name, required(config.options, "fs.path"));
			return {
				async write(batch) {
					const text = batch
						.messages()
						.map((m) => `${m.value}\n`)
						.join("");
					const path = join(dir, `${batch.epoch}.${config.encode}`);
					// The same batch gives the same name, so that writing it again changes nothing.
					const file = await open(`${path}.tmp`, "w");
					try {
						await file.writeFile(text);
						await file.sync();
					} finally {
						await file.close();
					}
					await rename(`${path}.tmp`, path);
				},
			};
		},
	};
}
