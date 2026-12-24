/** Kinds of columns the generated queries work with. */
type Kind = "int4" | "int8" | "varchar" | "numeric" | "float8" | "timestamp" | "boolean";

interface Column {
	readonly name: string;
	readonly kind: Kind;
}

interface Relation {
	readonly sql: string;
	readonly columns: readonly Column[];
	/** It is a join, and needs brackets on the right side of another one. */
	readonly join?: boolean;
}

/** Random choices that are the same for the same seed. */
export class Random {
	private state: number;

	constructor(seed: number) {
		this.state = seed | 0;
	}

	/** A number from 0 up to, but not including, 1. */
	next(): number {
		this.state = (this.state + 0x6d2b79f5) | 0;
		let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	}

	below(n: number): number {
		return Math.floor(this.next() * n);
	}

	pick<T>(from: readonly T[]): T {
		return from[this.below(from.length)]!;
	}

	/** Runs one of several functions. */
	one<T>(...from: (() => T)[]): T {
		return this.pick(from)();
	}

	chance(p: number): boolean {
		return this.next() < p;
	}

	maybe(text: string, p = 0.3): string {
		return this.chance(p) ? text : "";
	}

	times<T>(n: number, make: (i: number) => T): T[] {
		return Array.from({ length: n }, (_, i) => make(i));
	}
}

const COLUMNS: readonly Column[] = [
	{ name: "id", kind: "int4" },
	{ name: "a", kind: "int4" },
	{ name: "b", kind: "int4" },
	{ name: "s", kind: "varchar" },
	{ name: "n", kind: "numeric" },
	{ name: "f", kind: "float8" },
	{ name: "ts", kind: "timestamp" },
	{ name: "ok", kind: "boolean" },
];
const NAMES = COLUMNS.map((c) => c.name).join(", ");
const WINDOW: readonly Column[] = [
	{ name: "window_start", kind: "timestamp" },
	{ name: "window_end", kind: "timestamp" },
];
const TABLES = ["t0", "t1", "t2"];
/** Floats are left out where equal values matter. */
const KEYS: readonly Kind[] = ["int4", "int4", "varchar", "numeric", "timestamp", "boolean"];
const KINDS: readonly Kind[] = [...KEYS, "float8"];

/**
 * Makes random queries over three small tables, and random changes to them.
 *
 * Every result is fully determined by the rows of the tables: wherever an order matters, it
 * has no ties. A few shapes for which RisingWave is known to give a wrong answer are left
 * out, such as set operations over an aggregate without GROUP BY.
 */
export class QueryGenerator {
	private readonly random: Random;
	private aliases = 0;
	private rows = 0;
	private readonly live = new Map<string, number[]>(TABLES.map((t) => [t, []]));
	/** Views that later queries read from. */
	private readonly views: { name: string; columns: readonly Column[] }[] = [];

	constructor(seed: number) {
		this.random = new Random(seed);
	}

	/** Creates the tables, some indexes and the first rows. */
	setup(): string[] {
		const { random } = this;
		const types = "id int, a int, b int, s varchar, n numeric, f float8, ts timestamp, ok boolean";
		return [
			`create table t0 (${types}, primary key (id))`,
			`create table t1 (${types})`,
			`create table t2 (${types})`,
			...["create index i0 on t0 (a)", "create index i1 on t1 (b, id) include (s)", "create index i2 on t2 (s)"].filter(() =>
				random.chance(0.6),
			),
			...random.times(12, () => this.change()),
		];
	}

	get tables(): readonly string[] {
		return TABLES;
	}

	/** A view for others to read from, once `use` was called with its name. */
	view(name: string): { sql: string; use: () => void } {
		const { sql, columns } = this.query(1);
		return { sql, use: () => this.views.push({ name, columns: columns.map(({ name, kind }) => ({ name, kind })) }) };
	}

	/** A query of some depth. */
	statement(depth = 2): string {
		return this.query(depth, false).sql;
	}

