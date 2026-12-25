import type { SystemTable } from "../catalog/objects.ts";
import { internalError, notSupported, RisingWaveError, refused, SqlState } from "../errors.ts";
import { compile, compileCondition, compileSet, type EvalContext, evaluate } from "../expr/compile.ts";
import { type BoundExpr, literal } from "../expr/expr.ts";
import { hopWindows } from "../expr/hop.ts";
import { windowFunction } from "../expr/window.ts";
import type { Aggregation, Expand, Field, GapFill, Join, Over, Plan, ProjectSet, Scan, SourceScan, TopN } from "../plan/plan.ts";
import type { DataType } from "../types/data-type.ts";
import type { Interval } from "../types/interval.ts";
import { groupRow, type Key, keyPart, opsOf, type Row, rowComparator, rowKey, type Value, widen } from "../types/value.ts";
import { lookupPlan } from "./access.ts";
import { type AggState, aggregateState } from "./aggregate.ts";
import { fillGaps } from "./gap-fill.ts";
import { equiKeys, joinKey, restCondition } from "./join-keys.ts";

/** What a query reads from. */
export interface BatchContext extends EvalContext {
	readonly zone: string;
	/** Rows of a stored relation, in the order of its key, with all of its columns. */
	scan(plan: Scan): Iterable<readonly Row[]>;
	source(plan: SourceScan): Iterable<readonly Row[]>;
	system(table: SystemTable): Iterable<Row>;
	/** Number of rows that a scan reads, for choosing how to join. */
	rowCount(plan: Scan): number;
}

type Batch = readonly Row[];
type Batches = Iterable<Batch>;

const SIZE = 1024;
/** Handed out while an operator is still collecting its input, so that the caller can pause or stop. */
const NONE: Batch = [];

const typesOf = (fields: readonly Field[]): DataType[] => fields.map((f) => f.type);

/** Runs a plan. Rows must not be changed, since tables and operators keep them. */
export class BatchExecutor {
	private readonly ctx: BatchContext;
	private readonly shared = new Map<number, Row[]>();

	constructor(ctx: BatchContext) {
		this.ctx = ctx;
	}

	*run(p: Plan): Generator<Batch> {
		switch (p.kind) {
			case "scan":
				yield* pick(this.ctx.scan(p), p.columns, p.table.columns.length);
				return;
			case "sourceScan":
				yield* pick(this.ctx.source(p), p.columns, p.source.columns.length);
				return;
			case "systemScan":
				yield* chunks(this.ctx.system(p.table));
				return;
			case "rows":
				yield* chunks(p.rows);
				return;
			case "values": {
				const rows = p.rows.map((r) => r.map((e) => compile(e, this.ctx)));
				yield* chunks(rows.map((r) => r.map((f) => f([]))));
				return;
			}
			case "now":
				yield [[this.ctx.now.value]];
				return;
			case "project": {
				const map = projector(p.exprs, this.ctx);
				for (const rows of this.run(p.input)) yield rows.map(map);
				return;
			}
			case "filter": {
				const test = compileCondition(p.condition, this.ctx);
				for (const rows of this.run(p.input)) yield rows.filter(test);
				return;
			}
			case "join":
				yield* p.asOf ? this.asOfJoin(p) : this.join(p);
				return;
			case "agg":
				yield* this.aggregate(p);
				return;
			case "expand":
				yield* this.expand(p);
				return;
			case "over":
				yield* this.over(p);
				return;
			case "topN":
				yield* this.topN(p);
				return;
			case "sort": {
				const rows = yield* this.collect(p.input);
				rows.sort(rowComparator(typesOf(p.schema), p.orderBy));
				yield* chunks(rows);
				return;
			}
			case "limit": {
				let skip = p.offset;
				let left = p.limit;
				if (left <= 0) return;
				for (const rows of this.run(p.input)) {
					const part = skip > 0 ? rows.slice(skip) : rows;
					skip = Math.max(0, skip - rows.length);
					if (part.length >= left) {
						yield part.slice(0, left);
						return;
					}
					left -= part.length;
					yield part;
				}
				return;
			}
			case "union":
				for (const x of p.inputs) yield* this.run(x);
				return;
			case "hop": {
				const at = (e: BoundExpr) => evaluate(e, this.ctx) as Interval;
				const windows = hopWindows(p.input.schema[p.time]!.type, at(p.slide), at(p.size), at(p.offset));
				for (const rows of this.run(p.input))
					yield rows.flatMap((r) => (r[p.time] === null ? [] : windows(r[p.time]!).map((window) => widen(r, window))));
				return;
			}
			case "projectSet":
				yield* this.projectSet(p);
				return;
			case "share": {
				let rows = this.shared.get(p.id);
				if (rows === undefined) {
					rows = yield* this.collect(p.input);
					this.shared.set(p.id, rows);
				}
				yield* chunks(rows);
				return;
			}
			case "maxOneRow": {
				let seen = 0;
				for (const rows of this.run(p.input)) {
					seen += rows.length;
					if (seen > 1) throw new RisingWaveError(SqlState.CardinalityViolation, "Scalar subquery produced more than one row.");
					yield rows;
				}
				if (seen === 0) yield [p.schema.map(() => null)];
				return;
			}
			case "gapFill":
				yield* this.gapFill(p);
				return;
			case "watermark":
				yield* this.run(p.input);
				return;
			case "changelog":
				throw notSupported("changelog in a batch query");
			case "apply":
				throw internalError("an apply reached the executor");
		}
	}

