import type { Row } from "../types/value.ts";

const MAX = 64;
const MIN = 16;

/** Marks the nodes that a tree may change in place. A snapshot takes the mark away. */
type Owner = object;

interface Leaf {
	readonly leaf: true;
	owner: Owner;
	rows: Row[];
}

interface Branch {
	readonly leaf: false;
	owner: Owner;
	children: Node[];
	/** First row under each child. */
	firsts: Row[];
	/** Number of rows under this node. */
	count: number;
}

type Node = Leaf | Branch;

const sizeOf = (n: Node): number => (n.leaf ? n.rows.length : n.count);
const firstOf = (n: Node): Row => (n.leaf ? n.rows[0]! : n.firsts[0]!);
const total = (nodes: readonly Node[]): number => nodes.reduce((n, c) => n + sizeOf(c), 0);

/** Cuts a list into parts of about the same length that leave room in a node. */
function pieces<T>(list: readonly T[]): T[][] {
	const n = Math.ceil(list.length / 48);
	return Array.from({ length: n }, (_, i) => list.slice(Math.floor((i * list.length) / n), Math.floor(((i + 1) * list.length) / n)));
}

/** Compares a stored row with something that is looked for: negative when the row comes before it. */
export type Probe = (row: Row) => number;

export type Compare = (a: Row, b: Row) => number;

/** The state of a tree at one moment. Later changes to the tree do not show in it. */
export class Snapshot {
	readonly compare: Compare;
	protected root: Node;

	constructor(root: Node, compare: Compare) {
		this.root = root;
		this.compare = compare;
	}

	get size(): number {
		return sizeOf(this.root);
	}

	/** Finds the row for which the probe gives 0. */
	find(probe: Probe): Row | undefined {
		let node = this.root;
		while (!node.leaf) {
			let low = 0;
			let high = node.firsts.length - 1;
			while (low < high) {
				const mid = (low + high + 1) >> 1;
				if (probe(node.firsts[mid]!) <= 0) low = mid;
				else high = mid - 1;
			}
			node = node.children[low]!;
		}
		const { rows } = node;
		let low = 0;
		let high = rows.length - 1;
		while (low <= high) {
			const mid = (low + high) >> 1;
			const c = probe(rows[mid]!);
			if (c === 0) return rows[mid];
			if (c < 0) low = mid + 1;
			else high = mid - 1;
		}
		return undefined;
	}

	get(row: Row): Row | undefined {
		const { compare } = this;
		return this.find((r) => compare(r, row));
	}

	/** Number of rows that come before the first one for which the probe is not negative. */
	position(probe: Probe): number {
		let node = this.root;
		let before = 0;
		while (!node.leaf) {
			let low = 0;
			let high = node.firsts.length - 1;
			while (low < high) {
				const mid = (low + high + 1) >> 1;
				if (probe(node.firsts[mid]!) < 0) low = mid;
				else high = mid - 1;
			}
			for (let i = 0; i < low; i++) before += sizeOf(node.children[i]!);
			node = node.children[low]!;
		}
		let low = 0;
		let high = node.rows.length;
		while (low < high) {
			const mid = (low + high) >> 1;
			if (probe(node.rows[mid]!) < 0) low = mid + 1;
			else high = mid;
		}
		return before + low;
	}

	/** The first row for which the probe is not negative. */
	seek(probe: Probe): Row | undefined {
		let node = this.root;
		// First row of the next subtree, in case everything under this one comes before.
		let after: Row | undefined;
		while (!node.leaf) {
			const { firsts } = node;
			let low = 0;
			let high = firsts.length - 1;
			while (low < high) {
				const mid = (low + high + 1) >> 1;
				if (probe(firsts[mid]!) < 0) low = mid;
				else high = mid - 1;
			}
			if (low + 1 < firsts.length) after = firsts[low + 1]!;
			node = node.children[low]!;
		}
		const { rows } = node;
		let low = 0;
		let high = rows.length;
		while (low < high) {
			const mid = (low + high) >> 1;
			if (probe(rows[mid]!) < 0) low = mid + 1;
			else high = mid;
		}
		return low < rows.length ? rows[low] : after;
	}

