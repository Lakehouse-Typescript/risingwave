import { invalidParam, outOfRange } from "../../errors.ts";
import { DataType } from "../../types/data-type.ts";
import { define } from "../registry.ts";

type Vec = readonly number[];

const sameSize = (name: string, a: Vec, b: Vec): void => {
	if (a.length !== b.length) throw invalidParam(name, `different vector dimensions ${a.length} and ${b.length}`);
};
const fold = (a: Vec, b: Vec, f: (x: number, y: number) => number): number => {
	let s = 0;
	for (let i = 0; i < a.length; i++) s += f(a[i]!, b[i]!);
	return s;
};
export const l2 = (a: Vec, b: Vec): number => Math.sqrt(fold(a, b, (x, y) => (x - y) ** 2));
export const l1 = (a: Vec, b: Vec): number => fold(a, b, (x, y) => Math.abs(x - y));
export const dot = (a: Vec, b: Vec): number => fold(a, b, (x, y) => x * y);
export const cosine = (a: Vec, b: Vec): number => {
	const d = dot(a, b) / Math.sqrt(dot(a, a) * dot(b, b));
	return 1 - Math.max(-1, Math.min(1, d));
};
const norm = (a: Vec): number => Math.sqrt(dot(a, a));

for (const [name, f] of [
	["l2_distance", l2],
	["l1_distance", l1],
	["inner_product", dot],
	["cosine_distance", cosine],
] as const) {
	define(`${name}(vector, vector) -> float8`, (a: Vec, b: Vec) => {
		sameSize(name, a, b);
		return f(a, b);
	});
}

const first = (t: readonly DataType[]): DataType => t[0]!;
const single = (x: number): number => {
	const f = Math.fround(x);
	if (!Number.isFinite(f)) throw outOfRange();
	return f;
};
for (const [name, f] of [
	["add", (x: number, y: number) => single(x + y)],
	["subtract", (x: number, y: number) => single(x - y)],
	[
		"multiply",
		(x: number, y: number) => {
			const v = single(x * y);
			if (v === 0 && x !== 0 && y !== 0) throw outOfRange();
			return v;
		},
	],
] as const) {
	define(
		`${name}(vector, vector) -> vector`,
		(a: Vec, b: Vec) => {
			sameSize(`vector_${name}`, a, b);
			return a.map((x, i) => f(x, b[i]!));
		},
		{ ret: first },
	);
}
define("vec_concat(vector, vector) -> vector", (a: Vec, b: Vec) => [...a, ...b], {
	safe: true,
	ret: ([a, b]) => DataType.vector(a!.dimension! + b!.dimension!),
});
define("vector_norm(vector) -> float8", norm, { safe: true });
define(
	"l2_normalize(vector) -> vector",
	(a: Vec) => {
		const n = norm(a);
		return n === 0 ? a : a.map((x) => Math.fround(x / n));
	},
	{ safe: true, ret: first },
);
define("subvector(vector, int4, int4) -> vector", (a: Vec, start: number, count: number) => a.slice(start - 1, start - 1 + count), {
	ret: first,
});
