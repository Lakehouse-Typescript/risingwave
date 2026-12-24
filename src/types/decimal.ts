import { divisionByZero, invalidInput, outOfRange, RisingWaveError, SqlState } from "../errors.ts";

/** Largest coefficient: 96 bits, the same limit as RisingWave's NUMERIC. */
const MAX_COEFFICIENT = (1n << 96n) - 1n;
/** Largest number of digits after the decimal point. */
const MAX_SCALE = 28;

const POW10: bigint[] = [];
for (let i = 0, p = 1n; i <= 64; i++, p *= 10n) POW10.push(p);

/** @internal */
function pow10(n: number): bigint {
	return n <= 64 ? POW10[n]! : 10n ** BigInt(n);
}

function abs(v: bigint): bigint {
	return v < 0n ? -v : v;
}

/** Divides and rounds half to even. */
function divRoundEven(n: bigint, d: bigint): bigint {
	const q = n / d;
	const r = abs(n % d) * 2n;
	if (r > d || (r === d && (q & 1n) === 1n)) return n < 0n ? q - 1n : q + 1n;
	return q;
}

function digitCount(v: bigint): number {
	return abs(v).toString().length;
}

const inspect: unique symbol = Symbol.for("nodejs.util.inspect.custom") as never;

/**
 * A NUMERIC value: a coefficient of up to 96 bits with 0 to 28 digits after the
 * decimal point, or NaN or an infinity. Immutable.
 *
 * Scale is kept, so `1.10` prints as `1.10`, and equality ignores it.
 */
export class Decimal {
	/** 0 */
	static readonly ZERO: Decimal = new Decimal(0n, 0);
	/** 1 */
	static readonly ONE: Decimal = new Decimal(1n, 0);
	/** Not a number. It equals itself and is larger than all others, as in SQL. */
	static readonly NaN: Decimal = new Decimal(0n, 0, 1);
	/** Larger than all numbers. */
	static readonly INFINITY: Decimal = new Decimal(0n, 0, 2);
	/** Smaller than all numbers. */
	static readonly NEG_INFINITY: Decimal = new Decimal(0n, 0, 3);

	/** Signed digits, without the decimal point. */
	readonly coefficient: bigint;
	/** Number of digits after the decimal point. */
	readonly scale: number;
	/** 0 finite, 1 NaN, 2 infinity, 3 -infinity. */
	readonly special: 0 | 1 | 2 | 3;

	constructor(coefficient: bigint, scale: number, special: 0 | 1 | 2 | 3 = 0) {
		this.coefficient = coefficient;
		this.scale = scale;
		this.special = special;
	}

	/** Reads `12.50`, `1e-3`, `NaN`, `inf` and `-infinity`. */
	static parse(text: string): Decimal {
		const d = Decimal.tryParse(text);
		if (d === null) throw invalidInput("numeric", text);
		return d;
	}

	/** Like `parse()`, but gives null for text that is no number. */
	static tryParse(input: string): Decimal | null {
		const text = input.trim();
		const m = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(text);
		if (m === null) {
			switch (text.toLowerCase()) {
				case "nan":
					return Decimal.NaN;
				case "inf":
				case "+inf":
				case "infinity":
				case "+infinity":
					return Decimal.INFINITY;
				case "-inf":
				case "-infinity":
					return Decimal.NEG_INFINITY;
				default:
					return null;
			}
		}
		const int = m[2] ?? "";
		const frac = m[3] ?? m[4] ?? "";
		let coefficient = BigInt(int + frac);
		if (m[1] === "-") coefficient = -coefficient;
		let scale = frac.length;
		if (m[5] !== undefined) {
			scale -= Number(m[5]);
			if (scale < 0) {
				if (scale < -100) {
					if (coefficient === 0n) return Decimal.ZERO;
					throw outOfRange();
				}
				coefficient *= pow10(-scale);
				scale = 0;
			}
			if (scale > MAX_SCALE)
				throw new RisingWaveError(
					SqlState.NumericValueOutOfRange,
					`numeric scale exceeds the maximum precision allowed: ${scale} > ${MAX_SCALE}`,
				);
		}
		return Decimal.fit(coefficient, scale);
	}

