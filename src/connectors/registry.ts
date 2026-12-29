import { type Catalog, notFound } from "../catalog/catalog.ts";
import type { ColumnInfo, SinkObject, SourceObject, SourceSpec, TableObject } from "../catalog/objects.ts";
import { bindError, invalidParam, notSupported, RisingWaveError, refused, SqlState } from "../errors.ts";
import { hasVariant } from "../plan/keys.ts";
import type { BindSession } from "../plan/session.ts";
import type { CreateTable, SqlOption } from "../sql/ast.ts";
import type { Ingest } from "../stream/ingest.ts";
import { DataType } from "../types/data-type.ts";
import { kindOfConnection, withConnection } from "./connections.ts";
import type { ConnectorConfig, SinkConfig, SinkConnector, SourceConnector } from "./connector.ts";
import { datagen } from "./datagen.ts";
import { Decoder, INCLUDED } from "./decode.ts";
import { Encoder } from "./encode.ts";
import { FileAccess, filesSink, filesSource } from "./files.ts";
import { checkBrokers, kafkaSink, kafkaSource } from "./kafka.ts";
import { hasSchema, type MessageSchema, openSchema } from "./message-schema.ts";
import { nexmark } from "./nexmark.ts";
import { ignoresDeletes, oneOf, whole } from "./options.ts";
import { SchemaRegistry } from "./schema-registry.ts";

export interface ConnectorOptions {
	/**
	 * Lets SQL read and write files with the connectors `posix_fs` and `fs`: the directory they
	 * may use, or true for all files of this machine. Default false.
	 */
	readonly files?: string | boolean;
}

type Spec = Omit<SourceSpec, "include">;
type Options = Readonly<Record<string, SqlOption>>;

/** How secrets are looked up for an object. */
interface Names {
	readonly database: string;
	readonly searchPath: readonly string[];
	readonly owner: string;
	/** Numbers of the functions, connections and secrets of the object. */
	readonly uses?: readonly number[];
}

const FORMATS = new Set(["native", "plain", "upsert", "debezium", "debezium_mongo", "maxwell", "canal"]);

/** Options in the WITH clause of a source or a table that are not for the connector. */
const GENERAL_OPTIONS = [
	"connector",
	"source_rate_limit",
	"dml_rate_limit",
	"backfill_rate_limit",
	"retention_seconds",
	"commit_checkpoint_interval",
	"appendonly",
];

/** What FORMAT and ENCODE take in brackets. A star stands for the rest of a name. */
const FORMAT_OPTIONS: Readonly<Record<string, readonly string[]>> = { debezium: ["ignore_key"], debezium_mongo: ["strong_schema"] };
const SCHEMA_OPTIONS = [
	"schema.location",
	"schema.registry*",
	"message",
	"key.message",
	"region",
	"endpoint_url",
	"access_key",
	"secret_key",
	"session_token",
	"arn",
	"external_id",
	"profile",
	"s3.*",
	"aws.*",
];
const ENCODE_OPTIONS: Readonly<Record<string, readonly string[]>> = {
	json: [
		...SCHEMA_OPTIONS,
		"timestamptz.handling.mode",
		"timestamp.handling.mode",
		"time.handling.mode",
		"bigint.unsigned.handling.mode",
		"handle_toast_columns",
	],
	avro: [...SCHEMA_OPTIONS, "map.handling.mode", "with_deprecated_file_header"],
	protobuf: [...SCHEMA_OPTIONS, "messages_as_jsonb"],
	csv: ["delimiter", "without_header"],
};

/** Connectors of RisingWave that are not here. */
const MISSING = new Set([
	"pulsar",
	"kinesis",
	"google_pubsub",
	"nats",
	"mqtt",
	"s3",
	"s3_v2",
	"gcs",
	"azblob",
	"iceberg",
	"postgres-cdc",
	"mysql-cdc",
	"sqlserver-cdc",
	"mongodb-cdc",
	"citus-cdc",
	"jdbc",
	"postgres",
	"redis",
	"elasticsearch",
	"opensearch",
	"clickhouse",
	"starrocks",
	"doris",
	"deltalake",
	"bigquery",
	"cassandra",
	"mongodb",
	"dynamodb",
	"snowflake",
	"sqlserver",
	"turbopuffer",
	"http",
]);

const quoted = (names: Iterable<string>) => `[${[...names].map((n) => `"${n}"`).join(", ")}]`;

/** The connectors that sources and sinks can name. */
export class Connectors {
	private readonly catalog: Catalog;
	private readonly files: FileAccess;
	private readonly sources = new Map<string, SourceConnector>();
	private readonly sinks = new Map<string, SinkConnector>();

