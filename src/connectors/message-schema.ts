import { bindError, invalidParam, messageOf, notSupported, RisingWaveError, SqlState } from "../errors.ts";
import { DataType } from "../types/data-type.ts";
import type { Value } from "../types/value.ts";
import {
	type AvroRecord,
	type AvroSchema,
	avroColumns,
	compileRecord,
	FieldError,
	type MapMode,
	openAvroFile,
	parseAvro,
	recordWriter,
} from "./avro.ts";
import { ByteReader, ByteWriter } from "./bytes.ts";
import type { ConnectorColumn, ConnectorConfig } from "./connector.ts";
import type { FileAccess } from "./files.ts";
import { jsonSchemaColumns } from "./json-schema.ts";
import { flag, oneOf, required } from "./options.ts";
import { linkProto, type ProtoMessage, parseProto, type RawFile, readDescriptorSet } from "./proto-schema.ts";
import { type OnBad, protoColumns, protoReader, protoWriter } from "./protobuf.ts";
import {
	HEADER_BYTES,
	MissingSchema,
	type RegisteredSchema,
	readLocation,
	SchemaRegistry,
	schemaId,
	subjectOf,
} from "./schema-registry.ts";

type Format = Pick<ConnectorConfig, "options" | "format" | "encode" | "encodeOptions">;

/** Reads the value of a message into columns. */
type ReadValues = (message: Uint8Array, bad: OnBad) => Value[];

/** An event of Debezium. */
export interface ChangeEvent {
	readonly op: string;
	readonly before: Value[] | null;
	readonly after: Value[] | null;
}

/** The schema that messages of a source or a sink are written with. */
export interface MessageSchema {
	readonly columns: readonly ConnectorColumn[];
	/** Columns of the primary key, when the schema tells. */
	readonly key?: readonly string[];
}

const text = (b: Uint8Array): string => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString("utf8");

/** Gives errors in a schema the code and the place that a user needs. */
async function guard<T>(what: string, f: () => T | Promise<T>): Promise<T> {
	try {
		return await f();
	} catch (error) {
		if (error instanceof RisingWaveError) throw error;
		throw new RisingWaveError(SqlState.ConnectorError, `${what}: ${messageOf(error)}`, { cause: error });
	}
}

/** Where the schema is, or null when no option names one. */
function place(o: Format["encodeOptions"]): "location" | "registry" | null {
	const registry = o["schema.registry"] !== undefined;
	const location = o["schema.location"] !== undefined;
	if (registry && location) throw bindError("only need either the schema location or the schema registry");
	if (!registry && o["schema.registry.name.strategy"] !== undefined)
		throw bindError("schema registry name strategy only works with schema registry enabled");
	return registry ? "registry" : location ? "location" : null;
}

const topicOf = ({ options }: Format): string => options.topic ?? options["kafka.topic"] ?? required(options, "topic");

/** True when the columns can come from a schema. */
export function hasSchema(encode: string, o: Readonly<Record<string, unknown>>): boolean {
	if (encode === "avro" || encode === "protobuf") return true;
	return encode === "json" && (o["schema.registry"] !== undefined || o["schema.location"] !== undefined);
}

const typed = (s: RegisteredSchema, type: string): RegisteredSchema => {
	if (s.type !== type) throw bindError(`the schema in the registry is ${s.type} and not ${type}`);
	return s;
};

const avroOf = (s: RegisteredSchema): AvroSchema => parseAvro(typed(s, "AVRO").text, [...s.references.values()]);

const record = (s: AvroSchema): AvroRecord => {
	if (s.kind !== "record") throw new Error("schema invalid, record type required at top level of the schema.");
	return s;
};

/** The rows inside of an event of Debezium. */
function rowOf(envelope: AvroRecord): AvroRecord {
	const field = envelope.fields.find((f) => f.name === "before");
	if (field === undefined) throw new Error("the schema has no field `before`, so it is not one of Debezium");
	const inner = field.schema.kind === "union" ? field.schema.branches.find((b) => b.kind === "record") : field.schema;
	return record(inner ?? field.schema);
}