	/** An INSERT, UPDATE or DELETE. */
	change(): string {
		const { random } = this;
		const table = random.pick(TABLES);
		const live = this.live.get(table)!;
		if (live.length < 4 || random.chance(0.4)) {
			return `insert into ${table} values ${random
				.times(1 + random.below(5), () => {
					live.push(this.rows);
					return this.row(this.rows++);
				})
				.join(", ")}`;
		}
		const other = random.pick(TABLES);
		const base = 1000 * (1 + this.rows++);
		const id = random.pick(live);
		const n = random.below(5);
		return random.one(
			() => {
				const c = random.pick(COLUMNS.slice(1));
				return `update ${table} set ${c.name} = ${this.value(c.kind)} where ${random.pick([`id = ${id}`, `a = ${n}`])}`;
			},
			() => {
				this.live.set(
					table,
					live.filter((x) => x !== id),
				);
				return `delete from ${table} where id = ${id}`;
			},
			// Rows with a key that is there already take the place of the old ones.
			() =>
				`insert into t0 values ${random.times(1 + random.below(3), () => this.row(random.pick([0, ...this.live.get("t0")!]))).join(", ")}`,
			() => `insert into ${table} select id + ${base}, ${NAMES.slice(4)} from ${other} where a = ${n}`,
			() => `insert into ${table} (id, a, s) select ${base} + g, g, 'g' from generate_series(1, ${1 + random.below(3)}) g`,
			() => `update ${table} set a = b, b = a where ${this.scalar("boolean", COLUMNS, 1)}`,
			() => `update ${table} set a = ${n} - a, b = (b + 1) % 4`,
			() => `update ${table} set n = n + 1, f = f * 2, s = s || 'x' where a = ${n}`,
			() => `update ${table} set a = (select max(b) from ${other}) where id = ${id}`,
			() => `update ${table} set ok = not ok where ${this.scalar("boolean", COLUMNS, 1)}`,
			() => `delete from ${table} where a in (select b from ${other} where s = 'a') and b > 1`,
			() => `delete from ${table} where ${this.scalar("boolean", COLUMNS, 2)} and a < 1`,
		);
	}

	private row(id: number): string {
		return `(${id}, ${COLUMNS.slice(1)
			.map((c) => (this.random.chance(0.12) ? "null" : this.value(c.kind)))
			.join(", ")})`;
	}

	private value(kind: Kind): string {
		const { random } = this;
		switch (kind) {
			case "int4":
				return String(random.below(6) - 1);
			case "int8":
				return `${random.below(6) - 1}::int8`;
			case "varchar":
				return random.pick(["'a'", "'b'", "'c'", "'ab'", "''"]);
			case "numeric":
				return `(${random.pick(["0", "1", "1.5", "-2.25", "3.10", "0.1"])})::numeric`;
			case "float8":
				return `(${random.pick(["0", "1", "1.5", "-2.25", "4"])})::float8`;
			case "timestamp":
				return `'2024-01-0${1 + random.below(3)} 0${random.below(4)}:${random.pick(["00", "15", "30", "59"])}:00'::timestamp`;
			case "boolean":
				return random.pick(["true", "false"]);
		}
	}

	private alias(): string {
		return `q${this.aliases++}`;
	}

