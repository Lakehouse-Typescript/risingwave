import { DataType } from "../types/data-type.ts";
import type { ConnectorColumn } from "./connector.ts";

type Schema = Record<string, unknown>;

const isSchema = (v: unknown): v is Schema => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * The columns that a JSON Schema makes, in the order of their names. What SQL has no type
 * for becomes text, and objects whose keys are not known become jsonb.
 */
export function jsonSchemaColumns(text: string, references: ReadonlyMap<string, string> = new Map()): ConnectorColumn[] {
	const documents = new Map([...references].map(([name, t]) => [name, JSON.parse(t) as unknown]));
	const root = JSON.parse(text) as unknown;

	/** Follows `$ref` into this document or one that it refers to. */
	const follow = (ref: string, from: unknown): { schema: unknown; document: unknown } => {
		const [name = "", fragment = ""] = ref.split("#");
		const document = name === "" ? from : documents.get(name);
		if (document === undefined) throw new Error(`the JSON Schema refers to "${ref}", which is not among its references`);
		let at: unknown = document;
		for (const part of fragment.split("/").filter((p) => p !== "")) {
			at = (at as Schema | undefined)?.[decodeURIComponent(part).replaceAll("~1", "/").replaceAll("~0", "~")];
		}
		if (at === undefined) throw new Error(`the JSON Schema refers to "${ref}", which it does not have`);
		return { schema: at, document };
	};

	const fields = (s: Schema, document: unknown, above: readonly string[]): ConnectorColumn[] =>
		Object.entries(s.properties as Schema)
			.map(([name, v]) => ({ name, type: typeOf(v, document, above) }))
			.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

	/** One type for values of several. */
	const union = (types: readonly DataType[]): DataType => {
		const [first] = types;
		if (first === undefined) return DataType.varchar;
		if (types.every((t) => t.equals(first))) return first;
		return types.every((t) => t.kind === "int8" || t.kind === "float8") ? DataType.float8 : DataType.varchar;
	};

	const typeOf = (v: unknown, document: unknown, above: readonly string[]): DataType => {
		if (!isSchema(v)) return DataType.varchar;
		if (typeof v.$ref === "string") {
			if (above.includes(v.$ref)) throw new Error(`circular reference detected in JSON Schema: ${[...above, v.$ref].join(" -> ")}`);
			const { schema, document: next } = follow(v.$ref, document);
			return typeOf(schema, next, [...above, v.$ref]);
		}
		const named = (type: unknown): DataType => {
			switch (type) {
				case "boolean":
					return DataType.boolean;
				case "integer":
					return DataType.int8;
				case "number":
					return DataType.float8;
				case "string":
					return v.format === "bytes" ? DataType.bytea : DataType.varchar;
				case "array": {
					const { items } = v;
					if (!isSchema(items)) return DataType.varchar;
					const item = typeOf(items, document, above);
					return DataType.list(item.kind === "list" ? DataType.struct([{ name: "list", type: item }]) : item);
				}
				default: {
					if (isSchema(v.properties)) {
						const found = fields(v, document, above);
						return found.length === 0 ? DataType.varchar : DataType.struct(found);
					}
					if (isSchema(v.additionalProperties) || isSchema(v.patternProperties)) return DataType.jsonb;
					const oneOf = Array.isArray(v.oneOf) ? v.oneOf : null;
					if (oneOf === null) return DataType.varchar;
					return union(oneOf.filter((o) => !isSchema(o) || o.type !== "null").map((o) => typeOf(o, document, above)));
				}
			}
		};
		return Array.isArray(v.type) ? union(v.type.filter((t) => t !== "null").map(named)) : named(v.type);
	};

	let top: { schema: unknown; document: unknown } = { schema: root, document: root };
	while (isSchema(top.schema) && typeof top.schema.$ref === "string") top = follow(top.schema.$ref, top.document);
	if (!isSchema(top.schema) || !isSchema(top.schema.properties))
		throw new Error("schema invalid, an object with properties is required at top level of the schema.");
	return fields(top.schema, top.document, []);
}
