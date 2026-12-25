import { equiKeys, restCondition } from "../batch/join-keys.ts";
import type { SourceObject, StoredRelation } from "../catalog/objects.ts";
import { bindError, notSupported, RisingWaveError, SqlState } from "../errors.ts";
import { evaluate, STRICT } from "../expr/compile.ts";
import {
	type AggCall,
	type BoundExpr,
	impureName,
	input,
	inputs,
	inputsOf,
	mapInputs,
	rewrite,
	some,
	type WindowCall,
} from "../expr/expr.ts";
import { call } from "../expr/infer.ts";
import { monotonicity } from "../plan/monotonicity.ts";
import type {
	Aggregation,
	ChangeLog as ChangeLogNode,
	GapFill,
	Join,
	Over,
	Plan,
	ProjectSet as ProjectSetNode,
	Scan,
	SourceScan,
	TopN as TopNNode,
	UnionAll,
} from "../plan/plan.ts";
import { conjunction, conjuncts, isSingleRow, mapAggCall } from "../plan/plan.ts";
import { DataType } from "../types/data-type.ts";
import type { Interval } from "../types/interval.ts";
import type { Row, Value } from "../types/value.ts";
import { Aggregate } from "./aggregate.ts";
import { DynamicFilter, expiring } from "./dynamic-filter.ts";
import { GapFillOnClose, StreamGapFill } from "./gap-fill.ts";
import { type Bound, HashJoin } from "./join.ts";
import { AsOfJoin, type LookupJoinOptions, TemporalJoin } from "./lookup-join.ts";
import { NowSeries } from "./now-series.ts";
import type { Operator, StreamContext } from "./operator.ts";
import { OverWindow, OverWindowOnClose, SortOnClose } from "./over.ts";
import {
	ChangeLog,
	Expand,
	Filter,
	HopWindow,
	Input,
	NowInput,
	Project,
	ProjectSet,
	Union,
	Values,
	WatermarkFilter,
	type WatermarkRule,
} from "./simple.ts";
import { TopN } from "./top-n.ts";

/** The output of an operator, and what is known about it. */
export interface Stream {
	readonly op: Operator;
	readonly types: readonly DataType[];
	readonly names: readonly string[];
	/** Columns that tell the rows apart. */
	readonly key: readonly number[];
	/** Position of each column of the plan. Operators can add columns for the key. */
	readonly place: readonly number[];
	/** Rows never change or go away. */
	readonly appendOnly: boolean;
	/** Columns with a watermark. Those that follow from the same column have the same number. */
	readonly marks: ReadonlyMap<number, number>;
	/** Rows only come out once they are final. */
	readonly final: boolean;
}

/** Where a query gets its input from. */
export interface Leaf {
	readonly op: Input;
	readonly relation?: StoredRelation;
	readonly source?: SourceObject;
	/** Has to be read before the others. */
	readonly first: boolean;
}

const NOW_ERROR =
	"For streaming queries, `NOW()` function is only allowed in `WHERE`, `HAVING`, `ON` and `FROM`. Please please check your materialized view definition or sink definition.";
const hasNow = (e: BoundExpr) => some(e, (x) => x.kind === "now");

const impure = (name: string, where: string) =>
	notSupported(
		`using an impure expression (${name}) in ${where} on a retract stream may lead to inconsistent results`,
		"rewrite the query to extract the impure expression into the select list, or set `streaming_unsafe_allow_unmaterialized_impure_expr` to allow the behavior at the risk of inconsistent results",
	);

/** Builds the operators that keep the result of a plan up to date. */
export class StreamBuilder {
	readonly ctx: StreamContext;
	/** Every operator after those it reads from. */
	readonly operators: Operator[] = [];
	readonly leaves: Leaf[] = [];
	private readonly rowId: () => bigint;
	private readonly onClose: boolean;
	private readonly allowImpure: boolean;
	private readonly shared = new Map<number, Stream>();
	private groups = 0;

	constructor(ctx: StreamContext, rowId: () => bigint, onClose: boolean, allowImpure: boolean) {
		this.allowImpure = allowImpure;
		this.ctx = ctx;
		this.rowId = rowId;
		this.onClose = onClose;
	}

	private add<T extends Operator>(op: T, ...from: Operator[]): T {
		op.from(...from);
		this.operators.push(op);
		return op;
	}

