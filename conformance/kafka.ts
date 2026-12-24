import { type ChildProcess, fork } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { KafkaClient } from "kafka-platform/client";
import { avroName, parseAvro } from "../src/connectors/avro.ts";
import { linkProto, parseProto } from "../src/connectors/proto-schema.ts";
import { avroFromJson, protoFromJson, RegistryClient } from "./schemas.ts";

/** Where the sources of RisingWave are, with the test files in `e2e_test`. */
const SOURCES = `${process.env.RISINGWAVE_SOURCES ?? "."}/`;

/** A message to send, and the partition it goes to. */
interface Message {
	readonly key: Buffer | null;
	readonly value: Buffer | null;
	readonly partition?: number;
	readonly headers?: readonly { readonly key: string; readonly value: Buffer }[];
}

/**
 * A Kafka broker with a schema registry for the test files that need one.
 *
 * The files prepare topics with commands of `rpk`. Those few are understood here, and no shell is started.
 */
export class KafkaLab {
	private readonly process: ChildProcess;
	private readonly client: KafkaClient;
	private readonly registry: RegistryClient;
	readonly variables: ReadonlyMap<string, string>;

	private constructor(process: ChildProcess, brokers: string, registry: string) {
		this.process = process;
		this.client = new KafkaClient({ brokers: [brokers] });
		this.registry = new RegistryClient(registry);
		this.variables = new Map([
			["RISEDEV_KAFKA_BOOTSTRAP_SERVERS", brokers],
			["RISEDEV_KAFKA_WITH_OPTIONS_COMMON", `connector='kafka',properties.bootstrap.server='${brokers}'`],
			["RISEDEV_SCHEMA_REGISTRY_URL", registry],
		]);
	}

	static async start(): Promise<KafkaLab> {
		const p = fork(new URL("./kafka-child.ts", import.meta.url), {
			execArgv: ["--experimental-strip-types", "--no-warnings"],
			stdio: ["ignore", "ignore", "inherit", "ipc"],
		});
		const at = await new Promise<{ brokers: string; registry: string }>((resolve, reject) => {
			p.once("message", (m) => resolve(m as { brokers: string; registry: string }));
			p.once("exit", (code) => reject(new Error(`the broker ended with ${code}`)));
		});
		return new KafkaLab(p, at.brokers, at.registry);
	}

	close(): void {
		this.client.disconnect();
		this.process.kill("SIGKILL");
	}

	/** Puts the address of this broker in the place of the ones that the files name. */
	at(sql: string): string {
		return sql
			.replaceAll("message_queue:29092", this.variables.get("RISEDEV_KAFKA_BOOTSTRAP_SERVERS")!)
			.replace(/http:\/\/(message_queue:8081|schemaregistry:8082)/g, this.variables.get("RISEDEV_SCHEMA_REGISTRY_URL")!)
			.replaceAll("/risingwave/src/connector/", `${SOURCES}src/connector/`)
			.replace(
				/file:\/\/\/risingwave\/(avro|json)-(\w+)-schema(\.\w+)?/g,
				(_, kind: string, name: string) =>
					`file://${SOURCES}src/connector/src/test_data/${name}-schema.${kind === "avro" ? "avsc" : "json"}`,
			);
	}

	/** Fills the topics of a directory with files named `topic.partitions`. */
	async load(dir: string): Promise<void> {
		for (const name of readdirSync(dir)) {
			const [topic, partitions] = name.split(".") as [string, string];
			const data = readFileSync(join(dir, name));
			await this.removeTopics([topic]);
			if (topic.endsWith("avro_json") || topic.endsWith("json_schema")) {
				await this.produceFile(join(dir, name), "topic", topic.endsWith("avro_json") ? "avro" : "json");
				continue;
			}
			await this.create(topic, Number(partitions));
			if (topic.endsWith("bin")) await this.send(topic, [{ key: null, value: data }]);
			else {
				await this.send(
					topic,
					data
						.toString()
						.split("\n")
						.filter((l) => l !== "")
						.map((l) => {
							const at = l.indexOf("^");
							return at === -1
								? { key: null, value: Buffer.from(l) }
								: { key: Buffer.from(l.slice(0, at)), value: at === l.length - 1 ? null : Buffer.from(l.slice(at + 1)) };
						}),
				);
			}
		}
	}