/** Avro messages. */
export class AvroMessages implements MessageSchema {
	readonly columns: readonly ConnectorColumn[];
	readonly key?: readonly string[];
	private readonly registry: SchemaRegistry | null;
	private readonly value: AvroRecord;
	private readonly keySchema: AvroRecord | null;
	/** What messages were written with, by number. An error is what stands in the way of reading them. */
	private readonly writers = new Map<number, AvroSchema | Error>();
	private readonly readers = new Map<string, (r: ByteReader) => Value[]>();

	private constructor(
		registry: SchemaRegistry | null,
		value: AvroRecord,
		keySchema: AvroRecord | null,
		columns: readonly ConnectorColumn[],
	) {
		this.registry = registry;
		this.value = value;
		this.keySchema = keySchema;
		this.columns = columns;
		if (keySchema !== null) this.key = keySchema.fields.map((f) => f.name);
	}

	static async open(f: Format, files: FileAccess): Promise<AvroMessages> {
		const o = f.encodeOptions;
		const maps = oneOf<MapMode>(o, "map.handling.mode", ["map", "jsonb"], "map");
		const where = place(o);
		if (o["aws.glue.schema_arn"] !== undefined) throw notSupported("the schema registry of AWS Glue");
		if (where === null) throw bindError("missing field `schema.registry` in options of FORMAT ... ENCODE AVRO");
		if (where === "location") {
			if (f.format === "debezium") throw bindError("schema location for DEBEZIUM_AVRO row format is not supported");
			if (!flag(o, "with_deprecated_file_header", false))
				throw notSupported(
					"avro without schema registry",
					"Use `schema.registry`. Messages that are whole Avro files can be read with `with_deprecated_file_header = 'true'`.",
				);
			const bytes = await readLocation(o["schema.location"]!, files);
			return guard("cannot use the Avro schema", () => {
				const value = record(parseAvro(text(bytes)));
				return new AvroMessages(null, value, null, avroColumns(value, maps));
			});
		}
		const registry = await SchemaRegistry.open(o, files);
		const topic = topicOf(f);
		const value = await registry.latest(subjectOf(o, topic, false));
		const debezium = f.format === "debezium";
		if (!debezium && o["key.message"] !== undefined) throw bindError(`unused FORMAT ENCODE option: key.message='${o["key.message"]}'`);
		const key = debezium && !flag(o, "ignore_key", false) ? await registry.latest(subjectOf(o, topic, true)) : null;
		return guard("cannot use the Avro schema", () => {
			const schema = record(avroOf(value));
			const out = new AvroMessages(
				registry,
				schema,
				key === null ? null : record(avroOf(key)),
				avroColumns(debezium ? rowOf(schema) : schema, maps),
			);
			out.writers.set(value.id, out.value);
			if (key !== null) out.writers.set(key.id, out.keySchema!);
			return out;
		});
	}

	/**
	 * Fetches the schemas that messages were written with, if they are not known yet. It fails when the
	 * registry cannot be asked, and then the messages are read again later. A schema that is not there
	 * or that cannot be used concerns only the messages that need it.
	 */
	async prepare(messages: Iterable<Uint8Array | string | null | undefined>): Promise<void> {
		if (this.registry === null) return;
		const asked = new Set<number>();
		for (const m of messages) {
			if (typeof m === "string" || m === null || m === undefined || m.length < HEADER_BYTES || m[0] !== 0) continue;
			const id = schemaId(m);
			const known = this.writers.get(id);
			if (asked.has(id) || (known !== undefined && !(known instanceof MissingSchema))) continue;
			asked.add(id);
			const found = await this.registry.byId(id).catch((error: Error) => {
				if (error instanceof MissingSchema) return error;
				throw error;
			});
			this.writers.set(
				id,
				found instanceof Error ? found : await guard("cannot use the Avro schema", () => avroOf(found)).catch((e: Error) => e),
			);
		}
	}