	/** Refuses functions that could give another result when a row goes away than when it came. */
	private pure(from: Stream, exprs: readonly BoundExpr[], where: string): void {
		if (from.appendOnly || this.allowImpure) return;
		const name = exprs.map(impureName).find((n) => n !== undefined);
		if (name !== undefined) throw impure(name, where);
	}

	/** Position in the operator output of an expression over the plan columns. */
	private at(s: Stream, e: BoundExpr): BoundExpr {
		return mapInputs(e, (i) => s.place[i]!);
	}

	/** Gets every stream that is built. The tests use it to look at the changes that go through. */
	static onStream: ((stream: Stream) => void) | null = null;

	build(p: Plan): Stream {
		const stream = this.make(p);
		StreamBuilder.onStream?.(stream);
		return stream;
	}

	private make(p: Plan): Stream {
		switch (p.kind) {
			case "scan":
				return this.scan(p);
			case "sourceScan":
				return this.source(p);
			case "values": {
				if (p.rows.some((r) => r.some(hasNow))) throw bindError(NOW_ERROR);
				const rows = p.rows.map((r) => r.map((e) => evaluate(e)));
				const single = rows.length <= 1;
				const op = this.add(new Values(single ? rows : rows.map((r, i) => [...r, BigInt(i)])));
				const n = p.schema.length;
				return {
					op,
					types: [...p.schema.map((f) => f.type), ...(single ? [] : [DataType.int8])],
					names: [...p.schema.map((f) => f.name), ...(single ? [] : ["_row_id"])],
					key: single ? [] : [n],
					place: p.schema.map((_, i) => i),
					appendOnly: true,
					marks: new Map(),
					final: true,
				};
			}
			case "now":
				return this.now();
			case "project":
				return this.projection(p);
			case "filter":
				return this.filter(this.build(p.input), p.condition);
			case "join":
				return this.join(p);
			case "agg":
				return this.aggregate(p);
			case "expand": {
				const from = this.build(p.input);
				const keys = p.keys.map((k) => from.place[k]!);
				const op = this.add(
					new Expand(
						p.sets.map((s) => s.map((c) => from.place[c]!)),
						keys,
					),
					from.op,
				);
				const width = from.types.length;
				return {
					...from,
					op,
					types: [...from.types, ...keys.map((k) => from.types[k]!), DataType.int8],
					names: [...from.names, ...keys.map((k) => from.names[k]!), "flag"],
					key: [...from.key, width + keys.length],
					place: [...from.place, ...keys.map((_, i) => width + i), width + keys.length],
				};
			}
			case "over":
				return this.over(p);
			case "topN":
				return this.topN(p);
			case "limit":
				return this.topN({ ...p, kind: "topN", group: [], orderBy: [], withTies: false });
			case "sort":
				return this.build(p.input);
			case "union":
				return this.union(p);
			case "hop": {
				const from = this.build(p.input);
				const time = from.place[p.time]!;
				const op = this.add(new HopWindow(p, time, from.types, this.ctx), from.op);
				const width = from.types.length;
				const marks = new Map(from.marks);
				const group = marks.get(time);
				if (group !== undefined) marks.set(width, group).set(width + 1, group);
				const type = p.schema.at(-1)!.type;
				return {
					...from,
					op,
					marks,
					types: [...from.types, type, type],
					names: [...from.names, "window_start", "window_end"],
					key: [...from.key, width],
					place: [...from.place, width, width + 1],
				};
			}
			case "projectSet":
				return this.projectSet(p);
			case "share": {
				let s = this.shared.get(p.id);
				if (s === undefined) {
					s = this.build(p.input);
					this.shared.set(p.id, s);
				}
				return s;
			}
			case "maxOneRow":
				if (isSingleRow(p.input)) return this.build(p.input);
				throw notSupported("a scalar subquery that might produce more than one row in a streaming query", "Use an aggregate, or LIMIT 1");
			case "changelog":
				return this.changelog(p);
			case "gapFill":
				return this.gapFill(p);
			case "watermark": {
				const from = this.build(p.input);
				if (!from.appendOnly) throw notSupported("a watermark on an input that is not append-only");
				const column = from.place[p.column]!;
				const op = this.add(new WatermarkFilter(column, this.at(from, p.expr), this.ctx), from.op);
				return { ...from, op, marks: new Map(from.marks).set(column, ++this.groups) };
			}
			case "systemScan":
				throw notSupported("a system table in a streaming query");
			case "rows":
				throw notSupported("a cursor in a streaming query");
			case "apply":
				throw notSupported("this correlated subquery in a streaming query");
		}
	}

