import { type DataType, quoteIdent } from "../types/data-type.ts";
import type { Statement } from "./ast.ts";
import { type Layout, parseSql, parseWithLayout } from "./parser.ts";

const TYPE_NAMES: Partial<Record<DataType["kind"], string>> = {
	boolean: "BOOLEAN",
	int2: "SMALLINT",
	int4: "INT",
	int8: "BIGINT",
	int256: "rw_int256",
	numeric: "NUMERIC",
	float4: "REAL",
	float8: "DOUBLE",
	varchar: "CHARACTER VARYING",
	bytea: "BYTEA",
	date: "DATE",
	time: "TIME",
	timestamp: "TIMESTAMP",
	timestamptz: "TIMESTAMP WITH TIME ZONE",
	interval: "INTERVAL",
	jsonb: "JSONB",
	variant: "VARIANT",
};

/** A type the way it is written in a definition. Short names such as `int8` and `timestamptz` stay. */
function typeText(type: DataType, written: string): string {
	if (/^(int2|int4|int8|float4|float8|timestamptz|text)$/i.test(written)) return written.toLowerCase() === "text" ? "TEXT" : written;
	switch (type.kind) {
		case "list":
			return `${typeText(type.elem!, written.replace(/\s*\[\s*\]\s*$/, ""))}[]`;
		case "struct":
			return `STRUCT<${type.fields!.map((f) => `${fieldText(f.name, written)} ${typeText(f.type, written)}`).join(", ")}>`;
		case "map":
			return `MAP(${typeText(type.key!, "")},${typeText(type.value!, written)})`;
		case "vector":
			return `VECTOR(${type.dimension})`;
		default:
			return TYPE_NAMES[type.kind] ?? String(type).toUpperCase();
	}
}

/** The name of a field with quotes when it was written with them, or when it needs them. */
function fieldText(name: string, written: string): string {
	const quoted = quoteIdent(name);
	return quoted !== name && /^[a-z_][a-z0-9_$]*$/.test(name) && written !== "" && !written.includes(quoted) ? name : quoted;
}

/** A type the way definitions write it. */
export const definitionType = (type: DataType): string => typeText(type, "");

const CLOSING = new Set([")", "]", "}", ",", ";", ".", "::"]);
const OPENING = new Set(["(", "[", "{", ".", "::"]);

function write(sql: string, layout: Layout): string {
	let out = "";
	/** Set when the next token follows without a space. */
	let glued = true;
	let map = 0;
	const { tokens } = layout;
	for (let i = 0; i < tokens.length; i++) {
		const t = tokens[i]!;
		if (t.kind === "eof" || (t.kind === "op" && t.text === ";")) break;
		if (layout.dropped.has(i)) continue;
		const raw = sql.slice(t.start, t.end);
		const type = layout.types.get(i);
		const isOp = t.kind === "op";
		let text: string;
		if (type !== undefined) text = typeText(type.type, sql.slice(t.start, tokens[type.end - 1]!.end));
		else if (layout.casts.has(i)) text = "AS";
		else if (t.kind === "word")
			text = layout.lower.has(i)
				? raw.toLowerCase()
				: layout.names.has(i) || t.text === "true" || t.text === "false"
					? raw
					: raw.toUpperCase();
		else if (t.kind === "string" && /^e'/i.test(raw)) text = `E${raw.slice(1)}`;
		else text = isOp ? t.text : raw;
		const tight = layout.tight.has(i);
		const colon = isOp && t.text === ":" && map === 0;
		const joined =
			glued ||
			tight ||
			colon ||
			(isOp && type === undefined && !layout.casts.has(i) && (CLOSING.has(t.text) || t.text === "[" || (t.text === ":" && map > 0)));
		if (!joined) out += " ";
		out += "CAST(".repeat(layout.castStarts.get(i) ?? 0);
		if (layout.aliases.has(i)) out += "AS ";
		out += text;
		if (isOp && t.text === "{") map++;
		if (isOp && t.text === "}") map--;
		const last = type === undefined ? i : type.end - 1;
		out += ")".repeat(layout.castEnds.get(last) ?? 0);
		glued = type === undefined && isOp && !layout.casts.has(i) && (OPENING.has(t.text) || colon || layout.signs.has(i));
		i = last;
	}
	return out;
}

const POSITIONS = new Set(["at", "queryAt", "sql", "defaultSql", "generatedSql", "exprSql", "ifNotExists"]);
const shape = (s: Statement): string =>
	JSON.stringify(s, (key, value) => (POSITIONS.has(key) ? undefined : typeof value === "bigint" ? String(value) : value));

/**
 * Writes a statement on one line, with keywords in upper case and types under one name.
 * Gives back the text as it was when the result would mean something else.
 */
export function normalizeSql(sql: string): string {
	try {
		const { statement, layout } = parseWithLayout(sql);
		const text = write(sql, layout);
		const [again] = parseSql(text);
		return again !== undefined && shape(again) === shape(statement) ? text : sql;
	} catch {
		return sql;
	}
}