	private async create(name: string, numPartitions: number): Promise<void> {
		await this.client.admin.topics.createTopics({ topics: [{ name, numPartitions, replicationFactor: 1 }] });
	}

	private async removeTopics(topics: string[]): Promise<void> {
		await this.client.admin.topics.deleteTopics({ topics }).catch(() => {});
	}

	private async topics(): Promise<string[]> {
		const consumer = this.client.consumer({ enableAutoCommit: false });
		const all = await consumer.listTopics();
		await consumer.close();
		return all.map((t) => t.name).filter((n) => n !== null);
	}

	private async send(topic: string, messages: readonly Message[]): Promise<void> {
		if (messages.length > 0) await this.client.send({ topic, messages: messages.map((m) => ({ ...m })) });
	}

	/** All messages of a topic. */
	async read(topic: string): Promise<{ key: Buffer | null; value: Buffer | null }[]> {
		const consumer = this.client.consumer({ enableAutoCommit: false, autoOffsetReset: "earliest" });
		try {
			const partitions = (await consumer.partitionsFor(topic)).map((p) => ({ topic, partition: p.partitionIndex }));
			const left = new Map((await consumer.endOffsets(partitions)).filter((e) => e.offset > 0n).map((e) => [e.partition, e.offset]));
			await consumer.assign(partitions);
			await consumer.seekToBeginning(partitions);
			const out: { key: Buffer | null; value: Buffer | null }[] = [];
			while (left.size > 0) {
				for (const { key, value, partition, offset } of await consumer.poll()) {
					out.push({ key: key === null ? null : Buffer.from(key), value: value === null ? null : Buffer.from(value) });
					if (offset + 1n >= (left.get(partition) ?? 0n)) left.delete(partition);
				}
			}
			return out;
		} finally {
			await consumer.close();
		}
	}

