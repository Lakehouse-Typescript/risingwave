import { invalidParam, RisingWaveError, SqlState } from "../errors.ts";
import { checkZone } from "../types/datetime.ts";

/** Name, default, description and older name of each session setting of RisingWave. */
const SETTINGS: readonly (readonly [name: string, value: string, description: string, alias?: string])[] = [
	[
		"implicit_flush",
		"false",
		"If `RW_IMPLICIT_FLUSH` is on, then every INSERT/UPDATE/DELETE statement will block until the entire dataflow is refreshed. In other words, every related table & MV will be able to see the write.",
		"rw_implicit_flush",
	],
	[
		"dml_wait_persistence",
		"false",
		"If `DML_WAIT_PERSISTENCE` is on, then every INSERT/UPDATE/DELETE statement waits until the transaction is included in a checkpoint. This is ignored when `IMPLICIT_FLUSH` is on.",
	],
	[
		"create_compaction_group_for_mv",
		"false",
		"If `CREATE_COMPACTION_GROUP_FOR_MV` is on, dedicated compaction groups will be created in MV creation.",
	],
	[
		"query_mode",
		"auto",
		"A temporary config variable to force query running in either local or distributed mode. The default value is auto which means let the system decide to run batch queries in local or distributed mode automatically.",
	],
	[
		"iceberg_query_storage_mode",
		"iceberg",
		"For Iceberg engine tables, which storage to use for batch SELECT: Iceberg (columnar) or Hummock (row). Only affects batch SELECT on tables with ENGINE = ICEBERG.",
	],
	[
		"extra_float_digits",
		"1",
		"Sets the number of digits displayed for floating-point values. See <https://www.postgresql.org/docs/current/runtime-config-client.html#:~:text=for%20more%20information.-,extra_float_digits,-(integer)>",
	],
	[
		"application_name",
		"",
		"Sets the application name to be reported in statistics and logs. See <https://www.postgresql.org/docs/14/runtime-config-logging.html#:~:text=What%20to%20Log-,application_name,-(string)>",
	],
	[
		"datestyle",
		"",
		"It is typically set by an application upon connection to the server. see <https://www.postgresql.org/docs/current/runtime-config-client.html#GUC-DATESTYLE>",
	],
	[
		"batch_enable_lookup_join",
		"true",
		"Force the use of lookup join instead of hash join when possible for local batch execution.",
		"rw_batch_enable_lookup_join",
	],
	[
		"batch_enable_sort_agg",
		"true",
		"Enable usage of sortAgg instead of hash agg when order property is satisfied in batch execution",
		"rw_batch_enable_sort_agg",
	],
	[
		"batch_enable_distributed_dml",
		"false",
		"Enable distributed DML, so an insert, delete, and update statement can be executed in a distributed way (e.g. running in multiple compute nodes). No atomicity guarantee in this mode. Its goal is to gain the best ingestion performance for initial batch ingestion where users always can drop their table when failure happens.",
	],
	[
		"batch_expr_strict_mode",
		"true",
		"Evaluate expression in strict mode for batch queries. If set to false, an expression failure will not cause an error but leave a null value on the result set.",
	],
	["max_split_range_gap", "8", "The max gap allowed to transform small range scan into multi point lookup."],
	[
		"search_path",
		'"$user", public',
		"Sets the order in which schemas are searched when an object (table, data type, function, etc.) is referenced by a simple name with no schema specified. See <https://www.postgresql.org/docs/14/runtime-config-client.html#GUC-SEARCH-PATH>",
	],
	["visibility_mode", "default", "If `VISIBILITY_MODE` is all, we will support querying data without checkpoint."],
	["transaction_isolation", "read committed", "See the PostgreSQL documentation"],
	["query_epoch", "0", "Select as of specific epoch. Sets the historical epoch for querying data. If 0, querying latest data."],
	["timezone", "UTC", "Session timezone. Defaults to UTC."],
	[
		"streaming_parallelism",
		"default",
		"The execution parallelism for streaming queries, including tables, materialized views, indexes, and sinks. Defaults to `default`, which preserves the legacy adaptive scheduling behavior during effective resolution.",
	],
	[
		"streaming_parallelism_for_backfill",
		"default",
		"Specific parallelism for backfill. Only `default` and a fixed positive integer are supported here. Adaptive backfill strategies are deferred to a later change.",
	],
	[
		"streaming_parallelism_for_table",
		"default",
		"Specific parallelism for table. Defaults to `default`, which preserves the legacy bounded adaptive behavior only when the global parallelism itself remains `default`. Otherwise it follows the explicit global parallelism.",
	],
	["streaming_parallelism_for_sink", "default", "Specific parallelism for sink. By default, it will fall back to `STREAMING_PARALLELISM`."],
	[
		"streaming_parallelism_for_index",
		"default",
		"Specific parallelism for index. By default, it will fall back to `STREAMING_PARALLELISM`.",
	],
	[
		"streaming_parallelism_for_source",
		"default",
		"Specific parallelism for source. Defaults to `default`, which preserves the legacy bounded adaptive behavior only when the global parallelism itself remains `default`. Otherwise it follows the explicit global parallelism.",
	],
	[
		"streaming_parallelism_for_materialized_view",
		"default",
		"Specific parallelism for materialized view. By default, it will fall back to `STREAMING_PARALLELISM`.",
	],
	["streaming_enable_delta_join", "false", "Enable delta join for streaming queries. Defaults to false.", "rw_streaming_enable_delta_join"],
	["streaming_enable_bushy_join", "true", "Enable bushy join for streaming queries. Defaults to true.", "rw_streaming_enable_bushy_join"],
	[
		"streaming_force_filter_inside_join",
		"false",
		"Force filtering to be done inside the join whenever there's a choice between optimizations. Defaults to false.",
		"rw_streaming_force_filter_inside_join",
	],
	[
		"streaming_use_arrangement_backfill",
		"true",
		"Deprecated. Arrangement backfill is always used as the fallback backfill type for new streaming jobs, and this setting is ignored.",
	],
	["streaming_use_snapshot_backfill", "true", ""],
	["enable_serverless_backfill", "false", "Enable serverless backfill for streaming queries. Defaults to false."],
	["streaming_allow_jsonb_in_stream_key", "false", "Allow `jsonb` in stream key", "rw_streaming_allow_jsonb_in_stream_key"],
	[
		"streaming_unsafe_allow_unmaterialized_impure_expr",
		"false",
		"Unsafe: allow impure expressions on non-append-only streams without materialization.  This may lead to inconsistent results or panics due to re-evaluation on updates/retracts.",
	],
	[
		"streaming_unsafe_allow_upsert_sink_pk_mismatch",
		"false",
		"Unsafe: allow an upsert sink to use downstream primary-key columns that are not part of the upstream stream key.  This may leave stale rows in the downstream system if a downstream primary-key column changes without the upsert stream providing its old value.",
	],
	["streaming_separate_consecutive_join", "false", "Separate consecutive `StreamHashJoin` by no-shuffle `StreamExchange`"],
	["streaming_separate_sink", "false", "Separate `StreamSink` by no-shuffle `StreamExchange`"],
	[
		"streaming_join_encoding",
		"",
		"Determine which encoding will be used to encode join rows in operator cache.  This overrides the corresponding entry from the `[streaming.developer]` section in the config file, taking effect for new streaming jobs created in the current session.",
	],
	["enable_join_ordering", "true", "Enable join ordering for streaming and batch queries. Defaults to true.", "rw_enable_join_ordering"],
	[
		"enable_two_phase_agg",
		"true",
		"Enable two phase agg optimization. Defaults to true. Setting this to true will always set `FORCE_TWO_PHASE_AGG` to false.",
		"rw_enable_two_phase_agg",
	],
	[
		"force_two_phase_agg",
		"false",
		"Force two phase agg optimization whenever there's a choice between optimizations. Defaults to false. Setting this to true will always set `ENABLE_TWO_PHASE_AGG` to false.",
		"rw_force_two_phase_agg",
	],
	[
		"enable_share_plan",
		"true",
		"Enable sharing of common sub-plans. This means that DAG structured query plans can be constructed, rather than only tree structured query plans.",
	],
	["force_split_distinct_agg", "false", "Enable split distinct agg", "rw_enable_share_plan"],
	["intervalstyle", "", "See the PostgreSQL documentation"],
	["batch_parallelism", "0", "If `BATCH_PARALLELISM` is non-zero, batch queries will use this parallelism."],
	["server_version", "13.14.0", "The version of PostgreSQL that Risingwave claims to be."],
	["server_version_num", "130014", "The version of PostgreSQL that Risingwave claims to be."],
	["client_min_messages", "notice", "see the PostgreSQL documentation"],
	["client_encoding", "UTF8", "see the PostgreSQL documentation"],
	["sink_decouple", "default", "Enable decoupling sink and internal streaming graph or not"],
	["synchronize_seqscans", "false", "See the PostgreSQL documentation Unused in RisingWave, support for compatibility"],
	[
		"statement_timeout",
		"0ms",
		"Abort query statement that takes more than the specified amount of time in sec. If `log_min_error_statement` is set to ERROR or lower, the statement that timed out will also be logged. If this value is specified without units, it is taken as milliseconds. A value of zero (the default) disables the timeout.",
	],
	[
		"idle_in_transaction_session_timeout",
		"60000",
		"Terminate any session that has been idle (that is, waiting for a client query) within an open transaction for longer than the specified amount of time in milliseconds.",
	],
	["lock_timeout", "0", "See the PostgreSQL documentation Unused in RisingWave, support for compatibility"],
	[
		"cdc_source_wait_streaming_start_timeout",
		"60",
		"For limiting the startup time of a shareable CDC streaming source when the source is being created. Unit: seconds.",
	],
	["row_security", "true", "see the PostgreSQL documentation. Unused in RisingWave, support for compatibility"],
	["standard_conforming_strings", "on", "see the PostgreSQL documentation"],
	[
		"backfill_rate_limit",
		"-1",
		"Set streaming rate limit (rows per second) for each parallelism for mv / source / sink backfilling If set to -1, disable rate limit. If set to 0, this pauses the snapshot read / source read.",
	],
	[
		"source_rate_limit",
		"-1",
		"Set streaming rate limit (rows per second) for each parallelism for mv / source backfilling, source reads. If set to -1, disable rate limit. If set to 0, this pauses the snapshot read / source read.",
	],
	[
		"dml_rate_limit",
		"-1",
		"Set streaming rate limit (rows per second) for each parallelism for table DML. If set to -1, disable rate limit. If set to 0, this pauses the DML.",
	],
	[
		"sink_rate_limit",
		"-1",
		"Set sink rate limit (rows per second) for each parallelism for external sink. If set to -1, disable rate limit. If set to 0, this pauses the sink.",
	],
	[
		"streaming_over_window_cache_policy",
		"",
		"Cache policy for partition cache in streaming over window. Can be `full`, `recent`, `recent_first_n` or `recent_last_n`.  This overrides the corresponding entry from the `[streaming.developer]` section in the config file, taking effect for new streaming jobs created in the current session.",
		"rw_streaming_over_window_cache_policy",
	],
	[
		"streaming_cache_refill_policy",
		"",
		"Cache refill policy for streaming cache refill feature. Can be `enabled`, `disabled`, `streaming`, `serving` or `both`.  This overrides the corresponding entry from the `[streaming.developer]` section in the config file, taking effect for new streaming jobs created in the current session.",
	],
	[
		"streaming_project_expr_concurrency",
		"",
		"Override the asynchronous projection chunk window for new streaming jobs in this session. Unset inherits the compute-node config (default 1); 0 means unlimited.",
	],
	[
		"streaming_project_expr_inflight_request_concurrency",
		"",
		"Override the asynchronous projection visible-row budget for new streaming jobs in this session. Unset inherits the compute-node config (default 0); 0 means unlimited.",
	],
	["background_ddl", "false", "Run DDL statements in background"],
	[
		"streaming_use_shared_source",
		"true",
		"Enable shared source. Currently only for Kafka.  When enabled, `CREATE SOURCE` will create a source streaming job, and `CREATE MATERIALIZED VIEWS` from the source will forward the data from the same source streaming job, and also backfill prior data from the external source.",
	],
	[
		"streaming_asof_join_use_cache",
		"true",
		"Enable in-memory cache for `AsOf` join executor.  When enabled (default), `AsOf` join uses the cache-based implementation.  When disabled, `AsOf` join uses a no-cache implementation that directly queries the state table on-demand, reducing unnecessary data fetches for cache.",
	],
	[
		"server_encoding",
		"UTF8",
		"Shows the server-side character set encoding. At present, this parameter can be shown but not set, because the encoding is determined at database creation time.",
	],
	["bytea_output", "hex", ""],
	[
		"bypass_cluster_limits",
		"false",
		"Bypass checks on cluster limits  When enabled, `CREATE MATERIALIZED VIEW` will not fail if the cluster limit is hit.",
	],
	[
		"streaming_max_parallelism",
		"256",
		"The maximum number of parallelism a streaming query can use. Defaults to 256.  Compared to `STREAMING_PARALLELISM`, which configures the initial parallelism, this configures the maximum parallelism a streaming query can use in the future, if the cluster size changes or users manually change the parallelism with `ALTER .. SET PARALLELISM`.  It's not always a good idea to set this to a very large number, as it may cause performance degradation when performing range scans on the table or the materialized view.",
	],
	[
		"iceberg_engine_connection",
		"",
		"Used to provide the connection information for the iceberg engine. Format: `iceberg_engine_connection` = `schema_name.connection_name`.",
	],
	["streaming_enable_unaligned_join", "false", "Whether the streaming join should be unaligned or not."],
	[
		"streaming_sync_log_store_pause_duration_ms",
		"",
		"The timeout for reading from the buffer of the sync log store on barrier. Every epoch we will attempt to read the full buffer of the sync log store. If we hit the timeout, we will stop reading and continue.  This overrides the corresponding entry from the `[streaming.developer]` section in the config file, taking effect for new streaming jobs created in the current session.",
	],
	[
		"streaming_sync_log_store_buffer_size",
		"",
		"The max buffer size for sync logstore, before we start flushing.  This overrides the corresponding entry from the `[streaming.developer]` section in the config file, taking effect for new streaming jobs created in the current session.",
	],
	[
		"disable_purify_definition",
		"false",
		"Whether to disable purifying the definition of the table or source upon retrieval. Only set this if encountering issues with functionalities like `SHOW` or `ALTER TABLE/SOURCE`. This config may be removed in the future.",
	],
	["batch_hnsw_ef_search", "40", "The `ef_search` used in querying hnsw vector index"],
	["enable_index_selection", "true", "Enable index selection for queries"],
	["enable_mv_selection", "false", "Enable mv selection for queries"],
	[
		"enable_locality_backfill",
		"true",
		"Whether to enable locality backfill. When enabled, `locality_backfill_mode` controls whether it is selected automatically or always used.",
	],
	[
		"locality_backfill_mode",
		"auto",
		"How to apply locality backfill when it is enabled. `auto` uses the estimated backfill size, while `always` skips the size check. Missing values from older versions mean `always` to preserve the previous boolean behavior.",
	],
	[
		"auto_locality_backfill_min_size",
		"10737418240",
		"Auto-enable locality backfill when estimated scan backfill data reaches this size in bytes. Defaults to 10 `GiB` (10737418240 bytes).",
	],
	[
		"slow_ddl_notification_secs",
		"30",
		"Duration in seconds before notifying the user that a long-running DDL operation (e.g., DROP TABLE, CANCEL JOBS) is still running. Set to 0 to disable notifications. Defaults to 30 seconds.",
	],
	[
		"unsafe_enable_storage_retention_for_non_append_only_tables",
		"false",
		"Unsafe: Enable storage retention for non-append-only tables. Enabling this can lead to streaming inconsistency and node panic if there is any row INSERT/UPDATE/DELETE operation corresponding to the ttled primary key.",
	],
	[
		"enable_datafusion_engine",
		"true",
		"Enable DataFusion Engine When enabled, queries involving Iceberg tables will be executed using the DataFusion engine.",
	],
	[
		"datafusion_prefer_hash_join",
		"true",
		"Prefer hash join over sort merge join in DataFusion engine When enabled, the DataFusion engine will prioritize hash joins for query execution plans, potentially improving performance for certain workloads, but may cause OOM for large datasets.",
	],
	[
		"upsert_dml",
		"false",
		"Emit chunks in upsert format for `UPDATE` and `DELETE` DMLs. May lead to undefined behavior if the table is created with `ON CONFLICT DO NOTHING`.  When enabled: - `UPDATE` will only emit `Insert` records for new rows, instead of `Update` records. - `DELETE` will only include key columns and pad the rest with NULL, instead of emitting complete rows.",
	],
];

