import { toJs, type ValueOptions } from "../engine/js-values.ts";
import { bindError, notSupported } from "../errors.ts";
import { DELETE, type Op, UPDATE_DELETE } from "../stream/chunk.ts";
import type { DataType } from "../types/data-type.ts";
import { type Key, type Row, rowKey, sameValues, type Value, valueToText } from "../types/value.ts";
import type { ConnectorColumn, SinkBatch, SinkChange, SinkConfig, SinkMessage } from "./connector.ts";
import type { FileAccess } from "./files.ts";
import { rowWriter, rowWriterWithSchema, styleOf } from "./json-encode.ts";
import { avroWriter, protobufWriter } from "./message-schema.ts";
import { flag } from "./options.ts";

/** What has become of a row in the end. */
interface Net {
	before: Row | null;
	after: Row | null;
}

/** Where the rows of a sink come from. */
interface Origin {
	readonly database: string;
	readonly table: string;
}

/** Writes the key or the value of a message. */
type Write = (row: Row) => string | Uint8Array | null;

const TEXT_KEYS = new Set(["varchar", "boolean", "int2", "int4", "int8", "int256", "serial"]);

type Change = { readonly before: Row | null; readonly after: Row | null };

const DEBEZIUM_TYPES: Partial<Record<DataType["kind"], readonly [type: string, name?: string]>> = {
	boolean: ["boolean"],
	int2: ["int16"],
	int4: ["int32"],
	int8: ["int64"],
	float4: ["float"],
	float8: ["double"],
	date: ["int32", "org.apache.kafka.connect.data.Date"],
	time: ["int64", "org.apache.kafka.connect.data.Time"],
	timestamp: ["int64", "org.apache.kafka.connect.data.Timestamp"],
	timestamptz: ["string", "io.debezium.time.ZonedTimestamp"],
	interval: ["string", "io.debezium.time.Interval"],
	bytea: ["bytes"],
	jsonb: ["string", "io.debezium.data.Json"],
};

const debeziumField = (c: ConnectorColumn) => {
	const [type, name] = DEBEZIUM_TYPES[c.type.kind] ?? ["string"];
	return { field: c.name, ...(name === undefined ? {} : { name }), optional: true, type };
};

/** Turns the changes of an epoch into what a sink takes. */
export class Encoder {
	private readonly config: SinkConfig;
	private readonly force: boolean;
	private readonly key: readonly number[];
	private readonly keyOf: (row: Row) => Key;
	private readonly same: (a: Row, b: Row) => boolean;
	private readonly object: (row: Row) => Record<string, unknown>;
	private message: ((c: Change) => SinkMessage[]) | null = null;

	private constructor(config: SinkConfig) {
		this.config = config;
		const { columns } = config;
		this.force = config.type === "append-only";
		this.key = config.primaryKey.map((n) => columns.findIndex((c) => c.name === n));
		const types = columns.map((c) => c.type);
		this.keyOf = rowKey(types, this.key.length === 0 ? columns.map((_, i) => i) : this.key);
		this.same = sameValues(types);
		this.object = this.reader({});
	}

	private reader(options: ValueOptions): (row: Row) => Record<string, unknown> {
		const convert = this.config.columns.map((c) => ({ name: c.name, f: toJs(c.type, options) }));
		return (row) => Object.fromEntries(convert.map((c, i) => [c.name, row[i] === null ? null : c.f(row[i]!)]));
	}

	/** Makes the encoder of a sink. Reads the schema of its messages, if they have one. */
	static async open(config: SinkConfig, source: Origin, files: FileAccess): Promise<Encoder> {
		const made = new Encoder(config);
		if (config.format !== "") made.message = await made.writer(source, files);
		return made;
	}

