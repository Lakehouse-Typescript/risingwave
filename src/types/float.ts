/** Shortest digits that read back as the same value, as `[digits, exponent of the first digit + 1]`. */
function shortest(v: number, single: boolean): [digits: string, point: number] {
	let text = v.toExponential();
	if (single) {
		for (let p = 0; p < 9; p++) {
			const t = v.toExponential(p);
			if (Math.fround(Number(t)) === v) {
				text = t;
				break;
			}
		}
	}
	const at = text.indexOf("e");
	const digits = text.slice(0, at).replace(".", "").replace(/0+$/, "");
	return [digits, Number(text.slice(at + 1)) + 1];
}

/**
 * Prints a finite, positive number like Rust's `ryu`: plain digits for up to 16
 * (single precision: 13) digits before the point, and an exponent otherwise.
 */
function layout(v: number, single: boolean, dotZero: string, plus: string): string {
	const [digits, point] = shortest(v, single);
	if (point >= digits.length && point <= (single ? 13 : 16)) {
		return digits.padEnd(point, "0") + dotZero;
	}
	if (point > 0 && point <= (single ? 13 : 16)) return `${digits.slice(0, point)}.${digits.slice(point)}`;
	if (point <= 0 && point > (single ? -6 : -5)) return `0.${"0".repeat(-point)}${digits}`;
	const e = point - 1;
	const abs = String(Math.abs(e));
	const mantissa = digits.length === 1 ? digits : `${digits[0]}.${digits.slice(1)}`;
	return `${mantissa}e${e < 0 ? "-" : plus}${plus !== "" && abs.length === 1 ? `0${abs}` : abs}`;
}

/** Prints a REAL or DOUBLE PRECISION the way RisingWave does. */
export function formatFloat(v: number, single = false): string {
	if (Number.isNaN(v)) return "NaN";
	if (v === Number.POSITIVE_INFINITY) return "Infinity";
	if (v === Number.NEGATIVE_INFINITY) return "-Infinity";
	if (v === 0) return Object.is(v, -0) ? "-0" : "0";
	if (Number.isInteger(v) && Math.abs(v) < 1e13 && !single) return String(v);
	return v < 0 ? `-${layout(-v, single, "", "+")}` : layout(v, single, "", "+");
}

/** Prints a number inside a JSONB value: always with a point or an exponent. */
export function formatJsonFloat(v: number): string {
	if (v === 0) return Object.is(v, -0) ? "-0.0" : "0.0";
	return v < 0 ? `-${layout(-v, false, ".0", "")}` : layout(v, false, ".0", "");
}

/** Reads a REAL or DOUBLE PRECISION, or returns null. */
export function parseFloatStrict(input: string): number | null {
	const text = input.trim();
	if (/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(text)) return Number(text);
	switch (text.toLowerCase()) {
		case "nan":
		case "+nan":
		case "-nan":
			return Number.NaN;
		case "inf":
		case "+inf":
		case "infinity":
		case "+infinity":
			return Number.POSITIVE_INFINITY;
		case "-inf":
		case "-infinity":
			return Number.NEGATIVE_INFINITY;
		default:
			return null;
	}
}
