import { RisingWaveError, SqlState } from "../errors.ts";
import { type BoundExpr, inputsOf } from "../expr/expr.ts";
import type { DataType } from "../types/data-type.ts";
import { conjuncts, inputsOfPlan, type Plan } from "./plan.ts";

const HINTS = {
	jsonb:
		"Using JSONB columns as part of the join or aggregation keys can severely impair performance. If you intend to proceed, force to enable it with: `set rw_streaming_allow_jsonb_in_stream_key to true`",
	variant:
		"VARIANT values only have byte-wise equality and ordering, so they cannot be used as a key: in a primary key, index, grouping or join key, ORDER BY, or set operation.",
};

/** True for VARIANT and for types with a VARIANT in them. */
export function hasVariant(t: DataType): boolean {
	return (
		t.kind === "variant" || [t.elem, t.key, t.value, ...(t.fields ?? []).map((f) => f.type)].some((x) => x !== undefined && hasVariant(x))
	);
}

const refused = (message: string, hint: string) => new RisingWaveError(SqlState.FeatureNotSupported, `Not supported: ${message}`, { hint });

export function variantKey(message: string): RisingWaveError {
	return refused(`VARIANT column ${message}`, HINTS.variant);
}

/** Refuses a plan that groups, joins or orders by a type that is not made for it. */
export function checkKeys(plan: Plan, what: "jsonb" | "variant"): void {
	const bad = (t: DataType) => (what === "jsonb" ? t.kind === "jsonb" : hasVariant(t));
	const check = (input: Plan, keys: readonly (number | BoundExpr)[], place: string) => {
		for (const k of keys) {
			const column =
				typeof k === "number"
					? input.schema[k]!
					: { type: k.type, name: k.kind === "input" ? input.schema[k.index]!.name : String(k.type) };
			if (!bad(column.type)) continue;
			const message = `"${column.name}" should not be in the ${place}.`;
			throw what === "jsonb" ? refused(`JSONB column ${message}`, HINTS.jsonb) : variantKey(message);
		}
	};
	const seen = new Set<Plan>();
	const visit = (p: Plan): void => {
		if (seen.has(p)) return;
		seen.add(p);
		switch (p.kind) {
			case "agg":
				check(p.input, p.keys, "aggregation group key");
				if (what === "variant") {
					for (const a of p.aggs) {
						check(
							p.input,
							a.orderBy.map((k) => k.expr),
							"aggregation order key",
						);
						if (a.distinct) check(p.input, a.args, "distinct aggregation argument");
					}
				}
				break;
			case "topN":
				check(p.input, p.group, "TopN group key");
				check(
					p.input,
					p.orderBy.map((k) => k.column),
					"TopN order key",
				);
				break;
			case "sort":
				if (what === "variant")
					check(
						p.input,
						p.orderBy.map((k) => k.column),
						"ORDER BY",
					);
				break;
			case "over":
				check(p.input, p.partitionBy, "over window partition key");
				check(
					p.input,
					p.orderBy.map((k) => k.column),
					"over window order by key",
				);
				break;
			case "join":
				if (what === "variant") for (const c of conjuncts(p.on)) checkJoin(p.left.schema.length, c, bad);
				break;
		}
		for (const i of inputsOfPlan(p)) visit(i);
	};
	visit(plan);
}

function checkJoin(width: number, c: BoundExpr, bad: (t: DataType) => boolean): void {
	if (c.kind !== "call" || c.fn.name !== "equal") return;
	const [l, r] = c.args as [BoundExpr, BoundExpr];
	const side = (e: BoundExpr) => new Set([...inputsOf(e)].map((i) => i < width));
	if (bad(l.type) && side(l).size === 1 && side(r).size === 1) throw variantKey(`"${l.type}" should not be in the join key.`);
}
