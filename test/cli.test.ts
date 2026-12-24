import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { PostgresProtocolClient } from "postgres-protocol";
import { tempDir } from "./helpers.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

function start(
	t: TestContext,
	...args: string[]
): { p: ChildProcess; out: () => string; url: Promise<string>; done: Promise<number | null> } {
	const p = spawn(process.execPath, [...process.execArgv.filter((a) => a !== "--test"), "--no-warnings", CLI, ...args], {
		stdio: ["ignore", "pipe", "pipe"],
	});
	t.after(() => p.kill("SIGKILL"));
	let out = "";
	const done = new Promise<number | null>((resolve) => p.on("close", resolve));
	const url = new Promise<string>((resolve) => {
		const read = (data: Buffer) => {
			out += data;
			const m = /Listening on (\S+)/.exec(out);
			if (m !== null) resolve(m[1]!);
		};
		p.stdout!.on("data", read);
		p.stderr!.on("data", read);
		p.on("close", () => resolve(""));
	});
	return { p, out: () => out, url, done };
}

test("the command runs a server that keeps its data", async (t) => {
	const dir = await tempDir(t);
	const sql = join(dir, "start.sql");
	await writeFile(
		sql,
		"CREATE TABLE IF NOT EXISTS t (id int PRIMARY KEY); CREATE MATERIALIZED VIEW IF NOT EXISTS m AS SELECT count(*) AS n FROM t;",
	);
	const args = ["--data-dir", join(dir, "data"), "--port", "0", "--epoch-ms", "20", "--run", sql];
	for (const expected of [2, 4]) {
		const { p, out, url, done } = start(t, ...args);
		const { port } = new URL(await url);
		const client = await PostgresProtocolClient.connect({ host: "127.0.0.1", port: Number(port), user: "root", database: "dev" });
		await client.query(`INSERT INTO t VALUES (${expected}), (${expected + 1})`);
		await client.query("FLUSH");
		assert.deepEqual((await client.query("SELECT n FROM m"))[0]!.rows, [[String(expected)]]);
		await client.close();
		p.kill("SIGTERM");
		assert.equal(await done, 0, out());
	}
});

test("wrong options are refused", async (t) => {
	for (const [args, message] of [
		[["--nope"], /--nope/],
		[["--port", "x"], /--port takes a number/],
		[["--auth", "none"], /password or trust/],
		[["--tls-cert", "x"], /belong together/],
	] as const) {
		const { out, done } = start(t, ...args);
		assert.equal(await done, 2);
		assert.match(out(), message);
	}
	const open = start(t, "--host", "0.0.0.0", "--port", "0");
	assert.equal(await open.done, 1);
	assert.match(open.out(), /password/);
});

test("help and version", async (t) => {
	const help = start(t, "--help");
	assert.equal(await help.done, 0);
	assert.match(help.out(), /--data-dir/);
	const version = start(t, "--version");
	assert.equal(await version.done, 0);
	const { version: expected } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
	assert.equal(version.out().trim(), expected);
});
