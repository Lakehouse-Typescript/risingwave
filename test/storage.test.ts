import assert from "node:assert/strict";
import test from "node:test";
import { BTree, LazyTree } from "../src/storage/btree.ts";
import { Heap } from "../src/storage/heap.ts";
import { Changes, type Entry, GONE } from "../src/storage/sorted.ts";
import type { Row } from "../src/types/value.ts";

const compare = (a: Row, b: Row) => (a[0] as number) - (b[0] as number);
const at = (key: number) => (r: Row) => (r[0] as number) - key;

/** Numbers that look random and are the same in every run. */
function random(seed: number): (below: number) => number {
	let s = seed;
	return (below) => {
		s = (Math.imul(s, 1103515245) + 12345) >>> 0;
		return Math.floor((s / 2 ** 32) * below);
	};
}

test("a tree has what a sorted list has", () => {
	const next = random(1);
	const tree = new BTree(compare);
	const lazy = new LazyTree(compare);
	const wanted = new Map<number, Row>();
	const sorted = () => [...wanted.values()].sort(compare);
	for (let round = 0; round < 60; round++) {
		for (let i = 0; i < 500; i++) {
			const key = next(3000);
			if (next(5) < (round < 30 ? 1 : 4)) {
				assert.deepEqual(tree.delete([key]), wanted.get(key));
				lazy.rows.delete([key]);
				wanted.delete(key);
			} else {
				const row = [key, round * 1000 + i];
				assert.deepEqual(tree.set(row), wanted.get(key));
				lazy.add(row);
				wanted.set(key, row);
			}
		}
		const list = sorted();
		assert.equal(tree.size, list.length);
		assert.deepEqual([...tree], list);
		assert.deepEqual([...lazy.rows], list);
		assert.deepEqual([...tree.backwards()], [...list].reverse());
		const from = next(list.length + 1);
		const to = from + next(list.length - from + 1);
		assert.deepEqual([...tree.rows(from, to)], list.slice(from, to));
		for (let i = 0; i < 20; i++) {
			const key = next(3100) - 50;
			assert.deepEqual(tree.find(at(key)), wanted.get(key));
			assert.deepEqual(
				tree.seek(at(key)),
				list.find((r) => (r[0] as number) >= key),
			);
			assert.deepEqual(
				tree.seekLast(at(key)),
				list.findLast((r) => (r[0] as number) <= key),
			);
			assert.equal(tree.position(at(key)), list.filter((r) => (r[0] as number) < key).length);
			assert.deepEqual(tree.at(i), list[i]);
		}
	}
});

test("a snapshot stays as it was", () => {
	const next = random(2);
	const tree = new BTree(compare);
	const taken: { snapshot: Iterable<Row>; rows: Row[] }[] = [];
	for (let i = 0; i < 5000; i++) {
		if (next(3) === 0) tree.delete([next(1000)]);
		else tree.set([next(1000), i]);
		if (i % 500 === 0) taken.push({ snapshot: tree.snapshot(), rows: [...tree] });
	}
	for (const { snapshot, rows } of taken) assert.deepEqual([...snapshot], rows);
});

test("many rows at once", () => {
	const next = random(3);
	for (const size of [0, 1, 63, 64, 65, 1000, 200_000]) {
		const lazy = new LazyTree(compare);
		const wanted = new Map<number, Row>();
		for (let i = 0; i < size; i++) {
			const row = [next(size), i];
			lazy.add(row);
			wanted.set(row[0]!, row);
		}
		const list = [...wanted.values()].sort(compare);
		assert.equal(lazy.rows.size, list.length);
		assert.ok([...lazy.rows].every((r, i) => r === list[i]));
		// And more rows into a tree that has some.
		for (let i = 0; i < 1000; i++) lazy.add([next(2 * size + 1), -i]);
		const keys = [...lazy.rows].map((r) => r[0] as number);
		assert.ok(keys.every((k, i) => i === 0 || keys[i - 1]! < k));
	}
});