	private now(): Stream {
		const op = this.add(new NowInput(this.ctx));
		return {
			op,
			types: [DataType.timestamptz],
			names: ["now"],
			key: [],
			place: [0],
			appendOnly: false,
			marks: new Map([[0, ++this.groups]]),
			final: false,
		};
	}

	private scan(p: Scan): Stream {
		const { table } = p;
		const columns = [...p.columns, ...table.streamKey.filter((k) => !p.columns.includes(k))];
		const op = this.add(
			new Input(
				"StreamTableScan",
				columns,
				columns.map((c) => table.columns[c]!.type),
				table.columns.length,
			),
		);
		op.details = table.name;
		this.leaves.push({ op, relation: table, first: p.temporal === true });
		const marked =
			table.kind === "table"
				? (table as { watermarks?: readonly { column: number }[] }).watermarks!.map((w) => w.column)
				: ((table as { watermarkColumns?: readonly number[] }).watermarkColumns ?? []);
		const marks = new Map<number, number>();
		const group = ++this.groups;
		for (const [i, c] of columns.entries()) if (marked.includes(c)) marks.set(i, group);
		return {
			op,
			types: columns.map((c) => table.columns[c]!.type),
			names: columns.map((c, i) => (i < p.columns.length ? table.columns[c]!.name : `${table.name}.${table.columns[c]!.name}`)),
			key: table.streamKey.map((k) => columns.indexOf(k)),
			place: p.columns.map((_, i) => i),
			appendOnly: table.appendOnly,
			marks,
			final: false,
		};
	}

	private source(p: SourceScan): Stream {
		const { source } = p;
		const key = source.rowId === null ? source.primaryKey : [source.rowId];
		const columns = [...p.columns, ...key.filter((k) => !p.columns.includes(k))];
		const op = this.add(
			new Input(
				"StreamSourceScan",
				columns,
				columns.map((c) => source.columns[c]!.type),
				source.columns.length,
			),
		);
		op.details = source.name;
		this.leaves.push({ op, source, first: false });
		const marks = new Map<number, number>();
		for (const w of source.watermarks) if (columns.includes(w.column)) marks.set(columns.indexOf(w.column), ++this.groups);
		return {
			op,
			types: columns.map((c) => source.columns[c]!.type),
			names: columns.map((c, i) => (i < p.columns.length ? source.columns[c]!.name : `${source.name}.${source.columns[c]!.name}`)),
			key: key.map((k) => columns.indexOf(k)),
			place: p.columns.map((_, i) => i),
			appendOnly: source.primaryKey.length === 0,
			marks,
			final: false,
		};
	}

	/** Computes columns, and keeps those of the key. */
	private project(from: Stream, exprs: readonly BoundExpr[], names: readonly string[]): Stream {
		if (exprs.some(hasNow)) throw bindError(NOW_ERROR);
		const all = [...exprs];
		const allNames = [...names];
		const key = from.key.map((k) => {
			const at = all.findIndex((e) => e.kind === "input" && e.index === k);
			if (at !== -1) return at;
			allNames.push(from.names[k]!);
			return all.push(input(k, from.types[k]!)) - 1;
		});
		const rules: WatermarkRule[] = [];
		const marks = new Map<number, number>();
		for (const [to, expr] of all.entries()) {
			const m = monotonicity(expr);
			if (m?.kind !== "follows") continue;
			const group = from.marks.get(m.input);
			if (group === undefined) continue;
			rules.push({ from: m.input, to, expr });
			marks.set(to, group);
		}
		const op = this.add(new Project(all, rules, from, this.ctx), from.op);
		return {
			op,
			types: all.map((e) => e.type),
			names: allNames,
			key,
			place: exprs.map((_, i) => i),
			appendOnly: from.appendOnly,
			marks,
			final: from.final,
		};
	}

