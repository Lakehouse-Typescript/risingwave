import type { ColumnInfo, SourceSpec } from "../catalog/objects.ts";
import { fromJs } from "../engine/js-values.ts";
import { bindError, messageOf, notSupported, RisingWaveError, SqlState } from "../errors.ts";
import { DataType } from "../types/data-type.ts";
import { JSON_NULL, type Json, jsonField } from "../types/jsonb.ts";
import { type Row, type Value, valueFromText } from "../types/value.ts";
import type { ConnectorColumn, ConnectorConfig, SourceBatch, SourceMessage } from "./connector.ts";
import { csvFields } from "./csv.ts";
import type { FileAccess } from "./files.ts";
import { CANAL_RULES, DEBEZIUM_RULES, fieldOf, type JsonRules, jsonReader, PLAIN_RULES, parseDocument } from "./json-decode.ts";
import { AvroMessages, ProtobufMessages } from "./message-schema.ts";
import { mongoReader } from "./mongo.ts";
import { flag, oneOf } from "./options.ts";
import { HEADER_BYTES } from "./schema-registry.ts";

export interface DecodedRow {
	readonly row: Row;
	readonly deleted: boolean;
}

/** What the decoder needs to know about the table or source. */
export interface DecoderTarget {
	readonly columns: readonly ColumnInfo[];
	readonly rowId: number | null;
	readonly primaryKey: readonly number[];
	readonly spec: SourceSpec;
	/** Told about values and messages that could not be read. */
	readonly onError: (message: string) => void;
}

type Format = Pick<ConnectorConfig, "options" | "format" | "encode" | "encodeOptions">;
type Decode = (m: SourceMessage, split: string) => DecodedRow[];

const insert = (row: Row): DecodedRow[] => [{ row, deleted: false }];

const HEADERS = DataType.list(
	DataType.struct([
		{ name: "key", type: DataType.varchar },
		{ name: "value", type: DataType.bytea },
	]),
);

/** Types of the columns that INCLUDE adds. */
export const INCLUDED: Readonly<Record<string, DataType>> = {
	key: DataType.bytea,
	partition: DataType.varchar,
	offset: DataType.varchar,
	timestamp: DataType.timestamptz,
	payload: DataType.jsonb,
	file: DataType.varchar,
	header: HEADERS,
};

const decoder = new TextDecoder();
const textOf = (v: Uint8Array | string): string => (typeof v === "string" ? v : decoder.decode(v));
const bytesOf = (v: Uint8Array | string): Uint8Array => (typeof v === "string" ? Buffer.from(v) : v);

/** Turns what a connector brings into rows of a table or source. */
export class Decoder {
	private readonly target: DecoderTarget;
	/** Columns that the messages fill, by position in the row. */
	private readonly own: readonly number[];
	private readonly fields: readonly ConnectorColumn[];
	private decode: Decode = () => [];
	/** To be called and waited for before each batch. */
	prepare: (batch: SourceBatch) => Promise<void> = async () => {};
	/** The names in the header of each split of CSV. */
	private readonly names = new Map<string, readonly string[]>();
	private readonly delimiter: string = ",";
	private readonly objects: { name: string; at: number; read: (v: unknown) => Value }[];

	private constructor(target: DecoderTarget, config: Format) {
		this.target = target;
		const taken = new Set(target.spec.include.map((i) => i.column));
		this.own = target.columns.flatMap((c, i) => (c.generatedSql !== undefined || i === target.rowId || taken.has(i) ? [] : [i]));
		this.fields = this.own.map((at) => ({ name: target.columns[at]!.name, type: target.columns[at]!.type }));
		this.objects = this.own.map((at) => ({ name: target.columns[at]!.name, at, read: fromJs(target.columns[at]!.type) }));
		if (config.encode === "csv") this.delimiter = csvOptions(config.encodeOptions).delimiter;
	}