	/** Runs a script. False when there is something in it that is not known here. */
	async run(script: string): Promise<boolean> {
		const steps = commands(script);
		if (steps === null) return false;
		for (const { words, input } of steps) {
			const [program, area, action, ...rest] = words as [string, string?, string?, ...string[]];
			const subject = /\/subjects\/([^/?]+)(\?permanent=true)?$/;
			if (program === "sr_register") await this.registry.register(area!, action!, input ?? "");
			else if (program === "curl" && area === "-X" && action === "DELETE" && subject.test(rest[0]!)) {
				const [, name, permanent] = subject.exec(rest[0]!)!;
				await this.registry.remove(name!, permanent !== undefined);
			} else if (program === "python3" && area!.endsWith("/pb.py")) await this.users(rest[1]!, Number(rest[2]), rest[3]!);
			else if (program === "python3" && area!.endsWith("/schema_registry_producer.py"))
				await this.produceFile(join(SOURCES, rest[1]!), rest[2]!, rest[3]!);
			else if (program === "python3" && area!.endsWith("/kafka_txn_produce.py")) await this.transactions([action!, ...rest]);
			else if (program === "rpk" && (area === "sr" || area === "registry") && action === "subject" && rest[0] === "delete")
				await this.registry.remove(rest[1]!, rest.includes("--permanent") || area === "registry");
			else if (program === "rpk" && area === "registry" && action === "schema" && rest[0] === "create") {
				const option = (name: string) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined);
				const file = option("--schema")!;
				const references = option("--references")
					?.split(",")
					.map((r) => r.split(":"))
					.map(([name, of, version]) => ({ name: name!, subject: of!, version: Number(version) }));
				await this.registry.register(rest[1]!, "PROTOBUF", file === "/dev/stdin" ? input! : readFileSync(file, "utf8"), references);
			} else if (program === "rpk" && area === "topic") {
				if (!(await this.topic(action!, rest, input))) return false;
			} else return false;
		}
		return true;
	}

	/** What `pb.py` sends: users as Protobuf, with a schema that it registers. */
	private async users(topic: string, count: number, kind: string): Promise<void> {
		const schema = readFileSync(join(SOURCES, `e2e_test/source_inline/kafka/protobuf/${kind}.proto`), "utf8");
		const { id } = await this.registry.register(`${topic}-value`, "PROTOBUF", schema);
		const header = Buffer.from([0, 0, 0, 0, 0, 0]);
		header.writeUInt32BE(id, 1);
		const context = "message SourceContext { string file_name = 1; }";
		const message = linkProto(
			new Map([
				["", parseProto(schema)],
				["google/protobuf/source_context.proto", parseProto(`syntax = "proto3"; package google.protobuf; ${context}`)],
			]),
		).get("test.User")!;
		await this.create(topic, 1);
		await this.send(
			topic,
			Array.from({ length: count }, (_, i) => {
				const user = {
					id: i,
					name: `User_${i}`,
					address: `Address_${i}`,
					city: `City_${i}`,
					gender: i % 2 === 0 ? "MALE" : "FEMALE",
					sc: { file_name: `source/context_${String(i).padStart(3, "0")}.proto` },
					...(kind === "user" ? {} : { age: 100 + i }),
				};
				return { key: Buffer.from(`{"id": ${i}}`), value: Buffer.concat([header, protoFromJson(message, user)]), partition: 0 };
			}),
		);
	}

	/** What `schema_registry_producer.py` sends: a file with the schemas in its first line. */
	private async produceFile(path: string, strategy: string, type: string): Promise<void> {
		const base = basename(path).split(".")[0]!;
		const topic = strategy === "topic" ? base : `${base}-${strategy}`;
		await this.create(topic, 1);
		const [schemas, ...lines] = readFileSync(path, "utf8")
			.split("\n")
			.filter((l) => l !== "");
		const encoders = await Promise.all(
			schemas!.split("^").map(async (text, i, all) => {
				const key = all.length > 1 && i === 0;
				if (type !== "avro") {
					const { id } = await this.registry.register(`${topic}-${key ? "key" : "value"}`, "JSON", text);
					return (json: string) => Buffer.concat([confluent(id), Buffer.from(json)]);
				}
				const schema = parseAvro(text);
				const subject =
					strategy === "topic"
						? `${topic}-${key ? "key" : "value"}`
						: strategy === "record"
							? avroName(schema)
							: `${topic}-${avroName(schema)}`;
				const { id } = await this.registry.register(subject, "AVRO", text);
				return (json: string) => Buffer.concat([confluent(id), avroFromJson(schema, JSON.parse(json))]);
			}),
		);
		await this.send(
			topic,
			lines.map((line) => {
				const parts = line.split("^");
				if (parts.length === 1) return { key: null, value: encoders.at(-1)!(line), partition: 0 };
				return { key: encoders[0]!(parts[0]!), value: parts[1]!.trim() === "" ? null : encoders[1]!(parts[1]!), partition: 0 };
			}),
		);
	}

	/** What `kafka_txn_produce.py` sends: messages in transactions. */
	private async transactions(args: readonly string[]): Promise<void> {
		const option = (name: string, otherwise: string) => (args.includes(name) ? args[args.indexOf(name) + 1]! : otherwise);
		const topic = option("--topic", "");
		const client = new KafkaClient({
			brokers: [this.variables.get("RISEDEV_KAFKA_BOOTSTRAP_SERVERS")!],
			transactionalId: `test-${topic}-${Date.now()}`,
		});
		await client.initTransactions();
		let seq = 0;
		for (let t = 0; t < Number(option("--num-transactions", "1")); t++) {
			client.beginTransaction();
			const messages: Message[] = [];
			for (const p of option("--partitions", "0").split(",").map(Number)) {
				for (let i = 0; i < Number(option("--messages-per-partition", "1")); i++) {
					const k = `${p}-${t}-${i}`;
					messages.push({ key: Buffer.from(k), value: Buffer.from(JSON.stringify({ k, v: seq++ })), partition: p });
				}
			}
			await client.send({ topic, messages });
			await client.commitTransaction();
		}
		client.disconnect();
	}

	private async topic(action: string, args: readonly string[], input: string | undefined): Promise<boolean> {
		const options = new Map<string, string>();
		const names: string[] = [];
		const headers: { key: string; value: Buffer }[] = [];
		for (let i = 0; i < args.length; i++) {
			const a = args[i]!;
			if (!a.startsWith("-")) names.push(a);
			else if (a.includes("=")) options.set(a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1));
			else if (a === "-X") return false;
			else if (a === "-r" || a === "--allow-auto-topic-creation") options.set(a, "");
			else if (a === "-H") headers.push({ key: args[++i]!.split("=")[0]!, value: Buffer.from(args[i]!.split("=")[1]!) });
			else options.set(a, args[++i] ?? "");
		}
		const partitions = Number(options.get("-p") ?? options.get("--partitions") ?? options.get("-n") ?? options.get("--num") ?? 1);
		switch (action) {
			case "create":
				for (const n of names) await this.create(n, partitions);
				return true;
			case "delete":
				await this.removeTopics(options.has("-r") ? (await this.topics()).filter((t) => names.some((n) => new RegExp(n).test(t))) : names);
				return true;
			case "add-partitions": {
				const consumer = this.client.consumer({ enableAutoCommit: false });
				const known = await consumer.partitionsFor(names[0]!);
				await consumer.close();
				await this.client.admin.topics.createPartitions({ topics: [{ name: names[0]!, count: known.length + partitions }] });
				return true;
			}
			case "produce": {
				if (
					input === undefined ||
					[...options.keys()].some(
						(k) =>
							!["-p", "--partition", "-f", "--schema-id", "--schema-key-id", "--schema-type", "--allow-auto-topic-creation"].includes(k),
					)
				)
					return false;
				const to = options.get("-p") ?? options.get("--partition");
				const value = options.has("--schema-id") ? await this.registry.encoder(`${names[0]!}-value`) : null;
				const key = options.has("--schema-key-id") ? await this.registry.encoder(`${names[0]!}-key`) : null;
				const messages = parse(input, options.get("-f") ?? "%v\n").map((m) => ({
					...m,
					headers,
					...(key === null || m.key === null ? {} : { key: key(m.key.toString()) }),
					...(value === null || m.value === null ? {} : { value: value(m.value.toString()) }),
					...(to === undefined ? {} : { partition: Number(to) }),
				}));
				await this.send(names[0]!, messages);
				return true;
			}
			default:
				return false;
		}
	}
}

