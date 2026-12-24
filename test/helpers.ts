import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { type OpenOptions, RisingWave } from "../src/index.ts";

/** An empty directory that goes away after the test. */
export async function tempDir(t: TestContext): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "rwts-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

/** A database that is closed after the test. */
export async function openDb(t: TestContext, options: OpenOptions = {}): Promise<RisingWave> {
	const db = await RisingWave.open({ epochMs: 50, ...options });
	t.after(() => db.close());
	return db;
}

/** Waits until something holds. */
export async function until(what: string, holds: () => Promise<boolean> | boolean, timeoutMs = 10_000): Promise<void> {
	const end = performance.now() + timeoutMs;
	while (!(await holds())) {
		if (performance.now() > end) throw new Error(`timed out: ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

/** The rows of a query as arrays of text, sorted, to compare them without regard to types. */
export async function rowsOf(db: Pick<RisingWave, "query">, sql: string): Promise<string[]> {
	const { rows } = await db.query(sql);
	return rows.map((r) => JSON.stringify(Object.values(r), (_, v) => (typeof v === "bigint" ? String(v) : v))).sort();
}
