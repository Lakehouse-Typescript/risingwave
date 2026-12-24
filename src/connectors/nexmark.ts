import { setTimeout } from "node:timers/promises";
import { bindError } from "../errors.ts";
import { DataType } from "../types/data-type.ts";
import type { ConnectorConfig, ReadConfig, SourceBatch, SourceConnector } from "./connector.ts";
import { oneOf, whole } from "./options.ts";
import { Random } from "./random.ts";

/** Of 50 events, one is a person, three are auctions and the rest are bids. */
const EPOCH = 50;
const AUCTIONS = 3;
const FIRST_ID = 1000;
const FIRST_CATEGORY = 10;
const MAX_BATCH = 1024;
const BASE_TIME = Date.UTC(2015, 6, 15);

const CITIES = ["phoenix", "los angeles", "san francisco", "boise", "portland", "bend", "redmond", "seattle", "kent", "cheyenne"];
const STATES = ["az", "ca", "id", "or", "wa", "wy"];
const FIRST_NAMES = ["peter", "paul", "luke", "john", "saul", "vicky", "kate", "julie", "sarah", "deiter", "walter"];
const LAST_NAMES = ["shultz", "abrams", "spencer", "white", "bartels", "walton", "smith", "jones", "noris"];
const CHANNELS = ["Google", "Facebook", "Baidu", "Apple"];
const LETTERS = "abcdefghijklmnopqrstuvwxyz";

type Record_ = Record<string, unknown>;

const pick = <T>(r: Random, from: readonly T[]): T => from[r.below(from.length)]!;
const word = (r: Random, length: number): string => Array.from({ length }, () => LETTERS[r.below(26)]).join("");
const digits = (r: Random): string => Array.from({ length: 4 }, () => String(r.below(10_000)).padStart(4, "0")).join(" ");

interface Settings {
	readonly table: string;
	readonly gapNs: number;
	readonly hot: number;
	readonly max: number;
	/** Wall clock times, instead of a fixed start that makes runs repeatable. */
	readonly real: boolean;
}

function settings(config: ConnectorConfig): Settings {
	const { options } = config;
	const table = oneOf({ t: (options["nexmark.table.type"] ?? "").toLowerCase() }, "t", ["", "bid", "auction", "person"], "");
	return {
		table,
		gapNs: whole(options, "nexmark.min.event.gap.in.ns", 100_000),
		hot: whole(options, "nexmark.hot.bidder.ratio", 4, 1),
		max: whole(options, "nexmark.event.num", Number.MAX_SAFE_INTEGER),
		real: options["nexmark.use.real.time"] === "true",
	};
}

const lastPerson = (n: number): number => Math.floor(n / EPOCH);
const lastAuction = (n: number): number => Math.floor(n / EPOCH) * AUCTIONS + Math.min(Math.max((n % EPOCH) - 1, 0), AUCTIONS - 1);

/** The event with a number. It is always the same one. */
function event(n: number, at: number): { kind: "person" | "auction" | "bid"; row: Record_ } {
	const r = new Random(Math.imul(n + 1, 0x9e3779b1) >>> 0);
	const date_time = new Date(at);
	const place = n % EPOCH;
	if (place === 0) {
		const name = `${pick(r, FIRST_NAMES)} ${pick(r, LAST_NAMES)}`;
		const row = {
			id: FIRST_ID + lastPerson(n),
			name,
			email_address: `${word(r, 7)}@${word(r, 5)}.com`,
			credit_card: digits(r),
			city: pick(r, CITIES),
			state: pick(r, STATES),
			date_time,
			extra: word(r, 20),
		};
		return { kind: "person", row };
	}
	const person = (hot: number) => (r.below(hot) > 0 ? Math.floor(lastPerson(n) / 100) * 100 : Math.max(0, lastPerson(n) - r.below(1000)));
	if (place <= AUCTIONS) {
		const initial_bid = r.below(10_000) + 1;
		return {
			kind: "auction",
			row: {
				id: FIRST_ID + lastAuction(n),
				item_name: word(r, 12),
				description: word(r, 40),
				initial_bid,
				reserve: initial_bid + r.below(10_000),
				date_time,
				expires: new Date(at + 1 + r.below(10_000)),
				seller: FIRST_ID + person(4),
				category: FIRST_CATEGORY + r.below(5),
				extra: word(r, 20),
			},
		};
	}
	const latest = lastAuction(n);
	const auction = r.below(2) > 0 ? Math.floor(latest / 100) * 100 : Math.max(0, latest - r.below(100));
	const hot = r.below(2) > 0;
	const channel = hot ? pick(r, CHANNELS) : `channel-${r.below(10_000)}`;
	const url = `https://www.nexmark.com/${word(r, 5)}/${word(r, 5)}/${word(r, 5)}/item.htm?query=1${hot ? "" : `&channel_id=${r.below(1 << 30)}`}`;
	const price = Math.round(10 ** (r.float() * 6) * 100);
	return {
		kind: "bid",
		row: { auction: FIRST_ID + auction, bidder: FIRST_ID + person(4), price, channel, url, date_time, extra: word(r, 20) },
	};
}

