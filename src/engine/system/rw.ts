import { totalmem } from "node:os";
import type { CatalogObject, SourceObject, TableObject } from "../../catalog/objects.ts";
import { VERSION_TEXT as VERSION } from "../../plan/system-functions.ts";
import type { SqlOption } from "../../sql/ast.ts";
import { WatermarkFilter } from "../../stream/simple.ts";
import { type Json, JsonObject } from "../../types/jsonb.ts";
import type { Value } from "../../types/value.ts";
import { loadedText } from "../cluster.ts";
import type { Job } from "../job.ts";
import type { Session } from "../session.ts";
import { comments, coreCount, everyColumn, schemas } from "./pg.ts";
import { type Fields, isStored, ofKind, relationsOf, rowsOf, schemaId, systemRelations, TABLES_ID, typeName, userId } from "./table.ts";

const acl = (s: Session, o: CatalogObject): string[] => s.catalog.access.list(o.id, o.kind, o.owner);

/** What all kinds of objects have. */
const base = (s: Session, o: CatalogObject): Fields => ({
	id: o.id,
	name: o.name,
	schema_id: schemaId(s, o),
	schema_name: o.schema,
	owner: userId(s, o.owner),
	definition: o.sql,
	acl: acl(s, o),
	initialized_at: o.createdAt,
	created_at: o.createdAt,
	initialized_at_cluster_version: VERSION,
	created_at_cluster_version: VERSION,
});

/** Options of a connector. Those that come from a secret show only its name. */
function props(options: Readonly<Record<string, SqlOption>>): Json {
	const entries = Object.entries(options).map(([name, v]): [string, Json] => {
		const secret = typeof v === "object" && v !== null;
		return [
			name,
			new JsonObject([
				["type", secret ? "secret" : "plaintext"],
				["value", secret ? "******" : String(v)],
			]),
		];
	});
	return new JsonObject(entries);
}

