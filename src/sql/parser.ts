import { bindError, notCollatable, notSupported, notTooDeep, RisingWaveError, SqlState } from "../errors.ts";
import { DataType, type StructField, typeByName } from "../types/data-type.ts";
import type { IntervalUnit } from "../types/interval.ts";
import type {
	AlterAction,
	AsOf,
	ColumnDef,
	CreateFunction,
	CreateSink,
	CreateTable,
	Cte,
	Expr,
	FormatEncode,
	FrameBound,
	FuncCall,
	IncludeColumn,
	IndexColumn,
	JoinRef,
	Name,
	ObjectKind,
	OrderBy,
	PrivilegeAction,
	Query,
	Select,
	SelectItem,
	SetExpr,
	SqlOption,
	Statement,
	TableAlias,
	TableRef,
	UserOptions,
	WatermarkDef,
	WindowFrame,
	WindowSpec,
} from "./ast.ts";
import { syntaxError, type Token, tokenize } from "./lexer.ts";

const words = (s: string) => new Set(s.trim().split(/\s+/));

const NOT_TABLE_ALIAS = words(`with explain analyze select where group sort having order top lateral view limit
	offset fetch union except intersect on join inner cross full left right natural asof using cluster outer set
	returning emit window for as`);
const NOT_COLUMN_ALIAS = words(`with explain analyze select where group sort having order top lateral view limit
	offset fetch union except intersect cluster from`);
const RESERVED = words(`all analyse analyze and any array as asc asymmetric authorization binary both case cast check
	collate collation column concurrently constraint create cross default deferrable desc distinct do else end except
	false fetch for foreign freeze from full grant group having ilike in initially inner intersect into is isnull join
	lateral leading left like limit natural not notnull null offset on only or order outer overlaps placing primary
	references returning right select session_user similar some symmetric table tablesample then to trailing true
	union unique user using variadic verbose when where window with`);

const Prec = {
	Zero: 0,
	Or: 1,
	Xor: 2,
	And: 3,
	Not: 4,
	Is: 5,
	Cmp: 6,
	Like: 7,
	Between: 8,
	Other: 9,
	PlusMinus: 10,
	MulDiv: 11,
	Exp: 12,
	At: 13,
	Collate: 14,
	Unary: 15,
	Array: 16,
	Cast: 17,
} as const;

const OBJECT_KINDS: [string[], ObjectKind][] = [
	[["materialized", "view"], "materialized view"],
	[["table"], "table"],
	[["source"], "source"],
	[["view"], "view"],
	[["sink"], "sink"],
	[["index"], "index"],
	[["schema"], "schema"],
	[["database"], "database"],
	[["user"], "user"],
	[["function"], "function"],
	[["aggregate"], "aggregate"],
	[["connection"], "connection"],
	[["secret"], "secret"],
	[["subscription"], "subscription"],
];

const ACTIONS: readonly PrivilegeAction[] = ["select", "insert", "update", "delete", "create", "connect", "usage", "execute"];

const EXPLAIN_OPTIONS = words("verbose trace type logical physical distsql format duration_secs backfill graphviz json xml yaml text");

/** What the words after ROW FORMAT stand for, as FORMAT and ENCODE. */
const ROW_FORMATS: Readonly<Record<string, readonly [format: string, encode: string]>> = {
	json: ["plain", "json"],
	upsert_json: ["upsert", "json"],
	debezium_json: ["debezium", "json"],
	debezium_mongo_json: ["debezium_mongo", "json"],
	debezium_avro: ["debezium", "avro"],
	maxwell: ["maxwell", "json"],
	canal_json: ["canal", "json"],
	avro: ["plain", "avro"],
	upsert_avro: ["upsert", "avro"],
	protobuf: ["plain", "protobuf"],
	csv: ["plain", "csv"],
	bytes: ["plain", "bytes"],
	native: ["native", "native"],
};

const UNIT_WORDS: Record<string, IntervalUnit> = {
	year: "year",
	month: "month",
	day: "day",
	hour: "hour",
	minute: "minute",
	second: "second",
};

/** How the tokens of a statement were read, by position. Lets the statement be written out again. */
export class Layout {
	readonly tokens: readonly Token[];
	/** Words that are names rather than keywords. */
	readonly names = new Set<number>();
	/** Keywords that stay in lower case. */
	readonly lower = new Set<number>();
	readonly types = new Map<number, { readonly end: number; readonly type: DataType }>();
	/** Parentheses without a space before them. */
	readonly tight = new Set<number>();
	/** Aliases that come without the word AS. */
	readonly aliases = new Set<number>();
	/** Words that say nothing, such as OUTER. */
	readonly dropped = new Set<number>();
	/** The signs of numbers. */
	readonly signs = new Set<number>();
	/** `::` tokens, and how many casts start before and end after a token. */
	readonly casts = new Set<number>();
	readonly castStarts = new Map<number, number>();
	readonly castEnds = new Map<number, number>();

	constructor(tokens: readonly Token[]) {
		this.tokens = tokens;
	}

	cast(start: number, at: number, end: number): void {
		this.casts.add(at);
		this.castStarts.set(start, (this.castStarts.get(start) ?? 0) + 1);
		this.castEnds.set(end, (this.castEnds.get(end) ?? 0) + 1);
	}

	/** Forgets what was read from a position on. */
	back(to: number): void {
		for (const set of [this.names, this.tight, this.aliases, this.dropped, this.signs]) for (const i of set) if (i >= to) set.delete(i);
		for (const i of this.types.keys()) if (i >= to) this.types.delete(i);
		for (const at of [...this.casts]) {
			if (at < to) continue;
			// Casts are rare, and going back over one is rarer still.
			this.casts.clear();
			this.castStarts.clear();
			this.castEnds.clear();
			return;
		}
	}
}

class Parser {
	readonly sql: string;
	readonly tokens: Token[];
	pos = 0;
	layout: Layout | null = null;

	constructor(sql: string) {
		this.sql = sql;
		this.tokens = tokenize(sql);
	}

	// ---- tokens ----

	peek(n = 0): Token {
		return this.tokens[Math.min(this.pos + n, this.tokens.length - 1)]!;
	}

	next(): Token {
		const t = this.peek();
		if (t.kind !== "eof") this.pos++;
		return t;
	}

	error(message: string, at: Token = this.peek(), hint?: string): RisingWaveError {
		return syntaxError(this.sql, at.start, message, hint);
	}

	unexpected(expected: string): never {
		const t = this.peek();
		throw this.error(`expected ${expected}, found: ${t.kind === "eof" ? "end of input" : this.sql.slice(t.start, t.end)}`);
	}

	isWord(word: string, n = 0): boolean {
		const t = this.peek(n);
		return t.kind === "word" && t.text === word;
	}

	isWords(...list: string[]): boolean {
		return list.every((w, i) => this.isWord(w, i));
	}

	isOp(op: string, n = 0): boolean {
		const t = this.peek(n);
		return t.kind === "op" && t.text === op;
	}

	accept(...list: string[]): boolean {
		if (!this.isWords(...list)) return false;
		this.pos += list.length;
		return true;
	}

	expect(...list: string[]): void {
		for (const w of list) if (!this.accept(w)) this.unexpected(w.toUpperCase());
	}

	acceptOp(op: string): boolean {
		if (!this.isOp(op)) return false;
		this.pos++;
		return true;
	}

	expectOp(op: string): void {
		if (!this.acceptOp(op)) this.unexpected(op);
	}

	/** Runs `f`, and goes back to where it started when it throws a syntax error. */
	attempt<T>(f: () => T): T | undefined {
		const start = this.pos;
		try {
			return f();
		} catch {
			this.pos = start;
			this.layout?.back(start);
			return undefined;
		}
	}

	list<T>(item: () => T): T[] {
		const out = [item()];
		while (this.acceptOp(",")) out.push(item());
		return out;
	}

	parens<T>(f: () => T): T {
		this.expectOp("(");
		const v = f();
		this.expectOp(")");
		return v;
	}

	/** SQL text from a token up to the current position. */
	textFrom(start: Token): string {
		const last = this.tokens[this.pos - 1]!;
		return this.sql.slice(start.start, last.end);
	}

	// ---- names and literals ----

	ident(what = "identifier"): string {
		const t = this.peek();
		if (t.kind === "word" || t.kind === "quoted") {
			this.layout?.names.add(this.pos);
			this.pos++;
			return t.text;
		}
		return this.unexpected(what);
	}

	identNonReserved(what = "identifier"): string {
		const t = this.peek();
		if (t.kind === "word" && RESERVED.has(t.text)) this.unexpected(what);
		return this.ident(what);
	}

	name(): Name {
		const out = [this.ident()];
		while (this.isOp(".") && (this.peek(1).kind === "word" || this.peek(1).kind === "quoted")) {
			this.pos++;
			out.push(this.ident());
		}
		return out;
	}

	string(): string {
		const t = this.peek();
		if (t.kind !== "string") this.unexpected("literal string");
		this.pos++;
		return t.text;
	}

	integer(): number {
		const t = this.peek();
		if (t.kind !== "number" || !/^\d+$/.test(t.text)) this.unexpected("literal int");
		this.pos++;
		return Number(t.text);
	}

	columnNames(): string[] {
		return this.isOp("(") ? this.parens(() => this.list(() => this.ident())) : [];
	}

	// ---- types ----

	/** Closing `>` still owed after a `>>` closed two struct types at once. */
	pendingClose = 0;

	/** Set while the type of a cast is read, where CHAR stands for VARCHAR. */
	private casting = false;

	private castType(): DataType {
		this.casting = true;
		try {
			return this.dataType();
		} finally {
			this.casting = false;
		}
	}

	dataType(): DataType {
		const start = this.pos;
		const type = this.arrayType();
		this.layout?.types.set(start, { end: this.pos, type });
		return type;
	}

	private arrayType(): DataType {
		let type = this.baseType();
		while (this.pendingClose === 0 && this.isOp("[") && this.isOp("]", 1)) {
			this.pos += 2;
			type = DataType.list(type);
		}
		return type;
	}

