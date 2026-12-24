import { invalidParam, RisingWaveError, SqlState } from "../../errors.ts";
import { quoteIdent } from "../../types/data-type.ts";
import type { Row, Value } from "../../types/value.ts";
import { outputText } from "../cast.ts";
import { execGuarded } from "../regex-guard.ts";
import { alias, define } from "../registry.ts";

const safe = { safe: true };
const hasSurrogates = (s: string) => /[\ud800-\udfff]/.test(s);

/** Characters of a string. Only strings with characters outside the BMP need splitting. */
const chars = (s: string): string | string[] => (hasSurrogates(s) ? Array.from(s) : s);
const join = (c: string | string[]): string => (typeof c === "string" ? c : c.join(""));
const charLength = (s: string): number => chars(s).length;

// RisingWave changes the case of ASCII letters only.
const ASCII = /^[\0-\x7f]*$/;
const lower = (s: string) => (ASCII.test(s) ? s.toLowerCase() : s.replace(/[A-Z]+/g, (x) => x.toLowerCase()));
const upper = (s: string) => (ASCII.test(s) ? s.toUpperCase() : s.replace(/[a-z]+/g, (x) => x.toUpperCase()));
define("lower(varchar) -> varchar", lower, safe);
define("upper(varchar) -> varchar", upper, safe);
define("char_length(varchar) -> int4", charLength, safe);
define("length(varchar) -> int4", charLength, safe);
define("length(bytea) -> int4", (b: Uint8Array) => b.length, safe);
define("octet_length(varchar) -> int4", (s: string) => Buffer.byteLength(s), safe);
define("octet_length(bytea) -> int4", (b: Uint8Array) => b.length, safe);
define("bit_length(varchar) -> int4", (s: string) => Buffer.byteLength(s) * 8, safe);
define("bit_length(bytea) -> int4", (b: Uint8Array) => b.length * 8, safe);
alias("char_length", "character_length");
define("ascii(varchar) -> int4", (s: string) => (s === "" ? 0 : Buffer.from(s.slice(0, 2), "utf8")[0]!), safe);
define("chr(int4) -> varchar", (n: number) => (n < 0 || n > 0x10ffff || (n >= 0xd800 && n < 0xe000) ? "" : String.fromCodePoint(n)), safe);
define("starts_with(varchar, varchar) -> boolean", (s: string, p: string) => s.startsWith(p), safe);
define("reverse(varchar) -> varchar", (s: string) => Array.from(s).reverse().join(""), safe);
define("reverse(bytea) -> bytea", (b: Uint8Array) => Buffer.from(b).reverse(), safe);
define(
	"initcap(varchar) -> varchar",
	(s: string) => {
		let out = "";
		let start = true;
		for (const c of s) {
			out += start ? c.toUpperCase() : c.toLowerCase();
			start = /\s/.test(c);
		}
		return out;
	},
	safe,
);

const MAX_TEXT = 256 * 1024 * 1024;
const checkSize = (n: number): void => {
	if (n > MAX_TEXT) throw new RisingWaveError(SqlState.NumericValueOutOfRange, "requested length too large");
};
const padding = (s: string, n: number, fill: string): [text: string, pad: string] => {
	const c = chars(s);
	if (n <= 0) return ["", ""];
	if (c.length >= n) return [join(c.slice(0, n)), ""];
	const f = chars(fill);
	if (f.length === 0) return [s, ""];
	const need = n - c.length;
	checkSize(need);
	return [s, fill.repeat(Math.floor(need / f.length)) + join(f.slice(0, need % f.length))];
};
const lpad = (s: string, n: number, fill = " "): string => {
	const [text, pad] = padding(s, n, fill);
	return pad + text;
};
const rpad = (s: string, n: number, fill = " "): string => {
	const [text, pad] = padding(s, n, fill);
	return text + pad;
};
define("lpad(varchar, int4) -> varchar", lpad);
define("lpad(varchar, int4, varchar) -> varchar", lpad);
define("rpad(varchar, int4) -> varchar", rpad);
define("rpad(varchar, int4, varchar) -> varchar", rpad);
define("repeat(varchar, int4) -> varchar", (s: string, n: number) => {
	if (n <= 0) return "";
	checkSize(s.length * n);
	return s.repeat(n);
});
define(
	"replace(varchar, varchar, varchar) -> varchar",
	(s: string, from: string, to: string) => (from === "" ? s : s.replaceAll(from, () => to)),
	safe,
);
define(
	"translate(varchar, varchar, varchar) -> varchar",
	(s: string, from: string, to: string) => {
		const target = Array.from(to);
		const map = new Map<string, string>();
		for (const [i, c] of Array.from(from).entries()) if (!map.has(c)) map.set(c, target[i] ?? "");
		let out = "";
		for (const c of s) out += map.get(c) ?? c;
		return out;
	},
	safe,
);