interface Setting {
	readonly name: string;
	readonly value: string;
	readonly description: string;
}

const BY_NAME = new Map<string, Setting>();
for (const [name, value, description, alias] of SETTINGS) {
	const s: Setting = { name, value, description };
	BY_NAME.set(name, s);
	if (alias !== undefined) BY_NAME.set(alias, s);
}
BY_NAME.set("time_zone", BY_NAME.get("timezone")!);

const ENUMS: Record<string, readonly string[]> = {
	query_mode: ["local", "distributed", "auto"],
	visibility_mode: ["default", "all", "checkpoint"],
	sink_decouple: ["true", "enable", "false", "disable", "default"],
};

const INTEGERS = new Set([
	"extra_float_digits",
	"max_split_range_gap",
	"idle_in_transaction_session_timeout",
	"lock_timeout",
	"cdc_source_wait_streaming_start_timeout",
	"backfill_rate_limit",
	"source_rate_limit",
	"dml_rate_limit",
	"sink_rate_limit",
	"streaming_max_parallelism",
	"batch_hnsw_ef_search",
	"batch_parallelism",
	"query_epoch",
	"slow_ddl_notification_secs",
]);
const READ_ONLY = new Set(["server_encoding"]);
const MILLISECONDS: Record<string, number> = { "": 1, ms: 1, s: 1000, min: 60_000, h: 3_600_000, d: 86_400_000 };

