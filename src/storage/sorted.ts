import { open } from "node:fs/promises";
import { crc32 } from "node:zlib";
import { Reader, Writer } from "./codec.ts";
import { corrupted, RECORD_SIZE, RecordReader, record } from "./records.ts";

/** Stands in the place of the length of a row that has been deleted. */
export const GONE = 0xffffffff;

/**
 * A part of a payload: the changes to one state of one run of a job.
 *
 * section: run u32, state u32, length u32, entries
 * entry: key length u32, row length u32 or GONE, key, row
 */
export interface Entry {
	readonly run: number;
	readonly state: number;
	readonly key: Buffer;
	/** Null for a row that is gone. */
	readonly row: Buffer | null;
}

export function* entries(payload: Buffer, from = 0): Generator<Entry> {
	const r = new Reader(payload, from);
	while (r.at < payload.length) {
		const run = r.u32();
		const state = r.u32();
		const length = r.u32();
		const end = r.at + length;
		while (r.at < end) {
			const keyLength = r.u32();
			const rowLength = r.u32();
			const key = payload.subarray(r.at, r.at + keyLength);
			r.at += keyLength;
			if (rowLength === GONE) yield { run, state, key, row: null };
			else {
				yield { run, state, key, row: payload.subarray(r.at, r.at + rowLength) };
				r.at += rowLength;
			}
		}
	}
}

const compareEntries = (a: Entry, b: Entry): number => a.run - b.run || a.state - b.state || Buffer.compare(a.key, b.key);

/** What the manifest knows about a sorted file. */
export interface SortedFile {
	readonly name: string;
	readonly size: number;
	/** Checksum over the checksums of its records. */
	readonly digest: number;
}

const chain = (digest: number, crc: number): number => {
	const bytes = Buffer.allocUnsafe(4);
	bytes.writeUInt32LE(crc);
	return crc32(bytes, digest);
};

/** Entries come in batches, because waiting for each one would be slow. */
export type Batches = AsyncIterable<Iterable<Entry>> | Iterable<Iterable<Entry>>;

/** Writes entries that come in order into a new file. */
export async function writeSorted(path: string, name: string, from: Batches): Promise<SortedFile> {
	const file = await open(path, "w", 0o600);
	try {
		const w = new Writer();
		let digest = 0;
		let size = 0;
		let commit = 0n;
		/** Where the length of the open section is. */
		let section = -1;
		let run = -1;
		let state = -1;
		const close = () => {
			if (section !== -1) w.bytes.writeUInt32LE(w.at - section - 4, section);
			section = -1;
		};
		const put = async (last: boolean) => {
			close();
			const bytes = record(commit++, last, w.done());
			digest = chain(digest, bytes.readUInt32LE(8));
			size += bytes.length;
			w.at = 0;
			await file.writeFile(bytes);
		};
		for await (const batch of from) {
			for (const e of batch) {
				if (section === -1 || e.run !== run || e.state !== state) {
					close();
					({ run, state } = e);
					w.u32(run);
					w.u32(state);
					section = w.at;
					w.u32(0);
				}
				w.u32(e.key.length);
				w.u32(e.row === null ? GONE : e.row.length);
				w.room(e.key.length + (e.row?.length ?? 0));
				w.at += e.key.copy(w.bytes, w.at);
				if (e.row !== null) w.at += e.row.copy(w.bytes, w.at);
				if (w.at >= RECORD_SIZE) await put(false);
			}
		}
		await put(true);
		await file.sync();
		return { name, size, digest };
	} finally {
		await file.close();
	}
}

/** Reads a sorted file, and checks that all of it is there. */
export async function* readSorted(path: string, info: SortedFile): AsyncGenerator<Iterable<Entry>> {
	const file = await open(path, "r").catch((error: NodeJS.ErrnoException) => {
		throw corrupted(info.name, error.code === "ENOENT" ? "the file is missing" : error.message);
	});
	try {
		const { size } = await file.stat();
		if (size !== info.size) throw corrupted(info.name, `it has ${size} bytes and not ${info.size}`);
		const reader = new RecordReader(file, size);
		let digest = 0;
		for (;;) {
			const r = await reader.next();
			if (r === null) throw corrupted(info.name, `there is no good record at byte ${reader.at}`);
			digest = chain(digest, r.crc);
			yield entries(r.payload);
			if (r.last) break;
		}
		if (digest !== info.digest) throw corrupted(info.name, "the checksums do not match the manifest");
	} finally {
		await file.close();
	}
}

