import type { ColumnInfo } from "../catalog/objects.ts";
import { bindError, notSupported } from "../errors.ts";
import type { BoundExpr } from "../expr/expr.ts";
import { optimize } from "../plan/optimize.ts";
import { inputsOfPlan, type Plan } from "../plan/plan.ts";
import { Binder } from "../plan/query.ts";
import type { CreateSink, Statement } from "../sql/ast.ts";
import type { Operator } from "../stream/operator.ts";
import { DataType } from "../types/data-type.ts";
import { opsOf, type Row, type SortKey } from "../types/value.ts";
import { bindDelete, bindInsert, bindUpdate } from "./dml.ts";
import { readAll } from "./renamer.ts";
import { rowsResult, type Session, type StatementResult } from "./session.ts";

const OPERATORS: Record<string, string> = {
	equal: "=",
	not_equal: "<>",
	less_than: "<",
	less_than_or_equal: "<=",
	greater_than: ">",
	greater_than_or_equal: ">=",
	add: "+",
	subtract: "-",
	multiply: "*",
	divide: "/",
	modulus: "%",
	and: "AND",
	or: "OR",
	is_not_distinct_from: "IS NOT DISTINCT FROM",
	is_distinct_from: "IS DISTINCT FROM",
	concat_op: "||",
};

/** Text of an expression over columns with names. */
function exprText(e: BoundExpr, names: readonly string[]): string {
	const show = (x: BoundExpr) => exprText(x, names);
	switch (e.kind) {
		case "literal":
			if (e.value === null) return "NULL";
			return e.type.isNumeric() || e.type.kind === "boolean"
				? opsOf(e.type).toText(e.value, "UTC")
				: `'${opsOf(e.type).toText(e.value, "UTC").replaceAll("'", "''")}'`;
		case "input":
			return names[e.index] ?? `$${e.index}`;
		case "cast":
			return `${show(e.arg)}::${e.type}`;
		case "call": {
			const op = OPERATORS[e.fn.name];
			if (op !== undefined && e.args.length > 1) return `(${e.args.map(show).join(` ${op} `)})`;
			return `${e.fn.name}(${e.args.map(show).join(", ")})`;
		}
		case "now":
			return "now()";
		case "param":
			return `$${e.index}`;
		case "outer":
			return `outer($${e.index})`;
		default:
			return e.kind;
	}
}

const KINDS: Partial<Record<DataType["kind"], string>> = {
	int2: "Int16",
	int4: "Int32",
	int8: "Int64",
	int256: "Int256",
	float4: "Float32",
	float8: "Float64",
	numeric: "Decimal",
	unknown: "Varchar",
};

/** A literal with its type, such as `1:Int32`. */
function typedText(e: Extract<BoundExpr, { kind: "literal" }>): string {
	const { kind } = e.type;
	return `${e.value === null ? "null" : exprText(e, [])}:${KINDS[kind] ?? kind[0]!.toUpperCase() + kind.slice(1)}`;
}

const sortText = (keys: readonly SortKey[], names: readonly string[]) =>
	keys.map((k) => `${names[k.column]} ${k.desc ? "DESC" : "ASC"}`).join(", ");

