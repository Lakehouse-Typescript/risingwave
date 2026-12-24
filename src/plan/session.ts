import type { Catalog, NameContext } from "../catalog/catalog.ts";
import type { FunctionObject } from "../catalog/objects.ts";
import type { ScalarFunction } from "../expr/registry.ts";

/** What binding a statement needs to know about the session it runs in. */
export interface BindSession extends NameContext {
	readonly catalog: Catalog;
	readonly timeZone: string;
	readonly processId: number;
	readonly startedAt: bigint;
	/** A UUID that a database keeps. */
	readonly clusterId: string;
	/** True while the rows of a new view or index are being computed. */
	isBeingMade(id: number): boolean;
	/** About how many bytes the rows of a relation take. */
	relationSize(id: number): bigint;
	setting(name: string): string;
	setSetting(name: string, value: string): string;
	/** Builds the body of a function written in another language than SQL. */
	externalFunction(f: FunctionObject): ScalarFunction;
	externalTableFunction(f: FunctionObject): import("../expr/table-functions.ts").TableFunction;
	externalAggregate(f: FunctionObject): import("../expr/aggregates.ts").Aggregate;
	/** Functions that the statement calls, directly or inside others, and connections and secrets that it names. */
	readonly usedObjects: Set<number>;
	/** Pauses the statement, for `pg_sleep`. */
	sleep(seconds: number): void;
	cancel(processId: number): boolean;
	/** Set when a plan holds something that counts for one run only, and so cannot be used again. */
	onlyOnce: boolean;
}
