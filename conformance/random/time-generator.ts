import { Random } from "./generator.ts";

const TABLES = ["w0", "w1"];
const SIZES = ["20 minutes", "30 minutes", "1 hour"];
const FRAMES = [
	"",
	"",
	" rows between 1 preceding and current row",
	" rows between 2 preceding and 1 preceding",
	" rows between unbounded preceding and current row",
	" rows between current row and 1 following",
	" rows between 1 preceding and 1 following",
];
const AGGREGATES = [
	"count(*)",
	"sum(a)",
	"min(b)",
	"max(n)",
	"count(distinct b)",
	"sum(n)",
	"max(ts)",
	"min(s)",
	"avg(a)",
	"string_agg(s, ',' order by id)",
	"first_value(b order by id)",
	"last_value(s order by id)",
	"count(s) filter (where a > 1)",
	"array_agg(a order by id)",
	"percentile_cont(0.5) within group (order by a)",
	"mode() within group (order by b)",
];
const CONDITIONS = ["a > 0", "b <> 2", "s in ('a', 'b')", "n is not null", "a + b < 5"];

/** Makes streaming queries that work with event time, over append-only tables with a watermark, and rows that arrive late now and then. */
export class TimeGenerator {
	private readonly random: Random;
	private rows = 0;
	private clock = 0;

	constructor(seed: number) {
		this.random = new Random(seed);
	}

	setup(): string[] {
		const { random } = this;
		const delay = random.pick(["20 minutes", "5 minutes"]);
		return [
			...TABLES.map(
				(t) =>
					`create table ${t} (id int, a int, b int, s varchar, n numeric, ts timestamp, watermark for ts as ts - interval '${delay}') append only`,
			),
			"create table dim (id int primary key, name varchar)",
			"insert into dim values (0, 'zero'), (1, 'one'), (2, 'two')",
			...(random.chance(0.5) ? random.times(4, () => this.change()) : []),
		];
	}

	change(): string {
		const { random } = this;
		if (random.chance(0.1)) return `insert into dim values (${random.below(4)}, 'x${random.below(100)}')`;
		const table = random.pick(TABLES);
		const row = () => {
			this.clock += random.below(9);
			const minute = Math.max(0, this.clock - (random.chance(0.25) ? random.below(45) : random.below(6)));
			const time = `'2024-01-01 ${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}:${String(this.rows % 60).padStart(2, "0")}'`;
			return `(${this.rows++}, ${random.chance(0.1) ? "null" : random.below(4)}, ${random.below(4)}, ${random.pick(["'a'", "'b'", "'c'", "null"])}, ${random.pick(["1.5", "2", "null", "-1"])}, ${random.chance(0.05) ? "null" : time})`;
		};
		return `insert into ${table} values ${random.times(1 + random.below(5), row).join(", ")}`;
	}