const unknownSetting = (name: string) => new RisingWaveError(SqlState.UndefinedObject, `Unrecognized config entry \`${name}\``);

function parseFlag(text: string): boolean | null {
	const t = text.toLowerCase();
	if (["true", "on", "yes", "1", "t"].includes(t)) return true;
	if (["false", "off", "no", "0", "f"].includes(t)) return false;
	return null;
}

function findSetting(name: string): Setting {
	const s = BY_NAME.get(name.toLowerCase());
	if (s === undefined) throw unknownSetting(name);
	return s;
}

/** Reads a number of threads, `adaptive`, `bounded(4)` or `ratio(0.5)`. */
export function parallelismText(name: string, text: string): string {
	const v = text
		.trim()
		.toLowerCase()
		.replace(/^'(.*)'$/, "$1");
	if (v === "0") return "adaptive";
	if (!/^(\d+|default|adaptive|(bounded|ratio)\(\d+(\.\d+)?\))$/.test(v)) throw invalidParam(name, `"${text}" is not a parallelism`);
	return v;
}

/** Checks a value and gives it the form in which it is shown. */
function normalize(s: Setting, text: string): string {
	if (s.value === "true" || s.value === "false") {
		const flag = parseFlag(text);
		if (flag === null) throw invalidParam(s.name, `"${text}" is not a boolean`);
		return String(flag);
	}
	const choices = ENUMS[s.name];
	if (choices !== undefined) {
		const v = text.toLowerCase();
		if (!choices.includes(v)) throw invalidParam(s.name, `expect one of [${choices.join(", ")}]`);
		return v;
	}
	if (INTEGERS.has(s.name)) {
		if (!/^[+-]?\d+$/.test(text.trim())) throw invalidParam(s.name, `"${text}" is not an integer`);
		return String(BigInt(text.trim()));
	}
	if (s.name.startsWith("streaming_parallelism")) {
		return parallelismText(s.name, text);
	}
	switch (s.name) {
		case "timezone":
			return checkZone(text);
		case "sink_decouple":
			return { true: "enable", false: "disable" }[text.toLowerCase()] ?? text.toLowerCase();
		case "client_encoding":
			if (!["utf8", "utf-8"].includes(text.toLowerCase())) throw invalidParam(s.name, "Only support 'UTF8' for CLIENT_ENCODING");
			return text;
		case "statement_timeout": {
			const m = /^(\d+)\s*(ms|s|min|h|d|)$/.exec(text.trim());
			if (m === null) throw invalidParam(s.name, `"${text}" is not a duration`);
			return `${Number(m[1]) * MILLISECONDS[m[2]!]!}ms`;
		}
		default:
			return text;
	}
}