rowsOf("rw_catalog.rw_tables", (s) => ofKind(s, "table").map((o) => ({ ...base(s, o), append_only: o.appendOnly, refreshable: false })));
rowsOf("rw_catalog.rw_materialized_views", (s) => {
	const creating = new Set(s.db.creating().map((c) => c.id));
	return ofKind(s, "materialized view").map((o) => ({
		...base(s, o),
		append_only: o.appendOnly,
		background_ddl: o.background === true,
		status: creating.has(o.id) ? "Creating" : "Created",
	}));
});
rowsOf("rw_catalog.rw_indexes", (s) =>
	ofKind(s, "index").map((o) => {
		const at = o.tableColumns.map((c) => (c === null ? 0 : c + 1));
		const shown = at.filter((_, i) => !o.columns[i]!.hidden);
		return {
			...base(s, o),
			primary_table_id: o.table,
			key_columns: shown.slice(0, o.keyCount),
			include_columns: shown.slice(o.keyCount),
			background_ddl: o.background === true,
		};
	}),
);
rowsOf("rw_catalog.rw_views", function* (s) {
	for (const o of ofKind(s, "view")) yield base(s, o);
	for (const t of systemRelations)
		if (t.view) yield { id: t.id, name: t.name, schema_id: s.catalog.schema(s.database, t.schema).id, owner: 1, definition: "" };
});
rowsOf("rw_catalog.rw_sinks", (s) =>
	ofKind(s, "sink").map((o) => ({
		...base(s, o),
		connector: o.into === undefined ? o.connector.toUpperCase() : "TABLE",
		sink_type: `SINK_TYPE_${o.options.force_append_only === "true" ? "FORCE_APPEND_ONLY" : o.options.type === "append-only" ? "APPEND_ONLY" : "UPSERT"}`,
		target_table_name: o.into === undefined ? null : s.catalog.object(o.into).name,
		background_ddl: o.background === true,
		connector_props: props(o.options),
		format_encode_options: props(o.encodeOptions),
	})),
);
rowsOf("rw_catalog.rw_sources", (s) =>
	ofKind(s, "source", "table").flatMap((o: SourceObject | TableObject) => {
		const c = o.connector;
		if (c === undefined) return [];
		return [
			{
				...base(s, o),
				connector: c.connector.toUpperCase(),
				columns: o.columns.map((x) => x.name),
				format: `FORMAT_TYPE_${c.format.toUpperCase()}`,
				row_encode: `ENCODE_TYPE_${c.encode.toUpperCase()}`,
				append_only: o.kind === "source" ? o.primaryKey.length === 0 : o.appendOnly,
				associated_table_id: o.kind === "table" ? o.id : null,
				is_shared: o.kind === "source" && o.shared,
				connector_props: props(c.options),
				format_encode_options: props(c.encodeOptions),
			},
		];
	}),
);
rowsOf("rw_catalog.rw_subscriptions", (s) =>
	ofKind(s, "subscription").map((o) => ({ ...base(s, o), retention_seconds: BigInt(o.retentionSeconds) })),
);
rowsOf("rw_catalog.rw_functions", (s) =>
	ofKind(s, "function", "aggregate").map((o) => ({
		...base(s, o),
		type: o.kind === "aggregate" ? "AGGREGATE" : o.returnsTable === undefined ? "SCALAR" : "TABLE",
		arg_type_ids: o.args.map((a) => a.type.oid),
		return_type_id: o.returns.oid,
		language: o.language,
		always_retry_on_network_error: false,
	})),
);
rowsOf("rw_catalog.rw_connections", (s) =>
	ofKind(s, "connection").map((o) => ({
		...base(s, o),
		type_: String(o.options.type ?? "").toUpperCase(),
		provider: null,
		connection_params: Object.entries(o.options)
			.map(([k, v]) => `${k}=${typeof v === "object" ? "SECRET" : v}`)
			.join(", "),
	})),
);
rowsOf("rw_catalog.rw_secrets", (s) => ofKind(s, "secret").map((o) => base(s, o)));
rowsOf("rw_catalog.rw_schemas", (s) =>
	schemas(s).map((x) => ({ id: x.id, name: x.name, owner: userId(s, x.owner), acl: s.catalog.access.list(x.id, "schema", x.owner) })),
);
rowsOf("rw_catalog.rw_databases", (s) =>
	[...s.catalog.databases.values()].map((d) => ({
		id: d.id,
		name: d.name,
		owner: userId(s, d.owner),
		acl: s.catalog.access.list(d.id, "database", d.owner),
		resource_group: d.resource_group ?? "default",
		barrier_interval_ms: d.barrier_interval_ms ?? null,
		checkpoint_frequency: d.checkpoint_frequency === undefined ? null : BigInt(d.checkpoint_frequency),
	})),
);
rowsOf("rw_catalog.rw_system_tables", (s) =>
	systemRelations
		.filter((t) => !t.view)
		.map((t) => ({ id: t.id, name: t.name, schema_id: s.catalog.schema(s.database, t.schema).id, owner: 1 })),
);

rowsOf("rw_catalog.rw_relations", function* (s): Generator<Fields> {
	for (const o of relationsOf(s)) yield { ...base(s, o), relation_type: o.kind };
	for (const t of systemRelations)
		yield {
			id: t.id,
			name: t.name,
			relation_type: t.view ? "view" : "system table",
			schema_id: s.catalog.schema(s.database, t.schema).id,
			owner: 1,
		};
});
rowsOf("rw_catalog.rw_relation_info", (s) =>
	relationsOf(s)
		.filter((o) => o.kind !== "view" && o.kind !== "subscription")
		.map((o) => ({
			...base(s, o),
			schemaname: o.schema,
			relationname: o.name,
			relationowner: userId(s, o.owner),
			relationtype: o.kind.toUpperCase(),
			relationid: o.id,
			relationtimezone: "timeZone" in o ? o.timeZone : "UTC",
		})),
);

