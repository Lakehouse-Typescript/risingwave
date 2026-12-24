import { bindError, RisingWaveError, SqlState } from "../errors.ts";
import { DataType } from "../types/data-type.ts";
import { opsOf } from "../types/value.ts";
import { type CastContext, Context, canCast, castError } from "./cast.ts";
import { type BoundExpr, type Call, isUntyped, type Lambda, literal, nullOf } from "./expr.ts";
import "./functions/index.ts";
import { functionsNamed, resolveOverload, returnTypeOf, type ScalarFunction } from "./registry.ts";

/** Casts an expression, or fails when the types do not allow it in this context. */
export function castTo(e: BoundExpr, type: DataType, context: CastContext, zone: string): BoundExpr {
	// A cast to a struct type gives the fields its names.
	if (e.type.equals(type) && !isUntyped(e)) return context === Context.Explicit && !e.type.identical(type) ? { ...e, type } : e;
	if (isUntyped(e) && e.kind === "literal") {
		try {
			return literal(type, e.value === null ? null : type.kind === "varchar" ? e.value : opsOf(type).fromText(e.value as string, zone));
		} catch (error) {
			// In a branch that is never taken this does no harm, so it is left for when it runs.
			if (context !== Context.Explicit) throw error;
			return { kind: "cast", type, arg: literal(DataType.varchar, e.value), zone, try: false };
		}
	}
	if (e.kind === "param" && isUntyped(e)) {
		e.inferred.type ??= type;
		return { ...e, type };
	}
	// The fields of ROW(...) and the elements of ARRAY[...] can still be untyped.
	if (e.kind === "call" && e.fn.name === "row" && type.kind === "struct" && type.fields!.length === e.args.length) {
		return { ...e, type, args: e.args.map((a, i) => castTo(a, type.fields![i]!.type, context, zone)) };
	}
	if (e.kind === "call" && e.fn.name === "array" && type.kind === "list") {
		return { ...e, type, args: e.args.map((a) => castTo(a, type.elem!, context, zone)) };
	}
	if (!canCast(e.type, type, context)) throw castError(e.type, type, context);
	if (e.kind === "literal" && e.value === null) return literal(type, null);
	return { kind: "cast", type, arg: e, zone, try: false };
}

const WIDER = ["int2", "int4", "int8", "float4", "float8", "date", "timestamp", "time", "interval"];

/** Gives both sides of a comparison the wider of their types, so that their values can be put in one order. */
export function alike(a: BoundExpr, b: BoundExpr): [BoundExpr, BoundExpr] {
	if (a.type.equals(b.type)) return [a, b];
	const { type } = WIDER.indexOf(a.type.kind) > WIDER.indexOf(b.type.kind) ? a : b;
	return [castTo(a, type, Context.Implicit, "UTC"), castTo(b, type, Context.Implicit, "UTC")];
}

/** False for a string literal that is no value of a type. */
function readable(e: BoundExpr, type: DataType): boolean {
	try {
		castTo(e, type, Context.Implicit, "UTC");
		return true;
	} catch {
		return false;
	}
}

/** Gives a string literal without a type the type VARCHAR. */
export function typed(e: BoundExpr): BoundExpr {
	return isUntyped(e) ? castTo(e, DataType.varchar, Context.Implicit, "UTC") : e;
}

export function commonType(types: readonly DataType[]): DataType {
	let common: DataType | null = null;
	for (const t of types) {
		if (t.kind === "unknown") continue;
		if (common === null || common.equals(t)) common ??= t;
		else if (canCast(common, t, Context.Implicit)) common = t;
		else if (!canCast(t, common, Context.Implicit)) throw bindError(`types ${common} and ${t} cannot be matched`);
	}
	return common ?? DataType.varchar;
}

const implicit = (e: BoundExpr, type: DataType, zone: string) => castTo(e, type, Context.Implicit, zone);

/** Casts expressions to one type, like the branches of CASE. */
function align(list: readonly BoundExpr[], zone: string): BoundExpr[] {
	const type = commonType(list.map((e) => e.type));
	return list.map((e) => implicit(e, type, zone));
}

