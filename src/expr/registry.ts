import { bindError, RisingWaveError, SqlState } from "../errors.ts";
import { DataType, typeByName } from "../types/data-type.ts";
import type { Value } from "../types/value.ts";
import { Context, canCast } from "./cast.ts";
import type { BoundExpr, Evaluator } from "./expr.ts";

/** A parameter type: an exact type, or a family that keeps the type of the argument. */
export type SigType = DataType | "any" | "anyarray" | "anymap" | "struct" | "vector";

/** What a function can specialize itself for. */
export interface CallInfo {
	readonly types: readonly DataType[];
	readonly ret: DataType;
	readonly zone: string;
	/** Arguments that are literals, by position. */
	readonly constants: readonly (Value | undefined)[];
	readonly args: readonly BoundExpr[];
	/** Turns an evaluation error into NULL when the plan runs as a stream. */
	readonly fail: ((error: unknown) => null) | null;
}

// biome-ignore lint/suspicious/noExplicitAny: a function body states the types of its own arguments
export type Impl = (...args: any[]) => Value;

export interface ScalarFunction {
	readonly name: string;
	readonly params: readonly SigType[];
	/** The last parameter can repeat, or be absent. */
	readonly variadic: boolean;
	readonly ret: SigType | ((args: readonly DataType[]) => DataType);
	/** False when the function wants to see NULL arguments. */
	readonly strict: boolean;
	readonly impl?: Impl;
	/** Builds the body for one call. */
	readonly make?: (call: CallInfo) => Impl;
	/** Takes over evaluation, for functions that do not evaluate every argument. */
	readonly build?: (args: readonly Evaluator[], call: CallInfo) => Evaluator;
	/** Gives a different result on every call. */
	readonly volatile?: boolean;
	/** Written by a user. Nothing says that it gives the same result again. */
	readonly external?: boolean;
	/** Can raise an error for some arguments. */
	readonly fallible: boolean;
}

export interface FunctionOptions {
	strict?: boolean;
	make?: ScalarFunction["make"];
	build?: ScalarFunction["build"];
	volatile?: boolean;
	/** Marks a function that never raises an error. */
	safe?: boolean;
	ret?: (args: readonly DataType[]) => DataType;
}

const REGISTRY = new Map<string, ScalarFunction[]>();

export function parseSigType(text: string): SigType {
	const t = text.trim();
	if (t === "any" || t === "anyarray" || t === "anymap" || t === "struct" || t === "vector") return t;
	if (t.endsWith("[]")) return DataType.list(parseSigType(t.slice(0, -2)) as DataType);
	const type = t === "int256" ? DataType.int256 : typeByName(t);
	if (type === undefined) throw new Error(`unknown type ${t} in a signature`);
	return type;
}

const FAMILIES: Record<string, string[]> = {
	"*int": ["int2", "int4", "int8"],
	"*float": ["float4", "float8"],
	"*number": ["int2", "int4", "int8", "decimal", "float4", "float8"],
};

/**
 * Registers a function from a signature like `lpad(varchar, int4) -> varchar`.
 * `*int`, `*float` and `*number` register one version per member; `auto` as the
 * return type is the type of the first argument.
 */
export function define(signature: string, impl: Impl | null, options: FunctionOptions = {}): void {
	const m = /^(\w+)\((.*)\)\s*->\s*(.+)$/.exec(signature);
	if (m === null) throw new Error(`bad signature ${signature}`);
	const [, name, paramText, retText] = m as unknown as [string, string, string, string];
	let params = paramText.trim() === "" ? [] : paramText.split(",").map((p) => p.trim());
	const variadic = params.at(-1) === "...";
	if (variadic) params = params.slice(0, -1);
	const family = params.find((p) => p.startsWith("*"));
	if (family !== undefined) {
		for (const member of FAMILIES[family]!) {
			const list = params.map((p) => (p === family ? member : p)).join(", ");
			define(`${name}(${list}${variadic ? ", ..." : ""}) -> ${retText === "auto" ? member : retText}`, impl, options);
		}
		return;
	}
	const types = params.map(parseSigType);
	const fn: ScalarFunction = {
		name,
		params: types,
		variadic,
		ret: options.ret ?? (retText === "auto" ? types[0]! : parseSigType(retText)),
		strict: options.strict ?? true,
		fallible: options.safe !== true,
		...(impl === null ? {} : { impl }),
		...(options.make ? { make: options.make } : {}),
		...(options.build ? { build: options.build } : {}),
		...(options.volatile ? { volatile: true } : {}),
	};
	const list = REGISTRY.get(name);
	if (list === undefined) REGISTRY.set(name, [fn]);
	else list.push(fn);
}

/** Makes another name for every version of a function. */
export function alias(name: string, ...others: string[]): void {
	for (const other of others) REGISTRY.set(other, REGISTRY.get(name)!);
}

export function functionsNamed(name: string): readonly ScalarFunction[] {
	return REGISTRY.get(name) ?? [];
}

export function functionNames(): IterableIterator<string> {
	return REGISTRY.keys();
}

/** The one version of a function that has no overloads. */
export function theFunction(name: string): ScalarFunction {
	const list = REGISTRY.get(name);
	if (list === undefined || list.length !== 1) throw new Error(`function ${name} has ${list?.length ?? 0} versions`);
	return list[0]!;
}

