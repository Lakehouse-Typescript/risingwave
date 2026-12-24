/** Schemas for the test files that need them: a client of the registry, and writers from JSON to Avro and Protobuf. */
import { type AvroSchema, avroName, parseAvro } from "../src/connectors/avro.ts";
import { ByteWriter } from "../src/connectors/bytes.ts";
import { linkProto, type ProtoField, type ProtoMessage, parseProto } from "../src/connectors/proto-schema.ts";

export interface Registered {
	readonly id: number;
	readonly schema: string;
	readonly schemaType?: string;
	readonly references?: readonly { readonly name: string; readonly subject: string; readonly version: number }[];
}

export class RegistryClient {
	private readonly url: string;

	constructor(url: string) {
		this.url = url;
	}

	private async call(path: string, init?: RequestInit): Promise<any> {
		const response = await fetch(`${this.url}${path}`, init);
		if (!response.ok) throw new Error(`the registry answered ${response.status}: ${await response.text()}`);
		return response.json();
	}

	register(subject: string, schemaType: string, schema: string, references: Registered["references"] = []): Promise<{ id: number }> {
		return this.call(`/subjects/${encodeURIComponent(subject)}/versions`, {
			method: "POST",
			headers: { "content-type": "application/vnd.schemaregistry.v1+json" },
			body: JSON.stringify({ schema, schemaType, references }),
		});
	}

	latest(subject: string): Promise<Registered> {
		return this.call(`/subjects/${encodeURIComponent(subject)}/versions/latest`);
	}

	async remove(subject: string, permanent: boolean): Promise<void> {
		await fetch(`${this.url}/subjects/${encodeURIComponent(subject)}${permanent ? "?permanent=true" : ""}`, { method: "DELETE" });
	}

	/** The latest schema of a subject as a function from JSON to a message with the header of the registry. */
	async encoder(subject: string): Promise<(json: string) => Buffer> {
		const s = await this.latest(subject);
		const header = Buffer.from([0, 0, 0, 0, 0]);
		header.writeUInt32BE(s.id, 1);
		if (s.schemaType === "PROTOBUF") {
			const files = new Map([["", parseProto(s.schema)]]);
			for (const r of s.references ?? [])
				files.set(r.name, parseProto((await this.call(`/subjects/${encodeURIComponent(r.subject)}/versions/${r.version}`)).schema));
			const message = [...linkProto(files).values()].find(
				(m) => m.path.length === 1 && m.path[0] === 0 && files.get("")!.messages[0]!.name === m.name.split(".").at(-1),
			)!;
			return (json) => Buffer.concat([header, Buffer.from([0]), protoFromJson(message, JSON.parse(json))]);
		}
		if (s.schemaType === "JSON") return (json) => Buffer.concat([header, Buffer.from(json)]);
		const schema = parseAvro(s.schema);
		return (json) => Buffer.concat([header, avroFromJson(schema, JSON.parse(json))]);
	}
}

/** The JSON encoding of Avro, in which a value of a union is `{"type": value}`. */
export function avroFromJson(schema: AvroSchema, json: unknown): Uint8Array {
	const w = new ByteWriter();
	const text = (s: string) => {
		const b = Buffer.from(s);
		w.zigzag(b.length).raw(b);
	};
	const put = (s: AvroSchema, v: any): void => {
		switch (s.kind) {
			case "null":
				return;
			case "boolean":
				w.byte(v ? 1 : 0);
				return;
			case "int":
			case "long":
				w.zigzag(BigInt(v));
				return;
			case "float":
				w.float(Number(v));
				return;
			case "double":
				w.double(Number(v));
				return;
			case "string":
				text(v);
				return;
			case "bytes": {
				const b = Buffer.from(v, "latin1");
				w.zigzag(b.length).raw(b);
				return;
			}
			case "fixed":
				w.raw(Buffer.from(v, "latin1"));
				return;
			case "enum":
				w.zigzag(s.symbols.indexOf(v));
				return;
			case "record":
				for (const f of s.fields) {
					const given = Object.hasOwn(v, f.name);
					if (!given && f.default === undefined) throw new Error(`the field ${f.name} is missing`);
					if (given) put(f.schema, v[f.name]);
					// A default is of the first type of a union.
					else if (f.schema.kind === "union") {
						w.zigzag(0);
						put(f.schema.branches[0]!, f.default);
					} else put(f.schema, f.default);
				}
				return;
			case "array":
				if (v.length > 0) w.zigzag(v.length);
				for (const x of v) put(s.items, x);
				w.zigzag(0);
				return;
			case "map": {
				const entries = Object.entries(v);
				if (entries.length > 0) w.zigzag(entries.length);
				for (const [k, x] of entries) {
					text(k);
					put(s.values, x);
				}
				w.zigzag(0);
				return;
			}
			case "union": {
				const [name, value] = v === null ? ["null", null] : (Object.entries(v)[0] as [string, unknown]);
				const i = s.branches.findIndex((b) => b.kind === name || avroName(b) === name || avroName(b).split(".").at(-1) === name);
				if (i === -1) throw new Error(`no type ${name} in the union`);
				w.zigzag(i);
				put(s.branches[i]!, value);
			}
		}
	};
	put(schema, json);
	return w.finish();
}

const VARINT = new Set(["int32", "int64", "uint32", "uint64"]);

export function protoFromJson(m: ProtoMessage, json: any): Uint8Array {
	const w = new ByteWriter();
	const put = (f: ProtoField, v: any): void => {
		const tag = (type: number) => w.varint(f.number * 8 + type);
		const block = (b: Uint8Array) => tag(2).varint(b.length).raw(b);
		if (f.message !== undefined) return void block(protoFromJson(f.message, v));
		if (f.enum !== undefined) return void tag(0).varint(BigInt(f.enum.numbers.get(v) ?? v));
		if (VARINT.has(f.scalar!)) return void tag(0).varint(BigInt(v));
		switch (f.scalar) {
			case "bool":
				return void tag(0).varint(v ? 1 : 0);
			case "sint32":
			case "sint64":
				return void tag(0).zigzag(BigInt(v));
			case "float":
				return void tag(5).float(Number(v));
			case "double":
				return void tag(1).double(Number(v));
			case "fixed32":
				return void tag(5).uint32(v);
			case "sfixed32":
				return void tag(5).int32(v);
			case "fixed64":
			case "sfixed64":
				return void tag(1).int64(BigInt.asIntN(64, BigInt(v)));
			case "bytes":
				return void block(Buffer.from(v, "base64"));
			default:
				return void block(Buffer.from(v));
		}
	};
	for (const [name, value] of Object.entries<any>(json)) {
		const f = m.fields.find((x) => x.name === name || x.jsonName === name);
		if (f === undefined) throw new Error(`no field ${name} in ${m.name}`);
		if (f.message?.mapEntry)
			for (const [key, v] of Object.entries(value))
				put(f, { key: f.message.fields[0]!.scalar === "bool" ? key === "true" : key, value: v });
		else if (f.repeated) for (const v of value) put(f, v);
		else put(f, value);
	}
	return w.finish();
}