const COMPARE = new Set([
	"equal",
	"not_equal",
	"less_than",
	"less_than_or_equal",
	"greater_than",
	"greater_than_or_equal",
	"is_distinct_from",
	"is_not_distinct_from",
]);

function arity(label: string, args: readonly BoundExpr[], low: number, high = low): void {
	if (args.length >= low && args.length <= high) return;
	const takes = low === high ? `${low}` : high === Number.POSITIVE_INFINITY ? `at least ${low}` : `${low} to ${high}`;
	throw bindError(`Function \`${label}\` takes ${takes} arguments (${args.length} given)`);
}

/** The type both structs of a comparison are cast to. */
function structTarget(l: BoundExpr | DataType, r: BoundExpr | DataType): DataType {
	const typeOf = (x: BoundExpr | DataType) => (x instanceof DataType ? x : x.type);
	const parts = (x: BoundExpr | DataType): readonly (BoundExpr | DataType)[] =>
		!(x instanceof DataType) && x.kind === "call" && x.fn.name === "row" ? x.args : typeOf(x).fields!.map((f) => f.type);
	const lt = typeOf(l);
	const rt = typeOf(r);
	if (lt.kind === "struct" && rt.kind === "struct") {
		const a = parts(l);
		const b = parts(r);
		if (a.length !== b.length) throw bindError("cannot compare rows with a different number of fields");
		return DataType.struct(a.map((x, i) => ({ name: "", type: structTarget(x, b[i]!) })));
	}
	if (lt.kind === "unknown" && rt.kind === "unknown") return DataType.varchar;
	if (rt.kind === "unknown" || lt.equals(rt)) return lt;
	if (lt.kind === "unknown" || canCast(lt, rt, Context.Implicit)) return rt;
	if (canCast(rt, lt, Context.Implicit)) return lt;
	throw bindError(`cannot compare ${lt} and ${rt}`);
}

/** Casts `args[array]` and some elements so that the types fit. Returns null when they cannot. */
function withElements(args: readonly BoundExpr[], array: number, elements: readonly number[], zone: string): BoundExpr[] | null {
	const list = args[array]!;
	if (!isUntyped(list) && list.type.kind !== "list") return null;
	let elem: DataType | null = isUntyped(list) ? null : list.type.elem!;
	for (const i of elements) {
		const t = args[i]!.type;
		if (t.kind === "unknown") continue;
		if (elem === null || (!elem.equals(t) && canCast(elem, t, Context.Implicit))) elem = t;
		else if (!elem.equals(t) && !canCast(t, elem, Context.Implicit)) return null;
	}
	elem ??= DataType.varchar;
	const target = elem;
	return args.map((a, i) =>
		i === array ? implicit(a, DataType.list(target), zone) : elements.includes(i) ? implicit(a, target, zone) : a,
	);
}

interface Resolved {
	readonly args: readonly BoundExpr[];
	readonly type?: DataType;
}

const unnested = (t: DataType): DataType => (t.kind === "list" ? unnested(t.elem!) : t);

