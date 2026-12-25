import { type EquiKey, joinKey } from "../batch/join-keys.ts";
import { compile, compileCondition } from "../expr/compile.ts";
import type { BoundExpr, Evaluator } from "../expr/expr.ts";
import type { JoinKind } from "../plan/plan.ts";
import type { DataType } from "../types/data-type.ts";
import { type Key, opsOf, type Row, rowKey, sameValues, type Value } from "../types/value.ts";
import { type Chunk, ChunkBuilder, DELETE, INSERT } from "./chunk.ts";
import { Operator, type StreamContext } from "./operator.ts";
import { StateLog } from "./state.ts";

interface Entry {
	readonly row: Row;
	/** Number of rows on the other side that it matches. */
	degree: number;
}

const FEW = 12;

/** Rows of one side with the same join key. Most of the time there are only a few. */
class Bucket {
	readonly entries: Entry[];
	private index: Map<Key, Entry> | null = null;

	constructor(first: Entry) {
		this.entries = [first];
	}

	add(entry: Entry, key: (row: Row) => Key): void {
		this.entries.push(entry);
		if (this.index !== null) this.index.set(key(entry.row), entry);
		else if (this.entries.length > FEW) this.index = new Map(this.entries.map((e) => [key(e.row), e]));
	}

	remove(row: Row, key: (row: Row) => Key, same: (a: Row, b: Row) => boolean): Entry | undefined {
		const { entries, index } = this;
		let found: Entry | undefined;
		if (index !== null) {
			const k = key(row);
			found = index.get(k);
			index.delete(k);
		} else found = entries.find((e) => same(e.row, row));
		if (found === undefined) return undefined;
		const last = entries.pop()!;
		if (last !== found) entries[entries.indexOf(found)] = last;
		return found;
	}
}

export interface JoinSide {
	readonly types: readonly DataType[];
	/** Columns that tell the rows of this side apart. */
	readonly key: readonly number[];
}

class Side {
	readonly buckets = new Map<Key, Bucket>();
	size = 0;
	readonly key: (row: Row) => Key | undefined;
	readonly rowKey: (row: Row) => Key;
	readonly same: (a: Row, b: Row) => boolean;
	readonly state: StateLog;
	readonly nulls: Row;
	/** Rows without a match are passed on with NULLs for the other side. */
	readonly outer: boolean;

	constructor(side: JoinSide, key: (row: Row) => Key | undefined, outer: boolean) {
		this.key = key;
		this.rowKey = rowKey(side.types, side.key);
		const sameKey = sameValues(side.key.map((k) => side.types[k]!));
		this.same = (a, b) => a === b || sameKey(pick(a, side.key), pick(b, side.key));
		this.nulls = side.types.map(() => null);
		this.outer = outer;
		// The degree is worked out again when the state comes back.
		this.state = new StateLog(side.types, side.key, (row) => this.add(row, 0));
	}

	add(row: Row, degree: number): void {
		const k = this.key(row);
		if (k !== undefined) this.enter(k, { row, degree });
	}

	enter(k: Key, entry: Entry): void {
		const bucket = this.buckets.get(k);
		if (bucket === undefined) this.buckets.set(k, new Bucket(entry));
		else bucket.add(entry, this.rowKey);
		this.size++;
	}

	remove(k: Key, row: Row): void {
		const bucket = this.buckets.get(k);
		if (bucket?.remove(row, this.rowKey, this.same) === undefined) return;
		if (bucket.entries.length === 0) this.buckets.delete(k);
		this.size--;
		this.state.delete(row);
	}
}

const pick = (row: Row, columns: readonly number[]): Row => columns.map((c) => row[c]!);

/** A condition under which a row of one side cannot match any new row of the other side: its column is lower than the value. */
export interface Bound {
	readonly side: 0 | 1;
	readonly column: number;
	/** Column of the other side with the watermark that the value is computed from. */
	readonly from: number;
	/** Over a row with only that watermark. */
	readonly value: BoundExpr;
	readonly type: DataType;
	/** Rows of this side never go away. */
	readonly appendOnly: boolean;
}

interface Limit extends Bound {
	readonly f: Evaluator;
	readonly compare: (a: Value, b: Value) => number;
	/** Rows below this can be forgotten. */
	old: Value;
	/** What was passed on last. */
	passed: Value;
}

export interface HashJoinOptions {
	readonly type: JoinKind;
	readonly nullAware: boolean;
	readonly left: JoinSide;
	readonly right: JoinSide;
	readonly keys: readonly EquiKey[];
	readonly rest: BoundExpr | null;
	/** A join key that is a column with a watermark on both sides. */
	readonly window: { readonly left: number; readonly right: number; readonly type: DataType } | null;
	readonly bounds: readonly Bound[];
}

/**
 * Joins two changing inputs. Keeps the rows of both.
 *
 * A full join has one more column, which is true for a row of the right side without a match.
 * It tells that row from one of the left side when the keys of both have nothing but NULL.
 */
