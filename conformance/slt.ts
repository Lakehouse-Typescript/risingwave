import { existsSync, globSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** One record of a sqllogictest file. */
export interface SltRecord {
	file: string;
	line: number;
	kind: "statement" | "query" | "sleep" | "halt" | "system" | "sortmode" | "substitution" | "let";
	sql: string;
	/** Expected failure: a regular expression, an exact text, or null for any error. */
	error?: { regex?: string; text?: string } | null;
	/** Expected number of rows for `statement count N`. */
	count?: number;
	types?: string;
	sort?: "nosort" | "rowsort" | "valuesort";
	expected?: string[];
	conditions: { only: boolean; label: string }[];
	connection: string;
	ms?: number;
	retry?: { attempts: number; ms: number };
	value?: string;
}

export function parseDuration(text: string): number {
	const m = /^(\d+(?:\.\d+)?)(ms|s|m)$/.exec(text);
	return m === null ? 1000 : Number(m[1]) * (m[2] === "ms" ? 1 : m[2] === "s" ? 1000 : 60_000);
}

/** Reads a file and everything it includes. */
export function readSlt(file: string, out: SltRecord[] = [], depth = 0): SltRecord[] {
	if (depth > 10) throw new Error(`include depth exceeded in ${file}`);
	const lines = readFileSync(file, "utf8").split(/\r?\n/);
	let i = 0;
	let conditions: SltRecord["conditions"] = [];
	let connection = "default";
	const base = (line: number, kind: SltRecord["kind"], sql = ""): SltRecord => {
		const r: SltRecord = { file, line, kind, sql, conditions, connection };
		conditions = [];
		connection = "default";
		return r;
	};
	const block = (): string[] => {
		// The first line always belongs to the statement, even when it is empty.
		const start = i++;
		while (i < lines.length && lines[i]!.trim() !== "" && lines[i] !== "----") i++;
		return lines.slice(start, i);
	};
	const retryOf = (words: string[]): SltRecord["retry"] => {
		const at = words.indexOf("retry");
		return at === -1 ? undefined : { attempts: Number(words[at + 1]), ms: parseDuration(words[at + 3] ?? "1s") };
	};
	while (i < lines.length) {
		const at = i + 1;
		const text = lines[i++]!;
		const line = text.trim();
		if (line === "" || line.startsWith("#")) continue;
		const words = line.split(/\s+/);
		switch (words[0]) {
			case "include": {
				const pattern = resolve(dirname(file), words[1]!);
				const files = existsSync(pattern) ? [pattern] : globSync(pattern).sort();
				for (const f of files) readSlt(f, out, depth + 1);
				break;
			}
			case "onlyif":
			case "skipif":
				conditions.push({ only: words[0] === "onlyif", label: words[1]! });
				break;
			case "connection":
				connection = words[1]!;
				break;
			case "sleep":
				out.push({ ...base(at, "sleep"), ms: parseDuration(words[1]!) });
				break;
			case "halt":
				out.push(base(at, "halt"));
				break;
			case "control":
				if (words[1] === "sortmode") out.push({ ...base(at, "sortmode"), value: words[2]! });
				else if (words[1] === "substitution") out.push({ ...base(at, "substitution"), value: words[2]! });
				break;
			case "let":
				out.push({ ...base(at, "let", block().join("\n")), value: line.slice(4) });
				break;
			case "subtest":
			case "hash-threshold":
				break;
			case "system": {
				const sql = block().join("\n");
				if (lines[i] === "----") {
					i++;
					while (i < lines.length && lines[i]!.trim() !== "") i++;
				}
				out.push(base(at, "system", sql));
				break;
			}
			case "statement": {
				const retry = retryOf(words);
				const sql = block().join("\n");
				const r = base(at, "statement", sql);
				if (retry) r.retry = retry;
				if (words[1] === "count") r.count = Number(words[2]);
				if (words[1] === "error") {
					const pattern = line.replace(/^statement\s+error\s*/, "").replace(/\s*retry \d+ backoff \S+$/, "");
					r.error = pattern === "" ? null : { regex: pattern };
				}
				if (lines[i] === "----") {
					i++;
					const start = i;
					while (i < lines.length && !(lines[i]!.trim() === "" && (lines[i + 1] ?? "").trim() === "")) i++;
					if (r.error !== undefined) r.error = { text: lines.slice(start, i).join("\n") };
				}
				out.push(r);
				break;
			}
			case "query": {
				const retry = retryOf(words);
				const sql = block().join("\n");
				const r = base(at, "query", sql);
				if (retry) r.retry = retry;
				if (words[1] === "error") {
					const pattern = line.replace(/^query\s+error\s*/, "");
					r.error = pattern === "" ? null : { regex: pattern };
					if (lines[i] === "----") {
						i++;
						const start = i;
						while (i < lines.length && !(lines[i]!.trim() === "" && (lines[i + 1] ?? "").trim() === "")) i++;
						r.error = { text: lines.slice(start, i).join("\n") };
					}
				} else {
					if (words[1] && !["rowsort", "nosort", "valuesort", "retry"].includes(words[1])) r.types = words[1];
					r.sort = (words.find((w) => ["rowsort", "nosort", "valuesort"].includes(w)) as "rowsort") ?? "nosort";
					if (lines[i] === "----") {
						i++;
						const start = i;
						while (i < lines.length && lines[i]!.trim() !== "") i++;
						r.expected = lines.slice(start, i);
					}
				}
				out.push(r);
				break;
			}
			default:
				throw new Error(`${file}:${at}: unknown directive ${line}`);
		}
	}
	return out;
}

/** Test files under a directory, without the fragments that other files include. */
export function sltFiles(root: string, dirs: string[]): string[] {
	return dirs.flatMap((d) => globSync(join(root, d, "**/*.slt")).sort());
}
