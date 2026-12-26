import assert from "node:assert/strict";
import test from "node:test";
import { type ChangeBatch, Decimal, RisingWave, RisingWaveError, SqlState } from "../src/index.ts";
import { openDb, tempDir, until } from "./helpers.ts";

test("values come out as JavaScript values", async (t) => {
	const db = await openDb(t);
	const { rows, columns } =
		await db.query(`SELECT true AS b, 1::smallint AS i2, 2 AS i4, 3::bigint AS i8, 1.50::numeric AS n, 0.5::double precision AS f, 'x' AS s, '\\x01ff'::bytea AS y,
		date '2026-02-03' AS d, time '04:05:06' AS tm, timestamp '2026-02-03 04:05:06.789' AS ts, '2026-02-03 04:05:06.789Z'::timestamptz AS tz, interval '1 month 2 days' AS iv,
		'{"a": [1, 2.5, null, {"b": "c"}]}'::jsonb AS j, ARRAY[1, NULL, 3] AS l, ROW(1, 'z')::struct<a int, b varchar> AS st, MAP {'k': 1} AS m, NULL::int AS nothing`);
	const [r] = rows;
	assert.deepEqual(
		{ ...r, n: String(r!.n), y: [...(r!.y as Uint8Array)] },
		{
			b: true,
			i2: 1,
			i4: 2,
			i8: 3n,
			n: "1.50",
			f: 0.5,
			s: "x",
			y: [1, 255],
			d: "2026-02-03",
			tm: "04:05:06",
			ts: "2026-02-03 04:05:06.789",
			tz: new Date("2026-02-03T04:05:06.789Z"),
			iv: "1 mon 2 days",
			j: { a: [1, 2.5, null, { b: "c" }] },
			l: [1, null, 3],
			st: { a: 1, b: "z" },
			m: new Map([["k", 1]]),
			nothing: null,
		},
	);
	assert.ok(r!.n instanceof Decimal);
	assert.deepEqual(
		columns.slice(0, 5).map((c) => c.type),
		["boolean", "smallint", "integer", "bigint", "numeric"],
	);
});

test("and in, as parameters and as objects", async (t) => {
	const db = await openDb(t);
	await db.exec(
		"CREATE TABLE t (id int PRIMARY KEY, n numeric, b bigint, ts timestamp, tz timestamptz, j jsonb, l varchar[], s struct<a int, b varchar>, y bytea, d varchar DEFAULT 'none', twice int AS id * 2)",
	);
	const at = new Date("2026-02-03T04:05:06.789Z");
	const { rowCount } = await db.query("INSERT INTO t (id, n, b, ts, tz, j, l, s, y) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)", [
		1,
		"12.340",
		9007199254740993n,
		at,
		at,
		{ a: 1 },
		["x", null],
		{ a: 1, b: "q" },
		new Uint8Array([1, 2]),
	]);
	assert.equal(rowCount, 1);
	assert.equal(
		await db.insert("t", [
			{ id: 2, n: new Decimal(5n, 1), j: [1], tz: at },
			{ id: 3, d: undefined },
			{ id: 4, d: null },
		]),
		3,
	);
	const { rows } = await db.query<Record<string, unknown>>("SELECT * FROM t ORDER BY id");
	assert.deepEqual(
		rows.map((r) => [r.id, r.n === null ? null : String(r.n), r.d, r.twice]),
		[
			[1, "12.340", "none", 2],
			[2, "0.5", "none", 4],
			[3, null, "none", 6],
			[4, null, null, 8],
		],
	);
	assert.equal(rows[0]!.b, 9007199254740993n);
	assert.deepEqual(
		[rows[0]!.j, rows[0]!.l, rows[0]!.s, rows[0]!.ts, rows[1]!.j],
		[{ a: 1 }, ["x", null], { a: 1, b: "q" }, "2026-02-03 04:05:06.789", [1]],
	);
	await assert.rejects(db.insert("t", [{ id: 9 }, { nope: 1 }]), { code: SqlState.UndefinedColumn });
	await assert.rejects(db.insert("t", [{ id: "x" }]), { code: SqlState.InvalidTextRepresentation });
	assert.equal((await db.query("SELECT * FROM t WHERE id = 9")).rows.length, 0, "nothing of a failed insert stays");
	const { rows: texts } = await db.query(
		"SELECT $1::varchar[] AS l, $2::struct<a int, b varchar> AS s, $3::vector(2) AS v, $4::vector(2) AS w",
		["{x,NULL}", "(1,q)", "[1,0.5]", [2, 3]],
	);
	assert.deepEqual(texts, [{ l: ["x", null], s: { a: 1, b: "q" }, v: [1, 0.5], w: [2, 3] }]);
	await assert.rejects(db.query("SELECT $1::vector(2)", [[1, 2, 3]]), RisingWaveError);
	await assert.rejects(db.query("SELECT $1::int", []), /the statement has 1, and 0 were given/);
	await assert.rejects(db.query("SELECT 1; SELECT 2"), /one statement/);
});

