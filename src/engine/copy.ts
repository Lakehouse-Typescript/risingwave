import { csvFields, RecordSplitter } from "../connectors/csv.ts";
import { invalidParam, messageOf, notSupported, RisingWaveError, SqlState } from "../errors.ts";
import type { Statement } from "../sql/ast.ts";
import type { DataType } from "../types/data-type.ts";
import { type Value, valueFromText, valueToText } from "../types/value.ts";
import { findTable, type RowFiller } from "./dml.ts";
import type { Session, StatementResult } from "./session.ts";

type CopyFrom = Extract<Statement, { kind: "copyFrom" }>;

interface Format {
	readonly csv: boolean;
	readonly delimiter: string;
	readonly nullText: string;
	readonly header: boolean;
}

function formatOf(options: Readonly<Record<string, string>>): Format {
	const format = (options.format ?? "text").toLowerCase();
	if (format !== "text" && format !== "csv") throw notSupported(`COPY with format ${format}`, "Use text or csv");
	for (const [k, v] of Object.entries(options)) {
		// Tools like to say what is the default.
		if (((k === "quote" || k === "escape") && v === '"') || (k === "encoding" && /^utf-?8$/i.test(v))) continue;
		if (!["format", "delimiter", "null", "header"].includes(k)) throw notSupported(`the COPY option ${k}`);
	}
	const csv = format === "csv";
	const delimiter = options.delimiter ?? (csv ? "," : "\t");
	if (delimiter.length !== 1 || /[\r\n"\\]/.test(delimiter)) throw invalidParam("delimiter", "it has to be a single character");
	return {
		csv,
		delimiter,
		nullText: options.null ?? (csv ? "" : "\\N"),
		header: options.header !== undefined && !/^(false|off|0)$/i.test(options.header),
	};
}

const ESCAPES: Readonly<Record<string, string>> = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };
const unescaped = (s: string) =>
	s.includes("\\")
		? s.replace(/\\(?:x([0-9a-fA-F]{1,2})|([0-7]{1,3})|([\s\S]))/g, (_, hex?: string, octal?: string, c?: string) =>
				c !== undefined ? (ESCAPES[c] ?? c) : String.fromCharCode(Number.parseInt(hex ?? octal!, hex === undefined ? 8 : 16)),
			)
		: s;
const NAMES: Readonly<Record<string, string>> = {
	"\b": "\\b",
	"\f": "\\f",
	"\n": "\\n",
	"\r": "\\r",
	"\t": "\\t",
	"\v": "\\v",
	"\\": "\\\\",
};

/** `COPY table FROM STDIN`. All rows are added when the data has ended, or none. */
export class CopyIn {
	private readonly session: Session;
	private readonly format: Format;
	private readonly splitter: RecordSplitter;
	private readonly filler: RowFiller;
	private readonly columns: readonly { readonly at: number; readonly type: DataType }[];
	private readonly rows: Value[][] = [];
	private skip: boolean;
	private line = 0;
	private over = false;

	constructor(session: Session, s: CopyFrom) {
		this.session = session;
		this.format = formatOf(s.options);
		this.splitter = new RecordSplitter(this.format.csv);
		this.filler = session.filler(findTable(session, s.table, "insert into"));
		this.columns = this.filler.columns(s.columns);
		this.skip = this.format.header;
	}

	write(bytes: Buffer): void {
		// The client may use its buffer again.
		for (const record of this.splitter.push(Buffer.from(bytes))) this.add(record);
	}

	private add(record: Buffer): void {
		this.line++;
		if (this.skip) {
			this.skip = false;
			return;
		}
		if (this.over) return;
		const text = record.toString("utf8");
		if (text === "\\.") {
			this.over = true;
			return;
		}
		const { csv, delimiter, nullText } = this.format;
		const fields = csv ? csvFields(text, delimiter) : this.split(text);
		const { columns, line } = this;
		if (fields.length !== columns.length)
			throw new RisingWaveError(
				SqlState.BadCopyFileFormat,
				`line ${line} of the COPY data has ${fields.length} values for ${columns.length} columns`,
			);
		const row = this.filler.empty();
		for (let i = 0; i < fields.length; i++) {
			const field = fields[i]!;
			const { at, type } = columns[i]!;
			// In CSV, an empty value with quotes is an empty text.
			if (field === nullText && !(csv && nullText === "" && text.includes('""') && type.kind === "varchar" && this.quoted(text, i)))
				continue;
			try {
				row[at] = valueFromText(type, csv ? field : unescaped(field), this.session.timeZone);
			} catch (error) {
				throw new RisingWaveError(SqlState.InvalidTextRepresentation, `line ${line} of the COPY data: ${messageOf(error)}`, {
					cause: error,
				});
			}
		}
		this.rows.push(this.filler.complete(row, columns));
	}

	private quoted(text: string, column: number): boolean {
		const marked = csvFields(text.replaceAll(/(^|[^"])""(?=$|[^"])/g, '$1"\u0001"'), this.format.delimiter);
		return marked[column] === "\u0001";
	}

	/** Splits at delimiters that have no backslash in front. */
	private split(text: string): string[] {
		const { delimiter } = this.format;
		if (!text.includes(`\\${delimiter}`)) return text.split(delimiter);
		const out = [""];
		for (let i = 0; i < text.length; i++) {
			const c = text[i]!;
			if (c === delimiter) out.push("");
			else out[out.length - 1] += c === "\\" ? c + (text[++i] ?? "") : c;
		}
		return out;
	}

	async finish(): Promise<string> {
		if (this.splitter.open)
			throw new RisingWaveError(SqlState.BadCopyFileFormat, `line ${this.line + 1} of the COPY data has a quote that is not closed`);
		for (const record of this.splitter.finish()) this.add(record);
		await this.session.store(this.filler.table, this.rows);
		return `COPY ${this.rows.length}`;
	}
}

/** `COPY ... TO STDOUT`. */
export class CopyOut {
	private readonly result: StatementResult;
	private readonly format: Format;
	private readonly zone: string;
	/** Number of rows so far. */
	rows = 0;

	constructor(result: StatementResult, options: Readonly<Record<string, string>>, zone: string) {
		this.result = result;
		this.format = formatOf(options);
		this.zone = zone;
	}

	async *lines(): AsyncGenerator<Buffer> {
		const { result, zone } = this;
		const { csv, delimiter, nullText, header } = this.format;
		const columns = result.columns!;
		const quote = (s: string) =>
			s === nullText || s.includes('"') || s.includes(delimiter) || /[\r\n]/.test(s) || s === "\\." ? `"${s.replaceAll('"', '""')}"` : s;
		const plain = (s: string) =>
			s.replace(/[\b\f\n\r\t\v\\]/g, (c) => NAMES[c]!).replaceAll(delimiter === "\t" ? "\0" : delimiter, `\\${delimiter}`);
		const field = csv ? quote : plain;
		if (header) yield Buffer.from(`${columns.map((c) => field(c.name)).join(delimiter)}\n`);
		for await (const batch of result.batches) {
			let text = "";
			for (const row of batch)
				text += `${row.map((v, i) => (v === null ? nullText : columns[i]!.type.kind === "boolean" ? (v ? "t" : "f") : field(valueToText(columns[i]!.type, v, zone)))).join(delimiter)}\n`;
			this.rows += batch.length;
			if (text !== "") yield Buffer.from(text);
		}
	}
}