rowsOf("rw_catalog.rw_columns", function* (s) {
	for (const { relation, column, position, primary, distribution } of everyColumn(s)) {
		yield {
			relation_id: relation,
			name: column.name,
			position,
			is_hidden: column.hidden,
			is_primary_key: primary,
			is_distribution_key: distribution,
			is_generated: column.generatedSql !== undefined,
			is_nullable: column.notNull !== true,
			generation_expression: column.generatedSql ?? null,
			data_type: String(column.type),
			type_oid: column.type.oid,
			type_len: column.type.size,
			udt_type: typeName(column.type),
		};
	}
});
rowsOf("rw_catalog.rw_description", function* (s) {
	yield* comments(s);
	for (const o of ofKind(s, "table"))
		for (const [i, c] of o.columns.entries())
			if (!c.hidden && c.description === undefined) yield { objoid: o.id, classoid: TABLES_ID, objsubid: i + 1 };
});
rowsOf("rw_catalog.rw_depend", function* (s) {
	for (const o of relationsOf(s)) {
		const on = o.kind === "index" ? [o.table] : o.kind === "subscription" ? [o.relation] : "dependsOn" in o ? o.dependsOn : [];
		for (const id of new Set([...on, ...(o.uses ?? [])])) yield { objid: o.id, refobjid: id };
		if (o.kind === "sink" && o.into !== undefined) yield { objid: o.into, refobjid: o.id };
	}
});

/** The jobs behind the objects of the database. */
function jobs(s: Session): { job: Job; o: CatalogObject }[] {
	const out: { job: Job; o: CatalogObject }[] = [];
	for (const o of ofKind(s, "table", "materialized view", "index", "sink")) {
		const job = s.db.cluster.jobs.get(o.id);
		if (job !== undefined) out.push({ job, o });
	}
	return out;
}
const setup = (s: Session, o: CatalogObject): Fields => {
	const { parallelism, maxParallelism } = s.catalog.jobSettings.get(o.id) ?? { parallelism: "adaptive", maxParallelism: 256 };
	return { parallelism, max_parallelism: maxParallelism };
};
const state = (job: Job) => (job.error === null ? "CREATED" : "FAILED");

rowsOf("rw_catalog.rw_streaming_parallelism", (s) =>
	jobs(s).map(({ o }) => ({ id: o.id, name: o.name, relation_type: o.kind, ...setup(s, o) })),
);
rowsOf("rw_catalog.rw_table_fragments", (s) => jobs(s).map(({ job, o }) => ({ table_id: o.id, status: state(job), ...setup(s, o) })));
rowsOf("rw_catalog.rw_streaming_jobs", (s) =>
	jobs(s).map(({ job, o }) => ({
		id: o.id,
		name: o.name,
		database_id: s.catalog.database(o.database).id,
		status: state(job),
		resource_group: "default",
		...setup(s, o),
	})),
);
rowsOf("rw_catalog.rw_streaming_job_info", (s) =>
	jobs(s).map(({ job, o }) => ({
		id: o.id,
		name: o.name,
		database_name: o.database,
		status: state(job),
		resource_group: "default",
		...setup(s, o),
	})),
);

