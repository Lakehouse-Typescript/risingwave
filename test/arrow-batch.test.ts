import assert from "node:assert/strict";
import test from "node:test";
import { field, schema, tableFromArrays, tableFromIPC, tableToIPC } from "arrow-typescript";
import { type ArrowBatch, SqlState } from "../src/index.ts";
import { openDb } from "./helpers.ts";

function batch(names: string[], columns: unknown[][], numRows = columns[0]?.length ?? 0): ArrowBatch {
	return {
		numRows,
		schema: { fields: names.map((name) => ({ name })) },
		getChildAt(index) {
			const values = columns[index];
			return values
				? {
						length: values.length,
						get(i) {
							return values[i];
						},
					}
				: null;
		},
	};
}

test("Arrow binds each vector once, applies defaults and generated columns, and retains signed IDs", async (t) => {
	const db = await openDb(t);
	await db.exec("CREATE TABLE rides (id bigint PRIMARY KEY, n int, dock varchar DEFAULT 'east', twice int AS n * 2)");
	const ids = [-(1n << 63n), 9007199254740992n, 9007199254740993n, (1n << 63n) - 1n];
	const source = batch(["n", "id"], [[1, 2, null, 4], ids]);
	const seen: number[] = [];
	assert.equal(
		await db.insertArrow("rides", {
			...source,
			getChildAt(i) {
				seen.push(i);
				return source.getChildAt(i);
			},
		}),
		4,
	);
	assert.deepEqual(seen, [0, 1]);
	assert.equal(await db.insertArrow("rides", batch(["id", "dock"], [[ids[3]], [null]])), 1);
	assert.deepEqual((await db.query("SELECT * FROM rides ORDER BY id")).rows, [
		{ id: ids[0], n: 1, dock: "east", twice: 2 },
		{ id: ids[1], n: 2, dock: "east", twice: 4 },
		{ id: ids[2], n: null, dock: "east", twice: null },
		{ id: ids[3], n: null, dock: null, twice: null },
	]);
});

test("Arrow applies version precedence to out-of-order changes in a materialized view", async (t) => {
	const db = await openDb(t);
	await db.exec(`CREATE TABLE trips(city varchar, id bigint, fare int, rev int, PRIMARY KEY(city,id)) ON CONFLICT OVERWRITE WITH VERSION COLUMN (rev);
 CREATE MATERIALIZED VIEW totals AS SELECT city, sum(fare) AS total FROM trips GROUP BY city`);
	const id = 9007199254740993n;
	const rows = batch(
		["city", "id", "fare", "rev"],
		[
			["A", "B", "A", "A"],
			[id, id, id, id],
			[10, 35, 30, 20],
			[1, 1, 3, 2],
		],
	);
	assert.equal(await db.insertArrow("trips", rows), 4);
	await db.insertArrow("trips", rows);
	assert.deepEqual((await db.query("SELECT * FROM totals ORDER BY city")).rows, [
		{ city: "A", total: 30n },
		{ city: "B", total: 35n },
	]);
});

test("Arrow checks empty, incomplete and invalid columns before publishing any rows", async (t) => {
	const db = await openDb(t);
	await db.exec("CREATE TABLE rides(id int DEFAULT 12, label varchar)");
	assert.equal(await db.insertArrow("rides", batch(["id"], [[]])), 0);
	for (const source of [
		batch(["id", "id"], [[1], [2]]),
		batch(["id", "label"], [[1, 2], ["A"]]),
		batch(["id"], []),
		batch(["id"], [[1, undefined]]),
		batch(["id"], [[]], -1),
		batch(["id"], [[]], 0.25),
	])
		await assert.rejects(db.insertArrow("rides", source), { code: SqlState.InvalidParameterValue });
	await assert.rejects(db.insertArrow("rides", batch(["unknown"], [[]])), { code: SqlState.UndefinedColumn });
	await assert.rejects(db.insertArrow("rides", batch(["id"], [[1, "bad"]])), { code: SqlState.InvalidTextRepresentation });
	const partial = batch(["id"], [[1, 2]]);
	await assert.rejects(
		db.insertArrow("rides", {
			...partial,
			getChildAt() {
				return {
					length: 2,
					get(i) {
						if (i === 1) throw new Error("interrupted");
						return 3;
					},
				};
			},
		}),
		/interrupted/,
	);
	assert.deepEqual((await db.query("SELECT * FROM rides")).rows, []);
	assert.equal(await db.insertArrow("rides", batch([], [], 2)), 2);
	assert.deepEqual((await db.query("SELECT * FROM rides")).rows, [
		{ id: 12, label: null },
		{ id: 12, label: null },
	]);
});

test("Arrow IPC batches preserve adjacent bigint keys and null stations", async (t) => {
	const db = await openDb(t);
	const ids = [9007199254740992n, 9007199254740993n];
	const trips = tableFromArrays(
		{ station: ["west", null], id: ids },
		schema([field("station", "utf8", true), field("id", "int64", false)]),
	);
	for (const format of ["file", "stream"] as const) {
		const table = `rides_${format}`;
		await db.exec(`CREATE TABLE ${table} (id bigint PRIMARY KEY, station varchar)`);
		const decoded = tableFromIPC(tableToIPC(trips, format));
		for (const batch of decoded.batches) await db.insertArrow(table, batch);
		assert.deepEqual((await db.query(`SELECT * FROM ${table} ORDER BY id`)).rows, [
			{ id: ids[0], station: "west" },
			{ id: ids[1], station: null },
		]);
	}
});
