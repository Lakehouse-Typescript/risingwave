import type { Catalog, NameContext } from "../catalog/catalog.ts";
import type { CatalogObject, RelationObject } from "../catalog/objects.ts";
import type { Name, Query, Statement, TableAlias } from "../sql/ast.ts";
import { type Token, tokenize } from "../sql/lexer.ts";
import { parseSql } from "../sql/parser.ts";
import { quoteIdent } from "../types/data-type.ts";

/** A place in SQL text that names a table. */
interface Reference {
	readonly name: Name;
	/** Character offset of the name. */
	readonly at: number;
	/** Name under which other parts of the query know the table. Null where there is none. */
	readonly alias: string | null;
	/** Where an alias goes that keeps the old name in use. Null when there is one, or when it is not needed. */
	readonly aliasAt: number | null;
}

const WINDOW_FUNCTIONS = new Set(["tumble", "hop", "gap_fill", "watermark"]);
const BEFORE_NAME = new Set([
	"create",
	"or",
	"replace",
	"materialized",
	"view",
	"table",
	"source",
	"sink",
	"index",
	"subscription",
	"temporary",
	"temp",
	"if",
	"not",
	"exists",
	"append",
	"only",
]);

/** Position after a name that starts at a token. */
function endOfName(tokens: readonly Token[], start: number, parts: number): number {
	return tokens[start + 2 * (parts - 1)]!.end;
}

/** Position after the parenthesis that closes the next one that opens. */
function endOfCall(tokens: readonly Token[], start: number): number {
	let depth = 0;
	for (let i = start; i < tokens.length; i++) {
		const t = tokens[i]!;
		if (t.kind !== "op") continue;
		if (t.text === "(") depth++;
		else if (t.text === ")" && --depth === 0) return t.end;
	}
	return tokens.at(-1)!.end;
}

/** Finds the tables that a query names. */
function references(query: Query, tokens: readonly Token[]): Reference[] {
	const out: Reference[] = [];
	const starts = new Map(tokens.map((t, i) => [t.start, i]));
	const visit = (node: unknown, ctes: ReadonlySet<string>): void => {
		if (Array.isArray(node)) {
			for (const x of node) visit(x, ctes);
			return;
		}
		if (typeof node !== "object" || node === null) return;
		const n = node as Record<string, unknown> & { kind?: string };
		let known = ctes;
		if (Array.isArray(n.with) && Array.isArray(n.orderBy) && n.body !== undefined)
			known = new Set([...ctes, ...(n.with as { name: string }[]).map((c) => c.name)]);
		if (Array.isArray(n.changelogOf)) {
			// The name comes after `AS changelog FROM`, which the tree does not tell the place of.
			const name = n.changelogOf as Name;
			for (const [i, t] of tokens.entries()) {
				if (t.text !== "changelog" || tokens[i + 1]?.text !== "from") continue;
				if (name.every((part, k) => tokens[i + 2 + 2 * k]?.text === part))
					out.push({ name, at: tokens[i + 2]!.start, alias: null, aliasAt: null });
			}
			return;
		}
		const alias = n.alias as TableAlias | undefined;
		if (n.kind === "table" && Array.isArray(n.name) && typeof n.at === "number") {
			const name = n.name as Name;
			if (name.length > 1 || !known.has(name[0]!)) {
				out.push({
					name,
					at: n.at,
					alias: alias?.name ?? null,
					aliasAt: alias === undefined ? endOfName(tokens, starts.get(n.at)!, name.length) : null,
				});
			}
			return;
		}
		if (n.kind === "function" && typeof n.call === "object") {
			const call = n.call as { name: Name; args: { kind: string; path: Name; at: number }[]; at: number };
			const [arg] = call.args;
			if (WINDOW_FUNCTIONS.has(call.name.at(-1)!) && arg?.kind === "column" && !(arg.path.length === 1 && known.has(arg.path[0]!))) {
				out.push({
					name: arg.path,
					at: arg.at,
					alias: alias?.name ?? null,
					aliasAt: alias === undefined ? endOfCall(tokens, starts.get(call.at)!) : null,
				});
			}
		}
		for (const v of Object.values(n)) if (typeof v === "object") visit(v, known);
	};
	visit(query, new Set());
	return out;
}

/** The name after a keyword at the top level of a statement. */
function after(tokens: readonly Token[], keyword: string, name: Name): Reference[] {
	const i = tokens.findIndex((t) => t.kind === "word" && t.text === keyword);
	return i === -1 ? [] : [{ name, at: tokens[i + 1]!.start, alias: null, aliasAt: null }];
}

