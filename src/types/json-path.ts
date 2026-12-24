import { invalidInput, RisingWaveError, SqlState } from "../errors.ts";
import { JSON_NULL, type Json, JsonObject, jsonTypeof } from "./jsonb.ts";
import { compareUtf8 } from "./utf8.ts";

/**
 * SQL/JSON path. Grammar and evaluation follow the `sql-json-path` library that
 * RisingWave uses: alternatives are tried in order and a failed one backtracks.
 */

type CompareOp = "==" | "!=" | "<" | "<=" | ">" | ">=";
type BinaryOp = "+" | "-" | "*" | "/" | "%";

type Expr =
	| { readonly kind: "root" | "current" | "last" }
	| { readonly kind: "value"; readonly value: Json }
	| { readonly kind: "variable"; readonly name: string }
	| { readonly kind: "predicate"; readonly pred: Pred }
	| { readonly kind: "access"; readonly base: Expr; readonly op: Accessor }
	| { readonly kind: "unary"; readonly op: "+" | "-"; readonly arg: Expr }
	| { readonly kind: "binary"; readonly op: BinaryOp; readonly left: Expr; readonly right: Expr };

type Level = number | "last";
type Accessor =
	| { readonly kind: "member"; readonly name: string }
	| { readonly kind: "anyMember" | "anyElement" }
	| { readonly kind: "descendants"; readonly from: Level; readonly to: Level }
	| { readonly kind: "elements"; readonly items: readonly (readonly [Expr, Expr | null])[] }
	| { readonly kind: "filter"; readonly pred: Pred }
	| { readonly kind: "method"; readonly name: string };

type Pred =
	| { readonly kind: "compare"; readonly op: CompareOp; readonly left: Expr; readonly right: Expr }
	| { readonly kind: "exists"; readonly arg: Expr }
	| { readonly kind: "and" | "or"; readonly left: Pred; readonly right: Pred }
	| { readonly kind: "not" | "unknown"; readonly arg: Pred }
	| { readonly kind: "startsWith"; readonly arg: Expr; readonly prefix: Expr }
	| { readonly kind: "regex"; readonly arg: Expr; readonly regex: RegExp };

const ESCAPES: Record<string, string> = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", "/": "/", "\\": "\\", '"': '"' };
const METHODS = ["type", "size", "double", "ceiling", "floor", "abs", "keyvalue"];
const MAX_DEPTH = 200;
const KEYWORD_VALUES: readonly (readonly [string, Json])[] = [
	["null", JSON_NULL],
	["true", true],
	["false", false],
];

class PathParser {
	readonly text: string;
	pos = 0;
	/** The furthest point any alternative reached, for error messages. */
	furthest = 0;
	depth = 0;

	constructor(text: string) {
		this.text = text;
	}

	parse(): { strict: boolean; expr: Expr } {
		if (this.text.trim() === "") throw invalidInput("jsonpath", this.text);
		const strict = this.word("strict");
		if (!strict) this.word("lax");
		const expr = this.exprOrPredicate(true);
		if (expr === null) {
			throw new RisingWaveError(
				SqlState.InvalidTextRepresentation,
				`Parse error: invalid jsonpath ${JSON.stringify(this.text)} at position ${this.furthest}`,
			);
		}
		return { strict, expr };
	}

	private space(): void {
		while (this.pos < this.text.length && /[ \t\r\n]/.test(this.text[this.pos]!)) this.pos++;
	}

	private tag(text: string): boolean {
		this.space();
		if (!this.text.startsWith(text, this.pos)) return false;
		this.pos += text.length;
		this.furthest = Math.max(this.furthest, this.pos);
		return true;
	}

	private word(text: string): boolean {
		this.space();
		if (this.text.slice(this.pos, this.pos + text.length).toLowerCase() !== text) return false;
		this.pos += text.length;
		return true;
	}

	/** Runs an alternative and steps back when it does not match. */
	private attempt<T>(f: () => T | null): T | null {
		const start = this.pos;
		const out = f();
		if (out === null) this.pos = start;
		return out;
	}

	private exprOrPredicate(toEnd: boolean): Expr | null {
		const end = () => {
			if (toEnd) this.space();
			return !toEnd || this.pos === this.text.length;
		};
		return (
			this.attempt((): Expr | null => {
				const pred = this.predicate();
				return pred !== null && end() ? { kind: "predicate", pred } : null;
			}) ??
			this.attempt(() => {
				const e = this.sum();
				return e !== null && end() ? e : null;
			})
		);
	}