	/** Makes the decoder of a source. Reads the schema of its messages, if they have one. */
	static async open(target: DecoderTarget, config: Format, files: FileAccess): Promise<Decoder> {
		const made = new Decoder(target, config);
		made.decode = await made.build(config, files);
		return made;
	}

	/** The columns that come from the messages. */
	static columnsOf(target: Omit<DecoderTarget, "onError">): { name: string; type: DataType }[] {
		const taken = new Set(target.spec.include.map((i) => i.column));
		return target.columns
			.filter((c, i) => c.generatedSql === undefined && i !== target.rowId && !taken.has(i))
			.map(({ name, type }) => ({ name, type }));
	}

	batch(batch: SourceBatch): DecodedRow[] {
		const out: DecodedRow[] = [];
		const width = this.target.columns.length;
		for (const tuple of batch.tuples ?? []) {
			const row: Value[] = new Array(width).fill(null);
			for (const [i, at] of this.own.entries()) row[at] = tuple[i]!;
			out.push({ row, deleted: false });
		}
		const objects = (rows: SourceBatch["rows"], deleted: boolean) => {
			for (const o of rows ?? []) {
				const row = this.guard(() => {
					const row: Value[] = new Array(width).fill(null);
					for (const c of this.objects) {
						const v = o[c.name];
						if (v !== undefined && v !== null) row[c.at] = c.read(v);
					}
					return row;
				});
				if (row !== undefined) out.push({ row, deleted });
			}
		};
		objects(batch.rows, false);
		objects(batch.deleted, true);
		const split = batch.split ?? "0";
		for (const [i, m] of (batch.messages ?? []).entries()) {
			if (i === 0 && batch.header === true && m.value !== null) {
				this.names.set(split, csvFields(textOf(m.value), this.delimiter));
				continue;
			}
			const rows = this.guard(() => this.decode(m, split)) ?? [];
			for (const r of rows) {
				this.include(r.row as Value[], m, batch);
				out.push(r);
			}
		}
		if (batch.messages === undefined && this.target.spec.include.length > 0)
			for (const r of out) this.include(r.row as Value[], { value: null }, batch);
		return out;
	}

	private guard<T>(f: () => T): T | undefined {
		try {
			return f();
		} catch (error) {
			this.target.onError(`left out a message that cannot be read: ${messageOf(error)}`);
			return undefined;
		}
	}

	/** Fills the columns of INCLUDE. */
	private include(row: Value[], m: SourceMessage, batch: SourceBatch): void {
		for (const i of this.target.spec.include) {
			const { type } = this.target.columns[i.column]!;
			const value = (): Value => {
				switch (i.source) {
					case "key":
						if (m.key === undefined || m.key === null) return null;
						return type.kind === "bytea" ? bytesOf(m.key) : valueFromText(type, textOf(m.key), "UTC");
					case "partition":
						return batch.split ?? "0";
					case "offset":
						return m.offset ?? batch.offset ?? null;
					case "timestamp":
						return m.timestamp === undefined ? null : BigInt(Math.trunc(m.timestamp)) * 1000n;
					case "payload":
						return m.value === null ? null : (parseDocument(textOf(m.value)) as Value);
					case "file":
						return batch.file ?? null;
					case "header": {
						if (i.inner === undefined) return (m.headers ?? []).map(([k, v]): Row => [k, v]);
						const found = m.headers?.find(([k]) => k === i.inner)?.[1] ?? null;
						return found === null ? null : type.kind === "bytea" ? found : valueFromText(type, textOf(found), "UTC");
					}
					default:
						return null;
				}
			};
			row[i.column] = this.guard(value) ?? null;
		}
	}

	/** A row whose columns are read one by one. */
	private row(read: (at: number, column: ColumnInfo) => Value): Row {
		const { columns } = this.target;
		const row: Value[] = new Array(columns.length).fill(null);
		for (const at of this.own) {
			try {
				row[at] = read(at, columns[at]!);
			} catch (error) {
				this.bad(at, error as Error);
			}
		}
		return row;
	}

