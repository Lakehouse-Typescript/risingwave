import type { IndexObject, StoredRelation } from "../catalog/objects.ts";
import { castFn } from "../expr/cast.ts";
import { type EvalContext, evaluate } from "../expr/compile.ts";
import { type BoundExpr, input, inputs, inputsOf, mapInputs, some } from "../expr/expr.ts";
import { call } from "../expr/infer.ts";
import {
	conjunction,
	conjuncts,
	type Join,
	join,
	type Lookup,
	limit,
	type Plan,
	project,
	type Scan,
	type ScanBound,
	type ScanRange,
	scan as scanOf,
	transformUp,
	withInputs,
} from "../plan/plan.ts";
import type { Snapshot } from "../storage/btree.ts";
import type { DataType, TypeKind } from "../types/data-type.ts";
import { opsOf, type Row, type SortKey, type Value } from "../types/value.ts";
import { equiKeys } from "./join-keys.ts";

/** An index together with what its columns are, over the columns of its table. */
export interface IndexPath {
	readonly index: IndexObject;
	readonly exprs: readonly BoundExpr[];
}

/** More key values than this are not looked up one by one. */
const MAX_POINTS = 1000;

/** Conversions that keep the order of the values, and keep different ones apart. */
const WIDER: Partial<Record<TypeKind, readonly TypeKind[]>> = {
	int2: ["int4", "int8", "numeric", "float8", "int256"],
	int4: ["int8", "numeric", "float8", "int256"],
	int8: ["numeric", "int256"],
	float4: ["float8"],
	date: ["timestamp"],
};

const isFixed = (e: BoundExpr) =>
	!some(
		e,
		(x) =>
			x.kind === "input" ||
			x.kind === "outer" ||
			x.kind === "param" ||
			x.kind === "subquery" ||
			(x.kind === "call" && x.fn.volatile === true),
	);

/** The expression under casts that keep the order. */
function bare(e: BoundExpr): BoundExpr {
	return e.kind === "cast" && !e.try && WIDER[e.arg.type.kind]?.includes(e.type.kind) ? e.arg : e;
}

const same = (a: BoundExpr, b: BoundExpr): boolean =>
	a === b ||
	(a.kind === "input" ? b.kind === "input" && a.index === b.index : a.kind === b.kind && inputsOf(a).size > 0 && shape(a) === shape(b));
const shape = (e: BoundExpr) => JSON.stringify(e, (_, v) => (typeof v === "bigint" ? `${v}n` : v));

/** A way to read a table: its own key, or that of an index. */
interface Path {
	readonly table: StoredRelation;
	/** What the key columns are, over the columns of the table that the query names. */
	readonly key: readonly BoundExpr[];
	readonly index: IndexPath | null;
	/** The index has all columns that the query reads. */
	readonly covering: boolean;
}

/** Chooses how a query reads its tables: by key, through an index, or in the order it needs. */
export function chooseAccess(plan: Plan, indexesOf: (table: StoredRelation) => readonly IndexPath[]): Plan {
	const paths = (s: Scan): Path[] => {
		const { table } = s;
		const own: Path = { table, key: table.key.map((k) => input(k.column, table.columns[k.column]!.type)), index: null, covering: true };
		if (s.asOf !== undefined || table.kind === "index") return [own];
		const others = indexesOf(table).filter((x) => x.index.vector === undefined);
		return [
			own,
			...others.map(
				(x): Path => ({
					table: x.index,
					key: x.index.key.map((k) => x.exprs[k.column]!),
					index: x,
					covering: s.columns.every((c) => x.index.tableColumns.includes(c)),
				}),
			),
		];
	};
	return transformUp(plan, (p) => {
		switch (p.kind) {
			case "filter": {
				if (p.input.kind !== "scan" || p.input.range !== undefined) return p;
				const s = p.input;
				const conditions = conjuncts(p.condition).map((c) => mapInputs(c, (i) => s.columns[i]!));
				let best: { path: Path; range: ScanRange; score: number } | null = null;
				for (const path of paths(s)) {
					const range = rangeOf(path.key, conditions);
					const found = range.equal.length * 2 + (range.low === undefined && range.high === undefined ? 0 : 1);
					// Rows that an index does not have in full are looked up in the table one by one.
					const score = path.covering || !lookable(path.index!.index, s.table) ? (path.covering ? found : 0) : found - 0.5;
					if (score > (best?.score ?? 0)) best = { path, range, score };
				}
				if (best === null) return p;
				const { path, range } = best;
				return withInputs(p, [path.covering ? readBy(s, path, range) : throughIndex(s, path.index!.index, range, paths)]);
			}
			case "sort":
				return inOrder(p.input, p.orderBy, paths) ?? p;
			case "topN": {
				if (p.group.length > 0 || p.withTies || p.rank !== undefined) return p;
				const input = inOrder(p.input, p.orderBy, paths);
				return input === null ? p : limit(input, p.limit, p.offset);
			}
			case "join":
				return p.asOf || p.temporal ? p : withLookup(p, paths);
			default:
				return p;
		}
	});
}