export class HashJoin extends Operator {
	private readonly type: JoinKind;
	private readonly nullAware: boolean;
	private readonly sides: readonly [Side, Side];
	private readonly test: ((row: Row) => boolean) | null;
	private readonly out = new ChunkBuilder();
	private readonly window: HashJoinOptions["window"];
	private readonly low: [Value, Value] = [null, null];
	private cleaned: Value = null;
	/** Number of keys after the last time old ones were removed. */
	private keptKeys = 0;
	private readonly limits: readonly Limit[];
	private readonly marks: readonly [Map<number, Value>, Map<number, Value>] = [new Map(), new Map()];
	/** Number of rows after the last time old ones were removed. */
	private keptRows = 0;
	private restoring = true;
	private readonly width: number;

	constructor(options: HashJoinOptions, ctx: StreamContext) {
		super("StreamHashJoin");
		const { type, keys, rest } = options;
		this.type = type;
		this.nullAware = options.nullAware;
		const safe = keys.map((k) => k.nullSafe);
		const constant = () => 0;
		const keyOf = (exprs: BoundExpr[]) => (exprs.length === 0 ? constant : joinKey(exprs, safe, ctx));
		const left = new Side(options.left, keyOf(keys.map((k) => k.left)), type === "left" || type === "full");
		const right = new Side(options.right, keyOf(keys.map((k) => k.right)), type === "right" || type === "full");
		this.sides = [left, right];
		this.states.push(left.state, right.state);
		this.test = rest === null ? null : compileCondition(rest, ctx);
		this.window = options.window;
		this.limits = options.bounds.map((b) => ({ ...b, f: compile(b.value, ctx), compare: opsOf(b.type).compare, old: null, passed: null }));
		this.width = options.left.types.length;
	}

	/** Counts matches again after a restart. */
	private recount(): void {
		this.restoring = false;
		if (this.nullAware) return;
		const [left, right] = this.sides;
		const semi = this.type === "semi" || this.type === "anti";
		if (!semi && !left.outer && !right.outer) return;
		for (const [k, bucket] of left.buckets) {
			const others = right.buckets.get(k);
			if (others === undefined) continue;
			for (const l of bucket.entries) {
				for (const r of others.entries) {
					if (this.test !== null && !this.test(l.row.concat(r.row))) continue;
					l.degree++;
					r.degree++;
				}
			}
		}
	}

	push(chunk: Chunk, port: number): void {
		if (this.restoring) this.recount();
		const semi = this.type === "semi" || this.type === "anti";
		for (let i = 0; i < chunk.rows.length; i++) {
			const added = chunk.op(i) > 0;
			if (this.nullAware) this.notIn(chunk.rows[i]!, added, port);
			else if (semi) this.semi(chunk.rows[i]!, added, port);
			else this.change(chunk.rows[i]!, added, port);
			if (this.out.length >= 4096) this.emit(this.out.take());
		}
		this.emit(this.out.take());
	}

	private change(row: Row, added: boolean, port: number): void {
		const { out, test } = this;
		const own = this.sides[port]!;
		const other = this.sides[1 - port]!;
		const left = port === 0;
		/** A row of this side, and one of the other side, without a match. */
		const single = () => (left ? this.pair(row, other.nulls) : this.pair(other.nulls, row, true));
		const otherSingle = (m: Row) => (left ? this.pair(own.nulls, m, true) : this.pair(m, own.nulls));
		const k = own.key(row);
		if (k === undefined) {
			if (own.outer) out.add(added ? INSERT : DELETE, single());
			return;
		}
		const matches = other.buckets.get(k)?.entries;
		let degree = 0;
		if (matches !== undefined) {
			for (const m of matches) {
				const joined = left ? this.pair(row, m.row) : this.pair(m.row, row);
				if (test !== null && !test(joined)) continue;
				degree++;
				if (added) {
					if (other.outer && m.degree === 0) out.add(DELETE, otherSingle(m.row));
					out.add(INSERT, joined);
					m.degree++;
				} else {
					out.add(DELETE, joined);
					m.degree--;
					if (other.outer && m.degree === 0) out.add(INSERT, otherSingle(m.row));
				}
			}
		}
		if (own.outer && degree === 0) out.add(added ? INSERT : DELETE, single());
		this.store(own, k, row, added, degree);
	}

	private pair(left: Row, right: Row, rightOnly = false): Row {
		return this.type === "full" ? left.concat(right, rightOnly) : left.concat(right);
	}

	private store(side: Side, k: Key, row: Row, added: boolean, degree: number): void {
		if (!added) {
			side.remove(k, row);
			return;
		}
		side.enter(k, { row, degree });
		side.state.put(row);
	}