/** The settings of a session. */
export class Settings {
	private readonly values = new Map<string, string>();
	/** Defaults that differ from those of RisingWave. */
	private readonly defaults: ReadonlyMap<string, string>;
	/** Goes up with every change. */
	version = 0;

	constructor(defaults: Readonly<Record<string, string>> = {}) {
		this.defaults = new Map(
			Object.entries(defaults).map(([k, v]) => {
				const s = findSetting(k);
				return [s.name, normalize(s, v)];
			}),
		);
	}

	/** The same settings, which change on their own from then on. */
	copy(): Settings {
		const out = new Settings();
		for (const [name] of SETTINGS) out.values.set(name, this.get(name));
		return out;
	}

	private initial(s: Setting): string {
		return this.defaults.get(s.name) ?? s.value;
	}

	has(name: string): boolean {
		return BY_NAME.has(name.toLowerCase());
	}

	get(name: string): string {
		const s = findSetting(name);
		return this.values.get(s.name) ?? this.initial(s);
	}

	flag(name: string): boolean {
		return this.get(name) === "true";
	}

	/** Sets a value, or goes back to the default for null. Returns the value as it is shown. */
	set(name: string, value: string | null): string {
		const s = findSetting(name);
		if (READ_ONLY.has(s.name)) throw invalidParam(s.name, "cannot be changed");
		const v = value === null ? this.initial(s) : normalize(s, value);
		this.values.set(s.name, v);
		if (s.name === "force_two_phase_agg" && v === "true") this.values.set("enable_two_phase_agg", v);
		this.version++;
		return v;
	}