	private chain<T>(next: () => T | null, operators: readonly string[], join: (op: string, l: T, r: T) => T): T | null {
		let left = next();
		while (left !== null) {
			const l: T = left;
			const step: T | null = this.attempt(() => {
				const op = operators.find((o) => this.tag(o));
				if (op === undefined) return null;
				const right = next();
				return right === null ? null : join(op, l, right);
			});
			if (step === null) break;
			left = step;
		}
		return left;
	}

	private predicate(): Pred | null {
		if (++this.depth > MAX_DEPTH) throw new RisingWaveError(SqlState.StatementTooComplex, "the jsonpath is nested too deeply");
		try {
			return this.chain(
				() =>
					this.chain(
						() => this.simplePredicate(),
						["&&"],
						(_, left, right): Pred => ({ kind: "and", left, right }),
					),
				["||"],
				(_, left, right): Pred => ({ kind: "or", left, right }),
			);
		} finally {
			this.depth--;
		}
	}

	private simplePredicate(): Pred | null {
		const withLeft = this.attempt((): Pred | null => {
			const left = this.sum();
			if (left === null) return null;
			const op = ["==", "!=", "<>", "<=", "<", ">=", ">"].find((o) => this.tag(o));
			if (op !== undefined) {
				const right = this.sum();
				return right === null ? null : { kind: "compare", op: (op === "<>" ? "!=" : op) as CompareOp, left, right };
			}
			if (this.word("starts")) {
				if (!this.word("with")) return null;
				this.space();
				const s = this.string();
				const prefix: Expr | null = s !== null ? { kind: "value", value: s } : this.variable();
				return prefix === null ? null : { kind: "startsWith", arg: left, prefix };
			}
			if (this.word("like_regex")) {
				this.space();
				const pattern = this.string();
				if (pattern === null) return null;
				const flags = this.attempt(() => {
					if (!this.word("flag")) return null;
					this.space();
					return this.string();
				});
				return { kind: "regex", arg: left, regex: pathRegex(pattern, flags ?? "") };
			}
			return null;
		});
		if (withLeft !== null) return withLeft;
		const unknown = this.attempt((): Pred | null => {
			if (!this.tag("(")) return null;
			const arg = this.predicate();
			return arg !== null && this.tag(")") && this.word("is") && this.word("unknown") ? { kind: "unknown", arg } : null;
		});
		if (unknown !== null) return unknown;
		const not = this.attempt((): Pred | null => {
			if (!this.tag("!")) return null;
			const arg = this.delimited();
			return arg === null ? null : { kind: "not", arg };
		});
		return not ?? this.delimited();
	}

	private delimited(): Pred | null {
		return (
			this.attempt(() => {
				if (!this.tag("(")) return null;
				const p = this.predicate();
				return p !== null && this.tag(")") ? p : null;
			}) ??
			this.attempt((): Pred | null => {
				if (!this.word("exists") || !this.tag("(")) return null;
				const arg = this.sum();
				return arg !== null && this.tag(")") ? { kind: "exists", arg } : null;
			})
		);
	}

	private sum(): Expr | null {
		const join = (op: string, left: Expr, right: Expr): Expr => ({ kind: "binary", op: op as BinaryOp, left, right });
		return this.chain(() => this.chain(() => this.unary(), ["*", "/", "%"], join), ["+", "-"], join);
	}

	private unary(): Expr | null {
		const access = this.attempt(() => this.accessors());
		if (access !== null) return access;
		return this.attempt((): Expr | null => {
			const op = this.tag("+") ? "+" : this.tag("-") ? "-" : null;
			if (op === null) return null;
			const arg = this.unary();
			if (arg === null) return null;
			if (arg.kind === "value" && (typeof arg.value === "bigint" || typeof arg.value === "number")) {
				return op === "+" ? arg : { kind: "value", value: -arg.value };
			}
			return { kind: "unary", op, arg };
		});
	}

	private accessors(): Expr | null {
		let base = this.primary();
		while (base !== null) {
			const op = this.attempt(() => this.accessor());
			if (op === null) break;
			base = { kind: "access", base, op };
		}
		return base;
	}

