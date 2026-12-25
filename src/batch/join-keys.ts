import { compile, type EvalContext } from "../expr/compile.ts";
import { type BoundExpr, inputsOf, mapInputs } from "../expr/expr.ts";
import { alike } from "../expr/infer.ts";
import type { Join } from "../plan/plan.ts";
import { conjunction, conjuncts } from "../plan/plan.ts";
import { type Key, keyPart, opsOf, type Row } from "../types/value.ts";

export interface EquiKey {
	/** Over the columns of the left side. */
	readonly left: BoundExpr;
	/** Over the columns of the right side. */
	readonly right: BoundExpr;
	/** NULL matches NULL. */
	readonly nullSafe: boolean;
}

/** Splits a join condition into pairs that have to be equal, and the rest. */
export function equiKeys(join: Join): { keys: EquiKey[]; rest: BoundExpr[]; nullAware: boolean } {
	// Only a lone membership comparison can use the global NULL bucket.
	// A correlated predicate must first restrict the rows in the subquery.
	if (join.type === "anti" && join.on.kind === "call" && join.on.fn.name === "is_not_false") {
		const on = join.on.args[0]!;
		if (on.kind === "call" && on.fn.name === "equal") {
			const [key] = equiKeys({ ...join, on }).keys;
			if (key) return { keys: [{ ...key, nullSafe: true }], rest: [], nullAware: true };
		}
	}
	const width = join.left.schema.length;
	const keys: EquiKey[] = [];
	const rest: BoundExpr[] = [];
	const side = (e: BoundExpr): "left" | "right" | null => {
		const used = [...inputsOf(e)];
		if (used.length === 0) return null;
		return used.every((i) => i < width) ? "left" : used.every((i) => i >= width) ? "right" : null;
	};
	const down = (e: BoundExpr) => mapInputs(e, (i) => i - width);
	for (const c of conjuncts(join.on)) {
		if (c.kind === "call" && (c.fn.name === "equal" || c.fn.name === "is_not_distinct_from")) {
			const [x, y] = alike(c.args[0]!, c.args[1]!);
			const nullSafe = c.fn.name !== "equal";
			if (side(x) === "left" && side(y) === "right") {
				keys.push({ left: x, right: down(y), nullSafe });
				continue;
			}
			if (side(x) === "right" && side(y) === "left") {
				keys.push({ left: y, right: down(x), nullSafe });
				continue;
			}
		}
		rest.push(c);
	}
	return { keys, rest, nullAware: false };
}

/** The key a row is joined by, or undefined when a NULL keeps it from matching. */
export function joinKey(exprs: readonly BoundExpr[], nullSafe: readonly boolean[], ctx: EvalContext): (row: Row) => Key | undefined {
	const get = exprs.map((e) => compile(e, ctx));
	const ops = exprs.map((e) => opsOf(e.type));
	if (exprs.length === 1) {
		const [g] = get as [(typeof get)[number]];
		const [o] = ops as [(typeof ops)[number]];
		const missing = nullSafe[0] ? null : undefined;
		return (row) => {
			const v = g(row);
			return v === null ? missing : o.key(v);
		};
	}
	return (row) => {
		let k = "";
		for (let i = 0; i < get.length; i++) {
			const v = get[i]!(row);
			if (v === null && !nullSafe[i]) return undefined;
			k += keyPart(ops[i]!, v);
		}
		return k;
	};
}

export function restCondition(rest: readonly BoundExpr[]): BoundExpr | null {
	return rest.length === 0 ? null : conjunction(rest);
}
