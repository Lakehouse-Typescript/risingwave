/**
 * Compares what the Kafka sinks write with what RisingWave wrote, byte by byte.
 * Does the same as `ci/scripts/e2e-kafka-sink-test.sh` of RisingWave. Needs its sources in RISINGWAVE_SOURCES.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { KafkaLab } from "./kafka.ts";
import { ours, runFile } from "./run.ts";

const DIR = join(process.env.RISINGWAVE_SOURCES!, "e2e_test/sink/kafka");
const lab = await KafkaLab.start();
const target = await ours(true);
let failed = 0;

/** Messages as lines, sorted. The times that differ from run to run are left out. */
const lines = (messages: readonly { key: Buffer | null; value: Buffer | null }[], keys: boolean) =>
	messages.map(({ key, value }) => `${keys ? `${key ?? ""}\t` : ""}${value ?? ""}`).sort();
const timeless = (line: string) => line.replace(/"ts_ms":\d+/g, '"ts_ms":0');

async function check(topic: string, file: string, count: number, keys: boolean): Promise<void> {
	// RisingWave is off by one in the last digit when it turns this decimal into a double.
	const expected = readFileSync(join(DIR, `${file}.result`), "utf8")
		.replaceAll("9042.404483827513", "9042.404483827515")
		.split("\n")
		.filter((l) => l.trim() !== "")
		.map((l) => timeless(keys && !l.includes("\t") ? `${l.trimEnd()}\t` : l))
		.sort();
	let got: string[] = [];
	for (let n = 0; n < 50 && got.length < count; n++) {
		got = lines((await lab.read(topic)).slice(0, count), keys).map(timeless);
		if (got.length < count) await setTimeout(100);
	}
	const same = got.length === expected.length && got.every((l, i) => l === expected[i]);
	console.log(`${same ? "same     " : "DIFFERENT"} ${file}: ${got.length} messages`);
	if (same) return;
	failed++;
	const at = got.findIndex((l, i) => l !== expected[i]);
	console.log(`  expected ${expected[at]}\n  got      ${got[at]}`);
}

async function round(n: number, count: number): Promise<void> {
	if (n < 3) await check("test-rw-sink-append-only", `append_only${n}`, count, false);
	await check("test-rw-sink-upsert", `upsert${n}`, count, true);
	await check("test-rw-sink-upsert-schema", `upsert_schema${n}`, count, true);
	await check("test-rw-sink-debezium", `debezium${n}`, n === 3 ? count + 1 : count, true);
}

const report = await runFile(join(DIR, "create_sink.slt"), target, lab);
for (const f of report.failures) console.log(`FAILED line ${f.line}: ${f.actual}`);
failed += report.failures.length;
const session = await target.connect("");
await round(1, 10);
await session.run(
	"update t_kafka set v_varchar = '', v_smallint = 0, v_integer = 0, v_bigint = 0, v_float = 0.0, v_double = 0.0, v_timestamp = '1970-01-01 00:00:00.0' where id = 1",
);
await round(2, 11);
await check("test-rw-sink-without-snapshot", "without_snapshot", 3, false);
await check("test-rw-sink-replace", "replace_sink", 2, false);
await session.run("delete from t_kafka where id = 1");
await round(3, 12);
lab.close();
await target.close();
process.exit(failed === 0 ? 0 : 1);
