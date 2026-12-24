import { invalidParam, outOfRange } from "../../errors.ts";
import { Decimal } from "../../types/decimal.ts";
import { roundEven } from "../cast.ts";
import { alias, define } from "../registry.ts";

const overflow = () => outOfRange("value out of range: overflow. Numeric");
const underflow = () => outOfRange("value out of range: underflow. Numeric");
const noZero = (x: number) => (x === 0 ? 0 : x);

for (const [name, f] of [
	["ceil", (x: number) => Math.ceil(x)],
	["floor", (x: number) => Math.floor(x)],
	["trunc", (x: number) => Math.trunc(x)],
	["round", roundEven],
] as const) {
	define(`${name}(float8) -> float8`, f, { safe: true });
}
define("ceil(decimal) -> decimal", (d: Decimal) => d.ceil(), { safe: true });
define("floor(decimal) -> decimal", (d: Decimal) => d.floor(), { safe: true });
define("trunc(decimal) -> decimal", (d: Decimal) => d.trunc(), { safe: true });
define("round(decimal) -> decimal", (d: Decimal) => d.round(0), { safe: true });
define("round_digit(decimal, int4) -> decimal", (d: Decimal, n: number) => d.round(Math.min(n, 28)));
alias("ceil", "ceiling");

define("exp(float8) -> float8", (x: number) => {
	const r = Math.exp(x);
	if (Number.isFinite(x)) {
		if (r === Infinity) throw overflow();
		if (r === 0) throw underflow();
	}
	return r;
});
define("exp(decimal) -> decimal", (d: Decimal) => d.exp());

const positive = (x: number) => {
	if (x <= 0) throw invalidParam("input", "cannot take logarithm of zero or a negative number");
	return x;
};
define("ln(float8) -> float8", (x: number) => Math.log(positive(x)));
define("ln(decimal) -> decimal", (d: Decimal) => d.ln());
define("log10(float8) -> float8", (x: number) => Math.log10(positive(x)));
define("log10(decimal) -> decimal", (d: Decimal) => d.log10());
alias("log10", "log");

define("pow(float8, float8) -> float8", (x: number, y: number) => {
	if (x === 0 && y < 0) throw invalidParam("rhs", "zero raised to a negative power is undefined");
	if (x < 0 && Number.isFinite(y) && !Number.isInteger(y)) {
		throw invalidParam("rhs", "a negative number raised to a non-integer power yields a complex result");
	}
	// C and SQL say 1 ** NaN = 1; JavaScript says NaN.
	const r = x === 1 || y === 0 ? 1 : x === -1 && Math.abs(y) === Number.POSITIVE_INFINITY ? 1 : x ** y;
	if (Number.isFinite(x) && Number.isFinite(y)) {
		if (!Number.isFinite(r)) throw overflow();
		if (r === 0 && x !== 0) throw underflow();
	}
	return r;
});
define("pow(decimal, decimal) -> decimal", (x: Decimal, y: Decimal) => x.pow(y));
alias("pow", "power");

define("sqrt(float8) -> float8", (x: number) => {
	if (x < 0) throw invalidParam("sqrt input", "input cannot be negative value");
	return Math.sqrt(x);
});
define("sqrt(decimal) -> decimal", (d: Decimal) => d.sqrt());
define("cbrt(float8) -> float8", (x: number) => Math.cbrt(x), { safe: true });
define("sign(float8) -> float8", (x: number) => (x > 0 ? 1 : x < 0 ? -1 : 0), { safe: true });
define("sign(decimal) -> decimal", (d: Decimal) => (Number.isNaN(d.signum()) || d.special === 1 ? d : new Decimal(BigInt(d.signum()), 0)), {
	safe: true,
});
define("scale(decimal) -> int4", (d: Decimal) => (d.isFinite() ? d.scale : null), { safe: true });
define("min_scale(decimal) -> int4", (d: Decimal) => (d.isFinite() ? d.normalize().scale : null), { safe: true });
define("trim_scale(decimal) -> decimal", (d: Decimal) => d.normalize(), { safe: true });

const RAD = 180 / Math.PI;
/** Trigonometry in degrees is exact at the multiples of 30 and 45 degrees people check. */
const sind = (x: number): number => {
	let r = x % 360;
	if (r < 0) r += 360;
	if (r > 180) return -sind(r - 180);
	if (r > 90) r = 180 - r;
	if (r === 0) return 0;
	if (r === 30) return 0.5;
	if (r === 90) return 1;
	return r <= 30 ? (Math.sin(r / RAD) / Math.sin(30 / RAD)) * 0.5 : cosQuarter(90 - r);
};
const cosQuarter = (r: number): number =>
	r <= 60 ? 1 - ((1 - Math.cos(r / RAD)) / (1 - Math.cos(60 / RAD))) * 0.5 : (Math.sin((90 - r) / RAD) / Math.sin(30 / RAD)) * 0.5;