	baseType(): DataType {
		const t = this.peek();
		if (t.kind !== "word") {
			if (t.kind === "quoted" && typeByName(t.text)) {
				this.pos++;
				return typeByName(t.text)!;
			}
			return this.unexpected("a data type name");
		}
		if (t.text === "pg_catalog" && this.isOp(".", 1)) {
			this.pos += 2;
			// The id of an object, which programs only name with its schema.
			return this.accept("oid") ? DataType.int4 : this.baseType();
		}
		this.pos++;
		switch (t.text) {
			case "double":
				this.accept("precision");
				return DataType.float8;
			case "char":
			case "character":
				if (this.accept("varying")) return DataType.varchar;
				if (!this.casting) throw notSupported("CHAR", "Use VARCHAR instead.");
				if (this.isOp("(")) this.parens(() => this.integer());
				return DataType.varchar;
			case "float":
				if (this.isOp("(")) {
					const p = this.parens(() => this.integer());
					if (p < 1 || p > 53) throw this.error("precision for type float must be between 1 and 53", t);
					return p <= 24 ? DataType.float4 : DataType.float8;
				}
				return DataType.float8;
			case "time":
				if (this.accept("with", "time", "zone")) throw this.error("unsupported data type: TIME WITH TIME ZONE", t);
				this.accept("without", "time", "zone");
				return DataType.time;
			case "timestamp":
				if (this.accept("with", "time", "zone")) return DataType.timestamptz;
				this.accept("without", "time", "zone");
				return DataType.timestamp;
			case "numeric":
			case "decimal":
			case "dec":
				if (this.isOp("(")) {
					this.parens(() => this.list(() => this.integer()));
					throw notSupported("NUMERIC with a precision or scale", "Use NUMERIC, and ROUND() where the scale matters.");
				}
				return DataType.numeric;
			case "struct":
				return this.structType();
			case "map":
				return this.parens(() => {
					const key = this.dataType();
					if (!key.isInteger() && key.kind !== "varchar") throw bindError(`invalid map key type: ${key}`);
					this.expectOp(",");
					return DataType.map(key, this.dataType());
				});
			case "vector": {
				const n = this.parens(() => this.integer());
				if (n < 1 || n > 16000) throw this.error("vector dimension must be between 1 and 16000", t);
				return DataType.vector(n);
			}
			default: {
				const type = typeByName(t.text);
				if (type === undefined) {
					this.pos--;
					throw this.error(`unsupported data type: ${t.text}`, t);
				}
				if (type.kind === "varchar" && this.isOp("("))
					throw this.error("a length of a text is not supported", this.peek(), "Use VARCHAR alone: it takes text of any length.");
				return type;
			}
		}
	}

	structType(): DataType {
		const close = (): boolean => {
			if (this.pendingClose > 0) {
				this.pendingClose--;
				return true;
			}
			const t = this.peek();
			if (t.kind === "op" && /^>+$/.test(t.text)) {
				this.pos++;
				this.pendingClose = t.text.length - 1;
				return true;
			}
			return false;
		};
		if (this.acceptOp("<>")) return DataType.struct([]);
		this.expectOp("<");
		if (close()) return DataType.struct([]);
		const fields: StructField[] = [];
		do {
			fields.push({ name: this.ident("field name"), type: this.dataType() });
		} while (this.pendingClose === 0 && this.acceptOp(","));
		if (!close()) this.unexpected("> after a struct type");
		return DataType.struct(fields);
	}

	// ---- expressions ----

	expr(): Expr {
		return this.subExpr(Prec.Zero);
	}

	subExpr(min: number): Expr {
		const start = this.pos;
		let left = this.prefix();
		for (;;) {
			const p = this.precedence();
			if (p <= min) return left;
			const at = this.pos;
			left = this.infix(left, p);
			if (p === Prec.Cast) this.layout?.cast(start, at, this.pos - 1);
		}
	}

	precedence(): number {
		const t = this.peek();
		if (t.kind === "word") {
			switch (t.text) {
				case "or":
					return Prec.Or;
				case "xor":
					return Prec.Xor;
				case "and":
					return Prec.And;
				case "at":
					return this.isWords("at", "time", "zone") ? Prec.At : Prec.Zero;
				case "not": {
					const n = this.peek(1);
					if (n.kind !== "word") return Prec.Zero;
					if (n.text === "between" || n.text === "in") return Prec.Between;
					return n.text === "like" || n.text === "ilike" || n.text === "similar" ? Prec.Like : Prec.Zero;
				}
				case "is":
				case "isnull":
				case "notnull":
					return Prec.Is;
				case "in":
				case "between":
					return Prec.Between;
				case "like":
				case "ilike":
				case "similar":
					return Prec.Like;
				case "collate":
					return Prec.Collate;
				case "operator":
					return this.isOp("(", 1) ? Prec.Other : Prec.Zero;
				default:
					return Prec.Zero;
			}
		}
		if (t.kind !== "op") return Prec.Zero;
		switch (t.text) {
			case "=":
			case "<":
			case "<=":
			case ">":
			case ">=":
			case "<>":
				return Prec.Cmp;
			case "+":
			case "-":
				return Prec.PlusMinus;
			case "*":
			case "/":
			case "%":
				return Prec.MulDiv;
			case "^":
				return Prec.Exp;
			case "[":
				return Prec.Array;
			case "::":
				return Prec.Cast;
			case "(":
			case ")":
			case ",":
			case ";":
			case ".":
			case "..":
			case "]":
			case "{":
			case "}":
			case ":":
			case ":=":
				return Prec.Zero;
			default:
				return Prec.Other;
		}
	}

	/** `OPERATOR(schema.op)`, after the word OPERATOR. */
	qualifiedOperator(): string {
		return this.parens(() => {
			while (this.peek().kind === "word" || this.peek().kind === "quoted") {
				this.pos++;
				this.expectOp(".");
			}
			const t = this.next();
			if (t.kind !== "op") this.unexpected("an operator");
			return t.text;
		});
	}

	/** A type such as `regclass`, which is the id of an object that is given by its name. */
	private objectType(): string | undefined {
		const at = this.isWord("pg_catalog") && this.isOp(".", 1) ? 2 : 0;
		const { text } = this.peek(at);
		if (!/^reg(class|proc|procedure|type|namespace)$/.test(text)) return undefined;
		this.pos += at + 1;
		return text;
	}

	infix(left: Expr, p: number): Expr {
		const t = this.next();
		if (t.kind === "op") {
			if (t.text === "::") {
				const regclass = this.objectType();
				if (regclass !== undefined) return { kind: "cast", expr: left, type: DataType.int4, regclass };
				return { kind: "cast", expr: left, type: this.castType() };
			}
			if (t.text === "[") return this.subscript(left);
			return this.binary(t.text, left, p);
		}
		let not = false;
		let word = t.text;
		if (word === "not") {
			not = true;
			word = this.next().text;
		}
		switch (word) {
			case "or":
			case "and":
			case "xor":
				return { kind: "binary", op: word, left, right: this.subExpr(p) };
			case "operator":
				return this.binary(this.qualifiedOperator(), left, p);
			case "at":
				this.expect("time", "zone");
				return this.call("timezone", [this.subExpr(p), left], t);
			case "collate":
				return { kind: "collate", expr: left, collation: this.collation() };
			case "isnull":
				return { kind: "is", test: "null", expr: left, not: false };
			case "notnull":
				return { kind: "is", test: "null", expr: left, not: true };
			case "is":
				return this.isTest(left);
			case "in":
				return this.parens((): Expr => {
					if (this.isWord("select") || this.isWord("with") || this.isWord("values")) {
						return { kind: "inQuery", expr: left, query: this.query(), not };
					}
					return { kind: "in", expr: left, list: this.list(() => this.expr()), not };
				});
			case "between": {
				const symmetric = this.accept("symmetric");
				const low = this.subExpr(p);
				this.expect("and");
				return { kind: "between", expr: left, low, high: this.subExpr(p), not, symmetric };
			}
			case "like":
			case "ilike":
			case "similar": {
				if (word === "similar") this.expect("to");
				if (this.isWord("any") || this.isWord("some") || this.isWord("all")) {
					const all = this.next().text === "all";
					const right = this.parens(() => this.expr());
					return { kind: "quantified", op: `${not ? "!" : ""}${word === "like" ? "~~" : "~~*"}`, left, right, all };
				}
				const pattern = this.subExpr(p);
				const e: Expr = { kind: "like", op: word, expr: left, pattern, not };
				if (this.accept("escape")) e.escape = this.string();
				return e;
			}
			default:
				this.pos--;
				return this.unexpected("an operator");
		}
	}

	binary(op: string, left: Expr, p: number): Expr {
		if (this.isWord("any") || this.isWord("some") || this.isWord("all")) {
			const all = this.next().text === "all";
			this.expectOp("(");
			if (this.isWord("select") || this.isWord("with")) {
				throw notSupported("ANY/SOME/ALL with a subquery", "Use IN, EXISTS or a join.");
			}
			const right = this.expr();
			this.expectOp(")");
			return { kind: "quantified", op, left, right, all };
		}
		return { kind: "binary", op, left, right: this.subExpr(p) };
	}

	isTest(expr: Expr): Expr {
		const not = this.accept("not");
		if (this.accept("distinct", "from")) {
			return { kind: "distinct", left: expr, right: this.subExpr(Prec.Is), not };
		}
		if (this.accept("json")) {
			const w = this.peek();
			const type = w.kind === "word" && ["value", "array", "object", "scalar"].includes(w.text) ? this.next().text : "value";
			return { kind: "isJson", type, expr, not };
		}
		for (const test of ["null", "true", "false", "unknown"] as const) {
			if (this.accept(test)) return { kind: "is", test, expr, not };
		}
		return this.unexpected("[NOT] TRUE, FALSE, UNKNOWN, NULL, JSON or DISTINCT FROM after IS");
	}

	subscript(expr: Expr): Expr {
		if (this.acceptOp(":")) {
			if (this.acceptOp("]")) return { kind: "slice", expr };
			const to = this.expr();
			this.expectOp("]");
			return { kind: "slice", expr, to };
		}
		const index = this.expr();
		if (this.acceptOp(":")) {
			if (this.acceptOp("]")) return { kind: "slice", expr, from: index };
			const to = this.expr();
			this.expectOp("]");
			return { kind: "slice", expr, from: index, to };
		}
		this.expectOp("]");
		return { kind: "index", expr, index };
	}

	call(name: string, args: Expr[], at: Token): FuncCall {
		return { kind: "func", name: [name], args, at: at.start };
	}

	prefix(): Expr {
		const t = this.peek();
		switch (t.kind) {
			case "number":
				this.pos++;
				return { kind: "number", text: t.text };
			case "string":
				this.pos++;
				return { kind: "string", value: t.text };
			case "param":
				this.pos++;
				return { kind: "param", index: Number(t.text) };
			case "quoted":
				return this.identifierOrCall();
			case "word":
				return this.prefixWord(t);
			case "op":
				return this.prefixOp(t);
			default:
				return this.unexpected("an expression");
		}
	}

	prefixOp(t: Token): Expr {
		this.pos++;
		switch (t.text) {
			case "+":
			case "-": {
				if (this.peek().kind === "number") this.layout?.signs.add(this.pos - 1);
				const e = this.subExpr(Prec.Unary);
				if (e.kind === "number") return t.text === "-" ? { kind: "number", text: `-${e.text}` } : e;
				return { kind: "unary", op: t.text, expr: e };
			}
			case "|": {
				const params = this.list(() => this.ident());
				this.expectOp("|");
				return { kind: "lambda", params, body: this.expr() };
			}
			case "(": {
				if (this.isWord("select") || this.isWord("with") || this.isWord("values") || this.isParenthesizedQuery()) {
					const query = this.query();
					this.expectOp(")");
					return this.fieldAccess({ kind: "subquery", query });
				}
				const items = this.list(() => this.expr());
				this.expectOp(")");
				if (items.length > 1) return { kind: "row", items };
				return this.fieldAccess(items[0]!);
			}
			case ")":
			case ",":
			case ";":
			case ".":
			case "]":
			case "}":
			case "[":
			case "{":
			case "*":
			case ":":
			case "::":
				this.pos--;
				return this.unexpected("an expression");
			default:
				return { kind: "unary", op: t.text, expr: this.subExpr(Prec.Other) };
		}
	}