	/** The last row for which the probe is not positive. */
	seekLast(probe: Probe): Row | undefined {
		let node = this.root;
		while (!node.leaf) {
			const { firsts } = node;
			let low = 0;
			let high = firsts.length - 1;
			while (low < high) {
				const mid = (low + high + 1) >> 1;
				if (probe(firsts[mid]!) <= 0) low = mid;
				else high = mid - 1;
			}
			node = node.children[low]!;
		}
		const { rows } = node;
		let low = 0;
		let high = rows.length;
		while (low < high) {
			const mid = (low + high) >> 1;
			if (probe(rows[mid]!) <= 0) low = mid + 1;
			else high = mid;
		}
		return low > 0 ? rows[low - 1] : undefined;
	}

	/** Rows for which the probe is 0. They have to be next to each other. */
	*matching(probe: Probe): Generator<Row> {
		if (this.size === 0) return;
		yield* this.rows(
			this.position(probe),
			this.position((r) => (probe(r) > 0 ? 1 : -1)),
		);
	}

	/** The row at a position, counted from 0. */
	at(index: number): Row | undefined {
		if (index < 0 || index >= this.size) return undefined;
		let node = this.root;
		let rest = index;
		while (!node.leaf) {
			for (const child of node.children) {
				const n = sizeOf(child);
				if (rest < n) {
					node = child;
					break;
				}
				rest -= n;
			}
		}
		return node.rows[rest];
	}

	/** Rows from one position up to another, in runs that must not be changed. */
	*runs(from = 0, to: number = this.size): Generator<readonly Row[]> {
		if (from >= to) return;
		const walk = function* (node: Node, start: number): Generator<readonly Row[]> {
			if (node.leaf) {
				const a = Math.max(from - start, 0);
				const b = Math.min(to - start, node.rows.length);
				if (a < b) yield a === 0 && b === node.rows.length ? node.rows : node.rows.slice(a, b);
				return;
			}
			let at = start;
			for (const child of node.children) {
				const n = sizeOf(child);
				if (at + n > from) yield* walk(child, at);
				at += n;
				if (at >= to) return;
			}
		};
		yield* walk(this.root, 0);
	}

	*rows(from = 0, to: number = this.size): Generator<Row> {
		for (const run of this.runs(from, to)) yield* run;
	}

	/** Rows from the back, starting before a position. */
	*backwards(before: number = this.size): Generator<Row> {
		const walk = function* (node: Node, start: number): Generator<Row> {
			if (node.leaf) {
				for (let i = Math.min(before - start, node.rows.length) - 1; i >= 0; i--) yield node.rows[i]!;
				return;
			}
			let at = start + node.count;
			for (let i = node.children.length - 1; i >= 0; i--) {
				at -= sizeOf(node.children[i]!);
				if (at < before) yield* walk(node.children[i]!, at);
			}
		};
		yield* walk(this.root, 0);
	}

	[Symbol.iterator](): Generator<Row> {
		return this.rows();
	}
}

/** Joins two lists that are in order. Of two rows with the same key, the one of the second list stays. */
function mergeRuns(a: readonly Row[], b: readonly Row[], compare: Compare): Row[] {
	const out: Row[] = [];
	let i = 0;
	for (const row of b) {
		let c = -1;
		while (i < a.length && (c = compare(a[i]!, row)) < 0) out.push(a[i++]!);
		if (c === 0) i++;
		out.push(row);
	}
	while (i < a.length) out.push(a[i++]!);
	return out;
}

/**
 * Rows in the order of their key, which is unique. A B+ tree whose nodes are copied before
 * the first change after a snapshot, so that taking a snapshot costs nothing.
 */
export class BTree extends Snapshot {
	private owner: Owner = {};

	constructor(compare: Compare) {
		super({ leaf: true, owner: {}, rows: [] }, compare);
	}

	/** Builds a tree from rows that are in order already. */
	static fromSorted(compare: Compare, rows: readonly Row[]): BTree {
		const tree = new BTree(compare);
		tree.build(rows);
		return tree;
	}

	private build(rows: readonly Row[]): void {
		if (rows.length > 0) this.root = this.over(this.leaves(rows));
	}

	private leaves(rows: readonly Row[]): Node[] {
		return pieces(rows).map((r) => ({ leaf: true, owner: this.owner, rows: r }));
	}

	private branches(children: readonly Node[]): Node[] {
		return pieces(children).map((c) => ({ leaf: false, owner: this.owner, children: c, firsts: c.map(firstOf), count: total(c) }));
	}

