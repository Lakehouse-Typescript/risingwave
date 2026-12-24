import assert from "node:assert/strict";
import test from "node:test";
import { type RisingWave, RisingWaveError, type SourceConnector } from "../src/index.ts";
import { openDb, rowsOf, tempDir, until } from "./helpers.ts";

const one = async (db: Pick<RisingWave, "query">, sql: string) => (await rowsOf(db, sql))[0];

test("a statement that is run again sees what has changed since", async (t) => {
	const db = await openDb(t);
	await db.exec("CREATE TABLE t (id int PRIMARY KEY, v int); INSERT INTO t VALUES (1, 10), (2, 20)");
	const all = "SELECT * FROM t ORDER BY id";
	assert.deepEqual(await rowsOf(db, all), ["[1,10]", "[2,20]"]);
	await db.exec("INSERT INTO t VALUES (3, 30)");
	assert.deepEqual(await rowsOf(db, all), ["[1,10]", "[2,20]", "[3,30]"]);
	await db.exec("ALTER TABLE t ADD COLUMN w int DEFAULT 5");
	assert.deepEqual(await rowsOf(db, all), ["[1,10,5]", "[2,20,5]", "[3,30,5]"]);
	await db.exec("DROP TABLE t; CREATE TABLE t (id int, name varchar); INSERT INTO t VALUES (7, 'x')");
	assert.deepEqual(await rowsOf(db, all), ['[7,"x"]']);
	await db.exec("DROP TABLE t");
	await assert.rejects(db.query(all), RisingWaveError);

	// Names, settings and functions that a plan depends on.
	await db.exec("CREATE SCHEMA a; CREATE SCHEMA b; CREATE TABLE a.n AS SELECT 1 AS x; CREATE TABLE b.n AS SELECT 2 AS x");
	await db.exec("SET search_path = a");
	assert.equal(await one(db, "SELECT x FROM n"), "[1]");
	await db.exec("SET search_path = b");
	assert.equal(await one(db, "SELECT x FROM n"), "[2]");
	const at = "SELECT '2024-01-01 00:00:00'::timestamptz::varchar AS at";
	await db.exec("SET timezone = 'Asia/Tokyo'");
	assert.equal(await one(db, at), '["2024-01-01 00:00:00+09:00"]');
	await db.exec("SET timezone = 'UTC'");
	assert.equal(await one(db, at), '["2024-01-01 00:00:00+00:00"]');
	await db.exec("CREATE FUNCTION f() RETURNS int LANGUAGE sql AS 'SELECT 1'");
	assert.equal(await one(db, "SELECT f()"), "[1]");
	await db.exec("DROP FUNCTION f(); CREATE FUNCTION f() RETURNS int LANGUAGE sql AS 'SELECT 2'");
	assert.equal(await one(db, "SELECT f()"), "[2]");
	const now = async () => (await db.query<{ now: Date }>("SELECT now()")).rows[0]!.now.getTime();
	const before = await now();
	await until("time goes on", async () => (await now()) > before);
	// Each connection has a user of its own.
	await db.exec("CREATE USER someone");
	const other = db.connect({ user: "someone" });
	const who = "SELECT current_user AS u";
	assert.deepEqual([await one(db, who), await one(other, who)], ['["root"]', '["someone"]']);
	await other.close();
});

test("names and bytes that could do harm", async (t) => {
	const db = await openDb(t);
	const { rows } = await db.query('SELECT 1 AS "__proto__", 2 AS "constructor", 3 AS "toString"');
	assert.deepEqual(Object.entries(rows[0]!), [
		["__proto__", 1],
		["constructor", 2],
		["toString", 3],
	]);
	assert.equal(Object.getPrototypeOf({}), Object.prototype);
	// The program and the engine do not share memory.
	await db.exec("CREATE TABLE b (id int PRIMARY KEY, data bytea)");
	const data = new Uint8Array([1, 2, 3]);
	await db.query("INSERT INTO b VALUES (1, $1)", [data]);
	data.fill(9);
	const read = async () => (await db.query<{ data: Uint8Array }>("SELECT data FROM b")).rows[0]!.data;
	const first = await read();
	assert.deepEqual(first, new Uint8Array([1, 2, 3]));
	first.fill(7);
	assert.deepEqual(await read(), new Uint8Array([1, 2, 3]));
	// Values are never part of the statement.
	const evil = "'; DROP TABLE b; --";
	assert.equal((await db.query("SELECT $1::varchar AS s", [evil])).rows[0]!.s, evil);
	assert.equal((await db.query("SELECT * FROM b")).rows.length, 1);
});

test("times before 1970", async (t) => {
	const db = await openDb(t);
	const { rows } = await db.query(
		"SELECT '1960-01-01 00:00:00.001Z'::timestamptz AS a, '1969-12-31 23:59:59.9999Z'::timestamptz AS b, '0001-01-01'::date AS c, $1::timestamptz::varchar AS d",
		[new Date(-1)],
	);
	assert.deepEqual(rows[0], {
		a: new Date("1960-01-01T00:00:00.001Z"),
		b: new Date("1969-12-31T23:59:59.999Z"),
		c: "0001-01-01",
		d: "1969-12-31 23:59:59.999+00:00",
	});
});