	/** Whether the parenthesis just opened holds `(SELECT ...) UNION ...`. */
	isParenthesizedQuery(): boolean {
		let n = 0;
		while (this.isOp("(", n)) n++;
		if (n === 0 || !(this.isWord("select", n) || this.isWord("with", n))) return false;
		const start = this.pos;
		const ok = this.attempt(() => {
			const q = this.query();
			if (!this.isOp(")")) this.unexpected(")");
			return q;
		});
		this.pos = start;
		return ok !== undefined && ok.body.kind === "setop";
	}

	fieldAccess(e: Expr): Expr {
		let out = e;
		while (this.isOp(".") && (this.peek(1).kind === "word" || this.peek(1).kind === "quoted")) {
			this.pos++;
			out = { kind: "field", expr: out, name: this.ident() };
		}
		return out;
	}

	prefixWord(t: Token): Expr {
		const typed = this.typedLiteral(t);
		if (typed !== undefined) return typed;
		const paren = this.isOp("(", 1);
		switch (t.text) {
			case "true":
			case "false":
				this.pos++;
				return { kind: "bool", value: t.text === "true" };
			case "null":
				this.pos++;
				return { kind: "null" };
			case "case":
				return this.caseExpr();
			case "cast":
			case "try_cast":
				if (!paren) break;
				this.pos++;
				this.layout?.tight.add(this.pos);
				return this.parens((): Expr => {
					const expr = this.expr();
					this.expect("as");
					const regclass = this.objectType();
					if (regclass !== undefined) return { kind: "cast", expr, type: DataType.int4, regclass };
					return { kind: "cast", expr, type: this.castType(), ...(t.text === "try_cast" ? { try: true } : {}) };
				});
			case "exists":
				if (!paren) break;
				this.pos++;
				return this.parens(() => ({ kind: "exists", query: this.query() }));
			case "not":
				this.pos++;
				return { kind: "unary", op: "not", expr: this.subExpr(Prec.Not) };
			case "row":
				if (!paren) break;
				this.layout?.tight.add(this.pos + 1);
				this.pos += 2;
				if (this.acceptOp(")")) return { kind: "row", items: [] };
				this.pos--;
				return this.fieldAccessAfter(this.parens(() => ({ kind: "row", items: this.list(() => this.expr()) })));
			case "array":
				if (paren) {
					this.pos++;
					return this.parens(() => ({ kind: "arrayQuery", query: this.query() }));
				}
				if (this.isOp("[", 1)) {
					this.pos++;
					return this.arrayLiteral();
				}
				break;
			case "map":
				if (this.isOp("{", 1)) {
					this.pos += 2;
					const entries: [Expr, Expr][] = [];
					if (!this.isOp("}")) {
						do {
							const k = this.expr();
							this.expectOp(":");
							entries.push([k, this.expr()]);
						} while (this.acceptOp(","));
					}
					this.expectOp("}");
					return { kind: "map", entries };
				}
				break;
			case "extract":
				if (!paren) break;
				this.pos++;
				this.layout?.tight.add(this.pos);
				return this.parens((): Expr => {
					const field = this.next();
					if (field.kind !== "word" && field.kind !== "string") this.unexpected("date/time field");
					this.expect("from");
					return this.call("extract", [{ kind: "string", value: field.text }, this.expr()], t);
				});
			case "position":
				if (!paren) break;
				this.pos++;
				this.layout?.tight.add(this.pos);
				return this.parens(() => {
					const a = this.subExpr(Prec.Between);
					if (this.acceptOp(",")) return this.call("position", [a, this.expr()], t);
					this.expect("in");
					return this.call("position", [this.expr(), a], t);
				});
			case "substring":
				if (!paren) break;
				this.pos++;
				this.layout?.tight.add(this.pos);
				return this.parens(() => {
					const args = [this.expr()];
					if (this.accept("from")) args.push(this.expr());
					else if (this.isOp(",")) {
						while (this.acceptOp(",")) args.push(this.expr());
						return this.call("substr", args, t);
					}
					if (this.accept("for")) {
						if (args.length === 1) args.push({ kind: "number", text: "1" });
						args.push(this.expr());
					}
					return this.call("substr", args, t);
				});
			case "overlay":
				if (!paren) break;
				this.pos++;
				this.layout?.tight.add(this.pos);
				return this.parens(() => {
					const args = [this.expr()];
					if (this.isOp(",")) {
						while (this.acceptOp(",")) args.push(this.expr());
						return this.call("overlay", args, t);
					}
					this.expect("placing");
					args.push(this.expr());
					this.expect("from");
					args.push(this.expr());
					if (this.accept("for")) args.push(this.expr());
					return this.call("overlay", args, t);
				});
			case "trim":
				if (!paren) break;
				this.pos++;
				this.layout?.tight.add(this.pos);
				return this.parens(() => {
					let fn = "trim";
					if (this.accept("leading")) fn = "ltrim";
					else if (this.accept("trailing")) fn = "rtrim";
					else this.accept("both");
					if (this.accept("from"))
						return this.call(
							fn,
							this.list(() => this.expr()),
							t,
						);
					const a = this.expr();
					if (this.accept("from")) return this.call(fn, [this.expr(), a], t);
					if (this.acceptOp(",")) return this.call(fn, [a, this.expr()], t);
					return this.call(fn, [a], t);
				});
			case "operator":
				if (!paren) break;
				this.pos++;
				return { kind: "unary", op: this.qualifiedOperator(), expr: this.subExpr(Prec.Other) };
			case "left":
			case "right":
				if (paren) return this.funcCall([this.ident()], t);
				break;
			case "aggregate":
				if (this.isOp(":", 1)) {
					this.pos += 2;
					const f = this.funcCall(this.name(), t);
					if (f.kind === "func") f.scalarAsAgg = true;
					return f;
				}
				break;
			default:
				break;
		}
		if ((t.text === "user" || t.text === "session_user") && !this.isOp("(", 1) && !this.isOp(".", 1)) {
			this.pos++;
			return this.call(t.text, [], t);
		}
		if (RESERVED.has(t.text) && t.text !== "user" && t.text !== "session_user") {
			throw this.error(`syntax error at or near ${this.sql.slice(t.start, t.end)}`, t);
		}
		return this.identifierOrCall();
	}

	fieldAccessAfter(e: Expr): Expr {
		return this.fieldAccess(e);
	}

	/** `DATE '2024-01-01'` and `INTERVAL '1' DAY`. */
	typedLiteral(t: Token): Expr | undefined {
		if (t.text === "interval") {
			const s = this.peek(1);
			if (s.kind !== "string") return undefined;
			this.pos += 2;
			const w = this.peek();
			if (w.kind === "word" && w.text in UNIT_WORDS) {
				this.pos++;
				if (this.accept("to")) throw notSupported("INTERVAL with two units");
				return { kind: "interval", value: s.text, unit: UNIT_WORDS[w.text]! };
			}
			return { kind: "interval", value: s.text };
		}
		// Most words are not types. Look before trying, because trying is slow.
		if (typeByName(t.text) === undefined && !["struct", "character", "vector", "map"].includes(t.text)) return undefined;
		if (this.peek(1).kind === "op" && !this.isOp("[", 1) && !this.isOp("<", 1) && !this.isOp("(", 1)) return undefined;
		return this.attempt((): Expr => {
			const type = this.dataType();
			return { kind: "typed", type, value: this.string() };
		});
	}

	arrayLiteral(): Expr {
		this.expectOp("[");
		if (this.acceptOp("]")) return { kind: "array", items: [] };
		const items = this.list(() => (this.isOp("[") ? this.arrayLiteral() : this.expr()));
		this.expectOp("]");
		return { kind: "array", items };
	}

	caseExpr(): Expr {
		this.expect("case");
		const e: Expr = { kind: "case", whens: [] };
		if (!this.isWord("when")) e.operand = this.expr();
		do {
			this.expect("when");
			const when = this.expr();
			this.expect("then");
			// biome-ignore lint/suspicious/noThenProperty: the word that SQL has here
			e.whens.push({ when, then: this.expr() });
		} while (this.isWord("when"));
		if (this.accept("else")) e.else = this.expr();
		this.expect("end");
		return e;
	}

	identifierOrCall(): Expr {
		const t = this.peek();
		const path = this.name();
		if (this.isOp("(")) return this.funcCall(path, t);
		return { kind: "column", path, at: t.start };
	}

	private wildcardAllowed(name: string): void {
		if (name !== "jsonb_agg") throw bindError("unexpected wildcard");
	}

	/** `t.*` as the argument of `jsonb_agg`. */
	private wholeRow(name: string): Expr | null {
		let n = 0;
		while ((this.peek(n).kind === "word" || this.peek(n).kind === "quoted") && this.isOp(".", n + 1)) n += 2;
		if (n === 0 || !this.isOp("*", n)) return null;
		this.wildcardAllowed(name);
		const { start } = this.peek();
		const path = [this.ident()];
		while (n > 2) {
			this.expectOp(".");
			path.push(this.ident());
			n -= 2;
		}
		this.pos += 2;
		return { kind: "wholeRow", path, at: start };
	}

	funcCall(name: Name, at: Token): Expr {
		const f: FuncCall = { kind: "func", name, args: [], at: at.start };
		this.layout?.tight.add(this.pos);
		this.expectOp("(");
		if (this.acceptOp("*")) f.star = true;
		else if (!this.isOp(")")) {
			if (this.accept("distinct")) f.distinct = true;
			else this.accept("all");
			f.args = this.list(() => {
				if (this.accept("variadic")) f.variadic = true;
				const word = this.peek();
				if ((word.kind === "word" || word.kind === "quoted") && (this.isOp("=>", 1) || this.isOp(":=", 1))) {
					throw notSupported("named arguments");
				}
				const row = this.wholeRow(name.at(-1)!);
				if (row !== null) return row;
				const e = this.expr();
				if (!this.isOp(".") || !this.isOp("*", 1)) return e;
				// `(a_struct).*` is the struct.
				this.wildcardAllowed(name.at(-1)!);
				this.pos += 2;
				return e;
			});
			if (this.accept("order", "by")) f.orderBy = this.list(() => this.orderBy());
			if (this.accept("ignore", "nulls")) f.ignoreNulls = true;
		}
		this.expectOp(")");
		if (this.accept("within", "group")) {
			f.withinGroup = this.parens(() => {
				this.expect("order", "by");
				return this.orderBy();
			});
		}
		if (this.isWord("filter") && this.isOp("(", 1)) {
			this.pos++;
			f.filter = this.parens(() => {
				this.expect("where");
				return this.expr();
			});
		}
		if (this.accept("ignore", "nulls")) f.ignoreNulls = true;
		else this.accept("respect", "nulls");
		if (this.accept("over")) f.over = this.isOp("(") ? this.parens(() => this.windowSpec()) : this.ident();
		return f;
	}

	orderBy(): OrderBy {
		const o: OrderBy = { expr: this.expr(), desc: false };
		if (this.accept("desc")) o.desc = true;
		else this.accept("asc");
		if (this.accept("nulls", "first")) o.nullsFirst = true;
		else if (this.accept("nulls", "last")) o.nullsFirst = false;
		return o;
	}

