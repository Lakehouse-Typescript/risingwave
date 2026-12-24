import { asOfCondition } from "../batch/execute.ts";
import { type EquiKey, joinKey } from "../batch/join-keys.ts";
import { compile, compileCondition } from "../expr/compile.ts";
import type { BoundExpr, Evaluator } from "../expr/expr.ts";
import { type Key, opsOf, type Row, rowComparator, rowKey, sameValues, type Value } from "../types/value.ts";
import { type Chunk, ChunkBuilder, DELETE, INSERT } from "./chunk.ts";
import { Difference } from "./difference.ts";
import type { JoinSide } from "./join.ts";
import { Operator, type StreamContext } from "./operator.ts";
import { StateLog } from "./state.ts";

export interface LookupJoinOptions {
	readonly outer: boolean;
	readonly left: JoinSide;
	readonly right: JoinSide;
	readonly keys: readonly EquiKey[];
	readonly rest: readonly BoundExpr[];
	readonly leftAppendOnly: boolean;
}

/** Rows by their join key, and then by their own key. */
class Lookup {
	readonly buckets = new Map<Key, Map<Key, Row>>();
	readonly state: StateLog;
	readonly key: (row: Row) => Key | undefined;
	private readonly rowKey: (row: Row) => Key;

	constructor(side: JoinSide, exprs: readonly BoundExpr[], nullSafe: readonly boolean[], ctx: StreamContext) {
		this.key = exprs.length === 0 ? () => 0 : joinKey(exprs, nullSafe, ctx);
		this.rowKey = rowKey(side.types, side.key);
		this.state = new StateLog(side.types, side.key, (row) => void this.set(row));
	}

	set(row: Row): Key | undefined {
		const k = this.key(row);
		if (k === undefined) return undefined;
		let bucket = this.buckets.get(k);
		if (bucket === undefined) this.buckets.set(k, (bucket = new Map()));
		bucket.set(this.rowKey(row), row);
		return k;
	}

	apply(row: Row, added: boolean): Key | undefined {
		if (added) {
			const k = this.set(row);
			if (k !== undefined) this.state.put(row);
			return k;
		}
		const k = this.key(row);
		const bucket = k === undefined ? undefined : this.buckets.get(k);
		if (bucket?.delete(this.rowKey(row))) this.state.delete(row);
		if (bucket?.size === 0) this.buckets.delete(k!);
		return k;
	}

	get(key: Key | undefined): Iterable<Row> {
		return (key === undefined ? undefined : this.buckets.get(key)?.values()) ?? [];
	}
}

/**
 * `FOR SYSTEM_TIME AS OF PROCTIME()`: joins each left row to the right rows of the moment.
 * Later changes on the right do not change results that are out already.
 */
export class TemporalJoin extends Operator {
	private readonly right: Lookup;
	private readonly leftKey: (row: Row) => Key | undefined;
	private readonly test: ((row: Row) => boolean) | null;
	private readonly outer: boolean;
	private readonly nulls: Row;
	/** What each left row was joined to, to take it back later. */
	private readonly made: Map<Key, Row[]> | null;
	private readonly rowKey: (row: Row) => Key;
	private waiting: Chunk[] = [];

	constructor(options: LookupJoinOptions, condition: BoundExpr | null, ctx: StreamContext) {
		super("StreamTemporalJoin");
		const { left, right, keys, outer, leftAppendOnly } = options;
		const safe = keys.map((k) => k.nullSafe);
		this.right = new Lookup(
			right,
			keys.map((k) => k.right),
			safe,
			ctx,
		);
		this.leftKey =
			keys.length === 0
				? () => 0
				: joinKey(
						keys.map((k) => k.left),
						safe,
						ctx,
					);
		this.test = condition === null ? null : compileCondition(condition, ctx);
		this.outer = outer;
		this.nulls = right.types.map(() => null);
		this.rowKey = rowKey(left.types, left.key);
		this.made = leftAppendOnly ? null : new Map();
		this.states.push(this.right.state);
		if (this.made !== null) {
			const types = [...left.types, ...right.types];
			this.states.push(
				new StateLog(types, [...left.key, ...right.key.map((k) => k + left.types.length)], (row) => {
					const k = this.rowKey(row);
					this.made!.set(k, [...(this.made!.get(k) ?? []), row]);
				}),
			);
		}
	}

	push(chunk: Chunk, port: number): void {
		if (port === 1) for (let i = 0; i < chunk.rows.length; i++) this.right.apply(chunk.rows[i]!, chunk.op(i) > 0);
		else this.waiting.push(chunk);
	}