	reset(): void {
		this.values.clear();
		this.version++;
	}

	all(): { name: string; value: string; description: string }[] {
		return SETTINGS.map(([name, , description]) => ({ name, value: this.get(name), description }));
	}
}

/** Settings of the whole cluster, with their description and whether they can be changed. */
const PARAMETERS: readonly (readonly [string, string, string, boolean])[] = [
	["barrier_interval_ms", "1000", "The interval of periodic barrier.", true],
	["checkpoint_frequency", "1", "There will be a checkpoint for every n barriers.", true],
	["state_store", "memory", "Where the state is stored.", false],
	["data_directory", "", "Directory with the data and the metadata.", false],
	["pause_on_next_bootstrap", "false", "Whether to pause all data sources on next bootstrap.", true],
	["time_travel_retention_ms", "0", "How long old data can be read with FOR SYSTEM_TIME AS OF.", true],
	["license_key", "", "Accepted for compatibility. No feature needs a license.", true],
	["max_concurrent_creating_streaming_jobs", "1", "Max number of concurrent creating streaming jobs.", true],
];

export class Parameters {
	readonly values = new Map<string, string>(PARAMETERS.map(([n, v]) => [n, v]));

	/** Settings that new sessions start with. */
	readonly sessionDefaults: Record<string, string> = {};