	/** Takes in all the rows of a plan. */
	private *collect(p: Plan): Generator<Batch, Row[]> {
		const out: Row[] = [];
		for (const rows of this.run(p)) {
			for (const r of rows) out.push(r);
			yield NONE;
		}
		return out;
	}

	// ---- joins ----

	/** Reads the side of a join that a few keys can be looked up in, when the other side has only a few rows. */
	private *lookup(p: Join): Generator<Batch, Join> {
		for (const l of p.lookups ?? []) {
			const total = this.ctx.rowCount(l.scan);
			const other = l.side === "right" ? "left" : "right";
			if (this.estimate(p[other]) * 8 > total) continue;
			const rows = yield* this.collect(p[other]);
			const given: Plan = { kind: "rows", rows, schema: p[other].schema };
			// The estimate was wrong.
			if (rows.length * 8 > total) return { ...p, [other]: given };
			const { keys } = equiKeys(p);
			const columns = l.keys.map((k) => ({ type: keys[k]![other].type, get: compile(keys[k]![other], this.ctx) }));
			const found = new Map<string, readonly BoundExpr[]>();
			for (const r of rows) {
				const values = columns.map((c) => c.get(r));
				if (values.includes(null)) continue;
				const k = values.map((v, i) => keyPart(opsOf(columns[i]!.type), v)).join("");
				if (!found.has(k))
					found.set(
						k,
						values.map((v, i) => literal(columns[i]!.type, v)),
					);
			}
			const points = [...found.values()];
			const ranges =
				columns.length === 1 ? (points.length === 0 ? [] : [[points.map((v) => v[0]!)]]) : points.map((v) => v.map((x) => [x]));
			const matches: Row[] = [];
			for (const equal of ranges) for (const r of yield* this.collect(lookupPlan(l, equal))) matches.push(r);
			return { ...p, [other]: given, [l.side]: { kind: "rows", rows: matches, schema: p[l.side].schema } };
		}
		return p;
	}