const lookable = (index: IndexObject, table: StoredRelation) => table.key.every((k) => index.tableColumns.includes(k.column));

/** Finds rows with an index, and reads them from the table. */
function throughIndex(s: Scan, index: IndexObject, range: ScanRange, paths: (s: Scan) => Path[]): Plan {
	const { table } = s;
	const keys = table.key.map((k) => k.column);
	const left = scanOf(index, s.label, { columns: keys.map((c) => index.tableColumns.indexOf(c)), range });
	const right = scanOf(table, s.label, { columns: [...s.columns, ...keys] });
	const on = keys.map((c, i) =>
		call("equal", [input(i, table.columns[c]!.type), input(keys.length + s.columns.length + i, table.columns[c]!.type)], "UTC"),
	);
	const joined = withLookup(join("inner", left, right, conjunction(on)), (x) => paths(x).slice(0, 1));
	return project(
		joined,
		inputs(s.schema, keys.length),
		s.schema.map((f) => f.name),
	);
}

function readBy(s: Scan, path: Path, range?: ScanRange): Scan {
	const options = range === undefined ? {} : { range };
	if (path.index === null) return { ...s, ...options };
	const { index } = path.index;
	const out = scanOf(index, s.label, { columns: s.columns.map((c) => index.tableColumns.indexOf(c)), ...options });
	return { ...out, schema: s.schema };
}

/** The part of a key that conditions pin down. */
function rangeOf(key: readonly BoundExpr[], conditions: readonly BoundExpr[]): ScanRange {
	const equal: (readonly BoundExpr[])[] = [];
	let points = 1;
	for (const column of key) {
		const found = conditions.map((c) => equalTo(column, c)).filter((v) => v !== null && points * v.length <= MAX_POINTS);
		if (found.length === 0) return { equal, ...bounds(column, conditions) };
		const least = found.reduce((a, b) => (b!.length < a!.length ? b : a))!;
		equal.push(least);
		points *= least.length;
	}
	return { equal };
}

/** The values that `column = 1` or `column IN (1, 2)` allows. */
function equalTo(column: BoundExpr, c: BoundExpr): readonly BoundExpr[] | null {
	if (c.kind !== "call") return null;
	const { args } = c;
	if (c.fn.name === "equal") {
		for (const [x, v] of [args, [...args].reverse()] as [BoundExpr, BoundExpr][]) if (same(bare(x), column) && isFixed(v)) return [v];
	}
	if (c.fn.name === "in" && same(bare(args[0]!), column) && args.slice(1).every(isFixed)) return args.slice(1);
	return null;
}

const FLIPPED: Record<string, string> = {
	less_than: "greater_than",
	less_than_or_equal: "greater_than_or_equal",
	greater_than: "less_than",
	greater_than_or_equal: "less_than_or_equal",
};

function bounds(column: BoundExpr, conditions: readonly BoundExpr[]): { low?: ScanBound; high?: ScanBound } {
	let low: ScanBound | undefined;
	let high: ScanBound | undefined;
	for (const c of conditions) {
		if (c.kind !== "call" || !(c.fn.name in FLIPPED)) continue;
		const [a, b] = c.args as [BoundExpr, BoundExpr];
		const straight = same(bare(a), column) && isFixed(b);
		if (!straight && !(same(bare(b), column) && isFixed(a))) continue;
		const op = straight ? c.fn.name : FLIPPED[c.fn.name]!;
		const bound = { value: straight ? b : a, inclusive: op.endsWith("equal") };
		// With two bounds on one side any of them is right, since the condition is checked again.
		if (op.startsWith("less")) high ??= bound;
		else low ??= bound;
	}
	return { ...(low === undefined ? {} : { low }), ...(high === undefined ? {} : { high }) };
}