const start0 = (start: number) => Math.max(start - 1, 0);
const span = (start: number, count: number): number => {
	if (count < 0) throw invalidParam("length", "negative substring length not allowed");
	return start >= 1 ? count : Math.max(count + start - 1, 0);
};
define("substr(varchar, int4) -> varchar", (s: string, start: number) => join(chars(s).slice(start0(start))), safe);
define("substr(varchar, int4, int4) -> varchar", (s: string, start: number, count: number) => {
	const n = span(start, count);
	const from = start0(start);
	return join(chars(s).slice(from, from + n));
});
define("substr(bytea, int4) -> bytea", (b: Uint8Array, start: number) => b.subarray(start0(start)), safe);
define("substr(bytea, int4, int4) -> bytea", (b: Uint8Array, start: number, count: number) => {
	const n = span(start, count);
	return b.subarray(start0(start), start0(start) + n);
});
define("left(varchar, int4) -> varchar", (s: string, n: number) => (n === 0 ? "" : join(chars(s).slice(0, n))), safe);
define("right(varchar, int4) -> varchar", (s: string, n: number) => (n === 0 ? "" : join(chars(s).slice(-n))), safe);
define(
	"position(varchar, varchar) -> int4",
	(s: string, sub: string) => {
		const i = s.indexOf(sub);
		return i === -1 ? 0 : (hasSurrogates(s) ? Array.from(s.slice(0, i)).length : i) + 1;
	},
	safe,
);
define(
	"position(bytea, bytea) -> int4",
	(b: Uint8Array, sub: Uint8Array) => Buffer.from(b.buffer, b.byteOffset, b.length).indexOf(sub) + 1,
	safe,
);
alias("position", "strpos");

const checkStart = (start: number): void => {
	if (start <= 0) throw invalidParam("start", `${start} is not positive`);
};
const overlay = (s: string, sub: string, start: number, count = charLength(sub)): string => {
	checkStart(start);
	const c = chars(s);
	return join(c.slice(0, start - 1)) + sub + join(c.slice(Math.max(start - 1 + count, 0)));
};
define("overlay(varchar, varchar, int4) -> varchar", overlay);
define("overlay(varchar, varchar, int4, int4) -> varchar", overlay);
const overlayBytes = (b: Uint8Array, sub: Uint8Array, start: number, count = sub.length): Uint8Array => {
	checkStart(start);
	return Buffer.concat([b.subarray(0, start - 1), sub, b.subarray(Math.max(start - 1 + count, 0))]);
};
define("overlay(bytea, bytea, int4) -> bytea", overlayBytes);
define("overlay(bytea, bytea, int4, int4) -> bytea", overlayBytes);