const TABLES = {
	person: rowType(
		"id bigint, name varchar, email_address varchar, credit_card varchar, city varchar, state varchar, date_time timestamp, extra varchar",
	),
	auction: rowType(
		"id bigint, item_name varchar, description varchar, initial_bid bigint, reserve bigint, date_time timestamp, expires timestamp, seller bigint, category bigint, extra varchar",
	),
	bid: rowType("auction bigint, bidder bigint, price bigint, channel varchar, url varchar, date_time timestamp, extra varchar"),
};

function rowType(fields: string): DataType {
	const kinds = { bigint: DataType.int8, varchar: DataType.varchar, timestamp: DataType.timestamp };
	return DataType.struct(
		fields.split(", ").map((f) => {
			const [name, type] = f.split(" ") as [string, keyof typeof kinds];
			return { name, type: kinds[type] };
		}),
	);
}

/** The events of the Nexmark benchmark: people who offer things in auctions and bid for them. */
export const nexmark: SourceConnector = {
	includes: [],
	formats: { native: ["native"], plain: ["bytes"] },
	check(config) {
		settings(config);
		if (config.encode === "bytes") throw bindError("connector nexmark is only supported without FORMAT");
		const table = (config.options["nexmark.table.type"] ?? "").toLowerCase();
		const wanted =
			table === ""
				? ["event_type bigint", ...Object.entries(TABLES).map(([name, t]) => `${name} ${t}`)]
				: TABLES[table as keyof typeof TABLES].fields!.map((f) => `${f.name} ${f.type}`);
		const given = config.columns.map((c) => `${c.name.toLowerCase()} ${c.type}`);
		if (wanted.join() !== given.join())
			throw bindError(`The schema of the nexmark source must specify all columns in order:\n${wanted.join(", ")}`);
	},
	async *read(config) {
		const s = settings(config);
		const splits = whole(config.options, "nexmark.split.num", 1, 1);
		const start = Date.now();
		const next = Array.from({ length: splits }, (_, i) => Number(config.offsets.get(String(i)) ?? i - splits) + splits);
		const first = next[0]!;
		while (!config.signal.aborted) {
			// No events from the future.
			const due = s.gapNs === 0 ? Number.POSITIVE_INFINITY : first + ((Date.now() - start) * 1e6) / s.gapNs;
			let busy = false;
			for (let split = 0; split < splits; split++) {
				const batch = take(s, next[split]!, splits, Math.min(due, s.max));
				if (batch.next === next[split]) continue;
				next[split] = batch.next;
				busy = true;
				yield { split: String(split), offset: String(batch.next - splits), rows: batch.rows };
			}
			if (next.every((n) => n >= s.max)) return;
			if (!busy) await setTimeout(20, undefined, { signal: config.signal });
		}
	},
	async *snapshot(config: ReadConfig): AsyncGenerator<SourceBatch> {
		const s = settings(config);
		yield { rows: take(s, 0, 1, Math.min(s.max, 10_000), 10_000).rows };
	},
};

function take(s: Settings, from: number, step: number, end: number, size = MAX_BATCH): { rows: Record_[]; next: number } {
	const rows: Record_[] = [];
	let n = from;
	for (let count = 0; count < size && n < end; count++, n += step) {
		const { kind, row } = event(n, s.real ? Date.now() : BASE_TIME + Math.floor((n * Math.max(s.gapNs, 1)) / 1e6));
		if (s.table === "") rows.push({ event_type: ["person", "auction", "bid"].indexOf(kind), [kind]: row });
		else if (s.table === kind) rows.push(row);
	}
	return { rows, next: n };
}
