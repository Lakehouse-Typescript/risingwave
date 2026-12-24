import { RisingWaveError, SqlState } from "../errors.ts";
import type { Chunk } from "../stream/chunk.ts";
import type { Ingest } from "../stream/ingest.ts";
import type { Materialize } from "../stream/materialize.ts";
import { Operator } from "../stream/operator.ts";
import type { StateLog } from "../stream/state.ts";
import type { Value } from "../types/value.ts";

interface Epoch {
	readonly chunks: Chunk[];
	readonly marks: [column: number, value: Value][];
}

const emptyEpoch = (): Epoch => ({ chunks: [], marks: [] });

/**
 * The connection from a relation to a job that reads it. While the job is still loading
 * what was there before, the changes that come in are kept to be replayed.
 */
export class Tap extends Operator {
	private readonly job: Job;
	private readonly target: Operator;
	/** Changes of the epochs that are complete, followed by those of the current one. */
	private kept: Epoch[] | null = [emptyEpoch()];
	rows = 0;

	constructor(job: Job, target: Operator) {
		super("StreamTap");
		this.job = job;
		this.target = target;
	}

	push(chunk: Chunk): void {
		if (this.kept !== null) {
			this.kept.at(-1)!.chunks.push(chunk);
			return;
		}
		this.rows += chunk.rows.length;
		this.job.guard(() => this.target.push(chunk, 0));
	}

	override watermark(column: number, value: Value): void {
		if (this.kept !== null) this.kept.at(-1)!.marks.push([column, value]);
		else this.job.guard(() => this.target.watermark(column, value, 0));
	}

	/** Ends an epoch. */
	override barrier(): void {
		this.kept?.push(emptyEpoch());
	}

	get behind(): number {
		return this.kept === null ? 0 : this.kept.length - 1;
	}

	/** Passes on the oldest epoch that is complete. */
	replay(): void {
		const epoch = this.kept!.shift()!;
		for (const chunk of epoch.chunks) this.target.push(chunk, 0);
		for (const [column, value] of epoch.marks) this.target.watermark(column, value, 0);
	}

	/** From now on changes go straight through. */
	open(): void {
		const rest = this.kept;
		this.kept = null;
		for (const epoch of rest ?? []) {
			for (const chunk of epoch.chunks) this.push(chunk);
			for (const [column, value] of epoch.marks) this.watermark(column, value);
		}
	}
}

/** Where a job gets rows from. */
export interface JobInput {
	readonly relation: number;
	readonly target: Operator;
	/** Has to be loaded before the others. */
	readonly first: boolean;
	/** Only follows what changes from now on. */
	readonly skipSnapshot?: boolean;
}

export interface JobParts {
	/** Each operator after those it reads from. */
	readonly operators: readonly Operator[];
	readonly inputs: readonly JobInput[];
	readonly materialize?: Materialize;
	readonly ingest?: Ingest;
	/** Table that the job writes to. */
	readonly into?: number;
}

/** The operators that keep one table, materialized view, index or sink up to date. */
export class Job {
	readonly id: number;
	readonly name: string;
	readonly operators: readonly Operator[];
	readonly inputs: readonly JobInput[];
	readonly materialize: Materialize | null;
	readonly ingest: Ingest | null;
	readonly into: number | null;
	readonly states: readonly StateLog[];
	/** True when results can change without new input, because of `now()`. */
	readonly timed: boolean;
	taps: Tap[] = [];
	/** Set when an operator failed. The job stands still from then on. */
	error: Error | null = null;
	private readonly onError: (job: Job, error: Error) => void;

	constructor(id: number, name: string, parts: JobParts, onError: (job: Job, error: Error) => void) {
		this.id = id;
		this.name = name;
		this.operators = parts.operators;
		this.inputs = parts.inputs;
		this.materialize = parts.materialize ?? null;
		this.ingest = parts.ingest ?? null;
		this.into = parts.into ?? null;
		this.states = parts.operators.flatMap((o) => o.states);
		this.timed = parts.operators.some((o) => o.name === "StreamNow") || parts.materialize?.timed === true;
		this.onError = onError;
	}

	/** Names the states by the operator they belong to and what they hold. */
	stateNames(): string[] {
		const seen = new Map<string, number>();
		return this.operators.flatMap((op) =>
			op.states.map((s) => {
				const text = `${op.name}(${s.types.join(", ")})[${s.key.join(",")}]`;
				const n = seen.get(text) ?? 0;
				seen.set(text, n + 1);
				return n === 0 ? text : `${text}#${n}`;
			}),
		);
	}

	/** Runs something of the job. An error stops only this job, not the ones it reads from. */
	guard(f: () => void): void {
		if (this.error !== null) return;
		try {
			f();
		} catch (error) {
			this.error = error instanceof Error ? error : new Error(String(error));
			this.onError(this, this.error);
		}
	}

	barrier(): void {
		this.guard(() => {
			for (const op of this.operators) op.barrier();
		});
	}

	check(): void {
		if (this.error === null) return;
		throw new RisingWaveError(SqlState.Internal, `${this.name} has stopped after an error: ${this.error.message}`, { cause: this.error });
	}
}
