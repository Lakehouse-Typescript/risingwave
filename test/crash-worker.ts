import { Database } from "../src/engine/database.ts";

// Writes until it is killed, and tells the parent what has been confirmed.
const [dir, from, round] = [process.argv[2]!, Number(process.argv[3]), Number(process.argv[4])];
const db = new Database();
await db.open(dir, { logLimit: 40_000 });
db.cluster.parameters.set("barrier_interval_ms", "20");
db.cluster.start();
const session = db.session();
const run = async (sql: string) => {
	for await (const r of session.run(sql)) for await (const _ of r.batches);
};
// A kill before the first insert leaves an initialized database with zero rows.
if (round === 0) {
	await run(`CREATE TABLE t (id int PRIMARY KEY, g int, v int, pad varchar);
		CREATE MATERIALIZED VIEW sums AS SELECT g, count(*) AS n, sum(v) AS s, max(v) AS high FROM t GROUP BY g;
		CREATE MATERIALIZED VIEW pairs AS SELECT a.id, b.id AS other FROM t a JOIN t b ON a.v = b.v AND a.id < b.id;
		CREATE MATERIALIZED VIEW best AS SELECT * FROM (SELECT id, g, v, row_number() OVER (PARTITION BY g ORDER BY v DESC, id) AS r FROM t) WHERE r <= 2;`);
}
let random = 17 + round;
const next = (n: number) => (random = (random * 1_103_515_245 + 12_345) % 2_147_483_648) % n;
process.send!("ready");
for (let i = from; ; i++) {
	// Every step adds ten rows, changes some and takes some away.
	const rows = Array.from({ length: 10 }, (_, k) => `(${i * 10 + k}, ${next(7)}, ${next(1000)}, repeat('x', ${next(80)}))`);
	await run(`INSERT INTO t VALUES ${rows.join(", ")}`);
	if (i % 3 === 0) await run(`UPDATE t SET v = v + 1, g = (g + 1) % 7 WHERE id % 13 = ${next(13)}`);
	if (i % 4 === 0) await run(`DELETE FROM t WHERE id % 10 = 9 AND id < ${i * 10 - 300}`);
	if (i % 25 === 24) await run(`CREATE MATERIALIZED VIEW extra${i} AS SELECT count(*) AS n FROM t WHERE g = 1`);
	await run("FLUSH");
	process.send!(i);
}
