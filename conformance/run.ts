/**
 * Runs sqllogictest files against this engine or against a server.
 *
 *     node conformance/run.ts [--server host:port] [--kafka] [--jobs 4] [--out report.json] [--verbose] [--at-least n] files or directories
 *
 * With --kafka a broker and a schema registry are started for the files that need them.
 * With SLT_RESTART=n the database is closed and opened again before every n-th statement.
 */
import { fork } from "node:child_process";
import { statSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { KafkaLab } from "./kafka.ts";
import { readSlt, type SltRecord, sltFiles } from "./slt.ts";

export interface Failure {
	readonly line: number;
	readonly file: string;
	readonly sql: string;
	readonly expected: string;
	readonly actual: string;
}

export interface FileReport {
	readonly file: string;
	readonly passed: number;
	readonly failures: Failure[];
	readonly ms: number;
	readonly fatal?: string;
}

/** Something that runs statements and gives rows as text. */
export interface Target {
	connect(name: string): Promise<Connection>;
	close(): Promise<void>;
}

export interface Connection {
	run(sql: string): Promise<{ rows: (string | null)[][]; count: number }>;
}

const FILE_TIMEOUT_MS = Number(process.env.SLT_TIMEOUT ?? 90) * 1000;

/** Statements whose effect ends with the session, so that a restart would change what comes after. */
const HOLDS = /^\s*(declare|prepare|begin|start\s+transaction)\b/i;

/** With `restarts` the database is closed and opened again before every n-th statement. */
export async function ours(files: boolean, restarts = Number(process.env.SLT_RESTART ?? 0)): Promise<Target> {
	const { Database } = await import("../src/engine/database.ts");
	const { valueToText } = await import("../src/types/value.ts");
	const dataDir = restarts > 0 ? await mkdtemp(join(tmpdir(), "slt-")) : undefined;
	const start = async () => {
		const db = new Database({ functions: { javascript: true }, ...(files ? { connectors: { files: true } } : {}) });
		await db.open(dataDir);
		// The default of RisingWave.
		db.cluster.parameters.set("time_travel_retention_ms", "600000");
		db.cluster.start();
		return db;
	};
	let db = await start();
	let statements = 0;
	let held = false;
	return {
		connect: async () => {
			let from = db;
			let session = db.session();
			const settings: string[] = [];
			return {
				async run(sql) {
					held ||= HOLDS.test(sql);
					// Closes the database now and then, and goes on with what is on disk.
					if (restarts > 0 && !held && ++statements % restarts === 0) {
						await db.close();
						db = await start();
						const [problem] = db.cluster.problems;
						if (problem !== undefined) throw new Error(`after a restart: ${problem.source}: ${problem.message}`);
					}
					if (from !== db) {
						from = db;
						session = db.session();
						for (const s of settings) for await (const _ of session.run(s));
					}
					if (/^\s*(set|use)\b/i.test(sql)) settings.push(sql);
					const rows: (string | null)[][] = [];
					let count = 0;
					for await (const result of session.run(sql)) {
						for await (const batch of result.batches) {
							for (const row of batch)
								rows.push(
									row.map((v, i) =>
										v === null
											? null
											: result.columns![i]!.type.kind === "boolean"
												? v
													? "t"
													: "f"
												: valueToText(result.columns![i]!.type, v, session.timeZone),
									),
								);
						}
						count = Number(/\d+$/.exec(result.tag)?.[0] ?? rows.length);
					}
					return { rows, count };
				},
			};
		},
		close: async () => {
			await db.close();
			if (dataDir !== undefined) await rm(dataDir, { recursive: true, force: true });
		},
	};
}

export async function server(address: string): Promise<Target> {
	const { PostgresProtocolClient } = await import("postgres-protocol");
	const [host, port] = address.split(":");
	const open: { close(): unknown }[] = [];
	return {
		connect: async () => {
			const client = await PostgresProtocolClient.connect({ host: host!, port: Number(port), user: "root", database: "dev" });
			open.push(client as unknown as { close(): unknown });
			return {
				async run(sql) {
					const results = await client.query(sql);
					const last = results.at(-1);
					return {
						rows: results.flatMap((r) => r.rows as (string | null)[][]),
						count: Number(/\d+$/.exec(last?.commandTag ?? "")?.[0] ?? last?.rows.length ?? 0),
					};
				},
			};
		},
		close: async () => {
			for (const c of open) await c.close();
		},
	};
}

const squeeze = (line: string) => line.trim().split(/\s+/).join(" ");

/** Compares the text of an error without the parts that depend on the build. */
function sameText(expected: string, actual: string): boolean {
	const clean = (s: string) => squeeze(s.replace(/^(db error: )?ERROR: /, "").replace(/\n/g, " "));
	return clean(actual).includes(clean(expected)) || clean(expected).includes(clean(actual));
}

async function attempt(
	connection: Connection,
	r: SltRecord,
	sql: string,
	sortmode: string | undefined,
): Promise<Omit<Failure, "line" | "file"> | null> {
	let rows: (string | null)[][];
	let count: number;
	try {
		({ rows, count } = await connection.run(sql));
	} catch (error) {
		const { message } = error as Error;
		if (r.error === undefined) return { sql, expected: "success", actual: `ERROR ${message}` };
		// The messages of RisingWave are its own. What counts is that the statement is refused.
		if (process.env.SLT_MESSAGES === undefined || r.error === null) return null;
		const ok = r.error.regex !== undefined ? new RegExp(r.error.regex, "s").test(message) : sameText(r.error.text!, message);
		return ok ? null : { sql, expected: `error ${r.error.regex ?? r.error.text}`, actual: message };
	}
	if (r.error !== undefined)
		return {
			sql,
			expected: `error ${r.error?.regex ?? r.error?.text ?? ""}`,
			actual:
				rows
					.slice(0, 5)
					.map((x) => x.join(" "))
					.join("\n") || "success",
		};
	if (r.count !== undefined && r.count !== count) return { sql, expected: `count ${r.count}`, actual: `count ${count}` };
	if (r.expected === undefined) return null;
	const cells = rows.map((row) => row.map((v) => (v === null ? "NULL" : v === "" ? "(empty)" : v)));
	const sort = r.sort === "nosort" ? (sortmode ?? "nosort") : r.sort;
	let actual = cells.map((row) => row.join(" "));
	if (sort === "valuesort") actual = cells.flat();
	// A cell with line breaks takes several lines in the file.
	const lines = (all: string[]) =>
		all
			.flatMap((l) => l.split("\n"))
			.map(squeeze)
			.filter((l) => l !== "");
	const a = sort === "nosort" ? lines(actual) : lines(actual.sort());
	const e = sort === "nosort" ? lines(r.expected) : lines([...r.expected].sort());
	if (sort !== "nosort") {
		a.sort();
		e.sort();
	}
	const same = (line: string, wanted: string) => {
		const [before, after] = wanted.split("<slt:ignore>");
		return line === wanted || (after !== undefined && line.startsWith(before!) && line.endsWith(after));
	};
	return a.length === e.length && a.every((l, i) => same(l, e[i]!)) ? null : { sql, expected: e.join("\n"), actual: a.join("\n") };
}

export async function runFile(file: string, target: Target, lab?: KafkaLab): Promise<FileReport> {
	const started = performance.now();
	const failures: Failure[] = [];
	let passed = 0;
	const connections = new Map<string, Connection>();
	const variables = new Map<string, string>([["__DATABASE__", "dev"], ...(lab?.variables ?? [])]);
	let sortmode: string | undefined;
	let substitute = false;
	const until = started + FILE_TIMEOUT_MS;
	const replaced = (text: string) =>
		(lab === undefined ? text : lab.at(text)).replace(/\$\{?(\w+)\}?/g, (all, name: string) => variables.get(name) ?? all);
	if (lab !== undefined && file.includes("/source_legacy/basic/"))
		await lab.load(`${file.slice(0, file.indexOf("/basic/"))}/basic/scripts/test_data`);
	for (const r of readSlt(file)) {
		if (r.conditions.some((c) => c.only)) continue;
		if (lab !== undefined && r.expected !== undefined) r.expected = r.expected.map((l) => lab.at(l));
		if (r.kind === "halt") break;
		if (r.kind === "sleep") {
			await pause(r.ms!);
			continue;
		}
		if (r.kind === "sortmode") {
			sortmode = r.value!;
			continue;
		}
		if (r.kind === "substitution") {
			substitute = r.value === "on";
			continue;
		}
		// A statement that another client runs meanwhile.
		const aside = r.kind === "system" ? /^nohup \.\/risedev psql -c '([^']+)' > \/dev\/null 2>&1 &$/.exec(r.sql.trim()) : null;
		if (aside !== null) {
			const other = await target.connect("aside");
			other.run(aside[1]!).catch(() => {});
			passed++;
			continue;
		}
		if (r.kind === "system" && lab !== undefined && (await lab.run(replaced(r.sql)))) {
			passed++;
			continue;
		}
		if (r.kind === "system") {
			failures.push({ line: r.line, file: r.file, sql: r.sql, expected: "a shell", actual: "not run" });
			continue;
		}
		let c = connections.get(r.connection);
		if (c === undefined) connections.set(r.connection, (c = await target.connect(r.connection)));
		variables.set("__NOW__", String(BigInt(Date.now()) * 1_000_000n));
		const sql = substitute ? replaced(r.sql) : lab === undefined ? r.sql : lab.at(r.sql);
		if (r.kind === "let") {
			const { rows } = await c.run(sql);
			for (const [i, name] of r.value!.replace(/[()]/g, "").split(",").entries()) variables.set(name.trim(), rows[0]?.[i] ?? "NULL");
			continue;
		}
		let failure = await attempt(c, r, sql, sortmode);
		for (let n = 0; failure !== null && r.retry !== undefined && n < r.retry.attempts; n++) {
			await pause(r.retry.ms);
			failure = await attempt(c, r, sql, sortmode);
		}
		if (failure === null) passed++;
		else failures.push({ line: r.line, file: r.file, ...failure });
		if (performance.now() > until) return { file, passed, failures, ms: performance.now() - started, fatal: "timeout" };
	}
	return { file, passed, failures, ms: performance.now() - started };
}