	/**
	 * Rounds half to even until the coefficient fits in 96 bits and the scale in 28 digits.
	 * @internal
	 */
	static fit(coefficient: bigint, scale: number): Decimal {
		const c = coefficient < 0n ? -coefficient : coefficient;
		if (scale <= MAX_SCALE && c <= MAX_COEFFICIENT) return new Decimal(coefficient, scale);
		let drop = Math.max(0, scale - MAX_SCALE);
		if (c > MAX_COEFFICIENT) drop = Math.max(drop, digitCount(c) - 29);
		for (; ; drop++) {
			if (scale - drop < 0) throw outOfRange();
			const r = divRoundEven(coefficient, pow10(drop));
			if (abs(r) <= MAX_COEFFICIENT) return new Decimal(r, scale - drop);
		}
	}

	/** Makes a whole number. Throws when it has more than 96 bits. */
	static fromBigInt(value: bigint): Decimal {
		if (abs(value) > MAX_COEFFICIENT) throw outOfRange();
		return new Decimal(value, 0);
	}

	/** Converts a double by its shortest decimal form at 15 or 16 significant digits. */
	static fromNumber(value: number, digits = 16): Decimal {
		if (Number.isNaN(value)) return Decimal.NaN;
		if (value === Number.POSITIVE_INFINITY) return Decimal.INFINITY;
		if (value === Number.NEGATIVE_INFINITY) return Decimal.NEG_INFINITY;
		if (Math.abs(value) >= 7.922816251426434e28) throw outOfRange();
		if (Number.isInteger(value)) return new Decimal(BigInt(value), 0);
		if (Math.abs(value) < 1e-28) return Decimal.ZERO;
		const text = Number(value.toPrecision(digits)).toString();
		const short = value.toString();
		const d = Decimal.tryParse(short.length <= text.length ? short : text)!;
		return d.normalize();
	}

	/** False for NaN and the infinities. */
	isFinite(): boolean {
		return this.special === 0;
	}

	/** True for 0, whatever its scale. */
	isZero(): boolean {
		return this.special === 0 && this.coefficient === 0n;
	}

	/** -1, 0 or 1. NaN counts as 1. */
	signum(): number {
		if (this.special !== 0) return this.special === 3 ? -1 : 1;
		return this.coefficient === 0n ? 0 : this.coefficient < 0n ? -1 : 1;
	}

	/** The number as SQL prints it, with all digits of its scale. */
	toString(): string {
		if (this.special !== 0) {
			return this.special === 1 ? "NaN" : this.special === 2 ? "Infinity" : "-Infinity";
		}
		if (this.scale === 0) return this.coefficient.toString();
		const neg = this.coefficient < 0n;
		const digits = abs(this.coefficient)
			.toString()
			.padStart(this.scale + 1, "0");
		const at = digits.length - this.scale;
		return `${neg ? "-" : ""}${digits.slice(0, at)}.${digits.slice(at)}`;
	}

	/** What `console.log` shows. */
	[inspect](): string {
		return `Decimal(${this})`;
	}

	/** The same as `toString()`, so that no digits get lost. */
	toJSON(): string {
		return this.toString();
	}

	/** The nearest double. */
	toNumber(): number {
		if (this.special !== 0) {
			return this.special === 1 ? Number.NaN : this.special === 2 ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY;
		}
		if (this.scale === 0) return Number(this.coefficient);
		return Number(this.toString());
	}

	/** Rounds half away from zero to a whole number. */
	toBigInt(): bigint {
		if (this.special !== 0) throw outOfRange();
		return this.round(0).coefficient;
	}

