import { invalidParam, outOfRange, RisingWaveError, SqlState } from "../errors.ts";
import type { Interval } from "./interval.ts";

/*
 * How date and time values are held in memory:
 *   DATE         number   days since 1970-01-01
 *   TIME         number   microseconds since midnight
 *   TIMESTAMP    bigint   nanoseconds since 1970-01-01 00:00:00, no zone
 *   TIMESTAMPTZ  bigint   microseconds since 1970-01-01 00:00:00 UTC
 */

export const USECS_PER_DAY_NUM = 86_400_000_000;
export const NANOS_PER_DAY = 86_400_000_000_000n;
export const NANOS_PER_SEC = 1_000_000_000n;
const MIN_YEAR = -262143;
const MAX_YEAR = 262142;
export const MIN_DATE = daysFromCivil(MIN_YEAR, 1, 1);
export const MAX_DATE = daysFromCivil(MAX_YEAR, 12, 31);

/** Floor division for bigint. */
export function floorDiv(a: bigint, b: bigint): bigint {
	const q = a / b;
	return a % b < 0n !== b < 0n && a % b !== 0n ? q - 1n : q;
}

export function daysFromCivil(year: number, month: number, day: number): number {
	const y = month <= 2 ? year - 1 : year;
	const era = Math.floor(y / 400);
	const yoe = y - era * 400;
	const doy = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
	const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
	return era * 146097 + doe - 719468;
}

export function civilFromDays(days: number): [year: number, month: number, day: number] {
	const z = days + 719468;
	const era = Math.floor(z / 146097);
	const doe = z - era * 146097;
	const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
	const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
	const mp = Math.floor((5 * doy + 2) / 153);
	const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
	const month = mp < 10 ? mp + 3 : mp - 9;
	return [yoe + era * 400 + (month <= 2 ? 1 : 0), month, day];
}

function daysInMonth(year: number, month: number): number {
	if (month === 2) return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28;
	return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

/** Days for a date that must exist, or null. */
export function checkedDate(year: number, month: number, day: number): number | null {
	if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return null;
	if (year < MIN_YEAR || year > MAX_YEAR) return null;
	return daysFromCivil(year, month, day);
}

const two = (n: number) => (n < 10 ? `0${n}` : `${n}`);

function formatError(type: string, format: string, text: string): RisingWaveError {
	return new RisingWaveError(
		SqlState.InvalidDatetimeFormat,
		`Can't cast string to ${type} (expected format is ${format}): ${JSON.stringify(text)}`,
	);
}

export function formatDate(days: number): string {
	const [y, m, d] = civilFromDays(days);
	return y > 0 ? `${String(y).padStart(4, "0")}-${two(m)}-${two(d)}` : `${String(1 - y).padStart(4, "0")}-${two(m)}-${two(d)} BC`;
}

export function parseDate(text: string): number {
	const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
	const days = m && checkedDate(Number(m[1]), Number(m[2]), Number(m[3]));
	if (days === null) throw formatError("date", "YYYY-MM-DD", text);
	return days;
}

export function formatTime(usecs: number): string {
	const secs = Math.floor(usecs / 1e6);
	const f = usecs - secs * 1e6;
	const base = `${two(Math.floor(secs / 3600))}:${two(Math.floor(secs / 60) % 60)}:${two(secs % 60)}`;
	return f === 0 ? base : `${base}.${f % 1000 === 0 ? String(f / 1000).padStart(3, "0") : String(f).padStart(6, "0")}`;
}

export function parseTime(text: string): number {
	const m = /^(\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,6}))?)?(?:[Zz]|[+-]\d{2}:?\d{2})?Z*$/.exec(text);
	if (m === null || Number(m[1]) > 23 || Number(m[2]) > 59 || Number(m[3] ?? 0) > 59) {
		throw formatError("time", "HH:MM:SS[.D+{up to 6 digits}][Z] or HH:MM", text);
	}
	return (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3] ?? 0)) * 1e6 + Number((m[4] ?? "").padEnd(6, "0"));
}

const TS = /^(\d{4}|[+-]\d{6})-?(\d{2})-?(\d{2})(?:[Tt ](\d{2})(?::?(\d{2})(?::?(\d{2})(?:[.,](\d{1,9}))?)?)?)?/;

/** Reads the civil date and time at the start of `text`, in nanoseconds. */
function parseCivil(text: string): { nanos: bigint; rest: string; hasTime: boolean } | null {
	const m = TS.exec(text);
	if (m === null) return null;
	const days = checkedDate(Number(m[1]), Number(m[2]), Number(m[3]));
	const h = Number(m[4] ?? 0);
	const mi = Number(m[5] ?? 0);
	let s = Number(m[6] ?? 0);
	if (days === null || h > 23 || mi > 59 || s > 60) return null;
	if (s === 60) s = 59;
	const secs = days * 86400 + h * 3600 + mi * 60 + s;
	return {
		nanos: BigInt(secs) * NANOS_PER_SEC + BigInt((m[7] ?? "").padEnd(9, "0")),
		rest: text.slice(m[0].length),
		hasTime: m[4] !== undefined,
	};
}

