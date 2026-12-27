import assert from "node:assert/strict";
import { once } from "node:events";
import { appendFile, type FileHandle, readdir, readFile, rename, symlink, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { setTimeout } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { Database } from "../src/engine/database.ts";
import { RisingWave, SqlState } from "../src/index.ts";
import { Aggregate } from "../src/stream/aggregate.ts";
import { StreamBuilder } from "../src/stream/build.ts";
import { OverWindowOnClose } from "../src/stream/over.ts";
import type { StateLog } from "../src/stream/state.ts";
import { openDb, rowsOf, tempDir, until } from "./helpers.ts";

/** Statements that leave some state in every kind of operator. */
const SETUP = `
CREATE TABLE orders (id int PRIMARY KEY, customer varchar, amount numeric, at timestamp, tags varchar[], extra jsonb, info struct<a int, b varchar>);
CREATE TABLE customers (name varchar PRIMARY KEY, city varchar DEFAULT 'Oslo');
CREATE TABLE log (line varchar) APPEND ONLY;
CREATE MATERIALIZED VIEW totals AS SELECT customer, count(*) AS n, sum(amount) AS total, min(amount) AS low, max(amount) AS high, array_agg(id ORDER BY id) AS ids FROM orders GROUP BY customer;
CREATE MATERIALIZED VIEW per_city AS SELECT city, count(DISTINCT customer) AS customers, avg(amount) AS mean FROM orders JOIN customers ON name = customer GROUP BY city;
CREATE MATERIALIZED VIEW missing AS SELECT name FROM customers LEFT JOIN orders ON name = customer WHERE id IS NULL;
CREATE MATERIALIZED VIEW top AS SELECT customer, id, amount FROM (SELECT *, row_number() OVER (PARTITION BY customer ORDER BY amount DESC, id) AS rank FROM orders) WHERE rank <= 2;
CREATE MATERIALIZED VIEW running AS SELECT id, sum(amount) OVER (PARTITION BY customer ORDER BY id ROWS UNBOUNDED PRECEDING) AS sofar, lag(amount) OVER (PARTITION BY customer ORDER BY id) AS previous FROM orders;
CREATE MATERIALIZED VIEW first3 AS SELECT id, amount FROM orders ORDER BY amount, id LIMIT 3;
CREATE MATERIALIZED VIEW distinct_cities AS SELECT DISTINCT city FROM customers;
CREATE MATERIALIZED VIEW above AS SELECT id FROM orders WHERE amount > (SELECT avg(amount) FROM orders);
CREATE MATERIALIZED VIEW nested AS SELECT max(total) AS best FROM totals;
CREATE VIEW plain AS SELECT * FROM totals WHERE n > 1;
CREATE INDEX by_amount ON orders (amount DESC) INCLUDE (customer);
CREATE FUNCTION twice(x int) RETURNS int LANGUAGE sql AS 'SELECT x * 2';
CREATE MATERIALIZED VIEW doubled AS SELECT id, twice(id) AS d FROM orders;
`;

const RELATIONS = [
	"orders",
	"customers",
	"log",
	"totals",
	"per_city",
	"missing",
	"top",
	"running",
	"first3",
	"distinct_cities",
	"above",
	"nested",
	"plain",
	"doubled",
];

const row = (id: number) =>
	`(${id}, 'c${id % 7}', ${(id * 37) % 101}.${id % 10}, '2026-01-01'::timestamp + interval '${id} minutes', ARRAY['t${id}', NULL], '{"n": ${id}, "x": [1, 1.5, null]}', ROW(${id}, 'b''${id}'))`;

async function load(db: RisingWave, from: number, to: number): Promise<void> {
	await db.exec(`INSERT INTO orders VALUES ${Array.from({ length: to - from }, (_, i) => row(from + i)).join(", ")}`);
	await db.exec(`INSERT INTO customers (name) VALUES ('c${from % 9}'); INSERT INTO log VALUES ('from ${from}')`);
	await db.exec(`UPDATE orders SET amount = amount + 1.25 WHERE id % 5 = 0; DELETE FROM orders WHERE id % 11 = 3`);
	await db.exec(`UPDATE customers SET city = 'Bergen' WHERE name = 'c${from % 4}'`);
}

const state = async (db: RisingWave) =>
	Object.fromEntries(await Promise.all(RELATIONS.map(async (r) => [r, await rowsOf(db, `SELECT * FROM ${r}`)] as const)));

test("a database comes back as it was", async (t) => {
	const dataDir = await tempDir(t);
	const first = await RisingWave.open({ dataDir });
	await first.exec(SETUP);
	await load(first, 0, 60);
	const before = await state(first);
	assert.ok(before.totals!.length > 0 && before.running!.length > 0);
	await first.close();

	// The same work in one database that is never closed.
	const whole = await openDb(t);
	await whole.exec(SETUP);
	await load(whole, 0, 60);
	assert.deepEqual(await state(whole), before);

	for (let round = 1; round < 4; round++) {
		const again = await RisingWave.open({ dataDir });
		assert.deepEqual(await state(again), before, `after start ${round}`);
		assert.deepEqual(again.problems, []);
		await load(again, round * 60, round * 60 + 40);
		await load(whole, round * 60, round * 60 + 40);
		const now = await state(again);
		assert.deepEqual(now, await state(whole), `after the changes of start ${round}`);
		Object.assign(before, now);
		await again.close();
	}
});

test("closed windows leave their results but no DISTINCT counters in the checkpoint", async (t) => {
	const dataDir = await tempDir(t);
	// Count the rows actually read from disk, including any discarded during recovery.
	const previous = StreamBuilder.onStream;
	t.after(() => {
		StreamBuilder.onStream = previous;
	});
	let logs: StateLog[] = [];
	let reads: (() => number)[] = [];
	StreamBuilder.onStream = ({ op }) => {
		if (!(op instanceof Aggregate)) return;
		logs = op.states.slice(1);
		reads = logs.map((log) => {
			const restore = t.mock.method(log, "restore");
			return () => restore.mock.callCount();
		});
	};
	let db = await RisingWave.open({ dataDir });
	t.after(() => db.close());
	const reopen = async () => {
		await db.close();
		db = await RisingWave.open({ dataDir });
		assert.deepEqual(db.problems, []);
		return reads.map((count) => count());
	};
	await db.exec(`
		CREATE TABLE e (g int, v int, at timestamp, WATERMARK FOR at AS at - interval '5 seconds') APPEND ONLY;
		CREATE MATERIALIZED VIEW counts AS
			SELECT g, window_start, count(DISTINCT v) AS n, sum(DISTINCT v) FILTER (WHERE v > 1) AS s
			FROM tumble(e, at, interval '10 seconds') GROUP BY g, window_start EMIT ON WINDOW CLOSE;
		INSERT INTO e VALUES (1,1,'2024-01-01 00:00:01'), (1,1,'2024-01-01 00:00:02'), (1,NULL,'2024-01-01 00:00:03'),
			(2,1,'2024-01-01 00:00:04'), (1,2,'2024-01-01 00:00:15');
	`);
	assert.deepEqual(await reopen(), [1, 1]);
	// Simulate an older checkpoint that kept the first counter after its group closed.
	t.mock.method(logs[0]!, "delete", () => {});
	await db.exec(`INSERT INTO e VALUES (1,2,'2024-01-01 00:00:10'), (1,3,'2024-01-01 00:00:12'), (1,4,'2024-01-01 00:00:25')`);
	assert.deepEqual(await reopen(), [3, 1]);
	assert.deepEqual(await reopen(), [1, 1]);
	assert.deepEqual(await rowsOf(db, "SELECT g, n::int, s::int FROM counts"), ["[1,1,null]", "[1,2,5]", "[2,1,null]"]);
});

test("a watermark closes an idle session and releases its rows across restarts", async (t) => {
	const dataDir = await tempDir(t);
	const previous = StreamBuilder.onStream;
	t.after(() => {
		StreamBuilder.onStream = previous;
	});
	let reads: () => number;
	StreamBuilder.onStream = ({ op }) => {
		if (!(op instanceof OverWindowOnClose)) return;
		const restore = t.mock.method(op.states[0]!, "restore");
		reads = () => restore.mock.callCount();
	};
	let db = await RisingWave.open({ dataDir });
	t.after(() => db.close());
	const reopen = async () => {
		await db.close();
		db = await RisingWave.open({ dataDir });
		assert.deepEqual(db.problems, []);
		return reads();
	};
	const results = () => rowsOf(db, "SELECT id, n::int FROM sessions WHERE g = 1");
	await db.exec(`
		CREATE TABLE e (id int, g int, ts timestamp, WATERMARK FOR ts AS ts - interval '2 seconds') APPEND ONLY;
		CREATE MATERIALIZED VIEW sessions AS
			SELECT id, g, count(*) OVER (PARTITION BY g ORDER BY ts SESSION WITH GAP interval '5 seconds') AS n
			FROM e EMIT ON WINDOW CLOSE;
		INSERT INTO e VALUES (1,1,'2024-01-01 00:00:00'), (2,2,'2024-01-01 00:00:07');
	`);
	// A row exactly at the watermark can still extend the session.
	assert.deepEqual(await results(), []);
	assert.equal(await reopen(), 1);
	await db.exec(`INSERT INTO e VALUES (3,1,'2024-01-01 00:00:05'), (4,2,'2024-01-01 00:00:12')`);
	assert.deepEqual(await results(), []);
	await db.exec(`INSERT INTO e VALUES (5,2,'2024-01-01 00:00:13')`);
	assert.deepEqual(await results(), ["[1,2]", "[3,2]"]);
	// Only the row at 07 in the other partition still needs window state.
	assert.equal(await reopen(), 1);
	await db.exec(`INSERT INTO e VALUES (6,1,'2024-01-01 00:00:20'), (7,2,'2024-01-01 00:00:28')`);
	assert.deepEqual(await results(), ["[1,2]", "[3,2]", "[6,1]"]);
	assert.equal(await reopen(), 0);
});

test("closing sessions keeps the history needed for lag", async (t) => {
	const dataDir = await tempDir(t);
	const first = await openDb(t, { dataDir });
	await first.exec(`
		CREATE TABLE e (g int, ts int, WATERMARK FOR ts AS ts) APPEND ONLY;
		CREATE MATERIALIZED VIEW sessions AS
			SELECT ts, lag(ts) OVER (PARTITION BY g ORDER BY ts) AS prev,
				count(*) OVER (PARTITION BY g ORDER BY ts SESSION WITH GAP 5) AS n
			FROM e EMIT ON WINDOW CLOSE;
		INSERT INTO e VALUES (1,0), (1,2), (2,8);
	`);
	await first.close();
	const db = await openDb(t, { dataDir });
	// The final gap extends past the largest possible watermark.
	await db.exec("INSERT INTO e VALUES (1,10), (1,2147483646), (2,2147483647)");
	assert.deepEqual(db.problems, []);
	assert.deepEqual(await rowsOf(db, "SELECT ts, prev, n::int FROM sessions"), ["[0,null,2]", "[10,2,1]", "[2,0,2]", "[8,null,1]"]);
});

test("what a statement has confirmed survives a crash", async (t) => {
	const dataDir = await tempDir(t);
	const db = await RisingWave.open({ dataDir });
	await db.exec("CREATE TABLE t (id int PRIMARY KEY, v int); CREATE MATERIALIZED VIEW s AS SELECT sum(v) AS s FROM t");
	await db.exec("INSERT INTO t VALUES (1, 10), (2, 20)");
	const copy = await tempDir(t);
	// The files as they are now, without a close.
	for (const f of await readdir(dataDir)) if (f !== "LOCK") await writeFile(join(copy, f), await readFile(join(dataDir, f)));
	await db.close();
	const other = await openDb(t, { dataDir: copy });
	assert.deepEqual(await rowsOf(other, "SELECT * FROM s"), ['["30"]']);
});

test("a commit that was cut off is ignored, and a damaged one is not", async (t) => {
	const dataDir = await tempDir(t);
	const db = await RisingWave.open({ dataDir });
	await db.exec("CREATE TABLE t (id int PRIMARY KEY); INSERT INTO t VALUES (1)");
	const log = join(dataDir, "log-00000001");
	const good = (await readFile(log)).length;
	await db.exec("INSERT INTO t VALUES (2)");
	const all = await readFile(log);
	await db.exec("INSERT INTO t VALUES (3)");
	const more = await readFile(log);
	await db.close();

	await writeFile(log, all);
	await truncate(log, all.length - 3);
	const cut = await RisingWave.open({ dataDir });
	assert.deepEqual(await rowsOf(cut, "SELECT id FROM t"), ["[1]"]);
	await cut.close();

	await writeFile(log, all);
	await appendFile(log, Buffer.alloc(500, 7));
	const tail = await RisingWave.open({ dataDir });
	assert.deepEqual(await rowsOf(tail, "SELECT id FROM t"), ["[1]", "[2]"]);
	await tail.close();

	const broken = Buffer.from(more);
	broken[good + 40]! ^= 0xff;
	await writeFile(log, broken);
	await assert.rejects(RisingWave.open({ dataDir }), { code: SqlState.DataCorrupted });
});

test("a directory without its manifest is not taken for an empty one", async (t) => {
	const dataDir = await tempDir(t);
	const db = await RisingWave.open({ dataDir });
	await db.exec("CREATE TABLE t (id int); INSERT INTO t VALUES (1)");
	await db.close();
	const files = await readdir(dataDir);
	const away = join(await tempDir(t), "MANIFEST");
	await rename(join(dataDir, "MANIFEST"), away);
	await assert.rejects(RisingWave.open({ dataDir }), { code: SqlState.DataCorrupted, message: /MANIFEST/ });
	await rename(away, join(dataDir, "MANIFEST"));
	assert.deepEqual(await readdir(dataDir), files);
	const again = await openDb(t, { dataDir });
	assert.deepEqual(await rowsOf(again, "SELECT id FROM t"), ["[1]"]);
});

test("the files are merged again and again", async (t) => {
	const dataDir = await tempDir(t);
	const db = new Database();
	await db.open(dataDir, { logLimit: 20_000 });
	t.after(() => db.close());
	db.cluster.start();
	const session = db.session();
	const run = async (sql: string) => {
		for await (const r of session.run(sql)) for await (const _ of r.batches);
	};
	await run("CREATE TABLE t (id int PRIMARY KEY, pad varchar)");
	let highest = 0;
	for (let i = 0; highest < 7 || i % 10 !== 0; i++) {
		await run(`INSERT INTO t SELECT x, repeat('${i % 10}', 40) FROM generate_series(1, 200) AS s(x)`);
		await run("FLUSH");
		const files = await readdir(dataDir);
		assert.ok(files.length < 9, files.join(" "));
		highest = Math.max(highest, ...files.map((f) => Number(/^sorted-(\d+)$/.exec(f)?.[1] ?? 0)));
	}
	await db.close();
	const again = await openDb(t, { dataDir });
	assert.deepEqual(await rowsOf(again, "SELECT count(*)::int, min(pad) = repeat('9', 40) FROM t"), ["[200,true]"]);
});

test("the worker for merges stops when it has nothing to do, and comes back", async (t) => {
	const workers: Promise<unknown>[] = [];
	const seen = (w: Worker) => void workers.push(once(w, "exit"));
	process.on("worker", seen);
	t.after(() => process.off("worker", seen));
	const dataDir = await tempDir(t);
	const db = new Database();
	await db.open(dataDir, { logLimit: 5000, idleMs: 20 });
	t.after(() => db.close());
	db.cluster.start();
	const session = db.session();
	const run = async (sql: string) => {
		for await (const r of session.run(sql)) for await (const _ of r.batches);
	};
	await run("CREATE TABLE t (id int PRIMARY KEY, pad varchar)");
	for (let round = 1; round <= 3; round++) {
		await until(`merge ${round}`, async () => {
			await run(`INSERT INTO t SELECT x, repeat('${round}', 40) FROM generate_series(1, 200) AS s(x); FLUSH`);
			return workers.length >= round;
		});
		await workers.at(-1);
	}
	await db.close();
	const again = await openDb(t, { dataDir });
	assert.deepEqual(await rowsOf(again, "SELECT count(*)::int, min(pad) = repeat('3', 40) FROM t"), ["[200,true]"]);
});

test("a database can close at any moment of a merge", async (t) => {
	const dataDir = await tempDir(t);
	for (let round = 0; round < 15; round++) {
		const db = new Database();
		await db.open(dataDir, { logLimit: 5000 });
		db.cluster.start();
		const session = db.session();
		for (const sql of [
			"CREATE TABLE IF NOT EXISTS t (id int PRIMARY KEY, pad varchar)",
			`INSERT INTO t SELECT x, repeat('${round % 10}', 40) FROM generate_series(1, 200) AS s(x)`,
			"FLUSH",
			`INSERT INTO t VALUES (${1000 + round}, 'x')`,
			"FLUSH",
		])
			for await (const r of session.run(sql)) for await (const _ of r.batches);
		await setTimeout(round * 4);
		await db.close();
		assert.equal((await readdir(dataDir)).includes("LOCK"), false);
	}
	const db = await openDb(t, { dataDir });
	assert.deepEqual(await rowsOf(db, "SELECT count(*)::int AS n, count(DISTINCT pad)::int AS pads FROM t"), ["[215,2]"]);
});

test("a directory is used by one database at a time", async (t) => {
	const dataDir = await tempDir(t);
	const db = await RisingWave.open({ dataDir });
	await assert.rejects(RisingWave.open({ dataDir }), { code: SqlState.ObjectInUse });
	await db.close();
	const again = await RisingWave.open({ dataDir });
	await again.close();
	const link = join(await tempDir(t), "link");
	await symlink(dataDir, link);
	const linked = await RisingWave.open({ dataDir: link });
	await assert.rejects(RisingWave.open({ dataDir }), { code: SqlState.ObjectInUse });
	const source = `
		const { workerData, parentPort } = require("node:worker_threads");
		import(workerData.module).then(async ({ RisingWave }) => {
			const code = await RisingWave.open({ dataDir: workerData.dataDir }).then(() => "opened", (e) => e.code);
			parentPort.postMessage(code);
		});`;
	const worker = new Worker(source, { eval: true, workerData: { module: new URL("../src/index.ts", import.meta.url).href, dataDir } });
	const [code] = await once(worker, "message");
	assert.equal(code, SqlState.ObjectInUse);
	await worker.terminate();
	await linked.close();

	const other = await tempDir(t);
	await writeFile(join(other, "notes.txt"), "mine");
	await assert.rejects(RisingWave.open({ dataDir: other }), /not a data directory/);
	assert.deepEqual(await readdir(other), ["notes.txt"]);
});

test("changes to the catalog are kept", async (t) => {
	const dataDir = await tempDir(t);
	const db = await RisingWave.open({ dataDir });
	await db.exec(`
		CREATE USER ada WITH PASSWORD 'pw'; CREATE SCHEMA s; CREATE DATABASE other;
		CREATE TABLE s.t (a int, b int); INSERT INTO s.t VALUES (1, 2);
		CREATE MATERIALIZED VIEW mv AS SELECT a FROM s.t;
		ALTER TABLE s.t ADD COLUMN c varchar DEFAULT 'x'; INSERT INTO s.t VALUES (3, 4, 'y');
		ALTER TABLE s.t RENAME TO u; COMMENT ON TABLE s.u IS 'about u'; GRANT SELECT ON s.u TO ada;
		CREATE SECRET sec WITH (backend = 'meta') AS 'hidden'; ALTER SYSTEM SET barrier_interval_ms = 250;
		CREATE TABLE gone (x int); DROP TABLE gone;`);
	const show = async (d: RisingWave) => [
		await rowsOf(d, "SELECT * FROM s.u"),
		await rowsOf(d, "SELECT * FROM mv"),
		await rowsOf(d, "SHOW TABLES FROM s"),
		await rowsOf(d, "SHOW CREATE TABLE s.u"),
		await rowsOf(d, "SHOW CREATE MATERIALIZED VIEW mv"),
		await rowsOf(d, "SELECT name FROM rw_catalog.rw_users"),
		await rowsOf(
			d,
			"SELECT relation_name, name, acl FROM rw_catalog.rw_relations JOIN rw_catalog.rw_tables USING (id)"
				.replace("relation_name, ", "")
				.replace("USING (id)", "ON rw_relations.id = rw_tables.id")
				.replace("name, acl", "rw_tables.name, rw_tables.acl"),
		),
		await rowsOf(d, "SHOW DATABASES"),
		await rowsOf(d, "SHOW SECRETS"),
		await rowsOf(d, "SELECT description FROM rw_catalog.rw_description WHERE description <> ''"),
	];
	const before = await show(db);
	await db.close();
	const again = await openDb(t, { dataDir });
	assert.deepEqual(await show(again), before);
	await again.exec("INSERT INTO s.u VALUES (5, 6, 'z')");
	assert.deepEqual(await rowsOf(again, "SELECT * FROM mv"), ["[1]", "[3]", "[5]"]);
});

test("after a failure to write, nothing more is confirmed", async (t) => {
	const dataDir = await tempDir(t);
	const db = await RisingWave.open({ dataDir });
	await db.exec("CREATE TABLE t (id int); INSERT INTO t VALUES (1)");
	const { log } = (db.engine as unknown as { durable: { store: { log: FileHandle } } }).durable.store;
	log.write = () => Promise.reject(new Error("no space left"));
	const message = /cannot write to the data directory: no space left/;
	await assert.rejects(db.query("INSERT INTO t VALUES (2)"), message);
	await assert.rejects(db.query("INSERT INTO t VALUES (3)"), message);
	await assert.rejects(db.close(), message);
	const again = await openDb(t, { dataDir });
	assert.deepEqual(await rowsOf(again, "SELECT id FROM t"), ["[1]"]);
});

test("a directory that cannot be used is an error of the database", async (t) => {
	const file = join(await tempDir(t), "file");
	await writeFile(file, "");
	await assert.rejects(RisingWave.open({ dataDir: file }), { name: "RisingWaveError", code: SqlState.ConnectorError });
	await assert.rejects(RisingWave.open({ dataDir: join(file, "below") }), { name: "RisingWaveError", code: SqlState.ConnectorError });
});
