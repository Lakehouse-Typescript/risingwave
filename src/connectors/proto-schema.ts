import { ByteReader } from "./bytes.ts";

export type ProtoScalar =
	| "double"
	| "float"
	| "int32"
	| "int64"
	| "uint32"
	| "uint64"
	| "sint32"
	| "sint64"
	| "fixed32"
	| "fixed64"
	| "sfixed32"
	| "sfixed64"
	| "bool"
	| "string"
	| "bytes";

export interface ProtoEnum {
	readonly name: string;
	/** Names by number. Of two names for one number, the first. */
	readonly names: ReadonlyMap<number, string>;
	readonly numbers: ReadonlyMap<string, number>;
	/** What a field has when it is not in a message. */
	readonly first: string;
}

export interface ProtoField {
	readonly name: string;
	readonly jsonName: string;
	readonly number: number;
	readonly scalar?: ProtoScalar;
	readonly message?: ProtoMessage;
	readonly enum?: ProtoEnum;
	readonly repeated: boolean;
	readonly required: boolean;
	/** Whether a message can tell that the field is missing. */
	readonly presence: boolean;
	readonly packed: boolean;
	readonly group: boolean;
}

export interface ProtoMessage {
	readonly name: string;
	readonly fields: ProtoField[];
	/** An entry of a map field, with the fields `key` and `value`. */
	readonly mapEntry: boolean;
	/** Where the message stands in its file: its place, or that of the message it is in, and so on. */
	readonly path: readonly number[];
}

/** A file as its text or descriptor has it, with types that are names. */
interface RawField {
	name: string;
	number: number;
	label: "optional" | "required" | "repeated" | "";
	type: string;
	oneof: boolean;
	packed?: boolean;
	jsonName?: string;
	/** `[features.field_presence = ...]` of an edition. */
	presence?: string;
	group?: boolean;
}
interface RawEnum {
	name: string;
	values: [name: string, number: number][];
}
interface RawMessage {
	name: string;
	fields: RawField[];
	messages: RawMessage[];
	enums: RawEnum[];
	mapEntry: boolean;
}
export interface RawFile {
	space: string;
	/** `proto2`, `proto3`, or an edition such as `2023`. */
	syntax: string;
	imports: string[];
	messages: RawMessage[];
	enums: RawEnum[];
	/** File-wide features of an edition. */
	features: Record<string, string>;
}

const SCALARS: ReadonlySet<string> = new Set<ProtoScalar>([
	"double",
	"float",
	"int32",
	"int64",
	"uint32",
	"uint64",
	"sint32",
	"sint64",
	"fixed32",
	"fixed64",
	"sfixed32",
	"sfixed64",
	"bool",
	"string",
	"bytes",
]);

/** `file_name` becomes `fileName`. */
const camel = (name: string): string => name.replace(/_+(.)?/g, (_, c: string | undefined) => (c ?? "").toUpperCase());

