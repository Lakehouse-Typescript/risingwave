import { projector, zip } from "../batch/execute.ts";
import { compile, compileCondition, compileSet, evaluate } from "../expr/compile.ts";
import { type BoundExpr, impureName, type SetCall } from "../expr/expr.ts";
import { hopWindows } from "../expr/hop.ts";
import type { Hop } from "../plan/plan.ts";
import { DataType } from "../types/data-type.ts";
import type { Interval } from "../types/interval.ts";
import { type Key, opsOf, type Row, rowKey, sameValues, type Value, widen } from "../types/value.ts";
import { Chunk, DELETE, INSERT, type Op, UPDATE_DELETE, UPDATE_INSERT } from "./chunk.ts";
import { Operator, type StreamContext } from "./operator.ts";
import { StateLog } from "./state.ts";

/** Reads the changes of a table, of a materialized view or of a source, and picks columns. */
export class Input extends Operator {
	/** Columns of the relation, in output order. */
	columns: readonly number[];
	private width: number;
	private pick: ((row: Row) => Row) | null = null;
	private readonly same: (a: Row, b: Row) => boolean;
	/** For output columns whose type has changed since, how to get back to the old type. */
	private readonly convert = new Map<number, (v: Value) => Value>();

	constructor(name: string, columns: readonly number[], types: readonly DataType[], width: number) {
		super(name);
		this.same = sameValues(types);
		this.columns = columns;
		this.width = width;
		this.resize(width);
	}

	/** Tells how many columns the relation has now. */
	resize(width: number): void {
		this.width = width;
		const { columns } = this;
		const all = columns.length === width && columns.every((c, i) => c === i);
		const { convert } = this;
		if (convert.size > 0) this.pick = (row) => columns.map((c, i) => convert.get(i)?.(row[c]!) ?? (convert.has(i) ? null : row[c]!));
		else this.pick = all ? null : (row) => columns.map((c) => row[c]!);
	}

	/** Tells that a column of the relation has another type now. */
	retype(column: number, back: (v: Value) => Value): void {
		for (const [i, c] of this.columns.entries()) {
			if (c !== column) continue;
			const next = this.convert.get(i);
			this.convert.set(i, next === undefined ? back : (v) => next(back(v)));
		}
		this.resize(this.width);
	}

	/** Tells that the columns of the relation have other places now. */
	move(to: (column: number) => number): void {
		this.columns = this.columns.map(to);
	}

	push(chunk: Chunk): void {
		this.emit(this.pick === null ? chunk : changed(chunk.map(this.pick), this.same));
	}

	override watermark(column: number, value: Value): void {
		for (const [i, c] of this.columns.entries()) if (c === column) this.emitWatermark(i, value);
	}
}

/** Rows that are there from the start. */
export class Values extends Operator {
	private rows: Row[] | null;

	constructor(rows: Row[]) {
		super("StreamValues");
		this.rows = rows;
		// Remembers that the rows are out already.
		this.states.push(new StateLog([DataType.boolean], [0], () => (this.rows = null)));
	}

	push(): void {}

	override barrier(): void {
		if (this.rows === null) return;
		this.emit(Chunk.inserts(this.rows));
		this.rows = null;
		this.states[0]!.put([true]);
	}
}

/** One row with the time of the epoch. */
export class NowInput extends Operator {
	private readonly ctx: StreamContext;
	private last: Value = null;

	constructor(ctx: StreamContext) {
		super("StreamNow");
		this.ctx = ctx;
		this.states.push(
			new StateLog([DataType.int4, DataType.timestamptz], [0], (row) => {
				this.last = row[1]!;
			}),
		);
	}

	push(): void {}

	override barrier(): void {
		const now = this.ctx.now.value;
		if (now === this.last) return;
		this.emit(this.last === null ? Chunk.inserts([[now]]) : new Chunk([[this.last], [now]], [UPDATE_DELETE, UPDATE_INSERT]));
		this.last = now;
		this.states[0]!.put([0, now]);
		this.emitWatermark(0, now);
	}
}

/** How the watermark of an output column follows from that of an input column. */
export interface WatermarkRule {
	readonly from: number;
	readonly to: number;
	/** Computes the value from a row in which only the input column counts. */
	readonly expr: BoundExpr;
}

