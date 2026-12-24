import { deserialize, serialize } from "node:v8";
import { createContext, Script } from "node:vm";
import type { FunctionObject } from "../catalog/objects.ts";
import { bindError, messageOf, notSupported, RisingWaveError, SqlState } from "../errors.ts";
import type { Accumulator, Aggregate } from "../expr/aggregates.ts";
import type { ScalarFunction } from "../expr/registry.ts";
import type { TableFunction } from "../expr/table-functions.ts";
import type { CreateFunction } from "../sql/ast.ts";
import type { Value } from "../types/value.ts";
import { fromJs, toJs } from "./js-values.ts";
import type { Session } from "./session.ts";

/** Implementation of an aggregate in JavaScript. */
// biome-ignore lint/suspicious/noExplicitAny: the state and the arguments are up to the program
export interface AggregateBody<S = any, A extends unknown[] = any[]> {
	/** The state of an empty group. Plain data that `structuredClone` can copy, so that it can be stored. */
	createState(): S;
	/** Adds a row, and returns the state with it. */
	accumulate(state: S, ...args: A): S;
	/** Takes a row back. Without it, groups that lose rows are computed anew. */
	retract?(state: S, ...args: A): S;
	/** Makes the result of the state. Without it, the state is the result. */
	finish?(state: S): unknown;
}

/** What a function does: a plain function, a generator of rows, or the parts of an aggregate. */
export type FunctionBody = ((...args: never[]) => unknown) | AggregateBody;

export interface FunctionOptions {
	/** Allows `CREATE FUNCTION ... LANGUAGE javascript`. Such code runs with the rights of this process. */
	readonly javascript?: boolean;
}

/** Functions written in JavaScript, from SQL or from the program that embeds the database. */
export class Functions {
	private readonly options: FunctionOptions;
	/** Bodies given by the program, by name. */
	private readonly hosted = new Map<string, FunctionBody>();
	private readonly scalars = new WeakMap<FunctionObject, ScalarFunction>();
	private readonly tables = new WeakMap<FunctionObject, TableFunction>();
	private readonly aggregates = new WeakMap<FunctionObject, Aggregate>();

	constructor(options: FunctionOptions = {}) {
		this.options = options;
	}

	host(name: string, body: FunctionBody): void {
		this.hosted.set(name, body);
	}

	/** Checks a function when it is created. */
	check(session: Session, f: FunctionObject, stmt: CreateFunction): void {
		switch (f.language) {
			case "sql":
				if (f.kind === "aggregate") throw notSupported("an aggregate in SQL");
				session.checkSqlFunction(f);
				return;
			case "javascript":
				if (stmt.with.async !== undefined) throw notSupported("asynchronous functions");
				this.compile(f);
				return;
			case "typescript":
				if (!this.hosted.has(f.body))
					throw new RisingWaveError(SqlState.UndefinedFunction, `the program has not registered a function named "${f.body}"`);
				return;
			default:
				throw notSupported(
					`a function in ${f.language}`,
					"Write it in SQL or JavaScript, or give the program's own function with the option `functions` and use LANGUAGE typescript",
				);
		}
	}

	/** The JavaScript value behind a function. */
	private compile(f: FunctionObject): FunctionBody {
		if (f.language === "typescript") {
			const body = this.hosted.get(f.body);
			if (body === undefined)
				throw new RisingWaveError(SqlState.UndefinedFunction, `the program has not registered a function named "${f.body}"`);
			return body;
		}
		if (this.options.javascript !== true) {
			throw notSupported(
				"LANGUAGE javascript",
				"It lets SQL run any code with the rights of this process. Allow it with the option javascript: true, or --allow-javascript for the server",
			);
		}
		const names = f.args.map((a, i) => (a.name === "" ? `$${i + 1}` : a.name));
		const exported = /^\s*export\s+/m.test(f.body);
		const generator = f.returnsTable !== undefined || /\byield\b/.test(f.body);
		const source =
			f.kind === "aggregate"
				? `(() => { ${f.body.replace(/^\s*export\s+/gm, "")}\n return { createState: create_state, accumulate, ...(typeof retract === "function" ? { retract } : {}), ...(typeof finish === "function" ? { finish } : {}) }; })()`
				: exported
					? `(() => { ${f.body.replace(/^\s*export\s+/gm, "")}\n return ${f.name}; })()`
					: `(function${generator ? "*" : ""} (${names.join(", ")}) { ${f.body}\n })`;
		try {
			return new Script(source, { filename: `${f.name}.js` }).runInContext(createContext({}), { timeout: 1000 }) as FunctionBody;
		} catch (error) {
			throw new RisingWaveError(SqlState.SyntaxError, `cannot compile function ${f.name}: ${messageOf(error)}`, {
				cause: error as Error,
			});
		}
	}