/** The query in the statement that made an object. */
export function queryOf(sql: string): Query | undefined {
	const [s] = parseSql(sql) as [Statement];
	if (s.kind === "createView") return s.query;
	return s.kind === "createSink" ? (s.query ?? readAll(s.from!)) : undefined;
}

/** `SELECT * FROM name`. */
export function readAll(name: Name): Query {
	return {
		recursive: false,
		with: [],
		orderBy: [],
		body: {
			kind: "select",
			items: [{ kind: "star", except: [], at: 0 }],
			from: [{ kind: "table", name, at: 0 }],
			groupBy: [],
			windows: [],
		},
	};
}

/** Changes names in the catalog, and in the SQL text of the objects that use them. */
export class Renamer {
	private readonly catalog: Catalog;

	constructor(catalog: Catalog) {
		this.catalog = catalog;
	}

	relation(o: RelationObject, name: string): void {
		this.apply(o, o.schema, name);
	}

	/** Moves an object to another schema. */
	qualify(o: RelationObject, schema: string): void {
		this.apply(o, schema, o.name);
	}

	private apply(o: RelationObject, schema: string, name: string): void {
		const users = this.catalog.dependents(o.id).flatMap((d) => {
			const edits = this.edits(d, o, schema, name);
			return edits.length === 0 ? [] : [{ id: d.id, sql: applyEdits(d.sql, edits) }];
		});
		const old = this.catalog.object(o.id);
		this.catalog.replace({ ...old, schema, name, sql: renameOwn(old.sql, old.name, name) } as CatalogObject);
		for (const { id, sql } of users) {
			const d = this.catalog.object(id);
			const query = "query" in d ? queryOf(sql) : undefined;
			this.catalog.replace({ ...d, sql, ...(query === undefined ? {} : { query }) } as CatalogObject);
		}
	}

	private edits(user: CatalogObject, target: RelationObject, schema: string, name: string): { from: number; to: number; text: string }[] {
		const tokens = tokenize(user.sql);
		const [s] = parseSql(user.sql) as [Statement];
		const ctx: NameContext = {
			database: user.database,
			searchPath: "searchPath" in user ? user.searchPath : ["$user", "public"],
			user: user.owner,
		};
		const all: Reference[] = [];
		if (s.kind === "createView") all.push(...references(s.query, tokens));
		else if (s.kind === "createSink") {
			if (s.into !== undefined) all.push(...after(tokens, "into", s.into));
			if (s.query !== undefined) all.push(...references(s.query, tokens));
			else all.push(...after(tokens, "from", s.from!));
		} else if (s.kind === "createIndex") all.push(...after(tokens, "on", s.table));
		else if (s.kind === "createSubscription") all.push(...after(tokens, "from", s.from));
		return all.flatMap((r) => {
			if (this.catalog.findRelation(r.name, ctx)?.id !== target.id) return [];
			const i = tokens.findIndex((t) => t.start === r.at);
			const qualified = r.name.length > 1 || schema !== target.schema;
			const text = qualified ? `${quoteIdent(schema)}.${quoteIdent(name)}` : quoteIdent(name);
			const edit = { from: r.at, to: endOfName(tokens, i, r.name.length), text };
			if (r.aliasAt === null || name === r.name.at(-1)) return [edit];
			const alias = ` AS ${quoteIdent(r.name.at(-1)!)}`;
			return r.aliasAt === edit.to ? [{ ...edit, text: text + alias }] : [edit, { from: r.aliasAt, to: r.aliasAt, text: alias }];
		});
	}
}

function applyEdits(sql: string, edits: readonly { from: number; to: number; text: string }[]): string {
	let out = sql;
	for (const e of [...edits].sort((a, b) => b.from - a.from)) out = out.slice(0, e.from) + e.text + out.slice(e.to);
	return out;
}

/** Changes the name in the statement that made an object. */
function renameOwn(sql: string, old: string, name: string): string {
	const tokens = tokenize(sql);
	let i = 0;
	while (
		i < tokens.length &&
		tokens[i]!.kind === "word" &&
		BEFORE_NAME.has(tokens[i]!.text) &&
		!(tokens[i]!.text === old && tokens[i + 1]?.text !== old)
	)
		i++;
	while (tokens[i + 1]?.kind === "op" && tokens[i + 1]!.text === ".") i += 2;
	const t = tokens[i];
	return t === undefined || t.text !== old ? sql : sql.slice(0, t.start) + quoteIdent(name) + sql.slice(t.end);
}
