const QUOTE = 34;
const NEWLINE = 10;
const RETURN = 13;

/** Cuts bytes into records at line breaks. In CSV, a line break inside quotes belongs to the record. */
export class RecordSplitter {
	private readonly quotes: boolean;
	private rest: Buffer = Buffer.alloc(0);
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
		const from = this.rest.length;
		const all = from === 0 ? bytes : Buffer.concat([this.rest, bytes]);
		let start = 0;
		if (this.quotes) {
			for (let i = from; i < all.length; i++) {
				const c = all[i];
				if (c === QUOTE) this.quoted = !this.quoted;
				else if (c === NEWLINE && !this.quoted) {
					yield this.cut(all, start, i);
					start = i + 1;
				}
			}
		} else {
			for (let i = all.indexOf(NEWLINE, from); i !== -1; i = all.indexOf(NEWLINE, start)) {
				yield this.cut(all, start, i);
				start = i + 1;
			}
		}
		this.rest = all.subarray(start);
	}

	/** True when a quote has been opened and not closed. */
	get open(): boolean {
		return this.quoted;
	}

	/** Number of bytes behind the last line break. */
	get pending(): number {
		return this.rest.length;
	}

	/** The last record, when there is no line break behind it. */
	*finish(): Generator<Buffer> {
		if (this.rest.length === 0) return;
		const last = this.rest;
		this.rest = Buffer.alloc(0);
		this.start = this.end;
		this.end += last.length;
		yield last.at(-1) === RETURN ? last.subarray(0, -1) : last;
	}

	private cut(all: Buffer, start: number, end: number): Buffer {
		this.start = this.end;
		this.end += end + 1 - start;
		return all.subarray(start, end > start && all[end - 1] === RETURN ? end - 1 : end);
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