	private projection(p: Extract<Plan, { kind: "project" }>): Stream {
		const names = p.schema.map((f) => f.name);
		if (p.exprs.some(hasNow) && p.input.kind === "values" && p.input.rows.length === 1 && p.input.schema.length === 0) {
			const from = this.now();
			return this.project(
				from,
				p.exprs.map((e) => rewrite(e, (x) => (x.kind === "now" ? input(0, x.type) : undefined))),
				names,
			);
		}
		const from = this.build(p.input);
		return this.project(
			from,
			p.exprs.map((e) => this.at(from, e)),
			names,
		);
	}

	/** `condition` is over the plan columns of `from`. */
	private filter(from: Stream, condition: BoundExpr): Stream {
		const parts = conjuncts(condition).map((c) => this.at(from, c));
		const plain = parts.filter((c) => !hasNow(c));
		this.pure(from, plain, "WHERE or HAVING condition");
		const timed = parts.filter(hasNow);
		let s = from;
		if (plain.length > 0) s = { ...s, op: this.add(new Filter(conjunction(plain), this.ctx), s.op) };
		if (timed.length === 0) return s;
		const width = s.types.length;
		const cond = rewrite(conjunction(timed), (x) => (x.kind === "now" ? input(width, x.type) : undefined));
		return this.dynamicFilter(s, this.now(), cond, true, false);
	}

	private dynamicFilter(from: Stream, right: Stream, condition: BoundExpr, rising: boolean, negate: boolean): Stream {
		const op = this.add(
			new DynamicFilter({ types: from.types, key: from.key, condition, rightTypes: right.types, rising, negate }, this.ctx),
			from.op,
			right.op,
		);
		const marks = new Map(from.marks);
		const old = rising ? expiring(condition, from.types.length) : [];
		for (const a of old) if (a.left.kind === "input" && !marks.has(a.left.index)) marks.set(a.left.index, ++this.groups);
		return { ...from, op, marks, appendOnly: false, final: false };
	}

	private join(p: Join): Stream {
		if (p.temporal || isTemporal(p.right)) return this.lookupJoin(p, "temporal");
		if (p.asOf) return this.lookupJoin(p, "asof");
		if (hasNow(p.on)) {
			if (p.type !== "inner") throw notSupported("now() in the condition of an outer join in a streaming query");
			const parts = conjuncts(p.on);
			const joined = this.join({ ...p, on: conjunction(parts.filter((c) => !hasNow(c))) });
			return this.filter(joined, conjunction(parts.filter(hasNow)));
		}
		const semi = p.type === "semi" || p.type === "anti";
		const { keys, rest, nullAware } = equiKeys(p);
		const left = this.build(p.left);
		const right = this.build(p.right);
		const width = p.left.schema.length;
		const wide = left.types.length;
		const both = (e: BoundExpr) => mapInputs(e, (i) => (i < width ? left.place[i]! : wide + right.place[i - width]!));
		if (semi && keys.length === 0 && isSingleRow(p.right)) {
			return this.dynamicFilter(left, right, both(p.on), right.marks.size > 0 && p.right.kind === "now", p.type === "anti");
		}
		const pairs = keys.map((k) => ({ left: this.at(left, k.left), right: this.at(right, k.right), nullSafe: k.nullSafe }));
		const bounds = semi ? [] : this.bounds(rest.map(both), left, right);
		const window = nullAware
			? undefined
			: pairs.find(
					(k) => k.left.kind === "input" && k.right.kind === "input" && left.marks.has(k.left.index) && right.marks.has(k.right.index),
				);
		const at =
			window === undefined
				? null
				: { left: (window.left as { index: number }).index, right: (window.right as { index: number }).index, type: window.left.type };
		const op = this.add(
			new HashJoin(
				{ type: p.type, left, right, nullAware, keys: pairs, rest: restCondition(rest.map(both)), window: at, bounds },
				this.ctx,
			),
			left.op,
			right.op,
		);
		op.details = `${p.type}, ${keys.length} keys`;
		const marks = new Map<number, number>();
		if (at !== null) {
			marks.set(at.left, left.marks.get(at.left)!);
			if (!semi) marks.set(wide + at.right, left.marks.get(at.left)!);
		}
		if (semi) return { ...left, op, marks, appendOnly: false, final: false };
		for (const { side, column } of bounds) {
			const from = side === 0 ? left : right;
			const nullable = p.type === "full" || p.type === (side === 0 ? "right" : "left");
			const at = side === 0 ? column : wide + column;
			if (!nullable && from.marks.has(column) && !marks.has(at)) marks.set(at, ++this.groups);
		}
		const out = this.sideBySide(p, left, right, pairs);
		if (p.type === "full") {
			out.key.push(out.types.length);
			out.types.push(DataType.boolean);
			out.names.push("_right_only");
		}
		return { ...out, op, marks, appendOnly: p.type === "inner" && left.appendOnly && right.appendOnly, final: false };
	}