	/** Removes trailing zeros after the decimal point. */
	normalize(): Decimal {
		if (this.special !== 0 || this.scale === 0) return this;
		let c = this.coefficient;
		let s = this.scale;
		if (c === 0n) return Decimal.ZERO;
		while (s >= 8 && c % 100000000n === 0n) {
			c /= 100000000n;
			s -= 8;
		}
		while (s > 0 && c % 10n === 0n) {
			c /= 10n;
			s--;
		}
		return s === this.scale ? this : new Decimal(c, s);
	}

	/** A string that is equal for equal values, whatever their scale. */
	key(): string {
		if (this.special !== 0) return this.toString();
		const n = this.normalize();
		return n.scale === 0 ? n.coefficient.toString() : `${n.coefficient}e${n.scale}`;
	}

	/** Total order: -infinity, finite values, infinity, NaN. */
	compare(other: Decimal): number {
		if (this.special !== 0 || other.special !== 0) {
			const rank = (d: Decimal) => (d.special === 3 ? 0 : d.special === 0 ? 1 : d.special === 2 ? 2 : 3);
			return rank(this) - rank(other);
		}
		let a = this.coefficient;
		let b = other.coefficient;
		if (this.scale < other.scale) a *= pow10(other.scale - this.scale);
		else if (this.scale > other.scale) b *= pow10(this.scale - other.scale);
		return a < b ? -1 : a > b ? 1 : 0;
	}

	/** True for the same number, whatever its scale. */
	equals(other: Decimal): boolean {
		return this.compare(other) === 0;
	}

	/** The number with the other sign. */
	negate(): Decimal {
		if (this.special !== 0) {
			return this.special === 1 ? this : this.special === 2 ? Decimal.NEG_INFINITY : Decimal.INFINITY;
		}
		return new Decimal(-this.coefficient, this.scale);
	}

	/** The number without its sign. */
	abs(): Decimal {
		return this.special === 3 || this.coefficient < 0n ? this.negate() : this;
	}

	/** The exact sum, or rounded when it has more digits than fit. */
	add(other: Decimal): Decimal {
		if (this.special !== 0 || other.special !== 0) {
			if (this.special === 1 || other.special === 1) return Decimal.NaN;
			if (this.special !== 0 && other.special !== 0 && this.special !== other.special) return Decimal.NaN;
			return this.special !== 0 ? this : other;
		}
		// A zero does not lend its scale to a result.
		if (this.coefficient === 0n) return other;
		if (other.coefficient === 0n) return this;
		const ds = this.scale - other.scale;
		if (ds === 0) return Decimal.fit(this.coefficient + other.coefficient, this.scale);
		if (ds > 0) return Decimal.fit(this.coefficient + other.coefficient * pow10(ds), this.scale);
		return Decimal.fit(this.coefficient * pow10(-ds) + other.coefficient, other.scale);
	}

	/** The exact difference, or rounded when it has more digits than fit. */
	sub(other: Decimal): Decimal {
		return this.add(other.negate());
	}

	/** The exact product, or rounded when it has more digits than fit. */
	mul(other: Decimal): Decimal {
		if (this.special !== 0 || other.special !== 0) {
			if (this.special === 1 || other.special === 1 || this.isZero() || other.isZero()) return Decimal.NaN;
			return this.signum() * other.signum() > 0 ? Decimal.INFINITY : Decimal.NEG_INFINITY;
		}
		if (this.coefficient === 0n || other.coefficient === 0n) return Decimal.ZERO;
		return Decimal.fit(this.coefficient * other.coefficient, this.scale + other.scale);
	}