	private *join(whole: Join): Generator<Batch> {
		const { ctx } = this;
		const p = yield* this.lookup(whole);
		const { keys, rest, nullAware } = equiKeys(p);
		const condition = restCondition(rest);
		const test = condition === null ? null : compileCondition(condition, ctx);
		if (keys.length === 0) {
			yield* this.nestedLoop(p, test);
			return;
		}
		const safe = keys.map((k) => k.nullSafe);
		const leftKey = joinKey(
			keys.map((k) => k.left),
			safe,
			ctx,
		);
		const rightKey = joinKey(
			keys.map((k) => k.right),
			safe,
			ctx,
		);
		if (p.type === "inner" && this.estimate(p.left) < this.estimate(p.right)) {
			const table = yield* this.hashTable(p.left, leftKey);
			for (const rows of this.run(p.right)) {
				const out: Row[] = [];
				for (const r of rows) {
					const k = rightKey(r);
					const matches = k === undefined ? undefined : table.get(k);
					if (matches === undefined) continue;
					for (const l of matches) {
						const both = l.concat(r);
						if (test === null || test(both)) out.push(both);
					}
				}
				yield* split(out);
			}
			return;
		}
		const table = yield* this.hashTable(p.right, rightKey);
		if (nullAware) {
			if (table.has(null)) return;
			for (const rows of this.run(p.left)) {
				yield table.size === 0
					? rows
					: rows.filter((row) => {
							const key = leftKey(row);
							return key !== null && key !== undefined && !table.has(key);
						});
			}
			return;
		}
		const { type } = p;
		const nulls: Row = p.right.schema.map(() => null);
		const keepRight = type === "right" || type === "full";
		const matched = keepRight ? new Set<Row>() : null;
		for (const rows of this.run(p.left)) {
			const out: Row[] = [];
			for (const l of rows) {
				const k = leftKey(l);
				const matches = k === undefined ? undefined : table.get(k);
				let hit = false;
				if (matches !== undefined) {
					for (const r of matches) {
						if (type === "semi" || type === "anti") {
							if (test === null || test(l.concat(r))) {
								hit = true;
								break;
							}
							continue;
						}
						const both = l.concat(r);
						if (test !== null && !test(both)) continue;
						hit = true;
						matched?.add(r);
						out.push(both);
					}
				}
				if (type === "semi" ? hit : type === "anti" && !hit) out.push(l);
				else if (!hit && (type === "left" || type === "full")) out.push(l.concat(nulls));
			}
			yield* split(out);
		}
		if (matched !== null) {
			const empty: Row = p.left.schema.map(() => null);
			for (const rows of [...table.values(), table.unmatched]) yield rows.filter((r) => !matched.has(r)).map((r) => empty.concat(r));
		}
	}

	private *hashTable(p: Plan, key: (row: Row) => Key | undefined): Generator<Batch, Map<Key, Row[]> & { unmatched: Row[] }> {
		const table = Object.assign(new Map<Key, Row[]>(), { unmatched: [] as Row[] });
		for (const rows of this.run(p)) {
			for (const r of rows) {
				const k = key(r);
				if (k === undefined) {
					table.unmatched.push(r);
					continue;
				}
				const list = table.get(k);
				if (list === undefined) table.set(k, [r]);
				else list.push(r);
			}
			yield NONE;
		}
		return table;
	}

	private *nestedLoop(p: Join, test: ((row: Row) => boolean) | null): Generator<Batch> {
		const right = yield* this.collect(p.right);
		const { type } = p;
		const nulls: Row = p.right.schema.map(() => null);
		const matched = type === "right" || type === "full" ? new Set<Row>() : null;
		let out: Row[] = [];
		let steps = 0;
		for (const rows of this.run(p.left)) {
			for (const l of rows) {
				let hit = false;
				for (const r of right) {
					if (test !== null && !test(l.concat(r))) continue;
					hit = true;
					if (type === "semi" || type === "anti") break;
					matched?.add(r);
					out.push(l.concat(r));
				}
				if (type === "semi" ? hit : type === "anti" && !hit) out.push(l);
				else if (!hit && (type === "left" || type === "full")) out.push(l.concat(nulls));
				steps += right.length;
				if (out.length >= SIZE || steps > 100_000) {
					yield out;
					out = [];
					steps = 0;
				}
			}
		}
		yield out;
		if (matched !== null) {
			const empty: Row = p.left.schema.map(() => null);
			yield right.filter((r) => !matched.has(r)).map((r) => empty.concat(r));
		}
	}