	/** Finds conditions like `a.time >= b.time - 5`, which say that old rows of a side cannot match new ones of the other side. */
	private bounds(conditions: readonly BoundExpr[], left: Stream, right: Stream): Bound[] {
		const wide = left.types.length;
		const out: Bound[] = [];
		for (const c of conditions.flatMap((x) => conjuncts(x))) {
			if (c.kind !== "call" || !/^(greater|less)_than/.test(c.fn.name)) continue;
			let [high, low] = (c.fn.name.startsWith("greater") ? c.args : [c.args[1], c.args[0]]) as [BoundExpr, BoundExpr];
			while (high.kind === "call" && (high.fn.name === "add" || high.fn.name === "subtract")) {
				const [x, by] = high.args as [BoundExpr, BoundExpr];
				if (
					by.kind !== "literal" ||
					by.value === null ||
					(by.type.kind === "interval" && (by.value as Interval).months !== 0) ||
					!x.type.equals(high.type)
				)
					break;
				low = call(high.fn.name === "add" ? "subtract" : "add", [low, by], this.ctx.zone);
				high = x;
			}
			if (high.kind !== "input" || !low.type.equals(high.type)) continue;
			const side = high.index < wide ? 0 : 1;
			const [own, other] = side === 0 ? [left, right] : [right, left];
			const shift = side === 0 ? wide : 0;
			const used = [...inputsOf(low)];
			const from = used[0]! - shift;
			if (used.length !== 1 || !other.marks.has(from) || monotonicity(low)?.kind !== "follows") continue;
			out.push({
				side,
				column: high.index - (side === 0 ? 0 : wide),
				from,
				value: mapInputs(low, () => 0),
				type: high.type,
				appendOnly: own.appendOnly,
			});
		}
		return out;
	}

	private sideBySide(
		p: Join,
		left: Stream,
		right: Stream,
		pairs: readonly { left: BoundExpr; right: BoundExpr }[],
	): { types: DataType[]; names: string[]; key: number[]; place: number[] } {
		const wide = left.types.length;
		const key = [...left.key, ...right.key.map((k) => k + wide)];
		const include = (e: BoundExpr, by: number) => {
			if (e.kind === "input" && !key.includes(e.index + by)) key.push(e.index + by);
		};
		for (const k of pairs) {
			if (p.type !== "right") include(k.left, 0);
			if (p.type === "right" || p.type === "full") include(k.right, wide);
		}
		return {
			types: [...left.types, ...right.types],
			names: [...left.names, ...right.names],
			key,
			place: [...left.place, ...right.place.map((c) => c + wide)],
		};
	}

	private lookupJoin(p: Join, kind: "temporal" | "asof"): Stream {
		if (p.type !== "inner" && p.type !== "left")
			throw notSupported(`a ${kind === "temporal" ? "temporal" : "AsOf"} join that is neither inner nor left`);
		const { keys, rest } = equiKeys(p);
		if (kind === "asof" && keys.length === 0) throw notSupported("an AsOf join without an equal condition");
		const left = this.build(p.left);
		const right = this.build(p.right);
		const width = p.left.schema.length;
		const wide = left.types.length;
		const both = (e: BoundExpr) => mapInputs(e, (i) => (i < width ? left.place[i]! : wide + right.place[i - width]!));
		const pairs = keys.map((k) => ({ left: this.at(left, k.left), right: this.at(right, k.right), nullSafe: k.nullSafe }));
		this.pure(left, rest, "JOIN condition");
		const options: LookupJoinOptions = {
			outer: p.type === "left",
			left,
			right,
			keys: pairs,
			rest: rest.map(both),
			leftAppendOnly: left.appendOnly,
		};
		const op = this.add(
			kind === "temporal" ? new TemporalJoin(options, restCondition(options.rest), this.ctx) : new AsOfJoin(options, this.ctx),
			left.op,
			right.op,
		);
		const temporal = kind === "temporal";
		return {
			...this.sideBySide(p, left, right, pairs),
			op,
			marks: temporal ? left.marks : new Map(),
			appendOnly: temporal && left.appendOnly,
			final: false,
		};
	}

