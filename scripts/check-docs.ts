/**
 * Checks the documentation against the built package.
 *
 * - Every `ts` block is type-checked and run. When the next block is `text`, it has to be what the program prints.
 * - The `sql` blocks of a page are run one after the other in a database of their own. The rows
 *   of a query that is followed by a `text` block have to be what is in it.
 * - Blocks marked `ts check` are type-checked only, and blocks marked `ignore` are left alone.
 * - Links to other pages and to headings have to lead somewhere.
 *
 *     npm run build && node scripts/check-docs.ts
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
// Inside of the package, so that `import "risingwave-typescript"` means this one.
const work = mkdtempSync(join(root, ".docs-check-"));
const errors: string[] = [];

interface Block {
	page: string;
	line: number;
	language: string;
	marks: string[];
	text: string;
	prints?: string;
}

function blocksOf(page: string): Block[] {
	const out: Block[] = [];
	const lines = readFileSync(join(root, page), "utf8").split("\n");
	let last = -10;
	for (let i = 0; i < lines.length; i++) {
		const open = /^(\s*)```(\S+)\s*(.*)$/.exec(lines[i]!);
		if (open === null) continue;
		const start = i + 1;
		while (lines[++i]!.trim() !== "```");
		const indent = open[1]!.length;
		const text = lines
			.slice(start, i)
			.map((l) => l.slice(indent))
			.join("\n");
		// What a program prints stands right after it, with at most a short sentence between.
		if (open[2] === "text") {
			if (start - last <= 5 && out.length > 0) out.at(-1)!.prints = text;
		} else out.push({ page, line: start, language: open[2]!, marks: open[3]!.split(/\s+/), text });
		last = open[2] === "text" ? -10 : i;
	}
	return out.filter((b) => !b.marks.includes("ignore"));
}

const slug = (heading: string) =>
	heading
		.toLowerCase()
		.replace(/`|[^\p{L}\p{N} _-]/gu, "")
		.trim()
		.replaceAll(" ", "-");

function checkLinks(page: string): void {
	const text = readFileSync(join(root, page), "utf8").replace(/```[\s\S]*?```/g, "");
	for (const [, target] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
		if (/^[a-z]+:/.test(target!)) continue;
		const [path, anchor] = target!.split("#") as [string, string | undefined];
		const file = path === "" ? join(root, page) : resolve(root, dirname(page), path);
		if (!existsSync(file)) errors.push(`${page}: ${target} does not exist`);
		else if (anchor !== undefined) {
			const headings = [...readFileSync(file, "utf8").matchAll(/^#+ (.+)$/gm)].map((m) => slug(m[1]!));
			if (!headings.includes(anchor)) errors.push(`${page}: ${target} names no heading`);
		}
	}
}

const pages = ["README.md", ...globSync("docs/*.md", { cwd: root }).sort()];
for (const page of pages) checkLinks(page);
const blocks = pages.flatMap(blocksOf);
const programs = blocks.filter((b) => b.language === "ts");

try {
	mkdirSync(join(work, "src"));
	const nameOf = (b: Block) => `${b.page.replace(/\W/g, "_")}_${b.line}`;
	for (const b of programs) writeFileSync(join(work, "src", `${nameOf(b)}.ts`), `${b.text}\nexport {};\n`);
	writeFileSync(
		join(work, "tsconfig.json"),
		JSON.stringify({
			compilerOptions: {
				target: "ES2024",
				lib: ["ES2024", "ESNext.Disposable"],
				module: "NodeNext",
				strict: true,
				noUncheckedIndexedAccess: true,
				exactOptionalPropertyTypes: true,
				types: ["node"],
				outDir: "out",
				rootDir: "src",
			},
			include: ["src"],
		}),
	);
	try {
		execFileSync(process.execPath, [join(root, "node_modules/typescript/bin/tsc"), "-p", work], { encoding: "utf8" });
	} catch (error) {
		errors.push(`the examples have type errors:\n${(error as { stdout: string }).stdout}`);
	}
	let ran = 0;
	for (const b of programs) {
		if (b.marks.includes("check")) continue;
		const cwd = mkdtempSync(join(work, "run-"));
		const { status, stdout, stderr } = spawnSync(process.execPath, [join(work, "out", `${nameOf(b)}.js`)], {
			cwd,
			encoding: "utf8",
			timeout: 30_000,
		});
		ran++;
		if (status !== 0) errors.push(`${b.page}:${b.line} ends with ${status}:\n${stderr}`);
		else if (b.prints !== undefined && stdout.trim() !== b.prints.trim())
			errors.push(`${b.page}:${b.line} prints\n${stdout}\nand not\n${b.prints}`);
	}
	const { RisingWave } = (await import(join(root, "dist/index.js"))) as typeof import("../src/index.ts");
	let statements = 0;
	for (const page of pages) {
		const files = mkdtempSync(join(work, "files-"));
		writeFileSync(join(files, "events.csv"), "id,at,kind\n1,2024-01-01 00:00:01,view\n2,2024-01-01 00:00:02,buy\n");
		const db = await RisingWave.open({ files, javascript: true, functions: { greet: (name: string) => `Hello ${name}` } });
		for (const b of blocks.filter((x) => x.page === page && x.language === "sql")) {
			try {
				const results = await db.exec(b.text);
				statements += results.length;
				if (b.prints === undefined) continue;
				const show = (v: unknown): string =>
					v === null
						? "NULL"
						: v instanceof Date
							? v.toISOString()
							: v instanceof Map || Array.isArray(v)
								? JSON.stringify([...v])
								: typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype
									? JSON.stringify(v)
									: String(v);
				const { columns, rows } = results.at(-1)!;
				const table = [columns.map((c) => c.name), ...rows.map((r) => columns.map((c) => show(r[c.name])))];
				const width = columns.map((_, i) => Math.max(...table.map((r) => r[i]!.length)));
				const text = table
					.map((r) =>
						r
							.map((v, i) => v.padEnd(width[i]!))
							.join("  ")
							.trimEnd(),
					)
					.join("\n");
				if (text !== b.prints.trimEnd()) errors.push(`${page}:${b.line} gives\n${text}\nand not\n${b.prints}`);
			} catch (error) {
				errors.push(`${page}:${b.line}: ${(error as Error).message}`);
			}
		}
		for (const p of db.problems) errors.push(`${page}: ${p.source}: ${p.message}`);
		await db.close();
	}
	console.log(`${pages.length} pages, ${programs.length} programs (${ran} run), ${statements} SQL statements`);
} finally {
	rmSync(work, { recursive: true, force: true });
}
if (errors.length > 0) {
	console.error(`\n${errors.join("\n\n")}\n\n${errors.length} problems`);
	process.exit(1);
}
