import type { ColumnInfo } from "../catalog/objects.ts";
import type { SqlOption, WatermarkDef } from "../sql/ast.ts";
import { type Token, tokenize } from "../sql/lexer.ts";
import { definitionType, normalizeSql } from "../sql/normalize.ts";
import { quoteIdent } from "../types/data-type.ts";

/** How a column stands in a definition. */
function columnSql(c: ColumnInfo): string {
	const parts = [quoteIdent(c.name), definitionType(c.type)];
	if (c.notNull === true) parts.push("NOT NULL");
	if (c.defaultSql !== undefined) parts.push(`DEFAULT ${c.defaultSql}`);
	if (c.generatedSql !== undefined) parts.push(`AS ${c.generatedSql}`);
	return parts.join(" ");
}

interface List {
	/** Text before and after the parentheses. */
	readonly before: string;
	readonly after: string;
	readonly parts: string[];
}

const isWord = (t: Token | undefined, text: string): boolean => t?.kind === "word" && t.text === text;

/** The parts of a list, of which the opening parenthesis is at `open`. */
function listAt(sql: string, tokens: readonly Token[], open: number): List {
	const parts: string[] = [];
	let depth = 0;
	let start = tokens[open]!.end;
	for (let i = open; i < tokens.length; i++) {
		const t = tokens[i]!;
		if (t.kind !== "op") continue;
		if (t.text === "(" || t.text === "[" || t.text === "<" || t.text === "{") depth++;
		else if (t.text === ")" || t.text === "]" || t.text === ">" || t.text === "}") depth--;
		else if (t.text === ">>") depth -= 2;
		if (depth === 0 || (depth === 1 && t.text === ",")) {
			const part = sql.slice(start, t.start).trim();
			if (part !== "") parts.push(part);
			start = t.end;
		}
		if (depth === 0) return { before: sql.slice(0, tokens[open]!.start), parts, after: sql.slice(t.end) };
	}
	return { before: sql, parts: [], after: "" };
}

/** The column list of a CREATE TABLE or CREATE SOURCE. */
function split(sql: string): List {
	const tokens = tokenize(sql);
	const isOp = (at: number, text: string) => tokens[at]?.kind === "op" && tokens[at].text === text;
	let open = tokens.findIndex((t) => isWord(t, "table") || isWord(t, "source")) + 1;
	if (isWord(tokens[open], "if") && tokens[open + 1]?.text === "not") open += 3;
	while (isOp(open + 1, ".")) open += 2;
	open++;
	// It can have no columns at all.
	if (!isOp(open, "(")) return { before: `${sql.slice(0, tokens[open - 1]!.end)} `, parts: [], after: sql.slice(tokens[open - 1]!.end) };
	return listAt(sql, tokens, open);
}

/** Name of the column that a part of the list defines. Null for a constraint. */
function columnOf(part: string): string | null {
	const [first, second] = tokenize(part);
	if (first === undefined || first.kind === "op") return null;
	if (
		first.kind === "word" &&
		((first.text === "primary" && isWord(second, "key")) ||
			(first.text === "watermark" && isWord(second, "for")) ||
			first.text === "constraint")
	)
		return null;
	return first.text;
}

/** A definition with its constraints behind the columns. When the columns are given, they take the place of those it has. */
export function arrange(sql: string, columns?: readonly ColumnInfo[]): string {
	const { before, parts, after } = split(sql);
	const constraints = parts.filter((p) => p !== "*" && columnOf(p) === null);
	const own = parts.filter((p) => columnOf(p) !== null);
	const texts =
		columns === undefined
			? own
			: columns.map((c) => own.find((p) => columnOf(p) === c.name && (c.generatedSql !== undefined || !/\bAS\b/i.test(p))) ?? columnSql(c));
	const all = [...texts, ...constraints];
	return all.length === 0 || (columns === undefined && all.every((p, i) => p === parts[i])) ? sql : `${before}(${all.join(", ")})${after}`;
}

const optionSql = ([name, value]: [string, SqlOption]): string =>
	`${/^[\w.]+$/.test(name) ? name.split(".").map(quoteIdent).join(".") : quoteIdent(name)} = ${typeof value === "string" ? `'${value.replaceAll("'", "''")}'` : `secret ${value.secret.map(quoteIdent).join(".")}`}`;

