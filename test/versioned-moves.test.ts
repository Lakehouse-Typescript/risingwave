import assert from "node:assert/strict";
import test from "node:test";
import type { SourceConnector } from "../src/index.ts";
import { openDb, rowsOf, tempDir } from "./helpers.ts";

const row = (id: number, ver: number, sub = 0) => ({ id, ver, sub });

async function run(t: test.TestContext, conflict: string, changes: unknown[], wanted: string[]) {
	const dataDir = await tempDir(t);
	const messages = changes.map((change) => ({ value: JSON.stringify(change) }));
	const starts: number[] = [];
	const queue: SourceConnector = {
		formats: { canal: ["json"] },
		catchesUp: true,
		async *read({ offsets }) {
			const start = Number(offsets.get("0") ?? 0);
			starts.push(start);
			if (start < messages.length) yield { messages: messages.slice(start), offset: String(messages.length) };
			yield { current: true };
		},
	};
	for (const create of [true, false]) {
		const db = await openDb(t, { dataDir, sources: { queue } });
		if (create) {
			await db.exec(`CREATE TABLE orders (id int PRIMARY KEY, ver int, sub int) ON CONFLICT ${conflict}
				WITH (connector = 'queue') FORMAT CANAL ENCODE JSON;
				CREATE MATERIALIZED VIEW amounts AS SELECT id, ver, sub FROM orders`);
		}
		await db.exec("FLUSH");
		assert.deepEqual(db.problems, []);
		assert.deepEqual(await rowsOf(db, "SELECT * FROM orders"), wanted);
		assert.deepEqual(await rowsOf(db, "SELECT * FROM amounts"), wanted);
		await db.close();
	}
	assert.deepEqual(starts, [0, messages.length]);
}

const versioned = "OVERWRITE WITH VERSION COLUMN (ver, sub)";
const insert = (...data: ReturnType<typeof row>[]) => ({ isDdl: false, type: "INSERT", data });
const update = (ids: number[], ...data: ReturnType<typeof row>[]) => ({
	isDdl: false,
	type: "UPDATE",
	old: ids.map((id) => ({ id })),
	data,
});

test("key moves see prior messages in a batch and preserve newer versions at either key", async (t) => {
	await run(
		t,
		versioned,
		[
			insert(row(1, 10, 2), row(3, 7), row(4, 20)),
			update([1], row(2, 10, 1)),
			update([3], row(4, 8)),
			update([3], row(5, 8)),
			update([5], row(6, 7)),
			insert(row(7, 1)),
		],
		["[1,10,2]", "[4,20,0]", "[5,8,0]", "[7,1,0]"],
	);
});

test("a stale member preserves both rows of a Canal swap and a newer swap succeeds", async (t) => {
	await run(
		t,
		versioned,
		[insert(row(1, 10), row(2, 5), row(3, 3), row(4, 2)), update([1, 2], row(2, 11), row(1, 9)), update([3, 4], row(4, 4), row(3, 5))],
		["[1,10,0]", "[2,5,0]", "[3,5,0]", "[4,4,0]"],
	);
});

test("DO NOTHING preserves the source when a move conflicts with an occupied destination", async (t) => {
	await run(
		t,
		"DO NOTHING",
		[insert(row(1, 1), row(2, 2), row(3, 3)), update([1], row(2, 4)), update([3], row(4, 5))],
		["[1,1,0]", "[2,2,0]", "[4,5,0]"],
	);
});
