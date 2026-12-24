/**
 * Measures loading, building views, keeping them up to date and querying.
 *
 *     node bench/run.ts [--server host:port] [--rows 1000000] [--only name] [--json file]
 *
 * Without --server the embedded database is measured. With it, any server that speaks the
 * protocol of PostgreSQL, such as RisingWave or this package's own server.
 */
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

const { values: options } = parseArgs({
	options: {
		server: { type: "string" },
		rows: { type: "string", default: "1000000" },
		only: { type: "string" },
		json: { type: "string" },
		"data-dir": { type: "string" },
		dialect: { type: "string", default: "risingwave" },
	},
});
const N = Number(options.rows);
const AUCTIONS = Math.max(100, Math.floor(N / 100));
const postgres = options.dialect === "postgres";

interface Client {
	/** Runs a statement and gives the number of rows. */
	run(sql: string): Promise<number>;
	close(): Promise<void>;
}

async function embedded(): Promise<Client> {
	const { RisingWave } = await import("../src/index.ts");
	const db = await RisingWave.open(options["data-dir"] === undefined ? {} : { dataDir: options["data-dir"] });
	return { run: async (sql) => (await db.query(sql)).rows.length, close: () => db.close() };
}

async function connect(address: string): Promise<Client> {
	const { PostgresProtocolClient } = await import("postgres-protocol");
	const [host, port] = address.split(":");
	const user = postgres ? "postgres" : "root";
	const client = await PostgresProtocolClient.connect({ host: host!, port: Number(port), user, database: postgres ? "postgres" : "dev" });
	return {
		run: async (sql) => (await client.query(sql)).at(-1)?.rows.length ?? 0,
		close: async () => void (await (client as unknown as { close(): unknown }).close()),
	};
}

const TABLES = [
	"create table auctions (id int primary key, seller int, category int, reserve bigint)",
	"create table bids (id bigint primary key, auction int, bidder int, price bigint, channel varchar, at timestamp)",
];
/** Bids with some range of ids. */
const bids = (from: number, to: number) =>
	`insert into bids select i, (1 + (i * 7919) % ${AUCTIONS})::int, ((i * 104729) % 50021)::int, 100 + (i * 6007) % 99991, 'channel-' || (i % 8)::varchar, timestamp '2026-01-01' + i * interval '1 second' / 100 from generate_series(${from}::bigint, ${to}::bigint) i`;
const LOAD = {
	auctions: `insert into auctions select i, (i * 31) % 997, i % 20, (i * 13) % 1000 from generate_series(1, ${AUCTIONS}) i`,
	bids: bids(1, N),
};
const window = postgres
	? "(select *, date_bin('10 seconds', at, '2026-01-01') as window_start from bids) b"
	: "tumble(bids, at, interval '10 seconds')";
/** In the manner of the Nexmark queries. */
const QUERIES: Record<string, string> = {
	filter: "select id, auction, price * 89 / 100 as price from bids where auction % 123 = 0",
	"count by channel": "select channel, count(*) as n, sum(price) as total, max(price) as high from bids group by channel",
	"count by auction": "select auction, count(*) as n, avg(price) as mean, max(price) as high from bids group by auction",
	"join and group":
		"select a.category, count(*) as n, sum(b.price) as total from bids b join auctions a on b.auction = a.id where b.price > a.reserve group by a.category",
	windows: `select window_start, auction, count(*) as n from ${window} group by window_start, auction`,
	"distinct bidders": "select channel, count(distinct bidder) as bidders from bids group by channel",
	"top 3 per auction":
		"select auction, id, price from (select *, row_number() over (partition by auction order by price desc, id) as rank from bids) t where rank <= 3",
	"highest bids": "select id, price from bids order by price desc, id limit 100",
};
const wanted = (name: string) => options.only === undefined || new RegExp(options.only).test(name);

const results: Record<string, number> = {};
const report = (name: string, value: number, unit: string) => {
	results[name] = value;
	console.log(`${name.padEnd(36)} ${(value >= 100 ? value.toFixed(0) : value.toFixed(2)).padStart(10)} ${unit}`);
};
const timed = async (f: () => Promise<unknown>) => {
	const start = performance.now();
	await f();
	return performance.now() - start;
};
const median = (times: number[]) => times.sort((a, b) => a - b)[times.length >> 1]!;

const client = options.server === undefined ? await embedded() : await connect(options.server);
const run = (sql: string) => client.run(sql);
const flush = postgres ? async () => 0 : () => run("flush");
if (options.server !== undefined && !postgres) await run("alter system set barrier_interval_ms = 100");

for (const sql of ["drop table if exists bids cascade", "drop table if exists auctions cascade", ...TABLES]) await run(sql);
await run(LOAD.auctions);
report(
	"load bids",
	await timed(async () => {
		await run(LOAD.bids);
		await flush();
	}),
	"ms",
);

for (const [name, sql] of Object.entries(QUERIES)) {
	if (!wanted(name)) continue;
	report(`view: ${name}`, await timed(() => run(`create materialized view v as ${sql}`)), "ms");
	const query: number[] = [];
	for (let i = 0; i < 3; i++) query.push(await timed(() => run(sql)));
	report(`query: ${name}`, median(query), "ms");
	await run("drop materialized view v");
}

if (!postgres && wanted("change")) {
	const names = Object.keys(QUERIES);
	for (const [i, name] of names.entries()) await run(`create materialized view v${i} as ${QUERIES[name]}`);
	const single: number[] = [];
	for (let i = 1; i <= 30; i++) {
		single.push(
			await timed(async () => {
				await run(`insert into bids values (${N + i}, ${i}, ${i}, 5000, 'channel-1', timestamp '2026-02-01')`);
				await flush();
			}),
		);
	}
	report("change: 1 row, 8 views", median(single), "ms");
	let next = N + 1000;
	const many: number[] = [];
	for (let i = 0; i < 5; i++) {
		const from = next;
		next += 20_000;
		many.push(
			await timed(async () => {
				await run(bids(from, next - 1));
				await flush();
			}),
		);
	}
	report("change: 20,000 rows, 8 views", median(many), "ms");
}

if (wanted("lookup")) {
	const at = Object.keys(QUERIES).indexOf("count by auction");
	const lookups = 2000;
	if (postgres || !wanted("change")) await run(`create materialized view v${at} as ${QUERIES["count by auction"]}`);
	if (postgres) await run(`create unique index on v${at} (auction)`);
	const time = await timed(async () => {
		for (let i = 0; i < lookups; i++) await run(`select * from v${at} where auction = ${1 + ((i * 37) % AUCTIONS)}`);
	});
	report("lookups in a view, one by one", (lookups / time) * 1000, "per second");
}
console.log(`memory of this process: ${(process.memoryUsage().rss / 1e6).toFixed(0)} MB`);
if (options.json !== undefined) writeFileSync(options.json, JSON.stringify(results, null, "\t"));
await client.close();
