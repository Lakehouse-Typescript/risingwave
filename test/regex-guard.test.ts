import assert from "node:assert/strict";
import test from "node:test";
import { execGuarded } from "../src/expr/regex-guard.ts";
import { SqlState } from "../src/index.ts";
import { openDb } from "./helpers.ts";

const text = `${"a".repeat(40)}!`;

test("patterns that would run for years are given up", () => {
	for (const pattern of ["^(a+)+$", "(a|a)*$", "(.*)*x", "^(\\w+\\s?)+$", "((a+)b?)+c", "(a+){10,}b", "([a-z]+)*1"]) {
		const re = new RegExp(pattern, "gu");
		const from = performance.now();
		assert.throws(() => execGuarded(re, text), { code: SqlState.StatementTooComplex }, pattern);
		assert.throws(() => execGuarded(re, text), { code: SqlState.StatementTooComplex }, pattern);
		assert.ok(performance.now() - from < 3000, pattern);
	}
});

test("others match as they always do", () => {
	const line = "ann.smith@mail.example.com, bob-42@example.org; see https://example.com/a/b?c=d [1](2) \\ 𝒳 end";
	const patterns = [
		"[\\w.]+@(\\w+\\.)+\\w+",
		"(foo|end)+",
		"([^,]*,)*",
		"(\\d{1,3}-?){2,}",
		"[)(]+",
		"[^]]+\\]",
		"\\u{1D4B3}|x",
		"(?<user>\\S+)@",
		"^(https?)://",
		"(?:/\\w+)+",
		"\\\\ .",
		"(.*)(.*)(.*)$",
		"(ab?)*c",
	];
	for (const pattern of patterns) {
		for (const flags of ["g", "gi", "gs"]) {
			const [a, b] = [new RegExp(pattern, flags), new RegExp(pattern, flags)];
			assert.deepEqual(execGuarded(a, line), b.exec(line), pattern);
			assert.equal(a.lastIndex, b.lastIndex);
		}
	}
});

test("a slow pattern fails its statement, and the rest goes on", async (t) => {
	const db = await openDb(t);
	await assert.rejects(db.query("SELECT $1 ~ '^(a+)+$'", [text]), { code: SqlState.StatementTooComplex });
	await db.exec("CREATE TABLE t (id int PRIMARY KEY, s varchar); CREATE MATERIALIZED VIEW m AS SELECT id, s ~ '^(a+)+$' AS ok FROM t");
	await db.insert("t", [
		{ id: 1, s: "aaa" },
		{ id: 2, s: text },
	]);
	assert.deepEqual((await db.query("SELECT * FROM m ORDER BY id")).rows, [
		{ id: 1, ok: true },
		{ id: 2, ok: null },
	]);
	const from = performance.now();
	await db.insert(
		"t",
		Array.from({ length: 1000 }, (_, i) => ({ id: 10 + i, s: `${"a".repeat(40 + (i % 9))}!` })),
	);
	assert.ok(performance.now() - from < 15_000, `${performance.now() - from} ms`);
	assert.equal((await db.query("SELECT * FROM m WHERE ok IS NULL")).rows.length, 1001);
});
