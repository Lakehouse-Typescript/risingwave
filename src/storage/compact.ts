import { open } from "node:fs/promises";
import { join } from "node:path";
import { corrupted, RecordReader } from "./records.ts";
import { Changes, merge, readSorted, type SortedFile, writeSorted } from "./sorted.ts";

/** Work that is done beside the running queries: it only moves bytes. */
export interface CompactTask {
	readonly dir: string;
	/** Sorts the changes of this log. */
	readonly log?: string;
	/** Puts these files together, the oldest first. */
	readonly files?: readonly SortedFile[];
	/** Name of the new file. */
	readonly to: string;
	readonly dead: readonly number[];
	/** Nothing is older than the inputs. */
	readonly oldest: boolean;
}

/** Bytes of the catalog at the start of each payload, and where the changes start. */
export function sectionsOf(payload: Buffer): { meta: Buffer | null; from: number } {
	const length = payload.readUInt32LE(8);
	return { meta: length === 0 ? null : payload.subarray(12, 12 + length), from: 12 + length };
}

export async function compact(task: CompactTask): Promise<SortedFile> {
	const { dir, log, files = [], to, oldest } = task;
	const dead = new Set(task.dead);
	const path = join(dir, to);
	if (log === undefined)
		return writeSorted(
			path,
			to,
			merge(
				files.map((f) => readSorted(join(dir, f.name), f)),
				{ dead, oldest },
			),
		);
	const changes = new Changes();
	const file = await open(join(dir, log), "r");
	try {
		const { size } = await file.stat();
		const reader = new RecordReader(file, size);
		changes.reserve(size);
		for (let r = await reader.next(); r !== null; r = await reader.next()) changes.add(r.payload, sectionsOf(r.payload).from);
		if (!reader.atEnd) throw corrupted(log, `there is no good record at byte ${reader.at}`);
	} finally {
		await file.close();
	}
	return writeSorted(path, to, merge([changes.sorted()], { dead, oldest }));
}