export class Project extends Operator {
	private readonly map: (row: Row) => Row;
	private readonly same: (a: Row, b: Row) => boolean;
	private readonly rules: { from: number; to: number; f: (v: Value) => Value }[];
	/** Results of functions like `random()`, which have to be the same when a row goes away. */
	private readonly made: Map<Key, Row> | null;
	private readonly key: (row: Row) => Key;

	constructor(
		exprs: readonly BoundExpr[],
		rules: readonly WatermarkRule[],
		input: { types: readonly DataType[]; key: readonly number[]; appendOnly: boolean },
		ctx: StreamContext,
	) {
		super("StreamProject");
		this.map = projector(exprs, ctx);
		this.same = sameValues(exprs.map((e) => e.type));
		this.rules = rules.map((r) => {
			const f = compile(r.expr, ctx);
			const row: Row = new Array<Value>(input.types.length).fill(null);
			return {
				from: r.from,
				to: r.to,
				f: (v) => {
					row[r.from] = v;
					return f(row);
				},
			};
		});
		this.key = rowKey(input.types, input.key);
		this.made = !input.appendOnly && exprs.some((e) => impureName(e) !== undefined) ? new Map() : null;
		if (this.made !== null) {
			const n = input.key.length;
			const keyTypes = input.key.map((k) => input.types[k]!);
			const keyOf = rowKey(
				keyTypes,
				keyTypes.map((_, i) => i),
			);
			const types = [...keyTypes, ...exprs.map((e) => e.type)];
			this.states.push(
				new StateLog(
					types,
					keyTypes.map((_, i) => i),
					(row) => this.made!.set(keyOf(row), row.slice(n)),
				),
			);
			this.keyValues = (row) => input.key.map((k) => row[k]!);
		}
	}
	private readonly keyValues: (row: Row) => Row = () => [];

	push(chunk: Chunk): void {
		const { made } = this;
		if (made === null) {
			this.emit(changed(chunk.map(this.map), this.same));
			return;
		}
		const [state] = this.states;
		const rows = chunk.rows.map((r, i) => {
			const k = this.key(r);
			if (chunk.op(i) > 0) {
				const out = this.map(r);
				made.set(k, out);
				state!.put([...this.keyValues(r), ...out]);
				return out;
			}
			const out = made.get(k) ?? this.map(r);
			made.delete(k);
			state!.delete([...this.keyValues(r), ...out]);
			return out;
		});
		this.emit(changed(new Chunk(rows, chunk.ops), this.same));
	}

	override watermark(column: number, value: Value): void {
		for (const r of this.rules) {
			if (r.from !== column) continue;
			const v = r.f(value);
			if (v !== null) this.emitWatermark(r.to, v);
		}
	}
}

/** The changes without the updates that make no difference any more, now that other columns are gone. */
function changed(chunk: Chunk, same: (a: Row, b: Row) => boolean): Chunk {
	const { rows, ops } = chunk;
	if (ops === null) return chunk;
	const noop = (i: number) => ops[i] === UPDATE_DELETE && ops[i + 1] === UPDATE_INSERT && same(rows[i]!, rows[i + 1]!);
	if (!rows.some((_, i) => noop(i))) return chunk;
	const keep: number[] = [];
	for (let i = 0; i < rows.length; i++) {
		if (noop(i)) i++;
		else keep.push(i);
	}
	return new Chunk(
		keep.map((i) => rows[i]!),
		keep.map((i) => ops[i]!),
	);
}

export class Filter extends Operator {
	private readonly test: (row: Row) => boolean;

	constructor(condition: BoundExpr, ctx: StreamContext) {
		super("StreamFilter");
		this.test = compileCondition(condition, ctx);
	}

	push(chunk: Chunk): void {
		this.emit(select(chunk, this.test));
	}

	override watermark(column: number, value: Value): void {
		this.emitWatermark(column, value);
	}
}