const cosd = (x: number): number => {
	let r = Math.abs(x % 360);
	if (r > 180) r = 360 - r;
	return r > 90 ? noZero(-cosQuarter(180 - r)) : cosQuarter(r);
};
const TAN45 = sind(45) / cosd(45);
const tand = (x: number): number => {
	let r = x % 360;
	let sign = 1;
	if (r < 0) {
		r = -r;
		sign = -1;
	}
	if (r > 180) {
		r = 360 - r;
		sign = -sign;
	}
	if (r > 90) {
		r = 180 - r;
		sign = -sign;
	}
	return noZero((sign * (sind(r) / cosd(r))) / TAN45);
};
const cotd = (x: number): number => {
	if (x === 0) return 1 / x;
	let r = x % 360;
	let sign = 1;
	if (r < 0) {
		r = -r;
		sign = -1;
	}
	if (r > 180) {
		r = 360 - r;
		sign = -sign;
	}
	if (r > 90) {
		r = 180 - r;
		sign = -sign;
	}
	return noZero((sign * (cosd(r) / sind(r))) / (cosd(45) / sind(45)));
};
const ASIN_HALF = Math.asin(0.5);
const ACOS_HALF = Math.acos(0.5);
const ATAN_ONE = Math.atan(1);
const asindQ = (x: number) => (x <= 0.5 ? (Math.asin(x) / ASIN_HALF) * 30 : 90 - (Math.acos(x) / ACOS_HALF) * 60);
const acosdQ = (x: number) => (x <= 0.5 ? 90 - (Math.asin(x) / ASIN_HALF) * 30 : (Math.acos(x) / ACOS_HALF) * 60);

const FLOAT_FUNCTIONS: Record<string, (x: number) => number> = {
	sin: Math.sin,
	cos: Math.cos,
	tan: Math.tan,
	cot: (x) => 1 / Math.tan(x),
	asin: Math.asin,
	acos: Math.acos,
	atan: Math.atan,
	sinh: Math.sinh,
	cosh: Math.cosh,
	tanh: Math.tanh,
	coth: (x) => (Number.isFinite(x) ? 1 / Math.tanh(x) : Math.sign(x)),
	asinh: Math.asinh,
	acosh: Math.acosh,
	atanh: Math.atanh,
	sind,
	cosd,
	tand,
	cotd,
	asind: (x) => (Math.abs(x) > 1 ? Number.NaN : x < 0 ? -asindQ(-x) : asindQ(x)),
	acosd: (x) => (Math.abs(x) > 1 ? Number.NaN : x < 0 ? 180 - acosdQ(-x) : acosdQ(x)),
	atand: (x) => (Math.atan(x) / ATAN_ONE) * 45,
	degrees: (x) => x * RAD,
	radians: (x) => x / RAD,
};
for (const [name, f] of Object.entries(FLOAT_FUNCTIONS)) define(`${name}(float8) -> float8`, f, { safe: true });
define("atan2(float8, float8) -> float8", Math.atan2, { safe: true });
define("atan2d(float8, float8) -> float8", (y: number, x: number) => (Math.atan2(y, x) / ATAN_ONE) * 45, { safe: true });
define("pi() -> float8", () => Math.PI, { safe: true });
define("random() -> float8", () => Math.random(), { volatile: true, safe: true });

const LANCZOS = [
	0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059, 12.507343278686905,
	-0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
];
function lnGamma(x: number): number {
	if (x < 0.5) return Math.log(Math.PI / Math.abs(Math.sin(Math.PI * x))) - lnGamma(1 - x);
	const y = x - 1;
	let a = LANCZOS[0]!;
	const t = y + 7.5;
	for (let i = 1; i < 9; i++) a += LANCZOS[i]! / (y + i);
	return 0.5 * Math.log(2 * Math.PI) + (y + 0.5) * Math.log(t) - t + Math.log(a);
}
function gamma(x: number): number {
	if (Number.isInteger(x) && x > 0 && x <= 171) {
		let r = 1;
		for (let i = 2; i < x; i++) r *= i;
		return r;
	}
	if (x < 0.5) return Math.PI / (Math.sin(Math.PI * x) * gamma(1 - x));
	return Math.exp(lnGamma(x));
}
define("gamma(float8) -> float8", (x: number) => {
	if (Number.isNaN(x) || x === Infinity) return x;
	const r = x === -Infinity || (x <= 0 && Number.isInteger(x)) ? Infinity : gamma(x);
	if (!Number.isFinite(r)) throw overflow();
	if (r === 0) throw underflow();
	return r;
});
define("lgamma(float8) -> float8", (x: number) => {
	if (!Number.isFinite(x)) return Number.isNaN(x) ? x : Infinity;
	if (x <= 0 && Number.isInteger(x)) throw overflow();
	const y = x === 1 || x === 2 ? 0 : lnGamma(x);
	if (!Number.isFinite(y)) throw overflow();
	return y;
});
