import { readFile } from "node:fs/promises";
import { bindError, invalidParam, messageOf, notSupported, RisingWaveError, SqlState } from "../errors.ts";
import { BROKER_OPTIONS } from "./connections.ts";
import type { ConnectorConfig, ReadConfig, SinkConnector, SourceBatch, SourceConnector, SourceMessage } from "./connector.ts";
import { csvOptions } from "./decode.ts";
import type { FileAccess } from "./files.ts";
import { duration, flag, oneOf, required, whole } from "./options.ts";

/** The parts of `kafka-platform/client` that are used here. It is an optional dependency. */
interface TopicPartition {
	readonly topic: string;
	readonly partition: number;
}
interface KafkaRecord extends TopicPartition {
	readonly offset: bigint;
	readonly timestamp: bigint;
	readonly key: Uint8Array | null;
	readonly value: Uint8Array | null;
	readonly headers: readonly { readonly key: string; readonly value: Uint8Array | null }[];
}
interface Offset extends TopicPartition {
	readonly offset: bigint;
}
interface Signal {
	readonly signal?: AbortSignal;
}
interface Consumer {
	partitionsFor(
		topic: string,
		options?: Signal & { allowAutoTopicCreation?: boolean },
	): Promise<readonly { readonly partitionIndex: number }[]>;
	assign(partitions: readonly TopicPartition[]): Promise<void>;
	seek(partition: TopicPartition, offset: bigint): Promise<void>;
	beginningOffsets(partitions: readonly TopicPartition[], options?: Signal): Promise<readonly Offset[]>;
	endOffsets(partitions: readonly TopicPartition[], options?: Signal): Promise<readonly Offset[]>;
	offsetsForTimes(
		queries: readonly (TopicPartition & { timestamp: bigint })[],
		options?: Signal,
	): Promise<readonly (TopicPartition & { readonly offset: bigint | null })[]>;
	poll(options?: Signal): Promise<readonly KafkaRecord[]>;
	close(): Promise<void>;
}
interface Client {
	connect(): Promise<void>;
	disconnect(): void;
	consumer(options: object): Consumer;
	send(options: {
		topic: string;
		messages: readonly { key: string | Uint8Array | null; value: string | Uint8Array | null }[];
		acks?: 0 | 1 | -1;
	}): Promise<unknown>;
}

const REFRESH_MS = 30_000;
/** How long a check of the options waits for an answer. */
const CHECK_MS = 10_000;

async function open(config: ConnectorConfig, files: FileAccess, sink: boolean): Promise<Client> {
	const name = "kafka-platform/client";
	const library = await (import(name) as Promise<{ KafkaClient: new (options: object) => Client }>).catch(() => {
		throw notSupported("connector kafka without the package kafka-platform", "Run `npm install kafka-platform`.");
	});
	const { options } = config;
	const get = (key: string) => options[`properties.${key}`];
	const brokers = (options["properties.bootstrap.server"] ?? options["kafka.brokers"] ?? required(options, "properties.bootstrap.server"))
		.split(",")
		.map((b) => b.trim());
	const protocol = (get("security.protocol") ?? "plaintext").toLowerCase();
	const pem = async (key: string): Promise<string | undefined> => {
		const path = get(`ssl.${key}.location`);
		if (path === undefined) return get(`ssl.${key}.pem`);
		return readFile(await files.resolve("kafka", path), "utf8");
	};
	const common = {
		brokers,
		clientId: get("client.id") ?? `risingwave-typescript-${config.name}`,
		...(protocol.includes("ssl")
			? {
					tls: {
						ca: await pem("ca"),
						cert: await pem("certificate"),
						key: await pem("key"),
						passphrase: get("ssl.key.password"),
						...(get("enable.ssl.certificate.verification") === "false" ? { rejectUnauthorized: false } : {}),
					},
				}
			: {}),
	};
	let sasl: object = {};
	if (protocol.startsWith("sasl")) {
		const mechanism = (get("sasl.mechanism") ?? "PLAIN").toLowerCase();
		if (!["plain", "scram-sha-256", "scram-sha-512"].includes(mechanism))
			throw notSupported(`the SASL mechanism ${mechanism.toUpperCase()}`);
		sasl = {
			sasl: { mechanism, username: required(options, "properties.sasl.username"), password: required(options, "properties.sasl.password") },
		};
	}
	const writing = sink
		? {
				idempotent: flag(options, "properties.enable.idempotence", true),
				compression: oneOf(options, "properties.compression.codec", ["none", "gzip", "snappy", "lz4", "zstd"], "none"),
			}
		: {};
	return new library.KafkaClient({ ...common, ...sasl, ...writing });
}