	private aggregate(p: Aggregation): Stream {
		const from = this.build(p.input);
		if (p.aggs.some((a) => a.agg.name === "single_value"))
			throw notSupported("a scalar subquery that might produce more than one row in a streaming query", "Use an aggregate, or LIMIT 1");
		const keys = p.keys.map((k) => from.place[k]!);
		const calls = p.aggs.map((a): AggCall => mapAggCall(a, (e) => this.at(from, e)));
		this.pure(
			from,
			calls.flatMap((c) => (c.filter === undefined ? [] : [c.filter])),
			"AGGREGATE FILTER condition",
		);
		const marked = keys.flatMap((k, i) => (from.marks.has(k) ? [i] : []));
		if (this.onClose) {
			if (p.global) throw bindError("`EMIT ON WINDOW CLOSE` cannot be used for aggregation without `GROUP BY`");
			if (marked.length === 0)
				throw notSupported("Emit-On-Window-Close mode without a watermark column in GROUP BY", "Please try to GROUP BY a watermark column");
			if (new Set(marked.map((i) => from.marks.get(keys[i]!))).size > 1) {
				throw notSupported(
					"Emit-On-Window-Close mode with watermark columns in GROUP BY that come from different columns",
					"Please try to remove undesired columns from GROUP BY",
				);
			}
		}
		const window = marked[0] ?? null;
		const op = this.add(new Aggregate({ keys, calls, global: p.global, input: from, window, onClose: this.onClose }, this.ctx), from.op);
		const marks = new Map<number, number>();
		for (const i of this.onClose ? marked.slice(0, 1) : marked) marks.set(i, from.marks.get(keys[i]!)!);
		return {
			op,
			types: p.schema.map((f) => f.type),
			names: p.schema.map((f) => f.name),
			key: keys.map((_, i) => i),
			place: p.schema.map((_, i) => i),
			appendOnly: this.onClose || (from.appendOnly && calls.length === 0),
			marks,
			final: this.onClose,
		};
	}

	private over(p: Over): Stream {
		const from = this.build(p.input);
		const calls = p.calls.map((c): WindowCall => ({ ...c, args: c.args.map((e) => this.at(from, e)) }));
		const partitionBy = p.partitionBy.map((c) => from.place[c]!);
		const orderBy = p.orderBy.map((o) => ({ ...o, column: from.place[o.column]! }));
		const options = { types: from.types, calls, partitionBy, orderBy, key: from.key, zone: this.ctx.zone };
		const width = from.types.length;
		const shape = {
			types: [...from.types, ...calls.map((c) => c.type)],
			names: [...from.names, ...p.schema.slice(p.input.schema.length).map((f) => f.name)],
			key: from.key,
			place: [...from.place, ...calls.map((_, i) => width + i)],
		};
		if (this.onClose) {
			const [order] = orderBy;
			if (orderBy.length !== 1 || order!.desc || order!.nullsFirst)
				throw bindError("Only support window functions order by single column and in ascending order");
			const group = from.marks.get(order!.column);
			if (group === undefined) throw bindError(`The ORDER BY column \`${from.names[order!.column]}\` must be a watermark column`);
			if (!from.appendOnly && !from.final)
				throw notSupported("window functions in Emit-On-Window-Close mode on an input that is not append-only");
			const sorted = this.add(new SortOnClose(from.types, order!.column, from.key), from.op);
			const op = this.add(new OverWindowOnClose(options), sorted);
			return { ...shape, op, appendOnly: true, marks: new Map([[order!.column, group]]), final: true };
		}
		if (calls.some((c) => c.frame.units === "session"))
			throw notSupported("a session frame in general streaming mode", "Please consider using Emit-On-Window-Close mode.");
		const op = this.add(new OverWindow(options), from.op);
		const marks = new Map([...from.marks].filter(([c]) => partitionBy.includes(c)));
		return { ...shape, op, appendOnly: false, marks, final: false };
	}