	constructor(catalog: Catalog, options: ConnectorOptions = {}) {
		this.catalog = catalog;
		const files = new FileAccess(options.files ?? false);
		this.files = files;
		this.sources.set("datagen", datagen).set("nexmark", nexmark).set("posix_fs", filesSource(files)).set("kafka", kafkaSource(files));
		this.sinks
			.set("blackhole", { followsSchema: true, open: () => ({ write: () => {} }) })
			.set("fs", filesSink(files))
			.set("kafka", kafkaSink(files));
	}

	addSource(name: string, connector: SourceConnector): void {
		this.sources.set(name, connector);
	}

	addSink(name: string, connector: SinkConnector): void {
		this.sinks.set(name, connector);
	}

	source(name: string): SourceConnector {
		const found = this.sources.get(name);
		if (found !== undefined) return found;
		if (MISSING.has(name))
			throw notSupported(`connector ${name}`, `There are ${[...this.sources.keys()].join(", ")}. Others can be added with \`addSource\`.`);
		throw bindError(`connector "${name}" is not supported, accept ${quoted(this.sources.keys())}`);
	}

	sink(name: string): SinkConnector {
		const found = this.sinks.get(name);
		if (found !== undefined) return found;
		if (MISSING.has(name))
			throw notSupported(
				`a sink with connector ${name}`,
				`There are ${[...this.sinks.keys()].join(", ")}. Others can be added with \`addSink\`.`,
			);
		throw bindError(`unsupported sink type ${name}`);
	}

	/**
	 * The options with those of the connection they name. The connection and the secrets are noted,
	 * so that they are not dropped before what uses them.
	 */
	merged(session: BindSession, options: Options, wanted = String(options.connector ?? "").toLowerCase()): Options {
		const { connection, ...rest } = options;
		for (const v of Object.values(rest)) {
			if (typeof v === "string") continue;
			const secret = this.catalog.named("secret", v.secret, session);
			if (secret === undefined) throw notFound("secret", v.secret);
			session.usedObjects.add(secret.id);
		}
		if (connection === undefined) return options;
		if (typeof connection !== "string") throw bindError("a connection cannot be a secret");
		const found = this.catalog.named("connection", connection.split("."), session);
		if (found === undefined) throw new RisingWaveError(SqlState.UndefinedObject, `connection not found: ${connection}`);
		for (const id of [found.id, ...(found.uses ?? [])]) session.usedObjects.add(id);
		return withConnection(rest, found, wanted);
	}

	/** Checks a connection by making use of it. */
	async checkConnection(session: BindSession, options: Options, names: Names): Promise<void> {
		const kind = kindOfConnection(options);
		const resolved = this.resolve(this.merged(session, options), names);
		if (kind === "kafka")
			await checkBrokers(
				{ name: "connection", options: resolved, format: "native", encode: "native", encodeOptions: {}, columns: [] },
				this.files,
			);
		else await (await SchemaRegistry.open(resolved, this.files)).check();
	}

	/** Puts the values of secrets in place of their names. */
	private resolve(options: Options, o: Names): Record<string, string> {
		const names = { database: o.database, searchPath: o.searchPath, user: o.owner };
		const { objects } = this.catalog;
		return Object.fromEntries(
			Object.entries(options).map(([k, v]) => {
				if (typeof v === "string") return [k, v];
				// The secret can be in another schema by now.
				const used = o.uses?.map((id) => objects.get(id)).find((s) => s?.kind === "secret" && s.name === v.secret.at(-1));
				const secret = used?.kind === "secret" ? used : this.catalog.named("secret", v.secret, names);
				if (secret === undefined) throw new RisingWaveError(SqlState.UndefinedObject, `secret not found: ${v.secret.join(".")}`);
				return [k, secret.value];
			}),
		);
	}