/** Options of a source, next to those for reaching the brokers. */
const SOURCE_OPTIONS = [
	..."topic scan.startup.mode scan.startup.timestamp.millis scan.startup.timestamp_millis group.id.prefix bytes.per.second max.num.messages upsert".split(
		" ",
	),
	..."topic scan.startup.mode time.offset bytes.per.second max.num.messages".split(" ").map((n) => `kafka.${n}`),
	..."sync.call.timeout message.max.bytes receive.message.max.bytes statistics.interval.ms client.id enable.ssl.certificate.verification reconnect.backoff.ms reconnect.backoff.max.ms socket.connection.setup.timeout.ms socket.keepalive.enable retry.backoff.ms retry.backoff.max.ms queued.min.messages queued.max.messages.kbytes fetch.wait.max.ms fetch.min.bytes fetch.message.max.bytes fetch.queue.backoff.ms fetch.max.bytes enable.auto.commit auto.commit.interval.ms"
		.split(" ")
		.map((n) => `properties.${n}`),
];

/** Options that do not change what is read or written. */
const alterable = (option: string): boolean =>
	option.startsWith("properties.") && option !== "properties.bootstrap.server" && option !== "properties.topic";

const topicOf = (config: ConnectorConfig): string =>
	config.options.topic ?? config.options["kafka.topic"] ?? required(config.options, "topic");

/** Does something with a client, and closes it. */
async function using<T>(
	config: ConnectorConfig,
	files: FileAccess,
	sink: boolean,
	f: (client: Client, signal: AbortSignal) => Promise<T>,
): Promise<T> {
	const client = await open(config, files, sink);
	const signal = AbortSignal.timeout(CHECK_MS);
	try {
		await Promise.race([
			client.connect(),
			new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(new Error("timed out")), { once: true })),
		]);
		return await f(client, signal);
	} catch (error) {
		if (error instanceof RisingWaveError) throw error;
		throw new RisingWaveError(SqlState.ConnectorError, `cannot connect to kafka broker: ${messageOf(error)}`, { cause: error });
	} finally {
		client.disconnect();
	}
}

/** Checks that the brokers of a connection can be reached. */
export const checkBrokers = (config: ConnectorConfig, files: FileAccess): Promise<void> => using(config, files, false, async () => {});

async function partitionsOf(consumer: Consumer, topic: string, signal: AbortSignal): Promise<TopicPartition[]> {
	const missing = (cause?: unknown) => new RisingWaveError(SqlState.ConnectorError, `topic ${topic} not found`, { cause });
	const found = await consumer
		.partitionsFor(topic, { signal, allowAutoTopicCreation: false })
		.catch((error: Error & { errorCode?: number }) => {
			throw /UNKNOWN_TOPIC|unknown topic|does not host/i.test(`${error.name} ${error.message}`) ? missing(error) : error;
		});
	if (found.length === 0) throw missing();
	return found.map((p) => ({ topic, partition: p.partitionIndex }));
}

/** The time in milliseconds from which on a source is read. */
function startTime(options: ConnectorConfig["options"]): bigint | undefined {
	const name = ["scan.startup.timestamp.millis", "scan.startup.timestamp_millis", "kafka.time.offset"].find(
		(n) => options[n] !== undefined,
	);
	if (name === undefined) return undefined;
	if (!/^-?\d+$/.test(options[name]!)) throw invalidParam(name, `invalid digit found in string: "${options[name]}" for option "${name}"`);
	return BigInt(options[name]!);
}