	batch(epoch: bigint, rows: readonly Row[], ops: readonly Op[]): SinkBatch {
		const changes = this.force ? this.added(rows, ops) : this.net(rows, ops);
		return {
			epoch,
			size: changes.length,
			changes: (options) => {
				const object = options === undefined ? this.object : this.reader(options);
				return changes.map(({ before, after }): SinkChange => {
					if (after === null) return { op: "delete", row: object(before!) };
					return before === null ? { op: "insert", row: object(after) } : { op: "update", row: object(after), before: object(before) };
				});
			},
			messages: () => {
				if (this.message === null) throw notSupported("writing messages without FORMAT ... ENCODE ...");
				return changes.flatMap(this.message);
			},
		};
	}

	/** For sinks that only add: new rows and the new versions of changed ones. */
	private added(rows: readonly Row[], ops: readonly Op[]): Change[] {
		return rows.flatMap((after, i) => (ops[i]! > 0 ? [{ before: null, after }] : []));
	}

	/** The difference an epoch makes for each key. */
	private net(rows: readonly Row[], ops: readonly Op[]): Change[] {
		const all = new Map<Key, Net>();
		for (const [i, row] of rows.entries()) {
			const key = this.keyOf(row);
			const op = ops[i]!;
			const net = all.get(key);
			if (op === DELETE || op === UPDATE_DELETE) {
				if (net === undefined) all.set(key, { before: row, after: null });
				// The new row with this key can come before the old one goes.
				else if (net.after !== null && this.same(net.after, row)) net.after = null;
				else if (net.before === null) net.before = row;
			} else if (net === undefined) all.set(key, { before: null, after: row });
			else net.after = row;
		}
		return [...all.values()].filter(
			(n) => (n.before !== null || n.after !== null) && !(n.before !== null && n.after !== null && this.same(n.before, n.after)),
		);
	}