	/** How a table or source is fed. Null for a table that only statements write to. */
	spec(session: BindSession, stmt: CreateTable): Spec | null {
		const options = this.merged(session, stmt.with);
		const { connector } = options;
		if (connector === undefined) {
			if (stmt.include.length > 0) throw bindError("INCLUDE should be used with a connector");
			if (stmt.source || stmt.format !== undefined) throw bindError("missing field `connector` in the WITH clause");
			return null;
		}
		const name = String(connector).toLowerCase();
		const { formats } = this.source(name);
		const given = stmt.format;
		let format = given?.format.toLowerCase() ?? "native";
		let encode = given?.encode.toLowerCase() ?? "native";
		if (format === "none") format = "native";
		if (encode === "none") encode = "native";
		if (formats === undefined) {
			if (given !== undefined && !FORMATS.has(format)) throw notSupported(`FORMAT ${format.toUpperCase()}`);
		} else {
			if (given === undefined && formats.native === undefined)
				throw new RisingWaveError(SqlState.SyntaxError, `connector ${name} needs FORMAT ... ENCODE ...`);
			const shown = (s: string) =>
				s
					.split("_")
					.map((w) => w[0]!.toUpperCase() + w.slice(1))
					.join("");
			if (formats[format] === undefined) throw bindError(`connector ${name} does not support format ${shown(format)}`);
			if (!formats[format]!.includes(encode))
				throw bindError(`connector ${name} does not support format ${shown(format)} with encode ${shown(encode)}`);
		}
		if (stmt.source && ["debezium", "debezium_mongo", "maxwell", "canal"].includes(format))
			throw bindError(`can't CREATE SOURCE with FORMAT ${format.toUpperCase()}.`, "use CREATE TABLE instead");
		if (given?.keyEncode !== undefined)
			throw new RisingWaveError(SqlState.SyntaxError, "key encode clause is not supported in source schema");
		const encodeOptions = this.merged(session, given?.options ?? {}, "schema_registry");
		const external = hasSchema(encode, encodeOptions);
		if (stmt.wildcard !== undefined && !external) {
			throw refused(
				"Wildcard in user-defined schema is only allowed when there exists columns from external schema",
				"Remove the wildcard or use a source with external schema",
			);
		}
		if (stmt.columns.length === 0 && stmt.include.length === 0 && !external)
			throw bindError("Schema definition is required, either from SQL or schema registry.");
		if (encode !== "json" && encode !== "native" && stmt.include.some((i) => i.source === "payload"))
			throw bindError(`INCLUDE payload is only allowed when using ENCODE JSON, but got ENCODE ${encode.toUpperCase()}`);
		return { connector: name, options, format, encode, encodeOptions };
	}

	/** The schema that the messages of a source have. Null when only SQL tells its columns. */
	async schema(spec: Spec, names: Names): Promise<MessageSchema | null> {
		if (!hasSchema(spec.encode, spec.encodeOptions)) return null;
		return openSchema(
			{ ...spec, options: this.resolve(spec.options, names), encodeOptions: this.resolve(spec.encodeOptions, names) },
			this.files,
		);
	}

	/** What reads the messages of a source. */
	decoder(o: SourceObject | TableObject, onError: (message: string) => void, ingest?: Ingest): Promise<Decoder> {
		return Decoder.open({ ...o, spec: o.connector!, onError, ingest }, this.config(o), this.files);
	}

	/** What writes the messages of a sink, which reads from the named relation. */
	encoder(sink: SinkObject, table: string): Promise<Encoder> {
		return Encoder.open(this.sinkConfig(sink), { database: sink.database, table }, this.files);
	}

	/** Options of FORMAT ... ENCODE ... that mean nothing here. */
	unknownOptions({ format, encode, encodeOptions }: Spec): string[] {
		const known = [...(FORMAT_OPTIONS[format] ?? []), ...(ENCODE_OPTIONS[encode] ?? [])];
		return Object.keys(encodeOptions).filter(
			(name) => !known.some((k) => (k.endsWith("*") ? name.startsWith(k.slice(0, -1)) : k === name)),
		);
	}

	/** Checks that a connector knows the options it is given. */
	private known({ connector, options }: Spec): void {
		const { options: own } = this.source(connector);
		if (own === undefined) return;
		const unknown = Object.entries(options).filter(([name]) => !own.includes(name) && !GENERAL_OPTIONS.includes(name));
		if (unknown.length > 0)
			throw invalidParam(
				unknown[0]![0],
				`Unknown fields in the WITH clause: {${unknown.map(([name, value]) => `"${name}": ${typeof value === "string" ? `"${value}"` : "secret"}`).join(", ")}}`,
			);
	}

	/** True when all readers of a source can see the same rows, from where it was made. */
	shareable(spec: Spec): boolean {
		return this.source(spec.connector).start !== undefined;
	}

	/** Where a source starts, by split. */
	async start(o: SourceObject): Promise<Record<string, string>> {
		return Object.fromEntries((await this.source(o.connector.connector).start?.(this.config(o))) ?? []);
	}