	/** A value that does not fit becomes NULL, but not in the key. */
	private bad(at: number, error: Error): void {
		const { columns, primaryKey, onError } = this.target;
		if (primaryKey.includes(at)) throw error;
		onError(`put NULL into column "${columns[at]!.name}": ${error.message}`);
	}

	/** Finds out how messages of a format are read, for which their schema can be needed. */
	private async build(config: Format, files: FileAccess): Promise<Decode> {
		const { format, encode, encodeOptions: o } = config;
		const { columns } = this.target;
		// The connector gives rows and no messages.
		if (encode === "native") return () => [];
		if (encode === "avro") return this.avro(format, await AvroMessages.open(config, files));
		if (encode === "protobuf") {
			const schema = await ProtobufMessages.open(config, files);
			return this.values(format === "upsert", schema.reader(this.fields));
		}
		if (encode === "bytes" || encode === "text") {
			const type = encode === "bytes" ? DataType.bytea : DataType.varchar;
			if (this.own.length !== 1 || !columns[this.own[0]!]!.type.equals(type))
				throw bindError(`ENCODE ${encode.toUpperCase()} only accepts one ${type.toString().toUpperCase()} type column`);
			return (m) => insert(this.row(() => (m.value === null ? null : encode === "bytes" ? bytesOf(m.value) : textOf(m.value))));
		}
		if (encode === "csv")
			return (m, split) =>
				m.value === null ? [] : insert(this.csv(csvFields(textOf(m.value), this.delimiter), this.names.get(split) ?? null));
		if (encode !== "json") throw notSupported(`ENCODE ${encode.toUpperCase()} in a source`);
		// What a schema registry has a schema for starts with the number of the schema.
		const skip = o["schema.registry"] === undefined ? 0 : HEADER_BYTES;
		const parse = (v: Uint8Array | string): Json => parseDocument(textOf(skip === 0 ? v : bytesOf(v).subarray(skip)));
		switch (format) {
			case "plain":
			case "upsert":
				return this.json(format === "upsert", parse, jsonRules(o, PLAIN_RULES));
			case "debezium":
				return this.debezium(o, parse);
			case "debezium_mongo":
				return this.mongo(flag(o, "strong_schema", false), parse);
			case "maxwell":
				return this.maxwell(parse);
			case "canal":
				return this.canal(parse);
			default:
				throw notSupported(`FORMAT ${format.toUpperCase()}`);
		}
	}

	/** A row from the fields of a CSV record. */
	private csv(fields: readonly string[], names: readonly string[] | null): Row {
		let next = 0;
		return this.row((_, c) => {
			const text = names === null ? fields[next++] : fields[names.indexOf(c.name)];
			return text === undefined || text === "" ? null : valueFromText(c.type, text, "UTC");
		});
	}

	/** Reads the columns from an object, by their names. */
	private document(rules: JsonRules): (doc: Json) => Row {
		const readers = this.target.columns.map((c) => jsonReader(c.type, rules));
		return (doc) =>
			this.row((at, c) => {
				const v = fieldOf(doc, c.name);
				return v === undefined || v === JSON_NULL ? null : readers[at]!(v);
			});
	}

	/** A row without values. INCLUDE KEY can put the key into it. */
	private nothing(deleted: boolean): DecodedRow[] {
		return [{ row: new Array(this.target.columns.length).fill(null), deleted }];
	}

	private json(upsert: boolean, parse: (v: Uint8Array | string) => Json, rules: JsonRules): Decode {
		const one = this.document(rules);
		return (m) => {
			if (m.value === null || (upsert && m.value.length === 0)) return this.nothing(upsert);
			const doc = parse(m.value);
			return Array.isArray(doc) ? doc.map((x) => ({ row: one(x), deleted: false })) : insert(one(doc));
		};
	}

	/** Messages of which a function reads all columns at once. */
	private values(upsert: boolean, read: (message: Uint8Array, bad: (column: number, error: Error) => void) => Value[]): Decode {
		return (m) => {
			if (m.value === null || (upsert && m.value.length === 0)) return this.nothing(upsert);
			return insert(this.placed(read(bytesOf(m.value), (i, error) => this.bad(this.own[i]!, error))));
		};
	}

