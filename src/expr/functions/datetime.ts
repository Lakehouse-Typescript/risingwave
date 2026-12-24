import { invalidParam, outOfRange, RisingWaveError, SqlState } from "../../errors.ts";
import type { DataType } from "../../types/data-type.ts";
import {
	addInterval,
	checkedDate,
	checkZone,
	civilFromDays,
	daysFromCivil,
	floorDiv,
	localToUtc,
	NANOS_PER_DAY,
	NANOS_PER_SEC,
	utcToLocal,
	zoneOffset,
} from "../../types/datetime.ts";
import { Decimal } from "../../types/decimal.ts";
import { Interval, USECS_PER_DAY, USECS_PER_MONTH, USECS_PER_SEC } from "../../types/interval.ts";
import { dateToTimestamp, type Value } from "../../types/value.ts";
import { define } from "../registry.ts";

/** Days and months move the local clock; hours and less move the instant. */
export function addTimestamptz(t: bigint, i: Interval, zone: string): bigint {
	let out = t;
	if (i.months !== 0 || i.days !== 0) {
		out = localToUtc(addInterval(utcToLocal(t, zone), new Interval(i.months, i.days, 0n)), zone);
	}
	return checkTimestamptz(out + i.usecs);
}

const MIN_TZ = -210866803200000000n;
const MAX_TZ = 8210266876799999999n;
function checkTimestamptz(t: bigint): bigint {
	if (t < MIN_TZ || t > MAX_TZ) throw outOfRange();
	return t;
}

// ---- extract ----

const UNITS = [
	"millennium",
	"century",
	"decade",
	"year",
	"isoyear",
	"quarter",
	"month",
	"week",
	"day",
	"doy",
	"dow",
	"isodow",
	"hour",
	"minute",
	"second",
	"millisecond",
	"microsecond",
	"nanosecond",
	"epoch",
	"julian",
	"timezone",
	"timezone_hour",
	"timezone_minute",
];
const DATE_UNITS = new Set([...UNITS.slice(0, 12), "epoch", "julian"]);
const TIME_UNITS = new Set([...UNITS.slice(12, 18), "epoch"]);
const INTERVAL_UNITS = new Set(
	"millennium century decade year quarter month day hour minute second millisecond microsecond epoch".split(" "),
);

const int = (n: number | bigint) => new Decimal(BigInt(n), 0);
const mod = (a: bigint, b: bigint) => ((a % b) + b) % b;

/** ISO week number and the year it belongs to. */
function isoWeek(days: number): [year: number, week: number] {
	const monday = days - ((((days + 3) % 7) + 7) % 7);
	const [year] = civilFromDays(monday + 3);
	const start = daysFromCivil(year, 1, 4);
	const first = start - ((((start + 3) % 7) + 7) % 7);
	return [year, (monday - first) / 7 + 1];
}

function dateField(days: number, unit: string): Decimal {
	const [year, month, day] = civilFromDays(days);
	switch (unit) {
		case "millennium":
			return int(Math.trunc((year - 1) / 1000) + 1);
		case "century":
			return int(Math.trunc((year - 1) / 100) + 1);
		case "decade":
			return int(Math.trunc(year / 10));
		case "year":
			return int(year);
		case "isoyear":
			return int(isoWeek(days)[0]);
		case "quarter":
			return int(Math.trunc((month - 1) / 3) + 1);
		case "month":
			return int(month);
		case "week":
			return int(isoWeek(days)[1]);
		case "day":
			return int(day);
		case "doy":
			return int(days - daysFromCivil(year, 1, 1) + 1);
		case "dow":
			return int((((days + 4) % 7) + 7) % 7);
		default:
			return int(((((days + 3) % 7) + 7) % 7) + 1);
	}
}

function timeField(nanos: bigint, unit: string): Decimal {
	const inMinute = nanos % (60n * NANOS_PER_SEC);
	switch (unit) {
		case "hour":
			return int(nanos / (3600n * NANOS_PER_SEC));
		case "minute":
			return int((nanos / (60n * NANOS_PER_SEC)) % 60n);
		case "second":
			return new Decimal(inMinute, 9);
		case "millisecond":
			return new Decimal(inMinute, 6);
		case "microsecond":
			return new Decimal(inMinute, 3);
		case "nanosecond":
			return new Decimal(inMinute, 0);
		default:
			return new Decimal(nanos, 9);
	}
}