	private callable(f: FunctionObject): (...args: Value[]) => unknown {
		const body = this.compile(f);
		if (typeof body !== "function") throw bindError(`${f.name} is not a function`);
		const convert = f.args.map((a) => toJs(a.type));
		const run = body as (...a: unknown[]) => unknown;
		return (...args) => {
			try {
				const given = args.map((v, i) => (v === null ? null : convert[i]!(v)));
				// A batched function takes and gives a list for each argument.
				return f.batch === true ? (run(...given.map((v) => [v])) as unknown[])[0] : run(...given);
			} catch (error) {
				throw failed(f, error);
			}
		};
	}

	scalar(f: FunctionObject): ScalarFunction {
		let fn = this.scalars.get(f);
		if (fn === undefined) {
			const call = this.callable(f);
			const back = fromJs(f.returns);
			fn = {
				name: f.name,
				params: f.args.map((a) => a.type),
				variadic: false,
				ret: f.returns,
				strict: f.strict,
				fallible: true,
				external: true,
				...(f.volatile ? { volatile: true } : {}),
				impl: (...args: Value[]) => convert(f, back, call(...args)),
			};
			this.scalars.set(f, fn);
		}
		return fn;
	}

	table(f: FunctionObject): TableFunction {
		let fn = this.tables.get(f);
		if (fn === undefined) {
			const call = this.callable(f);
			const back = fromJs(f.returns);
			fn = {
				name: f.name,
				params: f.args.map((a) => a.type),
				ret: f.returns,
				strict: f.strict,
				external: true,
				make: () =>
					function* (...args: Value[]) {
						const rows = call(...args);
						if (rows === null || rows === undefined) return;
						try {
							for (const row of rows as Iterable<unknown>) yield convert(f, back, row);
						} catch (error) {
							throw failed(f, error);
						}
					} as (...args: never[]) => Iterable<Value>,
			};
			this.tables.set(f, fn);
		}
		return fn;
	}

	aggregate(f: FunctionObject): Aggregate {
		let agg = this.aggregates.get(f);
		if (agg === undefined) {
			const body = this.compile(f) as AggregateBody;
			if (typeof body.createState !== "function" || typeof body.accumulate !== "function")
				throw bindError(`aggregate ${f.name} needs createState and accumulate`);
			const args = f.args.map((a) => toJs(a.type));
			const back = fromJs(f.returns);
			agg = {
				name: f.name,
				params: f.args.map((a) => a.type),
				ret: f.returns,
				invertible: body.retract !== undefined,
				compact: false,
				ordered: false,
				create: () => () => new JsAccumulator(f, body, args, back),
			};
			this.aggregates.set(f, agg);
		}
		return agg;
	}
}

function failed(f: FunctionObject, error: unknown): RisingWaveError {
	if (error instanceof RisingWaveError) return error;
	const message = typeof error === "object" && error !== null && "message" in error ? String(error.message) : String(error);
	return new RisingWaveError(SqlState.DataException, `function ${f.name} failed: ${message}`, { cause: error });
}

function convert(f: FunctionObject, back: (v: unknown) => Value, v: unknown): Value {
	try {
		return v === null || v === undefined ? null : back(v);
	} catch (error) {
		throw failed(f, error);
	}
}

class JsAccumulator implements Accumulator {
	private readonly f: FunctionObject;
	private readonly body: AggregateBody;
	private readonly args: readonly ((v: Value) => unknown)[];
	private readonly back: (v: unknown) => Value;
	private state: unknown;

	constructor(f: FunctionObject, body: AggregateBody, args: readonly ((v: Value) => unknown)[], back: (v: unknown) => Value) {
		this.f = f;
		this.body = body;
		this.args = args;
		this.back = back;
		this.state = body.createState();
	}

	private given(a: Value, b: Value): unknown[] {
		return this.args.map((c, i) => {
			const v = i === 0 ? a : b;
			return v === null ? null : c(v);
		});
	}

	/** A body may change its state in place, and then return nothing. */
	private next(f: () => unknown): void {
		try {
			this.state = f() ?? this.state;
		} catch (error) {
			throw failed(this.f, error);
		}
	}

	add(a: Value, b: Value): void {
		if (a === null && this.f.strict) return;
		this.next(() => this.body.accumulate(this.state, ...this.given(a, b)));
	}

	remove(a: Value, b: Value): void {
		if (a === null && this.f.strict) return;
		this.next(() => this.body.retract!(this.state, ...this.given(a, b)));
	}

	value(): Value {
		return convert(this.f, this.back, this.body.finish === undefined ? this.state : this.body.finish(this.state));
	}

	save(): Value[] {
		return [serialize(this.state)];
	}

	load(state: readonly Value[]): void {
		this.state = deserialize(state[0] as Uint8Array);
	}
}
