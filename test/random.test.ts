import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { checkStreams } from "../conformance/check-streams.ts";
import { differs, onlyIn } from "../conformance/random/compare.ts";
import { functionCalls } from "../conformance/random/functions.ts";
import { QueryGenerator, Random } from "../conformance/random/generator.ts";
import { TimeGenerator } from "../conformance/random/time-generator.ts";
import { readSlt, sltFiles } from "../conformance/slt.ts";
import { Decimal, RisingWave, RisingWaveError } from "../src/index.ts";
import { tempDir } from "./helpers.ts";

const same = (view: string[], expected: string[], what: string) => {
	if (differs(view, expected))
		assert.fail(`${what}\n  only in the view: ${onlyIn(view, expected)}\n  only expected: ${onlyIn(expected, view)}`);
};

/** The rows of a query as text. */
async function rowsOf(db: RisingWave, sql: string): Promise<string[]> {
	const { rows } = await db.query(sql);
	return rows.map((r) =>
		Object.values(r)
			.map((v) =>
				v === null
					? "NULL"
					: v instanceof Date
						? v.toISOString()
						: typeof v === "object" && !(v instanceof Decimal)
							? JSON.stringify(v, (_, x) => (typeof x === "bigint" ? String(x) : x))
							: String(v),
			)
			.join("|"),
	);
}

/** What a statement gives, or null when it is refused as it should be. */
async function attempt(db: RisingWave, sql: string): Promise<string[] | null> {
	try {
		return await rowsOf(db, sql);
	} catch (error) {
		assert.ok(error instanceof RisingWaveError && error.code !== "XX000", `${sql}\n${(error as Error).stack}`);
		return null;
	}
}

const inconsistent: string[] = [];
checkStreams((problem) => inconsistent.push(problem));

/** RANDOM_SEEDS=10-60 tries other ones. */
const [first, last] = (process.env.RANDOM_SEEDS ?? "1-5").split("-").map(Number) as [number, number];
const seeds = Array.from({ length: last - first + 1 }, (_, i) => first + i);

for (const seed of seeds) {
	test(`views keep up with random changes and restarts, seed ${seed}`, async (t) => {
		const dataDir = await tempDir(t);
		const random = new Random(seed);
		const generator = new QueryGenerator(seed);
		let db = await RisingWave.open({ dataDir });
		t.after(() => db.close());
		for (const sql of generator.setup()) await db.exec(sql);
		const views = new Map<string, string>();
		for (let i = 0; i < 40; i++) {
			const base = i < 4 ? generator.view(`v${i}`) : null;
			const sql = base?.sql ?? generator.statement();
			if ((await attempt(db, `create materialized view v${i} as ${sql}`)) === null) continue;
			base?.use();
			views.set(`v${i}`, sql);
		}
		assert.ok(views.size > 30);
		const refused = new Set<string>();
		for (let round = 1; round <= 6; round++) {
			for (let i = 0; i < 5; i++) await attempt(db, generator.change());
			if (random.chance(0.5)) {
				await db.close();
				db = await RisingWave.open({ dataDir });
			}
			for (const [name, sql] of views) {
				// A view has NULL where a query fails, as after an overflow.
				const expected = await attempt(db, sql);
				if (expected === null) refused.add(name);
				else same(await rowsOf(db, `select * from ${name}`), expected, `round ${round}, ${name}: ${sql}`);
			}
		}
		assert.deepEqual(
			db.problems.filter((p) => !refused.has(p.source)),
			[],
		);
		assert.deepEqual(inconsistent.splice(0), []);
	});
}

for (const seed of seeds) {
	test(`views over event time survive restarts, seed ${seed}`, async (t) => {
		const dataDir = await tempDir(t);
		const generator = new TimeGenerator(seed);
		// The same work in one database that is never closed.
		const whole = await RisingWave.open();
		t.after(() => whole.close());
		let db = await RisingWave.open({ dataDir });
		t.after(() => db.close());
		for (const sql of generator.setup()) for (const d of [db, whole]) await d.exec(sql);
		const statements = Array.from({ length: 30 }, () => generator.statement());
		for (const [i, sql] of statements.entries()) for (const d of [db, whole]) await d.exec(`create materialized view v${i} as ${sql}`);
		for (let round = 1; round <= 12; round++) {
			const change = generator.change();
			for (const d of [db, whole]) await d.exec(change);
			if (round % 3 === 0) {
				await db.close();
				db = await RisingWave.open({ dataDir });
			}
			for (const [i, sql] of statements.entries())
				same(await rowsOf(db, `select * from v${i}`), await rowsOf(whole, `select * from v${i}`), `round ${round}, v${i}: ${sql}`);
		}
		assert.deepEqual(db.problems, []);
		assert.deepEqual(inconsistent.splice(0), []);
	});
}

test("functions refuse odd arguments with a proper error", async (t) => {
	const db = await RisingWave.open();
	t.after(() => db.close());
	const calls = functionCalls(new Random(1), 4);
	assert.ok(calls.length > 2000);
	let good = 0;
	for (const c of calls) if ((await attempt(db, `select ${c}`)) !== null) good++;
	assert.ok(good > calls.length / 2);
});

test("damaged statements are refused with a proper error", async (t) => {
	const root = join(import.meta.dirname, "sql");
	const statements = sltFiles(root, ["."]).map((f) => readSlt(f).map((r) => r.sql));
	const words = statements.flat().join(" ").split(/\s+/);
	const odd = [
		"null",
		"-1",
		"''",
		"9223372036854775807",
		"'x'",
		"(select 1)",
		"*",
		"1e300",
		"array[1]",
		"$1",
		"\0",
		"'",
		'"',
		"$$",
		"\u{1f600}",
	];
	const random = new Random(first);
	const damaged = (sql: string): string => {
		const parts = sql.match(/\w+|\s+|'[^']*'|[^\w\s]/g) ?? [];
		for (let n = 1 + random.below(3); n > 0 && parts.length > 0; n--) {
			const at = random.below(parts.length);
			const other = random.below(parts.length);
			switch (random.below(5)) {
				case 0:
					parts.splice(at, 1 + random.below(3));
					break;
				case 1:
					parts[at] = random.pick(words);
					break;
				case 2:
					parts.splice(at, 0, parts[other]!);
					break;
				case 3:
					parts[at] = random.pick(odd);
					break;
				default:
					[parts[at], parts[other]] = [parts[other]!, parts[at]!];
			}
		}
		return parts.join("");
	};
	for (const file of statements)
		for (let round = 0; round < 10; round++) {
			const db = await RisingWave.open({ settings: { statement_timeout: "1s" } });
			t.after(() => db.close());
			// Most statements stay whole, so that there is something for the others to work on.
			for (const sql of file) await attempt(db, random.below(3) === 0 ? damaged(sql) : sql);
			await db.close();
		}
});
