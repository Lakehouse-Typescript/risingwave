import { outOfRange, RisingWaveError, SqlState } from "../errors.ts";
import { Decimal } from "./decimal.ts";

export const USECS_PER_SEC = 1_000_000n;
export const USECS_PER_DAY = 86_400_000_000n;
export const USECS_PER_MONTH: bigint = 30n * USECS_PER_DAY;
const I32_MAX = 2147483647;
const I64_MAX = (1n << 63n) - 1n;

export type IntervalUnit = "year" | "month" | "day" | "hour" | "minute" | "second";

const UNITS: Record<string, IntervalUnit> = {};
for (const [unit, names] of Object.entries({
	year: ["years", "year", "yrs", "yr", "y"],
	month: ["months", "month", "mons", "mon"],
	day: ["days", "day", "d"],
	hour: ["hours", "hour", "hrs", "hr", "h"],
	minute: ["minutes", "minute", "mins", "min", "m"],
	second: ["seconds", "second", "secs", "sec", "s"],
})) {
	for (const n of names) UNITS[n] = unit as IntervalUnit;
}

const UNIT_USECS: Record<string, bigint> = {
	hour: 3600n * USECS_PER_SEC,
	minute: 60n * USECS_PER_SEC,
	second: USECS_PER_SEC,
};

const FRACTION = "Write parts of a second as in INTERVAL '00:00:01.5', or multiply: INTERVAL '1 hour' * 1.5.";

function invalid(text: string): RisingWaveError {
	return new RisingWaveError(SqlState.InvalidDatetimeFormat, `Invalid interval: ${text}`, text.includes(".") ? { hint: FRACTION } : {});
}