export function parseTimestamp(text: string): bigint {
	const c = parseCivil(text);
	if (c === null || (c.rest !== "" && !/^[+-]\d{2}(:?\d{2}(:?\d{2})?)?(\[[^\]]+\])?$/.test(c.rest))) {
		throw formatError("timestamp", "YYYY-MM-DD HH:MM:SS[.D+{up to 9 digits}] or YYYY-MM-DD HH:MM or YYYY-MM-DD or ISO 8601 format", text);
	}
	return c.nanos;
}

const RELAXED =
	/^\s*(\d{1,4}|[+-]\d+)-\s*(\d{1,2})-\s*(\d{1,2})(?:[Tt]\s*|\s+)(\d{1,2}):\s*(\d{1,2}):\s*(\d{1,2})(?:\.(\d+))?\s*(?:([Zz]|UTC)|([+-])(\d{2})(?:\s*:?\s*(\d{2}))?)$/;

/** Reads a timestamp with an offset whose numbers can have one digit. Null when it is something else. */
function parseRelaxed(text: string): bigint | null {
	const m = RELAXED.exec(text);
	if (m === null) return null;
	const days = checkedDate(Number(m[1]), Number(m[2]), Number(m[3]));
	const [h, mi, s] = [Number(m[4]), Number(m[5]), Number(m[6])];
	if (days === null || h > 23 || mi > 59 || s > 60) return null;
	const offset = m[8] === undefined ? (Number(m[10]) * 3600 + Number(m[11] ?? 0) * 60) * (m[9] === "-" ? -1 : 1) : 0;
	return BigInt(days * 86400 + h * 3600 + mi * 60 + s - offset) * 1_000_000n + BigInt((m[7] ?? "").slice(0, 6).padEnd(6, "0"));
}

/** Reads a timestamp that names its offset, or uses `zone` when it does not. */
export function parseTimestamptz(text: string, zone?: string): bigint {
	const c = parseCivil(text);
	if (c !== null) {
		const m = /^ ?(?:([Zz]|UTC)|([+-])(\d{2})(?::?(\d{2}))?(?::?(\d{2}))?)$/.exec(c.rest);
		const micros = floorDiv(c.nanos, 1000n);
		if (m !== null && c.hasTime) {
			if (m[1] !== undefined) return micros;
			const offset = Number(m[3]) * 3600 + Number(m[4] ?? 0) * 60 + Number(m[5] ?? 0);
			return micros - BigInt(m[2] === "-" ? -offset : offset) * 1_000_000n;
		}
		if (c.rest === "" && zone !== undefined) return localToUtc(c.nanos, zone);
	}
	const relaxed = parseRelaxed(text);
	if (relaxed !== null) return relaxed;
	throw formatError("timestamp with time zone", "YYYY-MM-DD HH:MM:SS[.D+{up to 6 digits}] followed by +hh:mm or literal Z", text);
}

export function formatTimestamp(nanos: bigint): string {
	const days = Number(floorDiv(nanos, NANOS_PER_DAY));
	const inDay = nanos - BigInt(days) * NANOS_PER_DAY;
	const secs = Number(inDay / NANOS_PER_SEC);
	const f = inDay % NANOS_PER_SEC;
	const [y, m, d] = civilFromDays(days);
	const date = `${String(y > 0 ? y : 1 - y).padStart(4, "0")}-${two(m)}-${two(d)}`;
	const time = `${two(Math.floor(secs / 3600))}:${two(Math.floor(secs / 60) % 60)}:${two(secs % 60)}`;
	// Milliseconds, microseconds or nanoseconds, whichever is enough.
	const digits =
		f === 0n
			? ""
			: f
					.toString()
					.padStart(9, "0")
					.replace(/(000){1,2}$/, "");
	const frac = digits === "" ? "" : `.${digits}`;
	return `${date} ${time}${frac}${y > 0 ? "" : " BC"}`;
}

function formatOffset(seconds: number): string {
	const a = Math.abs(seconds);
	return `${seconds < 0 ? "-" : "+"}${two(Math.floor(a / 3600))}:${two(Math.floor(a / 60) % 60)}`;
}

export function formatTimestamptz(micros: bigint, zone: string): string {
	const offset = zoneOffset(micros, zone);
	const text = formatTimestamp((micros + BigInt(offset) * 1_000_000n) * 1000n);
	return text.endsWith(" BC") ? `${text.slice(0, -3)}${formatOffset(offset)} BC` : text + formatOffset(offset);
}

const formatters = new Map<string, { canonical: string; dtf: Intl.DateTimeFormat; cache: Map<number, number> }>();
const FIXED = /^[+-]\d{2}(:?\d{2})?$/;