	private primary(): Expr | null {
		this.space();
		for (const [text, value] of KEYWORD_VALUES) {
			if (this.tag(text)) return { kind: "value", value };
		}
		const m = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/.exec(this.text.slice(this.pos, this.pos + 400));
		if (m !== null) {
			this.pos += m[0].length;
			const n = Number(m[0]);
			return { kind: "value", value: Number.isInteger(n) ? BigInt.asIntN(64, BigInt(n)) : n };
		}
		const s = this.string();
		if (s !== null) return { kind: "value", value: s };
		const v = this.attempt(() => this.variable());
		if (v !== null) return v;
		if (this.tag("$")) return { kind: "root" };
		if (this.tag("@")) return { kind: "current" };
		if (this.word("last")) return { kind: "last" };
		return this.attempt(() => {
			if (!this.tag("(")) return null;
			const e = this.exprOrPredicate(false);
			return e !== null && this.tag(")") ? e : null;
		});
	}

	private accessor(): Accessor | null {
		if (this.tag(".**")) {
			const range = this.attempt((): [Level, Level] | null => {
				if (!this.tag("{")) return null;
				const from = this.level();
				if (from === null) return null;
				const to = this.word("to") ? this.level() : from;
				return to !== null && this.tag("}") ? [from, to] : null;
			});
			return { kind: "descendants", from: range?.[0] ?? 0, to: range?.[1] ?? "last" };
		}
		if (this.tag(".*")) return { kind: "anyMember" };
		const wildcard = this.attempt(() => (this.tag("[") && this.tag("*") && this.tag("]") ? true : null));
		if (wildcard) return { kind: "anyElement" };
		const method = this.attempt(() => {
			if (!this.tag(".")) return null;
			const name = METHODS.find((m) => this.word(m));
			return name !== undefined && this.tag("(") && this.tag(")") ? name : null;
		});
		if (method !== null) return { kind: "method", name: method };
		if (this.tag(".")) {
			this.space();
			const name = this.string() ?? this.name();
			return name === null ? null : { kind: "member", name };
		}
		if (this.tag("[")) {
			const items: [Expr, Expr | null][] = [];
			do {
				const from = this.sum();
				if (from === null) return null;
				const to = this.word("to") ? this.sum() : null;
				items.push([from, to]);
			} while (this.tag(","));
			return this.tag("]") ? { kind: "elements", items } : null;
		}
		if (this.tag("?") && this.tag("(")) {
			const pred = this.predicate();
			return pred !== null && this.tag(")") ? { kind: "filter", pred } : null;
		}
		return null;
	}

	private level(): Level | null {
		if (this.word("last")) return "last";
		this.space();
		const m = /^\d+/.exec(this.text.slice(this.pos, this.pos + 20));
		if (m === null) return null;
		this.pos += m[0].length;
		return Number(m[0]);
	}

	private name(): string | null {
		const m = /^[A-Za-z0-9_\u0080-\uffff]+/.exec(this.text.slice(this.pos));
		if (m === null) return null;
		this.pos += m[0].length;
		this.furthest = Math.max(this.furthest, this.pos);
		return m[0];
	}

	private variable(): Expr | null {
		if (!this.tag("$")) return null;
		const name = this.name();
		return name === null ? null : { kind: "variable", name };
	}

	private string(): string | null {
		if (this.text[this.pos] !== '"') return null;
		let out = "";
		for (let i = this.pos + 1; i < this.text.length; i++) {
			const c = this.text[i]!;
			if (c === '"') {
				this.pos = i + 1;
				return out;
			}
			if (c === "\\") {
				const e = ESCAPES[this.text[++i] ?? ""];
				if (e === undefined) break;
				out += e;
			} else if (c < " ") break;
			else out += c;
		}
		return null;
	}
}

function pathRegex(pattern: string, flags: string): RegExp {
	let js = "u";
	for (const f of flags) {
		if (f === "x") throw invalidInput("jsonpath", 'the "x" flag of like_regex');
		if (!"qims".includes(f))
			throw new RisingWaveError(SqlState.InvalidParameterValue, `Unrecognized flag character "${f}" in LIKE_REGEX predicate.`);
		if (f !== "q" && !js.includes(f)) js += f;
	}
	const source = flags.includes("q") ? pattern.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&") : pattern;
	try {
		return new RegExp(source, js);
	} catch (cause) {
		throw new RisingWaveError(SqlState.InvalidParameterValue, `invalid regular expression in jsonpath: ${pattern}`, { cause });
	}
}

