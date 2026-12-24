import type { DataType } from "./data-type.ts";
import type { Row, Value } from "./value.ts";

export const isComposite = (t: DataType): boolean =>
	t.kind === "struct" || ((t.kind === "list" || t.kind === "map") && isComposite(t.kind === "list" ? t.elem! : t.value!));

/**
 * Gives the values of a type the shape of another one that differs only in the fields of its
 * structs: fields go by name, new ones are NULL. Returns null when the types differ otherwise.
 */
export function reshaper(from: DataType, to: DataType): ((v: Value) => Value) | null {
	if (from.equals(to) && from.kind !== "struct") return (v) => v;
	if (from.kind !== to.kind) return null;
	const unlessNull = (f: (v: NonNullable<Value>) => Value) => (v: Value) => (v === null ? null : f(v));
	switch (to.kind) {
		case "list": {
			const elem = reshaper(from.elem!, to.elem!);
			return elem === null ? null : unlessNull((v) => (v as Row).map(elem));
		}
		case "map": {
			const value = from.key!.equals(to.key!) ? reshaper(from.value!, to.value!) : null;
			return value === null ? null : unlessNull((v) => (v as [Value, Value][]).map(([k, x]): Row => [k, value(x)]));
		}
		case "struct": {
			const fields: ((row: Row) => Value)[] = [];
			for (const f of to.fields!) {
				const at = from.fields!.findIndex((x) => x.name === f.name);
				const convert = at === -1 ? null : reshaper(from.fields![at]!.type, f.type);
				if (at !== -1 && convert === null) return null;
				fields.push(convert === null ? () => null : (row) => convert(row[at]!));
			}
			return unlessNull((v) => fields.map((f) => f(v as Row)));
		}
		default:
			return null;
	}
}