/** Keeps some of the changes. What is left of an update that lost a part is a plain insert or delete. */
export function select(chunk: Chunk, test: (row: Row, i: number) => boolean): Chunk {
	const { rows, ops } = chunk;
	if (ops === null) return Chunk.inserts(rows.filter(test));
	const out: Row[] = [];
	const kept: Op[] = [];
	for (let i = 0; i < rows.length; i++) {
		const op = ops[i]!;
		if (op === UPDATE_DELETE && ops[i + 1] === UPDATE_INSERT) {
			const before = test(rows[i]!, i);
			const after = test(rows[i + 1]!, i + 1);
			if (before) {
				out.push(rows[i]!);
				kept.push(after ? UPDATE_DELETE : DELETE);
			}
			if (after) {
				out.push(rows[i + 1]!);
				kept.push(before ? UPDATE_INSERT : INSERT);
			}
			i++;
		} else if (test(rows[i]!, i)) {
			out.push(rows[i]!);
			kept.push(op);
		}
	}
	return new Chunk(out, kept);
}

/** Makes several rows out of one. */
abstract class Multiply extends Operator {
	protected abstract expand(row: Row, out: Row[]): void;

	push(chunk: Chunk): void {
		const rows: Row[] = [];
		const ops: Op[] | null = chunk.ops === null ? null : [];
		for (let i = 0; i < chunk.rows.length; i++) {
			this.expand(chunk.rows[i]!, rows);
			if (ops !== null) {
				const op = chunk.ops![i]! > 0 ? INSERT : DELETE;
				while (ops.length < rows.length) ops.push(op);
			}
		}
		this.emit(new Chunk(rows, ops));
	}
}

/** Adds the start and the end of each hopping window. */
export class HopWindow extends Multiply {
	private readonly time: number;
	private readonly width: number;
	private readonly windows: (v: Value) => [Value, Value][];

	constructor(p: Hop, time: number, types: readonly DataType[], ctx: StreamContext) {
		super("StreamHopWindow");
		const interval = (e: BoundExpr) => evaluate(e, ctx) as Interval;
		this.time = time;
		this.width = types.length;
		this.windows = hopWindows(types[time]!, interval(p.slide), interval(p.size), interval(p.offset));
	}

	protected expand(row: Row, out: Row[]): void {
		const t = row[this.time]!;
		if (t !== null) for (const [start, end] of this.windows(t)) out.push(widen(row, [start, end]));
	}

	override watermark(column: number, value: Value): void {
		this.emitWatermark(column, value);
		if (column !== this.time) return;
		const [start, end] = this.windows(value)[0]!;
		this.emitWatermark(this.width, start);
		this.emitWatermark(this.width + 1, end);
	}
}

/** Repeats each row for every grouping set. */
export class Expand extends Multiply {
	private readonly sets: { used: boolean[]; flag: bigint }[];
	private readonly keys: readonly number[];

	constructor(sets: readonly (readonly number[])[], keys: readonly number[]) {
		super("StreamExpand");
		this.keys = keys;
		this.sets = sets.map((s, i) => ({ used: keys.map((k) => s.includes(k)), flag: BigInt(i) }));
	}

	protected expand(row: Row, out: Row[]): void {
		for (const { used, flag } of this.sets) {
			const keys = this.keys.map((k, i) => (used[i] ? row[k]! : null));
			out.push(row.concat(keys, [flag]));
		}
	}

	override watermark(column: number, value: Value): void {
		this.emitWatermark(column, value);
	}
}

/** Runs table functions side by side. Adds their results, and the number of the result. */
export class ProjectSet extends Multiply {
	private readonly calls: ((row: Row) => Iterable<Value>)[];

	constructor(calls: readonly SetCall[], ctx: StreamContext) {
		super("StreamProjectSet");
		this.calls = calls.map((c) => compileSet(c, ctx));
	}

	protected expand(row: Row, out: Row[]): void {
		for (const { values, at } of zip(this.calls.map((f) => f(row)))) out.push(row.concat(values, [BigInt(at)]));
	}

	override watermark(column: number, value: Value): void {
		this.emitWatermark(column, value);
	}
}

/** Puts the rows of several inputs together. A row says which input it came from. */
export class Union extends Operator {
	private readonly maps: readonly ((row: Row) => Row)[];
	/** Where each input has the columns of the result. */
	private readonly places: readonly (readonly number[])[];
	private readonly low: Map<number, Value>[];
	private readonly sent = new Map<number, Value>();
	private readonly types: readonly DataType[];

	constructor(maps: readonly ((row: Row) => Row)[], places: readonly (readonly number[])[], types: readonly DataType[]) {
		super("StreamUnion");
		this.maps = maps;
		this.places = places;
		this.types = types;
		this.low = maps.map(() => new Map());
	}

