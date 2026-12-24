import { readFile } from "node:fs/promises";
import { request as http } from "node:http";
import { request as https } from "node:https";
import { invalidParam, notSupported, RisingWaveError, SqlState } from "../errors.ts";
import type { ConnectorConfig } from "./connector.ts";
import type { FileAccess } from "./files.ts";
import { oneOf } from "./options.ts";

const TIMEOUT_MS = 10_000;
const MAX_BYTES = 16 * 1024 * 1024;

const failed = (message: string, cause?: unknown) =>
	new RisingWaveError(SqlState.ConnectorError, message, cause === undefined ? {} : { cause });

interface Access {
	/** The value of the Authorization header. */
	readonly authorization?: string;
	/** Certificates to trust, or `ignore` to trust anyone. */
	readonly ca?: string;
}

/** Fetches a small document. */
function download(url: URL, { authorization, ca }: Access = {}): Promise<{ status: number; body: Buffer }> {
	return new Promise((resolve, reject) => {
		const tls =
			url.protocol === "https:" && ca !== undefined ? (ca.toLowerCase() === "ignore" ? { rejectUnauthorized: false } : { ca }) : {};
		const headers = {
			accept: "application/vnd.schemaregistry.v1+json, application/json, */*",
			...(authorization === undefined ? {} : { authorization }),
		};
		const call = (url.protocol === "https:" ? https : http)(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS), ...tls }, (res) => {
			const parts: Buffer[] = [];
			let size = 0;
			res.on("data", (part: Buffer) => {
				size += part.length;
				if (size > MAX_BYTES) call.destroy(new Error("the answer is too large"));
				else parts.push(part);
			});
			res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(parts) }));
			res.on("error", reject);
		});
		call.on("error", reject);
		call.end();
	});
}

/** Reads the file or the page that `schema.location` names. */
export async function readLocation(location: string, files: FileAccess): Promise<Uint8Array> {
	const url = URL.parse(location);
	if (url === null) throw invalidParam("schema.location", `"${location}" is not a URL. A file is written as file:///path/to/file.`);
	if (url.protocol === "file:") {
		const path = await files.resolve("schema.location", decodeURIComponent(url.pathname));
		return readFile(path).catch((error: NodeJS.ErrnoException) => {
			throw failed(error.code === "ENOENT" ? `No such file: ${location}` : `cannot read ${location}: ${error.message}`, error);
		});
	}
	if (url.protocol === "http:" || url.protocol === "https:") {
		const { status, body } = await download(url).catch((error: Error) => {
			throw failed(`cannot read ${location}: ${error.message}`, error);
		});
		if (status !== 200) throw failed(`cannot read ${location}: HTTP ${status}`);
		return body;
	}
	throw notSupported(`\`${url.protocol}//\` schema locations are not supported yet`, "Use `file://`, `http://` or `https://`.");
}

export interface RegisteredSchema {
	readonly id: number;
	/** `AVRO`, `PROTOBUF` or `JSON`. */
	readonly type: string;
	readonly text: string;
	/** Other schemas that this one uses, by the name it knows them by. What another one needs comes first. */
	readonly references: ReadonlyMap<string, string>;
}

/** Every registry has answered, and none has the schema. Asking again soon does not help. */
export class MissingSchema extends RisingWaveError {}

interface Answer {
	id?: number;
	schema: string;
	schemaType?: string;
	references?: { name: string; subject: string; version: number }[];
}

/** Reads schemas from a registry with the interface of Confluent. */
export class SchemaRegistry {
	private readonly urls: readonly URL[];
	private readonly access: Access;
	private readonly byIds = new Map<number, Promise<RegisteredSchema>>();

	private constructor(urls: readonly URL[], access: Access) {
		this.urls = urls;
		this.access = access;
	}

	static async open(options: ConnectorConfig["encodeOptions"], files: FileAccess): Promise<SchemaRegistry> {
		const text = options["schema.registry"] ?? "";
		const urls = text.split(",").map((u) => {
			const url = URL.parse(u.trim());
			if (url === null || (url.protocol !== "http:" && url.protocol !== "https:"))
				throw invalidParam("schema.registry", `"${u.trim()}" is not the URL of a schema registry`);
			return url;
		});
		const [inUrl] = urls.filter((u) => u.username !== "");
		const user = options["schema.registry.username"] ?? (inUrl === undefined ? undefined : decodeURIComponent(inUrl.username));
		const password = options["schema.registry.password"] ?? (inUrl === undefined ? "" : decodeURIComponent(inUrl.password));
		for (const u of urls) u.username = u.password = "";
		const ca = options["schema.registry.ca"];
		const trusted =
			ca === undefined || ca.toLowerCase() === "ignore" ? ca : await readFile(await files.resolve("schema.registry.ca", ca), "utf8");
		return new SchemaRegistry(urls, {
			...(user === undefined ? {} : { authorization: `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}` }),
			...(trusted === undefined ? {} : { ca: trusted }),
		});
	}