test("options for 64-bit integers, decimals and times", async (t) => {
	const db = await openDb(t, { values: { int8: "number", numeric: "number", timestamptz: "string" } });
	const { rows } = await db.query("SELECT 5::bigint AS i, 1.25 AS n, '2026-02-03 04:05:06.123456Z'::timestamptz AS t");
	assert.deepEqual(rows, [{ i: 5, n: 1.25, t: "2026-02-03 04:05:06.123456+00:00" }]);
	await assert.rejects(db.query("SELECT 9007199254740993::bigint"), { code: SqlState.NumericValueOutOfRange });
});

test("errors tell what is wrong and where", async (t) => {
	const db = await openDb(t);
	const failure = async (sql: string) => {
		const e = await db.query(sql).then(
			() => assert.fail("no error"),
			(error: unknown) => error,
		);
		assert.ok(e instanceof RisingWaveError);
		return e;
	};
	assert.equal((await failure("SELECT * FROM nope")).code, SqlState.UndefinedTable);
	const syntax = await failure("SELECT 1 +");
	assert.equal(syntax.code, SqlState.SyntaxError);
	assert.match(syntax.message, /LINE 1/);
	assert.equal((await failure("SELECT nope FROM (SELECT 1 AS a)")).code, SqlState.UndefinedColumn);
	assert.equal((await failure("SELECT 1 / 0")).code, SqlState.DivisionByZero);
	assert.equal((await failure(`SELECT ${"(".repeat(20_000)}1${")".repeat(20_000)}`)).code, SqlState.StatementTooComplex);
	assert.equal((await failure(`SELECT 1${" + 1".repeat(100_000)}`)).code, SqlState.StatementTooComplex);
	assert.equal((await failure(`SELECT NULL::int${"[]".repeat(50_000)}`)).code, SqlState.StatementTooComplex);
	assert.equal((await failure("SELECT 'x'::int")).code, SqlState.InvalidTextRepresentation);
	assert.deepEqual((await db.query("SELECT 1 AS a")).rows, [{ a: 1 }], "the connection goes on");
});

test("a subscription gives the rows and then every change", async (t) => {
	const db = await openDb(t, { epochMs: 5 });
	await db.exec(
		"CREATE TABLE t (id int PRIMARY KEY, g int); CREATE MATERIALIZED VIEW m AS SELECT g, count(*) AS n FROM t GROUP BY g; INSERT INTO t VALUES (1, 1), (2, 1), (3, 2)",
	);
	const seen: ChangeBatch<{ g: number; n: bigint }>[] = [];
	const state = new Map<number, bigint>();
	const stop = new AbortController();
	const reader = (async () => {
		for await (const batch of db.subscribe<{ g: number; n: bigint }>("m", { signal: stop.signal })) {
			seen.push(batch);
			for (const c of batch.changes) {
				if (c.op === "delete") {
					assert.equal(state.get(c.row.g), c.row.n);
					state.delete(c.row.g);
				} else {
					if (c.op === "update") assert.equal(state.get(c.before.g), c.before.n);
					state.set(c.row.g, c.row.n);
				}
			}
		}
	})();
	const text = () =>
		[...state]
			.sort()
			.map(([g, n]) => `${g}:${n}`)
			.join(" ");
	await until("the rows", () => text() === "1:2 2:1");
	assert.equal(seen[0]!.snapshot, true);
	await db.exec("INSERT INTO t VALUES (4, 3); UPDATE t SET g = 1 WHERE id = 3");
	await until("the changes", () => text() === "1:3 3:1");
	for (let i = 0; i < 50; i++) await db.exec(`INSERT INTO t VALUES (${100 + i}, ${i % 4})`);
	await until("many changes", () => text() === "0:13 1:16 2:12 3:13");
	stop.abort();
	await assert.rejects(reader, { name: "AbortError" });
	await db.exec("DROP MATERIALIZED VIEW m");
	await assert.rejects(db.subscribe("m").next(), { code: SqlState.UndefinedTable });
});