	/** An expression of some kind over columns. */
	private scalar(kind: Kind, columns: readonly Column[], depth: number): string {
		const { random } = this;
		const own = columns.filter((c) => c.kind === kind);
		if (depth <= 0 || random.chance(0.45)) {
			if (own.length > 0 && random.chance(0.88)) return random.pick(own).name;
			return random.chance(0.05) ? `null::${kind}` : this.value(kind);
		}
		const e = (k: Kind) => this.scalar(k, columns, depth - 1);
		switch (kind) {
			case "int4":
				return random.one(
					() => `(${e(kind)} ${random.pick(["+", "-", "*"])} ${e(kind)})`,
					() => `(${e(kind)} % 3)`,
					() => `length(${e("varchar")})`,
					() => `${random.pick(["coalesce", "greatest", "least", "nullif"])}(${e(kind)}, ${e(kind)})`,
					() => `case when ${e("boolean")} then ${e(kind)} else ${e(kind)} end`,
					() => `abs(${e(kind)})`,
					() => `extract(hour from ${e("timestamp")})::int`,
				);
			case "int8":
				return random.one(
					() => `(${e(kind)} + ${e("int4")})`,
					() => `${e("int4")}::int8`,
				);
			case "varchar":
				return random.one(
					() => `(${e(kind)} || ${e(kind)})`,
					() => `upper(${e(kind)})`,
					() => `${random.pick(["int4", "numeric"] as const) === "int4" ? e("int4") : e("numeric")}::varchar`,
					() => `coalesce(${e(kind)}, ${e(kind)})`,
					() => `case when ${e("boolean")} then ${e(kind)} end`,
					() => `substr(${e(kind)}, 1, 1)`,
					() => `to_char(${e("timestamp")}, 'YYYY-MM-DD HH24:MI')`,
				);
			case "numeric":
				return random.one(
					() => `(${e(kind)} + ${e(kind)})`,
					() => `(${e(kind)} * ${e("int4")})`,
					() => `(${e(kind)} / 4)`,
					() => `round(${e(kind)}, 1)`,
					() => `${e("int4")}::numeric`,
					() => `coalesce(${e(kind)}, 0)`,
				);
			case "float8":
				return random.one(
					() => `(${e(kind)} + ${e("int4")})`,
					() => `(${e(kind)} / 2)`,
					() => `${e("int4")}::float8`,
					() => `abs(${e(kind)})`,
				);
			case "timestamp":
				return random.one(
					() => `(${e(kind)} + interval '1 ${random.pick(["hour", "day"])}')`,
					() => `date_trunc('hour', ${e(kind)})`,
					() => `coalesce(${e(kind)}, ${e(kind)})`,
				);
			case "boolean": {
				const k = random.pick(KINDS.filter((x) => x !== "boolean"));
				return random.one(
					() => `(${e(k)} ${random.pick(["=", "<>", "<", "<=", ">", ">="])} ${e(k)})`,
					() => `(${e(k)} is ${random.maybe("not ", 0.5)}null)`,
					() => `(${e(k)} is ${random.maybe("not ", 0.5)}distinct from ${e(k)})`,
					() => `(${e(kind)} ${random.pick(["and", "or"])} ${e(kind)})`,
					() => `(not ${e(kind)})`,
					() => `(${e(k)} in (${e(k)}, ${this.value(k)}))`,
					() => `(${e("varchar")} like '${random.pick(["a%", "%b", "_", "%"])}')`,
					() => `(${e("int4")} between ${e("int4")} and ${e("int4")})`,
				);
			}
		}
	}

	/** Two columns, one of each side, that have to be equal. */
	private equal(left: readonly Column[], right: readonly Column[]): string | null {
		for (const l of this.random.times(30, () => this.random.pick(left))) {
			const same = right.filter((c) => c.kind === l.kind && c.kind !== "float8");
			if (same.length > 0) return `${l.name} = ${this.random.pick(same).name}`;
		}
		return null;
	}

	/** Something for FROM. Its columns have names like q1.a. */
	private source(depth: number): Relation {
		const { random } = this;
		const alias = this.alias();
		const table = random.pick(TABLES);
		const named = (sql: string, columns: readonly Column[]): Relation => ({
			sql: `${sql} as ${alias}`,
			columns: columns.map((c) => ({ name: `${alias}.${c.name}`, kind: c.kind })),
		});
		const more: readonly Column[] = [...COLUMNS, { name: "g", kind: "int4" }];
		if (this.views.length > 0 && random.chance(0.15)) {
			const view = random.pick(this.views);
			return named(view.name, view.columns);
		}
		if (random.chance(0.06))
			return named(`(select ${NAMES}, generate_series(0, ${random.pick(["a", "b", "2"])}) as g from ${table})`, more);
		if (random.chance(0.05)) return named(`(select ${NAMES}, unnest(array[a, b, id]) as g from ${table})`, more);
		if (random.chance(0.05)) {
			const result = random.pick(["max(y.b)", "count(*)::int", "sum(y.a)::int", "min(y.id)"]);
			const own = COLUMNS.map((c) => `x.${c.name}`).join(", ");
			return named(
				`(select ${own}, g from ${table} x left join lateral (select ${result} as g from ${random.pick(TABLES)} y where y.a = x.${random.pick(["a", "b"])}) z on true)`,
				more,
			);
		}
		if (random.chance(0.12)) return this.first(named);
		const x = random.next();
		if (depth <= 0 || x < 0.45) return named(table, COLUMNS);
		if (x < 0.7) {
			const { sql, columns } = this.query(depth - 1);
			return named(`(${sql})`, columns);
		}
		if (x < 0.78) return named(`tumble(${table}, ts, interval '1 hour')`, [...COLUMNS, ...WINDOW]);
		if (x < 0.82) return named(`hop(${table}, ts, interval '30 minutes', interval '1 hour')`, [...COLUMNS, ...WINDOW]);
		return this.joined(depth);
	}

