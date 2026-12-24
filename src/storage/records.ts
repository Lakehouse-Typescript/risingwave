import type { FileHandle } from "node:fs/promises";
import { crc32 } from "node:zlib";
import { RisingWaveError, SqlState } from "../errors.ts";

/**
 * All files are made of records: a header with a checksum, and a payload. A record says
 * which commit it belongs to, and the last one of a commit is marked.
 *
 * header: magic u32, payload length u32, crc u32 of the rest, commit u64, flags u32
 */
const MAGIC = 0x43525752;
const HEADER = 24;
const LAST = 1;
/** Payloads stay near this size, so that a damaged file cannot ask for all the memory. */
export const RECORD_SIZE = 1 << 20;
const MAX_PAYLOAD = 1 << 30;

export interface StoredRecord {
	readonly commit: bigint;
	/** Ends the commit. */
	readonly last: boolean;
	readonly payload: Buffer;
	/** Where the next record starts. */
	readonly end: number;
	readonly crc: number;
}

export function record(commit: bigint, last: boolean, payload: Buffer): Buffer {
	const out = Buffer.allocUnsafe(HEADER + payload.length);
	out.writeUInt32LE(MAGIC, 0);
	out.writeUInt32LE(payload.length, 4);
	out.writeBigUInt64LE(commit, 12);
	out.writeUInt32LE(last ? LAST : 0, 20);
	payload.copy(out, HEADER);
	out.writeUInt32LE(checksum(out), 8);
	return out;
}

const crcOf = (bytes: Buffer): number => bytes.readUInt32LE(8);

const checksum = (bytes: Buffer): number => crc32(bytes.subarray(12), crc32(bytes.subarray(0, 8)));

export function corrupted(file: string, what: string): RisingWaveError {
	return new RisingWaveError(SqlState.DataCorrupted, `${file} is damaged: ${what}`, { hint: "Restore the data directory from a backup." });
}

/** Reads records one after the other from a file. */
export class RecordReader {
	private readonly file: FileHandle;
	private readonly size: number;
	private buffer: Buffer = Buffer.alloc(0);
	/** Position in the file of the first byte of the buffer. */
	private from = 0;
	at = 0;

	constructor(file: FileHandle, size: number) {
		this.file = file;
		this.size = size;
	}

	private async bytes(at: number, length: number): Promise<Buffer> {
		if (at < this.from || at + length > this.from + this.buffer.length) {
			const want = Math.min(Math.max(length, 2 * RECORD_SIZE), this.size - at);
			const buffer = Buffer.allocUnsafeSlow(want);
			let have = 0;
			while (have < want) {
				const { bytesRead } = await this.file.read(buffer, have, want - have, at + have);
				if (bytesRead === 0) break;
				have += bytesRead;
			}
			this.buffer = buffer.subarray(0, have);
			this.from = at;
		}
		return this.buffer.subarray(at - this.from, at - this.from + length);
	}

	/** The record at the current position. Null when there is none, or a broken one. */
	async next(): Promise<StoredRecord | null> {
		const { at, size } = this;
		if (at + HEADER > size) return null;
		const head = await this.bytes(at, HEADER);
		const length = head.length === HEADER && head.readUInt32LE(0) === MAGIC ? head.readUInt32LE(4) : -1;
		if (length < 0 || length > MAX_PAYLOAD || at + HEADER + length > size) return null;
		const all = await this.bytes(at, HEADER + length);
		if (all.length !== HEADER + length || checksum(all) !== crcOf(all)) return null;
		this.at = at + HEADER + length;
		return {
			commit: all.readBigUInt64LE(12),
			last: (all.readUInt32LE(20) & LAST) !== 0,
			payload: all.subarray(HEADER),
			end: this.at,
			crc: crcOf(all),
		};
	}

	get atEnd(): boolean {
		return this.at >= this.size;
	}

	/** Finds the next good record after a broken place. */
	async search(): Promise<StoredRecord | null> {
		const magic = Buffer.alloc(4);
		magic.writeUInt32LE(MAGIC);
		for (let at = this.at + 1; at < this.size; ) {
			const part = await this.bytes(at, Math.min(RECORD_SIZE, this.size - at));
			const found = part.indexOf(magic);
			if (found === -1) {
				at += Math.max(part.length - 3, 1);
				continue;
			}
			this.at = at + found;
			const good = await this.next();
			if (good !== null) return good;
			at += found + 1;
		}
		return null;
	}
}
