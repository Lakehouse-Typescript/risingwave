import { bindError, outOfRange, RisingWaveError, SqlState } from "../errors.ts";
import type { DataType, TypeKind } from "../types/data-type.ts";
import { floorDiv, localToUtc, NANOS_PER_DAY, ROW_ID_EPOCH_MS, USECS_PER_DAY_NUM, utcToLocal } from "../types/datetime.ts";
import { Decimal } from "../types/decimal.ts";
import { formatFloat } from "../types/float.ts";
import { Interval, USECS_PER_DAY } from "../types/interval.ts";
import { JSON_NULL, type Json, jsonTypeof } from "../types/jsonb.ts";
import { dateToTimestamp, I16_MAX, I32_MAX, I64_MAX, I64_MIN, opsOf, type Row, type Value } from "../types/value.ts";
import { Variant } from "../types/variant.ts";

/** How far a query has to go to ask for a cast. Each level includes the ones before. */
export const Context = { Implicit: 0, Assign: 1, Explicit: 2 } as const;
export type CastContext = (typeof Context)[keyof typeof Context];

const ORDER: TypeKind[] = [
	"boolean",
	"int2",
	"int4",
	"int8",
	"numeric",
	"float4",
	"float8",
	"int256",
	"date",
	"timestamp",
	"timestamptz",
	"time",
	"interval",
	"jsonb",
	"bytea",
	"varchar",
	"serial",
];

// The same table as in RisingWave: a row per source type, a column per target type,
// i = implicit, a = on assignment, e = explicit only.
const TABLE = [
	". e            a ",
	" .iiiiii       a ",
	"ea.iiiii       a ",
	" aa.iiii       ae",
	" aaa.ii        a ",
	" aaaa.i        a ",
	" aaaaa.        a ",
	"      e.       a ",
	"        .ii    a ",
	"        a.ia   a ",
	"        aa.a   a ",
	"           .i  a ",
	"           a.  a ",
	"eeeeeee      . a ",
	"              .a ",
	"eeeeeeeeeeeeeee. ",
	"   e      e     .",
];

const CASTS = new Map<TypeKind, Map<TypeKind, CastContext>>();
for (const [i, from] of ORDER.entries()) {
	const row = new Map<TypeKind, CastContext>();
	for (const [j, to] of ORDER.entries()) {
		const c = TABLE[i]![j];
		if (c === "i") row.set(to, Context.Implicit);
		else if (c === "a") row.set(to, Context.Assign);
		else if (c === "e") row.set(to, Context.Explicit);
	}
	CASTS.set(from, row);
}

/** True when `from` can be cast to a different type `to` in this context. */
export function canCast(from: DataType, to: DataType, context: CastContext): boolean {
	if (from.kind === "unknown") return true;
	if (from.kind === "struct" || to.kind === "struct") {
		if (from.kind === "struct" && to.kind === "struct") {
			return (
				from.fields!.length === to.fields!.length &&
				from.fields!.every((f, i) => f.type.equals(to.fields![i]!.type) || canCast(f.type, to.fields![i]!.type, context))
			);
		}
		if (from.kind === "varchar") return context === Context.Explicit;
		return to.kind === "varchar" && context >= Context.Assign;
	}
	if (from.kind === "list" || to.kind === "list") {
		if (from.kind === "list" && to.kind === "list") return from.elem!.equals(to.elem!) || canCast(from.elem!, to.elem!, context);
		if (from.kind === "varchar") return context === Context.Explicit;
		if (to.kind === "varchar") return context >= Context.Assign;
		if (from.kind === "vector") return to.elem!.kind === "float4";
		if (to.kind === "vector") return ["int4", "numeric", "float4", "float8"].includes(from.elem!.kind) && context >= Context.Assign;
		return false;
	}
	if (from.kind === "map" || to.kind === "map") {
		if (from.kind !== "map" || to.kind !== "map") return false;
		return (
			(from.key!.equals(to.key!) || canCast(from.key!, to.key!, context)) &&
			(from.value!.equals(to.value!) || canCast(from.value!, to.value!, context))
		);
	}
	if (from.kind === "vector" || to.kind === "vector") {
		if (from.kind === "varchar") return context === Context.Explicit;
		return to.kind === "varchar" && context >= Context.Assign;
	}
	if (from.kind === "variant")
		return to.kind === "jsonb" ? context === Context.Explicit : to.kind === "varchar" && context >= Context.Assign;
	if (to.kind === "variant") return context === Context.Explicit && (from.kind === "varchar" || from.kind === "jsonb");
	const need = CASTS.get(from.kind)?.get(to.kind);
	return need !== undefined && need <= context;
}

export function castError(from: DataType, to: DataType, context: CastContext): RisingWaveError {
	const where = context === Context.Implicit ? "Implicit" : context === Context.Assign ? "Assign" : "Explicit";
	return bindError(`cannot cast type "${from}" to "${to}" in ${where} context`);
}

type Fn = (v: Value) => Value;