	/** The quotient with up to 28 digits after the point. Throws for a division by zero. */
	div(other: Decimal): Decimal {
		if (other.isZero()) throw divisionByZero();
		if (this.special !== 0 || other.special !== 0) {
			if (this.special === 1 || other.special === 1) return Decimal.NaN;
			if (other.special !== 0) return this.special === 0 ? Decimal.ZERO : Decimal.NaN;
			return this.signum() * other.signum() > 0 ? Decimal.INFINITY : Decimal.NEG_INFINITY;
		}
		if (this.coefficient === 0n) return Decimal.ZERO;
		const negative = this.coefficient < 0n !== other.coefficient < 0n;
		const divisor = abs(other.coefficient);
		let scale = this.scale - other.scale;
		const dividend = abs(this.coefficient);
		let quotient = dividend / divisor;
		let remainder = dividend % divisor;
		let inexact = false;
		// Grows the quotient by up to nine digits at a time, like RisingWave does,
		// because the number of trailing zeros left behind depends on it.
		for (;;) {
			let power: number;
			if (remainder === 0n) {
				if (scale >= 0) break;
				power = Math.min(9, -scale);
			} else {
				inexact = true;
				power = scale === MAX_SCALE ? 0 : growth(quotient, scale);
				if (power === 0) {
					const twice = remainder * 2n;
					if (twice > divisor || (twice === divisor && (quotient & 1n) === 1n)) {
						quotient += 1n;
						if (quotient > MAX_COEFFICIENT) {
							const fitted = Decimal.fit(quotient, scale);
							quotient = fitted.coefficient;
							scale = fitted.scale;
						}
					}
					break;
				}
			}
			const p = pow10(power);
			scale += power;
			remainder *= p;
			quotient = quotient * p + remainder / divisor;
			remainder %= divisor;
			if (quotient > MAX_COEFFICIENT) {
				if (scale - 1 < 0) throw outOfRange();
				// Keep the discarded remainder as a sticky digit so ties round correctly.
				const sticky = remainder !== 0n ? 1n : 0n;
				const fitted = Decimal.fit(quotient * 10n + sticky, scale + 1);
				quotient = fitted.coefficient;
				scale = fitted.scale;
				break;
			}
		}
		if (inexact) {
			while ((quotient & 0xffffffffn) === 0n && scale >= 8 && quotient % 100000000n === 0n) {
				quotient /= 100000000n;
				scale -= 8;
			}
			if ((quotient & 0xfn) === 0n && scale >= 4 && quotient % 10000n === 0n) {
				quotient /= 10000n;
				scale -= 4;
			}
			if ((quotient & 3n) === 0n && scale >= 2 && quotient % 100n === 0n) {
				quotient /= 100n;
				scale -= 2;
			}
			if ((quotient & 1n) === 0n && scale >= 1 && quotient % 10n === 0n) {
				quotient /= 10n;
				scale -= 1;
			}
		}
		return new Decimal(negative ? -quotient : quotient, scale);
	}

	/** What is left of a division, with the sign of this number. */
	rem(other: Decimal): Decimal {
		if (other.isZero()) throw divisionByZero();
		if (this.special !== 0 || other.special !== 0) {
			return this.special === 0 && other.special !== 1 ? this : Decimal.NaN;
		}
		const scale = Math.max(this.scale, other.scale);
		const a = this.coefficient * pow10(scale - this.scale);
		const b = other.coefficient * pow10(scale - other.scale);
		return a === 0n || a === b || a === -b ? Decimal.ZERO : Decimal.fit(a % b, scale);
	}

	/** Rounds half away from zero to `digits` places, which may be negative. */
	round(digits = 0): Decimal {
		if (this.special !== 0) return this;
		if (digits >= this.scale) return this;
		if (digits < 0) {
			const p = pow10(this.scale - digits);
			const half = p / 2n;
			const c = this.coefficient;
			const q = (c < 0n ? c - half : c + half) / p;
			const v = q * pow10(-digits);
			if (abs(v) > MAX_COEFFICIENT) throw outOfRange();
			return new Decimal(v, 0);
		}
		const p = pow10(this.scale - digits);
		const half = p / 2n;
		const c = this.coefficient;
		return new Decimal((c < 0n ? c - half : c + half) / p, digits);
	}