	/** Puts values of the own columns where they belong in a row. */
	private placed(values: readonly Value[]): Row {
		const row: Value[] = new Array(this.target.columns.length).fill(null);
		for (const [i, at] of this.own.entries()) row[at] = values[i]!;
		return row;
	}

	private avro(format: string, schema: AvroMessages): Decode {
		this.prepare = async (batch) => {
			const debezium = format === "debezium";
			await schema.prepare((batch.messages ?? []).flatMap((m) => (debezium ? [m.key, m.value] : [m.value])));
		};
		if (format !== "debezium") return this.values(format === "upsert", schema.reader(this.fields));
		const read = schema.events(this.fields);
		const readKey = schema.keyReader(this.fields);
		return (m) => {
			const key = () => (readKey === null || m.key === undefined || m.key === null ? null : this.placed(readKey(bytesOf(m.key))));
			if (m.value === null || m.value.length === 0) return this.tombstone(key());
			const { op, before, after } = read(bytesOf(m.value));
			const row = (v: readonly Value[] | null) => () => (v === null ? null : this.placed(v));
			return this.change(op, row(before), row(after), key);
		};
	}

	/**
	 * A message without a value follows a delete. In a topic that Kafka compacts it can be the only one left of the two,
	 * so it deletes the row with its key as well.
	 */
	private tombstone(key: Row | null): DecodedRow[] {
		return key === null || this.target.primaryKey.some((k) => key[k] === null) ? [] : [{ row: key, deleted: true }];
	}

	/** What a change event does. */
	private change(op: string, before: () => Row | null, after: () => Row | null, key: () => Row | null): DecodedRow[] {
		switch (op) {
			case "r":
			case "c":
			case "u": {
				const row = after();
				if (row === null) throw new Error("an event without the row after it");
				const old = op === "u" ? before() : null;
				if (old !== null) {
					// The key of a row can change too.
					const { primaryKey, columns } = this.target;
					const moved = primaryKey.some((k) => String(old[k]) !== String(row[k]) && columns[k]!.generatedSql === undefined);
					if (moved)
						return [
							{ row: old, deleted: true },
							{ row, deleted: false },
						];
				}
				return insert(row);
			}
			case "d": {
				const row = before() ?? key();
				if (row === null) throw new Error("a delete without the row before it");
				return [{ row, deleted: true }];
			}
			default:
				throw new Error(`unknown Debezium operation "${op}"`);
		}
	}

	/** Reads change events of Debezium, with or without their schema. */
	private events(parse: (v: Uint8Array | string) => Json, row: (v: Json) => Row | null, keyRow: (v: Json) => Row | null): Decode {
		const payload = (v: Uint8Array | string): Json => {
			const doc = parse(v);
			return fieldOf(doc, "payload") ?? doc;
		};
		return (m) => {
			const key = () => (m.key === undefined || m.key === null ? null : keyRow(payload(m.key)));
			if (m.value === null || m.value.length === 0) return this.tombstone(key());
			const event = payload(m.value);
			const op = fieldOf(event, "op");
			if (typeof op !== "string") throw new Error("an event of Debezium without `op`");
			const part = (name: string) => () => {
				const v = fieldOf(event, name);
				return v === undefined || v === JSON_NULL ? null : row(v);
			};
			return this.change(op, part("before"), part("after"), key);
		};
	}

	private debezium(o: ConnectorConfig["encodeOptions"], parse: (v: Uint8Array | string) => Json): Decode {
		const one = this.document(jsonRules(o, DEBEZIUM_RULES));
		const ignoreKey = flag(o, "ignore_key", false);
		return this.events(parse, one, ignoreKey ? () => null : one);
	}

