import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { PostgresProtocolClient } from "postgres-protocol";
import { RisingWave, SqlState } from "../src/index.ts";
import { type ServeOptions, serve } from "../src/server/index.ts";
import { openDb, tempDir, until } from "./helpers.ts";

async function start(t: TestContext, options: ServeOptions = {}) {
	const db = await openDb(t);
	const server = await serve(db, { port: 0, ...options });
	t.after(() => server.close());
	const connect = async (more: Partial<Parameters<typeof PostgresProtocolClient.connect>[0]> = {}) => {
		const client = await PostgresProtocolClient.connect({ host: "127.0.0.1", port: server.port, user: "root", database: "dev", ...more });
		t.after(() => client.close());
		return client;
	};
	return { db, server, connect };
}

test("statements, parameters and errors over the wire", async (t) => {
	const { connect } = await start(t);
	const c = await connect();
	await c.query("CREATE TABLE t (id int PRIMARY KEY, v varchar, tags varchar[])");
	const [inserted] = await c.query("INSERT INTO t VALUES ($1, $2, $3::varchar[])", [1, "a", "{x,NULL}"]);
	assert.equal(inserted!.commandTag, "INSERT 0 1");
	await c.query("FLUSH");
	const [result] = await c.query("SELECT * FROM t WHERE id = $1", [1]);
	assert.deepEqual(result!.rows, [["1", "a", "{x,NULL}"]]);
	assert.deepEqual(
		result!.columns.map((x) => [x.name, x.typeOid]),
		[
			["id", 23],
			["v", 1043],
			["tags", 1015],
		],
	);
	assert.equal(result!.commandTag, "SELECT 1");
	await assert.rejects(c.query("SELECT * FROM nope"), { code: SqlState.UndefinedTable });
	await assert.rejects(c.query("SELECT 1/0"), { code: SqlState.DivisionByZero });
	const several = await c.query("SELECT 1 AS a; INSERT INTO t VALUES (2); SELECT 'x' AS b");
	assert.deepEqual(
		several.map((r) => r.commandTag),
		["SELECT 1", "INSERT 0 1", "SELECT 1"],
	);
	assert.deepEqual((await c.query(" "))[0]?.rows ?? [], []);
});

test("results before a failing statement arrive", async (t) => {
	const { connect } = await start(t);
	const c = await connect();
	const seen: unknown[] = [];
	await assert.rejects(
		c.queryStream("SELECT 1 AS a; SELECT 1/0; SELECT 3", (row) => void seen.push(row)),
		{ code: SqlState.DivisionByZero },
	);
	assert.equal(seen.length, 1);
	assert.deepEqual((await c.query("SELECT 4"))[0]!.rows, [["4"]]);
});

test("sessions have settings of their own", async (t) => {
	const { connect } = await start(t);
	const a = await connect({ startupParameters: { options: "-c search_path=x,public" } });
	const b = await connect({ applicationName: "me" });
	assert.deepEqual((await a.query("SHOW search_path"))[0]!.rows, [["x,public"]]);
	assert.notDeepEqual((await b.query("SHOW search_path"))[0]!.rows, [["x,public"]]);
	assert.deepEqual((await b.query("SHOW application_name"))[0]!.rows, [["me"]]);
	await assert.rejects(connect({ database: "nope" }), /database "nope" does not exist/);
	await assert.rejects(connect({ user: "nobody" }), /user "nobody" does not exist/);
});

test("passwords are asked for once a user has one", async (t) => {
	const { db, connect } = await start(t);
	await connect();
	await db.exec("CREATE USER ada WITH PASSWORD 'secret'; CREATE USER off WITH NOLOGIN PASSWORD 'x'; GRANT CONNECT ON DATABASE dev TO ada");
	const ada = await connect({ user: "ada", password: "secret" });
	assert.deepEqual((await ada.query("SELECT current_user"))[0]!.rows, [["ada"]]);
	await assert.rejects(ada.query("CREATE USER eve"), { code: SqlState.InsufficientPrivilege });
	await assert.rejects(connect({ user: "ada", password: "wrong" }), /assword/);
	await assert.rejects(connect({ user: "root", password: "" }));
	await assert.rejects(connect({ user: "root" }));
	await assert.rejects(connect({ user: "off", password: "x" }));
});

test("an address that others can reach needs passwords", async (t) => {
	const db = await openDb(t);
	await assert.rejects(serve(db, { host: "0.0.0.0", port: 0 }), { code: SqlState.InvalidAuthorization });
	const open = await serve(db, { host: "0.0.0.0", port: 0, auth: "trust" });
	await open.close();
	await db.exec("ALTER USER root WITH PASSWORD 'pw'");
	const closed = await serve(db, { host: "0.0.0.0", port: 0 });
	await closed.close();
});

