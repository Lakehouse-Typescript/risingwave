import { RisingWaveError, SqlState } from "../errors.ts";

export type TokenKind = "word" | "quoted" | "number" | "string" | "param" | "op" | "eof";

export interface Token {
	readonly kind: TokenKind;
	/** Lower case for an unquoted word, the unescaped contents for a string. */
	readonly text: string;
	/** Offsets into the SQL text. */
	readonly start: number;
	readonly end: number;
}

const OP_CHARS = new Set("+-*/<>=~!@#%^&|`?");

export function syntaxError(sql: string, position: number, message: string, hint?: string): RisingWaveError {
	const before = sql.slice(0, position);
	const line = before.split("\n").length;
	const lineStart = before.lastIndexOf("\n") + 1;
	const lineEnd = sql.indexOf("\n", position);
	const prefix = `LINE ${line}: `;
	const text = sql.slice(lineStart, lineEnd === -1 ? undefined : lineEnd);
	return new RisingWaveError(
		SqlState.SyntaxError,
		`sql parser error: ${message}\n${prefix}${text}\n${" ".repeat(prefix.length + position - lineStart)}^`,
		{ position: position + 1, ...(hint === undefined ? {} : { hint }) },
	);
}

const isDigit = (c: string | undefined) => c !== undefined && c >= "0" && c <= "9";
const isWordStart = (c: string) => /[\p{L}_]/u.test(c);
const isWordPart = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}_$]/u.test(c);

const ESCAPES: Record<string, string> = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };

