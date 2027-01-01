import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { appendFile, mkdir, readdir, readFile, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { gzipSync } from "node:zlib";
import { KafkaClient } from "kafka-platform/client";
import { RisingWave, type SinkBatch, type SinkChange, type SourceBatch, type SourceConnector, SqlState } from "../src/index.ts";
import { openDb, rowsOf, tempDir, until } from "./helpers.ts";

const count = async (db: RisingWave, from: string) =>
	Number((await db.query<{ n: bigint }>(`SELECT count(*) AS n FROM ${from}`)).rows[0]!.n);

/** A list of numbers that can be read from any position. */
function numbers(length: () => number): SourceConnector & { starts: (string | undefined)[] } {
	const starts: (string | undefined)[] = [];
	return {
		starts,
		async *read({ offsets, signal }): AsyncGenerator<SourceBatch> {
			let next = Number(offsets.get("0") ?? 0);
			starts.push(offsets.get("0"));
			while (!signal.aborted) {
				const to = Math.min(next + 7, length());
				if (to > next) {
					yield {
						rows: Array.from({ length: to - next }, (_, i) => ({ id: next + i, half: (next + i) / 2, ignored: true })),
						offset: String(to),
					};
					next = to;
				} else await new Promise((r) => setTimeout(r, 5));
			}
		},
	};
}

test("a source of the program goes on where the last checkpoint ended", async (t) => {
	const dataDir = await tempDir(t);
	let length = 50;
	const source = numbers(() => length);
	const open = () => RisingWave.open({ dataDir, epochMs: 10, sources: { numbers: source } });
	const db = await open();
	await db.exec("CREATE SOURCE s (id int, half double precision) WITH (connector = 'numbers')");
	await db.exec("CREATE MATERIALIZED VIEW m AS SELECT count(*) AS n, sum(id) AS s, sum(half) AS h, count(DISTINCT id) AS d FROM s");
	await until("50 rows", async () => (await rowsOf(db, "SELECT * FROM m"))[0] === '["50","1225",612.5,"50"]');
	await db.close();
	for (let round = 0; round < 3; round++) {
		length += 50;
		const again = await open();
		const sum = (length * (length - 1)) / 2;
		await until(
			`${length} rows`,
			async () => (await rowsOf(again, "SELECT * FROM m"))[0] === JSON.stringify([String(length), String(sum), sum / 2, String(length)]),
		);
		assert.deepEqual(again.problems, []);
		await again.close();
	}
	assert.deepEqual(source.starts, [undefined, "50", "100", "150"]);
});

test("a source that fails is tried again from the last offset", async (t) => {
	let failures = 0;
	const inner = numbers(() => 30);
	const flaky: SourceConnector = {
		async *read(config) {
			let n = 0;
			for await (const batch of inner.read(config)) {
				yield batch;
				if (++n === 2 && failures++ < 2) throw new Error("the wire is cut");
			}
		},
	};
	const seen: string[] = [];
	const db = await openDb(t, { sources: { flaky }, onProblem: (p) => seen.push(p.message), epochMs: 10 });
	await db.exec("CREATE TABLE s (id int PRIMARY KEY) WITH (connector = 'flaky')");
	await until("30 rows", async () => (await count(db, "s")) === 30);
	assert.equal(failures >= 2, true);
	assert.match(seen[0]!, /the wire is cut/);
});

/** Collects what a sink gets, and fails when it is told to. */
function collector() {
	const batches: { epoch: bigint; changes: SinkChange[] }[] = [];
	const state = { fail: 0, closed: 0 };
	return {
		batches,
		state,
		connector: {
			open: () => ({
				write(batch: SinkBatch) {
					if (state.fail > 0) {
						state.fail--;
						throw new Error("the other side is down");
					}
					batches.push({ epoch: batch.epoch, changes: batch.changes() });
				},
				close() {
					state.closed++;
				},
			}),
		},
	};
}

test("a sink of the program gets every change in order, also after failures and restarts", async (t) => {
	const dataDir = await tempDir(t);
	const sink = collector();
	const open = () => RisingWave.open({ dataDir, epochMs: 10, sinks: { collector: sink.connector } });
	let db = await open();
	await db.exec("CREATE TABLE t (id int PRIMARY KEY, v varchar); INSERT INTO t VALUES (1, 'a')");
	await db.exec("CREATE SINK s FROM t WITH (connector = 'collector')");
	sink.state.fail = 2;
	await db.exec("INSERT INTO t VALUES (2, 'b')");
	await db.exec("UPDATE t SET v = 'c' WHERE id = 1");
	await db.exec("DELETE FROM t WHERE id = 2");
	const model = new Map<unknown, unknown>();
	const settled = () => {
		model.clear();
		for (const b of sink.batches) {
			for (const c of b.changes) {
				if (c.op === "delete") {
					assert.equal(model.get(c.row.id), c.row.v, "a delete tells the row that was there");
					model.delete(c.row.id);
				} else {
					if (c.op === "update") assert.equal(model.get(c.row.id), c.before!.v);
					else assert.equal(model.has(c.row.id), false);
					model.set(c.row.id, c.row.v);
				}
			}
		}
		return JSON.stringify([...model].sort());
	};
	await until("the first changes", () => settled() === '[[1,"c"]]');
	await db.close();
	assert.equal(sink.state.closed >= 1, true);
	db = await open();
	await db.exec("INSERT INTO t VALUES (3, 'd')");
	await until("the change after the restart", () => settled() === '[[1,"c"],[3,"d"]]');
	const epochs = sink.batches.map((b) => b.epoch);
	assert.deepEqual(
		epochs,
		[...epochs].sort((a, b) => (a < b ? -1 : 1)),
	);
	assert.equal(new Set(epochs).size, epochs.length);
	await db.close();
});

test("changes that a sink has not taken are kept over a restart", async (t) => {
	const dataDir = await tempDir(t);
	const sink = collector();
	sink.state.fail = 1_000_000;
	const open = () => RisingWave.open({ dataDir, epochMs: 10, sinks: { collector: sink.connector } });
	const db = await open();
	await db.exec("CREATE TABLE t (id int PRIMARY KEY); CREATE SINK s FROM t WITH (connector = 'collector')");
	await db.exec("INSERT INTO t VALUES (1), (2)");
	await db.close();
	assert.deepEqual(sink.batches, []);
	sink.state.fail = 0;
	const again = await open();
	await until("the rows", () => sink.batches.flatMap((b) => b.changes).length === 2);
	await again.close();
});

test("closing does not wait for connectors that never end", async (t) => {
	const never = new Promise<void>(() => {});
	const problems: string[] = [];
	const db = await RisingWave.open({
		epochMs: 5,
		onProblem: (p) => problems.push(p.message),
		sources: {
			deaf: {
				async *read() {
					yield { rows: [{ id: 1 }], offset: "1" };
					await never;
				},
			},
			broken: {
				// biome-ignore lint/correctness/useYield: it fails before it has any rows
				async *read() {
					throw undefined;
				},
			},
		},
		sinks: {
			stuck: { open: () => ({ write: () => {}, close: () => never }) },
			angry: {
				open: () => ({
					write: () => {},
					close: () => Promise.reject(new Error("cannot close")),
				}),
			},
		},
	});
	t.after(() => db.close());
	await db.exec("CREATE TABLE a (id int) WITH (connector = 'deaf'); CREATE TABLE b (id int) WITH (connector = 'broken')");
	await db.exec("CREATE SINK s1 FROM a WITH (connector = 'stuck'); CREATE SINK s2 FROM a WITH (connector = 'angry')");
	await until("the row", async () => (await count(db, "a")) === 1);
	await until("the failure", () => problems.some((p) => p.includes("undefined")));
	const from = performance.now();
	await db.close();
	assert.ok(performance.now() - from < 4000, `${performance.now() - from} ms`);
	assert.ok(problems.some((p) => p.includes("cannot close")));
});

test("files are read as they come", async (t) => {
	const dir = await tempDir(t);
	const dataDir = await tempDir(t);
	await mkdir(join(dir, "in", "deep"), { recursive: true });
	await writeFile(join(dir, "in", "a.csv"), 'id,v\n1,"x, y"\n2,\n');
	await writeFile(join(dir, "in", "deep", "b.csv"), "v,id\nz,3\n");
	await writeFile(join(dir, "in", "c.csv.gz"), gzipSync("id,v\n4,packed\n"));
	await writeFile(join(dir, "in", "skip.txt"), "id,v\n9,no\n");
	const open = () => RisingWave.open({ dataDir, files: dir, epochMs: 10 });
	const db = await open();
	await db.exec(
		`CREATE TABLE f (id int, v varchar) INCLUDE file AS name WITH (connector = 'posix_fs', posix_fs.root = 'in', match_pattern = '**.{csv,csv.gz}', refresh.interval.sec = 1) FORMAT PLAIN ENCODE CSV (without_header = 'false')`,
	);
	await until("4 rows", async () => (await count(db, "f")) === 4);
	assert.deepEqual(await rowsOf(db, "SELECT id, v, name FROM f"), [
		'[1,"x, y","a.csv"]',
		'[2,null,"a.csv"]',
		'[3,"z","deep/b.csv"]',
		'[4,"packed","c.csv.gz"]',
	]);
	await appendFile(join(dir, "in", "a.csv"), "5,late\n");
	await until("the new line", async () => (await count(db, "f")) === 5);
	await db.close();
	await appendFile(join(dir, "in", "a.csv"), "6,later\n");
	const again = await open();
	await until("the line written while closed", async () => (await count(again, "f")) === 6);
	assert.equal(await count(again, "f WHERE id < 5"), 4);
	await again.close();
});

test("gzip resumes at a decompressed offset past the compressed file size", async (t) => {
	const files = await tempDir(t);
	const dataDir = await tempDir(t);
	const lines = Array.from({ length: 3000 }, (_, id) => `{"id":${id},"price":24}\n`);
	const bytes = gzipSync(lines.join(""));
	assert.ok(bytes.length < lines.slice(0, 1024).join("").length);
	await writeFile(join(files, "orders.json.gz"), bytes);
	const open = () => openDb(t, { files, dataDir, epochMs: 10 });
	const first = await open();
	await first.exec(
		`CREATE TABLE orders (id int, price int) WITH (connector = 'posix_fs', posix_fs.root = '.', source_rate_limit = 128) FORMAT PLAIN ENCODE JSON`,
	);
	await until("the first page", async () => (await count(first, "orders")) === 1024);
	await first.exec("ALTER TABLE orders SET source_rate_limit = default");
	await first.close();
	const second = await open();
	await until("all pages", async () => (await count(second, "orders")) === lines.length);
	const totals = "SELECT count(*), count(DISTINCT id) AS ids, sum(price) AS total FROM orders";
	assert.deepEqual(await rowsOf(second, totals), ['["3000","3000","72000"]']);
	await second.close();
	await appendFile(join(files, "orders.json.gz"), gzipSync('{"id":3000,"price":12}\n'));
	const third = await open();
	await until("the appended gzip member", async () => (await count(third, "orders")) === 3001);
	assert.deepEqual(await rowsOf(third, totals), ['["3001","3001","72012"]']);
	assert.deepEqual(third.problems, []);
});

test("a line of a file is read when it is complete", async (t) => {
	const dir = await tempDir(t);
	const db = await openDb(t, { files: dir, epochMs: 10 });
	const [csv, json] = [join(dir, "a.csv"), join(dir, "a.jsonl")];
	const longAgo = new Date(Date.now() - 60_000);
	const settle = (path: string) => utimes(path, longAgo, longAgo);
	await writeFile(csv, "id,v\n1,a\n2,b");
	await settle(csv);
	await writeFile(json, '{"id":1}\n');
	const create = (name: string, format: string) =>
		`CREATE TABLE ${name} (id int, v varchar) WITH (connector = 'posix_fs', posix_fs.root = '.', match_pattern = '*.${name}', refresh.interval.sec = 1) FORMAT PLAIN ENCODE ${format}`;
	await db.exec(create("csv", "CSV (without_header = 'false')"));
	await db.exec(create("jsonl", "JSON"));
	// An old file is complete, also without a line break.
	await until("both lines", async () => (await count(db, "csv")) === 2);
	// The line break of the last line comes later, and then a part of a line.
	await appendFile(csv, "\n3,ccc");
	await appendFile(json, '{"id":2}\n{"id":3,"v"');
	await until("the second line", async () => (await count(db, "jsonl")) === 2);
	await pause(1200);
	assert.equal(await count(db, "csv"), 2);
	await appendFile(csv, "ddd\r\n4,e\n");
	await appendFile(json, ':"x"}\n');
	await until("all lines", async () => (await count(db, "csv")) === 4 && (await count(db, "jsonl")) === 3);
	assert.deepEqual(await rowsOf(db, "SELECT * FROM csv WHERE id > 2"), ['[3,"cccddd"]', '[4,"e"]']);
	assert.deepEqual(await rowsOf(db, "SELECT * FROM jsonl WHERE id > 2"), ['[3,"x"]']);
	assert.equal(db.problems.length, 0);
	// A writer that was silent for long.
	await appendFile(csv, "5,f");
	await settle(csv);
	await until("the part", async () => (await count(db, "csv")) === 5);
	await appendFile(csv, "g\n");
	await until("the whole line", async () => (await count(db, "csv")) === 6);
	assert.match(db.problems[0]!.message, /a\.csv: the line at byte 27 was read before it was complete/);
});

test("SQL reaches only the files it may use", async (t) => {
	const dir = await tempDir(t);
	const outside = await tempDir(t);
	await writeFile(join(outside, "secret.csv"), "1\n");
	await symlink(outside, join(dir, "link"));
	const create = (root: string) =>
		`CREATE TABLE f${Math.random().toString(36).slice(2)} (id int) WITH (connector = 'posix_fs', posix_fs.root = '${root}') FORMAT PLAIN ENCODE CSV (without_header = 'true')`;
	const off = await openDb(t);
	await assert.rejects(off.exec(create(dir)), { code: SqlState.InsufficientPrivilege });
	const db = await openDb(t, { files: dir });
	for (const root of [outside, "..", `${dir}/../x`, "link", "/"]) await assert.rejects(db.exec(create(root)), `${root} is refused`);
	await db.exec("CREATE TABLE t (id int)");
	await assert.rejects(
		db.exec(
			`CREATE SINK s FROM t WITH (connector = 'fs', fs.path = '${outside}/out', type = 'append-only', force_append_only = 'true') FORMAT PLAIN ENCODE JSON (force_append_only = 'true')`,
		),
	);
	assert.deepEqual(await readdir(outside), ["secret.csv"]);
});

test("a sink writes files", async (t) => {
	const dir = await tempDir(t);
	const db = await openDb(t, { files: dir, epochMs: 10 });
	await db.exec("CREATE TABLE t (id int, v varchar)");
	await db.exec(
		"CREATE SINK s FROM t WITH (connector = 'fs', fs.path = 'out', type = 'append-only') FORMAT PLAIN ENCODE JSON (force_append_only = 'true')",
	);
	await db.exec("INSERT INTO t VALUES (1, 'a'), (2, NULL)");
	await db.exec("INSERT INTO t VALUES (3, 'c')");
	const read = async () => {
		// A file that is not whole yet has another ending.
		const names = (await readdir(join(dir, "out"))).filter((f) => f.endsWith(".json"));
		return (await Promise.all(names.sort().map((f) => readFile(join(dir, "out", f), "utf8")))).join("");
	};
	await until("3 lines", async () => (await read()).split("\n").length === 4);
	assert.deepEqual(
		(await read())
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l)),
		[
			{ id: 1, v: "a" },
			{ id: 2, v: null },
			{ id: 3, v: "c" },
		],
	);
});

