import { RisingWaveError, SqlState } from "./errors.ts";

/** The names of all options, which the compiler compares with their type. */
export type Known<T> = Readonly<Record<keyof T, true>>;

/** Refuses options that do not exist, so that a misspelt `dataDir` does not end in a database that keeps nothing. */
export function checkOptions<T extends object>(of: string, given: T, known: Known<T>): void {
	for (const name of Object.keys(given)) {
		if (Object.hasOwn(known, name)) continue;
		const near = Object.keys(known).find((k) => k.toLowerCase() === name.toLowerCase());
		throw new RisingWaveError(SqlState.InvalidParameterValue, `${of}() has no option "${name}"`, {
			hint: near === undefined ? `The options are ${Object.keys(known).join(", ")}.` : `Did you mean "${near}"?`,
		});
	}
}