/** A job runs as one piece on the main thread, so it counts as one fragment with one actor. */
const fragment = (job: Job, o: CatalogObject, reads: readonly number[] = []): Fields => ({
	fragment_id: o.id,
	table_id: o.id,
	distribution_type: "SINGLE",
	state_table_ids: [...(isStored(o) ? [o.id] : []), ...internal(job).map((t) => t.id)],
	upstream_fragment_ids: [...new Set([...job.inputs.map((i) => i.relation), ...reads])],
	flags: [
		...(isStored(o) ? ["MVIEW"] : ["SINK"]),
		...(job.inputs.length > 0 ? ["STREAM_SCAN"] : []),
		...(reads.length > 0 ? ["SOURCE_SCAN"] : []),
	],
	parallelism: 1,
	max_parallelism: 1,
	parallelism_policy: "single",
});
rowsOf("rw_catalog.rw_fragments", (s) => [
	...jobs(s).map(({ job, o }) =>
		fragment(job, o, "dependsOn" in o ? o.dependsOn.filter((id) => s.catalog.objects.get(id)?.kind === "source") : []),
	),
	...ofKind(s, "source")
		.filter((o) => o.shared)
		.map(
			(o): Fields => ({
				fragment_id: o.id,
				table_id: o.id,
				distribution_type: "SINGLE",
				state_table_ids: [],
				upstream_fragment_ids: [],
				flags: ["SOURCE"],
				parallelism: 1,
				max_parallelism: 1,
				parallelism_policy: "single",
			}),
		),
]);
rowsOf("rw_catalog.rw_fragment_parallelism", (s) =>
	jobs(s).map(({ job, o }) => ({ ...fragment(job, o), id: o.id, name: o.name, relation_type: o.kind })),
);
rowsOf("rw_catalog.rw_fragment_infos", (s) =>
	jobs(s).map(({ job, o }) => ({ ...fragment(job, o), node: new JsonObject([["operators", job.operators.map((x) => x.name)]]) })),
);
rowsOf("rw_catalog.rw_fragment_id_to_ddl", (s) =>
	jobs(s).map(({ o }) => ({
		fragment_id: o.id,
		job_id: o.id,
		schema_id: schemaId(s, o),
		ddl_type: o.kind === "materialized view" ? "mv" : o.kind,
		name: o.name,
	})),
);
rowsOf("rw_catalog.rw_actors", (s) =>
	jobs(s).map(({ job, o }) => ({ actor_id: o.id, fragment_id: o.id, worker_id: 1, state: job.error === null ? "RUNNING" : "FAILED" })),
);
rowsOf("rw_catalog.rw_actor_id_to_ddl", (s) =>
	jobs(s).map(({ o }) => ({
		actor_id: o.id,
		fragment_id: o.id,
		job_id: o.id,
		schema_id: schemaId(s, o),
		ddl_type: o.kind === "materialized view" ? "mv" : o.kind,
		name: o.name,
	})),
);

/** The state that operators keep, under the names that RisingWave would give to its tables. */
export function internal(job: Job): { id: number; name: string }[] {
	const out: { id: number; name: string }[] = [];
	const add = (kind: string) =>
		out.push({ id: 1_000_000_000 + job.id * 1000 + out.length, name: `__internal_${job.name}_${job.id}_${kind}_${out.length}` });
	for (const op of job.operators) {
		if (op === job.materialize) continue;
		const kind = op.name.replace("Stream", "").toLowerCase();
		for (let i = 0; i < op.states.length; i++) add(op.states.length === 1 ? kind : `${kind}${i === 0 ? "state" : `state${i}`}`);
	}
	for (const _ of job.inputs) add("streamscan");
	return out;
}
rowsOf("rw_catalog.rw_internal_table_info", (s) =>
	jobs(s).flatMap(({ job, o }) =>
		internal(job).map((t) => ({
			id: t.id,
			name: t.name,
			job_id: o.id,
			job_name: o.name,
			job_type: o.kind,
			schema_name: o.schema,
			owner: o.owner,
		})),
	),
);
rowsOf("rw_catalog.rw_internal_tables", (s) =>
	jobs(s).flatMap(({ job, o }) => internal(job).map((t) => ({ ...base(s, o), definition: "", id: t.id, name: t.name, job_id: o.id }))),
);
rowsOf("rw_catalog.rw_watermark_metrics", (s) =>
	jobs(s).flatMap(({ job, o }) =>
		job.operators.flatMap((op, i) => {
			if (!(op instanceof WatermarkFilter)) return [];
			return [
				{
					job_id: o.id,
					schema_name: o.schema,
					job_name: o.name,
					operator_id: i,
					column_index: op.column,
					late_rows: op.lateRows,
					null_rows: op.nullRows,
				},
			];
		}),
	),
);
rowsOf("rw_catalog.rw_table_stats", (s) =>
	jobs(s).flatMap(({ job, o }) => (job.materialize === null ? [] : [{ id: o.id, total_key_count: BigInt(job.materialize.tree.size) }])),
);