test("a tree takes in sorted rows of any number", () => {
	const next = random(4);
	const tree = new BTree(compare);
	const wanted = new Map<number, Row>();
	const taken: { snapshot: Iterable<Row>; rows: Row[] }[] = [];
	for (const [round, count] of [1, 0, 70, 3, 5000, 1, 40, 20_000, 700, 60_000, 2].entries()) {
		const rows = [...new Set(Array.from({ length: count }, () => next(100_000)))].sort((a, b) => a - b).map((k): Row => [k, round]);
		tree.merge(rows);
		for (const r of rows) wanted.set(r[0] as number, r);
		const list = [...wanted.values()].sort(compare);
		assert.equal(tree.size, list.length);
		assert.deepEqual([...tree], list);
		const from = next(list.length);
		assert.deepEqual([...tree.rows(from, from + 10)], list.slice(from, from + 10));
		for (const row of list.filter(() => next(3) === 0)) {
			assert.deepEqual(tree.delete(row), row);
			wanted.delete(row[0] as number);
		}
		taken.push({ snapshot: tree.snapshot(), rows: [...wanted.values()].sort(compare) });
	}
	for (const { snapshot, rows } of taken) assert.deepEqual([...snapshot], rows);
});

test("a heap knows its first row", () => {
	const next = random(5);
	for (const goes of [1, 3, 7]) {
		const heap = new Heap(compare, (r) => String(r));
		const wanted = new Map<number, Row>();
		for (let i = 0; i < 6000; i++) {
			const key = next(500);
			const there = wanted.get(key);
			if (there !== undefined && next(8) < goes) {
				heap.delete(there);
				wanted.delete(key);
			} else if (there === undefined) {
				// Some come back as they were.
				const row = [key, next(2)];
				heap.add(row);
				wanted.set(key, row);
			} else if (next(20) === 0) wanted.delete(heap.take()![0] as number);
			assert.equal(heap.size, wanted.size);
			const first = wanted.size === 0 ? undefined : wanted.get(Math.min(...wanted.keys()));
			assert.deepEqual(heap.peek(), first);
			if (i % 100 === 0) assert.deepEqual([...heap].sort(compare), [...wanted.values()].sort(compare));
		}
	}
});

test("changes are sorted by the bytes of their keys, and the last one counts", () => {
	const next = random(6);
	const all: Entry[] = [];
	for (let i = 0; i < 20_000; i++) {
		// Few different bytes, among them zeros at the end, and lengths around those that are padded.
		const key = Buffer.from(
			Array.from({ length: next(3) === 0 ? next(4) : 20 + next(8) }, (_, at) => (at < 18 ? 7 : [0, 1, 255][next(3)]!)),
		);
		all.push({ run: next(2), state: next(3), key, row: next(4) === 0 ? null : Buffer.from(String(i)) });
	}
	const u32 = (...values: number[]) =>
		Buffer.concat(values.map((v) => (v === GONE ? Buffer.alloc(4, 255) : Buffer.from([v, v >> 8, v >> 16, 0]))));
	const changes = new Changes();
	assert.deepEqual([...changes.sorted()], []);
	for (let i = 0; i < all.length; ) {
		// Payloads of many sizes, some of them larger than the memory that is taken at a time.
		const sections = all.slice(i, (i += 1 + next(400))).map(({ run, state, key, row }) => {
			const entry = Buffer.concat([u32(key.length, row === null ? GONE : row.length), key, row ?? Buffer.alloc(0)]);
			return Buffer.concat([u32(run, state, entry.length), entry]);
		});
		if (i > 10_000 && i < 10_400)
			sections.push(Buffer.concat([u32(9, 9, 5_000_012, 4, 5_000_000), Buffer.from("last"), Buffer.alloc(5_000_000)]));
		changes.add(Buffer.concat([Buffer.from("head"), ...sections]), 4);
	}
	all.push({ run: 9, state: 9, key: Buffer.from("last"), row: Buffer.alloc(5_000_000) });
	const name = (e: Entry) => `${e.run} ${e.state} ${e.key.toString("hex")}`;
	const last = new Map(all.map((e) => [name(e), e]));
	const wanted = [...last.values()].sort((a, b) => a.run - b.run || a.state - b.state || Buffer.compare(a.key, b.key));
	assert.ok(wanted.length > 1000 && wanted.length < 19_000);
	const got = [...changes.sorted()].flat();
	assert.deepEqual(got.map(name), wanted.map(name));
	assert.ok(got.every((e) => String(last.get(name(e))!.row) === String(e.row)));
});