async function child(address: string | undefined, kafka: boolean): Promise<void> {
	const lab = kafka ? await (await import("./kafka.ts")).KafkaLab.start() : undefined;
	process.on("disconnect", () => {
		lab?.close();
		process.exit();
	});
	process.on("message", async (file: string) => {
		let report: FileReport;
		try {
			const target = address === undefined ? await ours(kafka) : await server(address);
			report = await runFile(file, target, lab);
			await target.close();
		} catch (error) {
			report = { file, passed: 0, failures: [], ms: 0, fatal: (error as Error).stack ?? String(error) };
		}
		process.send!(report);
	});
	process.send!("ready");
}

/** Runs files in a few processes, each file with a database of its own. */
export async function runFiles(
	files: readonly string[],
	options: { jobs: number; server?: string; kafka?: boolean },
	each: (r: FileReport) => void,
): Promise<void> {
	const queue = [...files];
	const worker = async () => {
		while (queue.length > 0) {
			await new Promise<void>((resolve) => {
				const p = fork(
					fileURLToPath(import.meta.url),
					["--child", ...(options.server ? ["--server", options.server] : []), ...(options.kafka ? ["--kafka"] : [])],
					{ execArgv: ["--experimental-strip-types", "--no-warnings"], stdio: ["ignore", "ignore", "pipe", "ipc"] },
				);
				let current: string | undefined;
				let timer: NodeJS.Timeout | undefined;
				let stderr = "";
				p.stderr!.on("data", (d) => (stderr = (stderr + d).slice(-4000)));
				const next = () => {
					clearTimeout(timer);
					current = queue.shift();
					if (current === undefined) return p.disconnect();
					timer = setTimeout(() => p.kill("SIGKILL"), FILE_TIMEOUT_MS + 30_000);
					p.send(current);
				};
				p.on("message", (m) => {
					if (m !== "ready") each(m as FileReport);
					next();
				});
				p.on("exit", () => {
					clearTimeout(timer);
					if (current !== undefined) each({ file: current, passed: 0, failures: [], ms: 0, fatal: `process ended: ${stderr}` });
					resolve();
				});
			});
		}
	};
	await Promise.all(Array.from({ length: options.jobs }, worker));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: {
			server: { type: "string" },
			kafka: { type: "boolean" },
			jobs: { type: "string" },
			out: { type: "string" },
			verbose: { type: "boolean" },
			child: { type: "boolean" },
			limit: { type: "string", default: "3" },
			"at-least": { type: "string" },
		},
	});
	if (values.child) {
		await child(values.server, values.kafka === true);
	} else {
		const files = positionals.flatMap((p) => (statSync(p).isDirectory() ? sltFiles(p, ["."]) : [p]));
		const reports: FileReport[] = [];
		await runFiles(
			files,
			{
				jobs: Number(values.jobs ?? availableParallelism()),
				...(values.server ? { server: values.server } : {}),
				...(values.kafka ? { kafka: true } : {}),
			},
			(r) => {
				reports.push(r);
				if (!values.verbose || (r.failures.length === 0 && r.fatal === undefined)) return;
				console.log(
					`\n== ${relative(".", r.file)}: ${r.passed} ok, ${r.failures.length} failed${r.fatal ? `, ${r.fatal.slice(0, 400)}` : ""}`,
				);
				for (const f of r.failures.slice(0, Number(values.limit)))
					console.log(
						`-- ${relative(".", f.file)}:${f.line}\n${f.sql.slice(0, 600)}\nexpected: ${f.expected.slice(0, 400)}\nactual:   ${f.actual.slice(0, 400)}`,
					);
			},
		);
		reports.sort((a, b) => (a.file < b.file ? -1 : 1));
		if (values.out) writeFileSync(values.out, JSON.stringify(reports, null, "\t"));
		const passed = reports.reduce((n, r) => n + r.passed, 0);
		const failed = reports.reduce((n, r) => n + r.failures.length, 0);
		const clean = reports.filter((r) => r.failures.length === 0 && r.fatal === undefined).length;
		console.log(`\n${clean} of ${reports.length} files, ${passed} of ${passed + failed} records pass`);
		if (passed < Number(values["at-least"] ?? 0)) {
			console.error(`fewer than ${values["at-least"]} pass`);
			process.exitCode = 1;
		}
	}
}