const I64 = 1n << 63n;
function timestampField(nanos: bigint, unit: string): Decimal {
	if (unit === "epoch" || unit === "julian") {
		const epoch = nanos >= -I64 && nanos < I64 ? new Decimal(nanos, 9) : new Decimal(floorDiv(nanos, 1000n), 6);
		return unit === "epoch" ? epoch : epoch.div(int(86400)).add(int(2440588));
	}
	if (DATE_UNITS.has(unit)) return dateField(Number(floorDiv(nanos, NANOS_PER_DAY)), unit);
	return timeField(mod(nanos, NANOS_PER_DAY), unit);
}

function intervalField(i: Interval, unit: string): Decimal {
	const years = Math.trunc(i.months / 12);
	const inMinute = i.usecs % (60n * USECS_PER_SEC);
	switch (unit) {
		case "millennium":
			return int(Math.trunc(years / 1000));
		case "century":
			return int(Math.trunc(years / 100));
		case "decade":
			return int(Math.trunc(years / 10));
		case "year":
			return int(years);
		case "quarter":
			return int(Math.trunc((i.months % 12) / 3) + 1);
		case "month":
			return int(i.months % 12);
		case "day":
			return int(i.days);
		case "hour":
			return int(i.usecs / (3600n * USECS_PER_SEC));
		case "minute":
			return int((i.usecs / (60n * USECS_PER_SEC)) % 60n);
		case "second":
			return new Decimal(inMinute, 6);
		case "millisecond":
			return new Decimal(inMinute, 3);
		case "microsecond":
			return int(inMinute);
		default: {
			const days4 = 1461n * BigInt(years) + 120n * BigInt(i.months % 12) + 4n * BigInt(i.days);
			return new Decimal(days4 * 21600n * USECS_PER_SEC + i.usecs, 6);
		}
	}
}

/** `extract` for one type: the unit is checked once when it is a literal. */
function extractor(type: DataType, zone: string): (unit: string, v: Value) => Decimal {
	const allowed = (unit: string): boolean => {
		switch (type.kind) {
			case "date":
				return DATE_UNITS.has(unit);
			case "time":
				return TIME_UNITS.has(unit);
			case "interval":
				return INTERVAL_UNITS.has(unit);
			case "timestamp":
				return DATE_UNITS.has(unit) || TIME_UNITS.has(unit);
			default:
				return true;
		}
	};
	return (name, v) => {
		const unit = name.toLowerCase();
		if (!allowed(unit) || !UNITS.includes(unit)) {
			throw invalidParam("unit", UNITS.includes(unit) ? `unit "${name}" not supported for type ${type}` : `unit "${name}" not recognized`);
		}
		switch (type.kind) {
			case "date":
				if (unit === "epoch") return int(BigInt(v as number) * 86400n);
				if (unit === "julian") return int((v as number) + 2440588);
				return dateField(v as number, unit);
			case "time":
				return timeField(BigInt(v as number) * 1000n, unit);
			case "timestamp":
				return timestampField(v as bigint, unit);
			case "interval":
				return intervalField(v as Interval, unit);
			default: {
				if (unit === "epoch") return new Decimal(v as bigint, 6);
				if (unit.startsWith("timezone")) {
					const offset = zoneOffset(v as bigint, zone);
					if (unit === "timezone") return int(offset);
					return int(unit === "timezone_hour" ? Math.trunc(offset / 3600) : Math.trunc((offset % 3600) / 60));
				}
				return timestampField(utcToLocal(v as bigint, zone), unit);
			}
		}
	};
}

for (const type of ["date", "time", "timestamp", "timestamptz", "interval"]) {
	define(`extract(varchar, ${type}) -> decimal`, null, { make: (call) => extractor(call.types[1]!, call.zone) });
	define(`date_part(varchar, ${type}) -> float8`, null, {
		make: (call) => {
			const f = extractor(call.types[1]!, call.zone);
			return (unit: string, v: Value) => f(unit, v).toNumber();
		},
	});
}
define("extract(varchar, timestamptz, varchar) -> decimal", null, {
	make:
		({ types }) =>
		(unit: string, v: bigint, zone: string) =>
			extractor(types[1]!, checkZone(zone))(unit, v),
});
define("date_part(varchar, timestamptz, varchar) -> float8", null, {
	make:
		({ types }) =>
		(unit: string, v: bigint, zone: string) =>
			extractor(types[1]!, checkZone(zone))(unit, v).toNumber(),
});

