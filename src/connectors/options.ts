import { bindError, invalidParam, RisingWaveError, SqlState } from "../errors.ts";
import type { SqlOption } from "../sql/ast.ts";
import type { ConnectorConfig } from "./connector.ts";

type Options = ConnectorConfig["options"];

export function required(options: Options, name: string): string {
	const value = options[name];
	if (value === undefined || value === "") throw new RisingWaveError(SqlState.InvalidParameterValue, `missing field \`${name}\``);
	return value;
}

export function whole(options: Options, name: string, or: number, least = 0): number {
	const text = options[name];
	if (text === undefined) return or;
	const n = Number(text);
	if (!/^\d+$/.test(text) || !Number.isSafeInteger(n) || n < least)
		throw invalidParam(name, `invalid value "${text}" for option "${name}": a whole number is expected`);
	return n;
}

export function flag(options: Options, name: string, or: boolean): boolean {
	const text = options[name]?.toLowerCase();
	if (text === undefined) return or;
	if (text === "true" || text === "false") return text === "true";
	throw invalidParam(name, `invalid value "${text}" for option "${name}": true or false is expected`);
}

export function oneOf<T extends string>(options: Options, name: string, values: readonly T[], or: T): T {
	const text = options[name];
	if (text === undefined) return or;
	if ((values as readonly string[]).includes(text)) return text as T;
	throw invalidParam(name, `invalid value "${text}" for option "${name}", accept ${values.map((v) => `"${v}"`).join(", ")}`);
}

const UNITS: Record<string, number> = {
	ms: 1,
	millis: 1,
	s: 1000,
	sec: 1000,
	second: 1000,
	seconds: 1000,
	m: 60_000,
	min: 60_000,
	minute: 60_000,
	minutes: 60_000,
	h: 3_600_000,
	hour: 3_600_000,
	hours: 3_600_000,
	d: 86_400_000,
	day: 86_400_000,
	days: 86_400_000,
};

/** A duration such as `10s`, `1h 30m` or `2 days`, in milliseconds. */
export function duration(options: Options, name: string, or: number): number {
	const text = options[name];
	if (text === undefined) return or;
	let total = 0;
	let rest = text.trim();
	while (rest !== "") {
		const m = /^(\d+)\s*([a-z]+)\s*/i.exec(rest);
		const unit = m === null ? undefined : UNITS[m[2]!.toLowerCase()];
		if (unit === undefined) throw invalidParam(name, `invalid duration "${text}" for option "${name}"`);
		total += Number(m![1]) * unit;
		rest = rest.slice(m![0].length);
	}
	return total;
}

/** True when the options of a sink say that it leaves out deletes. */
export function ignoresDeletes(options: Readonly<Record<string, SqlOption>>): boolean {
	const { ignore_delete, force_append_only } = options;
	if (ignore_delete !== undefined && force_append_only !== undefined)
		throw bindError("`force_append_only` is an alias of `ignore_delete`, only one of them can be specified.");
	return flag({ ignore_delete: String(ignore_delete ?? force_append_only ?? false) }, "ignore_delete", false);
}