/** Bytes of a key that are compared as numbers, which is a lot faster than comparing buffers. */
const PREFIX = 24;
/** A place is the number of a chunk times this, and the position in it. */
const SPAN = 2 ** 32;
const BATCH = 1024;

/** Changes in the order they happened. There can be millions, so they stay the bytes they are. */
export class Changes {
	private readonly chunks: Buffer[] = [];
	/** Bytes of the last chunk that are taken. */
	private used = 0;
	/** Where the entries of each state of each run are. */
	private readonly states = new Map<number, Map<number, number[]>>();

	/** Makes room for payloads of so many bytes together. One large piece of memory goes back to the system after use, unlike many small ones. */
	reserve(bytes: number): void {
		this.chunks.push(Buffer.allocUnsafeSlow(bytes));
		this.used = 0;
	}

	/** Takes in the changes of a payload, which start at a position. */
	add(payload: Buffer, from: number): void {
		const length = payload.length - from;
		if ((this.chunks.at(-1)?.length ?? 0) - this.used < length) this.reserve(length);
		const chunk = this.chunks.at(-1)!;
		payload.copy(chunk, this.used, from);
		const base = (this.chunks.length - 1) * SPAN;
		const end = this.used + length;
		for (let at = this.used; at < end; ) {
			const places = this.places(chunk.readUInt32LE(at), chunk.readUInt32LE(at + 4));
			const stop = at + 12 + chunk.readUInt32LE(at + 8);
			for (at += 12; at < stop; ) {
				places.push(base + at);
				const row = chunk.readUInt32LE(at + 4);
				at += 8 + chunk.readUInt32LE(at) + (row === GONE ? 0 : row);
			}
		}
		this.used = end;
	}

	private places(run: number, state: number): number[] {
		let states = this.states.get(run);
		if (states === undefined) this.states.set(run, (states = new Map()));
		let places = states.get(state);
		if (places === undefined) states.set(state, (places = []));
		return places;
	}

	/** The last change to each key, in the order of the keys. */
	*sorted(): Generator<Entry[]> {
		const up = ([a]: [number, unknown], [b]: [number, unknown]) => a - b;
		for (const [run, states] of [...this.states].sort(up)) {
			for (const [state, places] of [...states].sort(up)) {
				let batch: Entry[] = [];
				for (const place of this.sort(places)) {
					batch.push(this.entry(run, state, place));
					if (batch.length < BATCH) continue;
					yield batch;
					batch = [];
				}
				if (batch.length > 0) yield batch;
			}
		}
	}

	private entry(run: number, state: number, place: number): Entry {
		const n = Math.floor(place / SPAN);
		const chunk = this.chunks[n]!;
		const at = place - n * SPAN;
		const start = at + 8;
		const middle = start + chunk.readUInt32LE(at);
		const length = chunk.readUInt32LE(at + 4);
		return { run, state, key: chunk.subarray(start, middle), row: length === GONE ? null : chunk.subarray(middle, middle + length) };
	}