/** Steps between an operator and a scan that keep rows one for one and in order. */
function under(p: Plan): { scan: Scan; column: (i: number) => number | null; replace: (s: Scan) => Plan } | null {
	if (p.kind === "scan") return { scan: p, column: (i) => p.columns[i]!, replace: (s) => s };
	if (p.kind !== "filter" && p.kind !== "project") return null;
	const below = under(p.input);
	if (below === null) return null;
	const replace = (s: Scan) => withInputs(p, [below.replace(s)]);
	if (p.kind === "filter") return { ...below, replace };
	return {
		scan: below.scan,
		column: (i) => {
			const e = p.exprs[i]!;
			return e.kind === "input" ? below.column(e.index) : null;
		},
		replace,
	};
}

/** Reads the input in an order, if a key has it, so that nothing needs to be sorted. */
function inOrder(input: Plan, orderBy: readonly SortKey[], paths: (s: Scan) => Path[]): Plan | null {
	const found = under(input);
	if (found === null || found.scan.asOf !== undefined) return null;
	const { scan } = found;
	const wanted = orderBy.map((k) => ({ ...k, column: found.column(k.column) }));
	const candidates: { path: Path; fixed: number }[] =
		scan.range === undefined
			? paths(scan)
					.filter((path) => path.covering)
					.map((path) => ({ path, fixed: 0 }))
			: [];
	if (scan.range !== undefined) {
		// The table is read by a key already. Columns that are equal to one value do not matter for the order.
		if (scan.range.equal.some((v) => v.length > 1)) return null;
		candidates.push({ path: paths(scan)[0]!, fixed: scan.range.equal.length });
	}
	for (const { path, fixed } of candidates) {
		const key = path.table.key.map((k, i) => ({ ...k, on: path.key[i]! }));
		const rest = key.slice(fixed);
		const free = wanted.filter((w) => !key.slice(0, fixed).some((k) => k.on.kind === "input" && k.on.index === w.column));
		if (free.length > rest.length) continue;
		const matches = (flip: boolean) =>
			free.every((w, i) => {
				const k = rest[i]!;
				return k.on.kind === "input" && k.on.index === w.column && (k.desc !== w.desc) === flip && (k.nullsFirst !== w.nullsFirst) === flip;
			});
		const reverse = !matches(false);
		if (reverse && !matches(true)) continue;
		const s = scan.range === undefined ? readBy(scan, path) : scan;
		return found.replace(reverse ? { ...s, reverse } : s);
	}
	return null;
}

/** Finds out whether one side of a join can be looked up by the key of its table. */
function withLookup(p: Join, paths: (s: Scan) => Path[]): Join {
	const { keys } = equiKeys(p);
	const sides: Lookup["side"][] =
		p.type === "inner" ? ["right", "left"] : p.type === "left" || p.type === "semi" || p.type === "anti" ? ["right"] : [];
	const lookups: Lookup[] = [];
	for (const side of sides) {
		const found = under(p[side]);
		if (found === null || found.scan.range !== undefined) continue;
		const columns = keys.map((k) => {
			const e = bare(k[side]);
			return k.nullSafe || e.kind !== "input" ? null : found.column(e.index);
		});
		let best: { path: Path; used: number[] } | null = null;
		for (const path of paths(found.scan).filter((x) => x.covering)) {
			const used: number[] = [];
			for (const k of path.key) {
				const at = k.kind === "input" ? columns.indexOf(k.index) : -1;
				if (at === -1) break;
				used.push(at);
			}
			if (used.length > (best?.used.length ?? 0)) best = { path, used };
		}
		if (best === null) continue;
		const scan = readBy(found.scan, best.path);
		lookups.push({ side, plan: found.replace(scan), scan, keys: best.used });
	}
	return lookups.length === 0 ? p : { ...p, lookups };
}