	/** Joins each left row to the closest right row on one side of it. */
	private *asOfJoin(p: Join): Generator<Batch> {
		const { ctx } = this;
		const { keys, rest } = equiKeys(p);
		const { left, right, op } = asOfCondition(rest, p.left.schema.length);
		if (keys.length === 0) throw notSupported("an AsOf join without an equal condition");
		const safe = keys.map((k) => k.nullSafe);
		const leftKey = joinKey(
			keys.map((k) => k.left),
			safe,
			ctx,
		);
		const table = yield* this.hashTable(
			p.right,
			joinKey(
				keys.map((k) => k.right),
				safe,
				ctx,
			),
		);
		const x = compile(left, ctx);
		const y = compile(right, ctx);
		const { compare } = opsOf(left.type);
		const nulls: Row = p.right.schema.map(() => null);
		for (const rows of this.run(p.left)) {
			const out: Row[] = [];
			for (const l of rows) {
				const k = leftKey(l);
				const v = x(l);
				let best: Row | null = null;
				if (k !== undefined && v !== null) {
					for (const r of table.get(k) ?? []) {
						const w = y(r);
						if (w === null) continue;
						const c = compare(v, w);
						const fits = op === ">=" ? c >= 0 : op === ">" ? c > 0 : op === "<=" ? c <= 0 : c < 0;
						if (!fits) continue;
						// Of rows with the same value the first one counts, as in a view.
						if (best === null || (op.startsWith(">") ? compare(w, y(best)!) > 0 : compare(w, y(best)!) < 0)) best = r;
					}
				}
				if (best !== null) out.push(l.concat(best));
				else if (p.type === "left") out.push(l.concat(nulls));
			}
			yield out;
		}
	}

	/** A rough number of rows, to build hash tables from the smaller side. */
	private estimate(p: Plan): number {
		switch (p.kind) {
			case "scan":
				return this.ctx.rowCount(p);
			case "values":
			case "rows":
				return p.rows.length;
			case "filter":
				return this.estimate(p.input) / 4;
			case "join":
				return p.type === "semi" || p.type === "anti" ? this.estimate(p.left) : Math.max(this.estimate(p.left), this.estimate(p.right));
			case "agg":
				return p.global ? 1 : this.estimate(p.input) / 4;
			case "topN":
				return p.group.length === 0 ? Math.min(p.limit, this.estimate(p.input)) : this.estimate(p.input) / 4;
			case "limit":
				return Math.min(p.limit, this.estimate(p.input));
			case "union":
				return p.inputs.reduce((n, x) => n + this.estimate(x), 0);
			case "maxOneRow":
				return 1;
			case "sourceScan":
			case "systemScan":
				return 1000;
			default:
				return "input" in p ? this.estimate(p.input) : 1000;
		}
	}

	// ---- grouping and ordering ----

	private *aggregate(p: Aggregation): Generator<Batch> {
		const create = p.aggs.map((a) => aggregateState(a, this.ctx));
		if (p.global) {
			const states = create.map((f) => f());
			for (const rows of this.run(p.input)) {
				for (const s of states) for (const r of rows) s.add(r);
				yield NONE;
			}
			yield [states.map((s) => s.value())];
			return;
		}
		const types = typesOf(p.input.schema);
		const key = rowKey(types, p.keys);
		const pick = groupRow(types, p.keys);
		const groups = new Map<Key, { row: Row; states: AggState[] }>();
		for (const rows of this.run(p.input)) {
			for (const r of rows) {
				const k = key(r);
				let g = groups.get(k);
				if (g === undefined) {
					g = { row: pick(r), states: create.map((f) => f()) };
					groups.set(k, g);
				}
				const { states } = g;
				for (let i = 0; i < states.length; i++) states[i]!.add(r);
			}
			yield NONE;
		}
		let out: Row[] = [];
		for (const { row, states } of groups.values()) {
			out.push(
				widen(
					row,
					states.map((s) => s.value()),
				),
			);
			if (out.length === SIZE) {
				yield out;
				out = [];
			}
		}
		yield out;
	}