	private *sort(places: readonly number[]): Generator<number> {
		const n = places.length;
		const parts = Array.from({ length: PREFIX / 6 }, () => new Float64Array(n));
		const [a, b, c, d] = parts as [Float64Array, Float64Array, Float64Array, Float64Array];
		const lengths = new Uint32Array(n);
		const padded = Buffer.alloc(PREFIX);
		const order = new Uint32Array(n);
		for (let i = 0; i < n; i++) {
			order[i] = i;
			const place = places[i]!;
			const chunk = Math.floor(place / SPAN);
			let bytes = this.chunks[chunk]!;
			let at = place - chunk * SPAN;
			const length = bytes.readUInt32LE(at);
			lengths[i] = length;
			at += 8;
			if (length < PREFIX) {
				padded.fill(0);
				bytes.copy(padded, 0, at, at + length);
				bytes = padded;
				at = 0;
			}
			for (let j = 0; j < parts.length; j++) parts[j]![i] = bytes.readUIntBE(at + 6 * j, 6);
		}
		const key = (i: number) => this.entry(0, 0, places[i]!).key;
		const compare = (i: number, j: number): number => {
			const x = a[i]! - a[j]! || b[i]! - b[j]! || c[i]! - c[j]! || d[i]! - d[j]!;
			if (x !== 0) return x;
			// Of short keys that have the same bytes when padded, the shorter one comes first.
			return lengths[i]! <= PREFIX && lengths[j]! <= PREFIX ? lengths[i]! - lengths[j]! : Buffer.compare(key(i), key(j));
		};
		order.sort((i, j) => compare(i, j) || i - j);
		for (let i = 0; i < n; i++) if (i + 1 === n || compare(order[i]!, order[i + 1]!) !== 0) yield places[order[i]!]!;
	}
}

export interface MergeOptions {
	/** Runs of jobs that are gone. */
	readonly dead: ReadonlySet<number>;
	/** True when there is nothing older that a deleted row has to hide. */
	readonly oldest: boolean;
}

/** The next entry of a sorted input. */
class Cursor {
	entry!: Entry;
	/** Later inputs have higher ranks. */
	readonly rank: number;
	private readonly batches: AsyncIterator<Iterable<Entry>> | Iterator<Iterable<Entry>>;
	private batch: Iterator<Entry> = [][Symbol.iterator]();

	constructor(rank: number, input: Batches) {
		this.rank = rank;
		this.batches = Symbol.asyncIterator in input ? input[Symbol.asyncIterator]() : input[Symbol.iterator]();
	}

	/** Goes on within the batch. False when it is at its end. */
	step(): boolean {
		const next = this.batch.next();
		if (next.done) return false;
		this.entry = next.value;
		return true;
	}

	/** Goes on with the next batch. False when there is none. */
	async load(): Promise<boolean> {
		for (;;) {
			const next = await this.batches.next();
			if (next.done) return false;
			this.batch = next.value[Symbol.iterator]();
			if (this.step()) return true;
		}
	}

	async close(): Promise<void> {
		await this.batches.return?.();
	}
}

/** Puts sorted inputs together. Where they have the same key, the later input counts. */
export async function* merge(inputs: readonly Batches[], { dead, oldest }: MergeOptions): AsyncGenerator<Entry[]> {
	const wanted = (e: Entry) => !dead.has(e.run) && !(oldest && e.row === null);
	if (inputs.length === 1) {
		for await (const batch of inputs[0]!) yield Array.isArray(batch) ? batch.filter(wanted) : [...batch].filter(wanted);
		return;
	}
	const all = inputs.map((input, rank) => new Cursor(rank, input));
	const heads: Cursor[] = [];
	const before = (a: Cursor, b: Cursor) => (compareEntries(a.entry, b.entry) || b.rank - a.rank) < 0;
	const down = (from: number) => {
		let i = from;
		for (;;) {
			const left = 2 * i + 1;
			if (left >= heads.length) return;
			const child = left + 1 < heads.length && before(heads[left + 1]!, heads[left]!) ? left + 1 : left;
			if (!before(heads[child]!, heads[i]!)) return;
			[heads[i], heads[child]] = [heads[child]!, heads[i]!];
			i = child;
		}
	};
	try {
		for (const c of all) if (await c.load()) heads.push(c);
		for (let i = heads.length >> 1; i >= 0; i--) down(i);
		let last: Entry | null = null;
		let out: Entry[] = [];
		while (heads.length > 0) {
			const top = heads[0]!;
			const { entry } = top;
			if (last === null || compareEntries(last, entry) !== 0) {
				last = entry;
				if (wanted(entry)) out.push(entry);
				if (out.length >= BATCH) {
					yield out;
					out = [];
				}
			}
			if (!top.step() && !(await top.load())) {
				const end = heads.pop()!;
				if (heads.length === 0) break;
				if (end !== top) heads[0] = end;
			}
			down(0);
		}
		if (out.length > 0) yield out;
	} finally {
		await Promise.all(all.map((c) => c.close()));
	}
}