/** Puts a range on the scan of a lookup. */
export function lookupPlan(l: Lookup, equal: ScanRange["equal"]): Plan {
	const replace = (p: Plan): Plan =>
		p === l.scan ? { ...l.scan, range: { equal } } : withInputs(p, [replace((p as Extract<Plan, { kind: "filter" | "project" }>).input)]);
	return replace(l.plan);
}

type Compare = (row: Row) => number;

/** Compares the key column of a row with a value, in the order of the key. */
function keyCompare(k: SortKey, type: DataType, value: Value, valueType: DataType): Compare {
	// Of two types the wider one can hold all values of the other.
	const wide = WIDER[valueType.kind]?.includes(type.kind) ? type : valueType;
	const { compare } = opsOf(wide);
	const convert = type.equals(wide) ? null : castFn(type, wide, "UTC");
	const bound = valueType.equals(wide) ? value : castFn(valueType, wide, "UTC")(value)!;
	const nulls = k.nullsFirst ? -1 : 1;
	return (row) => {
		const x = row[k.column]!;
		if (x === null) return nulls;
		const c = compare(convert === null ? x : convert(x)!, bound);
		return k.desc ? -c : c;
	};
}

/** The parts of a table that a scan reads, as positions from and to, in the order of the key. */
export function positions(rows: Snapshot, s: Scan, ctx: EvalContext): [from: number, to: number][] {
	const { range, table } = s;
	if (range === undefined) return [[0, rows.size]];
	const at = (e: BoundExpr) => evaluate(e, ctx);
	const typeOf = (k: SortKey) => table.columns[k.column]!.type;
	let prefixes: Compare[][] = [[]];
	for (const [i, choices] of range.equal.entries()) {
		const k = table.key[i]!;
		const { type } = choices[0]!;
		const { compare, key } = opsOf(type);
		const values = new Map(choices.map(at).flatMap((v) => (v === null ? [] : [[key(v), v] as const])));
		const sorted = [...values.values()].sort((a, b) => (k.desc ? compare(b, a) : compare(a, b)));
		prefixes = prefixes.flatMap((p) => sorted.map((v) => [...p, keyCompare(k, typeOf(k), v, type)]));
	}
	const next = table.key[range.equal.length];
	const limitOf = (b: ScanBound | undefined): { compare: Compare; inclusive: boolean } | null | "nothing" => {
		if (b === undefined) return null;
		const v = at(b.value);
		return v === null ? "nothing" : { compare: keyCompare(next!, typeOf(next!), v, b.value.type), inclusive: b.inclusive };
	};
	const start = limitOf(next?.desc ? range.high : range.low);
	const end = limitOf(next?.desc ? range.low : range.high);
	if (start === "nothing" || end === "nothing") return [];
	return prefixes.map((prefix) => {
		const first = (row: Row): number => {
			for (const c of prefix) {
				const r = c(row);
				if (r !== 0) return r;
			}
			return 0;
		};
		const from = rows.position((row) => {
			const c = first(row);
			if (c !== 0 || start === null) return c;
			const d = start.compare(row);
			return start.inclusive ? d : d <= 0 ? -1 : 1;
		});
		const to = rows.position((row) => {
			const c = first(row);
			if (c !== 0) return c;
			if (end === null) return -1;
			const d = end.compare(row);
			return end.inclusive ? (d <= 0 ? -1 : 1) : d;
		});
		return [from, Math.max(from, to)];
	});
}

/** Reads the rows of a scan from the state of its table. */
export function* readScan(rows: Snapshot, s: Scan, ctx: EvalContext): Generator<readonly Row[]> {
	const parts = positions(rows, s, ctx);
	if (!s.reverse) {
		for (const [from, to] of parts) yield* rows.runs(from, to);
		return;
	}
	let out: Row[] = [];
	for (const [from, to] of parts.reverse()) {
		let left = to - from;
		if (left === 0) continue;
		for (const r of rows.backwards(to)) {
			out.push(r);
			if (out.length === 64) {
				yield out;
				out = [];
			}
			if (--left === 0) break;
		}
	}
	yield out;
}