/** Argument types of functions that the general overload rules cannot express. */
function special(name: string, label: string, args: readonly BoundExpr[], zone: string): Resolved | null {
	const mapOf = (): DataType => {
		if (args[0]!.type.kind !== "map") throw bindError(`${label} expects a map as its first argument, got ${args[0]!.type}`);
		return args[0]!.type;
	};
	const failed = (message: string): never => {
		throw bindError(message);
	};
	if (COMPARE.has(name)) {
		arity("cmp", args, 2);
		const [l, r] = args as [BoundExpr, BoundExpr];
		if (isUntyped(l) && isUntyped(r)) return { args: [typed(l), typed(r)], type: DataType.boolean };
		if (isUntyped(l)) return { args: [implicit(l, r.type, zone), r], type: DataType.boolean };
		if (isUntyped(r)) return { args: [l, implicit(r, l.type, zone)], type: DataType.boolean };
		if (l.type.kind === "struct" && r.type.kind === "struct") {
			const t = structTarget(l, r);
			return { args: [castTo(l, t, Context.Implicit, zone), castTo(r, t, Context.Implicit, zone)], type: DataType.boolean };
		}
		if (l.type.kind === "list" && r.type.kind === "list") {
			if (!l.type.equals(r.type)) failed(`cannot compare ${l.type} and ${r.type}`);
			return { args, type: DataType.boolean };
		}
		return null;
	}
	switch (name) {
		case "case": {
			const n = args.length;
			const branch = (i: number) => i % 2 === 1 || (n % 2 === 1 && i === n - 1);
			const aligned = align(
				args.filter((_, i) => branch(i)),
				zone,
			);
			let next = 0;
			return { args: args.map((a, i) => (branch(i) ? aligned[next++]! : a)), type: aligned[0]!.type };
		}
		case "and":
		case "or":
			return { args: args.map((a) => implicit(a, DataType.boolean, zone)), type: DataType.boolean };
		case "in":
			return { args: align(args, zone), type: DataType.boolean };
		case "coalesce":
		case "greatest":
		case "least": {
			arity(label, args, 1, Number.POSITIVE_INFINITY);
			const aligned = align(args, zone);
			if (name !== "coalesce" && aligned[0]!.type.kind === "variant")
				return failed(`function ${name}(${aligned.map((a) => a.type).join(", ")}) does not exist`);
			return { args: aligned, type: aligned[0]!.type };
		}
		case "nullif": {
			arity(label, args, 2);
			const [l, r] = args as [BoundExpr, BoundExpr];
			const left = isUntyped(l) && isUntyped(r) ? typed(l) : l;
			const both = align([left, r], zone);
			return { args: both, type: both[0]!.type };
		}
		case "concat":
		case "jsonb_build_array":
			if (name === "concat") arity(label, args, 1, Number.POSITIVE_INFINITY);
			return { args: args.map(typed), type: name === "concat" ? DataType.varchar : DataType.jsonb };
		case "jsonb_build_object":
			if (args.length % 2 === 1)
				throw new RisingWaveError(SqlState.InvalidParameterValue, "argument list must have even number of elements");
			return { args: args.map(typed), type: DataType.jsonb };
		case "concat_ws":
		case "format":
			arity(label, args, name === "format" ? 1 : 2, Number.POSITIVE_INFINITY);
			return { args: [implicit(args[0]!, DataType.varchar, zone), ...args.slice(1).map(typed)], type: DataType.varchar };
		case "concat_op":
			return { args: args.map((a) => castTo(a, DataType.varchar, Context.Explicit, zone)), type: DataType.varchar };
		case "quote_literal":
		case "quote_nullable":
			arity(label, args, 1);
			return { args: args.map((a) => castTo(a, DataType.varchar, Context.Explicit, zone)), type: DataType.varchar };
		case "to_jsonb":
			arity(label, args, 1);
			return { args: args.map(typed), type: DataType.jsonb };
		case "to_variant":
			arity(label, args, 1);
			if (args[0]!.type.kind === "unknown") throw bindError("cannot implicitly cast an untyped literal to polymorphic type any");
			return { args, type: DataType.variant };
		case "row":
			return { args, type: DataType.struct(args.map((a) => ({ name: "", type: a.type.kind === "unknown" ? DataType.varchar : a.type }))) };
		case "array": {
			const aligned = align(args, zone);
			return { args: aligned, type: DataType.list(aligned[0]!.type) };
		}
		case "array_cat": {
			arity(label, args, 2);
			const [l, r] = args as [BoundExpr, BoundExpr];
			const isList = (e: BoundExpr) => !isUntyped(e) && e.type.kind === "list";
			if ((isUntyped(l) || isList(l)) && (isUntyped(r) || isList(r))) {
				if (isUntyped(l) || isUntyped(r)) {
					const t = isList(l) ? l.type : isList(r) ? r.type : DataType.list(DataType.varchar);
					return { args: [implicit(l, t, zone), implicit(r, t, zone)], type: t };
				}
				try {
					const both = align(args, zone);
					return { args: both, type: both[0]!.type };
				} catch {
					// One side may be an element of the other.
				}
				const left = withElements(args, 0, [1], zone);
				if (left !== null) return { args: left, type: left[0]!.type };
				const right = withElements(args, 1, [0], zone);
				if (right !== null) return { args: right, type: right[1]!.type };
			}
			return failed(`Cannot concatenate ${l.type} and ${r.type}`);
		}
		case "array_append":
		case "array_remove": {
			arity(label, args, 2);
			const fit = withElements(args, 0, [1], zone);
			if (fit !== null) return { args: fit, type: fit[0]!.type };
			const [l, r] = args as [BoundExpr, BoundExpr];
			return failed(name === "array_append" ? `Cannot append ${r.type} to ${l.type}` : `Cannot remove ${r.type} from ${l.type}`);
		}
		case "array_prepend": {
			arity(label, args, 2);
			const fit = withElements(args, 1, [0], zone);
			if (fit !== null) return { args: fit, type: fit[1]!.type };
			return failed(`Cannot prepend ${args[0]!.type} to ${args[1]!.type}`);
		}
		case "array_replace": {
			arity(label, args, 3);
			const fit = withElements(args, 0, [1, 2], zone);
			if (fit !== null) return { args: fit, type: fit[0]!.type };
			return failed(`Cannot replace ${args[1]!.type} with ${args[2]!.type} in ${args[0]!.type}`);
		}
		case "array_position":
		case "array_positions": {
			arity(label, args, 2, name === "array_position" ? 3 : 2);
			const fit = withElements(args, 0, [1], zone);
			if (fit === null) return failed(`Cannot get position of ${args[1]!.type} in ${args[0]!.type}`);
			if (fit.length === 3) fit[2] = implicit(fit[2]!, DataType.int4, zone);
			return { args: fit, type: name === "array_position" ? DataType.int4 : DataType.list(DataType.int4) };
		}
		case "array_dims":
			arity(label, args, 1);
			if (args[0]!.type.elem?.kind === "list") failed("array_dims for dimensions greater than 1 not supported");
			return null;
		case "array_contains":
		case "array_contained":
		case "array_overlaps": {
			arity("array_contains/array_contained/array_overlaps", args, 2);
			const [l, r] = args as [BoundExpr, BoundExpr];
			if (isUntyped(l) && isUntyped(r)) return null;
			if (isUntyped(l) || isUntyped(r)) return { args: align(args, zone), type: DataType.boolean };
			if (l.type.kind !== "list" || r.type.kind !== "list") return null;
			const a = unnested(l.type);
			const b = unnested(r.type);
			if (!a.equals(b)) failed(`Cannot compare array predicate unnested type ${a} to unnested type ${b}`);
			return { args, type: DataType.boolean };
		}
		case "map_access":
		case "map_contains":
		case "map_delete": {
			arity(label, args, 2);
			const map = mapOf();
			if (!isUntyped(args[1]!) && !args[1]!.type.equals(map.key!) && !canCast(args[1]!.type, map.key!, Context.Assign)) {
				failed(`Cannot access ${args[1]!.type} in ${map}`);
			}
			const type = name === "map_access" ? map.value! : name === "map_contains" ? DataType.boolean : map;
			// A key of another type is not in the map.
			const other = isUntyped(args[1]!)
				? !readable(args[1]!, map.key!)
				: !args[1]!.type.equals(map.key!) && !canCast(args[1]!.type, map.key!, Context.Implicit);
			if (other && name === "map_access") return { args: [args[0]!, nullOf(map.key!)], type };
			return { args: [args[0]!, implicit(args[1]!, map.key!, zone)], type };
		}
		case "map_insert": {
			arity(label, args, 3);
			const map = mapOf();
			return { args: [args[0]!, implicit(args[1]!, map.key!, zone), implicit(args[2]!, map.value!, zone)], type: map };
		}
		case "map_cat": {
			arity(label, args, 2);
			const both = align(args, zone);
			if (both[0]!.type.kind !== "map") failed(`map_cat expects two maps, got ${args[0]!.type} and ${args[1]!.type}`);
			return { args: both, type: both[0]!.type };
		}
		case "array_transform": {
			arity(label, args, 2);
			if (args[0]!.type.kind !== "list") failed("array_transform expects an array as its first argument");
			return { args, type: DataType.list(args[1]!.type) };
		}
		case "map_filter":
			arity(label, args, 2);
			if (args[1]!.type.kind !== "boolean") failed(`Lambda must return Boolean type, got ${typed(args[1]!).type}`);
			return { args, type: mapOf() };
		case "jsonb_populate_record":
		case "jsonb_populate_map":
			arity(label, args, 2);
			return { args: [args[0]!, implicit(args[1]!, DataType.jsonb, zone)], type: args[0]!.type };
		case "vec_concat":
			return { args, type: DataType.vector(args[0]!.type.dimension! + args[1]!.type.dimension!) };
		case "rw_vnode":
			arity(label, args, 2, Number.POSITIVE_INFINITY);
			return { args: [implicit(args[0]!, DataType.int4, zone), ...args.slice(1).map(typed)], type: DataType.int2 };
	}
	return null;
}