test("TLS", async (t) => {
	const dir = await tempDir(t);
	execFileSync(
		"openssl",
		[
			"req",
			"-x509",
			"-newkey",
			"ec",
			"-pkeyopt",
			"ec_paramgen_curve:prime256v1",
			"-nodes",
			"-keyout",
			join(dir, "key.pem"),
			"-out",
			join(dir, "cert.pem"),
			"-days",
			"2",
			"-subj",
			"/CN=localhost",
			"-addext",
			"subjectAltName=DNS:localhost",
		],
		{ stdio: "ignore" },
	);
	const cert = readFileSync(join(dir, "cert.pem"));
	const { connect } = await start(t, { tls: { cert, key: readFileSync(join(dir, "key.pem")) }, requireTls: true });
	const c = await connect({ host: "localhost", ssl: { ca: cert, servername: "localhost" } });
	assert.deepEqual((await c.query("SELECT 1"))[0]!.rows, [["1"]]);
	await assert.rejects(connect({ ssl: false }), /TLS/);
});

test("clients see what others write, and a dropped connection leaves nothing behind", async (t) => {
	const { db, connect } = await start(t);
	const a = await connect();
	const b = await connect();
	await a.query("CREATE TABLE t (id int); CREATE MATERIALIZED VIEW n AS SELECT count(*) AS n FROM t");
	await Promise.all(Array.from({ length: 50 }, (_, i) => (i % 2 ? a : b).query(`INSERT INTO t VALUES (${i})`)));
	await b.query("FLUSH");
	assert.deepEqual((await a.query("SELECT n FROM n"))[0]!.rows, [["50"]]);
	const before = db.engine.sessions.size;
	await a.close();
	await new Promise((r) => setTimeout(r, 50));
	assert.equal(db.engine.sessions.size, before - 1);
	assert.deepEqual((await b.query("SELECT 1"))[0]!.rows, [["1"]]);
});

test("a client above the limit is told so", async (t) => {
	const { connect } = await start(t, { maxConnections: 2 });
	const first = await connect();
	await connect();
	await assert.rejects(connect(), { code: SqlState.TooManyConnections });
	await first.close();
	await until("a free place", () =>
		connect().then(
			() => true,
			() => false,
		),
	);
});

test("psql describes a table", { skip: !hasPsql() }, async (t) => {
	const { server, db } = await start(t);
	await db.exec("CREATE TABLE visits (id int PRIMARY KEY, name varchar NOT NULL DEFAULT 'x'); CREATE INDEX by_name ON visits (name)");
	await db.exec("CREATE VIEW names AS SELECT name FROM visits");
	const psql = async (command: string) => {
		const args = ["-h", "127.0.0.1", "-p", String(server.port), "-U", "root", "-d", "dev", "-X", "-A", "-P", "footer=off", "-c", command];
		return (await promisify(execFile)("psql", args)).stdout.trim();
	};
	assert.equal(
		await psql("\\d visits"),
		`Table "public.visits"\nColumn|Type|Collation|Nullable|Default\nid|integer|||\nname|character varying||not null|'x'\nIndexes:\n    "visits" PRIMARY KEY, btree (id)\n    "by_name" CREATE INDEX by_name ON visits(name)`,
	);
	// The title is "List of tables" from version 18 on.
	assert.match(await psql("\\dt v*"), /^List of (relations|tables)\nSchema\|Name\|Type\|Owner\npublic\|visits\|table\|root$/);
	assert.match(await psql("\\dx"), /List of installed extensions|Did not find any extensions/);
	assert.match(await psql("\\d+ names"), /View definition:\nSELECT name FROM visits/);
	assert.match(await psql("\\sv names"), /CREATE OR REPLACE VIEW public.names AS/);
	assert.deepEqual(
		(await db.query("SELECT * FROM pg_class WHERE relname = 'visits'")).columns.length,
		12,
		"as many columns as in RisingWave",
	);
	assert.equal((await db.query("SELECT 1 FROM rw_catalog.rw_relations WHERE name = 'pg_policy'")).rows.length, 0);
});

test("what psql 18 asks for a table can be answered", async (t) => {
	const { db } = await start(t);
	await db.exec("CREATE TABLE visits (id int PRIMARY KEY)");
	const keys = `SELECT conname, conrelid::pg_catalog.regclass AS ontable, pg_catalog.pg_get_constraintdef(oid, true) AS condef
		FROM pg_catalog.pg_constraint c
		WHERE confrelid IN (SELECT pg_catalog.pg_partition_ancestors('1') UNION ALL VALUES ('visits'::pg_catalog.regclass))
		AND contype = 'f' AND conparentid = 0 ORDER BY conname`;
	assert.deepEqual((await db.query(keys)).rows, []);
	const extensions = `SELECT e.extname, ae.default_version FROM pg_catalog.pg_extension e
		LEFT JOIN pg_catalog.pg_available_extensions() ae(name, default_version, comment) ON ae.name = e.extname`;
	assert.deepEqual((await db.query(extensions)).columns, [
		{ name: "extname", type: "character varying" },
		{ name: "default_version", type: "character varying" },
	]);
});

test("the server can close while a query runs", async (t) => {
	const { server, connect } = await start(t);
	const c = await connect();
	const waiting = assert.rejects(c.query("SELECT pg_sleep(30)"));
	await new Promise((r) => setTimeout(r, 100));
	const from = performance.now();
	await server.close();
	await waiting;
	assert.ok(performance.now() - from < 2000);
});

