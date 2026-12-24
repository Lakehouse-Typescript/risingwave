import assert from "node:assert/strict";
import test from "node:test";
import { RisingWave, RisingWaveError, SqlState } from "../src/index.ts";
import { serve } from "../src/server/index.ts";
import { openDb } from "./helpers.ts";

test("the types fit the rows", async (t) => {
	const db = await openDb(t);
	const objects = await db.query<{ a: number }>("SELECT 1 AS a");
	const one: number = objects.rows[0]!.a;
	const arrays = await db.query<[number, string]>("SELECT 1, 'x'", [], { rowMode: "array" });
	const text: string = arrays.rows[0]![1];
	const unknown = await db.query("SELECT 1, 'x'", [], { rowMode: "array" });
	const first: unknown = unknown.rows[0]![0];
	assert.deepEqual([one, text, first], [1, "x", 1]);
	// @ts-expect-error rows of this kind are not arrays
	await db.query<{ a: number }>("SELECT 1 AS a", [], { rowMode: "array" });
	// @ts-expect-error a controller is not a signal
	await assert.rejects(db.query("SELECT 1", [], { signal: new AbortController() }), TypeError);
	await db.exec("CREATE TABLE t (id int, name varchar)");
	await db.insert<{ id: number; name: string }>("t", [{ id: 1 }]);
	// @ts-expect-error there is no such column in the type
	await assert.rejects(db.insert<{ id: number }>("t", [{ idd: 1 }]));
	interface Named {
		id: number;
		name: string;
	}
	const named: Named[] = [{ id: 2, name: "b" }];
	assert.equal(await db.insert("t", named), 1);
	assert.equal(await db.insert<Named>("t", named), 1);
	assert.equal(await db.insert("t", new Set([{ id: 3, name: null }])), 1);
	// @ts-expect-error lists are no rows
	await assert.rejects(db.insert("t", [[4, "d"]]), RisingWaveError);
	// @ts-expect-error one row is not a list
	await assert.rejects(db.insert("t", { id: 4 }), { code: SqlState.InvalidParameterValue, message: /takes a list of rows/ });
});

test("options that do not exist are refused", async (t) => {
	const db = await openDb(t);
	// @ts-expect-error it is dataDir
	await assert.rejects(RisingWave.open({ datadir: "x" }), {
		code: SqlState.InvalidParameterValue,
		message: 'open() has no option "datadir"',
		hint: 'Did you mean "dataDir"?',
	});
	// @ts-expect-error there is no such option
	assert.throws(() => db.connect({ role: "x" }), { hint: "The options are user, database, settings, values, onNotice." });
	// @ts-expect-error there is no such option
	await assert.rejects(serve(db, { prot: 0 }), { message: 'serve() has no option "prot"' });
	// @ts-expect-error there is no such option
	await assert.rejects(db.query("SELECT 1", [], { timeout: 5 }), { message: 'query() has no option "timeout"' });
	// @ts-expect-error there is no such option
	await assert.rejects(db.subscribe("t", { from: 1 }).next(), { message: 'subscribe() has no option "from"' });
});
