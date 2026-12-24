import { randomUUID } from "node:crypto";
import { readFileSync, readlinkSync } from "node:fs";
import { open, readFile, stat, unlink, utimes } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { RisingWaveError, SqlState } from "../errors.ts";

/** Where process numbers mean the same: a machine, or a container on it. */
function here(): string {
	try {
		return `${hostname()} ${readlinkSync("/proc/self/ns/pid")}`;
	} catch {
		return hostname();
	}
}

/** When a process has started, to tell it from a later one with the same number. Null when that is not known. */
function startOf(pid: number): string | null {
	try {
		// The name of the program, in brackets, can have spaces.
		return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1)!.split(" ")[19] ?? null;
	} catch {
		return null;
	}
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function inUse(dir: string, pid: number): RisingWaveError {
	const who = pid === process.pid ? "this process" : pid === 0 ? "another process or container" : `process ${pid}`;
	return new RisingWaveError(SqlState.ObjectInUse, `the data directory "${dir}" is in use by ${who}`, {
		hint: "Close the other database first. When there is none, delete the file LOCK in the directory.",
	});
}

interface Owner {
	readonly place: string;
	readonly pid: number;
	/** Tells the process from others that had the same number. */
	readonly start: string | null;
	/** When it was written, in milliseconds. */
	readonly at: number;
	/** Tells it from all others. */
	readonly id: string;
}

async function ownerOf(path: string): Promise<Partial<Owner> | null> {
	// It takes a moment until a new file has its text.
	for (let i = 0; i < 5; i++) {
		try {
			return JSON.parse(await readFile(path, "utf8")) as Partial<Owner>;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		}
		await setTimeout(50);
	}
	return {};
}

/** True when the process that wrote it still runs. It can be this one, by way of another thread or another copy of this package. */
function lives({ pid, start, at }: Partial<Owner>): boolean {
	if (typeof pid !== "number" || !alive(pid)) return false;
	if (typeof start === "string") return startOf(pid) === start;
	// Where the start is not known, a lock from before this process was left behind by another one with the same number.
	return pid !== process.pid || (at ?? 0) > Date.now() - process.uptime() * 1000 - 1000;
}

/** Processes of another container cannot be seen, so the owner touches the file every so often. True when it does. */
async function touched(path: string, waitMs: number): Promise<boolean> {
	const time = () =>
		stat(path).then(
			(s) => s.mtimeMs,
			() => null,
		);
	const first = await time();
	for (const end = Date.now() + waitMs; Date.now() < end; ) {
		await setTimeout(waitMs / 20);
		const now = await time();
		if (now !== first) return now !== null;
	}
	return false;
}

/** The right to use a directory. */
export interface Lock {
	/**
	 * Throws when another process has taken the directory. That can only happen after this one has
	 * been stopped for long, so it costs nothing at other times.
	 */
	check(): Promise<void>;
	release(): Promise<void>;
}

/** Without a sign of life for this long, the lock of another container is taken for a left one. */
const WAIT_MS = 10_000;

/** Makes sure that only one database uses a directory. */
export async function lock(dir: string, waitMs = WAIT_MS): Promise<Lock> {
	const path = join(dir, "LOCK");
	const mine: Owner = { place: here(), pid: process.pid, start: startOf(process.pid), at: Date.now(), id: randomUUID() };
	const isMine = async () => (await ownerOf(path))?.id === mine.id;
	for (let i = 0; i < 3; i++) {
		try {
			const file = await open(path, "wx", 0o600);
			await file.writeFile(JSON.stringify(mine));
			await file.close();
			if (i > 0) {
				// Another one that found the old lock may have taken this for it.
				await setTimeout(100);
				if (!(await isMine())) continue;
			}
			return held(path, isMine, waitMs);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		const owner = await ownerOf(path);
		if (owner === null) continue;
		const near = owner.place === undefined || owner.place === mine.place;
		if (near ? lives(owner) : await touched(path, waitMs)) throw inUse(dir, near ? owner.pid! : 0);
		await unlink(path).catch(() => {});
	}
	throw inUse(dir, 0);
}

function held(path: string, isMine: () => Promise<boolean>, waitMs: number): Lock {
	let last = Date.now();
	const late = () => Math.abs(Date.now() - last) >= waitMs / 2;
	const timer = setInterval(() => {
		// After a long stop, only a look at the file can tell.
		if (!late()) last = Date.now();
		utimes(path, new Date(), new Date()).catch(() => {});
	}, waitMs / 5).unref();
	return {
		async check() {
			if (!late()) return;
			if (!(await isMine())) throw new RisingWaveError(SqlState.ObjectInUse, "another process has taken the data directory over");
			last = Date.now();
		},
		async release() {
			clearInterval(timer);
			if (await isMine()) await unlink(path).catch(() => {});
		},
	};
}
