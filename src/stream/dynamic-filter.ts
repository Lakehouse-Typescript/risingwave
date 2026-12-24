import { compile, compileCondition } from "../expr/compile.ts";
import { type BoundExpr, type Evaluator, inputsOf, mapInputs, rewrite } from "../expr/expr.ts";
import { alike } from "../expr/infer.ts";
import { monotonicity } from "../plan/monotonicity.ts";
import { conjuncts } from "../plan/plan.ts";
import { BTree } from "../storage/btree.ts";
import type { DataType } from "../types/data-type.ts";
import { type Key, opsOf, type Row, rowComparator, rowKey, type SortKey, sameValues, type Value } from "../types/value.ts";
import { type Chunk, ChunkBuilder, DELETE, INSERT } from "./chunk.ts";
import { Operator, type StreamContext } from "./operator.ts";
import { StateLog } from "./state.ts";

const COMPARISONS = new Set(["equal", "less_than", "less_than_or_equal", "greater_than", "greater_than_or_equal", "is_not_distinct_from"]);

/** A comparison of something of the row with something of the single row on the right. */
interface Atom {
	readonly left: BoundExpr;
	readonly right: BoundExpr;
	readonly name: string;
	/** Written with the row on the left side. */
	readonly flipped: boolean;
}

interface Index {
	/** The compared value followed by the row, ordered by both. */
	readonly tree: BTree;
	readonly value: Evaluator;
	readonly bound: Evaluator;
	readonly compare: (a: Value, b: Value) => number;
}

export interface DynamicFilterOptions {
	readonly types: readonly DataType[];
	readonly key: readonly number[];
	/** Over the columns of the row followed by those of the right side. */
	readonly condition: BoundExpr;
	readonly rightTypes: readonly DataType[];
	/** The right side only ever goes up, as the current time does. */
	readonly rising: boolean;
	/** Keeps the rows for which the condition does not hold. */
	readonly negate: boolean;
}

/** Splits a condition into comparisons between the two sides. Null when it uses the right side in another way. */
function atomsOf(condition: BoundExpr, width: number): Atom[] | null {
	const atoms: Atom[] = [];
	const isLeft = (e: BoundExpr) => [...inputsOf(e)].every((i) => i < width);
	const isRight = (e: BoundExpr) => {
		const used = [...inputsOf(e)];
		return used.length > 0 && used.every((i) => i >= width);
	};
	let whole = true;
	rewrite(condition, (e) => {
		if (isLeft(e)) return e;
		if (e.kind === "call" && COMPARISONS.has(e.fn.name)) {
			const [x, y] = alike(e.args[0]!, e.args[1]!);
			if (isLeft(x) && isRight(y)) atoms.push({ left: x, right: y, name: e.fn.name, flipped: false });
			else if (isRight(x) && isLeft(y)) atoms.push({ left: y, right: x, name: e.fn.name, flipped: true });
			else whole = false;
			return e;
		}
		if (e.kind === "input") whole = false;
		return undefined;
	});
	return whole ? atoms : null;
}

/** True for `x > bound` and `x >= bound`, which stay false once the bound has passed x. */
function expires(a: Atom): boolean {
	return a.name.startsWith(a.flipped ? "less_than" : "greater_than");
}

/** The conditions that say how old a row may get. */
export function expiring(condition: BoundExpr, width: number): Atom[] {
	return conjuncts(condition).flatMap((c) => {
		if (c.kind !== "call" || !COMPARISONS.has(c.fn.name)) return [];
		const [atom] = atomsOf(c, width) ?? [];
		if (atom === undefined || !expires(atom)) return [];
		const m = monotonicity(mapInputs(atom.right, (i) => i - width));
		return m?.kind === "follows" ? [atom] : [];
	});
}

/**
 * Filters rows by a condition that also uses a single row from elsewhere, such as the
 * current time or the result of an aggregate. When that row changes, only the rows between
 * the old and the new bound are looked at.
 */
export class DynamicFilter extends Operator {
	private readonly options: DynamicFilterOptions;
	private readonly rows = new Map<Key, Row>();
	private readonly keyOf: (row: Row) => Key;
	private readonly indexes: Index[] | null;
	private readonly test: (row: Row) => boolean;
	/** Conditions that never come true again once they are false. */
	private readonly expired: { test: (row: Row) => boolean; index: number }[];
	/** The single row, and the one that takes its place at the end of the epoch. */
	private current: Row | null = null;
	private next: Row | null = null;
	private readonly out = new ChunkBuilder();
	private readonly sameRight: (a: Row, b: Row) => boolean;
	private readonly marks: { column: number; bound: Evaluator }[];