	/** For NOT IN, a right NULL excludes every row and any right row excludes a left NULL. */
	private notIn(row: Row, added: boolean, port: number): void {
		const [left, right] = this.sides;
		const own = this.sides[port]!;
		const key = own.key(row)!;
		if (port === 0) {
			if (right.size === 0 || (key !== null && !right.buckets.has(null) && !right.buckets.has(key))) {
				this.out.add(added ? INSERT : DELETE, row);
			}
		} else {
			// Inspect the right side before the change. Only first inserts and last deletes alter membership.
			const threshold = added ? 0 : 1;
			const change = (bucket: Bucket | undefined) => {
				if (bucket) for (const entry of bucket.entries) this.out.add(added ? DELETE : INSERT, entry.row);
			};
			if (right.size === threshold) change(left.buckets.get(null));
			if ((right.buckets.get(key)?.entries.length ?? 0) === threshold) {
				if (key === null) {
					for (const [k, bucket] of left.buckets) if (k !== null && !right.buckets.has(k)) change(bucket);
				} else if (!right.buckets.has(null)) change(left.buckets.get(key));
			}
		}
		this.store(own, key, row, added, 0);
	}

	/** Passes on rows of the left side that have, or do not have, a match. */
	private semi(row: Row, added: boolean, port: number): void {
		const { out, test } = this;
		const own = this.sides[port]!;
		const other = this.sides[1 - port]!;
		const wanted = this.type === "semi";
		const k = own.key(row);
		if (k === undefined) {
			if (port === 0 && !wanted) out.add(added ? INSERT : DELETE, row);
			return;
		}
		const matches = other.buckets.get(k)?.entries ?? [];
		let degree = 0;
		for (const m of matches) {
			if (test !== null && !test(port === 0 ? row.concat(m.row) : m.row.concat(row))) continue;
			degree++;
			if (port === 0) continue;
			m.degree += added ? 1 : -1;
			if (added ? m.degree === 1 : m.degree === 0) out.add(added === wanted ? INSERT : DELETE, m.row);
		}
		if (port === 0 && degree > 0 === wanted) out.add(added ? INSERT : DELETE, row);
		this.store(own, k, row, added, degree);
	}

	override watermark(column: number, value: Value, port: number): void {
		if (this.limits.length > 0) this.marks[port as 0 | 1].set(column, value);
		if (this.window === null) return;
		if (column === (port === 0 ? this.window.left : this.window.right)) this.low[port] = value;
	}

	override barrier(): void {
		if (this.restoring) this.recount();
		if (this.limits.length > 0) this.advance();
		const { window, low } = this;
		if (window === null || low[0] === null || low[1] === null) return;
		const { compare } = opsOf(window.type);
		const least = compare(low[0], low[1]) <= 0 ? low[0] : low[1];
		if (this.cleaned !== null && compare(least, this.cleaned) <= 0) return;
		this.cleaned = least;
		// Looking at every key costs time, so wait until there are enough new ones.
		const size = this.sides[0].buckets.size + this.sides[1].buckets.size;
		if (size > 2 * this.keptKeys + 1024) {
			for (const [i, side] of this.sides.entries()) {
				const c = i === 0 ? window.left : window.right;
				for (const [k, bucket] of side.buckets) {
					const v = bucket.entries[0]!.row[c]!;
					if (v === null || compare(v, least) >= 0) continue;
					side.buckets.delete(k);
					side.size -= bucket.entries.length;
					for (const e of bucket.entries) side.state.delete(e.row);
				}
			}
			this.keptKeys = this.sides[0].buckets.size + this.sides[1].buckets.size;
		}
		this.emitWatermark(window.left, least);
		if (this.type !== "semi" && this.type !== "anti") this.emitWatermark(this.width + window.right, least);
	}

	/** Works out which rows cannot match any more, forgets them, and passes on how far the output has got. */
	private advance(): void {
		const lower = (l: Limit, a: Value, b: Value) => (l.compare(a, b) <= 0 ? a : b);
		for (const l of this.limits) {
			const other = this.marks[l.side === 0 ? 1 : 0].get(l.from) ?? null;
			const least = other === null ? null : l.f([other]);
			if (least === null) continue;
			const own = this.marks[l.side].get(l.column) ?? null;
			// A row that can still go away has to stay.
			if (l.appendOnly) l.old = least;
			else if (own !== null) l.old = lower(l, own, least);
			if (own === null) continue;
			const passed = lower(l, own, least);
			if (l.passed !== null && l.compare(passed, l.passed) <= 0) continue;
			l.passed = passed;
			this.emitWatermark(l.side === 0 ? l.column : this.width + l.column, passed);
		}
		// Looking at every row costs time, so wait until there are enough new ones.
		if (this.sides[0].size + this.sides[1].size <= 2 * this.keptRows + 1024) return;
		for (const l of this.limits) {
			if (l.old === null) continue;
			const side = this.sides[l.side];
			for (const [k, bucket] of side.buckets) {
				for (const { row } of [...bucket.entries]) {
					const v = row[l.column]!;
					if (v === null || l.compare(v, l.old) < 0) side.remove(k, row);
				}
			}
		}
		this.keptRows = this.sides[0].size + this.sides[1].size;
	}
}
