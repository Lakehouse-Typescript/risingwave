import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import type { RisingWave, SinkConnector, SinkMessage, SourceConnector, SourceMessage } from "../src/index.ts";
import { compileRecord, type AvroRecord } from "../src/connectors/avro.ts";
import { ByteReader } from "../src/connectors/bytes.ts";
import { RecordSplitter } from "../src/connectors/csv.ts";
import { DataType } from "../src/types/data-type.ts";
import { openDb, rowsOf, tempDir, until } from "./helpers.ts";

test("Avro bytes and strings preserve leading U+FEFF when read as varchar", () => {
	const value = "\uFEFFx\uFFFD";
	const data = Buffer.from(value);
	const row = Buffer.concat([Buffer.of(data.length * 2), data]);
	for (const kind of ["bytes", "string"] as const) {
		const schema: AvroRecord = { kind: "record", name: "R", fields: [{ name: "s", aliases: [], schema: { kind } }] };
		const read = compileRecord(schema, schema, [{ name: "s", type: DataType.varchar }]);
		assert.deepEqual(read(new ByteReader(row)), [value]);
		assert.throws(() => read(new ByteReader(Buffer.of(2, 0xff))));
	}
});

/** Messages that other libraries have written. See formats.py. */
const fixtures = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures/formats.json"), "utf8")) as {
	avro: { schema: object; message: string };
	evolution: { old: object; new: object; oldMessage: string; newMessage: string };
	protobuf: { proto: string; descriptors: string; message: string; empty: string };
};
const every = ["json", "avro", "protobuf", "csv", "bytes", "text"];

/** A queue in memory that is read and written with any format. */
function queue(): SourceConnector & SinkConnector & { messages: SourceMessage[]; put(value: unknown, key?: unknown): void } {
	const messages: SourceMessage[] = [];
	const bytes = (v: unknown) =>
		v === null || v === undefined || typeof v === "string" || v instanceof Uint8Array ? ((v ?? null) as string) : JSON.stringify(v);
	return {
		messages,
		put: (value, key) => messages.push({ value: bytes(value), ...(key === undefined ? {} : { key: bytes(key) }) }),
		formats: { plain: every, upsert: every, debezium: every, debezium_mongo: ["json"], maxwell: ["json"], canal: ["json"] },
		includes: ["key", "offset", "payload"],
		alterable: () => false,
		async *read({ offsets, signal }) {
			let at = Number(offsets.get("0") ?? 0);
			while (!signal.aborted) {
				if (at < messages.length) yield { messages: messages.slice(at), offset: String((at = messages.length)) };
				else await new Promise((r) => setTimeout(r, 5));
			}
		},
		open: () => ({
			write: async (batch) => {
				messages.push(...batch.messages().map((m: SinkMessage): SourceMessage => ({ key: m.key, value: m.value })));
			},
		}),
	};
}

async function setup(t: TestContext) {
	const q = queue();
	const files = await tempDir(t);
	const db = await openDb(t, { sources: { queue: q }, sinks: { queue: q }, files });
	return { q, db, files };
}

const settled = (db: RisingWave, sql: string, rows: unknown[]) => {
	const wanted = rows.map((r) => JSON.stringify(r)).sort();
	let got: string[] = [];
	return until(`rows of ${sql}`, async () => {
		got = await rowsOf(db, sql);
		return JSON.stringify(got) === JSON.stringify(wanted);
	}).catch(() => {
		assert.deepEqual({ got, problems: db.problems }, { got: wanted, problems: [] });
	});
};

