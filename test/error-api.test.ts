import assert from "node:assert/strict";
import { test } from "node:test";
import { RisingWaveError, isRisingWaveError } from "../src/errors.ts";
import { isRisingWaveError as fromRoot } from "../src/index.ts";

test("RisingWaveError matches by class and code", () => {
	assert.equal(fromRoot, isRisingWaveError);
	const error: unknown = new RisingWaveError("42P01", "Unknown table");
	assert.equal(isRisingWaveError(error, "22000"), false);
	assert.equal(isRisingWaveError(error, "22000", "42P01"), true);
	assert.ok(isRisingWaveError(error, "42P01"));
	const actual: "42P01" = error.code;
	assert.equal(actual, "42P01");
	assert.ok(isRisingWaveError(error));
	assert.equal(isRisingWaveError({ code: "42P01" }), false);
	assert.equal(isRisingWaveError(null), false);
});