test("a copy goes in and comes out", { skip: !hasPsql() }, async (t) => {
	const { server } = await start(t);
	const psql = (args: string[], input = "") => execFileAsync("psql", ["-At", "-v", "ON_ERROR_STOP=1", server.url, ...args], input);
	await psql(["-c", "CREATE TABLE t (id int, v varchar, a int[])"]);
	assert.equal((await psql(["-c", "COPY t FROM STDIN"], "1\ta\\tb\t{1,2}\n2\t\\N\t\\N\n")).trim(), "COPY 2");
	await psql(["-c", "COPY t (id, v) FROM STDIN WITH (FORMAT csv, HEADER)"], 'id,v\n3,"x, ""y"""\n4,\n5,""\n');
	await psql(["-c", "FLUSH"]);
	assert.equal(
		await psql(["-c", "COPY (SELECT * FROM t ORDER BY id) TO STDOUT"]),
		'1\ta\\tb\t{1,2}\n2\t\\N\t\\N\n3\tx, "y"\t\\N\n4\t\\N\t\\N\n5\t\t\\N\n',
	);
	assert.equal(
		await psql(["-c", "COPY (SELECT id, v FROM t ORDER BY id) TO STDOUT WITH (FORMAT csv, HEADER)"]),
		'id,v\n1,a\tb\n2,\n3,"x, ""y"""\n4,\n5,""\n',
	);
	await assert.rejects(psql(["-c", "COPY t FROM STDIN"], "7\tx\t{}\nx\ty\t{}\n"), /line 2/);
	await psql(["-c", "FLUSH"]);
	assert.equal((await psql(["-c", "SELECT count(*) FROM t"])).trim(), "5");
});

test("what goes wrong in a copy is told", async (t) => {
	const { db, connect } = await start(t);
	const c = await connect();
	await db.exec("CREATE TABLE t (id int, v varchar)");
	const out = async (sql: string) => {
		let text = "";
		const { commandTag } = await c.copyTo(sql, (chunk) => void (text += chunk));
		return [text, commandTag];
	};
	await assert.rejects(out("COPY (SELECT 1/0) TO STDOUT"), { code: SqlState.DivisionByZero });
	await assert.rejects(out("COPY nope TO STDOUT"), { code: SqlState.UndefinedTable });
	for (const o of ["FORMAT binary", "FORMAT csv, QUOTE '#'", "FORMAT csv, FORCE_QUOTE *"])
		await assert.rejects(out(`COPY t TO STDOUT WITH (${o})`), { code: SqlState.FeatureNotSupported }, o);
	const load = (text: string) => c.copyFrom(`COPY t FROM STDIN WITH (FORMAT csv, QUOTE '"', ENCODING 'UTF8')`, [Buffer.from(text)]);
	await assert.rejects(load('1,ok\n2,"abc\n'), {
		code: SqlState.BadCopyFileFormat,
		message: /line 2 of the COPY data has a quote that is not closed/,
	});
	await assert.rejects(load("1,ok\n2\n"), { code: SqlState.BadCopyFileFormat });
	await load('1,"a\nb"\n2,c\n');
	await db.flush();
	// The number counts rows, not lines.
	assert.deepEqual(await out("COPY (SELECT * FROM t ORDER BY id) TO STDOUT WITH (FORMAT csv, HEADER)"), [
		'id,v\n1,"a\nb"\n2,c\n',
		"COPY 2",
	]);
});

test("a prepared statement tells when its columns have changed", async (t) => {
	const { db, connect } = await start(t);
	const c = await connect();
	await db.exec("CREATE TABLE t (id int PRIMARY KEY)");
	const statement = await c.prepare("SELECT * FROM t");
	assert.deepEqual((await statement.execute())[0]!.rows, []);
	await db.exec("ALTER TABLE t ADD COLUMN v varchar");
	// Drivers know this code and message.
	await assert.rejects(statement.execute(), { code: "0A000", message: "cached plan must not change result type" });
	const again = await c.prepare("SELECT * FROM t");
	assert.equal((await again.execute())[0]!.columns.length, 2);
});

function hasPsql(): boolean {
	try {
		execFileSync("psql", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

async function execFileAsync(command: string, args: string[], input: string): Promise<string> {
	const { spawn } = await import("node:child_process");
	const p = spawn(command, args, { stdio: "pipe" });
	let out = "";
	let err = "";
	p.stdout.on("data", (d) => (out += d));
	p.stderr.on("data", (d) => (err += d));
	p.stdin.end(input);
	const code = await new Promise((resolve) => p.on("close", resolve));
	if (code !== 0) throw new Error(err);
	return out;
}

test("the engine is closed only by its owner", async () => {
	const db = await RisingWave.open();
	const server = await serve(db, { port: 0 });
	await server.close();
	assert.deepEqual((await db.query("SELECT 1 AS x")).rows, [{ x: 1 }]);
	await db.close();
});