	private *expand(p: Expand): Generator<Batch> {
		const sets = p.sets.map((s) => p.keys.map((k) => s.includes(k)));
		for (const rows of this.run(p.input)) {
			const out: Row[] = [];
			for (const r of rows)
				for (const [i, used] of sets.entries()) {
					const keys = p.keys.map((k, j) => (used[j] ? r[k]! : null));
					out.push(r.concat(keys, [BigInt(i)]));
				}
			yield out;
		}
	}

	/** Splits the rows of a plan by some columns. */
	private *partitions(p: Plan, columns: readonly number[]): Generator<Batch, Row[][]> {
		if (columns.length === 0) {
			const rows = yield* this.collect(p);
			return rows.length === 0 ? [] : [rows];
		}
		const key = rowKey(typesOf(p.schema), columns);
		const groups = new Map<Key, Row[]>();
		for (const rows of this.run(p)) {
			for (const r of rows) {
				const k = key(r);
				const list = groups.get(k);
				if (list === undefined) groups.set(k, [r]);
				else list.push(r);
			}
			yield NONE;
		}
		return [...groups.values()];
	}

	private *over(p: Over): Generator<Batch> {
		const types = typesOf(p.input.schema);
		const functions = p.calls.map((c) => windowFunction(c, p.orderBy, types, this.ctx.zone));
		const compare = rowComparator(types, p.orderBy);
		for (const rows of yield* this.partitions(p.input, p.partitionBy)) {
			if (p.orderBy.length > 0) rows.sort(compare);
			const results = functions.map((f) => f(rows));
			yield* split(rows.map((r, i) => r.concat(results.map((x) => x[i]!))));
		}
	}

	private *topN(p: TopN): Generator<Batch> {
		const types = typesOf(p.input.schema);
		const compare = p.orderBy.length > 0 ? rowComparator(types, p.orderBy) : null;
		const cap = p.offset + p.limit;
		const trim = (rows: Row[]): void => {
			if (compare !== null) rows.sort(compare);
			let end = Math.min(cap, rows.length);
			if (p.withTies && end > 0) while (end < rows.length && compare!(rows[end - 1]!, rows[end]!) === 0) end++;
			rows.length = end;
		};
		const key = p.group.length === 0 ? () => null : rowKey(types, p.group);
		const groups = new Map<Key, { rows: Row[]; limit: number }>();
		if (p.limit <= 0) return;
		for (const rows of this.run(p.input)) {
			for (const r of rows) {
				const k = key(r);
				let g = groups.get(k);
				if (g === undefined) groups.set(k, (g = { rows: [], limit: 2 * cap + 16 }));
				if (compare === null && g.rows.length >= cap) continue;
				g.rows.push(r);
				if (g.rows.length > g.limit) {
					trim(g.rows);
					g.limit = 2 * g.rows.length + 16;
				}
			}
			yield NONE;
		}
		const out: Row[] = [];
		for (const { rows } of groups.values()) {
			trim(rows);
			let rank = 0;
			for (let i = p.offset; i < rows.length; i++) {
				if (p.rank === undefined) {
					out.push(rows[i]!);
					continue;
				}
				const peer = i > 0 && p.rank !== "row_number" && compare !== null && compare(rows[i - 1]!, rows[i]!) === 0;
				if (!peer) rank = p.rank === "dense_rank" ? rank + 1 : i + 1;
				out.push([...rows[i]!, BigInt(rank)]);
			}
		}
		yield* split(out);
	}