/** Changes options in the WITH clause of a definition. */
export function changeOptions(sql: string, changes: Readonly<Record<string, SqlOption>>): string {
	const tokens = tokenize(sql);
	const at = tokens.findLastIndex((t, i) => isWord(t, "with") && tokens[i + 1]?.text === "(");
	const { before, parts, after } = listAt(sql, tokens, at + 1);
	const left = new Map(Object.entries(changes));
	const nameOf = (part: string): string => {
		const words = tokenize(part);
		return words
			.slice(
				0,
				words.findIndex((t) => t.kind === "op" && t.text === "="),
			)
			.map((t) => t.text)
			.join("");
	};
	const next = parts.map((part) => {
		const name = nameOf(part);
		const value = left.get(name);
		return value !== undefined && left.delete(name) ? optionSql([name, value]) : part;
	});
	return normalizeSql(`${before}(${[...next, ...[...left].map(optionSql)].join(", ")})${after}`);
}

/** Puts another FORMAT ... ENCODE ... at the end of a definition. */
export function changeFormat(sql: string, format: string): string {
	const tokens = tokenize(sql);
	const at = tokens.findLastIndex((t) => isWord(t, "format"));
	const first = isWord(tokens[at - 1]!, "row") ? at - 1 : at;
	return normalizeSql(sql.slice(0, tokens[first]!.start) + format);
}

/** Definition of a table that is no longer fed by a connector. */
export function withoutConnector(sql: string, columns: readonly ColumnInfo[], kept: Readonly<Record<string, SqlOption>>): string {
	const { before, parts, after } = split(sql);
	const constraints = parts.filter((p) => columnOf(p) === null);
	const own = parts.filter((p) => columnOf(p) !== null);
	const rest = tokenize(after);
	const end = rest.findIndex((t, i) => isWord(t, "include") || isWord(t, "format") || (isWord(t, "with") && rest[i + 1]?.text === "("));
	const options = Object.entries(kept).map(optionSql).join(", ");
	return normalizeSql(
		`${before}(${[...own, ...columns.map(columnSql), ...constraints].join(", ")})${end === -1 ? after : after.slice(0, rest[end]!.start).trimEnd()}${options === "" ? "" : ` WITH (${options})`}`,
	);
}

/** Definition of a table after one of its columns was added, changed or dropped. */
export function changeColumn(sql: string, name: string, to: ColumnInfo | null): string {
	const { before, parts, after } = split(sql);
	const at = parts.findIndex((p) => columnOf(p) === name);
	if (to === null) parts.splice(at, 1);
	else if (at !== -1) parts[at] = columnSql(to);
	else {
		// Constraints stay behind the columns.
		const end = parts.findIndex((p) => columnOf(p) === null);
		parts.splice(end === -1 ? parts.length : end, 0, columnSql(to));
	}
	return `${before}(${parts.join(", ")})${after}`;
}

/** Changes the expression of a watermark in the definition of a table. */
export function changeWatermark(sql: string, def: WatermarkDef): string {
	const { before, parts, after } = split(sql);
	const at = parts.findIndex((p) => {
		const [first, second, column] = tokenize(p);
		return first!.text === "watermark" && second?.text === "for" && column?.text === def.column;
	});
	parts[at] = `${parts[at]!.slice(0, tokenize(parts[at]!)[2]!.end)} AS ${def.sql}${def.withTtl ? " WITH TTL" : ""}`;
	return normalizeSql(`${before}(${parts.join(", ")})${after}`);
}

/** Definition of a table that was made from a query. */
export const createdAs = (sql: string, columns: readonly ColumnInfo[]): string => {
	const head = /^CREATE TABLE (?:"(?:[^"]|"")*"|[^\s."])+(?:\.(?:"(?:[^"]|"")*"|[^\s."])+)*/.exec(sql)?.[0] ?? sql;
	return `${head} (${columns
		.filter((c) => !c.hidden)
		.map(columnSql)
		.join(", ")})`;
};