test("a view that makes its rows in the background", async (t) => {
	const dataDir = await tempDir(t);
	const db = await openDb(t, { dataDir });
	await db.exec("CREATE TABLE t AS SELECT i AS id, i % 100 AS g FROM generate_series(1, 50000) AS s(i)");
	await db.exec("SET background_ddl = true; SET backfill_rate_limit = 5000");
	await db.exec("CREATE MATERIALIZED VIEW slow AS SELECT g, count(*) AS n FROM t GROUP BY g");
	assert.equal((await db.query("SELECT * FROM rw_catalog.rw_ddl_progress")).rows.length, 1);
	// Changes that come meanwhile are not lost.
	await db.exec("INSERT INTO t VALUES (0, 0); FLUSH");
	await db.exec("ALTER MATERIALIZED VIEW slow SET backfill_rate_limit = default");
	await db.exec("WAIT");
	assert.equal(await one(db, "SELECT count(*), sum(n)::bigint FROM slow"), '["100","50001"]');
	// One that is not wanted any more.
	await db.exec("SET backfill_rate_limit = 10");
	await db.exec("CREATE MATERIALIZED VIEW never AS SELECT count(*) FROM t");
	await db.exec("DROP MATERIALIZED VIEW never");
	assert.equal((await db.query("SELECT * FROM rw_catalog.rw_ddl_progress")).rows.length, 0);
	assert.deepEqual(db.problems, []);
});

test("sources with a rate limit can be paused", async (t) => {
	let given = 0;
	const steady: SourceConnector = {
		async *read({ signal }) {
			while (!signal.aborted) {
				yield { rows: [{ v: given++ }], offset: String(given) };
				await new Promise((r) => setTimeout(r, 1));
			}
		},
	};
	const db = await openDb(t, { sources: { steady }, epochMs: 10 });
	await db.exec("CREATE TABLE s (v int) WITH (connector = 'steady')");
	const count = async () => Number((await db.query<{ n: bigint }>("SELECT count(*) AS n FROM s")).rows[0]!.n);
	await until("rows", async () => (await count()) > 10);
	await db.exec("ALTER TABLE s SET source_rate_limit = 0");
	await new Promise((r) => setTimeout(r, 50));
	const paused = await count();
	await new Promise((r) => setTimeout(r, 100));
	assert.ok((await count()) <= paused + 1);
	await db.exec("ALTER TABLE s SET source_rate_limit = default");
	await until("more rows", async () => (await count()) > paused + 10);
	const { rows } = await db.query<{ n: bigint; d: bigint; high: number }>(
		"SELECT count(*) AS n, count(DISTINCT v) AS d, max(v) AS high FROM s",
	);
	assert.equal(rows[0]!.n, rows[0]!.d, "nothing twice");
	assert.equal(Number(rows[0]!.n), rows[0]!.high + 1, "nothing left out");
});

test("wrong statements leave the database as it was", async (t) => {
	const db = await openDb(t);
	await db.exec("CREATE TABLE t (id int PRIMARY KEY, v int NOT NULL)");
	const wrong: [sql: string, code: string][] = [
		["SELEC 1", "42601"],
		["SELECT * FROM nope", "42P01"],
		["SELECT nope FROM t", "42703"],
		["SELECT nope(1)", "42883"],
		["SELECT 1 / 0", "22012"],
		["SELECT 'x'::int", "22P02"],
		["CREATE TABLE t (id int)", "42P07"],
	];
	for (const [sql, code] of wrong)
		await assert.rejects(
			db.exec(sql),
			(error: unknown) => error instanceof RisingWaveError && error.code === code && error.message !== "",
			sql,
		);
	await assert.rejects(db.exec("CREATE MATERIALIZED VIEW m AS SELECT nope FROM t"));
	await assert.rejects(db.exec("INSERT INTO t VALUES (1, 1), (2, 'x')"));
	await assert.rejects(db.exec("INSERT INTO t SELECT i, 10 / (3 - i) FROM generate_series(1, 5) AS s(i)"));
	assert.equal(await one(db, "SELECT count(*) FROM t"), '["0"]');
	assert.equal(await one(db, "SELECT count(*) FROM rw_catalog.rw_materialized_views"), '["0"]');
	await db.exec("INSERT INTO t VALUES (1, 1)");
	assert.deepEqual(await rowsOf(db, "SELECT * FROM t"), ["[1,1]"]);
	// Places for values where there can be none.
	for (const sql of ["CREATE VIEW v AS SELECT $1::int AS a", "CREATE MATERIALIZED VIEW v AS SELECT $1::int AS a", "EXPLAIN SELECT $1::int"])
		await assert.rejects(db.exec(sql), /there is no parameter \$1/, sql);
	await assert.rejects(db.exec("SELECT $1::int"), /there is no parameter \$1/);
	await assert.rejects(db.query("SELECT $1::int"), /wrong number of parameters: the statement has 1, and 0 were given/);
	await assert.rejects(db.query("SELECT 1", [2]), /wrong number of parameters/);
	assert.deepEqual(db.problems, []);
});

test("many statements at the same time", async (t) => {
	const db = await openDb(t, { epochMs: 5 });
	await db.exec("CREATE TABLE t (id int PRIMARY KEY, v int)");
	await db.exec("CREATE MATERIALIZED VIEW total AS SELECT count(*) AS n, sum(v) AS s FROM t");
	const workers = Array.from({ length: 10 }, async (_, w) => {
		const own = db.connect();
		for (let i = 0; i < 50; i++) {
			await own.query("INSERT INTO t VALUES ($1, 1)", [w * 1000 + i]);
			if (i % 10 === 9) {
				// What a connection has written it reads back.
				const { rows } = await own.query("SELECT id FROM t WHERE id >= $1 AND id < $2", [w * 1000, (w + 1) * 1000]);
				assert.equal(rows.length, i + 1);
				await own.query(`CREATE MATERIALIZED VIEW m${w}_${i} AS SELECT sum(v) AS s FROM t`);
				await own.query(`DROP MATERIALIZED VIEW m${w}_${i}`);
			}
		}
		await own.close();
	});
	await Promise.all(workers);
	assert.equal(await one(db, "SELECT n, s FROM total"), '["500","500"]');
	assert.deepEqual(db.problems, []);
});