	/** A streaming query. It may not work as a batch query. */
	statement(): string {
		const { random } = this;
		const table = random.pick(TABLES);
		const size = random.pick(SIZES);
		const tumble = (t: string) => `tumble(${t}, ts, interval '${size}')`;
		const window = random.chance(0.65)
			? tumble(table)
			: `hop(${table}, ts, interval '10 minutes', interval '${random.pick(["20 minutes", "30 minutes"])}')`;
		const where = random.maybe(` where ${random.pick(CONDITIONS)}`);
		const close = random.maybe(" emit on window close", 0.7);
		const results = random.times(1 + random.below(3), (i) => `${random.pick(AGGREGATES)} as c${i}`).join(", ");
		const frame = random.pick(FRAMES);
		const [left, right] = random.pick([
			["w0", "w1"],
			["w1", "w0"],
		]) as [string, string];
		const both = "(select id, ts, a from w0 union all select id, ts, b from w1)";
		return random.one(
			() => {
				const key = random.pick(["", ", a", ", s", ", window_end"]);
				return `select window_start${key}, ${results} from ${window}${where} group by window_start${key}${random.maybe(" having count(*) > 1", 0.2)}${close}`;
			},
			() => `select ts, a, ${results} from ${table} group by ts, a${close}`,
			() => `select date_trunc('hour', ts) as h, ${results} from ${table} group by date_trunc('hour', ts)${close}`,
			() => {
				const [f, own] = random.pick([
					...["row_number()", "rank()", "dense_rank()", "lag(b)", "lead(b)", "lag(s, 2)"].map((x) => [x, ""]),
					...["sum(a)", "count(*)", "max(n)", "first_value(b)", "last_value(b)", "min(id)"].map((x) => [x, frame]),
				]) as [string, string];
				return `select id, a, ts, ${f} over (partition by a order by ts, id${own}) as r from ${table}${where}`;
			},
			// The order within a partition has to be the time alone here. No two rows have the same.
			() => {
				const call = () =>
					random.pick([
						"row_number()",
						"lag(b)",
						"lag(s, 2)",
						"lead(b)",
						`sum(a)`,
						"count(*)",
						"max(n)",
						"first_value(b)",
						"last_value(id)",
					]);
				const own = (f: string, i: number) =>
					`${f} over (partition by ${key} order by ts${/^(row|lag|lead)/.test(f) ? "" : frame}) as c${i}`;
				const key = random.pick(["a", "b", "s"]);
				return `select id, ${key}, ts, ${random.times(1 + random.below(2), (i) => own(call(), i)).join(", ")} from ${table} where ts is not null${random.maybe(` and ${random.pick(CONDITIONS)}`)} emit on window close`;
			},
			() =>
				`select id, ts, sum(b) over (partition by a order by ts range between ${random.pick(["interval '20 minutes' preceding and current row", "interval '10 minutes' preceding and interval '10 minutes' following"])}) as r from ${table}`,
			() =>
				`select l.id as lid, r.id as rid, l.ts from ${left} l ${random.pick(["join", "left join"])} ${right} r on l.a = r.a and l.ts >= r.ts - interval '10 minutes' and l.ts <= r.ts + interval '20 minutes'`,
			() => {
				const counted = (t: string, e: string) => `(select window_start, a, ${e} as c from ${tumble(t)} group by window_start, a)`;
				return `select l.window_start, l.a, l.c as x, r.c as y from ${counted("w0", "count(*)")} l ${random.pick(["join", "left join", "full join"])} ${counted("w1", "max(b)")} r on l.window_start = r.window_start and l.a = r.a`;
			},
			// A full join that waits for its window stops RisingWave altogether.
			() =>
				`select l.id as lid, r.id as rid, l.window_start from ${tumble("w0")} l ${random.pick(["join", "left join"])} ${tumble("w1")} r on l.window_start = r.window_start and l.a = r.a${close}`,
			() =>
				`select h, count(*) as n, sum(c) as t from (select window_start, date_trunc('hour', window_start) as h, a, count(*) as c from tumble(${table}, ts, interval '20 minutes') group by window_start, a) x group by h${close}`,
			() =>
				`select window_start, id, rn from (select *, row_number() over (partition by window_start order by ${random.pick(["b desc, id", "ts, id", "n, id"])}) as rn from ${tumble(table)}) x where rn <= ${1 + random.below(3)}`,
			() =>
				`select id, a, b from (select *, row_number() over (partition by ${random.pick(["a", "b", "s"])} order by ${random.pick(["ts, id", "ts desc, id", "b, id desc"])}) as rn from ${table}) x where rn = 1`,
			() => `select distinct on (a) a, id, ts from ${table} order by a, ts${random.maybe(" desc")}, id`,
			() => `with u as ${both} select window_start, count(*) as n, sum(a) as c from ${tumble("u")} group by window_start${close}`,
			() =>
				`select l.id, l.a, r.name from ${table} l ${random.pick(["join", "left join"])} dim for system_time as of proctime() r on l.a = r.id${random.maybe(" where l.b > 0")}`,
			() => `select a, max(ts) as m, min(ts) as l from ${table} group by a`,
			() => `select id, ts, a from ${table} where ts > '2024-01-01 01:00:00'::timestamp`,
			() => `select ts, id, a from ${table} order by ts, id limit ${1 + random.below(4)}`,
			() => `select ts, id from ${table}${where} emit on window close`,
		);
	}
}