	private topN(p: TopNNode): Stream {
		const from = this.build(p.input);
		const group = p.group.map((c) => from.place[c]!);
		const orderBy = p.orderBy.map((o) => ({ ...o, column: from.place[o.column]! }));
		const single = p.limit <= 1 && !p.withTies && p.rank === undefined;
		const key = single ? group : from.key;
		const window = group.findIndex((c) => from.marks.has(c));
		const op = this.add(
			new TopN({
				types: from.types,
				group,
				orderBy,
				limit: p.limit,
				offset: p.offset,
				withTies: p.withTies,
				key: from.key,
				outputKey: key,
				appendOnly: from.appendOnly,
				window: window === -1 ? null : window,
				...(p.rank === undefined ? {} : { rank: p.rank }),
			}),
			from.op,
		);
		const width = from.types.length;
		const ranked = p.rank !== undefined;
		return {
			op,
			types: ranked ? [...from.types, DataType.int8] : from.types,
			names: ranked ? [...from.names, p.rank!] : from.names,
			key,
			place: ranked ? [...from.place, width] : from.place,
			appendOnly: false,
			marks: new Map([...from.marks].filter(([c]) => group.includes(c))),
			final: false,
		};
	}

	private union(p: UnionAll): Stream {
		const from = p.inputs.map((x) => this.build(x));
		const n = p.schema.length;
		// Columns for the keys of all inputs. Those of the same type can be used by more than one.
		const extra: DataType[] = [];
		const slots = from.map((s) => {
			const taken = new Set<number>();
			return s.key.map((k) => {
				const shown = s.place.indexOf(k);
				if (shown !== -1) return shown;
				let slot = extra.findIndex((t, i) => !taken.has(i) && t.equals(s.types[k]!));
				if (slot === -1) slot = extra.push(s.types[k]!) - 1;
				taken.add(slot);
				return n + slot;
			});
		});
		const source = n + extra.length;
		const maps = from.map((s, i) => (row: Row): Row => {
			const out = new Array<Value>(source + 1).fill(null);
			for (let c = 0; c < n; c++) out[c] = row[s.place[c]!]!;
			for (const [j, k] of s.key.entries()) out[slots[i]![j]!] = row[k]!;
			out[source] = i;
			return out;
		});
		const types = [...p.schema.map((f) => f.type), ...extra, DataType.int4];
		const places = from.map((s) => s.place.slice(0, n));
		const op = this.add(new Union(maps, places, types), ...from.map((s) => s.op));
		const marks = new Map<number, number>();
		for (let c = 0; c < n; c++) if (from.every((s) => s.marks.has(s.place[c]!))) marks.set(c, ++this.groups);
		return {
			op,
			types,
			names: [...p.schema.map((f) => f.name), ...extra.map((_, i) => `_key_${i}`), "_src"],
			key: [...new Set([...slots.flat(), source])].sort((a, b) => a - b),
			place: p.schema.map((_, i) => i),
			appendOnly: from.every((s) => s.appendOnly),
			marks,
			final: from.every((s) => s.final),
		};
	}

	private projectSet(p: ProjectSetNode): Stream {
		const [call] = p.calls;
		if (p.calls.some((c) => c.args.some(hasNow))) {
			const plain = p.input.kind === "values" && p.input.rows.length === 1 && p.input.schema.length === 0;
			const last = call!.args[1];
			if (
				plain &&
				p.calls.length === 1 &&
				call!.fn.name === "generate_series" &&
				last !== undefined &&
				last.kind === "now" &&
				call!.args[0]!.type.kind === "timestamptz"
			) {
				const [start, , step] = call!.args;
				const op = this.add(new NowSeries(evaluate(start!) as bigint | null, evaluate(step!) as Interval | null, this.ctx));
				return {
					op,
					types: [DataType.timestamptz],
					names: ["generate_series"],
					key: [0],
					place: [0],
					appendOnly: true,
					marks: new Map([[0, ++this.groups]]),
					final: false,
				};
			}
			throw bindError(NOW_ERROR);
		}
		const from = this.build(p.input);
		const calls = p.calls.map((c) => ({ ...c, args: c.args.map((e) => this.at(from, e)) }));
		this.pure(
			from,
			calls.flatMap((c) => c.args),
			"table function argument",
		);
		const made = calls.find((c) => c.fn.external === true);
		if (made !== undefined && !from.appendOnly && !this.allowImpure)
			throw impure(`user-defined table function \`${made.fn.name}\``, "table function");
		const op = this.add(new ProjectSet(calls, this.ctx), from.op);
		const width = from.types.length;
		const id = width + calls.length;
		return {
			...from,
			op,
			types: [...from.types, ...calls.map((c) => c.type), DataType.int8],
			names: [...from.names, ...calls.map((c) => c.fn.name), "projected_row_id"],
			key: [id, ...from.key],
			place: [...from.place, ...calls.map((_, i) => width + i), ...(p.ordinality ? [id] : [])],
		};
	}

