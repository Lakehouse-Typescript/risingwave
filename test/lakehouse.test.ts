import assert from "node:assert/strict";
import test from "node:test";
import { type SinkChange, SqlState, type ValueOptions } from "../src/index.ts";
import { openDb, until } from "./helpers.ts";

const values = {
	date: "days",
	time: "microseconds",
	timestamp: "microseconds",
	timestamptz: "microseconds",
	numeric: "string",
} satisfies ValueOptions;

test("day counts and microseconds have the same meaning for parameters, nested fields and query results", async (t) => {
	const db = await openDb(t);
	const raw = db.connect({ values });
	t.after(() => raw.close());
	const params = [-1, 86_399_999_999n, -1n, -1n];
	const sql = "SELECT $1::date AS d, $2::time AS tm, $3::timestamp AS ts, $4::timestamptz AS tz";
	assert.deepEqual((await raw.query(sql, params, { rowMode: "array" })).rows, [params]);
	const at = new Date(-1);
	assert.deepEqual((await raw.query(sql, [at, at, at, at])).rows, [{ d: -1, tm: 86_399_999_000n, ts: -1000n, tz: -1000n }]);
	assert.deepEqual((await db.query(sql, params)).rows, [
		{ d: "1969-12-31", tm: "23:59:59.999999", ts: "1969-12-31 23:59:59.999999", tz: new Date(-1) },
	]);
	const events = [{ instant: 9007199254740993n, local_time: -1n, price: "12345678901234567890.1230" }, null];
	const nested = "SELECT $1::struct<instant timestamptz, local_time timestamp, price numeric>[] AS events";
	assert.deepEqual((await raw.query(nested, [events])).rows, [{ events }]);
});

test("temporal conversion checks units, bounds and precision before returning rows", async (t) => {
	const db = await openDb(t, { values });
	const range = { code: SqlState.NumericValueOutOfRange };
	for (const d of [0.5, Infinity, NaN, 1_000_000_000, -1_000_000_000]) await assert.rejects(db.query("SELECT $1::date", [d]), range);
	for (const tm of [-1n, 86_400_000_000n]) await assert.rejects(db.query("SELECT $1::time", [tm]), range);
	for (const type of ["timestamp", "timestamptz"]) {
		const sql = `SELECT $1::${type}`;
		await assert.rejects(db.query(sql, [0]), /cannot use number/);
		for (const ts of [1n << 63n, -(1n << 63n)]) await assert.rejects(db.query(sql, [ts]), range);
	}
	await assert.rejects(db.query("SELECT timestamp '1969-12-31 23:59:59.999999999'"), /sub-microsecond/);
});

test("live totals keep adjacent microsecond keys distinct through updates and deletes", async (t) => {
	const db = await openDb(t, { values });
	await db.exec("CREATE TABLE receipts (id bigint PRIMARY KEY, ts timestamptz, amount numeric)");
	const group = "SELECT ts, count(*) AS n, sum(amount) AS total FROM receipts GROUP BY ts";
	await db.exec(`CREATE MATERIALIZED VIEW totals AS ${group}`);
	const check = async (expected: unknown[]) => {
		const live = (await db.query("SELECT * FROM totals ORDER BY ts")).rows;
		assert.deepEqual(live, (await db.query(`${group} ORDER BY ts`)).rows);
		assert.deepEqual(live, expected);
	};
	const first = 9007199254740992n;
	await db.insert("receipts", [
		{ id: first, ts: 1n, amount: "12345678901234567890.1234" },
		{ id: first + 1n, ts: 2n, amount: null },
		{ id: first + 2n, ts: 1n, amount: "0.0001" },
	]);
	const one = { ts: 1n, n: 2n, total: "12345678901234567890.1235" };
	const two = { ts: 2n, n: 1n, total: null };
	await check([one, two]);
	const changes = db.subscribe("totals", { snapshot: false });
	try {
		await db.query("UPDATE receipts SET amount = $1 WHERE id = $2", ["5.0100", first + 1n]);
		const updated = { ...two, total: "5.0100" };
		await check([one, updated]);
		const batch = await changes.next();
		assert.ok(!batch.done);
		assert.deepEqual(batch.value.changes, [{ op: "update", before: two, row: updated }]);
		await db.query("DELETE FROM receipts WHERE id = $1", [first]);
		await check([{ ts: 1n, n: 1n, total: "0.0001" }, updated]);
	} finally {
		await changes.return();
	}
});

test("native source and sink exchange precise rows independently of the query defaults", async (t) => {
	const row = { id: 9007199254740993n, day: -1, ts: -1n, amount: "12.3400" };
	const changes: SinkChange[] = [];
	const defaults: SinkChange[] = [];
	const db = await openDb(t, {
		sources: {
			warehouse: {
				async *read() {
					yield { rows: [row], offset: "1" };
				},
			},
		},
		sinks: {
			collector: {
				open: () => ({
					write(batch) {
						changes.push(...batch.changes(values));
						defaults.push(...batch.changes());
					},
				}),
			},
		},
	});
	await db.exec("CREATE TABLE events (id bigint PRIMARY KEY, day date, ts timestamptz, amount numeric) WITH (connector = 'warehouse')");
	await db.exec("CREATE SINK archive FROM events WITH (connector = 'collector')");
	await until("source row at the sink", () => changes.length === 1);
	assert.deepEqual(changes, [{ op: "insert", row }]);
	assert.deepEqual(defaults[0]!.row.ts, new Date(-1));
	assert.equal(defaults[0]!.row.day, "1969-12-31");
	const updated = { ...row, ts: 2n, amount: null };
	await db.query("UPDATE events SET ts = $1, amount = NULL WHERE id = $2", [updated.ts, row.id]);
	await db.query("DELETE FROM events WHERE id = $1", [row.id]);
	await until("update and delete at the sink", () => changes.length >= 3);
	assert.deepEqual(changes.slice(1), [
		{ op: "update", row: updated, before: row },
		{ op: "delete", row: updated },
	]);
	assert.deepEqual(db.problems, []);
});