test("a subscription ends when its relation is dropped", async (t) => {
	const db = await openDb(t, { epochMs: 5 });
	await db.exec("CREATE TABLE t (id int)");
	const all = (async () => {
		const out = [];
		for await (const b of db.subscribe("t", { snapshot: false })) out.push(b);
		return out;
	})();
	await new Promise((r) => setTimeout(r, 20));
	await db.exec("DROP TABLE t");
	assert.deepEqual(await all, []);
});

test("a subscription counts from the call, and can be left before its loop starts", async (t) => {
	const db = await openDb(t, { epochMs: 5 });
	await db.exec("CREATE TABLE t (id int PRIMARY KEY)");
	const early = db.subscribe<{ id: number }>("t", { snapshot: false });
	await db.query("INSERT INTO t VALUES (1)");
	assert.deepEqual((await early.next()).value!.changes, [{ op: "insert", row: { id: 1 } }]);
	await early.return();
	assert.equal((await early.next()).done, true);
	const unread = db.subscribe("t");
	await unread.return();
	assert.equal(db.engine.watches.size, 0);
	const stop = new AbortController();
	const aborted = db.subscribe("t", { signal: stop.signal });
	stop.abort();
	await assert.rejects(aborted.next(), { name: "AbortError" });
	assert.equal(db.engine.watches.size, 0);
});

test("a statement stops when its signal is aborted", async (t) => {
	const db = await openDb(t);
	const from = performance.now();
	await assert.rejects(
		db.query("SELECT count(*) FROM generate_series(1, 100000) a, generate_series(1, 100000) b", [], { signal: AbortSignal.timeout(100) }),
		{ name: "TimeoutError" },
	);
	assert.ok(performance.now() - from < 2000);
	await assert.rejects(db.query("SELECT 1", [], { signal: AbortSignal.abort() }), { name: "AbortError" });
	assert.equal((await db.query("SELECT 1 AS a")).rows.length, 1);
	const controller = new AbortController();
	await assert.rejects(db.query("SELECT 1", [], { signal: controller as unknown as AbortSignal }), TypeError);
	assert.equal((await db.query("SELECT 1 AS a")).rows.length, 1);
});

test("rows of a large result come one by one", async (t) => {
	const db = await openDb(t);
	let n = 0;
	for await (const row of db.stream<{ x: number }>("SELECT x FROM generate_series(1, 1000000) AS s(x)")) {
		assert.equal(row.x, ++n);
		if (n === 1000) break;
	}
	assert.equal(n, 1000);
	assert.equal((await db.query("SELECT 1 AS a")).rows.length, 1, "the connection is free again");
});

test("other statements run while a stream is read", async (t) => {
	const db = await openDb(t);
	await db.exec("CREATE TABLE t (id int PRIMARY KEY); INSERT INTO t SELECT x FROM generate_series(1, 5000) AS s(x)");
	const stream = db.stream<{ id: number }>("SELECT id FROM t");
	const ids = new Set<number>();
	for await (const { id } of stream) {
		if (id % 1000 === 0) await db.query("DELETE FROM t WHERE id = $1", [id === 5000 ? 1 : id + 1]);
		ids.add(id);
	}
	assert.equal(ids.size, 5000, "the rows are those of the start");
	assert.deepEqual((await db.query("SELECT count(*)::int AS n FROM t")).rows, [{ n: 4995 }]);

	const stop = new AbortController();
	const read = async () => {
		for await (const { x } of db.stream<{ x: number }>("SELECT x FROM generate_series(1, 100000) AS s(x)", [], { signal: stop.signal }))
			if (x === 10) stop.abort();
	};
	await assert.rejects(read(), { name: "AbortError" });
	await assert.rejects(db.stream("SELECT * FROM nope").next(), { code: SqlState.UndefinedTable });
	const changed = [];
	for await (const row of db.stream("DELETE FROM t WHERE id = 10 RETURNING id")) changed.push(row);
	assert.deepEqual(changed, [{ id: 10 }]);

	const other = db.connect();
	const cut = other.stream("SELECT x FROM generate_series(1, 100000) AS s(x)");
	await cut.next();
	await other.close();
	await assert.rejects(
		async () => {
			for await (const _ of cut);
		},
		{ code: SqlState.Closed },
	);
});