	/** Puts one node over all of these. */
	private over(nodes: Node[]): Node {
		let level = nodes;
		while (level.length > 1) level = this.branches(level);
		return level[0]!;
	}

	/** Puts in rows that are in order. Each leaf is visited once, which is a lot faster than one row after the other. */
	merge(rows: readonly Row[]): void {
		if (rows.length === 0) return;
		if (this.size === 0) this.build(rows);
		else this.root = this.over(this.mergeInto(this.own(this.root), rows));
	}

	/** Adds sorted rows to a node that this tree owns. Returns the nodes that take its place. */
	private mergeInto(node: Node, rows: readonly Row[]): Node[] {
		const { compare } = this;
		if (node.leaf) {
			const merged = mergeRuns(node.rows, rows, compare);
			if (merged.length > MAX) return this.leaves(merged);
			node.rows = merged;
			return [node];
		}
		const { firsts } = node;
		const children: Node[] = [];
		let from = 0;
		for (const [i, child] of node.children.entries()) {
			// The rows before the first one of the next child belong to this one.
			let to = rows.length;
			if (i + 1 < firsts.length) {
				const next = firsts[i + 1]!;
				let low = from;
				while (low < to) {
					const mid = (low + to) >> 1;
					if (compare(rows[mid]!, next) < 0) low = mid + 1;
					else to = mid;
				}
			}
			if (to === from) children.push(child);
			else children.push(...this.mergeInto(this.own(child), rows.slice(from, to)));
			from = to;
		}
		if (children.length > MAX) return this.branches(children);
		node.children = children;
		node.firsts = children.map(firstOf);
		node.count = total(children);
		return [node];
	}

	snapshot(): Snapshot {
		this.owner = {};
		return new Snapshot(this.root, this.compare);
	}

	clear(): void {
		this.root = { leaf: true, owner: this.owner, rows: [] };
	}

	private own<N extends Node>(node: N): N {
		if (node.owner === this.owner) return node;
		return node.leaf
			? ({ leaf: true, owner: this.owner, rows: node.rows.slice() } as N)
			: ({
					...(node as Branch),
					owner: this.owner,
					children: (node as Branch).children.slice(),
					firsts: (node as Branch).firsts.slice(),
				} as N);
	}

	private replaced: Row | undefined;

	/** Puts a row in, and returns the row with the same key that it replaces. */
	set(row: Row): Row | undefined {
		this.replaced = undefined;
		this.root = this.own(this.root);
		const split = this.insert(this.root, row);
		if (split !== null) {
			const children = [this.root, split];
			this.root = { leaf: false, owner: this.owner, children, firsts: children.map(firstOf), count: sizeOf(this.root) + sizeOf(split) };
		}
		return this.replaced;
	}

	/** Adds to a node that this tree owns. Returns a new right sibling when it was full. */
	private insert(node: Node, row: Row): Node | null {
		const { compare } = this;
		if (node.leaf) {
			const { rows } = node;
			let low = 0;
			let high = rows.length;
			// Rows often arrive in order of their key.
			if (high > 0 && compare(rows[high - 1]!, row) < 0) low = high;
			while (low < high) {
				const mid = (low + high) >> 1;
				const c = compare(rows[mid]!, row);
				if (c === 0) {
					this.replaced = rows[mid];
					rows[mid] = row;
					return null;
				}
				if (c < 0) low = mid + 1;
				else high = mid;
			}
			if (low === rows.length) rows.push(row);
			else rows.splice(low, 0, row);
			if (rows.length <= MAX) return null;
			const at = low === rows.length - 1 ? MAX : rows.length >> 1;
			return { leaf: true, owner: this.owner, rows: rows.splice(at) };
		}
		const { children, firsts } = node;
		let low = 0;
		let high = firsts.length - 1;
		if (compare(firsts[high]!, row) <= 0) low = high;
		while (low < high) {
			const mid = (low + high + 1) >> 1;
			if (compare(firsts[mid]!, row) <= 0) low = mid;
			else high = mid - 1;
		}
		const child = this.own(children[low]!);
		children[low] = child;
		const split = this.insert(child, row);
		firsts[low] = firstOf(child);
		if (this.replaced === undefined) node.count++;
		if (split === null) return null;
		children.splice(low + 1, 0, split);
		firsts.splice(low + 1, 0, firstOf(split));
		if (children.length <= MAX) return null;
		const at = low + 1 === children.length - 1 ? MAX : children.length >> 1;
		const right = children.splice(at);
		const rightFirsts = firsts.splice(at);
		const count = total(right);
		node.count -= count;
		return { leaf: false, owner: this.owner, children: right, firsts: rightFirsts, count };
	}