const TOKEN =
	/\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/|("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')|([A-Za-z_][\w]*)|(0[xX][\da-fA-F]+|\d+(?:\.\d*)?(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?)|([^\s\w])/gy;

/** Reads the text of a `.proto` file. */
class ProtoParser {
	private readonly tokens: string[] = [];
	private at = 0;

	constructor(text: string) {
		TOKEN.lastIndex = 0;
		while (TOKEN.lastIndex < text.length) {
			const from = TOKEN.lastIndex;
			const m = TOKEN.exec(text);
			if (m === null) throw new Error(`the Protobuf schema has something unexpected at "${text.slice(from, from + 20)}"`);
			const token = m[1] ?? m[2] ?? m[3] ?? m[4];
			if (token !== undefined) this.tokens.push(token);
		}
	}

	private peek(): string {
		return this.tokens[this.at] ?? "";
	}

	private next(): string {
		const t = this.tokens[this.at++];
		if (t === undefined) throw new Error("the Protobuf schema ends too early");
		return t;
	}

	private accept(t: string): boolean {
		if (this.peek() !== t) return false;
		this.at++;
		return true;
	}

	private expect(t: string): void {
		const got = this.next();
		if (got !== t) throw new Error(`the Protobuf schema has "${got}" where "${t}" is expected`);
	}

	private ident(): string {
		const t = this.next();
		if (!/^[A-Za-z_]\w*$/.test(t)) throw new Error(`the Protobuf schema has "${t}" where a name is expected`);
		return t;
	}

	/** A name with dots, which can start with one. */
	private path(): string {
		let out = this.accept(".") ? "." : "";
		out += this.ident();
		while (this.accept(".")) out += `.${this.ident()}`;
		return out;
	}

	private string(): string {
		let out = "";
		let t = this.next();
		if (!/^["']/.test(t)) throw new Error(`the Protobuf schema has "${t}" where a text is expected`);
		for (;;) {
			out += t.slice(1, -1).replace(/\\(.)/g, "$1");
			if (!/^["']/.test(this.peek())) return out;
			t = this.next();
		}
	}

	private int(): number {
		const minus = this.accept("-");
		const n = Number(this.next());
		if (!Number.isInteger(n)) throw new Error("the Protobuf schema has something else where a number is expected");
		return minus ? -n : n;
	}

	/** Moves over a value or a block of an option. */
	private value(): string {
		if (this.peek() === "{" || this.peek() === "[") {
			let depth = 0;
			do {
				const t = this.next();
				if (t === "{" || t === "[") depth++;
				else if (t === "}" || t === "]") depth--;
			} while (depth > 0);
			return "";
		}
		if (/^["']/.test(this.peek())) return this.string();
		let out = this.next();
		if (out === "-" || out === "+") out += this.next();
		while (this.accept(".")) out += `.${this.next()}`;
		return out;
	}

	private optionName(): string {
		let out = "";
		do {
			if (this.accept("(")) {
				out += `(${this.path()})`;
				this.expect(")");
			} else out += this.ident();
			if (this.peek() === ".") out += ".";
		} while (this.accept("."));
		return out;
	}

	/** `option a = b;`, after the first word. */
	private option(): [string, string] {
		const name = this.optionName();
		this.expect("=");
		const value = this.value();
		this.accept(";");
		return [name, value];
	}

	/** `[a = b, c = d]` after a field. */
	private options(): Record<string, string> {
		const out: Record<string, string> = {};
		if (!this.accept("[")) return out;
		do {
			const name = this.optionName();
			this.expect("=");
			out[name] = this.value();
		} while (this.accept(","));
		this.expect("]");
		return out;
	}

	private skipBlock(): void {
		while (this.peek() !== "{" && this.peek() !== ";") this.next();
		if (this.accept(";")) return;
		this.value();
	}

	private skipStatement(): void {
		while (this.next() !== ";");
	}

	file(): RawFile {
		const out: RawFile = { space: "", syntax: "proto2", imports: [], messages: [], enums: [], features: {} };
		while (this.at < this.tokens.length) {
			const word = this.next();
			switch (word) {
				case ";":
					break;
				case "syntax":
				case "edition":
					this.expect("=");
					out.syntax = this.string();
					this.expect(";");
					break;
				case "package":
					out.space = this.path();
					this.expect(";");
					break;
				case "import":
					if (!this.accept("public")) this.accept("weak");
					out.imports.push(this.string());
					this.expect(";");
					break;
				case "option": {
					const [name, value] = this.option();
					if (name.startsWith("features.")) out.features[name.slice(9)] = value;
					break;
				}
				case "message":
					out.messages.push(this.message());
					break;
				case "enum":
					out.enums.push(this.enum());
					break;
				case "service":
				case "extend":
					this.skipBlock();
					break;
				default:
					throw new Error(`the Protobuf schema has an unexpected "${word}"`);
			}
		}
		return out;
	}

	private enum(): RawEnum {
		const out: RawEnum = { name: this.ident(), values: [] };
		this.expect("{");
		while (!this.accept("}")) {
			if (this.accept(";")) continue;
			const name = this.ident();
			if (name === "option" && this.peek() !== "=") this.option();
			else if (name === "reserved" && this.peek() !== "=") this.skipStatement();
			else {
				this.expect("=");
				out.values.push([name, this.int()]);
				this.options();
				this.expect(";");
			}
		}
		return out;
	}

	private message(name = this.ident()): RawMessage {
		const out: RawMessage = { name, fields: [], messages: [], enums: [], mapEntry: false };
		this.expect("{");
		this.body(out, false);
		return out;
	}

	private body(out: RawMessage, oneof: boolean): void {
		while (!this.accept("}")) {
			if (this.accept(";")) continue;
			const word = this.peek();
			const after = this.tokens[this.at + 1];
			// These words can also be types of fields, as in `message message = 1`.
			const alone = after !== undefined && /^[\w]/.test(after) && this.tokens[this.at + 2] === "{";
			if (word === "message" && alone) {
				this.next();
				out.messages.push(this.message());
			} else if (word === "enum" && alone) {
				this.next();
				out.enums.push(this.enum());
			} else if (word === "oneof" && alone) {
				this.next();
				this.ident();
				this.expect("{");
				this.body(out, true);
			} else if (
				word === "option" &&
				(after === "(" || this.tokens[this.at + 2] === "=" || this.tokens[this.at + 2] === ".") &&
				!/^\d/.test(this.tokens[this.at + 3] ?? "")
			) {
				this.next();
				this.option();
			} else if (word === "extend" && this.tokens[this.at + 2] !== "=") {
				this.next();
				this.skipBlock();
			} else if ((word === "reserved" || word === "extensions") && this.tokens[this.at + 2] !== "=") this.skipStatement();
			else this.field(out, oneof);
		}
	}

	private field(out: RawMessage, oneof: boolean): void {
		let label: RawField["label"] = "";
		if (["optional", "required", "repeated"].includes(this.peek()) && this.tokens[this.at + 1] !== "=")
			label = this.next() as RawField["label"];
		if (this.peek() === "map" && this.tokens[this.at + 1] === "<") {
			this.at += 2;
			const key = this.ident();
			this.expect(",");
			const value = this.path();
			this.expect(">");
			const name = this.ident();
			const entry = `${camel(`_${name}`)}Entry`;
			const plain = { label: "" as const, oneof: false };
			out.messages.push({
				name: entry,
				mapEntry: true,
				messages: [],
				enums: [],
				fields: [
					{ name: "key", number: 1, type: key, ...plain },
					{ name: "value", number: 2, type: value, ...plain },
				],
			});
			this.expect("=");
			const number = this.int();
			this.options();
			this.expect(";");
			out.fields.push({ name, number, type: entry, label: "repeated", oneof: false });
			return;
		}
		if (this.peek() === "group" && this.tokens[this.at + 2] === "=") {
			this.next();
			const type = this.ident();
			this.expect("=");
			const number = this.int();
			this.options();
			out.messages.push(this.message(type));
			out.fields.push({ name: type.toLowerCase(), number, type, label, oneof, group: true });
			return;
		}
		const type = this.path();
		const name = this.ident();
		this.expect("=");
		const number = this.int();
		const o = this.options();
		this.expect(";");
		out.fields.push({
			name,
			number,
			type,
			label,
			oneof,
			...(o.packed === undefined ? {} : { packed: o.packed === "true" }),
			...(o.json_name === undefined ? {} : { jsonName: o.json_name }),
			...(o["features.field_presence"] === undefined ? {} : { presence: o["features.field_presence"] }),
			...(o["features.repeated_field_encoding"] === undefined ? {} : { packed: o["features.repeated_field_encoding"] === "PACKED" }),
			...(o["features.message_encoding"] === "DELIMITED" ? { group: true } : {}),
		});
	}
}

export const parseProto = (text: string): RawFile => new ProtoParser(text).file();

// ---- descriptors ----

/** The fields of a message by number, without knowing its schema. */
function parts(bytes: Uint8Array): Map<number, (number | bigint | Uint8Array)[]> {
	const out = new Map<number, (number | bigint | Uint8Array)[]>();
	const r = new ByteReader(bytes);
	while (r.at < r.end) {
		const tag = Number(r.varint());
		const wire = tag & 7;
		const v = wire === 0 ? r.varint() : wire === 1 ? r.uint64() : wire === 2 ? r.bytes(r.length()) : wire === 5 ? r.uint32() : null;
		if (v === null) throw new Error("not a Protobuf descriptor");
		const list = out.get(tag >>> 3);
		if (list === undefined) out.set(tag >>> 3, [v]);
		else list.push(v);
	}
	return out;
}

const TYPES = [
	"",
	"double",
	"float",
	"int64",
	"uint64",
	"int32",
	"fixed64",
	"fixed32",
	"bool",
	"string",
	"group",
	"message",
	"bytes",
	"uint32",
	"enum",
	"sfixed32",
	"sfixed64",
	"sint32",
	"sint64",
];
const LABELS = ["", "optional", "required", "repeated"] as const;

/** Reads a `FileDescriptorSet`, as `protoc --descriptor_set_out` writes it. */
export function readDescriptorSet(bytes: Uint8Array): Map<string, RawFile> {
	type Parts = ReturnType<typeof parts>;
	const text = (p: Parts, n: number): string =>
		p.get(n) === undefined ? "" : Buffer.from(p.get(n)!.at(-1) as Uint8Array).toString("utf8");
	const texts = (p: Parts, n: number): string[] => (p.get(n) ?? []).map((b) => Buffer.from(b as Uint8Array).toString("utf8"));
	const num = (p: Parts, n: number): number | undefined =>
		p.get(n) === undefined ? undefined : Number(BigInt.asIntN(32, BigInt(p.get(n)!.at(-1) as number)));
	const subs = (p: Parts, n: number): Parts[] => (p.get(n) ?? []).map((b) => parts(b as Uint8Array));
	const enumOf = (p: Parts): RawEnum => ({ name: text(p, 1), values: subs(p, 2).map((v) => [text(v, 1), num(v, 2) ?? 0]) });
	const fieldOf = (p: Parts): RawField => {
		const type = TYPES[num(p, 5) ?? 0] ?? "";
		const packed = subs(p, 8).map((o) => num(o, 2))[0];
		// Optional fields of proto3 are in a oneof of their own.
		const optional = num(p, 17) === 1;
		return {
			name: text(p, 1),
			number: num(p, 3) ?? 0,
			label: optional ? "optional" : LABELS[num(p, 4) ?? 0] === "optional" ? "" : (LABELS[num(p, 4) ?? 0] ?? ""),
			type: SCALARS.has(type) ? type : text(p, 6),
			oneof: p.has(9) && !optional,
			...(packed === undefined ? {} : { packed: packed === 1 }),
			...(p.has(10) ? { jsonName: text(p, 10) } : {}),
			...(type === "group" ? { group: true } : {}),
		};
	};
	const messageOf = (p: Parts): RawMessage => ({
		name: text(p, 1),
		fields: subs(p, 2).map(fieldOf),
		messages: subs(p, 3).map(messageOf),
		enums: subs(p, 4).map(enumOf),
		mapEntry: subs(p, 7).some((o) => num(o, 7) === 1),
	});
	return new Map(
		subs(parts(bytes), 1).map((f) => [
			text(f, 1),
			{
				space: text(f, 2),
				syntax: num(f, 14) === undefined ? text(f, 12) || "proto2" : String(num(f, 14)),
				imports: texts(f, 3),
				messages: subs(f, 4).map(messageOf),
				enums: subs(f, 5).map(enumOf),
				features: {},
			},
		]),
	);
}

/** The files that every Protobuf compiler knows. */
const KNOWN: Readonly<Record<string, string>> = {
	timestamp: "message Timestamp { int64 seconds = 1; int32 nanos = 2; }",
	duration: "message Duration { int64 seconds = 1; int32 nanos = 2; }",
	any: "message Any { string type_url = 1; bytes value = 2; }",
	empty: "message Empty {}",
	field_mask: "message FieldMask { repeated string paths = 1; }",
	source_context: "message SourceContext { string file_name = 1; }",
	struct:
		"message Struct { map<string, Value> fields = 1; } enum NullValue { NULL_VALUE = 0; } message ListValue { repeated Value values = 1; } message Value { oneof kind { NullValue null_value = 1; double number_value = 2; string string_value = 3; bool bool_value = 4; Struct struct_value = 5; ListValue list_value = 6; } }",
	wrappers:
		"message DoubleValue { double value = 1; } message FloatValue { float value = 1; } message Int64Value { int64 value = 1; } message UInt64Value { uint64 value = 1; } message Int32Value { int32 value = 1; } message UInt32Value { uint32 value = 1; } message BoolValue { bool value = 1; } message StringValue { string value = 1; } message BytesValue { bytes value = 1; }",
	type: 'import "google/protobuf/any.proto"; import "google/protobuf/source_context.proto"; enum Syntax { SYNTAX_PROTO2 = 0; SYNTAX_PROTO3 = 1; SYNTAX_EDITIONS = 2; } message Option { string name = 1; Any value = 2; }',
	descriptor: "",
};

const knownFile = (name: string): RawFile | undefined => {
	const text = KNOWN[/^google\/protobuf\/(\w+)\.proto$/.exec(name)?.[1] ?? ""];
	return text === undefined ? undefined : { ...parseProto(text), space: "google.protobuf", syntax: "proto3" };
};

/** All messages of a set of files, with the names in them resolved. */
export function linkProto(files: ReadonlyMap<string, RawFile>): Map<string, ProtoMessage> {
	const all = new Map(files);
	const queue = [...files.values()];
	for (let f = queue.pop(); f !== undefined; f = queue.pop()) {
		for (const i of f.imports) {
			if (all.has(i)) continue;
			const known = knownFile(i);
			if (known === undefined) throw new Error(`the Protobuf schema imports "${i}", which is not among its references`);
			all.set(i, known);
			queue.push(known);
		}
	}
	const messages = new Map<string, ProtoMessage>();
	const enums = new Map<string, ProtoEnum>();
	const open: { raw: RawMessage; message: ProtoMessage; file: RawFile }[] = [];
	const addEnum = (e: RawEnum, space: string) => {
		const names = new Map<number, string>();
		for (const [name, n] of e.values) if (!names.has(n)) names.set(n, name);
		const name = space === "" ? e.name : `${space}.${e.name}`;
		enums.set(name, { name, names, numbers: new Map(e.values), first: e.values[0]?.[0] ?? "" });
	};
	const addMessage = (raw: RawMessage, space: string, path: readonly number[], file: RawFile) => {
		const name = space === "" ? raw.name : `${space}.${raw.name}`;
		const message: ProtoMessage = { name, fields: [], mapEntry: raw.mapEntry, path };
		messages.set(name, message);
		open.push({ raw, message, file });
		for (const [i, m] of raw.messages.entries()) addMessage(m, name, [...path, i], file);
		for (const e of raw.enums) addEnum(e, name);
	};
	for (const file of all.values()) {
		for (const [i, m] of file.messages.entries()) addMessage(m, file.space, [i], file);
		for (const e of file.enums) addEnum(e, file.space);
	}
	/** Looks a name up from the inside out. */
	const find = (name: string, from: string): ProtoMessage | ProtoEnum => {
		if (name.startsWith(".")) {
			const found = messages.get(name.slice(1)) ?? enums.get(name.slice(1));
			if (found !== undefined) return found;
		}
		for (let space = from; ; space = space.slice(0, Math.max(0, space.lastIndexOf(".")))) {
			const full = space === "" ? name : `${space}.${name}`;
			const found = messages.get(full) ?? enums.get(full);
			if (found !== undefined) return found;
			if (space === "") throw new Error(`the Protobuf schema has no type "${name}"`);
		}
	};
	for (const { raw, message, file } of open) {
		const implicit = file.syntax === "proto3" || file.features.field_presence === "IMPLICIT";
		const packs = file.syntax !== "proto2" && file.features.repeated_field_encoding !== "EXPANDED";
		for (const f of raw.fields) {
			const scalar = SCALARS.has(f.type) ? (f.type as ProtoScalar) : undefined;
			const type = scalar === undefined ? find(f.type, message.name) : undefined;
			const inner = type !== undefined && "fields" in type ? type : undefined;
			const repeated = f.label === "repeated";
			message.fields.push({
				name: f.name,
				jsonName: f.jsonName ?? camel(f.name),
				number: f.number,
				...(scalar === undefined ? {} : { scalar }),
				...(inner === undefined ? {} : { message: inner }),
				...(type !== undefined && "names" in type ? { enum: type } : {}),
				repeated,
				required: f.label === "required" || f.presence === "LEGACY_REQUIRED",
				presence:
					!repeated &&
					(inner !== undefined || f.oneof || f.label !== "" || (f.presence === undefined ? !implicit : f.presence !== "IMPLICIT")),
				packed: repeated && inner === undefined && scalar !== "string" && scalar !== "bytes" && (f.packed ?? packs),
				group: f.group === true || (inner !== undefined && !inner.mapEntry && file.features.message_encoding === "DELIMITED"),
			});
		}
	}
	return messages;
}