// ---- date_trunc, date_bin, tumble ----

const badField = (field: string) =>
	invalidParam(
		"field",
		`invalid field ${JSON.stringify(field)}. must be one of: microseconds, milliseconds, second, minute, hour, day, week, month, quarter, year, decade, century, millennium`,
	);

function truncTimestamp(field: string, t: bigint): bigint {
	const to = (unit: bigint) => t - mod(t, unit);
	const date = (year: number, month: number) => dateToTimestamp(daysFromCivil(year, month, 1));
	const day = Number(floorDiv(t, NANOS_PER_DAY));
	switch (field.toLowerCase()) {
		case "microseconds":
			return to(1000n);
		case "milliseconds":
			return to(1000000n);
		case "second":
			return to(NANOS_PER_SEC);
		case "minute":
			return to(60n * NANOS_PER_SEC);
		case "hour":
			return to(3600n * NANOS_PER_SEC);
		case "day":
			return to(NANOS_PER_DAY);
		case "week":
			return dateToTimestamp(day - ((((day + 3) % 7) + 7) % 7));
	}
	const [year, month] = civilFromDays(day);
	switch (field.toLowerCase()) {
		case "month":
			return date(year, month);
		case "quarter":
			return date(year, Math.trunc((month - 1) / 3) * 3 + 1);
		case "year":
			return date(year, 1);
		case "decade":
			return date(Math.trunc(year / 10) * 10, 1);
		case "century":
			return date(Math.trunc((year - 1) / 100) * 100 + 1, 1);
		case "millennium":
			return date(Math.trunc((year - 1) / 1000) * 1000 + 1, 1);
		default:
			throw badField(field);
	}
}

function truncTimestamptz(field: string, t: bigint, zone: string): bigint {
	const local = truncTimestamp(field, utcToLocal(t, zone));
	switch (field.toLowerCase()) {
		case "microseconds":
		case "milliseconds":
		case "second":
		case "minute":
		case "hour":
			return local / 1000n - BigInt(zoneOffset(t, zone)) * USECS_PER_SEC;
		default:
			return localToUtc(local, zone);
	}
}

function truncInterval(field: string, i: Interval): Interval {
	const usecs = (unit: bigint) => new Interval(i.months, i.days, i.usecs - (i.usecs % unit));
	const months = (n: number) => new Interval(Math.trunc(i.months / n) * n, 0, 0n);
	switch (field.toLowerCase()) {
		case "microseconds":
			return i;
		case "milliseconds":
			return usecs(1000n);
		case "second":
			return usecs(USECS_PER_SEC);
		case "minute":
			return usecs(60n * USECS_PER_SEC);
		case "hour":
			return usecs(3600n * USECS_PER_SEC);
		case "day":
			return new Interval(i.months, i.days, 0n);
		case "week":
			throw new RisingWaveError(
				SqlState.FeatureNotSupported,
				'interval units "week" not supported because months usually have fractional weeks',
			);
		case "month":
			return months(1);
		case "quarter":
			return months(3);
		case "year":
			return months(12);
		case "decade":
			return months(120);
		case "century":
			return months(1200);
		case "millennium":
			return months(12000);
		default:
			throw badField(field);
	}
}

define("date_trunc(varchar, timestamp) -> timestamp", truncTimestamp);
define("date_trunc(varchar, timestamptz) -> timestamptz", null, {
	make:
		({ zone }) =>
		(field: string, t: bigint) =>
			truncTimestamptz(field, t, zone),
});
define("date_trunc(varchar, timestamptz, varchar) -> timestamptz", (field: string, t: bigint, zone: string) =>
	truncTimestamptz(field, t, checkZone(zone)),
);
define("date_trunc(varchar, interval) -> interval", truncInterval);

function bin(stride: Interval, source: bigint, origin: bigint): bigint {
	if (stride.months !== 0) throw invalidParam("stride", "stride interval with months not supported in date_bin");
	const width = stride.usecs + BigInt(stride.days) * USECS_PER_DAY;
	if (width <= 0n) throw invalidParam("stride", "stride interval must be positive");
	return origin + floorDiv(source - origin, width) * width;
}
define(
	"date_bin(interval, timestamp, timestamp) -> timestamp",
	(stride: Interval, source: bigint, origin: bigint) => bin(stride, floorDiv(source, 1000n), floorDiv(origin, 1000n)) * 1000n,
);
define("date_bin(interval, timestamptz, timestamptz) -> timestamptz", bin);