define("trim(varchar) -> varchar", (s: string) => s.trim(), safe);
define("ltrim(varchar) -> varchar", (s: string) => s.trimStart(), safe);
define("rtrim(varchar) -> varchar", (s: string) => s.trimEnd(), safe);
const trimmed = <T>(list: ArrayLike<T>, set: Set<T>, left: boolean, right: boolean): [number, number] => {
	let a = 0;
	let b = list.length;
	if (left) while (a < b && set.has(list[a]!)) a++;
	if (right) while (b > a && set.has(list[b - 1]!)) b--;
	return [a, b];
};
for (const [name, left, right] of [
	["trim", true, true],
	["ltrim", true, false],
	["rtrim", false, true],
] as const) {
	define(
		`${name}(varchar, varchar) -> varchar`,
		(s: string, remove: string) => {
			const list = Array.from(s);
			return list.slice(...trimmed(list, new Set(remove), left, right)).join("");
		},
		safe,
	);
	define(
		`${name}(bytea, bytea) -> bytea`,
		(b: Uint8Array, remove: Uint8Array) => b.subarray(...trimmed(b, new Set(remove), left, right)),
		safe,
	);
}
alias("trim", "btrim");

define("split_part(varchar, varchar, int4) -> varchar", (s: string, sep: string, n: number) => {
	if (n === 0) throw invalidParam("data", "can't be zero");
	if (s === "") return "";
	if (sep === "") return n === 1 || n === -1 ? s : "";
	return s.split(sep).at(n > 0 ? n - 1 : n) ?? "";
});

const ACCENTS: Record<string, string> = {};
for (const [plain, accented] of Object.entries({
	A: "ÁÀÂÃ",
	a: "áàâã",
	C: "ČĆÇ",
	c: "čćç",
	D: "Ď",
	d: "ď",
	E: "ÉÈÊẼ",
	e: "éèêẽ",
	I: "ÍÌÎĨ",
	i: "íìîĩ",
	L: "Ľ",
	l: "ľ",
	N: "Ň",
	n: "ň",
	O: "ÓÒÔÕ",
	o: "óòôõ",
	R: "Ŕ",
	r: "ŕ",
	S: "ŠŚ",
	s: "šś",
	T: "Ť",
	t: "ť",
	U: "ÚÙÛŨ",
	u: "úùûũ",
	Y: "ÝỲ",
	y: "ýỳ",
	Z: "ŽŹŻ",
	z: "žźż",
})) {
	for (const c of accented) ACCENTS[c] = plain;
}
define("to_ascii(varchar) -> varchar", (s: string) => s.replace(/[^\0-\x7f]/g, (c) => ACCENTS[c] ?? c), safe);
define("to_hex(int4) -> varchar", (n: number) => (n >>> 0).toString(16), safe);
define("to_hex(int8) -> varchar", (n: bigint) => BigInt.asUintN(64, n).toString(16), safe);
define("quote_ident(varchar) -> varchar", (s: string) => quoteIdent(s), safe);
const quoteLiteral = (s: string) => `${s.includes("\\") ? "E" : ""}'${s.replaceAll("'", "''").replaceAll("\\", "\\\\")}'`;
define("quote_literal(any) -> varchar", null, {
	safe: true,
	make: ({ types, zone }) => {
		const text = outputText(types[0]!, zone);
		return (v: Value) => quoteLiteral(text(v));
	},
});
define("quote_nullable(any) -> varchar", null, {
	safe: true,
	strict: false,
	make: ({ types, zone }) => {
		const text = outputText(types[0]!, zone);
		return (v: Value) => (v === null ? "NULL" : quoteLiteral(text(v)));
	},
});