test("rows as arrays keep columns with the same name apart", async (t) => {
	const db = await openDb(t);
	const { rows, columns } = await db.query<[number, string]>("SELECT 1 AS x, 'a' AS x", [], { rowMode: "array" });
	assert.deepEqual(rows, [[1, "a"]]);
	assert.deepEqual(
		columns.map((c) => c.name),
		["x", "x"],
	);
	const streamed = [];
	for await (const [a, b] of db.stream<[number, null]>("SELECT 1, NULL", [], { rowMode: "array" })) streamed.push(a, b);
	assert.deepEqual(streamed, [1, null]);
});

test("a callback that fails does no harm", async (t) => {
	const warnings: string[] = [];
	const listen = (w: Error) => warnings.push(w.message);
	process.on("warning", listen);
	t.after(() => process.off("warning", listen));
	const fail = () => {
		throw new Error("from the callback");
	};
	const db = await openDb(t, { onNotice: fail, onProblem: fail, functions: { f: () => fail() } });
	await db.exec("CREATE TABLE IF NOT EXISTS t (id int); CREATE TABLE IF NOT EXISTS t (id int)");
	await db.exec("CREATE FUNCTION f(int) RETURNS int LANGUAGE typescript AS 'f'; CREATE MATERIALIZED VIEW m AS SELECT f(id) AS x FROM t");
	await db.query("INSERT INTO t VALUES (1)");
	assert.deepEqual((await db.query("SELECT * FROM m")).rows, [{ x: null }]);
	assert.equal(db.problems.length, 1);
	await until("the warnings", () => warnings.filter((w) => w === "from the callback").length >= 2);
});

test("connections have settings and users of their own", async (t) => {
	const db = await openDb(t);
	await db.exec("CREATE USER ada; CREATE TABLE t (id int)");
	const ada = db.connect({ user: "ada" });
	await assert.rejects(ada.query("SELECT * FROM t"), { code: SqlState.InsufficientPrivilege });
	await db.exec("GRANT SELECT ON t TO ada");
	assert.deepEqual((await ada.query("SELECT * FROM t")).rows, []);
	await ada.exec("SET timezone = 'Asia/Tokyo'");
	assert.notDeepEqual((await db.query("SHOW timezone")).rows, (await ada.query("SHOW timezone")).rows);
	await ada.close();
	await assert.rejects(ada.query("SELECT 1"), /closed/);
	assert.throws(() => db.connect({ user: "nobody" }), { code: SqlState.InvalidAuthorization });
});

test("functions of the program", async (t) => {
	const db = await openDb(t, {
		functions: {
			slug: (s: string) => s.toLowerCase().replaceAll(" ", "-"),
			words: function* (s: string) {
				yield* s.split(" ");
			},
			longest: { createState: () => "", accumulate: (state: string, s: string) => (s.length > state.length ? s : state) },
		},
	});
	await db.exec(`CREATE FUNCTION slug(varchar) RETURNS varchar LANGUAGE typescript AS 'slug';
		CREATE FUNCTION words(varchar) RETURNS TABLE (word varchar) LANGUAGE typescript AS 'words';
		CREATE AGGREGATE longest(varchar) RETURNS varchar LANGUAGE typescript AS 'longest';
		CREATE TABLE t (s varchar); INSERT INTO t VALUES ('Big Data'), ('Streams')`);
	assert.deepEqual((await db.query("SELECT slug(s) AS x FROM t ORDER BY 1")).rows, [{ x: "big-data" }, { x: "streams" }]);
	assert.deepEqual((await db.query("SELECT word FROM words('a b') AS w(word)")).rows, [{ word: "a" }, { word: "b" }]);
	await db.exec("CREATE MATERIALIZED VIEW m AS SELECT longest(s) AS l FROM t");
	await db.exec("DELETE FROM t WHERE s = 'Big Data'");
	assert.deepEqual((await db.query("SELECT * FROM m")).rows, [{ l: "Streams" }]);
	await assert.rejects(db.exec("CREATE FUNCTION f(int) RETURNS int LANGUAGE javascript AS 'return 1'"), /javascript/i);
});

