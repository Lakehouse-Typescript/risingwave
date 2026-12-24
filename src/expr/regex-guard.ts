import { type Context, createContext, Script } from "node:vm";
import { RisingWaveError, SqlState } from "../errors.ts";

/** Any pattern is done with a text of this length in no time. */
const SHORT = 20;
/** More steps than this may take longer than a moment. */
const MANY_STEPS = 1e8;
/** How long a pattern may take. One that has failed before gets less time, as a view may try it on every row. */
const limitMs = (failures: number): number => (failures === 0 ? 1000 : failures < 20 ? 50 : 2);

/** Something that matches one character, by the text of its pattern. */
interface One {
	readonly kind: "one";
	readonly source: string;
}

interface Group {
	readonly kind: "group";
	readonly choices: readonly (readonly Item[])[];
}

interface Item {
	readonly atom: One | Group;
	readonly min: number;
	readonly max: number;
}

/** Reads as much of a pattern as is needed to tell how it matches. */
class PatternReader {
	private readonly source: string;
	private at = 0;

	constructor(source: string) {
		this.source = source;
	}

	private take(re: RegExp): RegExpExecArray | null {
		re.lastIndex = this.at;
		const m = re.exec(this.source);
		if (m !== null) this.at = re.lastIndex;
		return m;
	}

	choices(): Item[][] {
		const out: Item[][] = [[]];
		while (this.at < this.source.length && this.source[this.at] !== ")") {
			if (this.take(/\|/y) !== null) {
				out.push([]);
				continue;
			}
			// These match a place and no character.
			if (this.take(/\^|\$|\\[bB]/y) !== null) continue;
			let atom: One | Group;
			if (this.take(/\((?:\?(?:[:=!]|<[=!]|<\w+>))?/y) !== null) {
				atom = { kind: "group", choices: this.choices() };
				if (this.take(/\)/y) === null) throw new SyntaxError("a group has no end");
			} else {
				const one = this.take(
					/\[\^?\]?(?:\\.|[^\]\\])*\]|\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|[pP]\{[^}]*\}|k<\w+>|.)|[\ud800-\udbff][\udc00-\udfff]|./sy,
				);
				atom = { kind: "one", source: one![0] };
			}
			const times = this.take(/([*+?]|\{(\d+)(,(\d*))?\})[?+]?/y);
			let min = 1;
			let max = 1;
			if (times !== null) {
				const [, sign, low, comma, high] = times;
				min = sign === "+" ? 1 : low === undefined ? 0 : Number(low);
				max =
					sign === "?"
						? 1
						: low === undefined
							? Number.POSITIVE_INFINITY
							: comma === undefined
								? min
								: high === ""
									? Number.POSITIVE_INFINITY
									: Number(high);
			}
			out.at(-1)!.push({ atom, min, max });
		}
		return out;
	}
}

const onesOf = (choices: Group["choices"]): One[] =>
	choices.flatMap((items) => items.flatMap(({ atom }) => (atom.kind === "one" ? [atom] : onesOf(atom.choices))));

/** The character that a pattern stands for, or null for one that stands for several. */
function literal({ source }: One): string | null {
	if (/^[^\\[.]/.test(source)) return source;
	return /^\\[^\w]$/.test(source) ? source.slice(1) : null;
}

/**
 * True when a text that matches a group several times can be cut in only one way, because each
 * part starts or ends with a character that is nowhere else in it, as in `(\w+\.)+`.
 */
function isCutOneWay({ choices }: Group, flags: string): boolean {
	if (choices.length > 1) {
		// Words that start with different characters.
		const first = choices.map(([item]) => (item?.atom.kind === "one" && item.min === 1 && item.max === 1 ? literal(item.atom) : null));
		const fixed = choices.every((items) => items.every((i) => i.atom.kind === "one" && i.min === i.max));
		return fixed && !flags.includes("i") && first.every((c) => c !== null) && new Set(first).size === first.length;
	}
	const items = choices[0]!;
	if (items.every((i) => i.atom.kind === "one" && i.min === i.max)) return true;
	return [items[0]!, items.at(-1)!].some((edge) => {
		if (edge.atom.kind !== "one" || edge.min !== 1 || edge.max !== 1) return false;
		const c = literal(edge.atom);
		if (c === null) return false;
		return onesOf(choices).every((o) => o === edge.atom || !new RegExp(o.source, flags.replace(/[gy]/g, "")).test(c));
	});
}

/** With how many powers of the length of the text the number of steps can go up. */
function powerOf(choices: Group["choices"], flags: string): number {
	let most = 0;
	for (const items of choices) {
		let power = 0;
		for (const { atom, min, max } of items) {
			const many = max > min && max > 9;
			if (many) power++;
			if (atom.kind === "one") continue;
			if (many && !isCutOneWay(atom, flags)) return Number.POSITIVE_INFINITY;
			power += powerOf(atom.choices, flags);
		}
		most = Math.max(most, power);
	}
	return most;
}

const powers = new WeakMap<RegExp, number>();
const failures = new WeakMap<RegExp, number>();

function power(re: RegExp): number {
	let p = powers.get(re);
	if (p === undefined) {
		try {
			p = powerOf(new PatternReader(re.source).choices(), re.flags) + 1;
		} catch {
			p = Number.POSITIVE_INFINITY;
		}
		powers.set(re, p);
	}
	return p;
}

/** About how many ways there are to divide a text between the repetitions of a pattern. */
function steps(length: number, repetitions: number): number {
	let n = 1;
	for (let i = 1; i <= repetitions && n < MANY_STEPS; i++) n *= length / i;
	return n;
}

let box: Context | null = null;
let script: Script | null = null;

/**
 * Matches an expression where it left off. Some patterns, such as `(a+)+$`, need twice the
 * time for each character more, and nothing else runs meanwhile. Those are given up after a second.
 */
export function execGuarded(re: RegExp, text: string): RegExpExecArray | null {
	if (text.length < SHORT || steps(text.length, power(re)) < MANY_STEPS) return re.exec(text);
	box ??= createContext({ run: null });
	script ??= new Script("run()");
	box.run = () => re.exec(text);
	const failed = failures.get(re) ?? 0;
	try {
		return script.runInContext(box, { timeout: limitMs(failed) });
	} catch (error) {
		if ((error as { code?: string }).code !== "ERR_SCRIPT_EXECUTION_TIMEOUT") throw error;
		failures.set(re, failed + 1);
		throw new RisingWaveError(SqlState.StatementTooComplex, "the regular expression takes too long to match", {
			hint: "Avoid a repetition inside of a repetition, such as (a+)+.",
		});
	} finally {
		box.run = null;
	}
}