	windowSpec(): WindowSpec {
		const spec: WindowSpec = { partitionBy: [], orderBy: [] };
		const t = this.peek();
		if (
			(t.kind === "word" || t.kind === "quoted") &&
			!["partition", "order", "rows", "range", "groups", "session"].includes(t.kind === "word" ? t.text : "")
		) {
			spec.base = this.ident();
		}
		if (this.accept("partition", "by")) spec.partitionBy = this.list(() => this.expr());
		if (this.accept("order", "by")) spec.orderBy = this.list(() => this.orderBy());
		for (const units of ["rows", "range", "groups", "session"] as const) {
			if (this.accept(units)) spec.frame = this.windowFrame(units);
		}
		return spec;
	}

	windowFrame(units: WindowFrame["units"]): WindowFrame {
		const frame: WindowFrame = { units, start: { kind: "unboundedPreceding" }, end: { kind: "currentRow" } };
		if (this.accept("between")) {
			frame.start = this.frameBound();
			this.expect("and");
			frame.end = this.frameBound();
		} else if (this.accept("with", "gap")) {
			frame.gap = this.expr();
		} else {
			frame.start = this.frameBound();
		}
		if (this.accept("exclude")) {
			if (this.accept("current", "row")) frame.exclusion = "current row";
			else if (this.accept("group")) frame.exclusion = "group";
			else if (this.accept("ties")) frame.exclusion = "ties";
			else {
				this.expect("no", "others");
				frame.exclusion = "no others";
			}
		}
		return frame;
	}

	frameBound(): FrameBound {
		if (this.accept("current", "row")) return { kind: "currentRow" };
		if (this.accept("unbounded")) {
			if (this.accept("preceding")) return { kind: "unboundedPreceding" };
			this.expect("following");
			return { kind: "unboundedFollowing" };
		}
		const offset = this.expr();
		if (this.accept("preceding")) return { kind: "preceding", offset };
		this.expect("following");
		return { kind: "following", offset };
	}

	// ---- queries ----

	query(): Query {
		const q: Query = { with: [], recursive: false, body: { kind: "values", rows: [] }, orderBy: [] };
		if (this.accept("with")) {
			q.recursive = this.accept("recursive");
			q.with = this.list((): Cte => {
				const name = this.ident();
				const columns = this.columnNames();
				this.expect("as");
				if (this.accept("changelog", "from")) {
					// RisingWave writes these two words in lower case.
					for (const back of [1, 2]) this.layout?.lower.add(this.pos - back);
					const cte: Cte = { name, columns, changelogOf: this.name() };
					if (this.accept("key")) cte.changelogKey = this.columnNames();
					return cte;
				}
				if (this.accept("not")) this.expect("materialized");
				else this.accept("materialized");
				return { name, columns, query: this.parens(() => this.query()) };
			});
		}
		q.body = this.setExpr(0);
		if (this.accept("order", "by")) q.orderBy = this.list(() => this.orderBy());
		for (let i = 0; i < 2; i++) {
			if (q.limit === undefined && this.accept("limit")) {
				if (!this.accept("all")) q.limit = this.expr();
			} else if (q.offset === undefined && this.accept("offset")) {
				q.offset = this.expr();
				if (!this.accept("rows")) this.accept("row");
			}
		}
		if (this.accept("fetch")) {
			if (q.limit !== undefined) throw this.error("Cannot specify both LIMIT and FETCH");
			if (!this.accept("first")) this.expect("next");
			if (this.isWord("row") || this.isWord("rows")) q.limit = { kind: "number", text: "1" };
			else q.limit = this.prefix();
			if (!this.accept("row")) this.expect("rows");
			if (this.accept("with", "ties")) q.withTies = true;
			else this.expect("only");
		}
		return q;
	}

	setExpr(min: number): SetExpr {
		let left: SetExpr;
		if (this.isWord("select")) left = this.select();
		else if (this.isOp("(")) {
			left = this.parens(() => ({ kind: "query", query: this.query() }));
		} else if (this.accept("values")) {
			left = { kind: "values", rows: this.list(() => this.valuesRow()) };
		} else {
			return this.unexpected("SELECT, VALUES, or a subquery in the query body");
		}
		for (;;) {
			const op = (["union", "except", "intersect"] as const).find((w) => this.isWord(w));
			if (op === undefined) return left;
			const p = op === "intersect" ? 20 : 10;
			if (p <= min) return left;
			this.pos++;
			const all = this.accept("all");
			if (!all) this.accept("distinct");
			let corresponding: string[] | true | undefined;
			if (this.accept("corresponding")) {
				corresponding = this.accept("by") ? this.columnNames() : true;
			}
			const right = this.setExpr(p);
			left = { kind: "setop", op, all, left, right };
			if (corresponding !== undefined) left.corresponding = corresponding;
		}
	}

	valuesRow(): Expr[] {
		this.accept("row");
		return this.parens(() => (this.isOp(")") ? [] : this.list(() => this.exprOrDefault())));
	}

	exprOrDefault(): Expr {
		if (this.isWord("default") && (this.isOp(",", 1) || this.isOp(")", 1))) {
			this.pos++;
			return { kind: "column", path: ["\0default"], at: 0 };
		}
		return this.expr();
	}

	select(): Select {
		this.expect("select");
		const s: Select = { kind: "select", items: [], from: [], groupBy: [], windows: [] };
		if (this.accept("distinct")) {
			s.distinct = this.accept("on") ? this.parens(() => this.list(() => this.expr())) : "all";
		} else this.accept("all");
		if (!this.isWord("from") && !this.isOp(")") && !this.isOp(";") && this.peek().kind !== "eof") {
			s.items = this.list(() => this.selectItem());
		} else if (this.isWord("from")) {
			throw this.error("syntax error at or near FROM");
		}
		if (this.accept("from")) s.from = this.list(() => this.tableWithJoins());
		if (this.accept("where")) s.where = this.expr();
		if (this.accept("group", "by")) s.groupBy = this.list(() => this.groupByItem());
		if (this.accept("having")) s.having = this.expr();
		if (this.accept("window")) {
			s.windows = this.list(() => {
				const name = this.ident();
				this.expect("as");
				return { name, spec: this.parens(() => this.windowSpec()) };
			});
		}
		return s;
	}

	groupByItem(): Expr {
		const set = (): Expr[] => {
			if (this.isOp("(")) {
				const start = this.pos;
				this.pos++;
				if (this.acceptOp(")")) return [];
				const items = this.list(() => this.expr());
				if (this.acceptOp(")") && (this.isOp(",") || this.isOp(")"))) return items;
				this.pos = start;
			}
			return [this.expr()];
		};
		if (this.accept("grouping", "sets")) return { kind: "groupingSets", sets: this.parens(() => this.list(set)) };
		if (this.isWord("rollup") && this.isOp("(", 1)) {
			this.pos++;
			return { kind: "rollup", sets: this.parens(() => this.list(set)) };
		}
		if (this.isWord("cube") && this.isOp("(", 1)) {
			this.pos++;
			return { kind: "cube", sets: this.parens(() => this.list(set)) };
		}
		return this.expr();
	}

	except(): Expr[] {
		if (this.isWord("except") && this.isOp("(", 1)) {
			this.pos++;
			return this.parens(() => this.list(() => this.expr()));
		}
		return [];
	}

	selectItem(): SelectItem {
		const t = this.peek();
		if (this.acceptOp("*")) return { kind: "star", except: this.except(), at: t.start };
		if (t.kind === "word" || t.kind === "quoted") {
			let n = 1;
			while (this.isOp(".", n) && (this.peek(n + 1).kind === "word" || this.peek(n + 1).kind === "quoted")) n += 2;
			if (this.isOp(".", n) && this.isOp("*", n + 1)) {
				const path = this.name();
				this.pos += 2;
				return { kind: "qualifiedStar", path, except: this.except(), at: t.start };
			}
		}
		if (this.isOp("(")) {
			const star = this.attempt((): SelectItem => {
				this.pos++;
				const expr = this.expr();
				this.expectOp(")");
				const path: string[] = [];
				this.expectOp(".");
				while (!this.isOp("*")) {
					path.push(this.ident());
					this.expectOp(".");
				}
				this.expectOp("*");
				return { kind: "exprStar", expr, path };
			});
			if (star !== undefined) return star;
		}
		const expr = this.expr();
		const alias = this.alias(NOT_COLUMN_ALIAS);
		return alias === undefined ? { kind: "expr", expr } : { kind: "expr", expr, alias };
	}

	alias(reserved: Set<string>): string | undefined {
		if (this.accept("as")) return this.ident();
		const t = this.peek();
		if (t.kind === "quoted" || (t.kind === "word" && !reserved.has(t.text))) {
			this.layout?.names.add(this.pos);
			this.layout?.aliases.add(this.pos);
			this.pos++;
			return t.text;
		}
		return undefined;
	}

	tableAlias(): TableAlias | undefined {
		if (
			this.isWords("as", "of") ||
			(this.isWord("broadcast") && ["left", "right", "full", "inner", "asof", "join"].some((w) => this.isWord(w, 1)))
		)
			return undefined;
		const name = this.alias(NOT_TABLE_ALIAS);
		return name === undefined ? undefined : { name, columns: this.columnNames() };
	}

	tableWithJoins(): TableRef {
		let left = this.tableFactor();
		for (;;) {
			let type: JoinRef["type"] = "inner";
			let natural = false;
			if (this.accept("cross")) {
				this.expect("join");
				left = { kind: "join", type: "cross", left, right: this.tableFactor() };
				continue;
			}
			if (this.isWord("natural")) {
				natural = true;
				this.pos++;
			}
			this.accept("broadcast");
			if (this.accept("asof")) {
				type = "asof";
				if (this.accept("left")) {
					type = "asofLeft";
					this.accept("outer");
				} else this.accept("inner");
				this.expect("join");
			} else if (this.accept("inner")) {
				this.layout?.dropped.add(this.pos - 1);
				this.expect("join");
			} else if (this.isWord("left") || this.isWord("right") || this.isWord("full")) {
				type = this.next().text as "left";
				if (this.accept("outer")) this.layout?.dropped.add(this.pos - 1);
				this.expect("join");
			} else if (!this.accept("join")) {
				if (natural) this.unexpected("a join type after NATURAL");
				return left;
			}
			const right = this.tableFactor();
			const join: JoinRef = { kind: "join", type, left, right, natural };
			if (!natural) {
				if (this.accept("on")) join.on = this.expr();
				else if (this.accept("using")) join.using = this.parens(() => this.list(() => this.ident()));
			}
			left = join;
		}
	}

	derived(lateral: boolean): TableRef {
		const query = this.query();
		this.expectOp(")");
		const alias = this.tableAlias();
		return alias === undefined ? { kind: "derived", query, lateral } : { kind: "derived", query, lateral, alias };
	}