	/** Rounds half to even to a whole number. */
	roundTiesEven(): Decimal {
		if (this.special !== 0 || this.scale === 0) return this;
		return new Decimal(divRoundEven(this.coefficient, pow10(this.scale)), 0);
	}

	/** The number without what is after the point. */
	trunc(): Decimal {
		if (this.special !== 0 || this.scale === 0) return this;
		return new Decimal(this.coefficient / pow10(this.scale), 0);
	}

	/** The next lower whole number. */
	floor(): Decimal {
		const t = this.trunc();
		if (this.special !== 0 || this.scale === 0) return t;
		return this.coefficient < 0n && this.coefficient % pow10(this.scale) !== 0n ? new Decimal(t.coefficient - 1n, 0) : t;
	}

	/** The next higher whole number. */
	ceil(): Decimal {
		return this.negate().floor().negate();
	}

	/** Shows exactly `scale` digits after the point, rounding or padding with zeros. */
	rescale(scale: number): Decimal {
		if (this.special !== 0 || scale === this.scale) return this;
		if (scale < this.scale) return this.round(scale);
		let s = Math.min(scale, MAX_SCALE);
		let c = this.coefficient * pow10(s - this.scale);
		while (abs(c) > MAX_COEFFICIENT && s > this.scale) {
			c /= 10n;
			s--;
		}
		return new Decimal(c, s);
	}

	/** e to the power of this number. */
	exp(): Decimal {
		if (this.special !== 0) return this.special === 3 ? Decimal.ZERO : this;
		if (this.isZero()) return Decimal.ONE;
		if (this.coefficient < 0n) return Decimal.ONE.div(this.negate().exp());
		let result = this.add(Decimal.ONE);
		let term: Decimal = this;
		for (let i = 2; i < 200; i++) {
			term = this.mul(term.div(new Decimal(BigInt(i), 0)));
			result = result.add(term);
			if (term.compare(EXP_TOLERANCE) <= 0) break;
		}
		return result;
	}

	/** The natural logarithm. */
	ln(): Decimal {
		if (this.special === 1 || this.special === 2) return this;
		if (this.special === 3 || this.coefficient <= 0n) throw logDomain(this.special === 0 && this.isZero());
		if (this.compare(Decimal.ONE) === 0) return Decimal.ZERO;
		let x: Decimal = this;
		let count = 0;
		while (x.compare(Decimal.ONE) >= 0) {
			x = x.mul(E_INVERSE);
			count++;
		}
		while (x.compare(E_INVERSE) <= 0) {
			x = x.mul(E);
			count--;
		}
		x = x.sub(Decimal.ONE);
		if (x.isZero()) return new Decimal(BigInt(count), 0);
		let result = Decimal.ZERO;
		let y = Decimal.ONE;
		let last = Decimal.ONE;
		const negX = x.negate();
		for (let i = 1; last.compare(result) !== 0 && i <= 100; i++) {
			last = result;
			y = y.mul(negX);
			result = result.add(y.div(new Decimal(BigInt(i), 0)));
		}
		return new Decimal(BigInt(count), 0).sub(result);
	}

	/** The logarithm with base 10. */
	log10(): Decimal {
		if (this.special === 1 || this.special === 2) return this;
		if (this.special === 3 || this.coefficient <= 0n) throw logDomain(this.special === 0 && this.isZero());
		const digits = this.coefficient.toString();
		if (/^10*$/.test(digits)) return new Decimal(BigInt(digits.length - 1 - this.scale), 0);
		return LN10_INVERSE.mul(this.ln());
	}

	/** The square root. */
	sqrt(): Decimal {
		if (this.special === 1 || this.special === 2) return this;
		if (this.special === 3 || this.coefficient < 0n) {
			throw new RisingWaveError(SqlState.InvalidParameterValue, "cannot take square root of a negative number");
		}
		if (this.isZero()) return Decimal.ZERO;
		const two = new Decimal(2n, 0);
		let result = this.div(two);
		if (result.isZero()) result = this;
		let last = result.add(Decimal.ONE);
		for (let i = 0; i < 1000 && last.compare(result) !== 0; i++) {
			last = result;
			result = result.add(this.div(result)).div(two);
		}
		return result;
	}