	/** What a source tells in hidden columns, when INCLUDE does not ask for it. */
	hidden(spec: Spec, stmt: CreateTable, shared: boolean): { readonly source: string; readonly info: ColumnInfo }[] {
		const sources = this.source(spec.connector).hidden?.(shared) ?? [];
		return sources
			.filter((s) => !stmt.include.some((i) => i.source === s))
			.map((source) => ({ source, info: { name: `_rw_${spec.connector}_${source}`, type: INCLUDED[source]!, hidden: true } }));
	}

	/** The columns that INCLUDE adds. */
	included(spec: Spec, stmt: CreateTable): ColumnInfo[] {
		const { includes } = this.source(spec.connector);
		if (stmt.include.length > 0 && (includes === undefined || includes.length === 0))
			throw bindError(`Connector ${spec.connector} accepts no additional column`);
		return stmt.include.map((i): ColumnInfo => {
			if (!includes!.includes(i.source))
				throw bindError(
					`additional column type ${i.source} is not supported for connector ${spec.connector}, acceptable column types: ${quoted(includes!)}`,
				);
			if (i.inner !== undefined && i.source !== "header") throw bindError(`INCLUDE ${i.source} does not take a field`);
			const type = i.source === "header" && i.inner !== undefined ? (i.type ?? DataType.bytea) : INCLUDED[i.source]!;
			const name =
				i.alias ??
				[
					"_rw",
					spec.connector,
					i.source,
					...(i.inner === undefined ? [] : [i.inner]),
					...(i.type === undefined ? [] : [String(i.type)]),
				].join("_");
			return { name, type, hidden: false };
		});
	}

	/** Where the columns of INCLUDE are, when the first is at `from`. */
	places(spec: Spec | null, stmt: CreateTable, from: number): SourceSpec["include"] {
		if (spec === null) return [];
		return stmt.include.map((i, at) => ({ column: from + at, source: i.source, ...(i.inner === undefined ? {} : { inner: i.inner }) }));
	}

	/** What a connector is told about a source. */
	config(o: SourceObject | TableObject): ConnectorConfig {
		const spec = o.connector!;
		return {
			name: o.name,
			options: this.resolve(spec.options, o),
			format: spec.format,
			encode: spec.encode,
			encodeOptions: this.resolve(spec.encodeOptions, o),
			columns: Decoder.columnsOf({ ...o, spec }),
		};
	}

	/** Checks a source or a table with a connector when it is created. */
	async check(o: SourceObject | TableObject): Promise<void> {
		if (o.connector === undefined) return;
		const variant = o.columns.find((c) => hasVariant(c.type));
		if (variant !== undefined)
			throw new RisingWaveError(
				SqlState.FeatureNotSupported,
				`Not supported: VARIANT column "${variant.name}" is not supported for this source encoding yet`,
			);
		this.known(o.connector);
		this.checkKey(o, o.connector);
		if (o.connector.format === "debezium_mongo") checkMongo(o, o.connector);
		const config = this.config(o);
		await this.decoder(o, () => {});
		whole(config.options, "source_rate_limit", 0);
		await this.source(o.connector.connector).check?.(config);
	}

	/** Checks that rows can be found by the key that the messages of a format have. */
	private checkKey(o: SourceObject | TableObject, { format, encode, include }: SourceSpec): void {
		if (format === "plain" || format === "native" || format === "debezium_mongo") return;
		const name = format.toUpperCase();
		if (format === "upsert") {
			const key = include.find((i) => i.source === "key")?.column;
			const hint = `For FORMAT ${name} ENCODE ${encode.toUpperCase()}, INCLUDE KEY must be specified and the key column must be used as primary key, such as CREATE TABLE t (PRIMARY KEY (rw_key)) INCLUDE KEY AS rw_key WITH (...) FORMAT ${name} ENCODE ${encode.toUpperCase()}.`;
			if (key === undefined) throw bindError("INCLUDE KEY clause not set", hint);
			const column = o.columns[key]!.name;
			if (o.primaryKey.length === 0) throw bindError(`Primary key must be specified to ${column}`, hint);
			if (o.primaryKey.length !== 1 || o.primaryKey[0] !== key) throw bindError(`Only "${column}" can be used as primary key`, hint);
			return;
		}
		if (include.length > 0)
			throw bindError(`FORMAT ${name} forbids additional columns, but got ${quoted(include.map((i) => o.columns[i.column]!.name))}`);
		if (o.primaryKey.length === 0)
			throw bindError(
				`Primary key must be specified when creating source with FORMAT ${name}${format === "debezium" ? "" : " ENCODE JSON"}.`,
			);
	}