/** Starts a Kafka broker in a process of its own, which can be ended at any time. */
async function startBroker(t: TestContext): Promise<string> {
	const p = fork(new URL("./kafka-broker.ts", import.meta.url), { stdio: ["ignore", "ignore", "inherit", "ipc"] });
	t.after(() => p.kill("SIGKILL"));
	return new Promise((resolve, reject) => {
		p.once("message", (address) => resolve(address as string));
		p.once("exit", (code) => reject(new Error(`the broker ended with ${code}`)));
	});
}

test("malformed Kafka UPSERT values leave the row and its aggregate intact across a restart", async (t) => {
	const brokers = await startBroker(t);
	const client = new KafkaClient({ brokers: [brokers] });
	t.after(() => client.disconnect());
	const topic = "orders";
	await client.admin.topics.createTopics({ topics: [{ name: topic, numPartitions: 1, replicationFactor: 1 }] });
	const send = (key: string, value: string | null) =>
		client.send({ topic, messages: [{ key: Buffer.from(key), value: value === null ? null : Buffer.from(value) }] });
	const dataDir = await tempDir(t);
	const open = () => openDb(t, { dataDir, epochMs: 20 });
	const db = await open();
	await db.exec(`CREATE TABLE orders (amount int, PRIMARY KEY (k)) INCLUDE KEY AS k
		WITH (connector = 'kafka', topic = '${topic}', properties.bootstrap.server = '${brokers}', scan.startup.mode = 'earliest')
		FORMAT UPSERT ENCODE JSON;
		CREATE MATERIALIZED VIEW totals AS SELECT sum(amount) AS total FROM orders`);
	await send("A", '{"amount":1150}');
	await send("B", '{"amount":50}');
	const total = async (d: RisingWave) => (await d.query<{ total: bigint }>("SELECT total FROM totals")).rows[0]?.total;
	await until("both orders", async () => (await total(db)) === 1200n);
	await send("A", "42");
	await send("A", "null");
	await send("C", '{"amount":0}');
	await until("the following order", async () => (await count(db, "orders")) === 3);
	assert.equal(await total(db), 1200n);
	assert.equal(db.problems[0]?.count, 2);
	assert.match(db.problems[0]!.message, /JSON object/);
	await db.close();
	const again = await open();
	assert.equal(await total(again), 1200n);
	assert.deepEqual(await rowsOf(again, "SELECT amount FROM orders"), ["[0]", "[1150]", "[50]"]);
	await send("A", null);
	await send("C", "");
	await until("both tombstones", async () => (await count(again, "orders")) === 1);
	assert.equal(await total(again), 50n);
	assert.deepEqual(again.problems, []);
});

