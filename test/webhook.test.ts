import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { RisingWave } from "../src/index.ts";
import { serveWebhooks, webhookHandler } from "../src/server/index.ts";
import { openDb, rowsOf, tempDir } from "./helpers.ts";

const signed = (body: string, key = "k1") => ({ "X-Signature": createHmac("sha256", key).update(body).digest("hex") });

test("requests become rows, if their signature is right", async (t) => {
	const dataDir = await tempDir(t);
	const notices: string[] = [];
	const first = await RisingWave.open({ dataDir, onNotice: (n) => notices.push(n.message) });
	await first.exec(`
		CREATE SECRET s WITH (backend = 'meta') AS 'k1';
		CREATE TABLE events (data jsonb) WITH (connector = 'webhook')
			VALIDATE SECRET s AS secure_compare(headers->>'x-signature', encode(hmac(s, data, 'sha256'), 'hex'));
		CREATE MATERIALIZED VIEW total AS SELECT count(*) AS n, sum((data->>'v')::int) AS v FROM events;
	`);
	assert.deepEqual(notices, []);
	await first.exec("CREATE TABLE items (id int PRIMARY KEY, v varchar) WITH (connector = 'webhook', is_batched = true)");
	assert.match(notices.join(), /VALIDATE/);
	await first.close();
	const db = await openDb(t, { dataDir });
	const handle = webhookHandler(db, { maxBodyBytes: 1000 });
	const post = async (table: string, body: string | Uint8Array<ArrayBuffer>, headers: Record<string, string> = {}, method = "POST") => {
		const init = method === "GET" ? { method, headers } : { method, headers, body };
		return (await handle(new Request(`http://localhost/some/where/webhook/dev/public/${table}`, init))).status;
	};
	assert.equal(await post("events", '{"v":1}', signed('{"v":1}')), 200);
	assert.equal(await post("events", '{"v":1}', signed('{"v":2}')), 401, "signature of another text");
	assert.equal(await post("events", '{"v":1}', signed('{"v":1}', "k2")), 401, "signature with another key");
	assert.equal(await post("events", '{"v":1}'), 400, "no signature");
	assert.equal(await post("events", '{"v"', signed('{"v"')), 422, "not JSON");
	assert.equal(await post("events", "x".repeat(1001)), 413);
	assert.equal(await post("events", "", {}, "GET"), 405);
	assert.equal(await post("nope", "{}"), 404);
	assert.equal(await post("total", "{}"), 403, "a view takes no requests");
	assert.equal(await post("events/more/parts", "{}"), 404);
	assert.equal(await post("%zz", "{}"), 400);
	assert.equal(await post("items", '{"id":1,"v":"é"}\n\n{"id":2,"v":7}\n'), 200, "a row in each line");
	assert.equal(await post("items", new Uint8Array([0xff, 0xfe])), 422);
	assert.deepEqual(await rowsOf(db, "SELECT * FROM total"), ['["1","1"]']);
	assert.deepEqual(await rowsOf(db, "SELECT * FROM items"), ['[1,"é"]', '[2,"7"]']);
	assert.deepEqual(db.problems, []);
});

test("a server of its own for requests", async (t) => {
	const db = await openDb(t);
	await db.exec("CREATE TABLE items (id int PRIMARY KEY, v varchar) WITH (connector = 'webhook')");
	const server = await serveWebhooks(db, { port: 0, maxBodyBytes: 1000 });
	t.after(() => server.close());
	const post = (body: string) => fetch(`${server.url}/dev/public/items`, { method: "POST", body });
	const answers = await Promise.all(Array.from({ length: 200 }, (_, id) => post(JSON.stringify({ id, v: "x" }))));
	assert.ok(answers.every((a) => a.status === 200));
	// A row can be read as soon as its request has been answered.
	assert.deepEqual(await rowsOf(db, "SELECT count(*) FROM items"), ['["200"]']);
	const refused = await post("nothing useful");
	assert.equal(refused.status, 422);
	assert.equal(typeof ((await refused.json()) as { error: unknown }).error, "string");
	await server.close();
	await assert.rejects(post("{}"));
});