const checkInt2 = (n: number): number => {
	if (n > I16_MAX || n < -I16_MAX - 1 || Number.isNaN(n)) throw outOfRange();
	return n === 0 ? 0 : n;
};
const checkInt4 = (n: number): number => {
	if (n > I32_MAX || n < -I32_MAX - 1 || Number.isNaN(n)) throw outOfRange();
	return n === 0 ? 0 : n;
};
const checkInt8 = (n: bigint): bigint => {
	if (n > I64_MAX || n < I64_MIN) throw outOfRange();
	return n;
};

/** Rounds halves to the even neighbour, like casting a float to an integer in PostgreSQL. */
export function roundEven(x: number): number {
	const r = Math.round(x);
	return Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r;
}

function floatToInt8(x: number): bigint {
	const r = roundEven(x);
	if (!Number.isFinite(r)) throw outOfRange();
	return checkInt8(BigInt(r));
}

function decimalToInt(d: Decimal): bigint {
	if (!d.isFinite()) throw outOfRange();
	return d.round().toBigInt();
}

function toFloat4(x: number): number {
	const f = Math.fround(x);
	if ((!Number.isFinite(f) && Number.isFinite(x)) || (f === 0 && x !== 0)) throw outOfRange();
	return f;
}

function jsonNumber(v: Json, to: string): Decimal {
	if (typeof v === "bigint") return Decimal.fromBigInt(v);
	if (typeof v === "number") return Decimal.fromNumber(v, 17);
	throw jsonCast(v, to);
}

function jsonInteger(v: Json, to: string): bigint {
	if (typeof v === "bigint") return v;
	if (typeof v === "number") return floatToInt8(v);
	throw jsonCast(v, to);
}

function jsonCast(v: Json, to: string): RisingWaveError {
	return new RisingWaveError(SqlState.InvalidParameterValue, `cannot cast jsonb ${jsonTypeof(v)} to type ${to}`);
}

/** Converts a non-NULL value of one type to another. */
export function castFn(from: DataType, to: DataType, zone: string): Fn {
	if (from.equals(to)) return (v) => v;
	if (from.kind === "jsonb" && to.kind === "variant") return (v) => Variant.fromJson(v as Json);
	if (from.kind === "variant" && to.kind === "jsonb") return (v) => (v as Variant).toJson() as Value;
	if (from.kind === "jsonb" && to.kind !== "varchar") {
		const convert = scalarCast(from.kind, to.kind, zone);
		if (convert !== undefined) return (v) => ((v as Json) === JSON_NULL ? null : convert(v));
	}
	if (from.kind === "unknown") {
		const ops = opsOf(to);
		return (v) => ops.fromText(v as string, zone);
	}
	if (to.kind === "varchar") {
		if (from.kind === "boolean") return (v) => (v ? "true" : "false");
		if (from.kind === "jsonb") return (v) => opsOf(from).toText(v, zone);
		const ops = opsOf(from);
		return (v) => ops.toText(v, zone);
	}
	if (from.kind === "varchar") {
		const ops = opsOf(to);
		return (v) => ops.fromText(v as string, zone);
	}
	if (from.kind === "struct" && to.kind === "struct") {
		const fns = from.fields!.map((f, i) => castFn(f.type, to.fields![i]!.type, zone));
		return (v) => (v as Row).map((x, i) => (x === null ? null : fns[i]!(x)));
	}
	if (from.kind === "list" && to.kind === "list") {
		const f = castFn(from.elem!, to.elem!, zone);
		return (v) => (v as Row).map((x) => (x === null ? null : f(x)));
	}
	if (from.kind === "map" && to.kind === "map") {
		const k = castFn(from.key!, to.key!, zone);
		const x = castFn(from.value!, to.value!, zone);
		return (v) => (v as [Value, Value][]).map((e) => [k(e[0]), e[1] === null ? null : x(e[1])]);
	}
	if (from.kind === "vector" && to.kind === "list") return (v) => v;
	if (to.kind === "vector") {
		const size = to.dimension!;
		const number = from.elem!.kind === "numeric" ? (x: Value) => (x as Decimal).toNumber() : (x: Value) => x as number;
		return (v) => {
			const list = v as Row;
			if (list.length !== size) throw new RisingWaveError(SqlState.DataException, `expected ${size} dimensions, not ${list.length}`);
			return list.map((x) => {
				if (x === null) throw new RisingWaveError(SqlState.DataException, "array must not contain nulls");
				const f = Math.fround(number(x));
				if (!Number.isFinite(f)) throw new RisingWaveError(SqlState.DataException, `${number(x)} is out of range for type vector`);
				return f;
			});
		};
	}
	const f = scalarCast(from.kind, to.kind, zone);
	if (f === undefined) throw castError(from, to, Context.Explicit);
	return f;
}

