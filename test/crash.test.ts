import assert from "node:assert/strict";
import { fork } from "node:child_process";
import test from "node:test";
import { RisingWave } from "../src/index.ts";
import { rowsOf, tempDir } from "./helpers.ts";

const ROUNDS = Number(process.env.CRASH_ROUNDS ?? 6);
const VIEWS: Record<string, string> = {
	sums: "SELECT g, count(*) AS n, sum(v) AS s, max(v) AS high FROM t GROUP BY g",
	pairs: "SELECT a.id, b.id AS other FROM t a JOIN t b ON a.v = b.v AND a.id < b.id",
	best: "SELECT * FROM (SELECT id, g, v, row_number() OVER (PARTITION BY g ORDER BY v DESC, id) AS r FROM t) WHERE r <= 2",
};

/** Runs the writer for a while and kills it. Gives the last step that was confirmed. */
function writeAndKill(dir: string, from: number, seed: number, forMs: number): Promise<number> {
	return new Promise((resolve, reject) => {
		const p = fork(new URL("./crash-worker.ts", import.meta.url), [dir, String(from), String(seed)], {
			stdio: ["ignore", "inherit", "inherit", "ipc"],
			execArgv: process.execArgv.filter((a) => a !== "--test"),
		});
		let last = from - 1;
		p.on("message", (m) => {
			if (m === "ready") setTimeout(() => p.kill("SIGKILL"), forMs);
			else last = m as number;
		});
		p.on("exit", (code, signal) => (signal === "SIGKILL" ? resolve(last) : reject(new Error(`the writer ended with ${code}`))));
	});
}

test("nothing that was confirmed is lost when the process is killed", { timeout: 60_000 + ROUNDS * 5000 }, async (t) => {
	const dir = await tempDir(t);
	let from = 0;
	for (let round = 0; round < ROUNDS; round++) {
		const confirmed = await writeAndKill(dir, from, 17 + round, 60 + ((round * 97) % 400));
		const db = await RisingWave.open({ dataDir: dir });
		assert.deepEqual(db.problems, []);
		const { rows } = await db.query<{ top: number }>("SELECT max(id) / 10 AS top FROM t");
		const top = rows[0]!.top;
		assert.ok((top ?? -1) >= confirmed, `step ${confirmed} was confirmed, but the last one is ${top}`);
		for (const [name, sql] of Object.entries(VIEWS))
			assert.deepEqual(await rowsOf(db, `SELECT * FROM ${name}`), await rowsOf(db, sql), `${name} in round ${round}`);
		for (const { Name } of (await db.query<{ Name: string }>("SHOW MATERIALIZED VIEWS LIKE 'extra%'")).rows) {
			assert.deepEqual(
				await rowsOf(db, `SELECT * FROM ${Name}`),
				await rowsOf(db, "SELECT count(*) FROM t WHERE g = 1"),
				`${Name} in round ${round}`,
			);
		}
		await db.close();
		from = (top ?? -1) + 1;
	}
});