function checkExpr(e: Expr, inFilter: boolean, inSubscript: boolean): void {
	const bad = (message: string) => new RisingWaveError(SqlState.SyntaxError, message);
	switch (e.kind) {
		case "last":
			if (!inSubscript) throw bad("LAST is allowed only in array subscripts");
			return;
		case "current":
			if (!inFilter) throw bad("@ is not allowed in root expressions");
			return;
		case "predicate":
			checkPred(e.pred, inFilter, inSubscript);
			return;
		case "unary":
			checkExpr(e.arg, inFilter, inSubscript);
			return;
		case "binary":
			checkExpr(e.left, inFilter, inSubscript);
			checkExpr(e.right, inFilter, inSubscript);
			return;
		case "access":
			checkExpr(e.base, inFilter, inSubscript);
			if (e.op.kind === "filter") checkPred(e.op.pred, true, inSubscript);
			if (e.op.kind === "elements") {
				for (const [from, to] of e.op.items) {
					checkExpr(from, true, true);
					if (to !== null) checkExpr(to, true, true);
				}
			}
	}
}

function checkPred(p: Pred, inFilter: boolean, inSubscript: boolean): void {
	switch (p.kind) {
		case "compare":
			checkExpr(p.left, inFilter, inSubscript);
			checkExpr(p.right, inFilter, inSubscript);
			return;
		case "and":
		case "or":
			checkPred(p.left, inFilter, inSubscript);
			checkPred(p.right, inFilter, inSubscript);
			return;
		case "not":
		case "unknown":
			checkPred(p.arg, inFilter, inSubscript);
			return;
		default:
			checkExpr(p.arg, inFilter, inSubscript);
	}
}

/** An evaluation error. A predicate turns it into "unknown" unless a variable is missing. */
class PathError extends RisingWaveError {
	readonly fatal: boolean;
	constructor(message: string, fatal = false) {
		super(SqlState.InvalidParameterValue, message);
		this.fatal = fatal;
	}
}

type Truth = boolean | null;
const isNumber = (v: Json): v is bigint | number => typeof v === "bigint" || typeof v === "number";

interface Env {
	readonly root: Json;
	readonly current: Json;
	readonly array: Json;
	readonly vars: Json;
}

export class JsonPath {
	readonly strict: boolean;
	private readonly expr: Expr;

	constructor(text: string) {
		const { strict, expr } = new PathParser(text).parse();
		checkExpr(expr, false, false);
		this.strict = strict;
		this.expr = expr;
	}

	query(target: Json, vars: Json = JSON_NULL): Json[] {
		return this.eval(this.expr, { root: target, current: target, array: JSON_NULL, vars });
	}

	private truth(p: Pred, env: Env): Truth {
		/** A comparison of items is true, false or unknown. In lax mode the first true decides. */
		const any = <T>(items: Iterable<T>, test: (item: T) => Truth): Truth => {
			let out: Truth = false;
			for (const item of items) {
				const t = test(item);
				if (t === null) return null;
				if (t) {
					out = true;
					if (!this.strict) return true;
				}
			}
			return out;
		};
		const items = (e: Expr): Json[] | null => {
			try {
				return this.eval(e, env);
			} catch (error) {
				if (error instanceof PathError && !error.fatal) return null;
				throw error;
			}
		};
		switch (p.kind) {
			case "compare": {
				const left = items(p.left);
				const right = left === null ? null : items(p.right);
				if (left === null || right === null) return null;
				return any(right, (r) => any(left, (l) => compareItems(p.op, l, r)));
			}
			case "exists": {
				const found = items(p.arg);
				return found === null ? null : found.length > 0;
			}
			case "and": {
				const l = this.truth(p.left, env);
				const r = this.truth(p.right, env);
				return l === false || r === false ? false : l === null || r === null ? null : true;
			}
			case "or": {
				const l = this.truth(p.left, env);
				const r = this.truth(p.right, env);
				return l === true || r === true ? true : l === null || r === null ? null : false;
			}
			case "not": {
				const t = this.truth(p.arg, env);
				return t === null ? null : !t;
			}
			case "unknown":
				return this.truth(p.arg, env) === null;
			case "startsWith": {
				const found = items(p.arg);
				if (found === null) return null;
				const prefix = this.eval(p.prefix, env)[0]!;
				if (typeof prefix !== "string") throw new PathError("the operand of starts with is not a string");
				return any(found, (v) => (typeof v === "string" ? v.startsWith(prefix) : null));
			}
			default: {
				const found = items(p.arg);
				return found === null ? null : any(found, (v) => (typeof v === "string" ? p.regex.test(v) : null));
			}
		}
	}

