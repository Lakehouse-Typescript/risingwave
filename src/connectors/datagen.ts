import { setTimeout } from "node:timers/promises";
import { bindError, invalidParam, notSupported } from "../errors.ts";
import type { DataType } from "../types/data-type.ts";
import { parseTimestamptz } from "../types/datetime.ts";
import { Decimal } from "../types/decimal.ts";
import type { Row, Value } from "../types/value.ts";
import type { ConnectorConfig, ReadConfig, SourceBatch, SourceConnector } from "./connector.ts";
import { duration, oneOf, whole } from "./options.ts";
import { Random } from "./random.ts";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const MAX_BATCH = 1024;
/** Largest number that random and sequence fields go to when nothing else is said. */
const DEFAULT_MAX = 32767;
const DEFAULT_LENGTH = 10;
const SEED_STEP = 0x9e3779b1;

/** The value of a field in some row. Null when a sequence has come to its end. */
type Field = (n: number) => Value;

function field(type: DataType, name: string, options: ConnectorConfig["options"], split: number, splits: number): Field {
	const prefix = `fields.${name.toLowerCase()}`;
	const seed = whole(options, `${prefix}.seed`, 0) ^ split;
	const random = (n: number) => new Random((Math.imul(n, SEED_STEP) ^ seed) >>> 0);
	const number = (key: string, or: number): number => {
		const text = options[`${prefix}.${key}`];
		if (text === undefined) return or;
		const n = Number(text);
		if (text.trim() === "" || Number.isNaN(n) || (type.isInteger() && !Number.isSafeInteger(n)))
			throw invalidParam(key, `invalid value "${text}" for option "${prefix}.${key}"`);
		return n;
	};
	switch (type.kind) {
		case "int2":
		case "int4":
		case "int8":
		case "float4":
		case "float8":
		case "numeric": {
			const kind = oneOf(options, `${prefix}.kind`, ["random", "sequence"], "random");
			const give = (x: number): Value =>
				type.kind === "int8" ? BigInt(x) : type.kind === "float4" ? Math.fround(x) : type.kind === "numeric" ? Decimal.parse(String(x)) : x;
			const [low, high] =
				kind === "sequence" ? [number("start", 0), number("end", DEFAULT_MAX)] : [number("min", 0), number("max", DEFAULT_MAX)];
			if (low > high) throw bindError(`option "${prefix}" goes from ${low} to ${high}`);
			if (kind === "sequence") {
				return (n) => {
					const x = low + split + splits * n;
					return x > high ? null : give(x);
				};
			}
			if (type.isInteger()) return (n) => give(random(n).int(low, high));
			return (n) => give(low + random(n).float() * (high - low));
		}
		case "boolean":
			return (n) => random(n).next() % 2 === 0;
		case "varchar": {
			const length = whole(options, `${prefix}.length`, DEFAULT_LENGTH);
			return (n) => random(n).text(length, ALPHABET);
		}
		case "timestamp":
		case "timestamptz": {
			const past = duration(options, `${prefix}.max_past`, 86_400_000);
			const relative = options[`${prefix}.max_past_mode`]?.toLowerCase() === "relative";
			const start = options[`${prefix}.basetime`];
			const base = start === undefined ? Date.now() : Number(parseTimestamptz(start, "UTC") / 1000n);
			return (n) => {
				const ms = BigInt((relative && start === undefined ? Date.now() : base) - random(n).int(0, past));
				return type.kind === "timestamp" ? ms * 1_000_000n : ms * 1000n;
			};
		}
		case "struct": {
			const fields = type.fields!.map((f) => field(f.type, `${name}.${f.name}`, options, split, splits));
			return (n) => fields.map((f) => f(n));
		}
		case "list": {
			const length = whole(options, `${prefix}.length`, DEFAULT_LENGTH);
			const elem = field(type.elem!, `${name}._`, options, split, splits);
			return (n) => Array.from({ length }, (_, i) => elem(n * length + i));
		}
		default:
			throw notSupported(`a column of type ${type} from connector datagen`);
	}
}

interface Split {
	readonly name: string;
	readonly fields: readonly Field[];
	/** Rows per second. */
	readonly rate: number;
	next: number;
	done: boolean;
}

function splitsOf(config: ConnectorConfig, offsets?: ReadonlyMap<string, string>): Split[] {
	const { options, columns } = config;
	const splits = whole(options, "datagen.split.num", 1, 1);
	const rate = whole(options, "datagen.rows.per.second", 10);
	return Array.from({ length: splits }, (_, i) => {
		const name = `${i}-${splits}`;
		return {
			name,
			fields: columns.map((c) => field(c.type, c.name, options, i, splits)),
			rate: Math.floor(rate / splits) + (rate % splits > i ? 1 : 0),
			next: Number(offsets?.get(name) ?? -1) + 1,
			done: false,
		};
	});
}

/** The next rows of a split, up to `count`. */
function generate(split: Split, count: number): SourceBatch {
	const tuples: Row[] = [];
	const ends = split.fields.length;
	while (tuples.length < count) {
		const row: Value[] = new Array(ends);
		for (let i = 0; i < ends; i++) {
			const v = split.fields[i]!(split.next);
			if (v === null) {
				split.done = true;
				break;
			}
			row[i] = v;
		}
		if (split.done) break;
		tuples.push(row);
		split.next++;
	}
	return { split: split.name, offset: String(split.next - 1), tuples };
}

/** Makes up rows, with a steady number of them per second. */
export const datagen: SourceConnector = {
	formats: { native: ["native"], plain: ["json", "bytes"] },
	check(config) {
		splitsOf(config);
	},
	async *read(config: ReadConfig) {
		const splits = splitsOf(config, config.offsets);
		let due = performance.now();
		while (splits.some((s) => !s.done)) {
			for (const s of splits) {
				for (let left = s.rate; left > 0 && !s.done; left -= MAX_BATCH) yield generate(s, Math.min(left, MAX_BATCH));
			}
			due = Math.max(due + 1000, performance.now() - 1000);
			const wait = due - performance.now();
			if (wait > 0) await setTimeout(wait, undefined, { signal: config.signal });
		}
	},
	/** What it gives in the first second. */
	async *snapshot(config: ReadConfig) {
		for (const s of splitsOf(config)) yield generate(s, s.rate);
	},
};