	tableFactor(): TableRef {
		const t = this.peek();
		if (this.accept("lateral")) {
			if (!this.isOp("(")) {
				const call = this.funcCall(this.name(), t) as FuncCall;
				return this.finishTableFunction(call);
			}
			this.expectOp("(");
			return this.derived(true);
		}
		if (this.acceptOp("(")) {
			if (this.isWord("select") || this.isWord("with") || this.isWord("values")) return this.derived(false);
			if (this.isOp("(")) {
				const d = this.attempt(() => this.derived(false));
				if (d !== undefined) return d;
			}
			const inner = this.tableWithJoins();
			if (inner.kind !== "join") throw this.error("Expected joined table", t);
			this.expectOp(")");
			return inner;
		}
		if (t.kind === "word" && t.text !== "table" && RESERVED.has(t.text)) this.unexpected("a table name");
		const name = this.name();
		if (this.isOp("(")) return this.finishTableFunction(this.funcCall(name, t) as FuncCall);
		const ref: TableRef = { kind: "table", name, at: t.start };
		const asOf = this.asOf();
		if (asOf !== undefined) ref.asOf = asOf;
		const alias = this.tableAlias();
		if (alias !== undefined) ref.alias = alias;
		if (asOf === undefined) {
			const late = this.asOf();
			if (late !== undefined) ref.asOf = late;
		}
		return ref;
	}

	finishTableFunction(call: FuncCall): TableRef {
		const ordinality = this.accept("with", "ordinality");
		const ref: TableRef = { kind: "function", call, ordinality };
		const alias = this.tableAlias();
		if (alias !== undefined) ref.alias = alias;
		return ref;
	}

	asOf(): AsOf | undefined {
		if (!this.accept("for", "system_time", "as", "of")) return undefined;
		if (this.accept("proctime")) {
			this.parens(() => undefined);
			return { kind: "proctime" };
		}
		if (this.accept("now")) {
			this.parens(() => undefined);
			if (!this.acceptOp("-")) return { kind: "now" };
			this.accept("interval");
			const value = this.string();
			const unit = UNIT_WORDS[this.ident("a time unit").replace(/s$/, "")];
			if (unit === undefined) return this.unexpected("a time unit");
			return { kind: "interval", value, unit };
		}
		if (this.peek().kind === "string") return { kind: "text", value: this.string() };
		const negative = this.acceptOp("-");
		const n = this.integer();
		return { kind: "seconds", value: negative ? -n : n };
	}

	emitOnWindowClose(): boolean {
		if (!this.accept("emit")) return false;
		if (this.accept("immediately")) return false;
		this.expect("on", "window", "close");
		return true;
	}

	// ---- statements ----

	statements(): Statement[] {
		const out: Statement[] = [];
		for (;;) {
			while (this.acceptOp(";"));
			if (this.peek().kind === "eof") return out;
			out.push(this.statement());
			if (this.peek().kind !== "eof" && !this.isOp(";")) this.unexpected("end of statement");
		}
	}

	statement(): Statement {
		const t = this.peek();
		if (t.kind === "op" && t.text === "(") return this.queryStatement(t);
		if (t.kind !== "word") return this.unexpected("a statement");
		switch (t.text) {
			case "select":
			case "with":
			case "values":
				return this.queryStatement(t);
			case "insert":
				return this.insert();
			case "update":
				return this.update();
			case "delete":
				return this.delete();
			case "create":
				return this.create(t);
			case "replace":
				this.pos++;
				this.expect("sink");
				return this.createSink(t, true);
			case "refresh":
				this.pos++;
				this.expect("table");
				return { kind: "refresh", table: this.name() };
			case "drop":
				return this.drop();
			case "alter":
				return this.alter();
			case "show":
				return this.show();
			case "describe":
			case "desc": {
				this.pos++;
				if (this.accept("fragments")) return { kind: "describe", name: this.name(), fragments: true };
				return { kind: "describe", name: this.name() };
			}
			case "explain":
				return this.explain();
			case "set":
				return this.set();
			case "reset": {
				this.pos++;
				const name = this.variableName();
				return { kind: "setVariable", name, value: null, local: false };
			}
			case "begin":
				this.pos++;
				if (!this.accept("work")) this.accept("transaction");
				return this.transactionModes();
			case "start":
				this.pos++;
				this.expect("transaction");
				return this.transactionModes();
			case "commit":
			case "end":
				this.pos++;
				if (!this.accept("work")) this.accept("transaction");
				return { kind: "transaction", action: "commit" };
			case "rollback":
			case "abort":
				this.pos++;
				if (!this.accept("work")) this.accept("transaction");
				return { kind: "transaction", action: "rollback" };
			case "flush":
				this.pos++;
				return { kind: "flush" };
			case "wait":
				this.pos++;
				return { kind: "wait" };
			case "cancel":
				this.pos++;
				if (!this.accept("jobs")) this.expect("job");
				return { kind: "cancelJobs", ids: this.list(() => this.integer()) };
			case "recover":
				this.pos++;
				return { kind: "flush" };
			case "discard":
				this.pos++;
				this.expect("all");
				return { kind: "discard" };
			case "declare":
				return this.declareCursor();
			case "fetch":
				return this.fetch();
			case "close": {
				this.pos++;
				return { kind: "closeCursor", name: this.accept("all") ? null : this.ident() };
			}
			case "comment":
				return this.comment();
			case "prepare": {
				this.pos++;
				const name = this.ident();
				const types = this.isOp("(") ? this.parens(() => this.list(() => this.dataType())) : [];
				this.expect("as");
				const start = this.peek();
				const statement = this.statement();
				return { kind: "prepare", name, types, statement, sql: this.textFrom(start) };
			}
			case "execute": {
				this.pos++;
				const name = this.ident();
				let args: Expr[] = [];
				if (this.acceptOp("(") && !this.acceptOp(")")) {
					args = this.list(() => this.expr());
					this.expectOp(")");
				}
				return { kind: "execute", name, args };
			}
			case "deallocate":
				this.pos++;
				this.accept("prepare");
				return { kind: "deallocate", name: this.accept("all") ? null : this.ident() };
			case "copy":
				return this.copy();
			case "truncate":
				this.pos++;
				this.accept("table");
				return { kind: "truncate", table: this.name() };
			case "grant":
			case "revoke":
				return this.privileges();
			case "use":
				this.pos++;
				return { kind: "use", database: this.ident() };
			case "analyze":
			case "vacuum":
				this.pos++;
				this.accept("full");
				if (this.peek().kind === "word" || this.peek().kind === "quoted") this.name();
				return { kind: "noop", tag: t.text.toUpperCase() };
			default:
				return this.unexpected("statement");
		}
	}

	queryStatement(t: Token): Statement {
		const query = this.query();
		return { kind: "query", query, sql: this.textFrom(t) };
	}

	transactionModes(): Statement {
		let readOnly: boolean | undefined;
		for (;;) {
			this.acceptOp(",");
			if (this.accept("read", "only")) readOnly = true;
			else if (this.accept("read", "write")) readOnly = false;
			else if (this.accept("isolation", "level")) {
				if (!this.accept("serializable") && !this.accept("snapshot")) {
					if (this.accept("read")) this.next();
					else this.expect("repeatable", "read");
				}
			} else break;
		}
		return readOnly === undefined ? { kind: "transaction", action: "begin" } : { kind: "transaction", action: "begin", readOnly };
	}

	insert(): Statement {
		this.expect("insert", "into");
		const table = this.name();
		const columns = this.isOp("(") && !this.isWord("select", 1) && !this.isWord("with", 1) && !this.isOp("(", 1) ? this.columnNames() : [];
		if (this.accept("default", "values")) return { kind: "insert", table, columns, returning: this.returning() };
		const query = this.query();
		return { kind: "insert", table, columns, query, returning: this.returning() };
	}

	returning(): SelectItem[] {
		return this.accept("returning") ? this.list(() => this.selectItem()) : [];
	}

	update(): Statement {
		this.expect("update");
		const table = this.name();
		const alias = this.tableAlias();
		this.expect("set");
		const set = this.list(() => {
			const columns = this.isOp("(") ? this.columnNames() : [this.name().at(-1)!];
			this.expectOp("=");
			if (this.accept("default")) return { columns, value: "default" as const };
			return { columns, value: this.expr() };
		});
		if (this.isWord("from")) throw notSupported("UPDATE ... FROM", "Use a subquery in SET or WHERE.");
		const s: Statement = { kind: "update", table, set, returning: [] };
		if (alias !== undefined) s.alias = alias;
		if (this.accept("where")) s.where = this.expr();
		s.returning = this.returning();
		return s;
	}

	delete(): Statement {
		this.expect("delete", "from");
		const s: Statement = { kind: "delete", table: this.name(), returning: [] };
		const alias = this.tableAlias();
		if (alias !== undefined) s.alias = alias;
		if (this.isWord("using")) throw notSupported("DELETE ... USING", "Use a subquery in WHERE.");
		if (this.accept("where")) s.where = this.expr();
		s.returning = this.returning();
		return s;
	}

	ifNotExists(): boolean {
		if (!this.accept("if", "not", "exists")) return false;
		for (let i = 1; i <= 3; i++) this.layout?.dropped.add(this.pos - i);
		return true;
	}

	ifExists(): boolean {
		return this.accept("if", "exists");
	}

	optionValue(): SqlOption {
		const t = this.peek();
		if (this.accept("secret")) {
			this.layout?.lower.add(this.pos - 1);
			const secret = this.name();
			if (this.accept("as")) this.expect("file");
			return { secret };
		}
		if (t.kind === "string" || t.kind === "word" || t.kind === "quoted") {
			this.layout?.names.add(this.pos);
			this.pos++;
			if (t.kind === "string" || !this.isOp("(")) return t.text;
			// `backfill_order = FIXED(a -> b)` keeps its text.
			while (!this.acceptOp(")")) {
				if (this.peek().kind === "eof") this.unexpected(")");
				this.pos++;
			}
			return this.textFrom(t);
		}
		const negative = this.acceptOp("-");
		const n = this.peek();
		if (n.kind !== "number") this.unexpected("an option value");
		this.pos++;
		return (negative ? "-" : "") + n.text;
	}

	options(): Record<string, SqlOption> {
		this.expectOp("(");
		const out: Record<string, SqlOption> = {};
		while (!this.isOp(")")) {
			const t = this.peek();
			let key = t.kind === "string" ? this.string() : this.ident("an option name");
			while (this.acceptOp(".")) key += `.${this.ident()}`;
			if (Object.hasOwn(out, key.toLowerCase()))
				throw new RisingWaveError(SqlState.InvalidParameterValue, `Invalid parameter value: Duplicated option: ${key}`);
			// `CONNECTION = name` and a bare flag are both allowed.
			if (this.acceptOp("=")) out[key.toLowerCase()] = this.optionValue();
			else out[key.toLowerCase()] = "true";
			if (!this.comma()) break;
		}
		this.expectOp(")");
		return out;
	}

	/** Takes the comma after an item. One before the closing bracket means nothing. */
	private comma(): boolean {
		if (!this.acceptOp(",")) return false;
		if (this.isOp(")")) this.layout?.dropped.add(this.pos - 1);
		return true;
	}

	withOptions(): Record<string, SqlOption> {
		if (!this.isWord("with") || !this.isOp("(", 1)) return {};
		this.pos++;
		return this.options();
	}

	/** A word that names a format. */
	private formatName(): string {
		const name = this.ident();
		this.layout?.names.delete(this.pos - 1);
		return name;
	}