function matches(formal: SigType, actual: DataType): boolean {
	switch (formal) {
		case "any":
			return true;
		case "anyarray":
			return actual.kind === "list";
		case "anymap":
			return actual.kind === "map";
		case "struct":
			return actual.kind === "struct";
		case "vector":
			return actual.kind === "vector";
		default:
			return formal.equals(actual);
	}
}

const PREFERRED = new Set(["float8", "boolean", "varchar", "timestamptz", "interval"]);
const isPreferred = (t: SigType) => typeof t !== "string" && PREFERRED.has(t.kind);

const same = (a: SigType, b: SigType) => (typeof a === "string" || typeof b === "string" ? a === b : a.equals(b));

function implicitOk(from: SigType, to: SigType, orEqual: boolean): boolean {
	if (typeof to === "string" || typeof from === "string") return orEqual && same(from, to);
	if (from.equals(to)) return orEqual;
	return canCast(from, to, Context.Implicit);
}

interface Candidate {
	readonly params: readonly SigType[];
}

function topMatches<T extends Candidate>(candidates: readonly T[], actuals: readonly (DataType | null)[]): T[] {
	let exact = 0;
	let preferred = 0;
	let best: T[] = [];
	next: for (const c of candidates) {
		let e = 0;
		let p = 0;
		for (const [i, actual] of actuals.entries()) {
			if (actual === null) continue;
			const formal = c.params[i]!;
			if (matches(formal, actual)) e++;
			else if (!implicitOk(actual, formal, false)) continue next;
			if (isPreferred(formal)) p++;
		}
		if (e > exact || (e === exact && p > preferred)) {
			exact = e;
			preferred = p;
			best = [];
		}
		if (e === exact && p === preferred) best.push(c);
	}
	return best;
}

function narrowCategory<T extends Candidate>(candidates: T[], actuals: readonly (DataType | null)[]): T[] {
	const categories: (SigType | null)[] = [];
	for (const [i, actual] of actuals.entries()) {
		if (actual !== null) {
			categories.push(null);
			continue;
		}
		let category: SigType | undefined = candidates[0]!.params[i]!;
		for (const c of candidates.slice(1)) {
			const formal = c.params[i]!;
			if (same(formal, DataType.varchar) || (category !== undefined && same(category, DataType.varchar))) {
				category = DataType.varchar;
				break;
			}
			if (category === undefined) continue;
			if (implicitOk(formal, category, true)) continue;
			category = implicitOk(category, formal, false) ? formal : undefined;
		}
		if (category === undefined) return candidates;
		categories.push(category);
	}
	const kept = candidates.filter((c) =>
		c.params.every((formal, i) => {
			const selected = categories[i];
			if (selected === null || selected === undefined) return true;
			return same(formal, selected) || (!isPreferred(selected) && implicitOk(formal, selected, false));
		}),
	);
	return kept.length === 0 ? candidates : kept;
}

function narrowSameType<T extends Candidate>(candidates: T[], actuals: readonly (DataType | null)[]): T[] {
	let common: DataType | null = null;
	for (const a of actuals) {
		if (a === null) continue;
		if (common !== null && !common.equals(a)) return candidates;
		common = a;
	}
	if (common === null) return candidates;
	const kept = candidates.filter((c) => c.params.every((formal) => matches(formal, common) || implicitOk(common, formal, true)));
	return kept.length === 0 ? candidates : kept;
}

/**
 * Picks the version of a function for some argument types, with the rules of PostgreSQL.
 * An untyped argument is `null`.
 */
export function resolveOverload<T extends Candidate>(label: string, candidates: readonly T[], actuals: readonly (DataType | null)[]): T {
	const show = () => `${label}(${actuals.map((a) => (a === null ? "unknown" : a.toString())).join(", ")})`;
	const fitting = candidates.filter((c) => c.params.length === actuals.length);
	if (actuals.length === 2 && (actuals[0] === null) !== (actuals[1] === null)) {
		const t = (actuals[0] ?? actuals[1])!;
		const exact = fitting.find((c) => matches(c.params[0]!, t) && matches(c.params[1]!, t));
		if (exact !== undefined) return exact;
	}
	let best = topMatches(fitting, actuals);
	if (best.length === 0) {
		throw new RisingWaveError(SqlState.UndefinedFunction, `function ${show()} does not exist`);
	}
	if (best.length > 1) best = narrowCategory(best, actuals);
	if (best.length > 1) best = narrowSameType(best, actuals);
	if (best.length > 1) {
		throw bindError(
			`function ${show()} is not unique`,
			"Could not choose a best candidate function. You might need to add explicit type casts.",
		);
	}
	const [found] = best as [T];
	for (const [i, a] of actuals.entries()) {
		const formal = found.params[i];
		if (a === null && (formal === "anyarray" || formal === "anymap"))
			throw bindError(`Cannot implicitly cast 'null:Varchar' to polymorphic type ${formal === "anyarray" ? "AnyArray" : "AnyMap"}`);
	}
	return found;
}

export function returnTypeOf(fn: ScalarFunction, types: readonly DataType[]): DataType {
	if (typeof fn.ret === "function") return fn.ret(types);
	if (typeof fn.ret !== "string") return fn.ret;
	throw new Error(`function ${fn.name} needs a return type rule`);
}
