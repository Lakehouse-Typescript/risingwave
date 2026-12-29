import type { ValueOptions } from "../engine/js-values.ts";
import type { DataType } from "../types/data-type.ts";
import type { Row } from "../types/value.ts";

/** A column of a source or a sink. */
export interface ConnectorColumn {
	/** Name of the column. */
	readonly name: string;
	/** Its SQL type. `String(type)` gives the name, such as `integer`. */
	readonly type: DataType;
}

/** What a connector knows about the source or sink it works for. */
export interface ConnectorConfig {
	/** Name of the source, table or sink. */
	readonly name: string;
	/** The options of the WITH clause, with the values of secrets filled in. Names are in lower case. */
	readonly options: Readonly<Record<string, string>>;
	/** `plain`, `upsert`, `debezium`, `debezium_mongo`, `maxwell`, `canal` or `native`. */
	readonly format: string;
	/** `json`, `avro`, `protobuf`, `csv`, `bytes`, `text` or `native`. */
	readonly encode: string;
	/** The options in brackets after ENCODE. */
	readonly encodeOptions: Readonly<Record<string, string>>;
	/** The columns that rows are to have. */
	readonly columns: readonly ConnectorColumn[];
}

/** What a source is given to read with. */
export interface ReadConfig extends ConnectorConfig {
	/** Where to go on: the last offset of each split that is safely stored. Empty at the first start. */
	readonly offsets: ReadonlyMap<string, string>;
	/** Aborted when the source is dropped or the database closes. */
	readonly signal: AbortSignal;
	/** Tells of something that is wrong with the data. It shows in `db.problems`, and reading goes on. */
	readonly report: (message: string) => void;
}

/** A record as a queue or a file has it, to be decoded as FORMAT and ENCODE say. */
export interface SourceMessage {
	/** The key, for INCLUDE key and FORMAT UPSERT. */
	readonly key?: Uint8Array | string | null;
	/** With FORMAT UPSERT, null takes the row with this key away. */
	readonly value: Uint8Array | string | null;
	/** For INCLUDE offset, when it differs from the one of the batch. */
	readonly offset?: string;
	/** Milliseconds since 1970, for INCLUDE timestamp. */
	readonly timestamp?: number;
	/** For INCLUDE header. */
	readonly headers?: readonly (readonly [name: string, value: Uint8Array | null])[];
}

/** What a source has read. It has either `messages`, to be read as FORMAT and ENCODE say, or `rows` and `deleted`. */
export interface SourceBatch {
	/** Part of the source that is read on its own, such as a partition or a file. Default `0`. */
	readonly split?: string;
	/** Where to go on after this batch. It is stored together with the rows, so none is lost or read twice. */
	readonly offset?: string;
	/** Messages, for a source with `formats`. */
	readonly messages?: readonly SourceMessage[];
	/** Rows as plain objects, by column name. */
	readonly rows?: readonly Readonly<Record<string, unknown>>[];
	/** Rows to take away. The columns of the primary key are enough. */
	readonly deleted?: readonly Readonly<Record<string, unknown>>[];
	/** Rows in the form the engine has them in. */
	readonly tuples?: readonly Row[];
	/** The file it comes from, for INCLUDE file. */
	readonly file?: string;
	/** The first message has the names of the CSV columns. */
	readonly header?: boolean;
	/** Everything that was there when the reading began has now been given. See `catchesUp`. */
	readonly current?: boolean;
}

/** Brings rows into the database. */
export interface SourceConnector {
	/** The encodings it can be read with, by format. Without it the connector gives `rows` and needs no FORMAT. */
	readonly formats?: Readonly<Record<string, readonly string[]>>;
	/** Tells whether ALTER SOURCE and ALTER TABLE ... CONNECTOR WITH can change an option. */
	alterable?(option: string): boolean;
	/** The options it takes. Others are refused when they are given. Without it, `check()` has to look at them. */
	readonly options?: readonly string[];
	/** What INCLUDE can ask for, such as `key`, `partition`, `offset`, `timestamp`, `header`, `payload` and `file`. */
	readonly includes?: readonly string[];
	/** What a source has as hidden columns when INCLUDE does not ask for it, by the names of `includes`. */
	hidden?(shared: boolean): readonly string[];
	/** Checks the options when the source is created. */
	check?(config: ConnectorConfig): void | Promise<void>;
	/**
	 * Tells where a source starts, as the offset before the first one to read of each split. It is
	 * asked when the source is created, so that all views on it see the same rows.
	 */
	start?(config: ConnectorConfig): Promise<ReadonlyMap<string, string>>;
	/** `read()` tells with `current` when it has caught up. CREATE MATERIALIZED VIEW then waits for that. */
	readonly catchesUp?: boolean;
	/** Reads until the signal is aborted, or until there is nothing more to come. */
	read(config: ReadConfig): AsyncIterable<SourceBatch>;
	/** Reads what is there now, for a SELECT straight from the source. */
	snapshot?(config: ReadConfig): AsyncIterable<SourceBatch>;
}

/** What a sink is given to write with. */
export interface SinkConfig extends ConnectorConfig {
	/** `append-only`, `upsert` or `debezium`. */
	readonly type: string;
	/** Names of the columns of the primary key. */
	readonly primaryKey: readonly string[];
	/** `text` or `bytes` when KEY ENCODE says so. */
	readonly keyEncode?: string;
}

/** A change to a row that a sink takes out. */
export interface SinkChange {
	/** What has happened to the row. */
	readonly op: "insert" | "update" | "delete";
	/** The row after an insert or an update, and before a delete. */
	readonly row: Readonly<Record<string, unknown>>;
	/** What an update replaces. */
	readonly before?: Readonly<Record<string, unknown>>;
}

/** A change in the form that FORMAT and ENCODE say. */
export interface SinkMessage {
	/** The primary key, or null without one. */
	readonly key: string | Uint8Array | null;
	/** Null tells that the row with this key is gone. */
	readonly value: string | Uint8Array | null;
}

/** The changes of one or more epochs, in the order they were made. */
export interface SinkBatch {
	/** Goes up with every batch, also after a restart. A batch that was not confirmed comes again with the same number. */
	readonly epoch: bigint;
	/** The changes as plain objects, with the same value options as a query. */
	changes(values?: ValueOptions): SinkChange[];
	/** The changes the way FORMAT and ENCODE say. */
	messages(): SinkMessage[];
	/** Number of changes. */
	readonly size: number;
}

/** Writes the changes of a sink. The batches come one after the other. */
export interface SinkWriter {
	/** Resolves when the batch is stored safely. When it fails, the batch comes again. */
	write(batch: SinkBatch): Promise<void> | void;
	/** Lets go of what `open()` has opened. */
	close?(): Promise<void> | void;
}

/** Takes the changes of a query out of the database. */
export interface SinkConnector {
	/** The encodings it can write, by format. Without it the connector takes `changes()` and needs no FORMAT. */
	readonly formats?: Readonly<Record<string, readonly string[]>>;
	/** The encoding when a sink does not say FORMAT ... ENCODE. */
	readonly encode?: string;
	/** Tells whether ALTER SINK ... CONNECTOR WITH can change an option. */
	alterable?(option: string): boolean;
	/** Checks the options when the sink is created. */
	check?(config: SinkConfig): void | Promise<void>;
	/** True when a sink can be opened again with more columns, as `auto.schema.change` asks for. */
	readonly followsSchema?: boolean;
	/** Starts to write. It is called again after a failure. */
	open(config: SinkConfig): SinkWriter | Promise<SinkWriter>;
}