function roundTiesEven(v: number): number {
	const r = Math.round(v);
	return Math.abs(v % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r;
}

/** An INTERVAL: months, days and microseconds, kept apart like PostgreSQL does. */
export class Interval {
	readonly months: number;
	readonly days: number;
	readonly usecs: bigint;

	static readonly ZERO: Interval = new Interval(0, 0, 0n);

	constructor(months: number, days: number, usecs: bigint) {
		this.months = months;
		this.days = days;
		this.usecs = usecs;
	}

	/** @internal Checks the 32 and 64 bit ranges. */
	static checked(months: number, days: number, usecs: bigint): Interval {
		if (Math.abs(months) > I32_MAX || Math.abs(days) > I32_MAX || usecs > I64_MAX || usecs < -I64_MAX - 1n) {
			throw outOfRange("Interval");
		}
		return new Interval(months, days, usecs);
	}

	/** The interval of a length in microseconds, with days of 24 hours and months of 30 days. */
	static ofTotal(usecs: bigint): Interval {
		const days = usecs / USECS_PER_DAY;
		return new Interval(Number(days / 30n), Number(days % 30n), usecs % USECS_PER_DAY);
	}

	static ofUnit(n: bigint, unit: IntervalUnit): Interval {
		switch (unit) {
			case "year":
				return Interval.checked(Number(n) * 12, 0, 0n);
			case "month":
				return Interval.checked(Number(n), 0, 0n);
			case "day":
				return Interval.checked(0, Number(n), 0n);
			default:
				return Interval.checked(0, 0, n * UNIT_USECS[unit]!);
		}
	}

	/** Reads `1 day 02:03:04`, `2 months`, `P1Y2M3DT4H5M6S` or, with a unit, a bare number. */
	static parse(text: string, unit?: IntervalUnit): Interval {
		if (unit === undefined && text.startsWith("P")) return parseIso(text);
		const tokens = tokenize(text);
		if (unit !== undefined) {
			const only = tokens[0];
			if (tokens.length !== 1 || typeof only !== "bigint") throw invalid(text);
			return Interval.ofUnit(only, unit);
		}
		if (tokens.length % 2 === 1 && typeof tokens.at(-1) === "bigint") tokens.push("second");
		if (tokens.length % 2 === 1) throw invalid(text);
		let result = Interval.ZERO;
		for (let i = 0; i < tokens.length; i += 2) {
			const n = tokens[i]!;
			const u = tokens[i + 1]!;
			if (typeof u !== "string" || typeof n === "string") throw invalid(text);
			if (typeof n === "number") {
				if (u !== "second") throw invalid(text);
				result = result.add(new Interval(0, 0, BigInt(roundTiesEven(n * 1e6))));
			} else {
				result = result.add(Interval.ofUnit(n, u));
			}
		}
		return result;
	}

	/** Length in microseconds with a month counted as 30 days. Orders and compares intervals. */
	total(): bigint {
		return BigInt(this.months * 30 + this.days) * USECS_PER_DAY + this.usecs;
	}

	add(o: Interval): Interval {
		return Interval.checked(this.months + o.months, this.days + o.days, this.usecs + o.usecs);
	}

	sub(o: Interval): Interval {
		return Interval.checked(this.months - o.months, this.days - o.days, this.usecs - o.usecs);
	}

	negate(): Interval {
		return Interval.checked(-this.months || 0, -this.days || 0, -this.usecs);
	}

	mulInt(n: number): Interval {
		return Interval.checked(this.months * n, this.days * n, this.usecs * BigInt(n));
	}

	mul(f: number): Interval {
		return fromFloats(this.months * f, this.days * f, Number(this.usecs) * f);
	}

	div(f: number): Interval {
		if (f === 0) throw new RisingWaveError(SqlState.DivisionByZero, "Division by zero");
		return fromFloats(this.months / f, this.days / f, Number(this.usecs) / f);
	}

	/** Moves whole 24 hour spans from the time part to the days part. */
	justifyHours(): Interval {
		let days = this.days + Number(this.usecs / USECS_PER_DAY);
		let usecs = this.usecs % USECS_PER_DAY;
		if (days > 0 && usecs < 0n) {
			usecs += USECS_PER_DAY;
			days--;
		} else if (days < 0 && usecs > 0n) {
			usecs -= USECS_PER_DAY;
			days++;
		}
		return new Interval(this.months, days, usecs);
	}

	/** ISO 8601 with every part, such as `P1Y2M3DT4H5M6.7S`. */
	toIso(): string {
		const { months, days, usecs } = this;
		const secs = usecs / 1_000_000n;
		const part = usecs % 1_000_000n;
		const rest = part === 0n ? "" : `.${(part < 0n ? -part : part).toString().padStart(6, "0").replace(/0+$/, "")}`;
		const seconds = secs % 60n;
		return `P${Math.trunc(months / 12)}Y${months % 12}M${days}DT${secs / 3600n}H${(secs / 60n) % 60n}M${part < 0n && seconds === 0n ? "-" : ""}${seconds}${rest}S`;
	}

	toString(): string {
		const parts: string[] = [];
		let afterNegative = false;
		const put = (n: number, unit: string) => {
			if (n === 0) return;
			parts.push(`${afterNegative && n > 0 ? "+" : ""}${n} ${unit}${n === 1 ? "" : "s"}`);
			afterNegative = n < 0;
		};
		put(Math.trunc(this.months / 12), "year");
		put(this.months % 12, "mon");
		put(this.days, "day");
		if (this.usecs !== 0n || parts.length === 0) {
			const sign = this.usecs < 0n ? "-" : afterNegative && this.usecs > 0n ? "+" : "";
			parts.push(sign + clock(this.usecs, 2));
		}
		return parts.join(" ");
	}

	toISOString(): string {
		const u = this.usecs < 0n ? -this.usecs : this.usecs;
		const secs = u / USECS_PER_SEC;
		return `P${Math.trunc(this.months / 12)}Y${this.months % 12}M${this.days}DT${secs / 3600n}H${(secs / 60n) % 60n}M${secs % 60n}${fraction(u)}S`;
	}

	toJSON(): string {
		return this.toString();
	}
}

function fraction(usecs: bigint): string {
	const f = usecs % USECS_PER_SEC;
	return f === 0n ? "" : `.${f.toString().padStart(6, "0").replace(/0+$/, "")}`;
}

function clock(usecs: bigint, width: number): string {
	const u = usecs < 0n ? -usecs : usecs;
	const secs = u / USECS_PER_SEC;
	const two = (n: bigint) => n.toString().padStart(2, "0");
	return `${(secs / 3600n).toString().padStart(width, "0")}:${two((secs / 60n) % 60n)}:${two(secs % 60n)}${fraction(u)}`;
}

function fromFloats(monthsIn: number, daysIn: number, usecsIn: number): Interval {
	const perMonth = Number(USECS_PER_MONTH);
	const perDay = Number(USECS_PER_DAY);
	const roundDays = (d: number) => roundTiesEven(d * perDay) / perDay;
	const m = roundTiesEven(monthsIn * perMonth) / perMonth;
	const months = Math.trunc(m);
	const left = roundDays((m - months) * 30);
	const leftDays = Math.trunc(left);
	const d = roundDays(daysIn);
	const wholeDays = Math.trunc(d);
	const rest = roundDays(d - wholeDays + (left - leftDays));
	const restDays = Math.trunc(rest);
	const usecs = roundTiesEven(usecsIn + (rest - restDays) * perDay);
	if (!Number.isFinite(months) || !Number.isFinite(wholeDays) || !Number.isFinite(usecs)) {
		throw outOfRange("Interval");
	}
	return Interval.checked(months, wholeDays + leftDays + restDays, BigInt(usecs));
}

/** Integers become bigint, seconds with a fraction become number, units become strings. */
function tokenize(text: string): (bigint | number | IntervalUnit)[] {
	const tokens: (bigint | number | IntervalUnit)[] = [];
	let num = "";
	let word = "";
	const clockParts: string[] = [];
	const endNumber = () => {
		if (num === "") return;
		if (!/^[+-]?\d+$/.test(num)) throw invalid(num);
		tokens.push(BigInt(num));
		num = "";
	};
	const endWord = () => {
		if (word === "") return;
		const unit = UNITS[word.toLowerCase()];
		if (unit === undefined) {
			throw new RisingWaveError(
				SqlState.InvalidDatetimeFormat,
				`Invalid unit: ${word}`,
				/^m(illi)?s/i.test(word) ? { hint: FRACTION } : {},
			);
		}
		tokens.push(unit);
		word = "";
	};
	for (const c of text.trim()) {
		if (c === "-" || c === "+" || c === ".") num += c;
		else if (c >= "0" && c <= "9") {
			endWord();
			num += c;
		} else if (/[a-zA-Z]/.test(c)) {
			endNumber();
			word += c;
		} else if (/\s/.test(c)) {
			endWord();
			if (num !== "-" && num !== "+") endNumber();
		} else if (c === ":") {
			if (num === "") throw invalid(text);
			clockParts.push(num);
			num = "";
		} else {
			throw invalid(text);
		}
	}
	if (clockParts.length > 0) {
		if (num !== "") clockParts.push(num);
		num = "";
	} else {
		endNumber();
	}
	endWord();
	if (clockParts.length > 0) {
		const [h, m, s] = clockParts;
		if (clockParts.length > 3 || !/^[+-]?\d+$/.test(h!)) throw invalid(text);
		const neg = h!.startsWith("-");
		tokens.push(BigInt(h!), "hour");
		if (m !== undefined) {
			if (!/^\d+$/.test(m) || Number(m) > 59) throw invalid(text);
			tokens.push(neg ? -BigInt(m) : BigInt(m), "minute");
		}
		if (s !== undefined) {
			const v = Number(s);
			if (!/^\d+(\.\d*)?$/.test(s) || v >= 61) throw invalid(text);
			tokens.push(neg ? -v : v, "second");
		}
	}
	return tokens;
}

function parseIso(text: string): Interval {
	const m = /^P(\d+)Y(\d+)M(\d+)DT(\d+)H(\d+)M(\d+(?:\.\d+)?)S$/.exec(text);
	if (m === null) {
		throw new RisingWaveError(
			SqlState.InvalidDatetimeFormat,
			`Invalid interval: ${text}, expected format P<years>Y<months>M<days>DT<hours>H<minutes>M<seconds>S`,
		);
	}
	const usecs = Decimal.parse(m[6]!).mul(new Decimal(1_000_000n, 0)).trunc().coefficient;
	return Interval.checked(
		Number(m[1]) * 12 + Number(m[2]),
		Number(m[3]),
		(BigInt(m[4]!) * 3600n + BigInt(m[5]!) * 60n) * USECS_PER_SEC + usecs,
	);
}
