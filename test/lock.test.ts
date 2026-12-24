import assert from "node:assert/strict";
import { readFile, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { setTimeout } from "node:timers/promises";
import { SqlState } from "../src/index.ts";
import { lock } from "../src/storage/lock.ts";
import { tempDir } from "./helpers.ts";

/** The lock of a process in another container, which has the number of this one. */
const FOREIGN = JSON.stringify({ place: "another-container pid:[1]", pid: process.pid, start: "1", at: Date.now(), id: "foreign" });
const WAIT = 500;

test("a lock of another container is respected while it gives signs of life", async (t) => {
	const dir = await tempDir(t);
	const path = join(dir, "LOCK");
	await writeFile(path, FOREIGN);
	const beat = setInterval(() => void utimes(path, new Date(), new Date()), WAIT / 5);
	await assert.rejects(lock(dir, WAIT), { code: SqlState.ObjectInUse, message: /another process or container/ });
	clearInterval(beat);
	assert.equal(await readFile(path, "utf8"), FOREIGN);
	const mine = await lock(dir, WAIT);
	assert.notEqual(await readFile(path, "utf8"), FOREIGN);
	const { mtimeMs } = await stat(path);
	await setTimeout(WAIT / 2);
	assert.ok((await stat(path)).mtimeMs > mtimeMs, "it gives signs of life, too");
	await mine.check();
	await mine.release();
	await assert.rejects(stat(path));
});

test("a process that was stopped for long notices that another one has taken over", async (t) => {
	const dir = await tempDir(t);
	const path = join(dir, "LOCK");
	const mine = await lock(dir, WAIT);
	const stop = () => {
		for (const end = Date.now() + WAIT; Date.now() < end; );
	};
	stop();
	await mine.check();
	await unlink(path);
	await writeFile(path, FOREIGN);
	stop();
	await setTimeout(WAIT / 2);
	await assert.rejects(mine.check(), { code: SqlState.ObjectInUse });
	await mine.release();
	assert.equal(await readFile(path, "utf8"), FOREIGN, "the lock of the other one stays");
});

test("a lock that a crash has left behind is taken at once", async (t) => {
	const dir = await tempDir(t);
	const first = await lock(dir);
	const text = await readFile(join(dir, "LOCK"), "utf8");
	await first.release();
	await writeFile(join(dir, "LOCK"), text.replace(`"pid":${process.pid}`, '"pid":999999999'));
	const from = performance.now();
	const second = await lock(dir);
	assert.ok(performance.now() - from < 1000);
	await second.release();
});