export function windowUsecs(i: Interval): bigint {
	return BigInt(i.months) * USECS_PER_MONTH + BigInt(i.days) * USECS_PER_DAY + i.usecs;
}

/** Start of the tumbling window a time falls into, in microseconds. */
export function tumbleStart(usecs: bigint, size: Interval, offset: Interval): bigint {
	const width = windowUsecs(size);
	if (width <= 0n) throw invalidParam("window", "the window size must be positive");
	const shift = mod(windowUsecs(offset), width);
	return floorDiv(usecs - shift, width) * width + shift;
}
for (const withOffset of [false, true]) {
	const tail = withOffset ? ", interval" : "";
	define(
		`tumble_start(date, interval${tail}) -> timestamp`,
		(d: number, size: Interval, offset: Interval = Interval.ZERO) => tumbleStart(dateToTimestamp(d) / 1000n, size, offset) * 1000n,
	);
	define(
		`tumble_start(timestamp, interval${tail}) -> timestamp`,
		(t: bigint, size: Interval, offset: Interval = Interval.ZERO) => tumbleStart(floorDiv(t, 1000n), size, offset) * 1000n,
	);
	define(`tumble_start(timestamptz, interval${tail}) -> timestamptz`, (t: bigint, size: Interval, offset: Interval = Interval.ZERO) =>
		tumbleStart(t, size, offset),
	);
}

// ---- time zones ----

define("timezone(varchar, timestamptz) -> timestamp", (zone: string, t: bigint) => utcToLocal(t, checkZone(zone)));
define("timezone(varchar, timestamp) -> timestamptz", (zone: string, t: bigint) => localToUtc(t, checkZone(zone)));
define("sec_to_timestamptz(float8) -> timestamptz", (s: number) => {
	const us = s * 1e6;
	if (!Number.isFinite(us)) throw outOfRange();
	const down = Math.floor(us);
	const rest = us - down;
	return checkTimestamptz(BigInt(rest > 0.5 || (rest === 0.5 && down % 2 !== 0) ? down + 1 : down));
});
define("clock_timestamp() -> timestamptz", () => BigInt(Date.now()) * 1000n, { volatile: true });

// ---- make_date and friends ----

function makeDate(year: number, month: number, day: number): number {
	const y = year < 0 ? year + 1 : year;
	const d = year === 0 ? null : checkedDate(y, month, day);
	if (d === null) throw invalidParam("year, month, day", `invalid date: ${year}-${month}-${day}`);
	return d;
}
function makeTime(hour: number, min: number, sec: number): bigint {
	if (!Number.isFinite(sec) || sec < 0) throw invalidParam("sec", `invalid sec: ${sec}`);
	const whole = Math.trunc(sec);
	const nanos = Math.round((sec - whole) * 1e9);
	if (hour < 0 || hour > 23 || min < 0 || min > 59 || whole > 59 || nanos >= 1e9) {
		throw invalidParam("hour, min, sec", `invalid time: ${hour}:${min}:${sec}`);
	}
	return BigInt(hour * 3600 + min * 60 + whole) * NANOS_PER_SEC + BigInt(nanos);
}
define("make_date(int4, int4, int4) -> date", makeDate);
define("make_time(int4, int4, float8) -> time", (h: number, m: number, s: number) => Number(makeTime(h, m, s) / 1000n));
const makeTimestamp = (y: number, mo: number, d: number, h: number, mi: number, s: number): bigint =>
	dateToTimestamp(makeDate(y, mo, d)) + makeTime(h, mi, s);
define("make_timestamp(int4, int4, int4, int4, int4, float8) -> timestamp", makeTimestamp);
define("make_timestamptz(int4, int4, int4, int4, int4, float8) -> timestamptz", null, {
	make:
		({ zone }) =>
		(y: number, mo: number, d: number, h: number, mi: number, s: number) =>
			localToUtc(makeTimestamp(y, mo, d, h, mi, s), zone),
});
define(
	"make_timestamptz(int4, int4, int4, int4, int4, float8, varchar) -> timestamptz",
	(y: number, mo: number, d: number, h: number, mi: number, s: number, zone: string) =>
		localToUtc(makeTimestamp(y, mo, d, h, mi, s), checkZone(zone)),
);