	set(name: string, value: string | null): void {
		const p = PARAMETERS.find(([n]) => n === name);
		const setting = p === undefined ? BY_NAME.get(name.toLowerCase()) : undefined;
		if (setting !== undefined) {
			this.sessionDefaults[setting.name] = value === null ? setting.value : normalize(setting, value);
			return;
		}
		if (p === undefined)
			throw new RisingWaveError(SqlState.UndefinedObject, `System parameters error: unrecognized system parameter "${name}"`);
		if (!p[3]) throw new RisingWaveError(SqlState.InvalidParameterValue, `System parameters error: parameter "${name}" is immutable`);
		const v = value ?? p[1];
		if (name === "license_key") {
			// Everything is there without a license.
		} else if (p[1] === "false") {
			if (parseFlag(v) === null)
				throw new RisingWaveError(SqlState.InvalidParameterValue, `System parameters error: "${v}" is not a boolean`);
		} else {
			if (name === "time_travel_retention_ms" && v !== "0" && Number(v) < 600_000)
				throw new RisingWaveError(
					SqlState.InvalidParameterValue,
					"System parameters error: time_travel_retention_ms cannot be less than 600000",
				);
			const least = name === "time_travel_retention_ms" ? 0 : 1;
			if (!/^\d+$/.test(v) || Number(v) < least)
				throw new RisingWaveError(SqlState.InvalidParameterValue, `System parameters error: value ${v} out of range, expect ${least}..`);
		}
		this.values.set(name, v);
	}

	number(name: string): number {
		return Number(this.values.get(name));
	}

	rows(): (string | null)[][] {
		return PARAMETERS.map(([n, , description, mutable]) => [n, this.values.get(n)!, description, mutable ? "t" : "f"]);
	}
}