test("Kafka in and out", async (t) => {
	const brokers = await startBroker(t);
	const client = new KafkaClient({ brokers: [brokers] });
	t.after(() => client.disconnect());
	await client.admin.topics.createTopics({
		topics: [
			{ name: "orders", numPartitions: 3, replicationFactor: 1 },
			{ name: "totals", numPartitions: 1, replicationFactor: 1 },
		],
	});
	const send = (from: number, to: number) =>
		client.send({
			topic: "orders",
			messages: Array.from({ length: to - from }, (_, i) => ({
				key: Buffer.from(String(from + i)),
				value: Buffer.from(JSON.stringify({ id: from + i, customer: `c${(from + i) % 5}`, amount: (from + i) / 4 })),
			})),
		});
	await send(0, 100);
	const dataDir = await tempDir(t);
	const open = () => RisingWave.open({ dataDir, epochMs: 20 });
	const db = await open();
	await db.exec(
		`CREATE SOURCE orders (id int, customer varchar, amount numeric) INCLUDE partition AS part INCLUDE offset AS pos WITH (connector = 'kafka', topic = 'orders', properties.bootstrap.server = '${brokers}', scan.startup.mode = 'earliest') FORMAT PLAIN ENCODE JSON`,
	);
	await db.exec("CREATE MATERIALIZED VIEW totals AS SELECT customer, count(*) AS n, sum(amount) AS total FROM orders GROUP BY customer");
	await db.exec("CREATE MATERIALIZED VIEW parts AS SELECT part, count(*) AS n, count(DISTINCT pos) AS d FROM orders GROUP BY part");
	await db.exec(
		`CREATE SINK out FROM totals WITH (connector = 'kafka', topic = 'totals', properties.bootstrap.server = '${brokers}', primary_key = 'customer') FORMAT UPSERT ENCODE JSON`,
	);
	const total = async (d: RisingWave) => (await d.query<{ n: bigint }>("SELECT sum(n)::bigint AS n FROM totals")).rows[0]!.n;
	await until("100 orders", async () => (await total(db)) === 100n);
	assert.equal((await db.query("SELECT * FROM parts WHERE n = d")).rows.length, 3);
	assert.equal(await count(db, "orders"), 100, "a query straight from the source");
	await db.close();
	await send(100, 250);
	const again = await open();
	await until("250 orders", async () => (await total(again)) === 250n);
	const expected = await rowsOf(again, "SELECT customer, n, total::varchar FROM totals");
	assert.deepEqual(again.problems, []);
	const last = new Map<string, string>();
	const consumer = client.consumer({ enableAutoCommit: false });
	await consumer.assign([{ topic: "totals", partition: 0 }]);
	await consumer.seek({ topic: "totals", partition: 0 }, 0n);
	await until("the totals in Kafka", async () => {
		for (const r of await consumer.poll()) {
			const v = JSON.parse(Buffer.from(r.value!).toString()) as { customer: string; n: number; total: string };
			last.set(JSON.parse(Buffer.from(r.key!).toString()).customer, JSON.stringify([v.customer, String(v.n), v.total]));
		}
		return JSON.stringify([...last.values()].sort()) === JSON.stringify(expected);
	});
	await consumer.close();
	await again.close();
});
