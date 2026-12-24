import { functionNames, functionsNamed, type SigType } from "../../src/expr/registry.ts";
import type { Random } from "./generator.ts";

/** Values worth trying, by type. */
const VALUES: Record<string, readonly string[]> = {
	boolean: ["true", "false"],
	int2: ["0", "1", "-1", "2", "7", "100", "32767", "-32768"],
	int4: ["0", "1", "-1", "2", "3", "5", "10", "-7", "12345", "2147483647", "-2147483648"],
	int8: ["0", "1", "-1", "5", "64", "1000000007", "9223372036854775807", "-9223372036854775808", "1700000000000"],
	int256: ["0", "1", "-1", "12", "115792089237316195423570985008687907853", "-99999999999999999999999"],
	numeric: [
		"0",
		"1",
		"-1",
		"1.5",
		"-2.5",
		"0.5",
		"0.1",
		"123.456",
		"1.10",
		"100",
		"79228162514264337593543950335",
		"0.0000000000000000000000000001",
		"NaN",
		"Infinity",
		"-Infinity",
		"-0.05",
		"12345.6789",
	],
	float4: ["0", "-0", "1", "1.5", "-2.5", "0.1", "NaN", "inf", "-inf", "3.4e38", "1e-10", "16777217", "0.5"],
	float8: [
		"0",
		"-0",
		"1",
		"1.5",
		"-2.5",
		"0.1",
		"NaN",
		"inf",
		"-inf",
		"1e300",
		"1e-300",
		"123456789.125",
		"0.5",
		"1e15",
		"1e16",
		"123456.789",
	],
	varchar: [
		"",
		"a",
		"abc",
		"Hello World",
		"  x ",
		"é",
		"日本語",
		"😀b",
		"%",
		"_",
		"\\",
		"-",
		"a-b",
		"123",
		"1.5",
		"true",
		"2024-01-15",
		"a,b,c",
		"{1,2}",
		'[1, "a"]',
		"NaN",
		"NULL",
		"x\ty\nz",
		"It's",
		"aXbXc",
		"ABC def",
		".*",
		"[a-c]+",
		"(a)(b)?",
		"\\d+",
		"UTC",
		"US/Pacific",
		"YYYY-MM-DD HH24:MI:SS",
		"hex",
		"base64",
		"12:30:00",
		"1 day",
		"0x1F",
		"deadbeef",
		"$.a",
		"$[*]",
		"month",
	],
	bytea: ["\\x", "\\x00", "\\xdeadbeef", "\\x616263", "\\xff", "\\x00000001", "\\xc3a9"],
	date: ["1970-01-01", "2024-02-29", "1999-12-31", "0001-01-01", "9999-12-31", "2000-01-01", "2023-07-04"],
	time: ["00:00:00", "23:59:59.999999", "12:34:56.789", "01:02:03"],
	timestamp: [
		"1970-01-01 00:00:00",
		"1969-12-31 23:59:59.999999",
		"2024-02-29 12:34:56.123456",
		"2023-07-04 05:06:07",
		"0001-01-01 00:00:00",
		"9999-12-31 23:59:59",
	],
	timestamptz: [
		"1970-01-01 00:00:00Z",
		"1969-12-31 23:59:59.999999Z",
		"2024-02-29 12:34:56.123456+00:00",
		"2024-07-01 23:30:00-07:00",
		"0001-01-01 00:00:00Z",
		"2024-03-10 10:00:00Z",
	],
	interval: [
		"0 seconds",
		"1 month",
		"-1 month",
		"1 day",
		"25 hours",
		"1 year 2 months 3 days 04:05:06.789",
		"-1 day +01:00:00",
		"00:00:00.000001",
		"12 months",
		"36:00:00",
		"-00:30:00",
		"10 seconds",
	],
	jsonb: [
		"null",
		"true",
		"1",
		"-1.50",
		'"a"',
		"[]",
		"{}",
		"[1,2,3]",
		'[1,"a",null,{"b":2}]',
		'{"a":1}',
		'{"a":{"b":[1,2]},"c":null}',
		'{"b":1,"a":"x"}',
		"1e2",
		"12345678901234567890",
		"[[1,2],[3]]",
		'[{"a":1},{"a":2}]',
	],
	vector: ["[1,2,3]", "[0,0,0]", "[-1.5,2,0.5]"],
};
const SCALARS = Object.keys(VALUES).filter((k) => k !== "vector");
const ELEMENTS = ["int4", "varchar", "numeric", "float8", "int8", "date"];
const INFIX: Record<string, string> = {
	add: "+",
	subtract: "-",
	multiply: "*",
	divide: "/",
	modulus: "%",
	bitwise_and: "&",
	bitwise_or: "|",
	bitwise_xor: "#",
	bitwise_shift_left: "<<",
	bitwise_shift_right: ">>",
	equal: "=",
	not_equal: "<>",
	less_than: "<",
	less_than_or_equal: "<=",
	greater_than: ">",
	greater_than_or_equal: ">=",
	is_distinct_from: "is distinct from",
	is_not_distinct_from: "is not distinct from",
	concat_op: "||",
	bytea_concat_op: "||",
	like: "like",
	ilike: "ilike",
	array_contains: "@>",
	array_contained: "<@",
	array_overlaps: "&&",
	jsonb_access: "->",
	jsonb_access_str: "->>",
	jsonb_concat: "||",
	jsonb_contains: "@>",
	jsonb_contained: "<@",
	jsonb_exists: "?",
	jsonb_exists_any: "?|",
	jsonb_exists_all: "?&",
	jsonb_delete_path: "#-",
	l2_distance: "<->",
	l1_distance: "<+>",
	inner_product: "<#>",
}; // prettier-ignore
const PREFIX: Record<string, string> = { neg: "-", bitwise_not: "~" };
const FIELDS = [
	"year",
	"month",
	"day",
	"hour",
	"minute",
	"second",
	"dow",
	"isodow",
	"doy",
	"week",
	"quarter",
	"epoch",
	"millisecond",
	"microsecond",
	"century",
	"decade",
	"millennium",
	"isoyear",
	"julian",
];
/** Functions with a syntax of their own, that cannot be repeated, or that only the engine itself calls, and coth(), which is NaN in RisingWave for 0 and for large numbers. */
const SKIPPED =
	/^(row|case|in|and|or|not|check_not_null|pgwire_.*|random|gen_random_uuid|clock_timestamp|jsonb_from_.*|field|array|array_transform|array_range_access|map_filter|map_access|map_from_key_values|grouping|.*variant.*|jsonb_populate_.*|jsonb_to_record|round_digit|similar_to_escape|tumble_start|is_json|rw_vnode|inet_aton|encrypt|decrypt|date_bin|timezone|vector_norm|vec_concat|regexp_eq|position|overlay|jsonb_extract_path.*|is_(not_)?(true|false|unknown)|jsonb_(object_field|array_element)(_text)?|sec_to_timestamptz|cosine_distance|l2_normalize|coth)$/;