	constructor(options: DynamicFilterOptions, ctx: StreamContext) {
		super("StreamDynamicFilter");
		this.options = options;
		const { types, key, condition, rightTypes, rising } = options;
		const width = types.length;
		this.keyOf = rowKey(types, key);
		this.test = compileCondition(condition, ctx);
		this.sameRight = sameValues(rightTypes);
		const atoms = atomsOf(condition, width);
		const ofRight = (e: BoundExpr) =>
			compile(
				mapInputs(e, (i) => i - width),
				ctx,
			);
		this.indexes =
			atoms?.map((a): Index => {
				const { compare } = opsOf(a.left.type);
				const order: SortKey[] = [0, ...key.map((k) => k + 1)].map((column) => ({ column, desc: false, nullsFirst: false }));
				return {
					tree: new BTree(rowComparator([a.left.type, ...types], order)),
					value: compile(a.left, ctx),
					bound: ofRight(a.right),
					compare,
				};
			}) ?? null;
		const old = rising && !options.negate ? expiring(condition, width) : [];
		this.expired = old.map((a) => {
			const bound = ofRight(a.right);
			const value = compile(a.left, ctx);
			const { compare } = opsOf(a.left.type);
			const inclusive = a.name.endsWith("equal");
			return {
				index: atoms?.findIndex((x) => x.left === a.left && x.right === a.right) ?? -1,
				test: (row) => {
					if (this.current === null) return false;
					const v = value(row);
					const b = bound(this.current);
					if (v === null || b === null) return v === null;
					const c = compare(v, b);
					return inclusive ? c < 0 : c <= 0;
				},
			};
		});
		this.marks = old.flatMap((a) => (a.left.kind === "input" ? [{ column: a.left.index, bound: ofRight(a.right) }] : []));
		this.states.push(
			new StateLog(types, key, (row) => this.keep(row)),
			new StateLog(rightTypes, [], (row) => {
				this.current = row;
				this.next = row;
			}),
		);
	}

	private keep(row: Row): void {
		const k = this.keyOf(row);
		const old = this.rows.get(k);
		if (old !== undefined) this.drop(old);
		this.rows.set(k, row);
		for (const x of this.indexes ?? []) x.tree.set([x.value(row), ...row]);
	}

	private drop(row: Row): Row | undefined {
		const k = this.keyOf(row);
		const old = this.rows.get(k);
		if (old === undefined) return undefined;
		this.rows.delete(k);
		for (const x of this.indexes ?? []) x.tree.delete([x.value(old), ...old]);
		return old;
	}

	private passes(row: Row, right: Row | null): boolean {
		if (right === null) return this.options.negate;
		return this.test(row.concat(right)) !== this.options.negate;
	}

	push(chunk: Chunk, port: number): void {
		if (port === 1) {
			for (let i = 0; i < chunk.rows.length; i++) {
				if (chunk.op(i) > 0) this.next = chunk.rows[i]!;
				else if (this.next !== null && this.sameRight(this.next, chunk.rows[i]!)) this.next = null;
			}
			return;
		}
		const [state] = this.states;
		for (let i = 0; i < chunk.rows.length; i++) {
			const row = chunk.rows[i]!;
			if (chunk.op(i) > 0) {
				if (this.expired.some((e) => e.test(row))) continue;
				this.keep(row);
				state!.put(row);
				if (this.passes(row, this.current)) this.out.add(INSERT, row);
			} else {
				const old = this.drop(row);
				if (old === undefined) continue;
				state!.delete(old);
				if (this.passes(old, this.current)) this.out.add(DELETE, old);
			}
		}
		this.emit(this.out.take());
	}

	override barrier(): void {
		const { current, next } = this;
		if (current === next || (current !== null && next !== null && this.sameRight(current, next))) return;
		const affected = this.affected(current, next);
		this.current = next;
		if (next === null) this.states[1]!.delete([]);
		else this.states[1]!.put(next);
		for (const row of affected) {
			const before = this.passes(row, current);
			const after = this.passes(row, next);
			if (before !== after) this.out.add(after ? INSERT : DELETE, row);
			if (!after && this.expired.some((e) => e.test(row))) {
				this.drop(row);
				this.states[0]!.delete(row);
			}
		}
		this.emit(this.out.take());
		if (next === null) return;
		for (const m of this.marks) {
			const v = m.bound(next);
			if (v !== null) this.emitWatermark(m.column, v);
		}
	}

	/** Rows whose result may be different after a change of the single row. */
	private affected(before: Row | null, after: Row | null): Iterable<Row> {
		if (before === null || after === null || this.indexes === null) return [...this.rows.values()];
		const found = new Set<Row>();
		for (const x of this.indexes) {
			const a = x.bound(before);
			const b = x.bound(after);
			if (a === null || b === null) return [...this.rows.values()];
			const [low, high] = x.compare(a, b) <= 0 ? [a, b] : [b, a];
			if (x.compare(low, high) === 0) continue;
			const probe = (row: Row): number => (row[0] === null ? 1 : x.compare(row[0]!, low) < 0 ? -1 : x.compare(row[0]!, high) > 0 ? 1 : 0);
			for (const row of x.tree.matching(probe)) found.add(this.rows.get(this.keyOf(row.slice(1)))!);
		}
		return found;
	}

	override watermark(column: number, value: Value, port: number): void {
		if (port === 0) this.emitWatermark(column, value);
	}
}