function describe(p: Plan): string {
	const input = inputsOfPlan(p)[0]?.schema.map((f) => f.name) ?? [];
	const list = (cs: readonly number[]) => cs.map((c) => input[c]).join(", ");
	switch (p.kind) {
		case "scan": {
			const parts = [`table: ${p.table.name}`, `columns: [${p.schema.map((f) => f.name).join(", ")}]`];
			if (p.range !== undefined) {
				const { equal, low, high } = p.range;
				const key = (i: number) => p.table.columns[p.table.key[i]!.column]!.name;
				const ranges = equal.map((v, i) =>
					v.length === 1 ? `${key(i)} = ${exprText(v[0]!, [])}` : `${key(i)} IN (${v.map((e) => exprText(e, [])).join(", ")})`,
				);
				if (low !== undefined) ranges.push(`${key(equal.length)} ${low.inclusive ? ">=" : ">"} ${exprText(low.value, [])}`);
				if (high !== undefined) ranges.push(`${key(equal.length)} ${high.inclusive ? "<=" : "<"} ${exprText(high.value, [])}`);
				parts.push(`range: [${ranges.join(", ")}]`);
			}
			if (p.reverse) parts.push("reverse");
			return `Scan { ${parts.join(", ")} }`;
		}
		case "sourceScan":
			return `Source { source: ${p.source.name}, columns: [${p.schema.map((f) => f.name).join(", ")}] }`;
		case "systemScan":
			return `Scan { table: ${p.table.schema}.${p.table.name} }`;
		case "values": {
			// A long list says no more than its first rows do.
			const rows = p.rows.slice(0, 20).map((r) => `[${r.map((e) => (e.kind === "literal" ? typedText(e) : exprText(e, []))).join(", ")}]`);
			return `Values { rows: [${rows.join(", ")}${p.rows.length > rows.length ? `, ... ${p.rows.length - rows.length} more` : ""}] }`;
		}
		case "project":
			return `Project { exprs: [${p.exprs.map((e) => exprText(e, input)).join(", ")}] }`;
		case "filter":
			return `Filter { predicate: ${exprText(p.condition, input)} }`;
		case "join":
			return `Join { type: ${p.type}${p.asOf ? ", asof" : ""}${p.temporal ? ", temporal" : ""}, on: ${exprText(
				p.on,
				[...p.left.schema, ...p.right.schema].map((f) => f.name),
			)}${p.lookups === undefined ? "" : `, lookup: ${p.lookups.map((l) => l.scan.table.name).join(" or ")}`} }`;
		case "agg":
			return `Agg { group_key: [${list(p.keys)}], aggs: [${p.aggs.map((a) => `${a.agg.name}(${a.distinct ? "distinct " : ""}${a.args.map((x) => exprText(x, input)).join(", ")})`).join(", ")}] }`;
		case "over":
			return `OverWindow { calls: [${p.calls.map((c) => (typeof c.fn === "string" ? c.fn : c.fn.name)).join(", ")}], partition_by: [${list(p.partitionBy)}], order_by: [${sortText(p.orderBy, input)}] }`;
		case "topN":
			return `TopN { order: [${sortText(p.orderBy, input)}], limit: ${p.limit}, offset: ${p.offset}${p.group.length > 0 ? `, group_key: [${list(p.group)}]` : ""}${p.withTies ? ", with_ties" : ""} }`;
		case "sort":
			return `Sort { order: [${sortText(p.orderBy, input)}] }`;
		case "limit":
			return `Limit { limit: ${p.limit}, offset: ${p.offset} }`;
		case "union":
			return "Union { all: true }";
		case "hop":
			return `HopWindow { time_col: ${input[p.time]}, slide: ${exprText(p.slide, [])}, size: ${exprText(p.size, [])} }`;
		case "projectSet":
			return `ProjectSet { calls: [${p.calls.map((c) => c.fn.name).join(", ")}] }`;
		case "expand":
			return `Expand { column_subsets: [${p.sets.map((s) => `[${list(s)}]`).join(", ")}] }`;
		case "gapFill":
			return `GapFill { time_col: ${input[p.time]}, interval: ${exprText(p.interval, [])} }`;
		case "watermark":
			return `WatermarkFilter { ${input[p.column]}: ${exprText(p.expr, input)} }`;
		case "share":
			return `Share { id: ${p.id} }`;
		default:
			return p.kind[0]!.toUpperCase() + p.kind.slice(1);
	}
}

/** A tree in the style of RisingWave. */
function tree<T>(root: T, label: (x: T) => string, children: (x: T) => readonly T[]): string[] {
	const out: string[] = [];
	const add = (x: T, first: string, rest: string) => {
		out.push(first + label(x));
		const inputs = children(x);
		for (const [i, c] of inputs.entries()) {
			const last = i === inputs.length - 1;
			add(c, `${rest}${last ? "└─" : "├─"}`, `${rest}${last ? "  " : "│ "}`);
		}
	};
	add(root, "", "");
	return out;
}

function streaming(
	top: string,
	columns: readonly ColumnInfo[],
	streamKey: readonly number[],
	key: readonly SortKey[],
	output: Operator,
): string[] {
	const names = columns.map((c) => (c.hidden ? `${c.name}(hidden)` : c.name));
	const head = `${top} { columns: [${names.join(", ")}], stream_key: [${streamKey.map((k) => names[k]).join(", ")}], pk_columns: [${key.map((k) => names[k.column]).join(", ")}] }`;
	const lines = tree<Operator>(
		output,
		(o) => (o.details === "" ? o.name : `${o.name} { ${o.details} }`),
		(o) => o.inputs,
	);
	return [head, ...lines.map((l, i) => (i === 0 ? `└─${l}` : `  ${l}`))];
}