	private *projectSet(p: ProjectSet): Generator<Batch> {
		const calls = p.calls.map((c) => compileSet(c, this.ctx));
		let out: Row[] = [];
		for (const rows of this.run(p.input)) {
			for (const r of rows) {
				for (const added of zip(calls.map((f) => f(r)))) {
					out.push(p.ordinality ? r.concat(added.values, [BigInt(added.at)]) : r.concat(added.values));
					if (out.length === SIZE) {
						yield out;
						out = [];
					}
				}
			}
			yield out;
			out = [];
		}
	}

	private *gapFill(p: GapFill): Generator<Batch> {
		const rows = yield* this.collect(p.input);
		yield* split(fillGaps(p, rows, evaluate(p.interval, this.ctx) as Interval, this.ctx.zone));
	}
}

/** Walks several sets side by side. A set that ends early gives NULL. */
export function* zip(sets: readonly Iterable<Value>[]): Generator<{ values: Value[]; at: number }> {
	if (sets.length === 1) {
		let at = 0;
		for (const v of sets[0]!) yield { values: [v], at: ++at };
		return;
	}
	const open = sets.map((s) => s[Symbol.iterator]());
	for (let at = 1; ; at++) {
		const next = open.map((i) => i.next());
		if (next.every((n) => n.done)) return;
		yield { values: next.map((n) => (n.done ? null : n.value)), at };
	}
}

/** The one inequality of an AsOf join, with the left side on the left. */
export function asOfCondition(
	rest: readonly BoundExpr[],
	width: number,
): { left: BoundExpr; right: BoundExpr; op: ">=" | ">" | "<=" | "<" } {
	const names: Record<string, ">=" | ">" | "<=" | "<"> = {
		greater_than_or_equal: ">=",
		greater_than: ">",
		less_than_or_equal: "<=",
		less_than: "<",
	};
	const flipped = { ">=": "<=", ">": "<", "<=": ">=", "<": ">" } as const;
	const [c] = rest;
	const op = c?.kind === "call" ? names[c.fn.name] : undefined;
	const [x, y] = c?.kind === "call" ? c.args : [];
	if (rest.length !== 1 || op === undefined || x?.kind !== "input" || y?.kind !== "input" || x.index < width === y.index < width) {
		throw refused("AsOf join requires exactly 1 inequality condition between a column of each side");
	}
	const down = (e: typeof x) => ({ ...e, index: e.index - width });
	return x.index < width ? { left: x, right: down(y), op } : { left: y, right: down(x), op: flipped[op] };
}

/** Builds the function that makes an output row from an input row. */
export function projector(exprs: readonly BoundExpr[], ctx: EvalContext): (row: Row) => Row {
	if (exprs.every((e) => e.kind === "input")) {
		const columns = exprs.map((e) => (e as { index: number }).index);
		return (row) => {
			const out = new Array<Value>(columns.length);
			for (let i = 0; i < columns.length; i++) out[i] = row[columns[i]!]!;
			return out;
		};
	}
	const get = exprs.map((e) => compile(e, ctx));
	return (row) => {
		const out = new Array<Value>(get.length);
		for (let i = 0; i < get.length; i++) out[i] = get[i]!(row);
		return out;
	};
}

function* pick(source: Batches, columns: readonly number[], width: number): Generator<Batch> {
	if (columns.length === width && columns.every((c, i) => c === i)) {
		yield* source;
		return;
	}
	for (const rows of source) {
		yield rows.map((r) => {
			const out = new Array<Value>(columns.length);
			for (let i = 0; i < columns.length; i++) out[i] = r[columns[i]!]!;
			return out;
		});
	}
}

function* chunks(rows: Iterable<Row>): Generator<Batch> {
	if (Array.isArray(rows)) {
		yield* split(rows);
		return;
	}
	let out: Row[] = [];
	for (const r of rows) {
		out.push(r);
		if (out.length === SIZE) {
			yield out;
			out = [];
		}
	}
	yield out;
}

function* split(rows: readonly Row[]): Generator<Batch> {
	if (rows.length <= SIZE) {
		yield rows;
		return;
	}
	for (let i = 0; i < rows.length; i += SIZE) yield rows.slice(i, i + SIZE);
}