define("format(varchar, ...) -> varchar", null, {
	strict: false,
	make: ({ types, zone }) => {
		const text = types.map((t) => outputText(t, zone));
		return (template: string | null, ...args: Value[]) => {
			if (template === null) return null;
			let out = "";
			let next = 0;
			for (let i = 0; i < template.length; i++) {
				const c = template[i]!;
				if (c !== "%") {
					out += c;
					continue;
				}
				const spec = template[++i];
				if (spec === "%") out += "%";
				else if (spec === "s" || spec === "I") {
					if (next >= args.length) throw new RisingWaveError(SqlState.InvalidParameterValue, "too few arguments for format()");
					const v = args[next]!;
					const t = v === null ? null : text[++next]!(v);
					if (v === null) next++;
					if (spec === "s") out += t ?? "";
					else if (t === null || types[next]!.kind !== "varchar") {
						throw new RisingWaveError(SqlState.FeatureNotSupported, "unsupported data for specifier type 'I'");
					} else out += quoteIdent(t);
				} else if (spec === "L") throw new RisingWaveError(SqlState.FeatureNotSupported, "unsupported specifier type 'L'");
				else if (spec === undefined) throw new RisingWaveError(SqlState.InvalidParameterValue, "unterminated format() type specifier");
				else throw new RisingWaveError(SqlState.InvalidParameterValue, `unrecognized format() type specifier "${spec}"`);
			}
			return out;
		};
	},
});

// ---- LIKE and regular expressions ----

/** Part of a pattern between two `%`: texts to find, and null for each `_`. */
type Segment = readonly (string | null)[];

/** Length of the character that starts at `at`, in units of the string. */
const charAfter = (s: string, at: number): number => (s.codePointAt(at)! > 0xffff ? 2 : 1);
const charBefore = (s: string, end: number): number => (end > 1 && s.codePointAt(end - 2)! > 0xffff ? 2 : 1);

/** Where a segment ends that starts at `at`, or -1. */
function matchFrom(s: string, at: number, segment: Segment): number {
	for (const part of segment) {
		if (part === null) {
			if (at >= s.length) return -1;
			at += charAfter(s, at);
		} else if (s.startsWith(part, at)) at += part.length;
		else return -1;
	}
	return at;
}

/** Where a segment starts that ends at the end of the text, or -1. */
function matchEnd(s: string, segment: Segment): number {
	let end = s.length;
	for (let i = segment.length - 1; i >= 0; i--) {
		const part = segment[i]!;
		if (part === null) {
			if (end <= 0) return -1;
			end -= charBefore(s, end);
		} else if (s.endsWith(part, end)) end -= part.length;
		else return -1;
	}
	return end;
}

/** Cuts a LIKE pattern at each `%`. */
function segments(pattern: string, escape: string): Segment[] {
	const out: (string | null)[][] = [[]];
	let text = "";
	const close = () => {
		if (text !== "") out.at(-1)!.push(text);
		text = "";
	};
	const c = Array.from(pattern);
	for (let i = 0; i < c.length; i++) {
		if (escape !== "" && c[i] === escape) {
			if (++i >= c.length) throw invalidParam("pattern", "LIKE pattern must not end with escape character");
			text += c[i];
		} else if (c[i] === "%") {
			close();
			out.push([]);
		} else if (c[i] === "_") {
			close();
			out.at(-1)!.push(null);
		} else text += c[i];
	}
	close();
	return out;
}

/** Makes a test for a LIKE pattern. The time it takes grows with the length of the text, whatever the pattern is. */
function likeMatcher(pattern: string, insensitive: boolean, escape = "\\"): (s: string) => boolean {
	if (insensitive) {
		const matches = likeMatcher(lower(pattern), false, lower(escape));
		return (s) => matches(lower(s));
	}
	const [first, ...rest] = segments(pattern, escape) as [Segment, ...Segment[]];
	const last = rest.pop();
	const middle = rest.filter((m) => m.length > 0);
	if (first.length <= 1 && first[0] !== null && middle.length === 0) {
		const head = first[0] ?? "";
		if (last === undefined) return (s) => s === head;
		if (last.length === 0) return head === "" ? () => true : (s) => s.startsWith(head);
		if (last.length === 1 && last[0] !== null) {
			const tail = last[0]!;
			return (s) => s.length >= head.length + tail.length && s.startsWith(head) && s.endsWith(tail);
		}
	}
	const [only] = middle;
	if (first.length === 0 && last?.length === 0 && middle.length === 1 && only!.length === 1 && only![0] !== null)
		return (s) => s.includes(only![0]!);
	return (s) => {
		let at = matchFrom(s, 0, first);
		if (at === -1) return false;
		if (last === undefined) return at === s.length;
		const end = matchEnd(s, last);
		if (end < at) return false;
		// Taking the first place that fits leaves the most room for what follows.
		for (const m of middle) {
			const [lead] = m;
			let next = -1;
			while (next === -1) {
				if (typeof lead === "string") at = s.indexOf(lead, at);
				if (at === -1 || at >= end) return false;
				next = matchFrom(s, at, m);
				if (next === -1) at += charAfter(s, at);
			}
			if (next > end) return false;
			at = next;
		}
		return true;
	};
}

