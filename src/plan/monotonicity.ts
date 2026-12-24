import type { BoundExpr } from "../expr/expr.ts";
import type { Interval } from "../types/interval.ts";

/** How the value of an expression moves when an input column goes up. */
export type Monotonicity =
	| { readonly kind: "constant" }
	| { readonly kind: "follows"; readonly input: number }
	| { readonly kind: "follows now" };

const CONSTANT: Monotonicity = { kind: "constant" };
const TIME_UNITS = new Set([
	"microsecond",
	"millisecond",
	"second",
	"minute",
	"hour",
	"day",
	"week",
	"month",
	"quarter",
	"year",
	"decade",
	"century",
	"millennium",
]);

/** Works out whether an expression never goes down while one column goes up. Null when it may. */
export function monotonicity(e: BoundExpr): Monotonicity | null {
	switch (e.kind) {
		case "literal":
			return CONSTANT;
		case "input":
			return { kind: "follows", input: e.index };
		case "now":
			return { kind: "follows now" };
		case "cast": {
			const from = e.arg.type;
			const to = e.type;
			const ordered =
				(from.isNumeric() && to.isNumeric()) ||
				(["date", "timestamp", "timestamptz"].includes(from.kind) && ["date", "timestamp", "timestamptz"].includes(to.kind));
			const inner = monotonicity(e.arg);
			return ordered || inner?.kind === "constant" ? inner : null;
		}
		case "call": {
			const parts = e.args.map(monotonicity);
			if (!e.fn.volatile && parts.every((p) => p?.kind === "constant")) return CONSTANT;
			const [a, b] = parts;
			switch (e.fn.name) {
				case "add":
					if (b?.kind === "constant") return a ?? null;
					return a?.kind === "constant" ? (b ?? null) : null;
				case "subtract":
					return b?.kind === "constant" ? (a ?? null) : null;
				case "multiply":
				case "divide": {
					const by = e.args[1]!;
					return b?.kind === "constant" && by.kind === "literal" && isPositive(by.value) ? (a ?? null) : null;
				}
				case "date_trunc": {
					const unit = e.args[0]!;
					return unit.kind === "literal" &&
						TIME_UNITS.has(String(unit.value).toLowerCase()) &&
						parts.slice(2).every((p) => p?.kind === "constant")
						? (b ?? null)
						: null;
				}
				case "tumble_start":
				case "to_timestamp":
				case "at_time_zone":
					return parts.slice(1).every((p) => p?.kind === "constant") ? (a ?? null) : null;
			}
			return null;
		}
		default:
			return null;
	}
}

function isPositive(v: unknown): boolean {
	if (typeof v === "number") return v > 0;
	if (typeof v === "bigint") return v > 0n;
	if (typeof v === "object" && v !== null && "total" in v) return (v as Interval).total() > 0n;
	return typeof v === "object" && v !== null && Number(String(v)) > 0;
}