	/** Takes out the row with the key of this one, and returns it. */
	delete(row: Row): Row | undefined {
		this.replaced = undefined;
		this.root = this.own(this.root);
		this.remove(this.root, row);
		if (!this.root.leaf && this.root.children.length === 1) this.root = this.root.children[0]!;
		else if (!this.root.leaf && this.root.children.length === 0) this.clear();
		return this.replaced;
	}

	private remove(node: Node, row: Row): void {
		const { compare } = this;
		if (node.leaf) {
			const { rows } = node;
			let low = 0;
			let high = rows.length - 1;
			while (low <= high) {
				const mid = (low + high) >> 1;
				const c = compare(rows[mid]!, row);
				if (c === 0) {
					this.replaced = rows[mid];
					rows.splice(mid, 1);
					return;
				}
				if (c < 0) low = mid + 1;
				else high = mid - 1;
			}
			return;
		}
		const { children, firsts } = node;
		let low = 0;
		let high = firsts.length - 1;
		while (low < high) {
			const mid = (low + high + 1) >> 1;
			if (compare(firsts[mid]!, row) <= 0) low = mid;
			else high = mid - 1;
		}
		const child = this.own(children[low]!);
		children[low] = child;
		this.remove(child, row);
		if (this.replaced === undefined) return;
		node.count--;
		const width = child.leaf ? child.rows.length : child.children.length;
		if (width === 0) {
			children.splice(low, 1);
			firsts.splice(low, 1);
			return;
		}
		firsts[low] = firstOf(child);
		if (width >= MIN || children.length === 1) return;
		// Join a small node with a neighbour when both fit into one.
		const left = low > 0 ? low - 1 : low;
		const a = this.own(children[left]!);
		const b = children[left + 1]!;
		const total = a.leaf ? a.rows.length + (b as Leaf).rows.length : a.children.length + (b as Branch).children.length;
		if (total > MAX - MIN) return;
		if (a.leaf) a.rows.push(...(b as Leaf).rows);
		else {
			a.children.push(...(b as Branch).children);
			a.firsts.push(...(b as Branch).firsts);
			a.count += (b as Branch).count;
		}
		children[left] = a;
		children.splice(left + 1, 1);
		firsts.splice(left + 1, 1);
	}
}

/** Rows sorted at a time. More would keep other work waiting for too long. */
const RUN = 65_536;

/**
 * A tree that waits with new rows until someone looks at it. A new view gets all the rows of
 * its table before that happens, and sorting them together takes less time than finding the
 * place of each.
 */
export class LazyTree {
	private readonly tree: BTree;
	private waiting: Row[] = [];
	/** Sorted parts of what is waiting. Each is at least twice as long as the next. */
	private runs: Row[][] = [];

	constructor(compare: Compare) {
		this.tree = new BTree(compare);
	}

	/** Puts a row in. It takes the place of one with the same key. */
	add(row: Row): void {
		if (this.waiting.push(row) >= RUN) this.sort();
	}

	private sort(): void {
		const { compare } = this.tree;
		const { runs } = this;
		const rows = this.waiting.sort(compare);
		this.waiting = [];
		let run = rows.every((r, i) => i === 0 || compare(rows[i - 1]!, r) !== 0)
			? rows
			: rows.filter((r, i) => i === rows.length - 1 || compare(r, rows[i + 1]!) !== 0);
		while (runs.length > 0 && runs.at(-1)!.length < 2 * run.length) run = mergeRuns(runs.pop()!, run, compare);
		runs.push(run);
	}

	/** All rows, in order. */
	get rows(): BTree {
		const { tree, waiting, runs } = this;
		if (waiting.length === 0 && runs.length === 0) return tree;
		if (runs.length === 0 && waiting.length < 64) {
			for (const row of waiting) tree.set(row);
			this.waiting = [];
			return tree;
		}
		if (waiting.length > 0) this.sort();
		tree.merge(runs.reduceRight((b, a) => mergeRuns(a, b, tree.compare)));
		this.runs = [];
		return tree;
	}
}
