/**
 * Runs random queries on this engine and on a server, and compares the answers.
 *
 *     node conformance/random.ts --server host:port [--kind queries|time|functions] [--seeds 1-10] [--count 30] [--rounds 5] [--only name]
 *
 * With `queries` and `time` every query becomes a materialized view on both, which is compared
 * again after each round of random changes. With `functions` every function is called with
 * random arguments, and every type is cast to every other one.
 */
import { parseArgs } from "node:util";
import { type Answer, differs, onlyIn } from "./random/compare.ts";
import { functionCalls } from "./random/functions.ts";
import { QueryGenerator, Random } from "./random/generator.ts";
import { TimeGenerator } from "./random/time-generator.ts";
import { type Connection, ours, server, type Target } from "./run.ts";

const SESSIONS = 3;
const show = (a: Answer) => (typeof a === "string" ? a : `${a.length} rows`);

async function answer(c: Connection, sql: string): Promise<Answer> {
	try {
		return (await c.run(sql)).rows.map((r) => r.map((v) => v ?? "NULL").join("|"));
	} catch (error) {
		return `error: ${(error as Error).message.replace(/\s+/g, " ").slice(-200)}`;
	}
}

/** Runs statements on a few sessions of the server at a time, since it is slow to create a view. */
async function answers(sessions: readonly Connection[], statements: readonly string[]): Promise<Answer[]> {
	const out: Answer[] = [];
	let next = 0;
	await Promise.all(
		sessions.map(async (s) => {
			while (next < statements.length) {
				const i = next++;
				out[i] = await answer(s, statements[i]!);
			}
		}),
	);
	return out;
}

interface Report {
	same: number;
	/** Statements that both engines refuse. */
	refused: number;
	/** Statements that work here only. */
	more: number;
	readonly problems: string[];
}

function compare(report: Report, title: string, theirs: Answer, mine: Answer): boolean {
	if (typeof theirs === "string") {
		if (typeof mine === "string") report.refused++;
		else report.more++;
		return true;
	}
	if (typeof mine !== "string" && !differs(theirs, mine)) {
		report.same++;
		return true;
	}
	const detail =
		typeof mine === "string" ? `   ours: ${mine}` : `   only theirs: ${onlyIn(theirs, mine)}\n   only ours: ${onlyIn(mine, theirs)}`;
	report.problems.push(`${title}\n${detail}`);
	return false;
}

async function views(kind: "queries" | "time", seed: number, count: number, rounds: number, there: Target, report: Report): Promise<void> {
	const here = await ours(false);
	const mine = await here.connect("fuzz");
	const theirs = await Promise.all(Array.from({ length: SESSIONS }, (_, i) => there.connect(`fuzz${i}`)));
	const schema = `random_${kind}_${seed}`;
	await theirs[0]!.run(`create schema ${schema}`);
	for (const c of theirs) for (const sql of [`set search_path = ${schema}`, "set streaming_parallelism = 1"]) await c.run(sql);
	for (const c of [mine, ...theirs]) await c.run("set rw_implicit_flush = true");
	const change = async (sql: string) => {
		const [a, b] = [await answer(theirs[0]!, sql), await answer(mine, sql)];
		if ((typeof a === "string") !== (typeof b === "string")) report.problems.push(`${sql}\n   theirs: ${show(a)}\n   ours: ${show(b)}`);
		return typeof b !== "string";
	};
	const queries = kind === "queries" ? new QueryGenerator(seed) : null;
	const generator = queries ?? new TimeGenerator(seed);
	for (const sql of generator.setup()) await change(sql);
	const all: { name: string; sql: string }[] = [];
	for (let i = 0; i < 3 && queries !== null; i++) {
		const { sql, use } = queries.view(`base${i}`);
		if (!(await change(`create materialized view base${i} as ${sql}`))) continue;
		use();
		all.push({ name: `base${i}`, sql });
	}
	const statements = Array.from({ length: count }, () => generator.statement());
	if (queries !== null)
		for (const [i, a] of (await answers(theirs, statements)).entries())
			compare(report, `query: ${statements[i]}`, a, await answer(mine, statements[i]!));
	const created = await answers(
		theirs,
		statements.map((sql, i) => `create materialized view v${i} as ${sql}`),
	);
	for (const [i, sql] of statements.entries()) {
		if (
			compare(report, `create view: ${sql}`, created[i]!, await answer(mine, `create materialized view v${i} as ${sql}`)) &&
			typeof created[i] !== "string"
		)
			all.push({ name: `v${i}`, sql });
	}
	for (const name of queries?.tables ?? []) all.push({ name, sql: name });
	for (let round = 1; round <= rounds; round++) {
		for (let i = 0; i < (queries === null ? 1 : 6); i++) await change(generator.change());
		const got = await answers(
			theirs,
			all.map((v) => `select * from ${v.name}`),
		);
		for (const [i, v] of [...all.entries()].reverse()) {
			if (!compare(report, `view after round ${round}: ${v.sql}`, got[i]!, await answer(mine, `select * from ${v.name}`))) all.splice(i, 1);
		}
	}
	await theirs[0]!.run(`drop schema ${schema} cascade`);
	await here.close();
}

const { values: options } = parseArgs({
	options: {
		server: { type: "string", default: "127.0.0.1:4566" },
		kind: { type: "string", default: "queries" },
		seeds: { type: "string", default: "1-5" },
		count: { type: "string", default: "30" },
		rounds: { type: "string", default: "5" },
		only: { type: "string" },
	},
});
const [first, last] = options.seeds.split("-").map(Number) as [number, number | undefined];
const total: Report = { same: 0, refused: 0, more: 0, problems: [] };
const there = await server(options.server);
// Views come up faster when the server does not wait a second between barriers.
await (await there.connect("setup")).run("alter system set barrier_interval_ms = 250");
for (let seed = first; seed <= (last ?? first); seed++) {
	const report: Report = { same: 0, refused: 0, more: 0, problems: [] };
	if (options.kind === "functions") {
		const here = await ours(false);
		const mine = await here.connect("fuzz");
		const theirs = await Promise.all(Array.from({ length: SESSIONS }, (_, i) => there.connect(`fuzz${i}`)));
		const calls = functionCalls(new Random(seed), Number(options.count), options.only === undefined ? null : new RegExp(options.only)).map(
			(c) => `select ${c}`,
		);
		for (const [i, a] of (await answers(theirs, calls)).entries()) compare(report, calls[i]!, a, await answer(mine, calls[i]!));
		await here.close();
	} else await views(options.kind === "time" ? "time" : "queries", seed, Number(options.count), Number(options.rounds), there, report);
	console.log(
		`seed ${seed}: ${report.same} the same, ${report.refused} refused by both, ${report.more} work here only, ${report.problems.length} different`,
	);
	for (const p of report.problems) console.log(p);
	for (const k of ["same", "refused", "more"] as const) total[k] += report[k];
	total.problems.push(...report.problems);
}
console.log(
	`total: ${total.same} the same, ${total.refused} refused by both, ${total.more} work here only, ${total.problems.length} different`,
);
await there.close();
process.exit(total.problems.length > 0 ? 1 : 0);