	/** What comes after ROW FORMAT, the way formats were written before. */
	private rowFormat(): FormatEncode {
		const known = ROW_FORMATS[this.peek().text.toLowerCase()];
		if (known === undefined)
			this.unexpected(
				"JSON | UPSERT_JSON | PROTOBUF | DEBEZIUM_JSON | DEBEZIUM_AVRO | AVRO | UPSERT_AVRO | BYTES | NATIVE after ROW FORMAT",
			);
		this.formatName();
		const [format, encode] = known;
		const options: Record<string, SqlOption> = {};
		if (encode === "protobuf") {
			this.expect("message");
			options.message = this.string();
		}
		if (encode === "protobuf" || encode === "avro") {
			this.expect("row", "schema", "location");
			options[this.accept("confluent", "schema", "registry") ? "schema.registry" : "schema.location"] = this.string();
		}
		if (encode === "csv") {
			options.without_header = this.accept("without", "header") ? "true" : "false";
			this.expect("delimited", "by");
			options.delimiter = this.string();
		}
		return { format, encode, options, legacy: true };
	}

	formatEncode(): FormatEncode | undefined {
		if (this.accept("row", "format")) return this.rowFormat();
		if (!this.accept("format")) return undefined;
		const format = this.formatName();
		this.expect("encode");
		const out: FormatEncode = { format, encode: this.formatName(), options: {} };
		if (this.isOp("(")) out.options = this.options();
		if (this.accept("key", "encode")) out.keyEncode = this.formatName();
		return out;
	}

	create(t: Token): Statement {
		this.expect("create");
		const orReplace = this.accept("or", "replace");
		const temporary = this.accept("temporary") || this.accept("temp");
		if (this.accept("table")) return this.createTable(t, orReplace, false, false);
		if (this.accept("source")) return this.createTable(t, orReplace, true, temporary);
		if (this.accept("materialized", "source")) return this.createTable(t, orReplace, true, temporary);
		if (this.accept("materialized", "view")) return this.createView(t, true, orReplace);
		if (this.accept("view")) return this.createView(t, false, orReplace);
		if (!orReplace && this.accept("sink")) return this.createSink(t, false);
		if (this.accept("function")) return this.createFunction(t, orReplace, false);
		if (this.accept("aggregate")) return this.createFunction(t, orReplace, true);
		if (this.accept("unique")) throw notSupported("CREATE UNIQUE INDEX");
		if (this.accept("index")) return this.createIndex(t);
		if (this.accept("vector", "index")) throw notSupported("CREATE VECTOR INDEX");
		if (this.accept("schema")) {
			const ifNotExists = this.ifNotExists();
			const s: Statement = { kind: "createSchema", name: [], ifNotExists };
			if (this.accept("authorization")) {
				s.owner = this.ident();
				s.name = [s.owner];
			} else {
				s.name = this.name();
				if (this.accept("authorization")) s.owner = this.ident();
			}
			return s;
		}
		if (this.accept("database")) {
			const ifNotExists = this.ifNotExists();
			const name = this.ident();
			this.accept("with");
			const options: Record<string, SqlOption> = {};
			while (this.peek().kind !== "eof" && !this.isOp(";")) {
				if (this.accept("owner")) {
					this.acceptOp("=");
					this.ident();
					continue;
				}
				const option = this.variableName();
				if (!this.acceptOp("=")) this.expect("to");
				options[option] = this.optionValue();
			}
			return { kind: "createDatabase", name, ifNotExists, with: options };
		}
		if (this.accept("user") || this.accept("role")) {
			return { kind: "createUser", name: this.ident(), options: this.userOptions() };
		}
		if (this.accept("connection")) {
			const ifNotExists = this.ifNotExists();
			const name = this.name();
			return { kind: "createConnection", name, ifNotExists, with: this.withOptions(), sql: this.textFrom(t) };
		}
		if (this.accept("secret")) {
			const ifNotExists = this.ifNotExists();
			const name = this.name();
			const options = this.withOptions();
			this.expect("as");
			return { kind: "createSecret", name, ifNotExists, with: options, value: this.string() };
		}
		if (this.accept("subscription")) {
			const ifNotExists = this.ifNotExists();
			const name = this.name();
			this.expect("from");
			const from = this.name();
			return { kind: "createSubscription", name, ifNotExists, from, with: this.withOptions(), sql: this.textFrom(t) };
		}
		return this.unexpected("an object type after CREATE");
	}

	userOptions(): UserOptions {
		const o: UserOptions = {};
		this.accept("with");
		for (;;) {
			// Names of options can be quoted.
			const t = this.peek();
			if (t.kind === "quoted" && t.text !== t.text.toLowerCase()) throw this.error("unexpected user option");
			if (t.kind === "quoted" && /^\w+$/.test(t.text)) this.tokens[this.pos] = { ...t, kind: "word", text: t.text.toLowerCase() };
			if (this.accept("superuser")) o.superuser = true;
			else if (this.accept("nosuperuser")) o.superuser = false;
			else if (this.accept("createdb")) o.createDb = true;
			else if (this.accept("nocreatedb")) o.createDb = false;
			else if (this.accept("createuser") || this.accept("createrole")) o.createUser = true;
			else if (this.accept("nocreateuser") || this.accept("nocreaterole")) o.createUser = false;
			else if (this.accept("login")) o.login = true;
			else if (this.accept("nologin")) o.login = false;
			else if (this.accept("admin")) o.admin = true;
			else if (this.accept("noadmin")) o.admin = false;
			else if (this.isWord("password") || this.isWord("encrypted")) {
				this.accept("encrypted");
				this.expect("password");
				o.password = this.accept("null") ? null : this.string();
			} else return o;
		}
	}

	createView(t: Token, materialized: boolean, orReplace: boolean): Statement {
		const ifNotExists = this.ifNotExists();
		const name = this.name();
		const columns = this.columnNames();
		const options = this.withOptions();
		this.expect("as");
		const { start } = this.peek();
		const query = this.query();
		const end = this.tokens[this.pos - 1]!.end;
		const emitOnWindowClose = this.emitOnWindowClose();
		return {
			kind: "createView",
			name,
			materialized,
			orReplace,
			ifNotExists,
			columns,
			query,
			queryAt: [start - t.start, end - t.start],
			with: options,
			emitOnWindowClose,
			sql: this.textFrom(t),
		};
	}

	watermarkDef(): WatermarkDef {
		this.expect("for");
		const column = this.ident();
		this.expect("as");
		const start = this.peek();
		const expr = this.expr();
		const def: WatermarkDef = { column, expr, sql: this.textFrom(start) };
		if (this.accept("with", "ttl")) def.withTtl = true;
		return def;
	}

	private collation(): string {
		const name = this.name().join(".");
		// psql compares names with the default collation, which is "C" here.
		if (!["C", "POSIX", "default", "pg_catalog.default"].includes(name))
			throw notSupported(`collation "${name}"`, 'Text is always compared byte by byte, which is the collation "C".');
		return name;
	}

	columnDef(): ColumnDef {
		const t = this.peek();
		const c: ColumnDef = { name: this.isWord("user") ? this.ident() : this.identNonReserved("column name"), at: t.start };
		if (
			!this.isOp(",") &&
			!this.isOp(")") &&
			!this.isWord("as") &&
			!this.isWord("primary") &&
			!this.isWord("not") &&
			!this.isWord("default")
		) {
			c.type = this.dataType();
		}
		for (;;) {
			if (this.accept("collate")) {
				this.collation();
				if (c.type !== undefined && c.type.kind !== "varchar") throw notCollatable(c.type);
			} else if (this.accept("not", "null")) c.notNull = true;
			else if (this.accept("null")) c.notNull = false;
			else if (this.accept("primary", "key")) c.primaryKey = true;
			else if (this.accept("default")) {
				if (this.accept("internal")) {
					this.string();
					continue;
				}
				const start = this.peek();
				c.default = this.expr();
				c.defaultSql = this.textFrom(start);
			} else if (this.accept("generated", "always", "as") || this.accept("as")) {
				const start = this.peek();
				c.generated = this.expr();
				c.generatedSql = this.textFrom(start);
				this.accept("stored");
			} else if (this.isWord("unique")) throw notSupported("UNIQUE columns", "Declare a PRIMARY KEY.");
			else if (this.isWord("check")) throw notSupported("CHECK constraints");
			else if (this.isWord("references")) throw notSupported("foreign keys");
			else return c;
		}
	}

	createTable(t: Token, orReplace: boolean, source: boolean, temporary: boolean): CreateTable {
		const s: CreateTable = {
			kind: "createTable",
			ifNotExists: this.ifNotExists(),
			name: this.name(),
			orReplace,
			source,
			temporary,
			columns: [],
			watermarks: [],
			appendOnly: false,
			versionColumns: [],
			with: {},
			include: [],
			sql: "",
		};
		if (this.acceptOp("(")) {
			while (!this.isOp(")")) {
				if (this.acceptOp("*")) s.wildcard = s.columns.length;
				else if (this.isWord("watermark") && this.isWord("for", 1)) {
					this.pos++;
					s.watermarks.push(this.watermarkDef());
				} else if (this.isWords("primary", "key")) {
					this.pos += 2;
					if (s.primaryKey !== undefined) throw this.error("multiple primary keys are not allowed");
					s.primaryKey = this.columnNames();
				} else if (this.isWord("constraint") || this.isWord("unique") || this.isWord("check") || this.isWord("foreign")) {
					if (this.accept("constraint")) {
						this.ident();
						continue;
					}
					throw notSupported(`${this.peek().text.toUpperCase()} constraints`);
				} else s.columns.push(this.columnDef());
				if (!this.comma()) break;
			}
			this.expectOp(")");
		}
		if (this.accept("append", "only")) s.appendOnly = true;
		if (this.accept("on", "conflict")) {
			if (this.accept("overwrite")) s.onConflict = "overwrite";
			else if (this.accept("ignore") || this.accept("do", "nothing")) s.onConflict = "ignore";
			else {
				this.expect("do", "update");
				if (this.accept("if", "not", "null")) s.onConflict = "doUpdateIfNotNull";
				else if (this.accept("full")) s.onConflict = "overwrite";
				else this.unexpected("IF NOT NULL");
			}
		}
		if (this.accept("with", "version", "column") || this.accept("with", "version", "columns")) {
			this.layout?.tight.add(this.pos);
			s.versionColumns = this.columnNames();
		}
		while (this.accept("include")) s.include.push(this.includeColumn());
		s.with = this.withOptions();
		while (this.accept("include")) s.include.push(this.includeColumn());
		const format = this.formatEncode();
		if (format !== undefined) s.format = format;
		if (this.accept("validate")) {
			const secret = this.accept("secret") ? this.name() : undefined;
			this.expect("as");
			const start = this.peek();
			const expr = this.expr();
			s.validate = { ...(secret === undefined ? {} : { secret }), expr, sql: this.textFrom(start) };
		}
		if (this.accept("as")) s.query = this.query();
		if (this.accept("from")) {
			const from = this.name();
			this.expect("table");
			s.fromSource = { source: from, table: this.string() };
		}
		if (this.accept("engine")) {
			this.expectOp("=");
			s.engine = this.ident();
		}
		s.sql = this.textFrom(t);
		return s;
	}

