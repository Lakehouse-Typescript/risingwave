/** The rows of an answer as text, or the message of an error. */
export type Answer = string[] | string;

/** Leaves out what may differ between equal results: the order of rows, the last digits of floats and trailing zeros. */
function normal(rows: readonly string[]): string[] {
	const number = (v: string) => (/^-?\d+(\.\d+)?(e[+-]\d+)?$/.test(v) && /[.e]/.test(v) ? String(Number(Number(v).toPrecision(9))) : v);
	return rows.map((r) => r.split("|").map(number).join("|")).sort();
}

export function differs(a: readonly string[], b: readonly string[]): boolean {
	return normal(a).join("\n") !== normal(b).join("\n");
}

/** Some of the rows that the first answer has and the second one has not. */
export function onlyIn(a: readonly string[], b: readonly string[]): string {
	const rest = normal(b);
	const only = normal(a).filter((r) => {
		const i = rest.indexOf(r);
		if (i !== -1) rest.splice(i, 1);
		return i === -1;
	});
	return `${only.slice(0, 6).join("  ").slice(0, 500)} (${only.length} of ${a.length} rows)`;
}