	/** This number to the power of another. */
	pow(exponent: Decimal): Decimal {
		if (this.special !== 0 || exponent.special !== 0) return this.powSpecial(exponent);
		if (this.isZero() && exponent.coefficient < 0n) {
			throw new RisingWaveError(SqlState.InvalidParameterValue, "zero raised to a negative power is undefined");
		}
		const e = exponent.normalize();
		if (this.coefficient < 0n && e.scale > 0) {
			throw new RisingWaveError(SqlState.InvalidParameterValue, "a negative number raised to a non-integer power yields a complex result");
		}
		if (e.isZero()) return Decimal.ONE;
		if (this.isZero()) return Decimal.ZERO;
		if (this.compare(Decimal.ONE) === 0) return Decimal.ONE;
		if (e.scale === 0 && e.coefficient === 1n) return this;
		if (e.scale === 0) {
			const n = e.coefficient;
			return n < 0n ? Decimal.ONE.div(this.powInt(-n)) : this.powInt(n);
		}
		return this.ln().mul(e).exp();
	}

	private powInt(n: bigint): Decimal {
		if (n === 1n) return this;
		if (n === 2n) return this.mul(this);
		let product = Decimal.ONE;
		let power: Decimal = this;
		for (let mask = n, first = true; mask > 0n; mask >>= 1n, first = false) {
			if (!first) power = power.mul(power);
			if ((mask & 1n) === 1n) product = product.mul(power);
			if (mask === 1n) break;
		}
		return product.normalize();
	}

	private powSpecial(p: Decimal): Decimal {
		const isOne = (d: Decimal) => d.special === 0 && d.compare(Decimal.ONE) === 0;
		if (this.special === 1 || p.special === 1) {
			if (isOne(this) || p.isZero()) return Decimal.ONE;
			return Decimal.NaN;
		}
		if (p.special === 2 || p.special === 3) {
			const c = this.special !== 0 ? 1 : this.abs().compare(Decimal.ONE);
			if (c === 0) return Decimal.ONE;
			if (this.isZero() && p.special === 3) {
				throw new RisingWaveError(SqlState.InvalidParameterValue, "zero raised to a negative power is undefined");
			}
			return c > 0 === (p.special === 2) ? Decimal.INFINITY : Decimal.ZERO;
		}
		const sign = p.signum();
		if (sign === 0) return Decimal.ONE;
		if (this.special === 2) return sign > 0 ? Decimal.INFINITY : Decimal.ZERO;
		const n = p.normalize();
		if (n.scale > 0) {
			throw new RisingWaveError(SqlState.InvalidParameterValue, "a negative number raised to a non-integer power yields a complex result");
		}
		if (sign < 0) return Decimal.ZERO;
		return (n.coefficient & 1n) === 1n ? Decimal.NEG_INFINITY : Decimal.INFINITY;
	}
}

function logDomain(zero: boolean): RisingWaveError {
	return new RisingWaveError(
		SqlState.InvalidParameterValue,
		zero ? "cannot take logarithm of zero" : "cannot take logarithm of a negative number",
	);
}

/** How many digits, up to nine, the quotient can still grow by. */
function growth(quotient: bigint, scale: number): number {
	let x = Math.min(9, MAX_SCALE - scale);
	const most = x;
	while (x > 0 && quotient * POW10[x]! > MAX_COEFFICIENT) x--;
	if (x < most && x + scale < 0) throw outOfRange();
	return x;
}

const EXP_TOLERANCE = new Decimal(2n, 7);
const E = new Decimal(27182818284590452353602874714n, 28);
const E_INVERSE = new Decimal(3678794411714423215955237702n, 28);
const LN10_INVERSE = new Decimal(4342944819032518276511289189n, 28);