	private eval(e: Expr, env: Env): Json[] {
		switch (e.kind) {
			case "root":
				return [env.root];
			case "current":
				return [env.current];
			case "last":
				return [BigInt((env.array as Json[]).length ?? 1) - 1n];
			case "value":
				return [e.value];
			case "variable": {
				const v = env.vars instanceof JsonObject ? env.vars.entries.get(e.name) : undefined;
				if (v === undefined) throw new PathError(`could not find jsonpath variable "${e.name}"`, true);
				return [v];
			}
			case "predicate":
				return [this.truth(e.pred, env) ?? JSON_NULL];
			case "access": {
				const out: Json[] = [];
				for (const v of this.eval(e.base, env)) out.push(...this.access(e.op, v, env));
				return out;
			}
			case "unary": {
				const out: Json[] = [];
				for (const v of this.eval(e.arg, env)) {
					for (const x of this.unwrap(v)) {
						if (!isNumber(x)) throw new PathError(`operand of unary jsonpath operator ${e.op} is not a numeric value`);
						out.push(e.op === "-" ? -x : x);
					}
				}
				return out;
			}
			case "binary": {
				const l = this.operand(this.eval(e.left, env), "left", e.op);
				const r = this.operand(this.eval(e.right, env), "right", e.op);
				return [arithmetic(e.op, l, r)];
			}
		}
	}

	private operand(items: Json[], side: string, op: string): bigint | number {
		let v = items.length === 1 ? items[0]! : JSON_NULL;
		if (!this.strict && Array.isArray(v)) v = v.length === 1 ? v[0]! : JSON_NULL;
		if (!isNumber(v)) throw new PathError(`${side} operand of jsonpath operator ${op} is not a single numeric value`);
		return v;
	}

	/** Lax mode looks inside an array where a single item is expected. */
	private unwrap(v: Json): Json[] {
		return !this.strict && Array.isArray(v) ? (v as Json[]) : [v];
	}

	private access(op: Accessor, current: Json, env: Env): Json[] {
		switch (op.kind) {
			case "member": {
				const out: Json[] = [];
				for (const v of this.unwrap(current)) {
					if (!(v instanceof JsonObject)) {
						if (!this.strict) return [];
						throw new PathError("jsonpath member accessor can only be applied to an object");
					}
					const x = v.entries.get(op.name);
					if (x === undefined) {
						if (!this.strict) return [];
						throw new PathError(`JSON object does not contain key "${op.name}"`);
					}
					out.push(x);
				}
				return out;
			}
			case "anyMember": {
				const out: Json[] = [];
				for (const v of this.unwrap(current)) {
					if (!(v instanceof JsonObject)) {
						if (!this.strict) return [];
						throw new PathError("jsonpath wildcard member accessor can only be applied to an object");
					}
					out.push(...v.entries.values());
				}
				return out;
			}
			case "anyElement":
				if (Array.isArray(current)) return current as Json[];
				if (!this.strict) return [current];
				throw new PathError("jsonpath wildcard array accessor can only be applied to an array");
			case "descendants": {
				const levels: Json[][] = [this.unwrap(current)];
				const end = op.to === "last" ? Number.POSITIVE_INFINITY : op.to;
				while (levels.length <= end) {
					const next: Json[] = [];
					for (const v of levels.at(-1)!) if (v instanceof JsonObject) next.push(...v.entries.values());
					if (next.length === 0) break;
					levels.push(next);
				}
				const at = (l: Level) => (l === "last" ? levels.length - 1 : l);
				return levels.slice(at(op.from), at(op.to) + 1).flat();
			}
			case "elements":
				return this.elements(op.items, current, env);
			case "filter":
				return this.unwrap(current).filter((v) => this.truth(op.pred, { ...env, current: v }) === true);
			case "method":
				if (!this.strict && Array.isArray(current) && op.name !== "size" && op.name !== "type") {
					return current.flatMap((v) => this.access(op, v, env));
				}
				return this.method(op.name, current);
		}
	}