	/** The first rows of each group, or those that fit best. The columns of the group are not always shown. */
	private first(named: (sql: string, columns: readonly Column[]) => Relation): Relation {
		const { random } = this;
		const [table, other] = [random.pick(TABLES), random.pick(TABLES)];
		const shown = COLUMNS.filter((c) => c.name === "id" || random.chance(0.5));
		const names = shown.map((c) => c.name).join(", ");
		const group = random.pick(["a", "b", "s", "ok", "a, ok", "s, b"]);
		const by = `${random.pick(["a", "b", "n", "ts", "id"])}${random.maybe(" desc", 0.5)}, ${NAMES}`;
		const most = 1 + random.below(3);
		const g: Column = { name: "g", kind: "int4" };
		return random.one(
			() =>
				named(
					`(select ${names} from (select *, row_number() over (partition by ${group} order by ${by}) as r from ${table}) x where r ${random.pick(["=", "<=", "<="])} ${most})`,
					shown,
				),
			() => {
				const rank = random.pick(["rank", "dense_rank", "row_number"]);
				const order = rank === "row_number" ? by : random.pick(["a", "n desc", "ts"]);
				return named(
					`(select ${names}, r::int as g from (select *, ${rank}() over (partition by ${group} order by ${order}) as r from ${table}) x where r ${random.pick(["<=", "=", "between 2 and"])} ${most})`,
					[...shown, g],
				);
			},
			() => named(`(select distinct on (${group}) ${names} from ${table} order by ${group}, ${by})`, shown),
			() =>
				named(
					`(select ${names}, g from ${table} x ${random.pick(["join", "left join"])} lateral (select y.${random.pick(["id", "b"])} as g from ${other} y where y.${random.pick(["a", "b"])} = x.${random.pick(["a", "b"])} order by ${random.maybe("y.b desc, ", 0.5)}y.id, y.a, y.b, y.s, y.n, y.f, y.ts, y.ok limit ${most}) z on true)`,
					[...shown, g],
				),
			// Only t0 has no two rows with the same id.
			() =>
				named(
					`(select ${shown.map((c) => `x.${c.name}`).join(", ")}, y.${random.pick(["id", "b"])} as g from ${table} x asof ${random.pick(["join", "left join"])} t0 y on x.${random.pick(["a", "b"])} = y.${random.pick(["a", "b"])} and x.${random.pick(["id", "ts", "n"]).replace(/.*/, (c) => `${c} ${random.pick([">=", ">", "<=", "<"])} y.${c}`)})`,
					[...shown, g],
				),
		);
	}

	private joined(depth: number): Relation {
		const { random } = this;
		const left = this.source(depth - 1);
		const right = this.source(depth - 1);
		const columns = [...left.columns, ...right.columns];
		const first = this.equal(left.columns, right.columns);
		if (first === null) return left;
		const on = [first];
		if (random.chance(0.2)) on.push(this.equal(left.columns, right.columns)!);
		if (random.chance(0.3)) on.push(this.scalar("boolean", columns, 1));
		const type = random.pick(["join", "join", "left join", "right join", "full join"]);
		return { sql: `${left.sql} ${type} ${right.join ? `(${right.sql})` : right.sql} on ${on.join(" and ")}`, columns, join: true };
	}