	private changelog(p: ChangeLogNode): Stream {
		const from = this.build(p.input);
		const picked = this.project(
			from,
			inputs(p.input.schema).map((e) => this.at(from, e)),
			p.input.schema.map((f) => f.name),
		);
		const n = p.input.schema.length;
		const width = picked.types.length;
		const op = this.add(new ChangeLog(this.rowId), picked.op);
		return {
			op,
			types: [...picked.types, DataType.int2, DataType.serial],
			names: [...picked.names, "changelog_op", "_changelog_row_id"],
			key: [width + 1],
			place: [...picked.place.slice(0, n), width, width + 1],
			appendOnly: true,
			marks: new Map(),
			final: false,
		};
	}

	private gapFill(p: GapFill): Stream {
		const from = this.build(p.input);
		const time = from.place[p.time]!;
		const node = {
			time,
			partitionBy: p.partitionBy.map((c) => from.place[c]!),
			fill: p.fill.map((f) => ({ ...f, column: from.place[f.column]! })),
		};
		const interval = evaluate(p.interval, STRICT) as Interval;
		const key = [...new Set([...from.key, time, ...node.partitionBy])];
		if (this.onClose) {
			const group = from.marks.get(time);
			if (group === undefined) throw notSupported("GAP_FILL in Emit-On-Window-Close mode without a watermark on the time column");
			const sorted = this.add(new SortOnClose(from.types, time, from.key), from.op);
			const op = this.add(new GapFillOnClose(node, from.types, interval, this.ctx.zone), sorted);
			return { ...from, op, key, appendOnly: true, marks: new Map(), final: true };
		}
		const op = this.add(new StreamGapFill(node, from.types, from.key, interval, this.ctx.zone), from.op);
		return { ...from, op, key, appendOnly: false, marks: new Map(), final: false };
	}

	/** Holds the result back until it is final, when the query asks for that. */
	finished(s: Stream): Stream {
		if (!this.onClose || s.final) return s;
		const [first] = [...s.marks.keys()].sort((a, b) => a - b);
		if (first === undefined) {
			throw new RisingWaveError(SqlState.FeatureNotSupported, "The query cannot be executed in Emit-On-Window-Close mode.", {
				hint: "Try define a watermark column in the source, or avoid aggregation without GROUP BY",
			});
		}
		const op = this.add(new SortOnClose(s.types, first, s.key), s.op);
		return { ...s, op, appendOnly: true, marks: new Map([[first, s.marks.get(first)!]]), final: true };
	}

	/** The result of a query, with the columns it shows first and hidden ones for the key behind. */
	output(p: Plan): Stream {
		const s = this.finished(this.build(p));
		const n = p.schema.length;
		const plain = s.place.every((c, i) => c === i) && s.types.length === new Set([...s.place, ...s.key]).size;
		if (plain) return { ...s, names: s.names.map((x, i) => (i < n ? p.schema[i]!.name : x)) };
		return {
			...this.project(
				s,
				s.place.map((c) => input(c, s.types[c]!)),
				p.schema.map((f) => f.name),
			),
			final: s.final,
		};
	}
}

/** True when the right side of a join is a table to look rows up in. */
function isTemporal(p: Plan): boolean {
	return p.kind === "scan" ? p.temporal === true : (p.kind === "filter" || p.kind === "project") && isTemporal(p.input);
}