	private elements(items: readonly (readonly [Expr, Expr | null])[], current: Json, env: Env): Json[] {
		if (!Array.isArray(current) && this.strict) throw new PathError("jsonpath array accessor can only be applied to an array");
		const array: Json[] = Array.isArray(current) ? (current as Json[]) : [current];
		const outOfBounds = () => new PathError("jsonpath array subscript is out of bounds");
		const index = (e: Expr): number => {
			const set = this.eval(e, { ...env, current, array });
			if (set.length !== 1 || !isNumber(set[0]!)) throw new PathError("jsonpath array subscript is not a single numeric value");
			const n = Math.trunc(Number(set[0]));
			if (!Number.isSafeInteger(n)) throw new PathError("jsonpath array subscript is out of integer range");
			return n;
		};
		const out: Json[] = [];
		for (const [a, b] of items) {
			let from = index(a);
			let to = b === null ? from : index(b);
			if (this.strict) {
				if (from < 0 || to < from || to >= array.length) throw outOfBounds();
			} else {
				if (b === null && from < 0) continue;
				from = Math.max(from, 0);
				to = Math.min(to, array.length - 1);
			}
			for (let i = from; i <= to; i++) out.push(array[i]!);
		}
		return out;
	}

	private method(name: string, v: Json): Json[] {
		switch (name) {
			case "type":
				return [jsonTypeof(v)];
			case "size":
				if (Array.isArray(v)) return [BigInt(v.length)];
				if (!this.strict) return [1n];
				throw new PathError("jsonpath item method .size() can only be applied to an array");
			case "double": {
				if (isNumber(v)) return [v];
				if (typeof v !== "string") {
					throw new PathError("jsonpath item method .double() can only be applied to a string or numeric value");
				}
				const n = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(v) ? Number(v) : Number.NaN;
				if (!Number.isFinite(n)) {
					throw new PathError(
						"string argument of jsonpath item method .double() is not a valid representation of a double precision number",
					);
				}
				return [n];
			}
			case "keyvalue":
				if (!(v instanceof JsonObject)) throw new PathError("jsonpath item method .keyvalue() can only be applied to an object");
				return [...v.entries].map(
					([key, value]) =>
						new JsonObject([
							["key", key],
							["value", value],
							["id", 0n],
						]),
				);
			default:
				if (!isNumber(v)) throw new PathError(`jsonpath item method .${name}() can only be applied to a numeric value`);
				if (name === "abs") return [v < 0 ? -v : v];
				if (typeof v === "bigint") return [v];
				return [BigInt(name === "ceiling" ? Math.ceil(v) : Math.floor(v))];
		}
	}
}

function compareItems(op: CompareOp, l: Json, r: Json): Truth {
	const scalar = (v: Json) => !Array.isArray(v) && !(v instanceof JsonObject);
	if (!scalar(l) || !scalar(r)) return null;
	let c: number;
	if (l === JSON_NULL && r === JSON_NULL) c = 0;
	else if (l === JSON_NULL || r === JSON_NULL) return op === "!=";
	else if (typeof l === "boolean" && typeof r === "boolean") c = Number(l) - Number(r);
	else if (isNumber(l) && isNumber(r)) c = Number(l) - Number(r);
	else if (typeof l === "string" && typeof r === "string") c = compareUtf8(l, r);
	else return null;
	switch (op) {
		case "==":
			return c === 0;
		case "!=":
			return c !== 0;
		case "<":
			return c < 0;
		case "<=":
			return c <= 0;
		case ">":
			return c > 0;
		default:
			return c >= 0;
	}
}

function arithmetic(op: BinaryOp, l: bigint | number, r: bigint | number): Json {
	if ((op === "/" || op === "%") && Number(r) === 0) throw new PathError("division by zero");
	if (op === "/") return Number(l) / Number(r);
	const whole = typeof l === "bigint" && typeof r === "bigint";
	// The two cases have the same operators, but TypeScript needs one type for both sides.
	const [a, b] = (whole ? [l, r] : [Number(l), Number(r)]) as [number, number];
	const out = op === "+" ? a + b : op === "-" ? a - b : op === "*" ? a * b : a % b;
	return whole ? BigInt.asIntN(64, out as unknown as bigint) : out;
}
