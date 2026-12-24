import assert from "node:assert/strict";
import { globSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { checkStreams } from "../conformance/check-streams.ts";
import { ours, runFile } from "../conformance/run.ts";

const inconsistent: string[] = [];
checkStreams((problem) => inconsistent.push(problem));

// The results in these files are those of RisingWave, except in `own`. To check them against a server:
//     node conformance/run.ts --server 127.0.0.1:4566 --jobs 1 test/sql/*.slt
const root = join(import.meta.dirname, "sql");

for (const file of globSync("**/*.slt", { cwd: root }).sort()) {
	for (const restarts of [0, 3])
		test(`the statements in ${file}${restarts > 0 ? ", with restarts between them" : ""}`, async (t) => {
			const target = await ours(false, restarts);
			t.after(() => target.close());
			const { failures, passed, fatal } = await runFile(join(root, file), target);
			assert.deepEqual(failures, []);
			assert.equal(fatal, undefined);
			assert.deepEqual(inconsistent.splice(0), []);
			assert.ok(passed > 0);
		});
}