	override barrier(): void {
		const out = new ChunkBuilder();
		const memo = this.states[1];
		for (const chunk of this.waiting) {
			for (let i = 0; i < chunk.rows.length; i++) {
				const row = chunk.rows[i]!;
				if (chunk.op(i) < 0) {
					const k = this.rowKey(row);
					for (const old of this.made?.get(k) ?? []) {
						out.add(DELETE, old);
						memo!.delete(old);
					}
					this.made?.delete(k);
					continue;
				}
				const joined: Row[] = [];
				for (const r of this.right.get(this.leftKey(row))) {
					const both = row.concat(r);
					if (this.test === null || this.test(both)) joined.push(both);
				}
				if (joined.length === 0 && this.outer) joined.push(row.concat(this.nulls));
				for (const j of joined) out.add(INSERT, j);
				if (this.made !== null && joined.length > 0) {
					this.made.set(this.rowKey(row), joined);
					for (const j of joined) memo!.put(j);
				}
			}
		}
		this.waiting = [];
		this.emit(out.take());
		for (const [column, value] of this.pending) this.emitWatermark(column, value);
		this.pending = [];
	}
	private pending: [number, Value][] = [];

	override watermark(column: number, value: Value, port: number): void {
		if (port === 0) this.pending.push([column, value]);
	}
}

/** Joins each left row to the closest right row on one side of it. */
export class AsOfJoin extends Operator {
	private readonly left: Lookup;
	private readonly right: Lookup;
	private readonly outer: boolean;
	private readonly nulls: Row;
	private readonly dirty = new Set<Key>();
	private readonly last = new Map<Key, Row[]>();
	private readonly x: Evaluator;
	private readonly y: Evaluator;
	private readonly compare: (a: Value, b: Value) => number;
	private readonly op: ">=" | ">" | "<=" | "<";
	private readonly byKey: (a: Row, b: Row) => number;
	private readonly rowKey: (row: Row) => Key;
	private readonly out: Difference;
	/** Left rows with a NULL that can match nothing, before this epoch and now. */
	private readonly alone = new Map<Key, { readonly before: Row[]; now: Row[] }>();
	private restored = true;

	constructor(options: LookupJoinOptions, ctx: StreamContext) {
		super("StreamAsOfJoin");
		const { left, right, keys, rest, outer } = options;
		const safe = keys.map((k) => k.nullSafe);
		this.left = new Lookup(
			left,
			keys.map((k) => k.left),
			safe,
			ctx,
		);
		this.right = new Lookup(
			right,
			keys.map((k) => k.right),
			safe,
			ctx,
		);
		this.outer = outer;
		this.nulls = right.types.map(() => null);
		const c = asOfCondition(rest, left.types.length);
		this.x = compile(c.left, ctx);
		this.y = compile(c.right, ctx);
		this.op = c.op;
		this.compare = opsOf(c.left.type).compare;
		this.byKey = rowComparator(
			right.types,
			right.key.map((column) => ({ column, desc: false, nullsFirst: false })),
		);
		this.rowKey = rowKey(left.types, left.key);
		this.out = new Difference(this.rowKey, sameValues([...left.types, ...right.types]));
		this.states.push(this.left.state, this.right.state);
	}

	push(chunk: Chunk, port: number): void {
		if (this.restored) this.settle();
		const side = port === 0 ? this.left : this.right;
		for (let i = 0; i < chunk.rows.length; i++) {
			const row = chunk.rows[i]!;
			const added = chunk.op(i) > 0;
			const k = side.apply(row, added);
			if (k !== undefined) this.dirty.add(k);
			else if (port === 0 && this.outer) {
				const id = this.rowKey(row);
				const joined = [row.concat(this.nulls)];
				const known = this.alone.get(id);
				if (known === undefined) this.alone.set(id, added ? { before: [], now: joined } : { before: joined, now: [] });
				else known.now = added ? joined : [];
			}
		}
	}

	private settle(): void {
		this.restored = false;
		for (const k of this.left.buckets.keys()) this.last.set(k, this.joined(k));
	}

	private joined(key: Key): Row[] {
		const { compare, op } = this;
		const right: { v: Value; row: Row }[] = [];
		for (const row of this.right.get(key)) {
			const v = this.y(row);
			if (v !== null) right.push({ v, row });
		}
		// Of rows with the same value, the one with the smallest key counts.
		right.sort((a, b) => compare(a.v, b.v) || this.byKey(a.row, b.row));
		const out: Row[] = [];
		for (const l of this.left.get(key)) {
			const v = this.x(l);
			// Number of right rows that come before the left row.
			let low = 0;
			let high = v === null ? 0 : right.length;
			const strict = op === ">" || op === "<=";
			while (low < high) {
				const mid = (low + high) >> 1;
				const c = compare(right[mid]!.v, v);
				if (strict ? c < 0 : c <= 0) low = mid + 1;
				else high = mid;
			}
			if (op.startsWith(">")) for (low--; low > 0 && compare(right[low - 1]!.v, right[low]!.v) === 0; ) low--;
			const found = v === null ? undefined : right[low];
			if (found !== undefined) out.push(l.concat(found.row));
			else if (this.outer) out.push(l.concat(this.nulls));
		}
		return out;
	}

	override barrier(): void {
		if (this.restored) this.settle();
		for (const k of this.dirty) {
			const now = this.joined(k);
			this.out.add(this.last.get(k) ?? [], now);
			if (now.length === 0) this.last.delete(k);
			else this.last.set(k, now);
		}
		this.dirty.clear();
		for (const { before, now } of this.alone.values()) this.out.add(before, now);
		this.alone.clear();
		this.emit(this.out.take());
	}
}