	includeColumn(): IncludeColumn {
		const c: IncludeColumn = { source: this.ident() };
		if (this.peek().kind === "string") {
			c.inner = this.string();
			if (["varchar", "character", "bytea"].some((w) => this.isWord(w))) c.type = this.dataType();
		}
		if (this.accept("as")) c.alias = this.ident();
		return c;
	}

	createSink(t: Token, replace: boolean): CreateSink {
		const s: CreateSink = {
			kind: "createSink",
			ifNotExists: this.ifNotExists(),
			name: this.name(),
			replace,
			columns: [],
			with: {},
			emitOnWindowClose: false,
			sql: "",
		};
		if (this.accept("into")) {
			s.into = this.name();
			s.columns = this.columnNames();
		}
		if (this.accept("from")) s.from = this.name();
		else {
			this.expect("as");
			s.query = this.query();
		}
		s.emitOnWindowClose = this.emitOnWindowClose();
		s.with = this.withOptions();
		const format = this.formatEncode();
		if (format !== undefined) s.format = format;
		s.sql = this.textFrom(t);
		return s;
	}

	createIndex(t: Token): Statement {
		const ifNotExists = this.ifNotExists();
		const s: Statement = { kind: "createIndex", ifNotExists, table: [], columns: [], include: [], distributedBy: [], with: {}, sql: "" };
		if (!this.isWord("on")) s.name = [this.ident()];
		this.expect("on");
		s.table = this.name();
		if (this.accept("using")) s.method = this.ident();
		this.layout?.tight.add(this.pos);
		s.columns = this.parens(() =>
			this.list((): IndexColumn => {
				const start = this.peek();
				const column = this.orderBy();
				const last = this.tokens[this.pos - 1]!;
				return {
					...column,
					ordered: last.kind === "word" && ["asc", "desc", "first", "last"].includes(last.text),
					sql: this.textFrom(start).replace(/\s+(asc|desc|nulls\s+(first|last))\b/gi, ""),
				};
			}),
		);
		if (this.accept("include")) {
			this.layout?.tight.add(this.pos);
			s.include = this.columnNames();
		}
		if (this.accept("distributed", "by")) this.layout?.tight.add(this.pos);
		if (this.isOp("(")) s.distributedBy = this.parens(() => this.list(() => this.expr()));
		s.with = this.withOptions();
		s.sql = this.textFrom(t);
		return s;
	}

	createFunction(t: Token, orReplace: boolean, aggregate: boolean): CreateFunction {
		const s: CreateFunction = {
			kind: "createFunction",
			ifNotExists: this.ifNotExists(),
			name: this.name(),
			orReplace,
			args: [],
			aggregate,
			alwaysNullOnNull: false,
			with: {},
			sql: "",
		};
		this.expectOp("(");
		while (!this.isOp(")")) {
			this.accept("in");
			// A type name alone is a type. Two words are a name and a type.
			const named = this.attempt(() => {
				const type = this.dataType();
				if (!this.isOp(",") && !this.isOp(")") && !this.isWord("default") && !this.isOp("=")) this.unexpected(",");
				return type;
			});
			const arg: CreateFunction["args"][number] = named === undefined ? { name: this.ident(), type: this.dataType() } : { type: named };
			if (this.accept("default") || this.acceptOp("=")) arg.default = this.expr();
			s.args.push(arg);
			if (!this.acceptOp(",")) break;
		}
		this.expectOp(")");
		if (this.accept("returns")) {
			if (this.accept("table")) {
				s.returnsTable = this.parens(() => this.list(() => ({ name: this.ident(), type: this.dataType() })));
			} else s.returns = this.dataType();
		}
		for (;;) {
			if (this.accept("language")) s.language = this.peek().kind === "string" ? this.string().toLowerCase() : this.ident();
			else if (this.accept("runtime")) this.ident();
			else if (this.accept("immutable") || this.accept("stable") || this.accept("volatile") || this.accept("async") || this.accept("sync"))
				continue;
			else if (this.accept("returns", "null", "on", "null", "input") || this.accept("strict")) s.alwaysNullOnNull = true;
			else if (this.accept("called", "on", "null", "input")) continue;
			else if (this.accept("return")) {
				const from = this.peek();
				this.expr();
				s.body = `SELECT ${this.textFrom(from)}`;
			} else if (this.accept("as")) s.body = this.peek().kind === "string" ? this.string() : this.ident();
			else if (this.accept("using")) {
				if (this.accept("link")) s.link = this.string();
				else {
					this.expect("base64");
					s.body = this.string();
				}
			} else if (this.isWord("with")) s.with = this.withOptions();
			else break;
		}
		s.sql = this.textFrom(t);
		return s;
	}

	objectKind(): ObjectKind {
		for (const [list, kind] of OBJECT_KINDS) if (this.accept(...list)) return kind;
		return this.unexpected("an object type");
	}

	drop(): Statement {
		this.expect("drop");
		const object = this.objectKind();
		const ifExists = this.ifExists();
		const names = this.list(() => this.name());
		const s: Statement = { kind: "drop", object, ifExists, names, cascade: false };
		if ((object === "function" || object === "aggregate") && this.isOp("(")) s.args = this.argTypes();
		if (this.accept("cascade")) s.cascade = true;
		else this.accept("restrict");
		return s;
	}

	private argTypes(): DataType[] {
		this.expectOp("(");
		const types = this.isOp(")")
			? []
			: this.list(() => {
					const type = this.attempt(() => {
						const found = this.dataType();
						if (!this.isOp(",") && !this.isOp(")")) this.unexpected(")");
						return found;
					});
					if (type !== undefined) return type;
					this.ident();
					return this.dataType();
				});
		this.expectOp(")");
		return types;
	}

	/** `ALL [PRIVILEGES]` or a list of actions. */
	private actions(): PrivilegeAction[] | "all" {
		if (this.accept("all")) {
			this.accept("privileges");
			return "all";
		}
		return this.list(() => {
			const action = ACTIONS.find((a) => this.accept(a));
			if (action === undefined) return this.unexpected("a privilege keyword");
			if (this.isOp("(")) throw notSupported("privileges on columns");
			return action;
		});
	}

	/** Kinds of objects in the plural. */
	private plural(): ObjectKind {
		for (const [words, kind] of OBJECT_KINDS) {
			const last = words.at(-1)!;
			if (this.accept(...words.slice(0, -1), last === "index" ? "indexes" : `${last}s`)) return kind;
		}
		return this.unexpected("a kind of object");
	}

	private privileges(): Statement {
		const grant = this.next().text === "grant";
		let option = !grant && this.accept("grant", "option", "for");
		const actions = this.actions();
		this.expect("on");
		const names: Name[] = [];
		const args: (DataType[] | undefined)[] = [];
		let object: ObjectKind = "table";
		let schemas: Name[] | undefined;
		if (this.accept("all")) {
			object = this.plural();
			this.expect("in", "schema");
			schemas = this.list(() => this.name());
		} else {
			for (const [words, kind] of OBJECT_KINDS) {
				if (!this.accept(...words)) continue;
				object = kind;
				break;
			}
			this.list(() => {
				names.push(this.name());
				args.push(object === "function" && this.isOp("(") ? this.argTypes() : undefined);
			});
		}
		this.expect(grant ? "to" : "from");
		const users = this.list(() => this.ident());
		if (grant && this.accept("with", "grant", "option")) option = true;
		const by = this.accept("granted", "by") ? { by: this.ident() } : {};
		if (!grant && !this.accept("cascade")) this.accept("restrict");
		return { kind: "privileges", grant, actions, object, names, args, users, option, ...by, ...(schemas === undefined ? {} : { schemas }) };
	}

	private defaultPrivileges(): Statement {
		const owners = this.accept("for", "user") || this.accept("for", "role") ? { owners: this.list(() => this.ident()) } : {};
		const schemas = this.accept("in", "schema") ? { schemas: this.list(() => this.name()) } : {};
		const grant = this.accept("grant");
		if (!grant) this.expect("revoke");
		let option = !grant && this.accept("grant", "option", "for");
		const actions = this.actions();
		this.expect("on");
		const object = this.plural();
		this.expect(grant ? "to" : "from");
		const users = this.list(() => this.ident());
		if (grant && this.accept("with", "grant", "option")) option = true;
		if (!grant && !this.accept("cascade")) this.accept("restrict");
		return { kind: "defaultPrivileges", grant, actions, object, users, option, ...owners, ...schemas };
	}

	alter(): Statement {
		this.expect("alter");
		if (this.accept("system")) {
			this.expect("set");
			const name = this.variableName();
			if (!this.acceptOp("=")) this.expect("to");
			const value = this.accept("default") ? null : String(this.optionValue());
			return { kind: "alterSystem", name, value };
		}
		if (this.accept("default", "privileges")) {
			return this.defaultPrivileges();
		}
		if (this.accept("fragment") || this.accept("compaction")) {
			while (this.peek().kind !== "eof" && !this.isOp(";")) this.pos++;
			return { kind: "noop", tag: "ALTER_FRAGMENT" };
		}
		const object = this.objectKind();
		const ifExists = this.ifExists();
		const name = this.name();
		if (object === "user") {
			if (this.accept("rename", "to")) return { kind: "alterUser", name: name[0]!, options: {}, rename: this.ident() };
			return { kind: "alterUser", name: name[0]!, options: this.userOptions() };
		}
		const args = (object === "function" || object === "aggregate") && this.isOp("(") ? this.argTypes() : undefined;
		return { kind: "alter", object, name, ...(args === undefined ? {} : { args }), ifExists, action: this.alterAction(object) };
	}