/** The five bytes in front of a message with a schema in the registry. */
function confluent(id: number): Buffer {
	const header = Buffer.from([0, 0, 0, 0, 0]);
	header.writeUInt32BE(id, 1);
	return header;
}

/** Takes text apart the way a format such as `%k^%v\n` says. */
function parse(input: string, format: string): Message[] {
	const parts = format
		.replaceAll("\\n", "\n")
		.split(/(%[kvp])/)
		.filter((p) => p !== "");
	const out: Message[] = [];
	let at = 0;
	while (at < input.length) {
		const m: { key: Buffer | null; value: Buffer | null; partition?: number } = { key: null, value: null };
		for (let i = 0; i < parts.length; i++) {
			const p = parts[i]!;
			if (!/^%[kvp]$/.test(p)) {
				at += p.length;
				continue;
			}
			const end = parts[i + 1] === undefined ? input.length : input.indexOf(parts[i + 1]!, at);
			const text = input.slice(at, end === -1 ? input.length : end);
			at = end === -1 ? input.length : end;
			if (p === "%p") m.partition = Number(text);
			else if (text !== "") m[p === "%k" ? "key" : "value"] = Buffer.from(text);
		}
		out.push(m);
	}
	return out;
}

interface Command {
	readonly words: readonly string[];
	readonly input?: string;
}