	private aggregate(columns: readonly Column[]): { sql: string; kind: Kind } {
		const { random } = this;
		const e = (k: Kind) => this.scalar(k, columns, 1);
		const distinct = random.maybe("distinct ", 0.2);
		const int = e("int4");
		const text = e("varchar");
		const [sql, kind] = random.one<[string, Kind]>(
			() => ["count(*)", "int8"],
			() => [`count(${distinct}${random.pick([int, text])})`, "int8"],
			() => [`sum(${distinct}${int})`, "int8"],
			() => [`sum(${distinct}${e("numeric")})`, "numeric"],
			() => [`sum(coalesce(${e("float8")}, 0))`, "float8"],
			() => [`avg(${int})`, "numeric"],
			() => [`min(${int})`, "int4"],
			() => [`max(${text})`, "varchar"],
			() => [`min(${e("timestamp")})`, "timestamp"],
			() => [`max(${e("numeric")})`, "numeric"],
			() => [`bool_or(coalesce(${e("boolean")}, false))`, "boolean"],
			() => [`bool_and(coalesce(${e("boolean")}, true))`, "boolean"],
			() => [`bit_xor(coalesce(${int}, 0))`, "int4"],
			() => [`string_agg(${text}, ',' order by ${text})`, "varchar"],
			() => [`first_value(${int} order by ${int} desc)`, "int4"],
			() => [`arg_max(${int}, ${int})`, "int4"],
			() => [`percentile_cont(0.5) within group (order by ${e("float8")})`, "float8"],
			() => [`percentile_disc(0.3) within group (order by ${int})`, "int4"],
			() => [`mode() within group (order by ${int})`, "int4"],
		);
		// These keep a 0 or a false in RisingWave when no row is left.
		const keeps = /^(bit_xor|bool_|sum\(coalesce)/.test(sql);
		if (!keeps && random.chance(0.2)) return { kind, sql: `${sql} filter (where ${this.scalar("boolean", columns, 1)})` };
		return random.chance(0.15)
			? random.pick<{ sql: string; kind: Kind }>([
					{ sql: `(array_agg(${int} order by ${int}))[1]`, kind: "int4" },
					{ sql: `jsonb_agg(${int} order by ${int})::varchar`, kind: "varchar" },
					{ sql: `stddev_pop(${int} % 100)::numeric`, kind: "numeric" },
				])
			: { sql, kind };
	}

	private window(columns: readonly Column[]): { sql: string; kind: Kind } {
		const { random } = this;
		const part = columns.filter((c) => c.kind === "int4" || c.kind === "varchar");
		const by = random.chance(0.6) ? `${random.pick(columns.filter((c) => c.kind !== "boolean")).name}${random.maybe(" desc")}, ` : "";
		const over = (frame = "") =>
			`over (${part.length > 0 && random.chance(0.7) ? `partition by ${random.pick(part).name} ` : ""}order by ${by}${columns.map((c) => c.name).join(", ")}${frame})`;
		const int = this.scalar("int4", columns, 1);
		const [sql, kind] = random.one<[string, Kind]>(
			() => [`${random.pick(["row_number", "rank", "dense_rank"])}() ${over()}`, "int8"],
			() => [`lag(${int}) ${over()}`, "int4"],
			() => [`lead(${int}, 2) ${over()}`, "int4"],
			() => [`sum(${int}) ${over()}`, "int8"],
			() => [`count(*) ${over(` rows between ${random.below(3)} preceding and ${random.below(3)} following`)}`, "int8"],
			() => [`count(${int}) ${over(" rows between unbounded preceding and unbounded following exclude current row")}`, "int8"],
			() => [`max(${int}) ${over(" rows between 1 preceding and current row")}`, "int4"],
			() => [`min(${int}) ${over(" rows between 2 preceding and 1 preceding")}`, "int4"],
			() => [`first_value(${int}) ${over()}`, "int4"],
			() => [`last_value(${int}) ${over(" rows between current row and unbounded following")}`, "int4"],
			() => [`avg(${int}) ${over(" rows 2 preceding")}`, "numeric"],
		);
		return { sql, kind };
	}

	/** A condition with a subquery. */
	private subquery(columns: readonly Column[]): string | null {
		const { random } = this;
		const outer = columns.filter((c) => c.kind === "int4").map((c) => c.name);
		if (outer.length === 0) return null;
		const alias = this.alias();
		const inner = COLUMNS.map((c) => ({ name: `${alias}.${c.name}`, kind: c.kind }));
		const from = `from ${random.pick(TABLES)} ${alias}`;
		const mine = random.pick(outer);
		const filter = random.maybe(` and ${this.scalar("boolean", inner, 1)}`, 0.4);
		return random.one(
			() => `${random.maybe("not ", 0.4)}exists (select 1 ${from} where ${alias}.${random.pick(["a", "b", "id"])} = ${mine}${filter})`,
			() => `${mine} in (select ${alias}.${random.pick(["a", "b"])} ${from} where true${filter})`,
			() =>
				`${mine} ${random.pick(["<", ">", "="])} (select ${random.pick(["count(*)", "max(a)", "min(b)"])} ${from} where ${alias}.${random.pick(["a", "b"])} = ${random.pick(outer)})`,
			() => `${mine} ${random.pick(["<", ">="])} (select ${random.pick(["max(a)", "avg(b)", "count(*)"])} ${from})`,
		);
	}

	private select(depth: number, nested = true): Relation {
		const { random } = this;
		const from = depth > 0 && random.chance(0.5) ? this.joined(depth) : this.source(depth);
		const { columns } = from;
		const conditions: string[] = [];
		if (random.chance(0.45)) conditions.push(this.scalar("boolean", columns, 2));
		if (depth > 0 && random.chance(0.15)) conditions.push(this.subquery(columns) ?? "true");
		const where = conditions.length > 0 ? ` where ${conditions.join(" and ")}` : "";
		const list = (items: readonly { sql: string; kind: Kind }[]) => ({
			text: items.map((c, i) => `${c.sql} as c${i}`).join(", "),
			columns: items.map((c, i) => ({ name: `c${i}`, kind: c.kind })),
		});
		const x = random.next();
		if (x < 0.4) {
			const keys = random
				.times(random.below(3), () => {
					const kind = random.pick(KEYS);
					const own = columns.filter((c) => c.kind === kind);
					return { kind, sql: own.length > 0 && random.chance(0.7) ? random.pick(own).name : this.scalar(kind, columns, 1) };
				})
				// A constant can be no key.
				.filter((k) => /q\d+\./.test(k.sql));
			if (keys.length === 0 && nested) {
				const key = random.pick(columns.filter((c) => c.kind !== "float8")) ?? columns[0]!;
				keys.push({ kind: key.kind, sql: key.name });
			}
			const out = list([...keys, ...random.times(1 + random.below(3), () => this.aggregate(columns))]);
			const all = keys.map((k) => k.sql).join(", ");
			const [k0, k1] = keys;
			const by =
				keys.length === 2 && !nested && random.chance(0.3)
					? random.pick([`rollup (${all})`, `cube (${all})`, `grouping sets ((${k0!.sql}), (${k1!.sql}), ())`])
					: all;
			const having = random.maybe(` having count(*) ${random.pick([">", "<", "="])} ${1 + random.below(3)}`, 0.2);
			return { sql: `select ${out.text} from ${from.sql}${where}${by === "" ? "" : ` group by ${by}`}${having}`, columns: out.columns };
		}
		const items = random.times(1 + random.below(4), () => {
			const kind = random.pick(KINDS);
			return { kind, sql: this.scalar(kind, columns, 2) };
		});
		const ids = from.sql.split(".id").length;
		if (x < 0.55 && ids < 3 && columns.some((c) => c.name.endsWith(".id")))
			items.push(...random.times(1 + random.below(2), () => this.window(columns)));
		const out = list(items);
		return { sql: `select ${random.maybe("distinct ", 0.15)}${out.text} from ${from.sql}${where}`, columns: out.columns };
	}

	private query(depth: number, nested = true): Relation {
		const { random } = this;
		const x = random.next();
		if (x < 0.72) return this.select(depth, nested);
		if (x < 0.86) {
			const left = this.select(depth - 1);
			const alias = this.alias();
			const columns = COLUMNS.map((c) => ({ name: `${alias}.${c.name}`, kind: c.kind }));
			const items = left.columns.map((c) => `${this.scalar(c.kind, columns, 1)} as ${c.name}`).join(", ");
			return {
				sql: `(${left.sql}) ${random.pick(["union all", "union all", "union", "except", "intersect"])} (select ${items} from ${random.pick(TABLES)} ${alias})`,
				columns: left.columns,
			};
		}
		const { sql, columns } = this.select(depth);
		const order = columns
			.map((c) => `${c.name}${random.maybe(" desc")}${random.maybe(random.pick([" nulls first", " nulls last"]), 0.15)}`)
			.join(", ");
		return {
			sql: `select * from (${sql}) as ${this.alias()} order by ${order} limit ${1 + random.below(5)}${random.maybe(` offset ${random.below(3)}`)}`,
			columns,
		};
	}
}