rowsOf("rw_catalog.rw_ddl_progress", (s) =>
	s.db.creating().map((c) => ({
		ddl_id: BigInt(c.id),
		ddl_statement: c.sql,
		create_type: c.background ? "BACKGROUND" : "FOREGROUND",
		progress: loadedText(c.parts),
		initialized_at: c.since,
		is_serverless_backfill: false,
		backfill_type: "SNAPSHOT_BACKFILL",
	})),
);
rowsOf("rw_catalog.rw_worker_nodes", (s) => [
	{
		id: 1,
		host: "embedded",
		port: null,
		type: "WORKER_TYPE_COMPUTE_NODE",
		state: "RUNNING",
		parallelism: 1,
		is_streaming: true,
		is_serving: true,
		rw_version: "3.1.2",
		system_total_memory_bytes: BigInt(totalmem()),
		system_total_cpu_cores: BigInt(coreCount),
		started_at: s.db.startedAt,
		resource_group: "default",
	},
]);
rowsOf("rw_catalog.rw_worker_actor_count", (s) => [{ worker_id: 1, parallelism: 1, actor_count: BigInt(jobs(s).length) }]);
rowsOf("rw_catalog.rw_resource_groups", (s) => [
	{
		name: "default",
		streaming_workers: 1n,
		parallelism: 1n,
		databases: BigInt(s.catalog.databases.size),
		streaming_jobs: BigInt(jobs(s).length),
	},
]);
rowsOf("rw_catalog.rw_event_logs", (s) =>
	s.db.cluster.problems.map(
		(p, i): Fields => ({
			unique_id: String(i + 1),
			timestamp: BigInt(p.at.getTime()) * 1000n,
			event_type: "ERROR",
			info: new JsonObject([
				["source", p.source],
				["message", p.message],
				["count", BigInt(p.count)],
			]) as Value,
		}),
	),
);
rowsOf("rw_catalog.rw_sink_decouple", (s) =>
	ofKind(s, "sink").map((o) => ({ sink_id: o.id, is_decouple: o.into === undefined && o.connector !== "blackhole" })),
);

const LIMITED = { dml: "DML", source: "SOURCE", backfill: "STREAM_SCAN", sink: "SINK" } as const;
rowsOf("rw_catalog.rw_rate_limit", (s) =>
	[...s.catalog.rateLimits].flatMap(([id, limits]) => {
		const o = s.catalog.object(id);
		// A source that is not shared is read by the views on it.
		if (o.kind === "source" && !o.shared) return [];
		const reads = o.kind === "materialized view" && o.dependsOn.some((d) => s.catalog.objects.get(d)?.kind === "source");
		return Object.entries(limits).map(([what, limit]) => {
			const name = what === "backfill" && reads ? "SOURCE_BACKFILL" : LIMITED[what as keyof typeof LIMITED];
			return {
				fragment_id: id,
				fragment_type: [name === "SOURCE_BACKFILL" ? "SOURCE_SCAN" : name],
				node_name: name,
				table_id: id,
				rate_limit: limit,
			};
		});
	}),
);
const qualified = (o: CatalogObject) => `${o.schema}.${o.name}`;
rowsOf("rw_catalog.rw_fragment_backfill_progress", (s) =>
	s.db.creating().flatMap((c) =>
		c.parts.map((p) => ({
			job_id: c.id,
			fragment_id: p.relation,
			job_name: qualified(s.catalog.object(c.id)),
			upstream_table_name: qualified(s.catalog.object(p.relation)),
			progress: loadedText([p]),
		})),
	),
);