const VECTOR_FUNCTIONS = new Set(["l2_distance", "cosine_distance", "l1_distance", "inner_product", "add", "subtract", "multiply"]);

/** Calls a function by its internal name. `label` is how the query spelled it. */
export function call(name: string, args: readonly BoundExpr[], zone: string, label = name): Call {
	const versions = functionsNamed(name);
	if (versions.length === 0) throw new RisingWaveError(SqlState.UndefinedFunction, `function ${label} does not exist`);
	const fits = (f: ScalarFunction) => (f.variadic ? args.length >= f.params.length - 1 : f.params.length === args.length);
	const pick = (types: readonly DataType[]): ScalarFunction => {
		const named = versions.filter(fits);
		return named.length === 1 ? named[0]! : resolveOverload(label, named, types);
	};
	let given = args;
	if (VECTOR_FUNCTIONS.has(name) && args.length === 2 && args.some((a) => a.type.kind === "vector")) {
		const type = args.find((a) => a.type.kind === "vector")!.type;
		given = args.map((a) => (isUntyped(a) ? implicit(a, type, zone) : a));
	}
	const known = special(name, label, given, zone);
	if (known !== null) {
		const fn = pick(known.args.map((a) => a.type));
		return {
			kind: "call",
			type:
				known.type ??
				returnTypeOf(
					fn,
					known.args.map((a) => a.type),
				),
			fn,
			args: known.args,
			zone,
		};
	}
	const actuals = given.map((a) => (isUntyped(a) ? null : a.type));
	const exact = versions.filter((f) => !f.variadic);
	const fn = resolveOverload(label, exact.length > 0 ? exact : versions, actuals);
	const cast = given.map((a, i) => {
		const p = fn.params[i]!;
		return typeof p === "string" ? typed(a) : implicit(a, p, zone);
	});
	const types = cast.map((a) => a.type);
	return { kind: "call", type: returnTypeOf(fn, types), fn, args: cast, zone };
}