	/** Reads some fields of a message, with the schema it was written with. */
	private read(name: string, message: Uint8Array, reader: AvroRecord, wanted: readonly ConnectorColumn[]): Value[] {
		if (this.registry === null) {
			const file = openAvroFile(message);
			return compileRecord(record(file.schema), reader, wanted)(new ByteReader(file.data));
		}
		const id = schemaId(message);
		const key = `${name}${id}`;
		let read = this.readers.get(key);
		if (read === undefined) {
			const writer = this.writers.get(id);
			if (writer === undefined) throw new Error(`the schema ${id} is not known`);
			if (writer instanceof Error) throw writer;
			read = compileRecord(record(writer), reader, wanted);
			this.readers.set(key, read);
		}
		return read(new ByteReader(message, HEADER_BYTES));
	}

	reader(columns: readonly ConnectorColumn[]): ReadValues {
		return (m) => this.read("value", m, this.value, columns);
	}

	events(columns: readonly ConnectorColumn[]): (m: Uint8Array) => ChangeEvent {
		const row = DataType.struct(columns);
		const wanted = [
			{ name: "op", type: DataType.varchar },
			{ name: "before", type: row },
			{ name: "after", type: row },
		];
		return (m) => {
			const [op, before, after] = this.read("event", m, this.value, wanted);
			return { op: op as string, before: before as Value[] | null, after: after as Value[] | null };
		};
	}

	/** Reads the key of a change event into the columns it has. Null when keys are not to be read. */
	keyReader(columns: readonly ConnectorColumn[]): ((m: Uint8Array) => Value[]) | null {
		const { keySchema } = this;
		return keySchema === null ? null : (m) => this.read("key", m, keySchema, columns);
	}
}

/** Protobuf messages. */
export class ProtobufMessages implements MessageSchema {
	readonly columns: readonly ConnectorColumn[];
	private readonly message: ProtoMessage;
	private readonly asJson: ReadonlySet<string>;
	/** Number of the schema in the registry, or null without one. */
	private readonly id: number | null;

	private constructor(message: ProtoMessage, id: number | null, asJson: ReadonlySet<string>, columns: readonly ConnectorColumn[]) {
		this.message = message;
		this.id = id;
		this.asJson = asJson;
		this.columns = columns;
	}

	/** Without `columns` only writing is wanted, for which a message may contain itself. */
	static async open(f: Format, files: FileAccess, columns = true): Promise<ProtobufMessages> {
		const o = f.encodeOptions;
		const name = required(o, "message");
		const asJson = new Set(
			(o.messages_as_jsonb ?? "")
				.split(",")
				.map((n) => n.trim())
				.filter((n) => n !== ""),
		);
		const where = place(o);
		if (where === null) throw bindError("missing field `schema.registry` or `schema.location` in options of FORMAT ... ENCODE PROTOBUF");
		let id: number | null = null;
		let parsed: () => Map<string, RawFile>;
		if (where === "registry") {
			const registry = await SchemaRegistry.open(o, files);
			const found = typed(await registry.latest(subjectOf(o, topicOf(f), false)), "PROTOBUF");
			id = found.id;
			parsed = () =>
				new Map([...found.references].map(([n, t]): [string, RawFile] => [n, parseProto(t)]).concat([["", parseProto(found.text)]]));
		} else {
			const bytes = await readLocation(o["schema.location"]!, files);
			parsed = () => (o["schema.location"]!.endsWith(".proto") ? new Map([["", parseProto(text(bytes))]]) : readDescriptorSet(bytes));
		}
		return guard("cannot use the Protobuf schema", () => {
			const message = linkProto(parsed()).get(name);
			if (message === undefined) throw new Error(`message \`${name}\` is not defined in the Protobuf schema`);
			return new ProtobufMessages(message, id, asJson, columns ? protoColumns(message, asJson) : []);
		});
	}