function startMode(options: ConnectorConfig["options"]): "earliest" | "latest" {
	const mode = (options["scan.startup.mode"] ?? options["kafka.scan.startup.mode"] ?? "earliest").toLowerCase();
	if (mode === "earliest" || mode === "latest") return mode;
	throw invalidParam("scan.startup.mode", "properties `scan_startup_mode` only supports earliest and latest or leaving it empty");
}

/** Where a partition is read from when nothing of it has been stored yet. */
async function begin(
	consumer: Consumer,
	options: ConnectorConfig["options"],
	partitions: readonly TopicPartition[],
	signal: AbortSignal,
): Promise<Map<number, bigint>> {
	const timestamp = startTime(options);
	const out = new Map<number, bigint>();
	if (partitions.length === 0) return out;
	if (timestamp !== undefined) {
		const found = await consumer.offsetsForTimes(
			partitions.map((p) => ({ ...p, timestamp })),
			{ signal },
		);
		const ends = await consumer.endOffsets(partitions, { signal });
		for (const p of found) out.set(p.partition, p.offset ?? ends.find((e) => e.partition === p.partition)!.offset);
		return out;
	}
	for (const p of await (startMode(options) === "earliest"
		? consumer.beginningOffsets(partitions, { signal })
		: consumer.endOffsets(partitions, { signal })))
		out.set(p.partition, p.offset);
	return out;
}

function batches(records: readonly KafkaRecord[]): SourceBatch[] {
	const byPartition = new Map<number, KafkaRecord[]>();
	for (const r of records) {
		const list = byPartition.get(r.partition);
		if (list === undefined) byPartition.set(r.partition, [r]);
		else list.push(r);
	}
	return [...byPartition].map(([partition, list]) => ({
		split: String(partition),
		offset: String(list.at(-1)!.offset),
		messages: list.map(
			(r): SourceMessage => ({
				key: r.key,
				value: r.value,
				offset: String(r.offset),
				timestamp: Number(r.timestamp),
				headers: r.headers.map((h) => [h.key, h.value] as const),
			}),
		),
	}));
}