/** Keeps the last few compiled forms, for patterns that are not literals. */
function cached<T>(build: (...key: string[]) => T): (...key: string[]) => T {
	const cache = new Map<string, T>();
	return (...key) => {
		const k = key.length === 1 ? key[0]! : key.join("\0");
		let v = cache.get(k);
		if (v === undefined) {
			v = build(...key);
			if (cache.size >= 256) cache.clear();
			cache.set(k, v);
		}
		return v;
	};
}
const like = cached((p) => likeMatcher(p!, false));
const ilike = cached((p) => likeMatcher(p!, true));
define("like(varchar, varchar) -> boolean", (s: string, p: string) => like(p)(s));
define("ilike(varchar, varchar) -> boolean", (s: string, p: string) => ilike(p)(s));
const likeEscape = cached((p, e) => likeMatcher(p!, false, e));
const ilikeEscape = cached((p, e) => likeMatcher(p!, true, e));
define("like(varchar, varchar, varchar) -> boolean", (s: string, p: string, e: string) => likeEscape(p, e)(s));
define("ilike(varchar, varchar, varchar) -> boolean", (s: string, p: string, e: string) => ilikeEscape(p, e)(s));

interface CompiledRegex {
	readonly re: RegExp;
	readonly groups: number;
}

/** Turns the syntax of RisingWave's regular expressions into that of JavaScript. */
function toRegex(pattern: string, flags: string): CompiledRegex {
	let insensitive = false;
	for (const f of flags) {
		if (f === "i") insensitive = true;
		else if (f === "c") insensitive = false;
		else if (f !== "g") throw new RisingWaveError(SqlState.InvalidParameterValue, `invalid regular expression option: "${f}"`);
	}
	let js = insensitive ? "i" : "";
	let source = pattern;
	const inline = /^\(\?([imsx]+)\)/.exec(source);
	if (inline !== null) {
		source = source.slice(inline[0].length);
		for (const f of inline[1]!) if (f !== "x" && !js.includes(f)) js += f;
	}
	source = source
		.replace(/\(\?P</g, "(?<")
		.replace(/\\A/g, "^")
		.replace(/\\z/g, "$")
		.replace(/\\h/g, "[0-9A-Fa-f]")
		.replace(/\[\[:(\w+):\]\]/g, (m, name: string) => (POSIX[name] === undefined ? m : `[${POSIX[name]}]`))
		.replace(/\[:(\w+):\]/g, (m, name: string) => POSIX[name] ?? m);
	try {
		return compileRegex(source, js);
	} catch (cause) {
		throw new RisingWaveError(SqlState.InvalidParameterValue, `Parse error: invalid regular expression: ${pattern}`, { cause });
	}
}

const POSIX: Record<string, string> = {
	alpha: "A-Za-z",
	digit: "0-9",
	alnum: "A-Za-z0-9",
	upper: "A-Z",
	lower: "a-z",
	space: "\\s",
	punct: "!-\\/:-@\\[-`{-~",
	xdigit: "0-9A-Fa-f",
	word: "\\w",
	blank: " \\t",
	cntrl: "\\x00-\\x1f\\x7f",
	graph: "!-~",
	print: " -~",
};

function compileRegex(source: string, flags: string): CompiledRegex {
	let re: RegExp;
	try {
		re = new RegExp(source, `gu${flags}`);
	} catch {
		// Without the u flag JavaScript accepts escapes that it would otherwise reject.
		re = new RegExp(source, `g${flags}`);
	}
	const probe = new RegExp(`${source}|`, re.flags).exec("");
	return { re, groups: probe === null ? 0 : probe.length - 1 };
}
export const regex = cached((p, f) => toRegex(p!, f ?? ""));

const find = ({ re }: CompiledRegex, s: string, from: number): RegExpExecArray | null => {
	re.lastIndex = from;
	return execGuarded(re, s);
};

/** All matches of an expression, one after the other. */
export function* findAll(r: CompiledRegex, s: string): Generator<RegExpExecArray> {
	let at = 0;
	for (let m = find(r, s, at); m !== null && at <= s.length; m = find(r, s, at)) {
		yield m;
		at = after(m);
	}
}

define("regexp_eq(varchar, varchar) -> boolean", (s: string, p: string) => find(regex(p, ""), s, 0) !== null);
const regexpMatch = (s: string, p: string, flags = ""): Row | null => {
	const r = regex(p, flags);
	const m = find(r, s, 0);
	if (m === null) return null;
	return r.groups === 0 ? [m[0]] : Array.from({ length: r.groups }, (_, i) => m[i + 1] ?? null);
};
define("regexp_match(varchar, varchar) -> varchar[]", regexpMatch);
define("regexp_match(varchar, varchar, varchar) -> varchar[]", regexpMatch);

/** Offset in UTF-16 units of the 1-based character `start`, or -1 past the end. */
const offsetOf = (s: string, start: number): number => {
	if (start <= 0) throw invalidParam("start", String(start));
	const c = chars(s);
	if (start > c.length) return -1;
	return typeof c === "string" ? start - 1 : c.slice(0, start - 1).join("").length;
};
/** Position after a match. An empty match moves one character on. */
const after = (m: RegExpExecArray): number => m.index + (m[0].length || (m.input.codePointAt(m.index)! > 0xffff ? 2 : 1));
const regexpCount = (s: string, p: string, start = 1, flags = ""): number => {
	if (flags.includes("g")) throw new RisingWaveError(SqlState.InvalidParameterValue, "regexp_count() does not support the global option");
	const r = regex(p, flags);
	let at = offsetOf(s, start);
	if (at === -1) return 0;
	let n = 0;
	for (let m = find(r, s, at); m !== null && at <= s.length; m = find(r, s, at)) {
		n++;
		at = after(m);
	}
	return n;
};
define("regexp_count(varchar, varchar) -> int4", regexpCount);
define("regexp_count(varchar, varchar, int4) -> int4", regexpCount);
define("regexp_count(varchar, varchar, int4, varchar) -> int4", regexpCount);

const expand = (template: string, m: RegExpExecArray): string =>
	template.replace(/\\(.?)/gs, (all, c: string) => (c === "&" ? m[0] : /[1-9]/.test(c) ? (m[Number(c)] ?? "") : c === "\\" ? "\\" : all));

function regexpReplace(s: string, p: string, to: string, start: number, n: number | null, flags: string): string {
	const r = regex(p, flags);
	const from = offsetOf(s, start);
	if (from === -1) return s;
	const all = n === null ? flags.includes("g") : n === 0;
	if (n !== null && n < 0) throw invalidParam("n", String(n));
	let out = "";
	let copied = 0;
	let at = from;
	for (let k = 1; at <= s.length; k++) {
		const m = find(r, s, at);
		if (m === null) break;
		at = after(m);
		if (all || k === (n ?? 1)) {
			out += s.slice(copied, m.index) + expand(to, m);
			copied = m.index + m[0].length;
			if (!all) break;
		}
	}
	return out + s.slice(copied);
}
define("regexp_replace(varchar, varchar, varchar) -> varchar", (s: string, p: string, t: string) => regexpReplace(s, p, t, 1, null, ""));
define("regexp_replace(varchar, varchar, varchar, varchar) -> varchar", (s: string, p: string, t: string, f: string) =>
	regexpReplace(s, p, t, 1, null, f),
);
define("regexp_replace(varchar, varchar, varchar, int4) -> varchar", (s: string, p: string, t: string, start: number) =>
	regexpReplace(s, p, t, start, null, ""),
);
define("regexp_replace(varchar, varchar, varchar, int4, int4) -> varchar", (s: string, p: string, t: string, start: number, n: number) =>
	regexpReplace(s, p, t, start, n, ""),
);
define(
	"regexp_replace(varchar, varchar, varchar, int4, int4, varchar) -> varchar",
	(s: string, p: string, t: string, start: number, n: number, f: string) => regexpReplace(s, p, t, start, n, f),
);

function regexpSplit(s: string, p: string, flags = ""): string[] {
	const r = regex(p, flags);
	const out: string[] = [];
	let start = 0;
	let empty = false;
	while (start < s.length) {
		const m = find(r, s, start);
		if (m === null) break;
		const begin = m.index;
		const end = begin + m[0].length;
		if (begin === end) {
			empty = true;
			if (begin === s.length) {
				start = begin;
				break;
			}
			out.push(s.slice(start, begin + 1));
			start = end + 1;
			continue;
		}
		if (start === begin) {
			if (!empty) out.push("");
			start = end;
			continue;
		}
		out.push(s.slice(start, begin));
		start = end;
	}
	if (start < s.length) out.push(s.slice(start));
	if (start === s.length && !empty) out.push("");
	return out;
}
define("regexp_split_to_array(varchar, varchar) -> varchar[]", regexpSplit);
define("regexp_split_to_array(varchar, varchar, varchar) -> varchar[]", regexpSplit);

/** The regular expression for a SIMILAR TO pattern. */
function similarToRegex(pattern: string, escape: string): string {
	if (Array.from(escape).length > 1) {
		throw invalidParam("escape string", `Invalid escape string: \`${escape}\`, must be empty or one character`);
	}
	let out = "^(?:";
	let escaped = false;
	let inClass = false;
	let quotes = 0;
	for (const c of pattern) {
		if (escaped) {
			if (c === '"' && !inClass) {
				if (quotes > 1) {
					throw invalidParam("pat", "SQL regular expression may not contain more than two escape-double-quote separators");
				}
				out += quotes === 0 ? "){1,1}?(" : "){1,1}(?:";
				quotes++;
			} else out += `\\${c}`;
			escaped = false;
		} else if (c === escape) escaped = true;
		else if (inClass) {
			out += c === "\\" ? "\\\\" : c;
			if (c === "]") inClass = false;
		} else if (c === "[") {
			out += c;
			inClass = true;
		} else if (c === "%") out += ".*";
		else if (c === "_") out += ".";
		else if (c === "(") out += "(?:";
		else if ("\\.^$".includes(c)) out += `\\${c}`;
		else out += c;
	}
	return `${out})$`;
}
define("similar_to_escape(varchar) -> varchar", (p: string) => similarToRegex(p, "\\"));
define("similar_to_escape(varchar, varchar) -> varchar", similarToRegex);

// ---- arrays of strings ----

const split = (s: string, sep: string | null): string[] => (s === "" ? [] : sep === null ? Array.from(s) : sep === "" ? [s] : s.split(sep));
define("string_to_array(varchar, varchar) -> varchar[]", (s: string | null, sep: string | null) => (s === null ? null : split(s, sep)), {
	strict: false,
	safe: true,
});
define(
	"string_to_array(varchar, varchar, varchar) -> varchar[]",
	(s: string | null, sep: string | null, none: string | null) => (s === null ? null : split(s, sep).map((x) => (x === none ? null : x))),
	{ strict: false, safe: true },
);