	reader(columns: readonly ConnectorColumn[]): ReadValues {
		const read = protoReader(this.message, columns, this.asJson);
		return (m, bad) => read(m, this.id === null ? 0 : this.start(m), bad);
	}

	/** Moves over the header, which also has the place of the message in its file. */
	private start(m: Uint8Array): number {
		schemaId(m);
		const r = new ByteReader(m, HEADER_BYTES);
		for (let n = r.small(); n > 0; n--) r.small();
		return r.at;
	}

	writer(columns: readonly ConnectorColumn[]): (row: readonly Value[]) => Uint8Array {
		const write = protoWriter(columns, this.message);
		const { path } = this.message;
		return (row) => {
			const w = new ByteWriter();
			if (this.id !== null) {
				header(w, this.id);
				if (path.length === 1 && path[0] === 0) w.byte(0);
				else for (const n of [path.length, ...path]) w.zigzag(n);
			}
			write(w, row);
			return w.finish();
		};
	}
}

const header = (w: ByteWriter, id: number) =>
	w
		.byte(0)
		.byte(id >>> 24)
		.byte((id >>> 16) & 0xff)
		.byte((id >>> 8) & 0xff)
		.byte(id & 0xff);

/** JSON messages with a schema, which only gives the columns. */
class JsonMessages implements MessageSchema {
	readonly columns: readonly ConnectorColumn[];

	constructor(columns: readonly ConnectorColumn[]) {
		this.columns = columns;
	}

	static async open(f: Format, files: FileAccess): Promise<JsonMessages> {
		const o = f.encodeOptions;
		if (place(o) === "location") {
			const bytes = await readLocation(o["schema.location"]!, files);
			return guard("cannot use the JSON Schema", () => new JsonMessages(jsonSchemaColumns(text(bytes))));
		}
		const registry = await SchemaRegistry.open(o, files);
		const found = await registry.latest(subjectOf(o, topicOf(f), false));
		return guard("cannot use the JSON Schema", () => new JsonMessages(jsonSchemaColumns(typed(found, "JSON").text, found.references)));
	}
}

/** Finds the schema that FORMAT ... ENCODE ... names. */
export function openSchema(f: Format, files: FileAccess): Promise<MessageSchema> {
	return f.encode === "avro"
		? AvroMessages.open(f, files)
		: f.encode === "protobuf"
			? ProtobufMessages.open(f, files)
			: JsonMessages.open(f, files);
}

/** Checks the columns of a sink, and says which one does not fit. */
async function fitting<T>(f: () => T): Promise<T> {
	try {
		return f();
	} catch (error) {
		if (error instanceof FieldError) throw new RisingWaveError(SqlState.ConnectorError, error.message, { cause: error });
		throw error;
	}
}

/** A function that writes rows as Avro, with the newest schema of the registry. */
export async function avroWriter(
	f: Format,
	files: FileAccess,
	columns: readonly ConnectorColumn[],
	key: boolean,
): Promise<(row: readonly Value[]) => Uint8Array> {
	const o = f.encodeOptions;
	if (o["schema.registry"] === undefined) throw invalidParam("schema.registry", "`schema.registry` is required");
	const registry = await SchemaRegistry.open(o, files);
	const found = await registry.latest(subjectOf(o, topicOf(f), key));
	const schema = await guard("cannot use the Avro schema", () => avroOf(found));
	return fitting(() => {
		const write = recordWriter(columns, schema);
		return (row) => {
			const w = header(new ByteWriter(), found.id);
			write(w, row);
			return w.finish();
		};
	});
}

/** A function that writes rows as Protobuf. */
export async function protobufWriter(
	f: Format,
	files: FileAccess,
	columns: readonly ConnectorColumn[],
): Promise<(row: readonly Value[]) => Uint8Array> {
	const schema = await ProtobufMessages.open(f, files, false);
	return fitting(() => schema.writer(columns));
}
