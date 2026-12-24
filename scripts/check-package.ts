/**
 * Packs the package, installs it into an empty project and uses it there as others would:
 * from a strict TypeScript program with both ways to resolve modules, from JavaScript, and
 * from the command line.
 *
 *     npm run build && node scripts/check-package.ts
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const work = mkdtempSync(join(tmpdir(), "rwts-package-"));
const run = (command: string, args: string[], cwd = work) => {
	try {
		return execFileSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 180_000 });
	} catch (error) {
		const { stdout, stderr } = error as { stdout: string; stderr: string };
		throw new Error(`${command} ${args.join(" ")} failed:\n${stdout}${stderr}`);
	}
};

const program = `
import assert from "node:assert/strict";
import { DataType, Decimal, RisingWave, RisingWaveError, SqlState, type ChangeBatch, type SourceConnector } from "risingwave-typescript";
import { SqlState as Same } from "risingwave-typescript/errors";
import { serve, webhookHandler } from "risingwave-typescript/server";

interface Total { customer: string; n: bigint; total: Decimal }
const numbers: SourceConnector = { async *read() { yield { rows: [{ v: 1 }, { v: 2 }], offset: "2" }; } };
const db = await RisingWave.open({ epochMs: 20, sources: { numbers }, functions: { twice: (x: number) => 2 * x } });
await db.exec("CREATE TABLE t (id int PRIMARY KEY, customer varchar, amount numeric)");
await db.exec("CREATE MATERIALIZED VIEW totals AS SELECT customer, count(*) AS n, sum(amount) AS total FROM t GROUP BY customer");
await db.insert("t", [{ id: 1, customer: "a", amount: "1.50" }, { id: 2, customer: "a", amount: 2 }]);
const { rows } = await db.query<Total>("SELECT * FROM totals WHERE customer = $1", ["a"]);
assert.equal(rows[0]?.n, 2n);
assert.ok(rows[0]?.total instanceof Decimal);
assert.equal(String(rows[0].total), "3.50");
const batches: ChangeBatch<Total>[] = [];
for await (const batch of db.subscribe<Total>("totals")) { batches.push(batch); break; }
assert.equal(batches[0]?.changes.length, 1);
await assert.rejects(db.query("SELECT * FROM nope"), (e: unknown) => e instanceof RisingWaveError && e.code === SqlState.UndefinedTable);
assert.equal(Same, SqlState);
assert.equal(String(DataType.int4), "integer");
const server = await serve(db, { port: 0 });
assert.match(server.url, /^postgres:/);
await server.close();
assert.equal((await webhookHandler(db)(new Request("http://localhost/webhook/dev/public/t", { method: "POST", body: "{}" }))).status, 403);
await db.close();
console.log("works");
`;

try {
	const [packed] = JSON.parse(run("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", work], root)) as [
		{ filename: string; size: number; files: { path: string }[] },
	];
	const names = packed.files.map((f) => f.path);
	for (const wanted of ["README.md", "CHANGELOG.md", "LICENSE", "NOTICE", "docs/sql.md", "dist/index.js", "dist/index.d.ts", "dist/cli.js"])
		assert.ok(names.includes(wanted), `${wanted} is not in the package`);
	for (const name of names) assert.ok(/^(dist|docs)\/|^[A-Z]+(\.md)?$|^package\.json$/.test(name), `${name} should not be in the package`);
	writeFileSync(join(work, "package.json"), JSON.stringify({ name: "user", private: true, type: "module" }));
	run("npm", ["install", "--no-audit", "--no-fund", "--omit=dev", join(work, packed.filename)]);
	writeFileSync(join(work, "program.ts"), program);
	const tsc = join(root, "node_modules/typescript/bin/tsc");
	const common = [
		"--strict",
		"--exactOptionalPropertyTypes",
		"--noUncheckedIndexedAccess",
		"--target",
		"ES2024",
		"--lib",
		"ES2024,ESNext.Disposable",
	];
	const types = ["--typeRoots", join(root, "node_modules/@types"), "--types", "node"];
	// Without skipLibCheck, so that the declarations of the package are checked too.
	run(process.execPath, [tsc, ...common, ...types, "--module", "ESNext", "--moduleResolution", "bundler", "--noEmit", "program.ts"]);
	run(process.execPath, [tsc, ...common, ...types, "--module", "NodeNext", "--outDir", "out", "program.ts"]);
	assert.equal(run(process.execPath, [join(work, "out/program.js")]).trim(), "works");
	const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string };
	assert.match(run("npx", ["--no-install", "risingwave-typescript", "--version"]), new RegExp(version.replaceAll(".", "\\.")));
	assert.match(run("npx", ["--no-install", "risingwave-typescript", "--help"]), /--data-dir/);
	console.log(`${packed.filename}: ${names.length} files, ${(packed.size / 1e6).toFixed(1)} MB, works in an empty project`);
} finally {
	rmSync(work, { recursive: true, force: true });
}