function scalarCast(from: TypeKind, to: TypeKind, zone: string): Fn | undefined {
	switch (from) {
		case "boolean":
			return to === "int4" ? (v) => Number(v) : undefined;
		case "int2":
		case "int4":
			switch (to) {
				case "boolean":
					return (v) => v !== 0;
				case "int2":
					return (v) => checkInt2(v as number);
				case "int4":
				case "float8":
					return (v) => v;
				case "float4":
					return (v) => Math.fround(v as number);
				case "int8":
				case "int256":
					return (v) => BigInt(v as number);
				case "numeric":
					return (v) => new Decimal(BigInt(v as number), 0);
				default:
					return undefined;
			}
		case "int8":
			switch (to) {
				case "int2":
					return (v) => checkInt2(Number(v));
				case "int4":
					return (v) => checkInt4(Number(v));
				case "float8":
					return (v) => Number(v);
				case "float4":
					return (v) => Math.fround(Number(v));
				case "int256":
				case "serial":
					return (v) => v;
				case "numeric":
					return (v) => new Decimal(v as bigint, 0);
				default:
					return undefined;
			}
		case "numeric":
			switch (to) {
				case "int2":
					return (v) => checkInt2(Number(decimalToInt(v as Decimal)));
				case "int4":
					return (v) => checkInt4(Number(decimalToInt(v as Decimal)));
				case "int8":
					return (v) => checkInt8(decimalToInt(v as Decimal));
				case "float8":
					return (v) => (v as Decimal).toNumber();
				case "float4":
					return (v) => Math.fround((v as Decimal).toNumber());
				default:
					return undefined;
			}
		case "float4":
		case "float8":
			switch (to) {
				case "int2":
					return (v) => checkInt2(roundEven(v as number));
				case "int4":
					return (v) => checkInt4(roundEven(v as number));
				case "int8":
					return (v) => floatToInt8(v as number);
				case "float8":
					return (v) => v;
				case "float4":
					return (v) => toFloat4(v as number);
				case "numeric":
					return from === "float4" ? (v) => Decimal.parse(formatFloat(v as number, true)) : (v) => Decimal.fromNumber(v as number);
				default:
					return undefined;
			}
		case "int256":
			return to === "float8" ? (v) => Number(v) : undefined;
		case "serial":
			if (to === "int8") return (v) => v;
			// A row id holds the milliseconds since 2021-04-01 in its upper bits.
			if (to === "timestamptz") return (v) => (((v as bigint) >> 22n) + ROW_ID_EPOCH_MS) * 1000n;
			return undefined;
		case "date":
			if (to === "timestamp") return (v) => dateToTimestamp(v as number);
			if (to === "timestamptz") return (v) => localToUtc(dateToTimestamp(v as number), zone);
			return undefined;
		case "timestamp":
			if (to === "date") return (v) => Number(floorDiv(v as bigint, NANOS_PER_DAY));
			if (to === "timestamptz") return (v) => localToUtc(v as bigint, zone);
			if (to === "time") return (v) => timeOfDay(v as bigint);
			return undefined;
		case "timestamptz":
			if (to === "date") return (v) => Number(floorDiv(utcToLocal(v as bigint, zone), NANOS_PER_DAY));
			if (to === "timestamp") return (v) => utcToLocal(v as bigint, zone);
			if (to === "time") return (v) => timeOfDay(utcToLocal(v as bigint, zone));
			return undefined;
		case "time":
			return to === "interval" ? (v) => new Interval(0, 0, BigInt(v as number)) : undefined;
		case "interval":
			if (to !== "time") return undefined;
			return (v) => {
				const u = Number((v as Interval).usecs % USECS_PER_DAY);
				return u < 0 ? u + USECS_PER_DAY_NUM : u;
			};
		case "jsonb":
			switch (to) {
				case "boolean":
					return (v) => {
						if (typeof v !== "boolean" && v !== null) throw jsonCast(v as Json, "boolean");
						return v;
					};
				case "int2":
					return (v) => checkInt2(Number(jsonInteger(v as Json, "smallint")));
				case "int4":
					return (v) => checkInt4(Number(jsonInteger(v as Json, "integer")));
				case "int8":
					return (v) => checkInt8(jsonInteger(v as Json, "bigint"));
				case "numeric":
					return (v) => jsonNumber(v as Json, "numeric");
				case "float4":
				case "float8":
					return (v) => {
						if (typeof v !== "number" && typeof v !== "bigint") throw jsonCast(v as Json, to === "float4" ? "real" : "double precision");
						return to === "float4" ? toFloat4(Number(v)) : Number(v);
					};
				default:
					return undefined;
			}
		default:
			return undefined;
	}
}

function timeOfDay(nanos: bigint): number {
	return Number((((nanos % NANOS_PER_DAY) + NANOS_PER_DAY) % NANOS_PER_DAY) / 1000n);
}

/** The text of a value as `concat` and `||` see it. */
export function outputText(type: DataType, zone: string): (v: Value) => string {
	if (type.kind === "varchar" || type.kind === "unknown") return (v) => v as string;
	const ops = opsOf(type);
	return (v) => ops.toText(v, zone);
}