/** What the operators of a running job do. Watches them for a while to find out how fast they are. */
export async function explainJob(session: Session, s: Extract<Statement, { kind: "explainJob" }>): Promise<StatementResult> {
	const o = session.catalog.relation(s.job, s.name, session);
	if (session.db.isBeingMade(o.id)) throw bindError(`the ${o.kind} "${o.name}" is still being created`, "Wait for it with WAIT.");
	const job = session.db.cluster.job(o.id);
	const top = job.operators.at(-1)!;
	const count = (op: Operator) => (op.outputs.length === 0 ? op.inputs.reduce((n, x) => n + x.emitted, 0) : op.emitted);
	const before = new Map(job.operators.map((op) => [op, count(op)]));
	const seconds = Number(s.options.duration_secs ?? 1);
	if (!(seconds >= 0 && seconds <= 3600)) throw bindError("duration_secs must be a number of seconds, up to 3600");
	const started = performance.now();
	if (seconds > 0) {
		session.sleep(seconds);
		await session.wait();
	}
	const passed = (performance.now() - started) / 1000;
	const rows: Row[] = [];
	tree<Operator>(
		top,
		(op) => {
			const total = count(op);
			rows.push([
				op.details === "" ? op.name : `${op.name} { ${op.details} }`,
				BigInt(total),
				seconds === 0 ? 0 : (total - before.get(op)!) / passed,
			]);
			return "";
		},
		(op) => op.inputs,
	).forEach((indent, i) => {
		rows[i]![0] = indent + (rows[i]![0] as string);
	});
	const columns = [
		{ name: "identity", type: DataType.varchar },
		{ name: "output_rows", type: DataType.int8 },
		{ name: "output_rows_per_second", type: DataType.float8 },
	];
	return rowsResult(columns, rows, "EXPLAIN");
}

export async function explain(session: Session, s: Extract<Statement, { kind: "explain" }>): Promise<StatementResult> {
	const { statement, options } = s;
	const format = options.format?.toLowerCase() ?? "text";
	if (!["text", "json", "xml", "yaml", "dot"].includes(format)) throw bindError(`unknown format "${format}" for EXPLAIN`);
	if ((options.trace === "true" || options.distsql === "true") && format !== "text") {
		throw notSupported("EXPLAIN (TRACE, JSON FORMAT)", "Only EXPLAIN (LOGICAL | PHYSICAL, JSON FORMAT) is supported.");
	}
	if (format !== "text") throw notSupported(`EXPLAIN with the format ${format}`);
	const result = (lines: readonly string[]) =>
		rowsResult(
			[{ name: "QUERY PLAN", type: DataType.varchar }],
			lines.map((l) => [l]),
			"EXPLAIN",
		);
	const batch = (plan: Plan) => tree(session.access(plan), (p) => `Batch${describe(p)}`, inputsOfPlan);
	switch (statement.kind) {
		case "query": {
			const { plan } = session.bindQuery(statement.query);
			if (!s.analyze) return result(batch(plan));
			const started = performance.now();
			const rows = await session.collect(plan);
			return result([...batch(plan), `rows: ${rows.length}, time: ${(performance.now() - started).toFixed(1)}ms`]);
		}
		case "insert":
		case "update":
		case "delete": {
			const binder = new Binder(session);
			const dml =
				statement.kind === "insert"
					? bindInsert(session, binder, statement)
					: statement.kind === "update"
						? bindUpdate(session, binder, statement)
						: bindDelete(session, binder, statement);
			return result([
				`Batch${dml.kind[0]!.toUpperCase()}${dml.kind.slice(1)} { table: ${dml.table.name} }`,
				...batch(optimize(dml.plan)).map((l, i) => (i === 0 ? `└─${l}` : `  ${l}`)),
			]);
		}
		case "createView":
		case "createSink": {
			if (statement.kind === "createView" && !statement.materialized) throw notSupported("EXPLAIN CREATE VIEW");
			const query = statement.query ?? readAll((statement as CreateSink).from!);
			const planned = session.db.definitions.query(session, query, { onClose: statement.emitOnWindowClose, label: "explain" });
			return result(
				streaming(
					statement.kind === "createView" ? "StreamMaterialize" : "StreamSink",
					planned.columns,
					planned.streamKey,
					planned.key,
					planned.output,
				),
			);
		}
		case "createIndex": {
			const table = session.catalog.relation(["table", "materialized view"], statement.table, session);
			const keys = statement.columns.map((c) => c.sql).join(", ");
			return result([
				`StreamMaterialize { index_on: ${table.name}, keys: [${keys}]${statement.include.length > 0 ? `, include: [${statement.include.join(", ")}]` : ""} }`,
				`└─StreamTableScan { table: ${table.name} }`,
			]);
		}
		case "createTable": {
			const names = statement.columns.map((c) => c.name);
			const pk = statement.primaryKey ?? statement.columns.filter((c) => c.primaryKey).map((c) => c.name);
			return result([
				`StreamMaterialize { columns: [${[...names, ...(pk.length === 0 ? ["_row_id(hidden)"] : [])].join(", ")}], pk_columns: [${(pk.length === 0 ? ["_row_id"] : pk).join(", ")}] }`,
				`└─StreamDml { columns: [${names.join(", ")}] }`,
			]);
		}
		default:
			throw notSupported(`EXPLAIN of ${statement.kind}`);
	}
}