	alterAction(object: ObjectKind): AlterAction {
		if (object === "materialized view" && this.accept("as")) {
			const start = this.peek();
			return { kind: "query", query: this.query(), sql: this.textFrom(start) };
		}
		if (this.accept("rename")) {
			if (this.accept("to")) return { kind: "rename", to: this.ident() };
			this.accept("column");
			const from = this.ident();
			this.expect("to");
			return { kind: "renameColumn", from, to: this.ident() };
		}
		if (this.accept("add")) {
			this.accept("column");
			const ifNotExists = this.ifNotExists();
			return { kind: "addColumn", column: this.columnDef(), ifNotExists };
		}
		if (this.isWord("format")) {
			const start = this.peek();
			const format = this.formatEncode()!;
			return { kind: "format", format, sql: this.textFrom(start) };
		}
		if (this.accept("drop")) {
			if (this.isWord("connector") && (this.peek(1).kind === "eof" || this.isOp(";", 1)) && this.accept("connector"))
				return { kind: "dropConnector" };
			this.accept("column");
			const ifExists = this.ifExists();
			const name = this.ident();
			const cascade = this.accept("cascade");
			if (!cascade) this.accept("restrict");
			return { kind: "dropColumn", name, ifExists, cascade };
		}
		if (this.accept("alter")) {
			if (this.accept("watermark")) return { kind: "watermark", def: this.watermarkDef() };
			this.accept("column");
			const name = this.ident();
			if (this.accept("set", "data", "type") || this.accept("type")) {
				const type = this.dataType();
				if (this.accept("using")) throw notSupported("ALTER COLUMN TYPE ... USING");
				return { kind: "alterColumn", name, change: "type", type };
			}
			if (this.accept("set", "default")) {
				const start = this.peek();
				const expr = this.expr();
				return { kind: "alterColumn", name, change: "setDefault", expr, exprSql: this.textFrom(start) };
			}
			if (this.accept("drop", "default")) return { kind: "alterColumn", name, change: "dropDefault" };
			if (this.accept("set", "not", "null")) return { kind: "alterColumn", name, change: "setNotNull" };
			this.expect("drop", "not", "null");
			return { kind: "alterColumn", name, change: "dropNotNull" };
		}
		if (this.accept("swap", "with")) return { kind: "swap", with: this.name() };
		if (this.accept("owner", "to")) return { kind: "owner", to: this.ident() };
		if (this.accept("refresh", "schema")) return { kind: "refreshSchema" };
		if (object === "secret") {
			const options = this.withOptions();
			this.expect("as");
			return { kind: "secret", options, value: this.string() };
		}
		if (this.accept("as")) {
			const start = this.peek();
			const query = this.query();
			return { kind: "asQuery", query, sql: this.textFrom(start) };
		}
		if (this.accept("connector")) {
			this.accept("with");
			return { kind: "connector", options: this.options() };
		}
		if (this.accept("reset")) {
			this.accept("config");
			if (this.isOp("(")) return { kind: "reset", names: Object.keys(this.options()) };
			const names = [this.ident()];
			this.accept("deferred");
			return { kind: "reset", names };
		}
		if (this.accept("set")) {
			if (this.accept("schema")) return { kind: "setSchema", schema: this.ident() };
			this.accept("config");
			if (this.isOp("(")) return { kind: "set", options: this.options() };
			const name = this.variableName();
			if (!this.acceptOp("=")) this.accept("to");
			const start = this.peek();
			let end = start.end;
			for (;;) {
				const t = this.peek();
				if (t.kind === "eof" || this.isOp(";")) break;
				if (this.accept("deferred")) continue;
				this.pos++;
				end = t.end;
			}
			return { kind: "setParameter", name, value: this.sql.slice(start.start, end) };
		}
		return this.unexpected("an ALTER action");
	}

	/** A session variable name, which may contain dots. */
	variableName(): string {
		if (this.accept("time", "zone")) return "timezone";
		return this.name().join(".");
	}

	set(): Statement {
		this.expect("set");
		if (this.accept("transaction") || this.accept("session", "characteristics")) {
			while (this.peek().kind !== "eof" && !this.isOp(";")) this.pos++;
			return { kind: "noop", tag: "SET" };
		}
		let local = false;
		if (this.accept("local")) local = true;
		else if (this.isWord("session") && !this.isOp("=", 1) && !this.isWord("to", 1)) this.pos++;
		const zone = this.isWords("time", "zone");
		const name = this.variableName();
		if (!this.acceptOp("=") && !this.accept("to") && !zone) this.unexpected("= or TO after the variable name");
		if (this.accept("default")) return { kind: "setVariable", name, value: null, local };
		if (zone && this.peek().text === "local" && this.accept("local"))
			return { kind: "setVariable", name, value: Intl.DateTimeFormat().resolvedOptions().timeZone, local };
		if (zone && this.accept("interval")) {
			if (this.string() !== "+00:00") throw this.error('expected variable: only support "+00:00"');
			this.expect("hour", "to", "minute");
			return { kind: "setVariable", name, value: "UTC", local };
		}
		const values = this.list(() => {
			const negative = this.acceptOp("-");
			const v = this.next();
			if (v.kind === "eof" || v.kind === "op") {
				this.pos--;
				this.unexpected("a value");
			}
			return (negative ? "-" : "") + v.text;
		});
		return { kind: "setVariable", name, value: values.join(", "), local };
	}

	show(): Statement {
		this.expect("show");
		const start = this.pos;
		const filter = (s: Extract<Statement, { kind: "show" }>): Statement => {
			if (this.accept("like")) s.like = this.string();
			else if (this.accept("where")) s.where = this.expr();
			return s;
		};
		const inSchema = () => (this.accept("from") || this.accept("in") ? { schema: this.ident() } : {});
		if (this.accept("create")) {
			const object = this.objectKind();
			return { kind: "showCreate", object, name: this.name() };
		}
		if (this.accept("columns", "from")) return filter({ kind: "show", target: { what: "columns", name: this.name() } });
		if (this.accept("indexes", "from")) return filter({ kind: "show", target: { what: "indexes from", name: this.name() } });
		if (this.accept("materialized", "views")) return filter({ kind: "show", target: { what: "materialized views", ...inSchema() } });
		if (this.accept("internal", "tables")) return filter({ kind: "show", target: { what: "internal tables", ...inSchema() } });
		if (this.accept("subscription", "cursors")) return filter({ kind: "show", target: { what: "subscription cursors" } });
		if (this.accept("cluster")) return { kind: "show", target: { what: "clusters" } };
		for (const what of ["tables", "sources", "sinks", "views", "functions", "connections", "secrets", "subscriptions"] as const) {
			if (this.accept(what)) return filter({ kind: "show", target: { what, ...inSchema() } });
		}
		for (const what of ["schemas", "databases", "users", "jobs", "processlist", "cursors"] as const) {
			if (this.accept(what)) return filter({ kind: "show", target: { what } });
		}
		this.pos = start;
		if (this.accept("transaction", "isolation", "level")) return { kind: "showVariable", name: "transaction_isolation" };
		if (this.accept("all")) return { kind: "showVariable", name: "all" };
		this.accept("parameters");
		if (this.pos !== start) return { kind: "showVariable", name: "parameters" };
		return { kind: "showVariable", name: this.variableName() };
	}

	explain(): Statement {
		this.expect("explain");
		const options: Record<string, string> = {};
		const analyze = this.accept("analyze");
		if (this.accept("verbose")) options.verbose = "true";
		if (this.isOp("(") && !this.isWord("select", 1) && !this.isWord("with", 1) && !this.isOp("(", 1)) {
			this.pos++;
			do {
				if (!EXPLAIN_OPTIONS.has(this.peek().text))
					this.unexpected("one of VERBOSE or TRACE or TYPE or LOGICAL or PHYSICAL or DISTSQL or FORMAT or DURATION_SECS or BACKFILL");
				const k = this.ident();
				const t = this.peek();
				if (this.isOp(",") || this.isOp(")")) options[k] = "true";
				else {
					this.pos++;
					options[k] = t.text;
				}
			} while (this.acceptOp(","));
			this.expectOp(")");
		}
		if (analyze) {
			const kind = this.accept("materialized", "view")
				? "materialized view"
				: this.isWord("table") || this.isWord("sink") || this.isWord("index")
					? (this.ident() as "table" | "sink" | "index")
					: null;
			if (kind !== null) return { kind: "explainJob", job: kind, name: this.name(), options };
		}
		return { kind: "explain", statement: this.statement(), options, analyze };
	}

	declareCursor(): Statement {
		this.expect("declare");
		const name = this.identNonReserved();
		this.accept("binary");
		this.accept("no", "scroll");
		if (this.accept("subscription")) {
			this.expect("cursor", "for");
			const s: Statement = { kind: "declareCursor", name, subscription: this.name() };
			if (this.accept("since")) {
				if (this.accept("now") || this.accept("proctime")) {
					this.parens(() => undefined);
					s.since = { kind: "now" };
				} else if (this.accept("begin")) {
					this.parens(() => undefined);
					s.since = { kind: "begin" };
				} else s.since = { kind: "at", ms: this.integer() };
			} else if (this.accept("full")) s.since = { kind: "full" };
			return s;
		}
		this.expect("cursor");
		if (this.accept("with") || this.accept("without")) this.expect("hold");
		this.expect("for");
		return { kind: "declareCursor", name, query: this.query() };
	}

	fetch(): Statement {
		this.expect("fetch");
		let count = 1;
		if (this.accept("next")) count = 1;
		else if (this.peek().kind === "number") count = this.integer();
		else if (this.accept("all")) count = Number.MAX_SAFE_INTEGER;
		if (!this.accept("from")) this.accept("in");
		const s: Statement = { kind: "fetch", name: this.name().at(-1)!, count };
		const w = this.withOptions();
		if (typeof w.timeout === "string") {
			const m = /^\s*(\d+)\s*(ms|s|m)?\s*$/.exec(w.timeout);
			if (m === null) throw this.error(`invalid timeout ${w.timeout}`);
			s.timeoutMs = Number(m[1]) * (m[2] === "ms" ? 1 : m[2] === "m" ? 60_000 : 1000);
		}
		return s;
	}

	comment(): Statement {
		this.expect("comment", "on");
		const object = this.accept("column") ? "column" : "table";
		if (object === "table") this.expect("table");
		const name = this.name();
		this.expect("is");
		return { kind: "comment", object: object as "table", name, comment: this.accept("null") ? null : this.string() };
	}

	copy(): Statement {
		this.expect("copy");
		if (this.isOp("(")) {
			const query = this.parens(() => this.query());
			this.expect("to", "stdout");
			return { kind: "copyTo", query, options: this.copyOptions() };
		}
		const table = this.name();
		const columns = this.columnNames();
		if (this.accept("to")) {
			this.expect("stdout");
			const items: SelectItem[] =
				columns.length === 0
					? [{ kind: "star", except: [], at: 0 }]
					: columns.map((c) => ({ kind: "expr", expr: { kind: "column", path: [c], at: 0 } }));
			const body: Select = { kind: "select", items, from: [{ kind: "table", name: table, at: 0 }], groupBy: [], windows: [] };
			return { kind: "copyTo", query: { with: [], recursive: false, body, orderBy: [] }, options: this.copyOptions() };
		}
		this.expect("from", "stdin");
		return { kind: "copyFrom", table, columns, options: this.copyOptions() };
	}

	copyOptions(): Record<string, string> {
		const out: Record<string, string> = {};
		this.accept("with");
		if (this.acceptOp("(")) {
			do {
				const k = this.ident();
				if (this.isOp(",") || this.isOp(")")) out[k] = "true";
				else out[k] = this.next().text;
			} while (this.acceptOp(","));
			this.expectOp(")");
		}
		if (this.accept("csv")) out.format = "csv";
		if (this.accept("header")) out.header = "true";
		return out;
	}
}

/** Parses one statement, and tells how its tokens were read. */
export function parseWithLayout(sql: string): { statement: Statement; layout: Layout } {
	const p = new Parser(sql);
	const layout = new Layout(p.tokens);
	p.layout = layout;
	const [statement] = p.statements();
	if (statement === undefined) throw p.error("expected a statement");
	return { statement, layout };
}

/** Parses text with statements that are separated by semicolons. */
export function parseSql(sql: string): Statement[] {
	try {
		return new Parser(sql).statements();
	} catch (error) {
		throw notTooDeep(error);
	}
}

/** Parses the name of a type. */
export function parseType(sql: string): DataType {
	const p = new Parser(sql);
	const type = p.dataType();
	if (p.peek().kind !== "eof") p.unexpected("end of type");
	return type;
}

/** Parses one expression, such as the default of a column. */
export function parseExpr(sql: string): Expr {
	const p = new Parser(sql);
	const e = p.expr();
	if (p.peek().kind !== "eof") p.unexpected("end of expression");
	return e;
}
