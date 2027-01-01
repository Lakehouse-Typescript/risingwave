const QUOTE = 34;
const NEWLINE = 10;
const RETURN = 13;

/** Cuts bytes into records at line breaks. In CSV, a line break inside quotes belongs to the record. */
export class RecordSplitter {
	private readonly quotes: boolean;
	private readonly parts: Buffer[] = [];
	private length = 0;
	private quoted = false;
	/** Where the last record starts. */
	start: number;
	/** Where it ends, with its line break. */
	end: number;

	/** `at` is where the first bytes are in the file. */
	constructor(quotes: boolean, at = 0) {
		this.quotes = quotes;
		this.start = at;
		this.end = at;
	}

	*push(bytes: Buffer): Generator<Buffer> {
		let start = 0;
		if (this.quotes) {
			for (let i = 0; i < bytes.length; i++) {
				const c = bytes[i];
				if (c === QUOTE) this.quoted = !this.quoted;
				else if (c === NEWLINE && !this.quoted) {
					yield this.cut(bytes, start, i);
					start = i + 1;
				}
			}
		} else {
			for (let i = bytes.indexOf(NEWLINE); i !== -1; i = bytes.indexOf(NEWLINE, start)) {
				yield this.cut(bytes, start, i);
				start = i + 1;
			}
		}
		if (start < bytes.length) {
			this.parts.push(bytes.subarray(start));
			this.length += bytes.length - start;
		}
	}

	/** True when a quote has been opened and not closed. */
	get open(): boolean {
		return this.quoted;
	}

	/** Number of bytes behind the last line break. */
	get pending(): number {
		return this.length;
	}

	/** The last record, when there is no line break behind it. */
	*finish(): Generator<Buffer> {
		if (this.length === 0) return;
		const last = this.join();
		this.start = this.end;
		this.end += last.length;
		yield last.at(-1) === RETURN ? last.subarray(0, -1) : last;
	}

	private cut(bytes: Buffer, start: number, end: number): Buffer {
		this.start = this.end;
		this.end += this.length + end + 1 - start;
		if (this.length > 0) {
			this.parts.push(bytes.subarray(start, end));
			this.length += end - start;
			const record = this.join();
			return record.at(-1) === RETURN ? record.subarray(0, -1) : record;
		}
		return bytes.subarray(start, end > start && bytes[end - 1] === RETURN ? end - 1 : end);
	}

	/** Join fragments once, when the complete record is available. */
	private join(): Buffer {
		const record = this.parts.length === 1 ? this.parts[0]! : Buffer.concat(this.parts, this.length);
		this.parts.length = 0;
		this.length = 0;
		return record;
	}
}

/** The fields of one record, with quotes as in RFC 4180. */
export function csvFields(text: string, delimiter: string): string[] {
	if (!text.includes('"')) return text.split(delimiter);
	const out: string[] = [];
	let i = 0;
	for (;;) {
		let field = "";
		if (text[i] === '"') {
			i++;
			for (;;) {
				const end = text.indexOf('"', i);
				if (end === -1) {
					field += text.slice(i);
					i = text.length;
					break;
				}
				field += text.slice(i, end);
				i = end + 1;
				if (text[i] !== '"') break;
				field += '"';
				i++;
			}
		}
		const end = text.indexOf(delimiter, i);
		field += text.slice(i, end === -1 ? text.length : end);
		out.push(field);
		if (end === -1) return out;
		i = end + 1;
	}
}