/** Reads the partitions of a topic. Offsets are kept in the checkpoints, and not in Kafka. */
export function kafkaSource(files: FileAccess): SourceConnector {
	async function* run(config: ReadConfig, bounded: boolean): AsyncGenerator<SourceBatch> {
		const { signal, options } = config;
		const topic = topicOf(config);
		const client = await open(config, files, false);
		const consumer = client.consumer({
			enableAutoCommit: false,
			autoOffsetReset: "earliest",
			isolationLevel: "read_committed",
			maxPollRecords: 4096,
			fetchMaxWaitMs: whole(options, "properties.fetch.wait.max.ms", 500),
			fetchMaxBytes: whole(options, "properties.fetch.max.bytes", 52_428_800, 1),
		});
		const known = new Set<number>();
		const next = new Map([...config.offsets].map(([k, v]) => [Number(k), BigInt(v) + 1n]));
		/** Where partitions start that were not read before. It is stored, so that `latest` stays the same after a restart. */
		const starts: SourceBatch[] = [];
		const refresh = async (): Promise<void> => {
			const partitions = await partitionsOf(consumer, topic, signal);
			const added = partitions.filter((p) => !known.has(p.partition));
			if (added.length === 0) return;
			// A partition that is added later is read from its start, and so is all of it for a query.
			const first = next.size === 0 && !bounded;
			const fresh = added.filter((p) => !next.has(p.partition));
			for (const [partition, offset] of await begin(consumer, first ? options : {}, fresh, signal)) {
				next.set(partition, offset);
				if (!bounded) starts.push({ split: String(partition), offset: String(offset - 1n) });
			}
			for (const p of added) known.add(p.partition);
			await consumer.assign(partitions.filter((p) => known.has(p.partition)));
			for (const p of partitions) await consumer.seek(p, next.get(p.partition)!);
		};
		try {
			await refresh();
			yield* starts.splice(0);
			// Where the partitions end now. Null once all of them have been read up to there.
			let ends: Map<number, bigint> | null = new Map(
				(
					await consumer.endOffsets(
						[...known].map((partition) => ({ topic, partition })),
						{ signal },
					)
				).map((e) => [e.partition, e.offset]),
			);
			let checked = performance.now();
			let idle = false;
			while (!signal.aborted) {
				// Offsets without a record, such as the marks of transactions, count as read.
				if (ends !== null && (idle || [...ends].every(([partition, end]) => next.get(partition)! >= end))) {
					ends = null;
					if (bounded) return;
					yield { current: true };
				}
				const records = await consumer.poll({ signal });
				idle = records.length === 0;
				const wanted = bounded ? records.filter((r) => r.offset < ends!.get(r.partition)!) : records;
				for (const r of records) next.set(r.partition, r.offset + 1n);
				for (const b of batches(wanted)) yield b;
				if (performance.now() - checked > REFRESH_MS) {
					await refresh();
					yield* starts.splice(0);
					checked = performance.now();
				}
			}
		} finally {
			await consumer.close().catch(() => {});
			client.disconnect();
		}
	}
	return {
		formats: {
			plain: ["json", "protobuf", "avro", "bytes", "text", "csv"],
			upsert: ["json", "avro", "protobuf"],
			debezium: ["json", "avro"],
			debezium_mongo: ["json"],
			maxwell: ["json"],
			canal: ["json"],
		},
		alterable,
		options: [...SOURCE_OPTIONS, ...BROKER_OPTIONS],
		includes: ["key", "timestamp", "partition", "offset", "header", "payload"],
		hidden: (shared) => (shared ? ["timestamp", "partition", "offset"] : ["timestamp"]),
		async start(config) {
			return using(config, files, false, async (client, signal) => {
				const consumer = client.consumer({ enableAutoCommit: false });
				const offsets = await begin(consumer, config.options, await partitionsOf(consumer, topicOf(config), signal), signal);
				return new Map([...offsets].map(([partition, offset]) => [String(partition), String(offset - 1n)]));
			});
		},
		async check(config) {
			startMode(config.options);
			startTime(config.options);
			if (config.encode === "csv" && csvOptions(config.encodeOptions).header)
				throw bindError("CSV HEADER is not supported when creating table with Kafka connector", "Add `without_header = 'true'`.");
			const topic = topicOf(config);
			await using(config, files, false, (client, signal) => partitionsOf(client.consumer({ enableAutoCommit: false }), topic, signal));
		},
		catchesUp: true,
		read: (config) => run(config, false),
		snapshot: (config) => run({ ...config, offsets: new Map() }, true),
	};
}

/** Writes to a topic. A batch that could not be confirmed is written again, so records can come twice after a crash. */
export function kafkaSink(files: FileAccess): SinkConnector {
	return {
		formats: { plain: ["json", "avro", "protobuf", "csv", "text", "bytes"], upsert: ["json", "avro", "protobuf"], debezium: ["json"] },
		encode: "json",
		alterable,
		async check(config) {
			if (config.type !== "append-only" && config.options.primary_key === undefined) {
				throw invalidParam(
					"primary_key",
					`primary key not defined for ${config.type === "debezium" ? "Debezium" : "Upsert"} kafka sink (please define in \`primary_key\` field)`,
				);
			}
			duration(config.options, "properties.retry.interval", 100);
			const topic = topicOf(config);
			const allowAutoTopicCreation = flag(config.options, "properties.allow.auto.create.topics", true);
			await using(config, files, true, async (client, signal) => {
				// Brokers that make topics by themselves do it now, so that the topic can be read from here on.
				await client
					.consumer({ enableAutoCommit: false })
					.partitionsFor(topic, { signal, allowAutoTopicCreation })
					.catch(() => {});
			});
		},
		async open(config) {
			const topic = topicOf(config);
			const client = await open(config, files, true);
			const acks = config.options["properties.request.required.acks"];
			return {
				async write(batch) {
					const messages = batch.messages();
					for (let i = 0; i < messages.length; i += 1000)
						await client.send({
							topic,
							messages: messages.slice(i, i + 1000),
							...(acks === undefined ? {} : { acks: Number(acks) as 0 | 1 | -1 }),
						});
				},
				close: () => client.disconnect(),
			};
		},
	};
}