/** The commands of a script, or null when it does more than run them one after another. */
function commands(script: string): Command[] | null {
	const loops = script.replace(
		/for (\w+) in \{(\d+)\.\.(\d+)\}; do\s+(.*?)[;\n]\s*done/gs,
		(_, name: string, from: string, to: string, body: string) =>
			Array.from({ length: Number(to) - Number(from) + 1 }, (_, i) =>
				body.replaceAll(`\${${name}}`, String(Number(from) + i)).replaceAll(`$${name}`, String(Number(from) + i)),
			).join("\n"),
	);
	const read = (file: string) => readFileSync(file.startsWith("/") ? file : join(SOURCES, file), "utf8");
	const lines = loops.replaceAll("\\\n", " ").split("\n");
	const out: Command[] = [];
	for (let i = 0; i < lines.length; i++) {
		let line = lines[i]!;
		let input: string | undefined;
		const here = /(?<!<)<<\s*'?(\w+)'?(?!<)/.exec(line);
		if (here !== null && !line.includes("<<<")) {
			line = line.replace(here[0], " ");
			const end = lines.indexOf(here[1]!, i + 1);
			input = `${lines.slice(i + 1, end).join("\n")}\n`;
			i = end;
		}
		// The one use of `jq`: a schema with some of its fields.
		const fields =
			/^jq '\.fields = \(\.fields \| map\(select\(\.name \| test\("([^"]+)"\)( \| not)?\)\)\)' (\S+) \| sr_register '([^']+)' AVRO$/.exec(
				line.trim(),
			);
		if (fields !== null) {
			const schema = JSON.parse(read(fields[3]!));
			schema.fields = schema.fields.filter((f: { name: string }) => new RegExp(fields[1]!).test(f.name) === (fields[2] === undefined));
			out.push({ words: ["sr_register", fields[4]!, "AVRO"], input: JSON.stringify(schema) });
			continue;
		}
		const file = /^(sr_register .*?) < (\S+)$/.exec(line.trim());
		if (file !== null) {
			line = file[1]!;
			input = read(file[2]!);
		}
		for (let part of line.split(/;|&&|\|\|/)) {
			part = part
				.trim()
				.replace(/^\(|\)$/g, "")
				.trim();
			if (part === "" || part === "true" || /^sleep [\d.]+$/.test(part)) continue;
			const pipe = shellWords(part);
			if (pipe === null) return null;
			const [first, second, more] = pipe;
			if (more !== undefined) return null;
			if (second === undefined) {
				const at = first!.indexOf("<<<");
				if (at === -1) out.push({ words: first!, ...(input === undefined ? {} : { input }) });
				else out.push({ words: first!.slice(0, at), input: `${first![at + 1]}\n` });
			} else if (first![0] === "cat" && first!.length === 1 && input !== undefined) out.push({ words: second, input });
			else if (first![0] === "echo" && first!.length === 2) out.push({ words: second, input: `${first![1]}\n` });
			else return null;
		}
	}
	return out;
}

/** The words of a pipeline, by program. */
function shellWords(text: string): string[][] | null {
	const out: string[][] = [[]];
	const token = /\s*(?:(\|)|(<<<)|((?:'[^']*'|"(?:[^"\\]|\\.)*"|[^\s'"|<>&$`]|\\.)+))/y;
	while (token.lastIndex < text.trimEnd().length) {
		const m = token.exec(text);
		if (m === null) return null;
		if (m[1] !== undefined) out.push([]);
		else if (m[2] !== undefined) out.at(-1)!.push("<<<");
		else
			out
				.at(-1)!
				.push(m[3]!.replace(/'([^']*)'|"((?:[^"\\]|\\.)*)"/g, (_, a?: string, b?: string) => a ?? b!.replace(/\\(["\\$`])/g, "$1")));
	}
	return out;
}