test("a database that is closed says so", async () => {
	const db = await RisingWave.open();
	const work = db.query("SELECT 1 AS a");
	await db.close();
	assert.deepEqual((await work).rows, [{ a: 1 }]);
	await assert.rejects(db.query("SELECT 1"), { code: SqlState.Closed });
	await db.close();
});

test("closing a database closes its connections, too", async (t) => {
	const dataDir = await tempDir(t);
	const db = await RisingWave.open({ dataDir });
	const other = db.connect();
	await db.exec("CREATE TABLE t (id int)");
	const following = db.subscribe("t", { snapshot: false });
	await Promise.all([db.close(), db.close()]);
	await assert.rejects(other.query("SELECT 1"), { code: SqlState.Closed });
	await assert.rejects(other.exec("CREATE TABLE u (id int)"), { code: SqlState.Closed });
	assert.throws(() => db.connect(), { code: SqlState.Closed });
	assert.equal((await following.next()).done, true);
	await other.close();
});

test("a database that cannot open lets go of its directory", async (t) => {
	const dataDir = await tempDir(t);
	await assert.rejects(RisingWave.open({ dataDir, settings: { timezone: "Mars/Phobos" } }), { code: SqlState.InvalidParameterValue });
	await assert.rejects(RisingWave.open({ dataDir, epochMs: 0 }), { code: SqlState.InvalidParameterValue });
	const db = await RisingWave.open({ dataDir });
	await db.close();
});

test("watermark counters distinguish late and null rows and reset on reopen", async (t) => {
	const dataDir = await tempDir(t);
	const counters = "SELECT late_rows, null_rows FROM rw_catalog.rw_watermark_metrics WHERE job_name = 'events'";
	const reports: string[] = [];
	let db = await RisingWave.open({ dataDir, onProblem: (p) => reports.push(p.message) });
	t.after(async () => db.close());
	await db.exec("CREATE TABLE events (id int, at timestamp, WATERMARK FOR at AS at - interval '5 seconds') APPEND ONLY");
	await db.query("INSERT INTO events VALUES (1, '2024-01-01 00:00:26'), (2, '2024-01-01 00:00:05')");
	assert.deepEqual((await db.query(counters)).rows, [{ late_rows: 0n, null_rows: 0n }]);
	await db.query("INSERT INTO events VALUES (3, '2024-01-01 00:00:21'), (4, '2024-01-01 00:00:20'), (5, NULL)");
	assert.deepEqual((await db.query("SELECT id FROM events ORDER BY id")).rows, [{ id: 1 }, { id: 2 }, { id: 3 }]);
	assert.deepEqual((await db.query(counters)).rows, [{ late_rows: 1n, null_rows: 1n }]);
	await db.query("INSERT INTO events VALUES (7, '2024-01-01 00:00:19'), (8, '2024-01-01 00:00:20')");
	assert.deepEqual(
		db.problems.map(({ message, count }) => [message, count]),
		[
			["row dropped before the watermark", 3],
			["row dropped with a null watermark column", 1],
		],
	);
	assert.deepEqual(
		reports,
		db.problems.map((p) => p.message),
	);
	await db.close();
	db = await RisingWave.open({ dataDir });
	assert.deepEqual((await db.query(counters)).rows, [{ late_rows: 0n, null_rows: 0n }]);
	await db.query("INSERT INTO events VALUES (6, '2024-01-01 00:00:20')");
	assert.deepEqual((await db.query(counters)).rows, [{ late_rows: 1n, null_rows: 0n }]);
});
