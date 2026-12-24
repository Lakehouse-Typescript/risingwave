import type { MaterializedViewObject, SubscriptionObject, TableObject } from "../catalog/objects.ts";
import { RisingWaveError, SqlState } from "../errors.ts";
import type { Name } from "../sql/ast.ts";
import { ChangeStore } from "../stream/change-store.ts";
import { DELETE, INSERT, type Op, UPDATE_DELETE, UPDATE_INSERT } from "../stream/chunk.ts";
import { DataType } from "../types/data-type.ts";
import type { Row } from "../types/value.ts";
import type { Database } from "./database.ts";
import type { Definition } from "./definitions.ts";
import type { CursorReader, ResultColumn, Session } from "./session.ts";

const OP_NAMES: Record<Op, string> = {
	[INSERT]: "Insert",
	[DELETE]: "Delete",
	[UPDATE_INSERT]: "UpdateInsert",
	[UPDATE_DELETE]: "UpdateDelete",
};

export type Since = { readonly kind: "now" | "begin" | "full" } | { readonly kind: "at"; readonly ms: number };

/** Follows the changes of tables and materialized views. */
export class Subscriptions {
	private readonly db: Database;
	private readonly stores = new Map<number, ChangeStore>();

	constructor(db: Database) {
		this.db = db;
	}

	/** The job that keeps the changes for a subscription. */
	define(s: SubscriptionObject): Definition {
		const { cluster } = this.db;
		const relation = cluster.catalog.object<TableObject | MaterializedViewObject>(s.relation);
		const store = new ChangeStore(
			relation.columns.map((c) => c.type),
			s.retentionSeconds,
			cluster.streamContext("UTC", s.name),
		);
		this.stores.set(s.id, store);
		return { operators: [store], inputs: [{ relation: s.relation, target: store, first: false, skipSnapshot: true }], feeds: [] };
	}

	forget(id: number): void {
		this.stores.delete(id);
	}

	open(session: Session, name: Name, since: Since = { kind: "now" }): CursorReader {
		const { cluster } = this.db;
		const s = cluster.catalog.relation("subscription", name, session);
		const relation = cluster.catalog.object<TableObject | MaterializedViewObject>(s.relation);
		const store = this.stores.get(s.id)!;
		if (cluster.pending) cluster.advance();
		const shown = relation.columns.flatMap((c, i) => (c.hidden ? [] : [i]));
		let next = since.kind === "begin" ? store.begin : since.kind === "at" ? store.since(since.ms) : store.end;
		if (since.kind === "at" && !Number.isSafeInteger(since.ms))
			throw new RisingWaveError(SqlState.InvalidParameterValue, `${since.ms} is not a time in milliseconds`);
		if (since.kind === "at" && since.ms < Date.now() - s.retentionSeconds * 1000) {
			throw new RisingWaveError(SqlState.InvalidParameterValue, "SINCE is too early", {
				detail: "The subscription does not keep changes from that time any more.",
			});
		}
		let snapshot: Iterator<Row> | null = since.kind === "full" ? cluster.materialized(relation.id).committed.rows() : null;
		const stop = new AbortController();
		const columns: ResultColumn[] = [
			...shown.map((i) => relation.columns[i]!),
			{ name: "op", type: DataType.varchar },
			{ name: "rw_timestamp", type: DataType.int8 },
		];
		const take = (count: number): Row[] => {
			const out: Row[] = [];
			while (snapshot !== null && out.length < count) {
				const row = snapshot.next();
				if (row.done) snapshot = null;
				else out.push([...shown.map((i) => row.value[i]!), "Insert", null]);
			}
			const changes = store.read(next, count - out.length);
			if (changes === undefined)
				throw new RisingWaveError(SqlState.InvalidCursorName, "the cursor has fallen behind what the subscription keeps", {
					hint: "Declare the cursor again.",
				});
			next += changes.length;
			for (const c of changes) out.push([...shown.map((i) => c.row[i]!), OP_NAMES[c.op], BigInt(c.time)]);
			return out;
		};
		return {
			kind: "subscription",
			columns,
			fetch: async (count, timeoutMs) => {
				const until = performance.now() + timeoutMs;
				for (;;) {
					const rows = take(count);
					const left = until - performance.now();
					if (rows.length > 0 || left <= 0 || stop.signal.aborted) return rows;
					await store.wait(AbortSignal.any([stop.signal, AbortSignal.timeout(Math.min(left, 2 ** 31 - 1))]));
				}
			},
			close: () => stop.abort(),
		};
	}
}