	/** Change events of MongoDB, which have the document as text. */
	private mongo(strong: boolean, parse: (v: Uint8Array | string) => Json): Decode {
		const readers = this.target.columns.map((c) => mongoReader(c.type));
		const document = (v: Json): Json => (typeof v === "string" ? parseDocument(v) : v);
		const id = (v: Json | undefined, at: number): Value => {
			if (v === undefined || v === JSON_NULL) throw new Error("a document without `_id`");
			return readers[at]!(v);
		};
		const row = (v: Json): Row => {
			const doc = document(v);
			return this.row((at, c) => {
				if (c.name === "_id") return id(jsonField(doc, "_id"), at);
				if (!strong) return doc as Value;
				const field = jsonField(doc, c.name);
				return field === undefined || field === JSON_NULL ? null : readers[at]!(field);
			});
		};
		// A delete has the id only in the key, and there it is text too.
		const keyRow = (key: Json): Row =>
			this.row((at, c) => (c.name === "_id" ? id(jsonField(key, "_id") ?? document(jsonField(key, "id") ?? JSON_NULL), at) : null));
		return this.events(parse, row, keyRow);
	}

	private maxwell(parse: (v: Uint8Array | string) => Json): Decode {
		const one = this.document(PLAIN_RULES);
		return (m) => {
			if (m.value === null || m.value.length === 0) return [];
			const event = parse(m.value);
			const type = fieldOf(event, "type");
			const data = fieldOf(event, "data");
			if (data === undefined || !(type === "insert" || type === "update" || type === "delete" || type === "bootstrap-insert"))
				throw new Error("not a change of a row by Maxwell");
			return [{ row: one(data), deleted: type === "delete" }];
		};
	}

	private canal(parse: (v: Uint8Array | string) => Json): Decode {
		const one = this.document(CANAL_RULES);
		return (m) => {
			if (m.value === null || m.value.length === 0) return [];
			const event = parse(m.value);
			const ddl = fieldOf(event, "isDdl");
			if (typeof ddl !== "boolean") throw new Error("field `isDdl` not found in canal json");
			if (ddl) throw new Error("received a DDL message, please set `canal.instance.filter.query.dml` to true.");
			const type = fieldOf(event, "type");
			if (type !== "INSERT" && type !== "UPDATE" && type !== "DELETE") throw new Error("op field not found in canal json");
			const data = fieldOf(event, "data");
			if (!Array.isArray(data)) throw new Error("field `data` is missing for creating event");
			return data.map((x) => ({ row: one(x), deleted: type === "DELETE" }));
		};
	}
}

const TIMESTAMPTZ: Record<string, JsonRules["timestamptz"]> = {
	guess_number_unit: "guess",
	micro: "micro",
	milli: "milli",
	utc_string: "utc_string",
	utc_without_suffix: "utc_without_suffix",
};

/** What the options about JSON say about how to read it. */
export function jsonRules(o: ConnectorConfig["encodeOptions"], rules: JsonRules): JsonRules {
	const mode = oneOf(
		o,
		"timestamptz.handling.mode",
		["guess_number_unit", "micro", "milli", "utc_string", "utc_without_suffix"],
		"guess_number_unit",
	);
	return {
		...rules,
		timestamptz: TIMESTAMPTZ[mode]!,
		timestamp: oneOf(o, "timestamp.handling.mode", ["guess_number_unit", "milli"], "guess_number_unit") === "milli" ? "milli" : "guess",
		time: oneOf(o, "time.handling.mode", ["micro", "milli"], "micro"),
		decimalInBytes: oneOf(o, "bigint.unsigned.handling.mode", ["long", "precise"], "long") === "precise",
	};
}

export function csvOptions(o: ConnectorConfig["encodeOptions"]): { delimiter: string; header: boolean } {
	const text = o.delimiter ?? ",";
	const delimiter = text === "\\t" || text === "tab" ? "\t" : text === "semicolon" ? ";" : text;
	if (delimiter.length !== 1)
		throw new RisingWaveError(SqlState.InvalidParameterValue, `invalid delimiter "${text}": one character is expected`);
	return { delimiter, header: !flag(o, "without_header", false) };
}
