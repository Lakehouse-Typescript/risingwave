import type { Evaluator } from "../expr/expr.ts";
import type { Row, Value } from "../types/value.ts";
import { Chunk, type Op } from "./chunk.ts";
import { Operator } from "./operator.ts";

export interface IngestOptions {
	/** Key columns and the source columns used to compute them. */
	readonly keyInputs: ReadonlySet<number>;
	/** Column that gets a generated id when it is NULL. */
	readonly rowId: number | null;
	readonly nextId: () => bigint;
	readonly generated: readonly { readonly column: number; readonly value: Evaluator; readonly keyValue?: Evaluator }[];
	readonly notNull: readonly number[];
	/** Told about rows of a connector that are left out. */
	readonly onReject: (column: number) => void;
}

/** Where rows come in from statements, connectors and sinks. */
export class Ingest extends Operator {
	private readonly options: IngestOptions;

	constructor(options: IngestOptions) {
		super("StreamDml");
		this.options = options;
	}

	get keyInputs(): ReadonlySet<number> {
		return this.options.keyInputs;
	}

	/** Fills in the row id and the generated columns. */
	complete(row: Row, strictKey = false): Row {
		const { rowId, nextId, generated } = this.options;
		if (generated.length === 0 && (rowId === null || row[rowId] !== null)) return row;
		const out = row.slice();
		if (rowId !== null && out[rowId] === null) out[rowId] = nextId();
		for (const g of generated) out[g.column] = strictKey && g.keyValue ? g.keyValue(row) : g.value(row);
		return out;
	}

	/** Takes changes whose rows are complete. */
	push(chunk: Chunk): void {
		this.emit(chunk);
	}

	/** Check the replacement before a connector retracts the row it replaces. */
	accept(input: Row, strictKey = false): Row | null {
		const { notNull, onReject } = this.options;
		const row = this.complete(input, strictKey);
		const missing = notNull.find((c) => row[c] === null);
		if (missing === undefined) return row;
		onReject(missing);
		return null;
	}

	/** Takes changes from outside, which lack what the table computes. */
	receive(chunk: Chunk): void {
		const rows: Row[] = [];
		const ops: Op[] | null = chunk.ops === null ? null : [];
		for (let i = 0; i < chunk.rows.length; i++) {
			const op = chunk.op(i);
			const row = op > 0 ? this.accept(chunk.rows[i]!) : chunk.rows[i]!;
			if (row === null) continue;
			rows.push(row);
			ops?.push(op);
		}
		if (rows.length > 0) this.emit(new Chunk(rows, ops));
	}

	override watermark(column: number, value: Value): void {
		this.emitWatermark(column, value);
	}
}

/** Passes the changes of a query on to a table, with its columns in the places the table has them. */
export class IntoTable extends Operator {
	private readonly target: (chunk: Chunk) => void;
	private readonly map: (row: Row) => Row;

	constructor(map: (row: Row) => Row, target: (chunk: Chunk) => void) {
		super("StreamSinkInto");
		this.map = map;
		this.target = target;
	}

	push(chunk: Chunk): void {
		this.target(chunk.map(this.map));
	}
}