	push(chunk: Chunk, port: number): void {
		this.emit(chunk.map(this.maps[port]!));
	}

	override watermark(column: number, value: Value, port: number): void {
		for (const [c, place] of this.places[port]!.entries()) if (place === column) this.reached(c, value, port);
	}

	/** A column is only as far as the input that is furthest behind. */
	private reached(column: number, value: Value, port: number): void {
		this.low[port]!.set(column, value);
		const { compare } = opsOf(this.types[column]!);
		let least: Value = value;
		for (const seen of this.low) {
			const v = seen.get(column);
			if (v === undefined) return;
			if (compare(v, least) < 0) least = v;
		}
		const before = this.sent.get(column);
		if (before !== undefined && compare(before, least) >= 0) return;
		this.sent.set(column, least);
		this.emitWatermark(column, least);
	}
}

/** Drops rows that come too late, and announces how far the time column has got. */
export class WatermarkFilter extends Operator {
	readonly column: number;
	private readonly onDrop: StreamContext["onWatermarkDrop"];
	/** Diagnostic counters for this operator instance, separate from checkpointed state. */
	lateRows = 0n;
	nullRows = 0n;
	private readonly delayed: (row: Row) => Value;
	private readonly compare: (a: Value, b: Value) => number;
	private current: Value = null;
	private sent: Value = null;

	/** With `pass` late rows go on to the table, which has to know about them to delete a row that they replace. */
	private readonly pass: boolean;

	constructor(column: number, expr: BoundExpr, ctx: StreamContext, pass = false) {
		super("StreamWatermarkFilter");
		this.onDrop = ctx.onWatermarkDrop;
		this.pass = pass;
		this.column = column;
		this.delayed = compile(expr, ctx);
		this.compare = opsOf(expr.type).compare;
		this.states.push(
			new StateLog([DataType.int4, expr.type], [0], (row) => {
				this.current = row[1]!;
			}),
		);
		this.states[0]!.current = () => (this.current === null ? [] : [[0, this.current]]);
	}

	push(chunk: Chunk): void {
		const before = this.current;
		let late = 0;
		let missing = 0;
		for (let i = 0; i < chunk.rows.length; i++) {
			if (chunk.op(i) < 0) continue;
			const v = this.delayed(chunk.rows[i]!);
			if (v !== null && (this.current === null || this.compare(v, this.current) > 0)) this.current = v;
		}
		this.emit(
			before === null || this.pass
				? chunk
				: select(chunk, (row, i) => {
						const t = row[this.column]!;
						if (t !== null && this.compare(t, before) >= 0) return true;
						if (chunk.op(i) > 0) {
							if (t === null) missing++;
							else late++;
						}
						return false;
					}),
		);
		if (late) {
			this.lateRows += BigInt(late);
			this.onDrop?.("late", late);
		}
		if (missing) {
			this.nullRows += BigInt(missing);
			this.onDrop?.("null", missing);
		}
	}

	override watermark(column: number, value: Value): void {
		if (column !== this.column) this.emitWatermark(column, value);
	}

	override barrier(): void {
		if (this.current === null || this.current === this.sent) return;
		this.sent = this.current;
		this.states[0]!.put([0, this.current]);
		this.emitWatermark(this.column, this.current);
	}
}

const CHANGE_NUMBERS: Record<Op, number> = { [INSERT]: 1, [DELETE]: 2, [UPDATE_INSERT]: 3, [UPDATE_DELETE]: 4 };

/** Turns changes into rows that say what changed. */
export class ChangeLog extends Operator {
	private readonly rowId: () => bigint;

	constructor(rowId: () => bigint) {
		super("StreamChangeLog");
		this.rowId = rowId;
	}

	push(chunk: Chunk): void {
		this.emit(Chunk.inserts(chunk.rows.map((row, i) => widen(row, [CHANGE_NUMBERS[chunk.op(i)]!, this.rowId()]))));
	}
}

/** Lets no row go away: deletes are dropped, and an update is a new row. */
export class OnlyInserts extends Operator {
	constructor() {
		super("StreamOnlyInserts");
	}

	push(chunk: Chunk): void {
		const rows = chunk.rows.filter((_, i) => chunk.op(i) > 0);
		if (rows.length > 0) this.emit(Chunk.inserts(rows));
	}
}