function zoneInfo(zone: string) {
	const key = zone.toLowerCase();
	let info = formatters.get(key);
	if (info === undefined) {
		if (FIXED.test(zone)) throw unknownZone(zone);
		let dtf: Intl.DateTimeFormat;
		try {
			dtf = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset", year: "numeric" });
		} catch {
			throw unknownZone(zone);
		}
		info = { canonical: canonicalZone(zone), dtf, cache: new Map() };
		formatters.set(key, info);
	}
	return info;
}

function unknownZone(zone: string): RisingWaveError {
	return invalidParam("time_zone", `'${zone}' is not a valid timezone`);
}

let zoneNames: Map<string, string> | undefined;

function canonicalZone(zone: string): string {
	if (/^utc$/i.test(zone)) return "UTC";
	zoneNames ??= new Map(Intl.supportedValuesOf("timeZone").map((z) => [z.toLowerCase(), z]));
	return zoneNames.get(zone.toLowerCase()) ?? zone;
}

/** Throws when the zone does not exist, and otherwise returns its usual spelling. */
export function checkZone(zone: string): string {
	return zoneInfo(zone).canonical;
}

/** Seconds east of UTC at a UTC instant given in microseconds. */
export function zoneOffset(micros: bigint, zone: string): number {
	if (zone === "UTC") return 0;
	const info = zoneInfo(zone);
	if (info.canonical === "UTC") return 0;
	// Offsets only ever change on a quarter of an hour, or once from local mean time.
	const slot = Number(floorDiv(micros, 900_000_000n));
	let offset = info.cache.get(slot);
	if (offset === undefined) {
		const ms = Number(floorDiv(micros, 1000n));
		const text = info.dtf.format(Math.max(-8.64e15, Math.min(8.64e15, ms)));
		const m = /GMT(?:([+-])(\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(text);
		if (m === null) throw unknownZone(zone);
		offset = m[1] === undefined ? 0 : Number(m[2]) * 3600 + Number(m[3]) * 60 + Number(m[4] ?? 0);
		if (m[1] === "-") offset = -offset;
		if (info.cache.size > 50_000) info.cache.clear();
		info.cache.set(slot, offset);
	}
	return offset;
}

/**
 * The UTC instant, in microseconds, of a local time given in nanoseconds. A time
 * skipped by daylight saving uses the offset before the change, and a repeated time
 * the one after it, as in PostgreSQL.
 */
export function localToUtc(nanos: bigint, zone: string): bigint {
	const local = floorDiv(nanos, 1000n);
	const at = (offset: number) => local - BigInt(offset) * 1_000_000n;
	const before = zoneOffset(local - 86_400_000_000n, zone);
	const after = zoneOffset(local + 86_400_000_000n, zone);
	if (before === after) {
		const u = at(before);
		if (zoneOffset(u, zone) === before) return u;
	}
	const late = at(after);
	if (zoneOffset(late, zone) === after) return late;
	return at(before);
}

/** The local time, in nanoseconds, of a UTC instant given in microseconds. */
export function utcToLocal(micros: bigint, zone: string): bigint {
	return (micros + BigInt(zoneOffset(micros, zone)) * 1_000_000n) * 1000n;
}

/** Adds months, clamping the day to the length of the target month. */
function addMonths(days: number, months: number): number {
	const [y, m, d] = civilFromDays(days);
	const total = y * 12 + (m - 1) + months;
	const ny = Math.floor(total / 12);
	const nm = total - ny * 12 + 1;
	if (ny < MIN_YEAR || ny > MAX_YEAR) throw outOfRange("Timestamp");
	return daysFromCivil(ny, nm, Math.min(d, daysInMonth(ny, nm)));
}

export function addInterval(nanos: bigint, iv: Interval, sign: 1 | -1 = 1): bigint {
	let t = nanos;
	if (iv.months !== 0) {
		const days = Number(floorDiv(t, NANOS_PER_DAY));
		const inDay = t - BigInt(days) * NANOS_PER_DAY;
		t = BigInt(addMonths(days, sign * iv.months)) * NANOS_PER_DAY + inDay;
	}
	const delta = BigInt(iv.days) * NANOS_PER_DAY + iv.usecs * 1000n;
	const result = sign === 1 ? t + delta : t - delta;
	if (result > MAX_NANOS || result < -MAX_NANOS) throw outOfRange("Timestamp");
	return result;
}

const MAX_NANOS = 262142n * 366n * NANOS_PER_DAY;

/** Timestamp as in RFC 3339, for JSON. */
export function formatTimestampIso(nanos: bigint): string {
	return formatTimestamp(nanos).replace(" ", "T");
}

export function formatTimestamptzIso(micros: bigint): string {
	return `${formatTimestampIso(micros * 1000n)}+00:00`;
}

/** Row ids and epochs count milliseconds from 2021-04-01 00:00:00 UTC. */
export const ROW_ID_EPOCH_MS = 1617235200000n;