/** Splits SQL text into tokens. The last token is always `eof`. */
export function tokenize(sql: string): Token[] {
	const out: Token[] = [];
	const n = sql.length;
	let i = 0;
	const fail = (at: number, message: string): never => {
		throw syntaxError(sql, at, message);
	};
	const push = (kind: TokenKind, text: string, start: number) => out.push({ kind, text, start, end: i });

	while (i < n) {
		const c = sql[i]!;
		const start = i;
		if (c === " " || c === "\n" || c === "\t" || c === "\r" || c === "\f" || c === "\u00a0") {
			i++;
			continue;
		}
		if (c === "-" && sql[i + 1] === "-") {
			const e = sql.indexOf("\n", i);
			i = e === -1 ? n : e + 1;
			continue;
		}
		if (c === "/" && sql[i + 1] === "*") {
			let depth = 1;
			i += 2;
			while (depth > 0) {
				if (i >= n) fail(start, "unterminated comment");
				if (sql[i] === "*" && sql[i + 1] === "/") {
					depth--;
					i += 2;
				} else if (sql[i] === "/" && sql[i + 1] === "*") {
					depth++;
					i += 2;
				} else i++;
			}
			continue;
		}
		if ((c === "e" || c === "E") && sql[i + 1] === "'") {
			let s = "";
			/** Bytes from `\x` and octal escapes, which together make characters in UTF-8. */
			let bytes: number[] = [];
			const flush = () => {
				if (bytes.length === 0) return;
				try {
					s += new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(bytes));
				} catch {
					fail(start, "invalid byte sequence for encoding UTF8");
				}
				bytes = [];
			};
			i += 2;
			for (;;) {
				if (i >= n) fail(start, "unterminated string literal");
				const d = sql[i]!;
				if (d !== "\\" || !/[x0-7]/.test(sql[i + 1] ?? "")) flush();
				if (d === "'") {
					if (sql[i + 1] !== "'") break;
					s += "'";
					i += 2;
				} else if (d === "\\") {
					const x = sql[i + 1] ?? "";
					let m: RegExpExecArray | null;
					if (x in ESCAPES) {
						s += ESCAPES[x];
						i += 2;
					} else if ((m = /^x([0-9a-fA-F]{1,2})/.exec(sql.slice(i + 1, i + 4))) !== null) {
						bytes.push(Number.parseInt(m[1]!, 16));
						i += 1 + m[0].length;
					} else if ((m = /^(?:u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8}))/.exec(sql.slice(i + 1, i + 10))) !== null) {
						s += String.fromCodePoint(Number.parseInt((m[1] ?? m[2])!, 16));
						i += 1 + m[0].length;
					} else if ((m = /^[0-7]{1,3}/.exec(sql.slice(i + 1, i + 4))) !== null) {
						bytes.push(Number.parseInt(m[0], 8) & 0xff);
						i += 1 + m[0].length;
					} else {
						flush();
						s += x;
						i += 2;
					}
				} else {
					s += d;
					i++;
				}
			}
			i++;
			push("string", s, start);
			continue;
		}
		if (c === "'" || ((c === "n" || c === "N") && sql[i + 1] === "'")) {
			if (c !== "'") i++;
			let s = "";
			i++;
			for (;;) {
				const e = sql.indexOf("'", i);
				if (e === -1) fail(start, "unterminated string literal");
				s += sql.slice(i, e);
				i = e + 1;
				if (sql[i] !== "'") break;
				s += "'";
				i++;
			}
			push("string", s, start);
			continue;
		}
		if (c === '"') {
			let s = "";
			i++;
			for (;;) {
				const e = sql.indexOf('"', i);
				if (e === -1) fail(start, "unterminated quoted identifier");
				s += sql.slice(i, e);
				i = e + 1;
				if (sql[i] !== '"') break;
				s += '"';
				i++;
			}
			if (s === "") fail(start, "zero-length delimited identifier");
			push("quoted", s, start);
			continue;
		}
		if (c === "$") {
			const p = /^\$(\d+)/.exec(sql.slice(i, i + 12));
			if (p !== null) {
				i += p[0].length;
				push("param", p[1]!, start);
				continue;
			}
			const tag = /^\$([\p{L}_][\p{L}\p{N}_]*)?\$/u.exec(sql.slice(i, i + 80));
			if (tag !== null) {
				const e = sql.indexOf(tag[0], i + tag[0].length);
				if (e === -1) fail(start, "unterminated dollar-quoted string");
				const s = sql.slice(i + tag[0].length, e);
				i = e + tag[0].length;
				push("string", s, start);
				continue;
			}
			fail(start, 'unexpected character "$"');
		}
		if (isDigit(c) || (c === "." && isDigit(sql[i + 1]))) {
			const special = /^0(?:[xX][0-9a-fA-F]+|[oO][0-7]+|[bB][01]+)/.exec(sql.slice(i, i + 80));
			if (special !== null) {
				i += special[0].length;
			} else {
				while (isDigit(sql[i])) i++;
				if (sql[i] === "." && sql[i + 1] !== ".") {
					i++;
					while (isDigit(sql[i])) i++;
				}
				const e = /^[eE][+-]?\d+/.exec(sql.slice(i, i + 12));
				if (e !== null) i += e[0].length;
			}
			if (isWordPart(sql[i])) fail(start, "trailing junk after numeric literal");
			push("number", sql.slice(start, i), start);
			continue;
		}
		if (isWordStart(c)) {
			while (isWordPart(sql[i])) i++;
			push("word", sql.slice(start, i).toLowerCase(), start);
			continue;
		}
		if ("(),;.[]{}".includes(c)) {
			i++;
			if (c === "." && sql[i] === ".") i++;
			push("op", sql.slice(start, i), start);
			continue;
		}
		if (c === ":") {
			i++;
			if (sql[i] === ":" || sql[i] === "=") i++;
			push("op", sql.slice(start, i), start);
			continue;
		}
		if (OP_CHARS.has(c)) {
			while (i < n && OP_CHARS.has(sql[i]!)) {
				if (i > start && ((sql[i] === "-" && sql[i + 1] === "-") || (sql[i] === "/" && sql[i + 1] === "*"))) break;
				i++;
			}
			// As in PostgreSQL, an operator ends in + or - only if it also has one of these.
			let op = sql.slice(start, i);
			while (op.length > 1 && /[+-]$/.test(op) && !/[~!@#%^&|`?]/.test(op)) op = op.slice(0, -1);
			i = start + op.length;
			push("op", op === "!=" ? "<>" : op, start);
			continue;
		}
		i = start;
		fail(start, `unexpected character ${JSON.stringify(c)}`);
	}
	push("eof", "", n);
	return out;
}