/** With large numbers these take gigabytes. */
const GROWS = /^(repeat|lpad|rpad)$/;

const quote = (s: string) => `'${s.replaceAll("'", "''")}'`;

/** Calls of every function with random arguments, and casts between all pairs of types. */
export function functionCalls(random: Random, each: number, only: RegExp | null = null): string[] {
	const typeName = (kind: string) => (kind === "int256" ? "rw_int256" : kind === "vector" ? "vector(3)" : kind);
	const literal = (kind: string, small = false): string => {
		if (random.chance(0.06)) return `null::${typeName(kind)}`;
		const values = VALUES[kind]!;
		return `${quote(random.pick(small && kind === "int4" ? values.filter((v) => v.length < 3) : values))}::${typeName(kind)}`;
	};
	const list = (kind: string) => {
		const items = random.times(random.below(5), () => literal(kind));
		return items.length === 0 ? `array[]::${typeName(kind)}[]` : `array[${items.join(",")}]`;
	};
	const argument = (type: SigType, any: string | null, small: boolean): string | null => {
		if (type === "any") return literal(any ?? random.pick(SCALARS));
		if (type === "anyarray") return list(any ?? random.pick(ELEMENTS));
		if (type === "anymap") return random.pick(["map{}::map(varchar,int4)", "map{'a':1}", "map{'b':1,'a':2}"]);
		if (type === "struct") return `row(${literal(random.pick(SCALARS))},${literal(random.pick(SCALARS))})`;
		if (typeof type === "string") return literal(type);
		if (type.kind === "list") return type.elem!.kind === "list" ? `array[${list("int4")}]` : list(type.elem!.kind);
		return type.kind in VALUES ? literal(type.kind, small) : null;
	};
	const calls: string[] = [];
	for (const name of functionNames()) {
		if (SKIPPED.test(name) || only?.test(name) === false) continue;
		for (const { params, variadic } of functionsNamed(name)) {
			for (let i = 0; i < each; i++) {
				const same = params.filter((p) => typeof p === "string").length > 1 ? random.pick(ELEMENTS) : null;
				const all = params.map((p) => argument(p, same, GROWS.test(name)));
				if (variadic) all.push(...random.times(random.below(3), () => argument(params.at(-1) ?? "any", same, false)));
				if (all.includes(null)) continue;
				const args = all as string[];
				if (name in INFIX) calls.push(`(${args[0]}) ${INFIX[name]} (${args[1]})`);
				else if (name in PREFIX) calls.push(`${PREFIX[name]}(${args[0]})`);
				else if (name === "extract") calls.push(`extract(${random.pick(FIELDS)} from ${args[1]})`);
				else if (name === "date_part" || name === "date_trunc")
					calls.push(`${name}('${random.pick(FIELDS)}', ${args.slice(1).join(", ")})`);
				else if (name === "is_null" || name === "is_not_null") calls.push(`(${args[0]}) ${name.replaceAll("_", " ")}`);
				else if (name === "array_access") calls.push(`(${args[0]})[${args[1]}]`);
				else if (/^(greatest|least|coalesce|nullif)$/.test(name)) {
					const kind = random.pick(SCALARS.filter((k) => k !== "jsonb"));
					calls.push(`${name}(${literal(kind)}, ${literal(kind)})`);
				} else calls.push(`${name}(${args.join(", ")})`);
			}
		}
	}
	if (only?.test("cast") !== false)
		for (const from of SCALARS) for (const to of SCALARS) calls.push(...random.times(each, () => `(${literal(from)})::${typeName(to)}`));
	return calls;
}