	/** Asks one registry after the other until one has an answer. */
	private async ask(path: string): Promise<Answer> {
		const errors: string[] = [];
		let cause: unknown;
		let missing = true;
		for (const base of this.urls) {
			const url = new URL(`${base.pathname.replace(/\/$/, "")}/${path}`, base);
			try {
				const { status, body } = await download(url, this.access);
				const answer = body.toString("utf8");
				if (status === 200) return JSON.parse(answer) as Answer;
				missing &&= status === 404;
				errors.push(`${url.href}: HTTP ${status} ${answer.slice(0, 300)}`);
			} catch (error) {
				missing = false;
				cause = error;
				errors.push(`${url.href}: ${(error as Error).message || (error as { code?: string }).code}`);
			}
		}
		const message = `the schema registry did not give a schema: ${errors.join("; ")}`;
		throw missing ? new MissingSchema(SqlState.ConnectorError, message) : failed(message, cause);
	}

	/** Asks for something that every registry has, to see that it can be reached. */
	async check(): Promise<void> {
		await this.ask("config");
	}

	private async complete(answer: Answer, id: number): Promise<RegisteredSchema> {
		const references = new Map<string, string>();
		const visited = new Set<string>();
		const add = async (list: Answer["references"]): Promise<void> => {
			for (const r of list ?? []) {
				if (visited.has(r.name)) continue;
				visited.add(r.name);
				const found = await this.ask(`subjects/${encodeURIComponent(r.subject)}/versions/${r.version}`);
				await add(found.references);
				references.set(r.name, found.schema);
			}
		};
		await add(answer.references);
		return { id, type: answer.schemaType ?? "AVRO", text: answer.schema, references };
	}

	/** The newest schema of a subject. */
	async latest(subject: string): Promise<RegisteredSchema> {
		const answer = await this.ask(`subjects/${encodeURIComponent(subject)}/versions/latest`);
		return this.complete(answer, answer.id ?? 0);
	}

	/** A schema by the number that messages have. */
	byId(id: number): Promise<RegisteredSchema> {
		const known = this.byIds.get(id);
		if (known !== undefined) return known;
		const found = this.ask(`schemas/ids/${id}`).then((a) => this.complete(a, id));
		this.byIds.set(id, found);
		// It may be there the next time.
		found.catch(() => this.byIds.delete(id));
		return found;
	}
}

const STRATEGIES = ["topic_name_strategy", "record_name_strategy", "topic_record_name_strategy"] as const;

/** The subject that a topic has its schema under. */
export function subjectOf(options: ConnectorConfig["encodeOptions"], topic: string, key: boolean): string {
	const name = "schema.registry.name.strategy";
	const given = options[name];
	if (given !== undefined && !(STRATEGIES as readonly string[]).includes(given)) {
		throw invalidParam(name, `unrecognized schema registry naming strategy: ${given}, accept ${STRATEGIES.join(", ")}`);
	}
	const strategy = oneOf(options, name, STRATEGIES, "topic_name_strategy");
	if (strategy === "topic_name_strategy") return `${topic}-${key ? "key" : "value"}`;
	const option = key ? "key.message" : "message";
	const record = options[option];
	if (record === undefined || record === "") throw invalidParam(option, `${strategy} requires a non-empty \`${option}\` field`);
	return strategy === "record_name_strategy" ? record : `${topic}-${record}`;
}

/** What messages that belong to a schema in a registry start with: a zero and the number of the schema. */
export const HEADER_BYTES = 5;

export function schemaId(message: Uint8Array): number {
	if (message.length < HEADER_BYTES || message[0] !== 0) throw new Error("the message does not start with the number of its schema");
	return ((message[1]! << 24) | (message[2]! << 16) | (message[3]! << 8) | message[4]!) >>> 0;
}