	/** Finds out how the value of a message is written. */
	private async value(files: FileAccess, source: Origin): Promise<Write> {
		const { config } = this;
		const { columns, encode, encodeOptions } = config;
		switch (encode) {
			case "json":
				return this.json(source);
			case "avro":
				return avroWriter(config, files, columns, false);
			case "protobuf":
				return protobufWriter(config, files, columns);
			case "csv": {
				const delimiter = encodeOptions.delimiter ?? ",";
				const cell = (v: Value, i: number): string => {
					if (v === null) return "";
					const text = valueToText(columns[i]!.type, v, "UTC");
					return text === "" || text.includes(delimiter) || /["\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
				};
				return (row) => row.map(cell).join(delimiter);
			}
			case "text":
			case "bytes": {
				if (columns.length !== 1)
					throw bindError(`ENCODE ${encode.toUpperCase()} requires exactly one column, got ${columns.length} columns`);
				const { type } = columns[0]!;
				if (encode === "bytes" && type.kind !== "bytea")
					throw bindError(`ENCODE BYTES requires the column to be of type BYTEA, but got type ${type}`);
				return ([v]) => (v === null ? null : type.kind === "bytea" ? (v as Uint8Array) : valueToText(type, v!, "UTC"));
			}
			default:
				throw notSupported(`ENCODE ${encode.toUpperCase()} in a sink`);
		}
	}

	private json(source: Origin, only?: readonly number[]): Write {
		const { columns, format, encodeOptions } = this.config;
		// Messages of Debezium have a schema of their own.
		if (format === "debezium" || !flag(encodeOptions, "schemas.enable", false)) return rowWriter(columns, styleOf(this.config), only);
		return rowWriterWithSchema(`${source.database}.${source.table}`, columns, styleOf(this.config), only);
	}

	/** Finds out how the key of a message is written. */
	private async keys(files: FileAccess, source: Origin): Promise<Write> {
		const { config, key } = this;
		const { columns, encode, keyEncode } = config;
		if (keyEncode !== undefined) {
			const name = keyEncode.toUpperCase();
			if (keyEncode !== "text" && keyEncode !== "bytes")
				throw notSupported(`KEY ENCODE ${name}`, "There are KEY ENCODE TEXT and KEY ENCODE BYTES.");
			if (key.length !== 1) throw bindError(`KEY ENCODE ${name} expects only one primary key, but got ${key.length}`);
			const [at] = key as [number];
			const c = columns[at]!;
			if (keyEncode === "bytes") {
				if (c.type.kind !== "bytea") throw bindError(`The key encode is BYTES, but the primary key column ${c.name} has type ${c.type}`);
				return (row) => row[at] as Uint8Array | null;
			}
			if (!TEXT_KEYS.has(c.type.kind)) {
				throw bindError(
					`The key encode is TEXT, but the primary key column ${c.name} has type ${c.type}. The key encode TEXT requires the primary key column to be of type varchar, bool, small int, int, big int, serial or rw_int256.`,
				);
			}
			return (row) => (row[at] === null ? null : valueToText(c.type, row[at]!, "UTC"));
		}
		if (key.length === 0) return () => null;
		if (encode === "avro") {
			const write = await avroWriter(
				config,
				files,
				key.map((k) => columns[k]!),
				true,
			);
			return (row) => write(key.map((k) => row[k]!));
		}
		if (encode === "bytes") {
			const [at] = key as [number];
			return key.length === 1 && columns[at]!.type.kind === "bytea" ? (row) => row[at] as Uint8Array | null : () => null;
		}
		return encode === "json" || encode === "protobuf" ? this.json(source, key) : () => null;
	}

	private async writer(source: Origin, files: FileAccess): Promise<(c: Change) => SinkMessage[]> {
		const { config, key } = this;
		const { columns, format, encode, encodeOptions, keyEncode } = config;
		if (format === "upsert" && encode === "protobuf" && keyEncode === undefined)
			throw bindError("sink format/encode/key_encode unsupported: Upsert Protobuf None", "Add KEY ENCODE TEXT or KEY ENCODE BYTES.");
		if (format === "debezium" && keyEncode !== undefined)
			throw bindError(`sink format/encode/key_encode unsupported: Debezium Json ${keyEncode}`);
		const keyText = await this.keys(files, source);
		const value = await this.value(files, source);
		if (format === "plain") return ({ after }) => [{ key: keyText(after!), value: value(after!) }];
		if (format === "upsert")
			return ({ before, after }) => [{ key: keyText((after ?? before)!), value: after === null ? null : value(after) }];
		if (format !== "debezium") throw notSupported(`FORMAT ${format.toUpperCase()} in a sink`);
		const { database, table } = source;
		const named = (part: string) => `RisingWave.${database}.${table}.${part}`;
		const fields = columns.map(debeziumField);
		const row = (field: string) => ({ field, fields, name: named("Key"), optional: true, type: "struct" });
		const keySchema = JSON.stringify({ fields: key.map((k) => fields[k]!), name: named("Key"), optional: false, type: "struct" });
		const schema = JSON.stringify({
			fields: [
				row("before"),
				row("after"),
				{
					field: "source",
					fields: [
						{ field: "db", optional: false, type: "string" },
						{ field: "table", optional: true, type: "string" },
						{ field: "ts_ms", optional: false, type: "int64" },
					],
					name: named("Source"),
					optional: false,
					type: "struct",
				},
				{ field: "op", optional: false, type: "string" },
				{ field: "ts_ms", optional: false, type: "int64" },
			],
			name: named("Envelope"),
			optional: false,
			type: "struct",
		});
		const tombstone = encodeOptions.gen_tombstone !== "false";
		return ({ before, after }) => {
			const now = Date.now();
			const from = JSON.stringify({ db: database, table, ts_ms: now });
			const op = after === null ? "d" : before === null ? "c" : "u";
			const id = `{"payload":${keyText((after ?? before)!)},"schema":${keySchema}}`;
			const text = `{"payload":{"after":${after === null ? "null" : value(after)},"before":${before === null ? "null" : value(before)},"op":"${op}","source":${from},"ts_ms":${now}},"schema":${schema}}`;
			return after === null && tombstone
				? [
						{ key: id, value: text },
						{ key: id, value: null },
					]
				: [{ key: id, value: text }];
		};
	}
}