	/** What a connector is told about a sink. */
	sinkConfig(sink: SinkObject): SinkConfig {
		const columns = sink.columns.filter((c) => !c.hidden).map(({ name, type }) => ({ name, type }));
		const encode = sink.into === undefined && sink.format === "" ? this.sink(sink.connector).encode : undefined;
		return {
			name: sink.name,
			options: this.resolve(sink.options, sink),
			format: encode === undefined ? sink.format : sink.type === "append-only" ? "plain" : sink.type,
			encode: encode ?? sink.encode,
			// Sinks with `type = '...'` and no FORMAT write timestamps with a time zone as they always did.
			encodeOptions: encode === undefined ? this.resolve(sink.encodeOptions, sink) : { "timestamptz.handling.mode": "utc_without_suffix" },
			...(sink.keyEncode === undefined ? {} : { keyEncode: sink.keyEncode }),
			columns,
			type: sink.type,
			primaryKey: sink.primaryKey.map((k) => columns[k]!.name),
		};
	}

	/** Finds out what kind of changes a sink takes, and checks that the query can give them. */
	kindOfSink(options: Options, given: { readonly format: string; readonly options: Options } | undefined, appendOnly: boolean): string {
		const type = options.type === undefined ? undefined : String(options.type);
		if (type !== undefined && !["append-only", "upsert", "debezium", "retract"].includes(type))
			throw invalidParam("type", `sink type unsupported: ${type}`);
		const wanted =
			given === undefined ? (type ?? (appendOnly ? "append-only" : "upsert")) : given.format === "plain" ? "append-only" : given.format;
		const place =
			given === undefined && this.sinks.get(String(options.connector))?.formats === undefined ? "WITH options" : "FORMAT ENCODE options";
		const force = ignoresDeletes(options) || (given !== undefined && ignoresDeletes(given.options));
		if (force && wanted === "debezium")
			throw bindError(
				"Retract sink type does not support `ignore_delete`. Please use `type = 'append-only'` or `type = 'upsert'` instead.",
			);
		if (wanted === "append-only" && !appendOnly && !force) {
			throw bindError(
				`The sink of retract stream cannot be append-only. Please add "force_append_only='true'" in ${place} to force the sink to be append-only. Notice that this will cause the sink executor to drop DELETE messages and convert UPDATE messages to INSERT.`,
			);
		}
		return wanted;
	}

	async checkSink(sink: SinkObject): Promise<void> {
		if (sink.into !== undefined) return;
		if (sink.connector !== "blackhole" && sink.columns.some((c) => !c.hidden && hasVariant(c.type)))
			throw notSupported("sinking VARIANT columns", "Cast the VARIANT columns to VARCHAR or JSONB.");
		const connector = this.sink(sink.connector);
		const { formats } = connector;
		if (sink.format !== "") {
			if (formats === undefined) {
				if (sink.connector === "blackhole") throw bindError("connector blackhole is not supported by FORMAT ... ENCODE ... syntax");
			} else if (!(formats[sink.format] ?? []).includes(sink.encode)) {
				throw bindError(`sink ${sink.connector} does not support format ${sink.format} with encode ${sink.encode}`);
			}
		} else if (formats !== undefined && connector.encode === undefined) throw bindError("missing FORMAT ... ENCODE ...");
		const config = this.sinkConfig(sink);
		oneOf(config.options, "snapshot", ["true", "false"], "true");
		await connector.check?.(config);
		if (formats !== undefined) await this.encoder(sink, sink.name);
	}
}

/** Checks the columns that change events of MongoDB fill. */
function checkMongo(o: SourceObject | TableObject, spec: SourceSpec): void {
	const own = Decoder.columnsOf({ ...o, spec });
	const [id, payload] = own;
	const what = "of the source with row format DebeziumMongoJson must be";
	const strong = String(spec.encodeOptions.strong_schema).toLowerCase() === "true";
	if (strong) {
		if (id?.name !== "_id") throw bindError(`The \`_id\` column ${what} defined as the first column in SQL`);
	} else if (own.length !== 2 || id!.name !== "_id" || payload!.name !== "payload") {
		throw bindError(
			`the not generated columns ${what} (_id [Jsonb | Varchar | Int32 | Int64], payload jsonb).`,
			"Other columns need `strong_schema = true`.",
		);
	}
	if (!["jsonb", "varchar", "int4", "int8"].includes(id!.type.kind))
		throw bindError(`the \`_id\` column ${what} [Jsonb | Varchar | Int32 | Int64]`);
	if (!strong && payload!.type.kind !== "jsonb") throw bindError(`the \`payload\` column ${what} Jsonb datatype`);
}