/** The operator of `x op ANY (array)` and `x op ALL (array)`. */
export function quantifiedCall(
	name: string,
	left: BoundExpr,
	right: BoundExpr,
	zone: string,
): { args: [BoundExpr, BoundExpr]; test: ScalarFunction; elem: DataType } {
	if (!isUntyped(right) && right.type.kind !== "list") throw bindError("op SOME/ANY/ALL (array) requires array on right side");
	const elem = isUntyped(right) ? null : right.type.elem!;
	const l = isUntyped(left) ? null : left.type;
	if (l !== null && elem !== null && (l.kind === "list" || l.kind === "struct"))
		throw bindError("array/struct on left are not supported yet");
	const versions = functionsNamed(name).filter((f) => f.params.length === 2);
	const test =
		l === null && elem === null
			? call(name, [literal(DataType.varchar, ""), literal(DataType.varchar, "")], zone).fn
			: resolveOverload(name, versions, [l, elem]);
	if (!(test.ret instanceof DataType) || test.ret.kind !== "boolean") {
		throw bindError("op SOME/ANY/ALL (array) requires operator to yield boolean");
	}
	const [p, q] = test.params;
	const target = (param: typeof p, t: DataType | null): DataType => (param instanceof DataType ? param : (t ?? DataType.varchar));
	const leftType = target(p, l);
	const elemType = target(q, elem);
	return { args: [implicit(left, leftType, zone), implicit(right, DataType.list(elemType), zone)], test, elem: elemType };
}

export function lambda(params: Lambda["params"], body: BoundExpr): Lambda {
	return { kind: "lambda", type: body.type, params, body };
}