// ---- to_char, to_timestamp, to_date ----

const PATTERNS = [
	"HH24",
	"hh24",
	"HH12",
	"hh12",
	"HH",
	"hh",
	"AM",
	"PM",
	"am",
	"pm",
	"MI",
	"mi",
	"SS",
	"ss",
	"YYYY",
	"yyyy",
	"YY",
	"yy",
	"IYYY",
	"iyyy",
	"IY",
	"iy",
	"MM",
	"mm",
	"Month",
	"Mon",
	"DD",
	"dd",
	"NS",
	"ns",
	"US",
	"us",
	"MS",
	"ms",
	"TZH:TZM",
	"tzh:tzm",
	"TZHTZM",
	"tzhtzm",
	"TZH",
	"tzh",
].sort((a, b) => b.length - a.length);

interface PatternItem {
	readonly field: string | null;
	readonly text: string;
}

const compiled = new Map<string, PatternItem[]>();
function compilePattern(template: string): PatternItem[] {
	let items = compiled.get(template);
	if (items !== undefined) return items;
	items = [];
	let text = "";
	for (let i = 0; i < template.length; ) {
		const p = PATTERNS.find((x) => template.startsWith(x, i));
		if (p === undefined) {
			text += template[i++];
			continue;
		}
		if (text !== "") items.push({ field: null, text });
		text = "";
		items.push({ field: p, text: p });
		i += p.length;
	}
	if (text !== "") items.push({ field: null, text });
	if (compiled.size > 500) compiled.clear();
	compiled.set(template, items);
	return items;
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const pad = (n: number, width: number) => (n < 0 ? "-" : "") + String(Math.abs(n)).padStart(width, "0");

function formatTimestampPattern(nanos: bigint, items: PatternItem[], offset: number | null): string {
	const days = Number(floorDiv(nanos, NANOS_PER_DAY));
	const time = mod(nanos, NANOS_PER_DAY);
	const [year, month, day] = civilFromDays(days);
	const seconds = Number(time / NANOS_PER_SEC);
	const sub = String(time % NANOS_PER_SEC).padStart(9, "0");
	const hour = Math.floor(seconds / 3600);
	const yyyy = (y: number) => (y > 9999 ? `+${y}` : pad(y, 4));
	let out = "";
	for (const { field, text } of items) {
		switch (field?.toUpperCase() ?? null) {
			case null:
				out += text;
				break;
			case "HH24":
				out += pad(hour, 2);
				break;
			case "HH12":
			case "HH":
				out += pad(hour % 12 === 0 ? 12 : hour % 12, 2);
				break;
			case "AM":
			case "PM": {
				const s = hour >= 12 ? "PM" : "AM";
				out += field === field!.toUpperCase() ? s : s.toLowerCase();
				break;
			}
			case "MI":
				out += pad(Math.floor(seconds / 60) % 60, 2);
				break;
			case "SS":
				out += pad(seconds % 60, 2);
				break;
			case "YYYY":
				out += yyyy(year);
				break;
			case "YY":
				out += pad(((year % 100) + 100) % 100, 2);
				break;
			case "IYYY":
				out += yyyy(isoWeek(days)[0]);
				break;
			case "IY":
				out += pad(((isoWeek(days)[0] % 100) + 100) % 100, 2);
				break;
			case "MM":
				out += pad(month, 2);
				break;
			case "MONTH":
				out += MONTHS[month - 1]!;
				break;
			case "MON":
				out += MONTHS[month - 1]!.slice(0, 3);
				break;
			case "DD":
				out += pad(day, 2);
				break;
			case "NS":
				out += sub;
				break;
			case "US":
				out += sub.slice(0, 6);
				break;
			case "MS":
				out += sub.slice(0, 3);
				break;
			default: {
				if (offset === null) throw invalidParam("pattern", `${field} needs a timestamp with time zone`);
				const sign = offset < 0 ? "-" : "+";
				const o = Math.abs(offset);
				const h = pad(Math.floor(o / 3600), 2);
				const m = pad(Math.floor(o / 60) % 60, 2);
				out += `${sign}${h}${field!.includes(":") ? ":" : ""}${field!.length > 3 ? m : ""}`;
			}
		}
	}
	return out;
}

function formatIntervalPattern(i: Interval, items: PatternItem[]): string {
	const signed = (n: number, width: number) => (n < 0 ? `-${String(-n).padStart(width, "0")}` : String(n).padStart(width, "0"));
	const years = Math.trunc(i.months / 12);
	const hours = Number(i.usecs / (3600n * USECS_PER_SEC));
	const seconds = Number(i.usecs / USECS_PER_SEC);
	const isoYear = () => {
		const start = dateToTimestamp(daysFromCivil(0, 1, 1));
		return isoWeek(Number(floorDiv(addInterval(start, new Interval(i.months, i.days, 0n)), NANOS_PER_DAY)))[0];
	};
	let out = "";
	for (const { field, text } of items) {
		switch (field?.toUpperCase() ?? null) {
			case null:
				out += text;
				break;
			case "HH24":
				out += signed(hours, 2);
				break;
			case "HH12":
			case "HH":
				if (hours < 0) out += hours % 12 === 0 ? "012" : signed(hours % 12, 2);
				else out += pad(hours % 12 === 0 ? 12 : hours % 12, 2);
				break;
			case "AM":
			case "PM": {
				const s = hours % 24 >= 12 ? "PM" : "AM";
				out += field === field!.toUpperCase() ? s : s.toLowerCase();
				break;
			}
			case "MI":
				out += signed(Math.trunc(seconds / 60) % 60, 2);
				break;
			case "SS":
				out += signed(seconds % 60, 2);
				break;
			case "YYYY":
				out += signed(years, 4);
				break;
			case "YY":
				out += signed(years % 100, 2);
				break;
			case "IYYY":
				out += years === 0 && isoYear() < 0 ? "-001" : signed(isoYear(), 4);
				break;
			case "IY":
				out += years === 0 && isoYear() < 0 ? "-1" : signed(isoYear() % 100, 2);
				break;
			case "MM":
				out += signed(i.months % 12, 2);
				break;
			case "DD":
				out += i.days < 0 ? String(i.days) : signed(i.days, 2);
				break;
			case "US":
				out += String(i.usecs % USECS_PER_SEC).padStart(6, "0");
				break;
			case "MS":
				out += String((i.usecs % USECS_PER_SEC) / 1000n).padStart(3, "0");
				break;
			default:
				throw invalidParam(
					"pattern",
					"invalid format specification for an interval value, HINT: Intervals are not tied to specific calendar dates.",
				);
		}
	}
	return out;
}

define("to_char(timestamp, varchar) -> varchar", (t: bigint, pattern: string) => formatTimestampPattern(t, compilePattern(pattern), null));
define("to_char(timestamptz, varchar) -> varchar", null, {
	make:
		({ zone }) =>
		(t: bigint, pattern: string) =>
			formatTimestampPattern(utcToLocal(t, zone), compilePattern(pattern), zoneOffset(t, zone)),
});
define("to_char(interval, varchar) -> varchar", (i: Interval, pattern: string) => formatIntervalPattern(i, compilePattern(pattern)));

interface Parsed {
	year?: number;
	isoYear?: number;
	month: number;
	day: number;
	hour?: number;
	hour12?: number;
	pm?: boolean;
	minute: number;
	second: number;
	nanos: number;
	offset?: number;
}

const parseFailure = (reason: string) => new RisingWaveError(SqlState.InvalidDatetimeFormat, `Parse error: ${reason}`);

function parsePattern(input: string, items: PatternItem[]): Parsed {
	const p: Parsed = { month: 1, day: 1, minute: 0, second: 0, nanos: 0 };
	let rest = input;
	const number = (min: number, max: number, signed = false): number => {
		rest = rest.trimStart();
		const m = (signed ? /^([+-]\d+|\d{1,4})/ : new RegExp(`^\\d{${min},${max}}`)).exec(rest);
		if (m === null) throw parseFailure(rest === "" ? "premature end of input" : "input contains invalid characters");
		rest = rest.slice(m[0].length);
		return Number(m[0]);
	};
	const between = (n: number, low: number, high: number): number => {
		if (n < low || n > high) throw parseFailure("input is out of range");
		return n;
	};
	for (const { field, text } of items) {
		switch (field?.toUpperCase() ?? null) {
			case null:
				for (const part of text.match(/\s+|\S+/g) ?? []) {
					if (/\s/.test(part)) rest = rest.trimStart();
					else if (rest.startsWith(part)) rest = rest.slice(part.length);
					else throw parseFailure(rest.length < part.length ? "premature end of input" : "input contains invalid characters");
				}
				break;
			case "HH24":
				p.hour = between(number(1, 2), 0, 23);
				break;
			case "HH12":
			case "HH":
				p.hour12 = between(number(1, 2), 1, 12) % 12;
				break;
			case "AM":
			case "PM": {
				const s = rest.slice(0, 2).toLowerCase();
				if (s !== "am" && s !== "pm") throw parseFailure("input contains invalid characters");
				p.pm = s === "pm";
				rest = rest.slice(2);
				break;
			}
			case "MI":
				p.minute = between(number(1, 2), 0, 59);
				break;
			case "SS":
				p.second = between(number(1, 2), 0, 60);
				break;
			case "YYYY":
				p.year = number(1, 4, true);
				break;
			case "YY": {
				const y = number(1, 2);
				p.year = y >= 70 ? 1900 + y : 2000 + y;
				break;
			}
			case "IYYY":
				p.isoYear = number(1, 4, true);
				break;
			case "IY": {
				const y = number(1, 2);
				p.isoYear = y >= 70 ? 1900 + y : 2000 + y;
				break;
			}
			case "MM":
				p.month = between(number(1, 2), 1, 12);
				break;
			case "MONTH":
			case "MON": {
				const lower = rest.toLowerCase();
				const i = MONTHS.findIndex((m) => lower.startsWith(m.slice(0, 3).toLowerCase()));
				if (i === -1) throw parseFailure("input contains invalid characters");
				const full = MONTHS[i]!.toLowerCase();
				rest = rest.slice(lower.startsWith(full) ? full.length : 3);
				p.month = i + 1;
				break;
			}
			case "DD":
				p.day = between(number(1, 2), 1, 31);
				break;
			case "NS":
			case "US":
			case "MS": {
				const n = field!.toUpperCase() === "NS" ? 9 : field!.toUpperCase() === "US" ? 6 : 3;
				const m = new RegExp(`^\\d{${n}}`).exec(rest);
				if (m === null) throw parseFailure("input contains invalid characters");
				rest = rest.slice(n);
				p.nanos = Number(m[0].padEnd(9, "0"));
				break;
			}
			default: {
				rest = rest.trimStart();
				const m = /^([+-])(\d{2}):?(\d{2})?/.exec(rest) ?? (/^[Zz]/.test(rest) ? ["Z", "+", "0", "0"] : null);
				if (m === null || (field!.length > 3 && m[3] === undefined)) throw parseFailure("input contains invalid characters");
				rest = rest.slice(m[0]!.length);
				p.offset = (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 3600 + Number(m[3] ?? 0) * 60);
			}
		}
	}
	if (rest !== "") throw parseFailure("trailing input");
	return p;
}

function parsedDate(p: Parsed, missingYear: number): number {
	const d = checkedDate(p.year ?? missingYear, p.month, p.day);
	if (d === null) throw parseFailure("input is out of range");
	return d;
}

function parsedTimestamp(p: Parsed): bigint {
	const hour = p.hour ?? (p.hour12 ?? 0) + (p.pm ? 12 : 0);
	return dateToTimestamp(parsedDate(p, -1)) + BigInt(hour * 3600 + p.minute * 60 + p.second) * NANOS_PER_SEC + BigInt(p.nanos);
}

function toTimestamptz(text: string, pattern: string, zone: string): bigint {
	const p = parsePattern(text, compilePattern(pattern));
	const local = parsedTimestamp(p);
	return p.offset === undefined ? localToUtc(local, zone) : floorDiv(local, 1000n) - BigInt(p.offset) * USECS_PER_SEC;
}
define("to_timestamp(varchar, varchar) -> timestamptz", null, {
	make:
		({ zone }) =>
		(text: string, pattern: string) =>
			toTimestamptz(text, pattern, zone),
});
define("to_date(varchar, varchar) -> date", (text: string, pattern: string) => {
	const p = parsePattern(text, compilePattern(pattern));
	if (p.year !== undefined && p.year < 0) p.year++;
	return parsedDate(p, 0);
});