/** Answers like a schema registry. A schema can be given more than once for a subject. */
async function registry(t: TestContext) {
	const schemas: { subject: string; schema: string; type: string }[] = [];
	const state = { down: false };
	const server = createServer((req, res) => {
		const answer = (body: unknown, status = 200) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
		if (state.down) return answer({ message: "come back later" }, 503);
		const byId = /^\/schemas\/ids\/(\d+)/.exec(req.url!);
		const latest = /^\/subjects\/([^/]+)\/versions\/latest/.exec(req.url!);
		const show = (i: number) => ({
			id: i + 1,
			version: 1,
			subject: schemas[i]!.subject,
			schema: schemas[i]!.schema,
			schemaType: schemas[i]!.type,
		});
		if (byId !== null && schemas[Number(byId[1]) - 1] !== undefined) return answer(show(Number(byId[1]) - 1));
		const at = latest === null ? -1 : schemas.findLastIndex((s) => s.subject === decodeURIComponent(latest[1]!));
		if (at !== -1) return answer(show(at));
		return req.url === "/config" ? answer({ compatibilityLevel: "NONE" }) : answer({ error_code: 40401, message: "not found" }, 404);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => server.close());
	return {
		state,
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		add(subject: string, schema: object | string, type = "AVRO"): number {
			return schemas.push({ subject, schema: typeof schema === "string" ? schema : JSON.stringify(schema), type });
		},
	};
}

/** Puts the number of the schema before a message, as Kafka clients do. */
const framed = (id: number, hex: string, more = "") => Buffer.from(`00${id.toString(16).padStart(8, "0")}${more}${hex}`, "hex");

test("Avro as fastavro writes it", async (t) => {
	const { q, db } = await setup(t);
	const r = await registry(t);
	const id = r.add("events-value", fixtures.avro.schema);
	await db.exec(
		`CREATE TABLE events (*) WITH (connector = 'queue', topic = 'events') FORMAT PLAIN ENCODE AVRO (schema.registry = '${r.url}', map.handling.mode = 'map')`,
	);
	q.put(framed(id, fixtures.avro.message));
	await until("the message", async () => (await db.query("SELECT * FROM events")).rows.length === 1);
	const [row] = (await db.query("SELECT * FROM events")).rows;
	assert.deepEqual(
		{ ...row, price: String(row!.price) },
		{
			id: -9007199254740993n,
			name: "naïve",
			ok: true,
			ratio: 0.1,
			small: 1.5,
			raw: new Uint8Array([0, 255]),
			color: "GREEN",
			tags: ["a", ""],
			counts: new Map([["k", -1]]),
			inner: { x: 7, y: null },
			price: "-12.34",
			day: "1969-12-31",
			clock: "01:02:03.000004",
			at: new Date("2024-02-29T01:02:03.456Z"),
			exact: new Date("1960-01-01T00:00:00.000Z"),
		},
	);
	assert.deepEqual(await rowsOf(db, "SELECT exact::varchar FROM events"), ['["1960-01-01 00:00:00.000001+00:00"]']);
	assert.deepEqual(db.problems, []);
});

test("messages with an older and a newer Avro schema", async (t) => {
	const { q, db } = await setup(t);
	const r = await registry(t);
	const old = r.add("rows-value", fixtures.evolution.old);
	const newer = r.add("rows-value", fixtures.evolution.new);
	await db.exec(`CREATE TABLE rows (*) WITH (connector = 'queue', topic = 'rows') FORMAT PLAIN ENCODE AVRO (schema.registry = '${r.url}')`);
	q.put(framed(old, fixtures.evolution.oldMessage));
	q.put(framed(newer, fixtures.evolution.newMessage));
	await settled(db, "SELECT id, n, added FROM rows", [
		[1, "5", "none"],
		[2, String(2 ** 40), "y"],
	]);
	q.put(framed(99, fixtures.evolution.newMessage));
	q.put(framed(newer, "02"));
	await until("two problems", () => db.problems.length === 2).catch(() => assert.fail(JSON.stringify(db.problems)));
	assert.equal((await db.query("SELECT * FROM rows")).rows.length, 2, "messages that cannot be read are left out");
	// Nothing is left out because the registry is away for a while.
	const newest = r.add("rows-value", { ...fixtures.evolution.new, doc: "the same again" });
	r.state.down = true;
	q.put(framed(newest, fixtures.evolution.newMessage));
	await until("a third problem", () => db.problems.length === 3);
	r.state.down = false;
	await until("the third row", async () => (await db.query("SELECT * FROM rows")).rows.length === 3);
});

test("Protobuf as protoc writes it, with a schema from a file and from a registry", async (t) => {
	const { q, db, files } = await setup(t);
	const r = await registry(t);
	const { proto, descriptors, message, empty } = fixtures.protobuf;
	await writeFile(join(files, "event.pb"), Buffer.from(descriptors, "base64"));
	await writeFile(join(files, "event.proto"), proto);
	r.add("events-value", proto, "PROTOBUF");
	const columns = 'id, name, ok, ratio, encode(raw, \'hex\'), numbers, tags, (inner_).x, (inner_).y, color, counts, big, "left", "right"';
	const expected = ["-5", "naïve", true, 0.1, "00ff", [1, -2, 300], ["a", ""], 7, null, "GREEN", {}, "18446744073709551615", null, "r"];
	const tables: [name: string, where: string][] = [
		["compiled", `schema.location = '${pathToFileURL(join(files, "event.pb"))}'`],
		["source_text", `schema.location = '${pathToFileURL(join(files, "event.proto"))}'`],
	];
	for (const [name, where] of tables)
		await db.exec(`CREATE TABLE ${name} (*) WITH (connector = 'queue') FORMAT PLAIN ENCODE PROTOBUF (message = 'test.Event', ${where})`);
	q.put(Buffer.from(message, "hex"));
	q.put(Buffer.from(empty, "hex"));
	for (const [name] of tables) {
		const list = columns.replaceAll("inner_", `"inner"`);
		await until(`two rows in ${name}`, async () => (await db.query(`SELECT * FROM ${name}`)).rows.length === 2);
		const rows = await rowsOf(db, `SELECT ${list} FROM ${name} WHERE id < 0`);
		assert.deepEqual(rows, [JSON.stringify(expected)]);
		assert.deepEqual(await rowsOf(db, `SELECT id, name, ok, color, tags FROM ${name} WHERE id = 0`), ['["0","",false,"RED",[]]']);
	}
	// The index of the message in its file stands after the number of the schema: 0 for none, or a list.
	q.messages.length = 0;
	await db.exec(
		`CREATE TABLE registered (*) WITH (connector = 'queue', topic = 'events') FORMAT PLAIN ENCODE PROTOBUF (message = 'test.Event', schema.registry = '${r.url}')`,
	);
	q.put(framed(1, message, "0202"));
	await settled(db, "SELECT id, name FROM registered", [["-5", "naïve"]]);
	assert.deepEqual(db.problems, []);
});

test("JSON: what fits is taken, and the rest is NULL", async (t) => {
	const { q, db } = await setup(t);
	await db.exec(
		"CREATE TABLE j (id int, n numeric, s varchar, at timestamptz, a int[], o STRUCT<x int, y varchar>, b boolean, any_ jsonb) WITH (connector = 'queue') FORMAT PLAIN ENCODE JSON",
	);
	q.put({ ID: 1, n: "1.50", s: 7, at: 1709168523456, a: [1, null], o: { x: 1 }, b: true, any_: { k: [1] }, more: 1 });
	q.put({ id: 2, n: 1e2, at: "2024-02-29T01:02:03Z", o: '{"x":2,"y":"z"}', b: "no" });
	q.put("not JSON");
	q.put('{"id":3}');
	const at = "2024-02-29T01:02:03";
	await settled(db, "SELECT id, n::varchar, s, at, a, (o).x, (o).y, b, any_ FROM j", [
		[1, "1.50", "7", `${at}.456Z`, [1, null], 1, null, true, { k: [1] }],
		[2, "100", null, `${at}.000Z`, null, 2, "z", null, null],
		[3, null, null, null, null, null, null, null, null],
	]);
	assert.ok(db.problems.length > 0);
});

test("PLAIN JSON keeps the objects in a mixed array and reports each invalid row", async (t) => {
	const { q, db } = await setup(t);
	await db.exec("CREATE TABLE j (id int) WITH (connector = 'queue') FORMAT PLAIN ENCODE JSON");
	q.put([{ id: 1 }, 42, true, null, [], "text", { id: 2 }]);
	q.put({ id: 3 });
	await until("the last row", async () => (await rowsOf(db, "SELECT id FROM j WHERE id = 3")).length === 1);
	assert.deepEqual(await rowsOf(db, "SELECT id FROM j"), ["[1]", "[2]", "[3]"]);
	assert.equal(db.problems[0]?.count, 5);
	assert.match(db.problems[0]!.message, /JSON object/);
});

test("INCLUDE PAYLOAD accepts scalar JSON when there are no named fields to read", async (t) => {
	const { q, db } = await setup(t);
	await db.exec("CREATE TABLE j INCLUDE PAYLOAD AS doc WITH (connector = 'queue') FORMAT PLAIN ENCODE JSON");
	q.put(42);
	q.put(true);
	await settled(db, "SELECT doc::varchar FROM j", [["42"], ["true"]]);
	assert.deepEqual(db.problems, []);
});

test("UPSERT with keys and tombstones", async (t) => {
	const { q, db } = await setup(t);
	await db.exec(
		"CREATE TABLE u (id int, v varchar, PRIMARY KEY (k)) INCLUDE KEY AS k WITH (connector = 'queue') FORMAT UPSERT ENCODE JSON",
	);
	await db.exec("CREATE MATERIALIZED VIEW m AS SELECT count(*) AS n, max(id) AS high FROM u");
	q.put({ id: 1, v: "a" }, "one");
	q.put({ id: 2, v: "b" }, "two");
	q.put({ id: 3, v: "c" }, "one");
	await settled(db, "SELECT id, v FROM u", [
		[2, "b"],
		[3, "c"],
	]);
	q.put(null, "one");
	q.put(null, "never there");
	await settled(db, "SELECT id, v FROM u", [[2, "b"]]);
	await settled(db, "SELECT * FROM m", [["1", 2]]);
	assert.deepEqual(db.problems, []);
});

test("change events of Debezium, Maxwell and Canal", async (t) => {
	const { q, db } = await setup(t);
	const make = (name: string, format: string) =>
		db.exec(`CREATE TABLE ${name} (id int PRIMARY KEY, v varchar) WITH (connector = 'queue') FORMAT ${format} ENCODE JSON`);
	await make("debezium", "DEBEZIUM");
	const row = (id: number, v: string) => ({ id, v });
	q.put({ op: "c", before: null, after: row(1, "a") });
	q.put({ schema: {}, payload: { op: "r", before: null, after: row(2, "b") } });
	q.put({ op: "u", before: row(1, "a"), after: row(1, "A") });
	q.put({ op: "u", before: row(2, "b"), after: row(3, "c") });
	q.put({ op: "c", before: null, after: row(4, "d") });
	q.put({ op: "d", before: row(4, "d"), after: null });
	q.put(null, { id: 4 });
	await settled(db, "SELECT * FROM debezium", [
		[1, "A"],
		[3, "c"],
	]);
	q.messages.length = 0;
	await make("maxwell", "MAXWELL");
	q.put({ database: "d", table: "t", type: "insert", data: row(1, "a") });
	q.put({ database: "d", table: "t", type: "update", data: row(1, "b"), old: { v: "a" } });
	q.put({ database: "d", table: "t", type: "insert", data: row(2, "c") });
	q.put({ database: "d", table: "t", type: "delete", data: row(2, "c") });
	await settled(db, "SELECT * FROM maxwell", [[1, "b"]]);
	q.messages.length = 0;
	await make("canal", "CANAL");
	q.put({
		type: "INSERT",
		isDdl: false,
		data: [
			{ id: "1", v: "a" },
			{ id: "2", v: "b" },
		],
	});
	q.put({ type: "DELETE", isDdl: false, data: [{ id: "2", v: "b" }] });
	await settled(db, "SELECT * FROM canal", [[1, "a"]]);
	assert.deepEqual(db.problems, []);
});

for (const format of ["MAXWELL", "CANAL", "DEBEZIUM"]) {
	test(`${format} moves a composite key once and keeps the old row on a rejected move across restarts`, async (t) => {
		const q = queue();
		const dataDir = await tempDir(t);
		const open = () => openDb(t, { dataDir, epochMs: 10, sources: { queue: q } });
		const db = await open();
		await db.exec(`CREATE TABLE orders (tenant varchar, id int, amount int NOT NULL, PRIMARY KEY (tenant, id))
			WITH (connector = 'queue') FORMAT ${format} ENCODE JSON;
			CREATE MATERIALIZED VIEW totals AS SELECT tenant, count(*) AS n, sum(amount) AS total FROM orders GROUP BY tenant`);
		const send = (tenant: string, id: number, amount: number | null, from?: number) => {
			const data = { tenant, id, amount };
			const old = from === undefined ? undefined : { id: from };
			if (format === "MAXWELL") q.put({ type: old ? "update" : "insert", data, old });
			else if (format === "CANAL") q.put({ isDdl: false, type: old ? "UPDATE" : "INSERT", data: [data], old: old && [old] });
			else q.put({ payload: { op: old ? "u" : "c", after: data, before: old } });
		};
		send("a", 1, 24);
		send("b", 1, 11);
		send("a", 2, 24, 1);
		send("a", 3, null, 2);
		send("b", 1, 15, 1);
		await settled(db, "SELECT * FROM orders", [
			["a", 2, 24],
			["b", 1, 15],
		]);
		await settled(db, "SELECT * FROM totals", [
			["a", "1", "24"],
			["b", "1", "15"],
		]);
		assert.equal(db.problems.length, 1);
		assert.match(db.problems[0]!.message, /NULL in column "amount"/);
		await db.close();
		send("a", 3, 28, 2);
		const again = await open();
		await settled(again, "SELECT * FROM orders", [
			["a", 3, 28],
			["b", 1, 15],
		]);
		await settled(again, "SELECT * FROM totals", [
			["a", "1", "28"],
			["b", "1", "15"],
		]);
		assert.deepEqual(again.problems, []);
	});
}

for (const format of ["DEBEZIUM", "MAXWELL", "CANAL"]) {
	test(`${format} validates generated key inputs before changing stored rows`, async (t) => {
		const q = queue();
		const dataDir = await tempDir(t);
		const open = () => openDb(t, { dataDir, epochMs: 10, sources: { queue: q } });
		const first = await open();
		await first.exec(`CREATE TABLE g (id int, k AS id + 1, note varchar, PRIMARY KEY (k))
			WITH (connector = 'queue') FORMAT ${format} ENCODE JSON`);
		const send = (kind: "insert" | "delete", data: object) => {
			if (format === "DEBEZIUM") q.put(kind === "insert" ? { op: "c", after: data } : { op: "d", before: data });
			else if (format === "MAXWELL") q.put({ type: kind, data });
			else q.put({ type: kind.toUpperCase(), isDdl: false, data: [data] });
		};
		send("insert", { id: 1 });
		send("insert", { id: null });
		send("insert", { id: 5 });
		const sql = "SELECT id, k FROM g";
		await settled(first, sql, [
			[1, 2],
			[null, null],
			[5, 6],
		]);
		await first.close();
		if (format === "DEBEZIUM") q.put(null, { id: 1 });
		else send("delete", { id: 1 });
		send("delete", { id: "bad" });
		send("delete", { note: "no key" });
		send("insert", { id: 6 });
		const second = await open();
		const expected = [
			[null, null],
			[5, 6],
			[6, 7],
		];
		await settled(second, sql, expected);
		assert.equal(second.problems.length, 2);
		assert.match(second.problems[0]!.message, /expected integer/);
		assert.match(second.problems[1]!.message, /missing key column "id"/);
		await second.close();
		const third = await open();
		await settled(third, sql, expected);
		assert.deepEqual(third.problems, []);
	});
}

test("Debezium JSON distinguishes a NULL tombstone key from an absent or malformed key", async (t) => {
	const { q, db } = await setup(t);
	await db.exec("CREATE TABLE g (id int PRIMARY KEY, v varchar) WITH (connector = 'queue') FORMAT DEBEZIUM ENCODE JSON");
	q.put({ op: "c", after: { id: null, v: "keep" } });
	q.put(null);
	q.put(null, {});
	q.put(null, { id: "bad" });
	q.put({ op: "c", after: { id: 2, v: "ready" } });
	await settled(db, "SELECT * FROM g", [
		[null, "keep"],
		[2, "ready"],
	]);
	assert.equal(db.problems.length, 2);
	q.put(null, { payload: { id: null } });
	await settled(db, "SELECT * FROM g", [[2, "ready"]]);
});

test("a failed generated key cast cannot identify the row with a NULL key", async (t) => {
	const { q, db } = await setup(t);
	await db.exec(
		"CREATE TABLE g (id varchar, k AS CAST(id AS int), PRIMARY KEY (k)) WITH (connector = 'queue') FORMAT DEBEZIUM ENCODE JSON",
	);
	q.put({ op: "c", after: { id: null } });
	q.put({ op: "c", after: { id: "1" } });
	q.put(null, { id: "bad" });
	q.put({ op: "d", before: { id: "bad" } });
	q.put({ op: "u", before: { id: "bad" }, after: { id: "3" } });
	q.put({ op: "u", before: { id: "1" }, after: { id: "bad" } });
	q.put({ op: "c", after: { id: "2" } });
	await settled(db, "SELECT * FROM g", [
		[null, null],
		["1", 1],
		["2", 2],
	]);
	assert.equal(
		db.problems.reduce((n, p) => n + p.count, 0),
		4,
	);
	q.put(null, { id: null });
	await settled(db, "SELECT * FROM g", [
		["1", 1],
		["2", 2],
	]);
});

test("a generated composite key uses all its inputs and permits a sparse old row", async (t) => {
	const { q, db } = await setup(t);
	await db.exec(`CREATE TABLE g (tenant varchar, id int, shard int, k AS (id + shard), amount int, PRIMARY KEY (tenant, k))
		WITH (connector = 'queue') FORMAT DEBEZIUM ENCODE JSON`);
	q.put({ op: "c", after: { tenant: "a", id: null, shard: 2, amount: 9 } });
	q.put({ op: "c", after: { tenant: "a", id: 1, shard: 2, amount: 11 } });
	q.put({ op: "u", before: { id: 1 }, after: { tenant: "a", id: 2, shard: 2, amount: 12 } });
	q.put({ op: "u", before: { id: "bad" }, after: { tenant: "a", id: 3, shard: 2, amount: 15 } });
	q.put({ op: "u", before: { id: 2 }, after: { tenant: "a", id: 4, amount: 18 } });
	q.put(null, { tenant: "a", id: 2 });
	q.put(null, { tenant: "a", id: 2, shard: "bad" });
	q.put({ op: "c", after: { tenant: "b", id: 1, shard: 2, amount: 10 } });
	await settled(db, "SELECT tenant, k, amount FROM g", [
		["a", null, 9],
		["a", 4, 12],
		["b", 3, 10],
	]);
	assert.equal(
		db.problems.reduce((n, p) => n + p.count, 0),
		4,
	);
});

test("Canal swaps keys together and checks the full update before removing any rows", async (t) => {
	const { q, db } = await setup(t);
	await db.exec("CREATE TABLE orders (id int PRIMARY KEY, price int NOT NULL) WITH (connector = 'queue') FORMAT CANAL ENCODE JSON");
	const row = (id: number, price: number | null) => ({ id: String(id), price: price === null ? null : String(price) });
	const old = [{ id: "1" }, { id: "2" }];
	q.put({ type: "INSERT", isDdl: false, data: [row(1, 12), row(2, 21)] });
	q.put({ type: "UPDATE", isDdl: false, data: [row(2, 13), row(1, 22)], old });
	q.put({ type: "UPDATE", isDdl: false, data: [row(3, 23), row(4, null)], old });
	q.put({ type: "UPDATE", isDdl: false, data: [row(3, 23)], old });
	q.put({ type: "INSERT", isDdl: false, data: [row(5, 51)] });
	await settled(db, "SELECT * FROM orders", [
		[1, 22],
		[2, 13],
		[5, 51],
	]);
	assert.equal(db.problems.length, 2);
	assert.match(db.problems[1]!.message, /one old object/);
});

test("Debezium distinguishes an omitted key from an explicit NULL key", async (t) => {
	const { q, db } = await setup(t);
	await db.exec("CREATE TABLE t (id varchar PRIMARY KEY, n int) WITH (connector = 'queue') FORMAT DEBEZIUM ENCODE JSON");
	q.put({ op: "c", after: { id: "a", n: 1 } });
	q.put({ op: "u", before: { id: "a" }, after: { n: 2 } });
	q.put({ op: "u", before: { id: "a" }, after: [] });
	q.put({ op: "c", after: { id: "b", n: 3 } });
	q.put({ op: "u", before: { id: "b" }, after: { id: null, n: 4 } });
	await settled(db, "SELECT * FROM t", [
		["a", 1],
		[null, 4],
	]);
	assert.equal(db.problems.length, 2);
	assert.match(db.problems[0]!.message, /missing key column "id"/);
});

test("Debezium MongoDB keeps the message offset on updates", async (t) => {
	const { q, db } = await setup(t);
	await db.exec(
		"CREATE TABLE t (_id int, payload jsonb) INCLUDE offset AS pos WITH (connector = 'queue') FORMAT DEBEZIUM_MONGO ENCODE JSON",
	);
	q.messages.push(
		{ value: JSON.stringify({ op: "c", after: { _id: 1 } }), offset: "11" },
		{ value: JSON.stringify({ op: "u", before: { _id: 1 }, after: { _id: 2 } }), offset: "12" },
	);
	await settled(db, "SELECT _id, pos FROM t", [[2, "12"]]);
	assert.deepEqual(db.problems, []);
});

test("Debezium uses the SQL type when comparing binary keys", async (t) => {
	const { q, db } = await setup(t);
	await db.exec("CREATE TABLE b (id bytea PRIMARY KEY, n int) WITH (connector = 'queue') FORMAT DEBEZIUM ENCODE JSON");
	const first = { id: "/w==", n: 1 };
	const second = { id: "/g==", n: 2 };
	q.put({ op: "c", after: first });
	q.put({ op: "u", before: first, after: second });
	await settled(db, "SELECT encode(id, 'hex'), n FROM b", [["fe", 2]]);
	assert.deepEqual(db.problems, []);
});

test("Maxwell recomputes generated keys for a move and a delete", async (t) => {
	const { q, db } = await setup(t);
	await db.exec("CREATE TABLE g (id int, k AS id + 1, PRIMARY KEY (k)) WITH (connector = 'queue') FORMAT MAXWELL ENCODE JSON");
	q.put({ type: "insert", data: { id: 1 } });
	q.put({ type: "update", data: { id: 2 }, old: { id: 1 } });
	await settled(db, "SELECT * FROM g", [[2, 3]]);
	q.put({ type: "delete", data: { id: 2 } });
	await settled(db, "SELECT * FROM g", []);
	assert.deepEqual(db.problems, []);
});

test("invalid UTF-8 in a change or tombstone cannot delete a real replacement character", async (t) => {
	const { q, db } = await setup(t);
	await db.exec("CREATE TABLE t (id varchar PRIMARY KEY, n int) WITH (connector = 'queue') FORMAT DEBEZIUM ENCODE JSON");
	q.put({ op: "c", after: { id: "\ufffd", n: 1 } });
	const bad = Buffer.concat([Buffer.from('{"id":"'), Buffer.of(255), Buffer.from('"}')]);
	q.put(Buffer.concat([Buffer.from('{"op":"d","before":'), bad, Buffer.from("}")]));
	q.put(null, bad);
	q.put({ op: "c", after: { id: "ok", n: 2 } });
	await settled(db, "SELECT * FROM t", [
		["\ufffd", 1],
		["ok", 2],
	]);
	assert.equal(
		db.problems.reduce((n, p) => n + p.count, 0),
		2,
	);
	assert.match(db.problems[0]!.message, /utf-8/i);
});

test("an unreadable CSV header skips its split until a valid header arrives", async (t) => {
	const source: SourceConnector = {
		formats: { plain: ["csv"] },
		async *read() {
			yield { split: "a", header: true, messages: [{ value: Buffer.of(255) }, { value: "1,2" }] };
			yield { split: "a", messages: [{ value: "3,4" }] };
			yield { split: "b", header: true, messages: [{ value: "id,v" }, { value: "5,6" }] };
			yield { split: "a", header: true, messages: [{ value: "v,id" }, { value: "7,8" }] };
		},
	};
	const db = await openDb(t, { sources: { queue: source } });
	await db.exec("CREATE TABLE t (id int, v int) WITH (connector = 'queue') FORMAT PLAIN ENCODE CSV");
	await settled(db, "SELECT * FROM t", [
		[5, 6],
		[8, 7],
	]);
	assert.equal(db.problems.length, 1);
});

test("CSV, bytes and hidden columns", async (t) => {
	const { q, db } = await setup(t);
	await db.exec(
		"CREATE TABLE c (id int, s varchar, n double precision) INCLUDE offset AS pos WITH (connector = 'queue') FORMAT PLAIN ENCODE CSV (without_header = 'true', delimiter = ';')",
	);
	q.put('1;"a;""b""";1.5');
	q.put("2;;");
	await settled(db, "SELECT id, s, n FROM c", [
		[1, 'a;"b"', 1.5],
		[2, null, null],
	]);
	q.messages.length = 0;
	await db.exec("CREATE TABLE raw (data bytea) WITH (connector = 'queue') FORMAT PLAIN ENCODE BYTES");
	q.put(new Uint8Array([1, 2]));
	await settled(db, "SELECT encode(data, 'hex') FROM raw", [["0102"]]);
});

test("what a sink writes can be read back", async (t) => {
	const r = await registry(t);
	r.add("out-key", { type: "record", name: "Key", fields: [{ name: "id", type: "int" }] });
	r.add("out-value", {
		type: "record",
		name: "Value",
		fields: [
			{ name: "id", type: "int" },
			{ name: "v", type: ["null", "string"] },
			{ name: "at", type: ["null", { type: "long", logicalType: "timestamp-micros" }] },
			{ name: "l", type: ["null", { type: "array", items: ["null", "int"] }] },
		],
	});
	for (const encode of ["JSON", `AVRO (schema.registry = '${r.url}')`]) {
		const { db } = await setup(t);
		await db.exec("CREATE TABLE t (id int PRIMARY KEY, v varchar, at timestamptz, l int[])");
		await db.exec(`CREATE SINK s FROM t WITH (connector = 'queue', topic = 'out', primary_key = 'id') FORMAT UPSERT ENCODE ${encode}`);
		const back = encode === "JSON" ? "id int, v varchar, at timestamptz, l int[], PRIMARY KEY (k)" : "*, PRIMARY KEY (k)";
		await db.exec(`CREATE TABLE back (${back}) INCLUDE KEY AS k WITH (connector = 'queue', topic = 'out') FORMAT UPSERT ENCODE ${encode}`);
		await db.exec(
			"INSERT INTO t VALUES (1, 'a', '2024-02-29 01:02:03.000004Z', ARRAY[1, NULL]), (2, NULL, NULL, NULL), (3, 'c', NULL, NULL)",
		);
		await db.exec("UPDATE t SET v = 'é' WHERE id = 1");
		await db.exec("DELETE FROM t WHERE id = 3");
		await settled(db, "SELECT id, v, at::varchar, l FROM back", [
			[1, "é", "2024-02-29 01:02:03.000004+00:00", [1, null]],
			[2, null, null, null],
		]);
		assert.deepEqual(db.problems, []);
	}
});

test("a table keeps its rows when its connector is dropped", async (t) => {
	const { q, db } = await setup(t);
	await db.exec("CREATE TABLE d (id int PRIMARY KEY) WITH (connector = 'queue') FORMAT PLAIN ENCODE JSON");
	q.put({ id: 1 });
	await settled(db, "SELECT * FROM d", [[1]]);
	await db.exec("ALTER TABLE d DROP CONNECTOR");
	q.put({ id: 2 });
	await db.exec("INSERT INTO d VALUES (3)");
	await settled(db, "SELECT * FROM d", [[1], [3]]);
});

test("a secret in an option, and options that nobody knows", async (t) => {
	const { db } = await setup(t);
	const seen: (string | undefined)[] = [];
	const spy: SourceConnector = {
		formats: { plain: ["json"] },
		options: ["token"],
		async *read({ options }) {
			seen.push(options.token);
			yield {};
		},
	};
	const other = await openDb(t, { sources: { spy } });
	await other.exec("CREATE SECRET s WITH (backend = 'meta') AS 'hidden'");
	await other.exec("CREATE TABLE a (id int) WITH (connector = 'spy', token = secret s) FORMAT PLAIN ENCODE JSON");
	await until("the secret", () => seen.length > 0);
	assert.equal(seen[0], "hidden");
	const shown = JSON.stringify((await other.query("SHOW CREATE TABLE a")).rows);
	assert.ok(!shown.includes("hidden"), "the value of a secret is not shown");
	await assert.rejects(other.exec("DROP SECRET s"));
	await assert.rejects(other.exec("CREATE TABLE b (id int) WITH (connector = 'spy', tokn = 'x') FORMAT PLAIN ENCODE JSON"), /tokn/);
	await assert.rejects(db.exec("CREATE TABLE b (id int) WITH (connector = 'nope') FORMAT PLAIN ENCODE JSON"), /nope/);
	await assert.rejects(db.exec("CREATE TABLE b (id int) WITH (connector = 'queue')"), /FORMAT/);
});

test("a table takes on the new columns of its schema", async (t) => {
	const { q, db } = await setup(t);
	const r = await registry(t);
	const schema = (...names: string[]) => ({
		type: "record",
		name: "Row",
		fields: names.map((name) => ({ name, type: ["null", "int"], default: null })),
	});
	r.add("grow-value", schema("id"));
	await db.exec(
		`CREATE TABLE grow (*, PRIMARY KEY (id)) WITH (connector = 'queue', topic = 'grow') FORMAT PLAIN ENCODE AVRO (schema.registry = '${r.url}')`,
	);
	await db.exec("CREATE MATERIALIZED VIEW ids AS SELECT count(id) AS n FROM grow");
	q.put(framed(1, "0202"));
	await settled(db, "SELECT * FROM grow", [[1]]);
	const second = r.add("grow-value", schema("id", "more"));
	await db.exec("ALTER TABLE grow REFRESH SCHEMA");
	q.put(framed(second, "02040206"));
	await settled(db, "SELECT * FROM grow", [
		[1, null],
		[2, 3],
	]);
	await settled(db, "SELECT * FROM ids", [["2"]]);
});

test("what sinks do with updates and deletes", async (t) => {
	const { q, db } = await setup(t);
	const text = () => q.messages.map((m) => `${m.key ?? "-"} ${m.value ?? "-"}`);
	await db.exec("CREATE TABLE t (id int PRIMARY KEY, v int)");
	const make = (name: string, options: string, format: string) =>
		db.exec(`CREATE SINK ${name} FROM t WITH (connector = 'queue', topic = 'x'${options}) FORMAT ${format} ENCODE JSON`);
	const change = async () => {
		q.messages.length = 0;
		await db.exec("INSERT INTO t VALUES (1, 1); FLUSH; UPDATE t SET v = 2 WHERE id = 1; FLUSH; DELETE FROM t WHERE id = 1; FLUSH");
	};
	await assert.rejects(make("s", "", "PLAIN"), /append-only/i, "an append-only sink of changing rows has to be asked for");
	await make("s", ", force_append_only = 'true'", "PLAIN");
	await change();
	await until("the rows", () => text().length === 2);
	assert.deepEqual(text(), ['{"id":1} {"id":1,"v":1}', '{"id":1} {"id":1,"v":2}']);
	await db.exec("DROP SINK s");
	await make("s", ", primary_key = 'id'", "UPSERT");
	await change();
	await until("the rows by key", () => text().length === 3);
	assert.deepEqual(text(), ['{"id":1} {"id":1,"v":1}', '{"id":1} {"id":1,"v":2}', '{"id":1} -']);
	await db.exec("DROP SINK s");
	await make("s", ", primary_key = 'id'", "DEBEZIUM");
	await change();
	await until("the change events", () => q.messages.filter((m) => m.value !== null).length === 3);
	const events = q.messages.flatMap((m) => (m.value === null ? [] : [JSON.parse(m.value as string).payload]));
	assert.deepEqual(
		events.map(({ op, before, after }) => ({ op, before, after })),
		[
			{ op: "c", before: null, after: { id: 1, v: 1 } },
			{ op: "u", before: { id: 1, v: 1 }, after: { id: 1, v: 2 } },
			{ op: "d", before: { id: 1, v: 2 }, after: null },
		],
	);
	await db.exec("DROP SINK s");
	await db.exec(
		"CREATE SINK s AS SELECT id, v * 10 AS w FROM t WITH (connector = 'queue', topic = 'x', primary_key = 'id') FORMAT UPSERT ENCODE JSON KEY ENCODE TEXT",
	);
	await change();
	await until("keys as text", () => text().length === 3);
	assert.deepEqual(text(), ['1 {"id":1,"w":10}', '1 {"id":1,"w":20}', "1 -"]);
	assert.deepEqual(db.problems, []);
});

test("a view on a source has what was there when it was made", async (t) => {
	const { q, db } = await setup(t);
	for (let i = 0; i < 500; i++) q.put({ id: i });
	await db.exec("CREATE SOURCE s (id int) WITH (connector = 'queue') FORMAT PLAIN ENCODE JSON");
	await db.exec("CREATE MATERIALIZED VIEW one AS SELECT count(*) AS n FROM s");
	await settled(db, "SELECT * FROM one", [["500"]]);
	await db.exec("CREATE MATERIALIZED VIEW two AS SELECT count(DISTINCT id) AS n FROM s");
	q.put({ id: 1000 });
	await settled(db, "SELECT * FROM two", [["501"]]);
	await settled(db, "SELECT * FROM one", [["501"]]);
});

test("fragmented CSV preserves byte offsets across escaped quotes, CRLF and an unterminated last line", () => {
	const input = Buffer.from('1,"a""b\n€"\r\n\r\nlast\r');
	const splitter = new RecordSplitter(true, 7);
	const records: [string, number, number][] = [];
	for (const byte of input) {
		for (const row of splitter.push(Buffer.of(byte))) records.push([row.toString(), splitter.start, splitter.end]);
	}
	assert.equal(splitter.pending, 5);
	assert.equal(splitter.open, false);
	for (const row of splitter.finish()) records.push([row.toString(), splitter.start, splitter.end]);
	assert.deepEqual(records, [
		['1,"a""b\n€"', 7, 21],
		["", 21, 23],
		["last", 23, 28],
	]);
	assert.equal(splitter.pending, 0);
	assert.deepEqual([...splitter.finish()], []);
});
