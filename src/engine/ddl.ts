import { actionsOf } from "../catalog/access.ts";
import {
	type Database as CatalogDatabase,
	denied,
	type JobSettings,
	KIND_NAMES,
	notFound,
	type RateLimit,
	type Schema,
	SYSTEM_SCHEMAS,
} from "../catalog/catalog.ts";
import type {
	CatalogObject,
	ColumnInfo,
	ConflictMode,
	ConnectionObject,
	FunctionObject,
	IndexObject,
	MaterializedViewObject,
	RelationObject,
	SinkObject,
	SourceObject,
	SourceSpec,
	StoredRelation,
	SubscriptionObject,
	TableObject,
	ViewObject,
	Watermark,
} from "../catalog/objects.ts";
import type { ConnectorColumn } from "../connectors/connector.ts";
import { hasSchema, type MessageSchema } from "../connectors/message-schema.ts";
import { bindError, invalidParam, messageOf, notSupported, RisingWaveError, refused, SqlState } from "../errors.ts";
import { type BoundExpr, impureName } from "../expr/expr.ts";
import { typed } from "../expr/infer.ts";
import { hasVariant, variantKey } from "../plan/keys.ts";
import { Binder, columnName } from "../plan/query.ts";
import type {
	AlterAction,
	ColumnDef,
	CreateFunction,
	CreateSink,
	CreateTable,
	Name,
	ObjectKind,
	Query,
	SqlOption,
	Statement,
	WatermarkDef,
} from "../sql/ast.ts";
import { normalizeSql } from "../sql/normalize.ts";
import { parseExpr, parseSql } from "../sql/parser.ts";
import type { Input } from "../stream/simple.ts";
import { isComposite, reshaper } from "../types/composite.ts";
import { DataType } from "../types/data-type.ts";
import { type Row, type SortKey, widen } from "../types/value.ts";
import type { Cluster } from "./cluster.ts";
import type { Database } from "./database.ts";
import { castAssign, columnExpr, type Definition, type PlannedQuery, scopeColumns } from "./definitions.ts";
import { readAll } from "./renamer.ts";
import { scramVerifier } from "./scram.ts";
import type { Session } from "./session.ts";
import { parallelismText } from "./settings.ts";
import { arrange, changeColumn, changeFormat, changeOptions, changeWatermark, createdAs, withoutConnector } from "./table-sql.ts";
import { webhookOf } from "./webhook.ts";

const HOUR = 3600;

type Of<K extends Statement["kind"]> = Extract<Statement, { kind: K }>;

/** Parallelism of new jobs in RisingWave. */
const DEFAULT_PARALLELISM: Partial<Record<CatalogObject["kind"], string>> = {
	table: "bounded(4)",
	"materialized view": "bounded(64)",
	index: "bounded(64)",
	sink: "bounded(8)",
};

/** What every new object has. */
interface Placed {
	readonly id: number;
	readonly database: string;
	readonly schema: string;
	readonly name: string;
	readonly owner: string;
	readonly createdAt: bigint;
}

/** Runs the statements that change the catalog. */
export class Ddl {
	private readonly session: Session;
	private readonly db: Database;
	private readonly cluster: Cluster;

	constructor(session: Session) {
		this.session = session;
		this.db = session.db;
		this.cluster = session.db.cluster;
	}

	private get catalog() {
		return this.cluster.catalog;
	}

	private context(): { timeZone: string; searchPath: readonly string[] } {
		return { timeZone: this.session.timeZone, searchPath: this.session.searchPath };
	}

	/** The schema a new object goes into. */
	private target(path: Name): { database: string; schema: string; name: string } {
		const at = this.catalog.targetSchema(path, this.session);
		this.catalog.require(this.session.user, this.catalog.schema(at.database, at.schema), "schema", "create");
		return at;
	}

	/** Adds a new object with the privileges that its owner has set for new objects. */
	private register(o: CatalogObject): void {
		const settings = this.jobSettings(o.kind);
		this.catalog.add(this.withUses(o));
		if (settings !== null) this.catalog.jobSettings.set(o.id, settings);
		this.catalog.access.created(o.id, o.kind, o.owner, o.database, o.schema);
	}

	/** Notes the functions, connections and secrets that the statement uses, so that they are not dropped before the object. */
	private withUses<T extends CatalogObject>(o: T): T {
		const uses = o.kind === "function" || o.kind === "aggregate" ? [] : [...new Set([...(o.uses ?? []), ...this.session.usedObjects])];
		return uses.length === 0 ? o : { ...o, uses };
	}

	/** What the session asks for when a job is made. */
	private jobSettings(kind: CatalogObject["kind"]): JobSettings | null {
		const fallback = DEFAULT_PARALLELISM[kind];
		if (fallback === undefined) return null;
		const { settings } = this.session;
		const own = settings.get(`streaming_parallelism_for_${kind.replaceAll(" ", "_")}`);
		const all = settings.get("streaming_parallelism");
		const parallelism = own !== "default" ? own : all !== "default" ? all : fallback;
		const maxParallelism = Number(settings.get("streaming_max_parallelism"));
		if (Number(parallelism) > maxParallelism)
			throw invalidParam(
				"streaming_parallelism",
				`specified parallelism ${parallelism} should not exceed max parallelism ${maxParallelism}`,
			);
		return { parallelism, maxParallelism };
	}

	/** Sets how many rows per second an object may handle. */
	private limit(id: number, what: RateLimit, value: SqlOption | undefined): void {
		const text = String(value ?? this.session.settings.get(`${what}_rate_limit`))
			.replaceAll("'", "")
			.toLowerCase();
		const { [what]: _, ...rest } = this.catalog.rateLimits.get(id) ?? {};
		if (text === "default" || text === "-1") this.catalog.rateLimits.set(id, rest);
		else if (/^\d+$/.test(text)) this.catalog.rateLimits.set(id, { ...rest, [what]: Number(text) });
		else throw invalidParam(`${what}_rate_limit`, `invalid value "${text}": a whole number, -1 or DEFAULT is expected`);
	}

	/** Only the owner of an object or of its schema can change it. */
	private mustOwn(o: CatalogObject): void {
		const { user } = this.session;
		if (this.catalog.owns(user, o) || this.catalog.owns(user, this.catalog.schema(o.database, o.schema))) return;
		throw denied("Only the relation owner, the schema owner, and superuser can drop or alter a relation.");
	}

	private mustOwnSchema(o: { readonly owner: string }): void {
		if (!this.catalog.owns(this.session.user, o)) throw denied("Only the owner, and superuser can drop or alter a schema or database.");
	}

	private get self() {
		const user = this.catalog.users.get(this.session.user);
		if (user === undefined) throw denied("Session user is invalid");
		return user;
	}

	/** Place for a new object. Null when it exists and that is fine. */
	private place(path: Name, ifNotExists: boolean, kind: string): Placed | null {
		const at = this.target(path);
		const known = this.catalog.schema(at.database, at.schema).relations.get(at.name);
		if (known !== undefined) {
			const found = this.catalog.object(known);
			if (!ifNotExists)
				throw new RisingWaveError(SqlState.DuplicateTable, `${KIND_NAMES[found.kind]} with name "${at.name}" exists`, {
					detail: `${kind} "${at.name}" was not created`,
				});
			this.session.notice("NOTICE", `relation "${at.name}" already exists, skipping`);
			return null;
		}
		return { id: this.catalog.allocate(), ...at, owner: this.session.user, createdAt: this.cluster.now.value as bigint };
	}

	// ---- tables and sources ----

	/** Checks column definitions and gives them types. */
	private columns(defs: readonly ColumnDef[]): ColumnInfo[] {
		const seen = new Set<string>();
		const columns = defs.map((d): ColumnInfo => {
			if (seen.has(d.name)) throw new RisingWaveError(SqlState.DuplicateColumn, `column "${d.name}" specified more than once`);
			seen.add(d.name);
			if (d.name.startsWith("_rw_") || d.name === "_row_id")
				throw new RisingWaveError(SqlState.InvalidName, `column name prefixed with "_rw_" are reserved word: "${d.name}"`);
			checkName(d.name);
			if (d.type === undefined && d.generatedSql === undefined) throw bindError(`data type of column "${d.name}" must be specified`);
			return {
				name: d.name,
				type: d.type ?? DataType.unknown,
				hidden: false,
				...(d.notNull ? { notNull: true } : {}),
				...(d.defaultSql === undefined ? {} : { defaultSql: d.defaultSql }),
				...(d.generatedSql === undefined ? {} : { generatedSql: d.generatedSql }),
			};
		});
		return this.checkColumns(columns);
	}

	private checkColumns(columns: ColumnInfo[]): ColumnInfo[] {
		return columns.map((c, i) => {
			if (c.defaultSql !== undefined) columnExpr(this.session, c.defaultSql, c.type, [], "default value");
			if (c.generatedSql === undefined) return c;
			// A generated column cannot use another one.
			const usable = columns.filter((x) => x.generatedSql === undefined);
			const binder = new Binder(this.session);
			const bound = binder.overTable(scopeColumns(usable), "", "generated column", () => typed(binder.bind(parseExpr(c.generatedSql!))));
			const type = c.type.kind === "unknown" ? bound.type : c.type;
			columnExpr(this.session, c.generatedSql, type, usable, "generated column");
			return { ...columns[i]!, type };
		});
	}

	/** The columns of a source whose messages have a schema. */
	private schemaColumns(stmt: CreateTable, schema: MessageSchema): ColumnDef[] {
		const generated = stmt.columns.filter((c) => c.generatedSql !== undefined);
		if (generated.length < stmt.columns.length) {
			if (stmt.wildcard !== undefined)
				throw refused(
					`When there's a wildcard ("*"), only generated columns are allowed in user-defined schema from SQL`,
					"Remove the non-generated columns",
				);
			for (const c of stmt.columns) if (c.generatedSql === undefined) inSchema(schema, c.name, c.type);
			return stmt.columns;
		}
		if (stmt.wildcard === undefined && generated.length > 0) {
			this.session.notice(
				"NOTICE",
				'Neither wildcard ("*") nor regular (non-generated) columns appear in the user-defined schema from SQL. All columns from the source are included at the beginning. Add a wildcard ("*") to say where they should be, or name the columns to include.',
			);
		}
		const at = stmt.wildcard ?? 0;
		return [...generated.slice(0, at), ...schema.columns.map((c) => ({ ...c, at: 0 })), ...generated.slice(at)];
	}

	/** Positions of the columns of the primary key. The key of the messages is the default. */
	private primaryKey(stmt: CreateTable, columns: readonly ColumnInfo[], fallback: readonly string[]): number[] {
		const inline = stmt.columns.filter((c) => c.primaryKey).map((c) => c.name);
		if (inline.length + (stmt.primaryKey === undefined ? 0 : 1) > 1) throw bindError("multiple primary keys are not allowed");
		const names = stmt.primaryKey ?? (inline.length > 0 ? inline : fallback);
		return names.map((n) => {
			const at = columns.findIndex((c) => c.name === n);
			if (at === -1) throw bindError(`column "${n}" named in key does not exist`);
			return at;
		});
	}

	private watermarks(stmt: CreateTable, columns: readonly ColumnInfo[]): Watermark[] {
		return stmt.watermarks.map((w) => {
			const column = columns.findIndex((c) => c.name === w.column);
			if (column === -1) throw new RisingWaveError(SqlState.UndefinedColumn, `column "${w.column}" of the watermark does not exist`);
			columnExpr(this.session, w.sql, columns[column]!.type, columns, "watermark");
			return { column, sql: w.sql, ...(w.withTtl ? { withTtl: true } : {}) };
		});
	}

	async createTable(stmt: CreateTable): Promise<string> {
		const what = stmt.source ? "source" : "table";
		if (stmt.orReplace) throw notSupported(`CREATE OR REPLACE ${what.toUpperCase()}`);
		const at = this.place(stmt.name, stmt.ifNotExists, what);
		if (at === null) return `CREATE_${what.toUpperCase()}`;
		const webhook = webhookOf(this.session, stmt);
		if (webhook !== null && webhook.validateSql === undefined)
			this.session.notice("NOTICE", "VALIDATE clause is strongly recommended for safety or production usages");
		const spec = webhook === null ? this.db.connectors.spec(this.session, stmt) : null;
		if (stmt.format?.legacy === true)
			this.session.notice(
				"NOTICE",
				'RisingWave will stop supporting the syntax "ROW FORMAT" in future versions, which will be changed to "FORMAT ... ENCODE ..." syntax.',
			);
		const unknown = spec === null ? [] : this.db.connectors.unknownOptions(spec);
		if (unknown.length > 0)
			this.session.notice(
				"NOTICE",
				`Get unknown format_encode_options for ${capital(spec!.format)} ${capital(spec!.encode)}: ${unknown.join(",")}`,
			);
		const schema = spec === null ? null : await this.db.connectors.schema(spec, { ...at, ...this.context() });
		let columns: ColumnInfo[];
		let plannedRows: { rows: Row[] } | null = null;
		if (stmt.query !== undefined) {
			const bound = this.session.bindQuery(stmt.query);
			const names = stmt.columns.map((c) => c.name);
			if (names.length > bound.columns.length)
				throw new RisingWaveError(SqlState.SyntaxError, "number of column names does not match number of columns");
			columns = bound.columns.map((c, i) => ({ name: names[i] ?? c.name, type: c.type, hidden: false }));
			checkUnique(columns);
			// It sees what has been written so far.
			if (this.cluster.pending) await this.cluster.flush();
			plannedRows = { rows: await this.session.collect(bound.plan) };
		} else {
			columns = this.columns(schema === null ? stmt.columns : this.schemaColumns(stmt, schema));
		}
		const own = columns.length;
		const definition =
			stmt.query === undefined
				? arrange(normalizeSql(stmt.sql), schema === null ? undefined : columns)
				: createdAs(normalizeSql(stmt.sql), columns);
		if (spec !== null) columns = [...columns, ...this.db.connectors.included(spec, stmt)];
		const shared = stmt.source && this.session.settings.flag("streaming_use_shared_source") && this.db.connectors.shareable(spec!);
		const hidden = stmt.source ? this.db.connectors.hidden(spec!, stmt, shared) : [];
		const included = [
			...this.db.connectors.places(spec, stmt, own),
			...hidden.map(({ source }, i) => ({ column: columns.length + i, source })),
		];
		columns = [...columns, ...hidden.map((h) => h.info)];
		const primaryKey = this.primaryKey(stmt, columns, spec?.format === "debezium_mongo" ? ["_id"] : (schema?.key ?? []));
		const appendOnly = stmt.appendOnly || (stmt.source && primaryKey.length === 0);
		const rowId = primaryKey.length === 0 ? columns.length : null;
		if (rowId !== null) columns = [...columns, { name: "_row_id", type: DataType.serial, hidden: true }];
		if (primaryKey.some((k) => columns[k]!.type.kind === "unknown")) throw bindError("the primary key needs a type");
		refuseVariantKey(primaryKey.map((k) => columns[k]!));
		for (const k of primaryKey) {
			const { name, generatedSql, type } = columns[k]!;
			if (
				generatedSql === undefined ||
				impureName(
					columnExpr(
						this.session,
						generatedSql,
						type,
						columns.filter((c) => c.generatedSql === undefined),
						"generated column",
					),
				) === undefined
			)
				continue;
			throw bindError(
				`Generated columns with impure expressions should not be part of the primary key. Here column "${name}" is defined as part of the primary key.`,
			);
		}
		const watermarks = this.watermarks(stmt, columns);
		if (stmt.onConflict !== undefined && primaryKey.length === 0) throw notSupported("ON CONFLICT on a table without a primary key");
		const conflict: ConflictMode = stmt.onConflict ?? (appendOnly ? "ignore" : "overwrite");
		if (stmt.appendOnly && stmt.onConflict !== undefined && stmt.onConflict !== "ignore") {
			throw bindError("When PRIMARY KEY constraint applied to an APPEND ONLY table, the ON CONFLICT behavior must be DO NOTHING.");
		}
		const versionColumns = stmt.versionColumns.map((v) => {
			const i = columns.findIndex((c) => c.name === v);
			if (i === -1) throw bindError(`version column "${v}" does not exist`);
			if (["jsonb", "variant", "list", "struct", "map", "bytea", "boolean"].includes(columns[i]!.type.kind))
				throw bindError(`Version column ${v} must be of a comparable data type`);
			return i;
		});
		const connector: SourceSpec | undefined = spec === null ? undefined : { ...spec, include: included };
		const base = { ...at, ...this.context(), sql: definition, columns, primaryKey, rowId, watermarks, with: stmt.with };
		if (stmt.source) {
			if (connector === undefined) throw bindError("missing field `connector` in the WITH clause of CREATE SOURCE");
			if (connector.format === "upsert") {
				this.session.notice(
					"NOTICE",
					"Streaming queries on sources with `FORMAT UPSERT` may have limitations. If your query isn't supported, consider using `CREATE TABLE` instead.",
				);
				if (watermarks.length > 0)
					throw refused(
						"Defining watermarks on source requires the source connector to be append only.",
						"Use the key words `FORMAT PLAIN`",
					);
			}
			const made: SourceObject = { ...base, kind: "source", connector, shared };
			await this.db.connectors.check(made);
			const source = shared ? { ...made, start: await this.db.connectors.start(made) } : made;
			this.limit(at.id, "source", stmt.with.source_rate_limit);
			this.register(source);
			return "CREATE_SOURCE";
		}
		if (watermarks.some((w) => !w.withTtl) && !appendOnly)
			throw refused("Defining watermarks on table requires the table to be append only.", "Use the key words `APPEND ONLY`");
		const ttlColumn = watermarks.find((w) => w.withTtl)?.column;
		const keepSeconds = stmt.with.retention_seconds === undefined ? undefined : Number(stmt.with.retention_seconds);
		if (keepSeconds !== undefined) {
			if (!Number.isInteger(keepSeconds) || keepSeconds < 1)
				throw invalidParam("retention_seconds", "retention_seconds must be a number of seconds");
			if (!appendOnly && !this.session.settings.flag("unsafe_enable_storage_retention_for_non_append_only_tables")) {
				throw refused("Defining retention seconds on table requires the table to be append only.", "Use the key words `APPEND ONLY`");
			}
		}
		if (stmt.versionColumns.length > 0 && conflict === "ignore")
			throw bindError("a version column needs ON CONFLICT OVERWRITE or DO UPDATE IF NOT NULL");
		const storedBy = primaryKey.length === 0 ? [rowId!] : [...new Set(primaryKey)];
		// Readers keep a row that has expired, also when another one with its key comes later.
		const streamKey = ttlColumn === undefined || appendOnly || storedBy.includes(ttlColumn) ? storedBy : [...storedBy, ttlColumn];
		const table: TableObject = {
			...base,
			kind: "table",
			key: storedBy.map((column): SortKey => ({ column, desc: false, nullsFirst: false })),
			streamKey,
			appendOnly,
			...(ttlColumn === undefined ? {} : { ttlColumn }),
			...(keepSeconds === undefined ? {} : { keepSeconds }),
			conflict,
			versionColumns,
			...(connector === undefined ? {} : { connector }),
			...(webhook === null ? {} : { webhook }),
			...(stmt.engine === undefined ? {} : { engine: stmt.engine }),
		};
		await this.db.connectors.check(table);
		this.limit(at.id, "source", stmt.with.source_rate_limit);
		this.limit(at.id, "dml", stmt.with.dml_rate_limit);
		await this.start(table, this.db.definitions.table(this.session, table));
		if (plannedRows === null) return "CREATE_TABLE";
		const { ingest } = this.cluster.job(table.id);
		await this.session.write(
			table,
			plannedRows.rows.map((r) => ingest!.complete([...r, null])),
		);
		return `INSERT 0 ${plannedRows.rows.length}`;
	}

	/** Runs the job of an object and adds it to the catalog. */
	private async start(
		o: Exclude<CatalogObject, { kind: "view" | "function" | "aggregate" | "connection" | "secret" | "source" }>,
		definition: Definition,
		options: { readonly background?: boolean; readonly order?: ReadonlyMap<number, number> } = {},
	): Promise<void> {
		const { background = false, order } = options;
		for (const id of "dependsOn" in o ? o.dependsOn : []) {
			const from = this.catalog.object(id);
			if (from.database !== o.database && ["table", "materialized view"].includes(from.kind) && !this.isSubscribed(from.id))
				throw denied("Some upstream tables are not subscribed");
			if (from.kind === "materialized view" && from.refreshSeconds !== undefined)
				throw refused("creating streaming jobs on batch refresh materialized views is not supported");
		}
		for (const id of [...("dependsOn" in o ? o.dependsOn : []), ...(o.kind === "subscription" ? [o.relation] : [])]) {
			if (this.db.isBeingMade(id))
				throw new RisingWaveError(SqlState.UndefinedTable, `table or source not found: ${this.catalog.object(id).name}`, {
					hint: "It is still being created. WAIT returns when all are ready.",
				});
		}
		// Holds the name while the job loads.
		this.register(background ? { ...o, background } : o);
		try {
			await this.db.launch(o, definition, {
				background,
				...(background ? {} : { check: () => this.session.check() }),
				...(order === undefined ? {} : { order }),
			});
		} catch (error) {
			if (!this.cluster.closed) this.catalog.remove(o.id);
			throw error;
		}
	}

	// ---- views ----

	async createView(stmt: Of<"createView">): Promise<string> {
		const tag = stmt.materialized ? "CREATE_MATERIALIZED_VIEW" : "CREATE_VIEW";
		if (stmt.orReplace) throw notSupported(`CREATE OR REPLACE ${stmt.materialized ? "MATERIALIZED VIEW" : "VIEW"}`);
		const at = this.place(stmt.name, stmt.ifNotExists, stmt.materialized ? "materialized view" : "view");
		if (at === null) return tag;
		const base = { ...at, ...this.context(), sql: normalizeSql(stmt.sql), query: stmt.query };
		if (!stmt.materialized) {
			const binder = new Binder(this.session);
			const bound = binder.relationOf(binder.query(stmt.query));
			if (stmt.columns.length > 0 && stmt.columns.length !== bound.columns.length)
				throw new RisingWaveError(SqlState.SyntaxError, "number of column names does not match number of columns");
			const columns = bound.columns.map((c, i) => ({ name: stmt.columns[i] ?? c.name, type: c.type, hidden: false }));
			for (const c of columns) checkName(c.name);
			const view: ViewObject = { ...base, kind: "view", columns, dependsOn: [...binder.dependsOn] };
			this.register(view);
			return tag;
		}
		const planned = this.db.definitions.query(this.session, stmt.query, {
			names: stmt.columns,
			onClose: stmt.emitOnWindowClose,
			label: at.name,
		});
		checkUnique(planned.columns.filter((c) => !c.hidden));
		const {
			"refresh.interval.sec": every,
			resource_group: _,
			"cloud.serverless_backfill_enabled": __,
			source_rate_limit,
			backfill_rate_limit,
			backfill_order,
			...unknown
		} = stmt.with;
		if (Object.keys(unknown).length > 0)
			throw bindError(
				`unexpected options in WITH clause: [${Object.keys(unknown)
					.map((k) => `"${k}"`)
					.join(", ")}]`,
			);
		const refreshSeconds = every === undefined ? undefined : Number(every);
		if (refreshSeconds !== undefined) {
			if (!Number.isInteger(refreshSeconds) || refreshSeconds < 1)
				throw invalidParam("refresh.interval.sec", "refresh.interval.sec must be a number of seconds");
			if (planned.dependsOn.some((id) => this.catalog.object(id).kind === "source"))
				throw bindError("batch refresh materialized views must not depend on sources");
		}
		const view: MaterializedViewObject = {
			...base,
			...relationOf(planned),
			kind: "materialized view",
			emitOnWindowClose: stmt.emitOnWindowClose,
			watermarkColumns: planned.watermarkColumns,
			dependsOn: planned.dependsOn,
			...(refreshSeconds === undefined ? {} : { refreshSeconds }),
		};
		// A limit that the source was made with counts, whatever the session says.
		const given = planned.dependsOn
			.map((id) => this.catalog.object(id))
			.find((o) => o.kind === "source" && !o.shared && o.with.source_rate_limit !== undefined);
		this.limit(
			view.id,
			"source",
			source_rate_limit ?? (given === undefined ? undefined : String(this.catalog.rateLimits.get(given.id)?.source ?? "default")),
		);
		this.limit(view.id, "backfill", backfill_rate_limit);
		const order = this.loadOrder(backfill_order, planned.dependsOn);
		await this.background((background) => this.start(view, this.db.definitions.view(this.session, view, planned), { background, order }));
		return tag;
	}

	/** Reads `FIXED(a -> b)`: which relations are loaded before others. */
	private loadOrder(option: SqlOption | undefined, used: readonly number[]): Map<number, number> {
		const levels = new Map<number, number>();
		const fixed = /^fixed\s*\((.*)\)$/is.exec(String(option ?? ""));
		if (fixed === null) return levels;
		const edges = fixed[1]!.split(",").map((edge) => {
			const ends = edge.split("->").map((name) => {
				const path = [...name.matchAll(/"((?:[^"]|"")*)"|([^\s."]+)/g)].map((m) => m[1]?.replaceAll('""', '"') ?? m[2]!.toLowerCase());
				const { id } = this.catalog.relation(["table", "materialized view", "source"], path, this.session);
				if (!used.includes(id)) throw bindError(`Table or source '${path.join(".")}' specified in backfill_order is not used in the query`);
				return id;
			});
			if (ends.length !== 2) throw bindError(`invalid backfill order: ${edge.trim()}`);
			return ends as [number, number];
		});
		for (let round = 0, changed = true; changed; round++) {
			if (round > edges.length) throw bindError("Backfill order strategy has a cycle");
			changed = false;
			for (const [before, after] of edges) {
				const least = (levels.get(before) ?? 0) + 1;
				if ((levels.get(after) ?? 0) >= least) continue;
				levels.set(after, least);
				changed = true;
			}
		}
		return levels;
	}

	/** Stops making materialized views, indexes and sinks. */
	async cancel(ids: readonly number[]): Promise<void> {
		for (const { id } of this.db.creating().filter((c) => ids.includes(c.id))) {
			this.mustOwn(this.catalog.object(id));
			await this.db.removeAll([id]);
		}
	}

	/** Runs a statement that takes long. With `background_ddl` it goes on after the statement has returned. */
	private async background(run: (background: boolean) => Promise<void>): Promise<void> {
		if (!this.session.settings.flag("background_ddl")) return run(false);
		this.db.inBackground(run(true));
	}

	async createIndex(stmt: Of<"createIndex">): Promise<string> {
		const table = this.catalog.relation(["table", "materialized view"], stmt.table, this.session);
		this.mustOwn(table);
		const binder = new Binder(this.session);
		const bind = (e: Parameters<Binder["bind"]>[0]) =>
			binder.overTable(scopeColumns(table.columns), table.name, null, () => typed(binder.bind(e)));
		const columns: ColumnInfo[] = [];
		const tableColumns: (number | null)[] = [];
		const key: SortKey[] = [];
		const add = (e: BoundExpr, name: string, sql: string): number => {
			if (e.kind === "input") {
				const known = tableColumns.indexOf(e.index);
				if (known !== -1) return known;
				tableColumns.push(e.index);
				return columns.push(table.columns[e.index]!) - 1;
			}
			let unique = name;
			for (let i = 1; columns.some((c) => c.name === unique); i++) unique = `${name}_${i}`;
			tableColumns.push(null);
			return columns.push({ name: unique, type: e.type, hidden: false, generatedSql: sql }) - 1;
		};
		const vector = stmt.method !== undefined && stmt.method !== "default";
		if (vector) checkVectorIndex(table, stmt);
		for (const c of stmt.columns) {
			const e = bind(c.expr);
			if (vector && e.type.kind !== "vector") throw bindError(`vector index must be defined on column of Vector type, but got ${e.type}`);
			const at = add(e, columnName(c.expr) ?? "expr", c.sql);
			refuseVariantKey([columns[at]!]);
			if (!key.some((k) => k.column === at)) key.push({ column: at, desc: c.desc, nullsFirst: c.nullsFirst ?? c.desc });
		}
		const keys = columns.length;
		for (const [i, e] of stmt.distributedBy.entries()) {
			const known = bind(e);
			const place =
				known.kind === "input"
					? tableColumns.indexOf(known.index)
					: columns.findIndex(
							(c, k) =>
								tableColumns[k] === null &&
								c.generatedSql === stmt.columns[k]?.sql &&
								JSON.stringify(bind(stmt.columns[k]!.expr)) === JSON.stringify(known),
						);
			if (place !== i) throw bindError("Distributed by columns should be a prefix of index columns");
		}
		const name = stmt.name ?? [
			...stmt.table.slice(0, -1),
			this.freeName(
				table,
				stmt.columns.map((c) => columnName(c.expr) ?? "expr"),
			),
		];
		const at = this.place(
			name.length === 1 && stmt.table.length > 1 ? [...stmt.table.slice(0, -1), ...name] : name,
			stmt.ifNotExists,
			"index",
		);
		if (at === null) return "CREATE_INDEX";
		const include =
			stmt.include.length > 0 ? stmt.include.map((n) => this.columnOf(table, n)) : table.columns.flatMap((c, i) => (c.hidden ? [] : [i]));
		for (const c of include) add({ kind: "input", index: c, type: table.columns[c]!.type }, table.columns[c]!.name, "");
		const last = columns.length;
		for (const c of table.streamKey) {
			const i = add({ kind: "input", index: c, type: table.columns[c]!.type }, table.columns[c]!.name, "");
			if (i >= last) columns[i] = { ...columns[i]!, name: `${table.name}.${columns[i]!.name}`, hidden: true };
			if (!key.some((k) => k.column === i)) key.push({ column: i, desc: false, nullsFirst: false });
		}
		const index: IndexObject = {
			...at,
			owner: table.owner,
			...this.context(),
			kind: "index",
			sql: normalizeSql(stmt.sql),
			columns: columns.map(({ defaultSql: _, notNull: __, ...c }) => c),
			key,
			streamKey: table.streamKey.map((c) => tableColumns.indexOf(c)),
			appendOnly: table.appendOnly,
			table: table.id,
			tableColumns,
			...(table.ttlColumn === undefined ? {} : { ttlColumn: tableColumns.indexOf(table.ttlColumn) }),
			...(table.keepSeconds === undefined ? {} : { keepSeconds: table.keepSeconds }),
			dependsOn: [table.id],
			keyCount: keys,
			...(vector ? { vector: { column: 0, distance: String(stmt.with.distance_type) } } : {}),
		};
		const exprs = this.db.definitions.indexExprs(this.session, index, table);
		this.limit(index.id, "backfill", stmt.with.backfill_rate_limit);
		await this.background((background) => this.start(index, this.db.definitions.index(this.session, index, table, exprs), { background }));
		return "CREATE_INDEX";
	}

	private freeName(table: StoredRelation, columns: readonly string[]): string {
		const { relations } = this.catalog.schema(table.database, table.schema);
		const base = `${table.name}_${columns.join("_")}_idx`;
		let name = base;
		for (let i = 1; relations.has(name); i++) name = `${base}${i}`;
		return name;
	}

	private columnOf(o: { readonly name: string; readonly columns: readonly ColumnInfo[] }, name: string): number {
		const i = o.columns.findIndex((c) => c.name === name);
		if (i === -1) throw new RisingWaveError(SqlState.UndefinedColumn, `column "${name}" of relation "${o.name}" does not exist`);
		return i;
	}

	// ---- sinks and subscriptions ----

	async createSink(stmt: CreateSink): Promise<string> {
		if (stmt.replace) return this.replaceSink(stmt);
		const at = this.place(stmt.name, stmt.ifNotExists, "sink");
		if (at === null) return "CREATE_SINK";
		const { sink, planned } = await this.sinkOf(stmt, at);
		this.limit(sink.id, "backfill", stmt.with.backfill_rate_limit);
		this.limit(sink.id, "sink", stmt.with.sink_rate_limit);
		const order = this.loadOrder(stmt.with.backfill_order, planned.dependsOn);
		await this.background((background) => this.start(sink, this.db.definitions.sink(this.session, sink, planned), { background, order }));
		return "CREATE_SINK";
	}

	/** Puts a sink in the place of the one with the same name. It delivers what changes from now on. */
	private async replaceSink(stmt: CreateSink): Promise<string> {
		if (stmt.ifNotExists) throw bindError("REPLACE SINK does not support IF NOT EXISTS");
		if (stmt.from === undefined) throw notSupported("REPLACE SINK of a query", "Use REPLACE SINK name FROM existing_relation.");
		if (stmt.into !== undefined) throw notSupported("REPLACE SINK INTO TABLE");
		const options = stmt.with;
		if (isTrue(options["auto.schema.change"]))
			throw notSupported("REPLACE SINK with auto schema change", "Drop the sink and create it again.");
		if (options.since_timestamp !== undefined) throw notSupported("REPLACE SINK with since_timestamp");
		if (options.snapshot !== undefined && String(options.snapshot).toLowerCase() !== "false")
			throw bindError("REPLACE SINK must not enable snapshot backfill");
		const old = this.catalog.relation("sink", stmt.name, this.session);
		this.mustOwn(old);
		if (this.db.isBeingMade(old.id)) throw notFound("sink", stmt.name);
		if (old.into !== undefined) throw notSupported("REPLACE SINK INTO TABLE");
		if (isTrue(old.options["auto.schema.change"]))
			throw notSupported("REPLACE SINK with auto schema change", "Drop the sink and create it again.");
		const { sink, planned } = await this.sinkOf(
			{ ...stmt, with: { ...options, snapshot: "false" }, sql: stmt.sql.replace(/^replace/i, "CREATE") },
			{ ...old, id: this.catalog.allocate() },
		);
		await this.db.runner.drain(old.id);
		this.db.succeed(old, sink, this.db.definitions.sink(this.session, sink, planned));
		this.limit(sink.id, "sink", options.sink_rate_limit);
		return "CREATE_SINK";
	}

	/** A sink as a statement describes it, and the plan of its query. */
	private async sinkOf(stmt: CreateSink, at: Placed): Promise<{ sink: SinkObject; planned: PlannedQuery }> {
		const given = stmt.with["auto.schema.change"];
		const follows = isTrue(given);
		if (given !== undefined && !follows && String(given).toLowerCase() !== "false")
			throw invalidParam("auto.schema.change", `invalid value ${String(given)} of 'auto.schema.change' option, expect true or false`);
		if (follows) {
			if (stmt.from === undefined) throw bindError("auto schema change not supported for CREATE SINK AS QUERY");
			if (stmt.into !== undefined) throw bindError("auto schema change not supported for sink-into-table");
		}
		if (stmt.into !== undefined && stmt.with.connector !== undefined)
			throw bindError("In the case of sinking into table, the 'connector' parameter should not be provided.");
		if (stmt.with.since_timestamp !== undefined) {
			if (stmt.into !== undefined) throw bindError("`since_timestamp` does not support `CREATE SINK INTO TABLE`");
			await this.session.evaluate(
				new Binder(this.session).cast(
					{ kind: "literal", value: String(stmt.with.since_timestamp), type: DataType.varchar },
					DataType.timestamptz,
				),
			);
			if (stmt.with.snapshot !== "false") throw bindError("`since_timestamp` requires `snapshot = false`");
			throw notSupported("since_timestamp", "Use `snapshot = false` alone, which starts with the changes from now on.");
		}
		const query = stmt.query ?? readAll(stmt.from!);
		const planned = this.db.definitions.query(this.session, query, {
			onClose: stmt.emitOnWindowClose,
			label: at.name,
			nameless: stmt.columns.length > 0 || stmt.into !== undefined,
		});
		const shown = planned.columns.filter((c) => !c.hidden);
		const target = stmt.into === undefined ? undefined : this.catalog.relation("table", stmt.into, this.session);
		const connector = target === undefined ? String(stmt.with.connector ?? "") : "table";
		if (connector === "") throw bindError("missing field `connector` in the WITH clause of CREATE SINK");
		const options = this.db.connectors.merged(this.session, stmt.with);
		const format = stmt.format?.format.toLowerCase();
		const type = this.db.connectors.kindOfSink(
			options,
			format === undefined ? undefined : { format, options: stmt.format!.options },
			planned.appendOnly,
		);
		let intoColumns: number[] | undefined;
		if (target !== undefined) {
			this.catalog.require(this.session.user, target, "table", "insert");
			const free = target.columns.flatMap((c, i) => (c.hidden || c.generatedSql !== undefined ? [] : [i]));
			intoColumns = stmt.columns.length > 0 ? stmt.columns.map((n) => this.columnOf(target, n)) : free.slice(0, shown.length);
			if (intoColumns.length < shown.length)
				throw bindError("The columns of the sink and table do not match: INSERT has more expressions than target columns");
			if (intoColumns.length > shown.length) throw bindError("INSERT has more target columns than expressions");
			for (const [i, c] of intoColumns.entries())
				castAssign(this.session, { kind: "input", index: i, type: shown[i]!.type }, target.columns[c]!.type);
			if (type !== "append-only" && target.appendOnly) {
				throw bindError(
					"Only append-only sinks can sink to a append only table. please try to add type = 'append-only' in the with option. e.g. create sink s into t as select * from t1 with (type = 'append-only')",
				);
			}
			if (type !== "append-only" && target.primaryKey.length === 0) {
				throw bindError(
					"Only append-only sinks can sink to a table without primary keys. please try to add type = 'append-only' in the with option. e.g. create sink s into t as select * from t1 with (type = 'append-only')",
				);
			}
		}
		const pk = String(stmt.with.primary_key ?? "")
			.split(",")
			.map((s) => s.trim())
			.filter((s) => s !== "");
		const primaryKey =
			pk.length > 0
				? pk.map((n) => this.columnOf({ name: at.name, columns: shown }, n))
				: planned.streamKey.filter((k) => k < shown.length);
		const { id, database, schema, name, owner, createdAt } = at;
		const sink: SinkObject = {
			id,
			database,
			schema,
			name,
			owner,
			createdAt,
			...this.context(),
			kind: "sink",
			sql: normalizeSql(stmt.sql),
			columns: planned.columns,
			query,
			dependsOn: planned.dependsOn,
			connector,
			options,
			format: format ?? "",
			encode: stmt.format?.encode.toLowerCase() ?? "",
			encodeOptions: stmt.format?.options ?? {},
			...(stmt.format?.keyEncode === undefined ? {} : { keyEncode: stmt.format.keyEncode.toLowerCase() }),
			type,
			primaryKey,
			streamKey: planned.streamKey,
			emitOnWindowClose: stmt.emitOnWindowClose,
			...(target === undefined ? {} : { into: target.id, intoColumns: intoColumns! }),
		};
		if (connector === "kafka" && format === undefined && options.type !== undefined)
			this.session.notice("NOTICE", "Consider using the newer syntax `FORMAT ... ENCODE ...` instead of `type = '...'`.");
		await this.db.connectors.checkSink(sink);
		if (options.snapshot === "false" && planned.builder.operators.some((o) => o.states.length > 0))
			throw bindError("`snapshot = false` is not possible for a query that joins, groups or orders rows");
		if (follows) this.mustFollow(sink);
		return { sink, planned };
	}

	/** Checks that a sink can take over the columns that its table gets. */
	private mustFollow(sink: SinkObject): void {
		const table = this.catalog.object(sink.dependsOn[0]!);
		if (table.kind !== "table") throw bindError(`auto schema change is supported only on TABLE, but got ${KIND_NAMES[table.kind]}`);
		if (table.database !== sink.database) throw bindError("auto schema change sinks do not support cross-database tables");
		const made = table.columns.find((c) => !c.hidden && c.generatedSql !== undefined);
		if (made !== undefined)
			throw bindError(
				`auto schema change is not supported for tables with visible generated columns or visible system columns, but found column ${made.name}`,
			);
		const names = (o: SinkObject | TableObject) => o.primaryKey.map((k) => o.columns[k]!.name).join();
		if (names(sink) !== names(table) && !(table.primaryKey.length === 0 && sink.options.primary_key === undefined))
			throw bindError("sink with auto schema change should have same pk as upstream table");
		if (this.db.connectors.sink(sink.connector).followsSchema !== true)
			throw refused(`${sink.connector} sink does not support schema change`);
	}

	/** The sinks that take over the columns of a table when they change. */
	private followers(table: TableObject): SinkObject[] {
		return this.catalog
			.dependents(table.id)
			.filter((o): o is SinkObject => o.kind === "sink" && isTrue(o.options["auto.schema.change"]) && o.dependsOn.includes(table.id));
	}

	/** Gives sinks the columns that their table has now. */
	private follow(sinks: readonly SinkObject[]): void {
		for (const old of sinks) {
			const planned = this.db.definitions.query(this.session, old.query, { label: old.name });
			const sink: SinkObject = {
				...old,
				id: this.catalog.allocate(),
				columns: planned.columns,
				streamKey: planned.streamKey,
				primaryKey: old.primaryKey.map((k) => planned.columns.findIndex((c) => c.name === old.columns[k]!.name)),
			};
			this.db.succeed(
				old,
				sink,
				this.db.definitions.sink(this.session, { ...sink, options: { ...sink.options, snapshot: "false" } }, planned),
			);
		}
	}

	async createSubscription(stmt: Of<"createSubscription">): Promise<string> {
		const relation = this.catalog.relation(["table", "materialized view"], stmt.from, this.session);
		this.catalog.require(this.session.user, relation, relation.kind, "select");
		const at = this.place(stmt.name, stmt.ifNotExists, "subscription");
		if (at === null) return "CREATE_SUBSCRIPTION";
		const text = stmt.with.retention;
		if (text === undefined) throw bindError("Retention is required");
		const retention = this.session.interval(String(text));
		const subscription: SubscriptionObject = {
			...at,
			kind: "subscription",
			sql: normalizeSql(stmt.sql),
			relation: relation.id,
			retentionSeconds: Number(retention.total() / 1_000_000n) || 24 * HOUR,
		};
		await this.start(subscription, this.db.subscriptions.define(subscription));
		return "CREATE_SUBSCRIPTION";
	}

	// ---- others ----

	createSchema(stmt: Of<"createSchema">): string {
		const name = stmt.name.at(-1)!;
		const database = stmt.name.length > 1 ? stmt.name.at(-2)! : this.session.database;
		if (name.startsWith("pg_") || (SYSTEM_SCHEMAS as readonly string[]).includes(name)) {
			throw new RisingWaveError(SqlState.InvalidSchemaName, `unacceptable schema name "${name}"`, {
				detail: `The prefix "pg_" is reserved for system schemas.`,
			});
		}
		if (stmt.ifNotExists && this.catalog.database(database).schemas.has(name))
			this.session.notice("NOTICE", `schema "${name}" already exists, skipping`);
		else {
			this.catalog.require(this.session.user, this.catalog.database(database), "database", "create");
			if (stmt.owner !== undefined) this.checkUser(stmt.owner);
			const schema = this.catalog.addSchema(database, name, stmt.owner ?? this.session.user);
			this.catalog.access.created(schema.id, "schema", schema.owner, database, null);
		}
		return "CREATE_SCHEMA";
	}

	createDatabase(stmt: Of<"createDatabase">): string {
		if (!this.self.superuser && !this.self.createDb) throw denied("permission denied to create database");
		const { resource_group, barrier_interval_ms, checkpoint_frequency, ...unknown } = stmt.with;
		const [wrong] = Object.keys(unknown);
		if (wrong !== undefined) throw bindError(`unexpected option "${wrong}" of a database`);
		if (stmt.ifNotExists && this.catalog.databases.has(stmt.name)) {
			this.session.notice("NOTICE", `database "${stmt.name}" already exists, skipping`);
			return "CREATE_DATABASE";
		}
		const db = this.cluster.createDatabase(stmt.name, this.session.user);
		if (resource_group !== undefined) this.tune(db, "resource_group", String(resource_group));
		if (barrier_interval_ms !== undefined) this.tune(db, "barrier_interval_ms", String(barrier_interval_ms));
		if (checkpoint_frequency !== undefined) this.tune(db, "checkpoint_frequency", String(checkpoint_frequency));
		return "CREATE_DATABASE";
	}

	/** Notes a setting of a database. All databases share their epochs, so it is only kept for those who ask. */
	private tune(db: CatalogDatabase, name: "barrier_interval_ms" | "checkpoint_frequency" | "resource_group", value: string): void {
		if (name === "resource_group") db.resource_group = value.toLowerCase() === "default" ? undefined : value;
		else if (value.toLowerCase() === "default") delete db[name];
		else if (/^[1-9]\d*$/.test(value)) db[name] = Number(value);
		else throw invalidParam(name, `invalid value "${value}": a whole number above 0 or DEFAULT is expected`);
	}

	createFunction(stmt: CreateFunction): string {
		const at = this.target(stmt.name);
		const language = (stmt.language ?? "sql").toLowerCase();
		const args = stmt.args.map((a) => ({ name: a.name ?? "", type: a.type }));
		const known = this.catalog
			.functionsNamed(stmt.name, this.session)
			.find((f) => f.args.length === args.length && f.args.every((a, i) => a.type.equals(args[i]!.type)));
		if (known !== undefined) {
			if (stmt.ifNotExists) return "CREATE_FUNCTION";
			if (!stmt.orReplace)
				throw new RisingWaveError(SqlState.DuplicateObject, `function with name ${at.name}(${args.map((a) => a.type).join(",")}) exists`);
			this.mustBeUnused(known);
		}
		const returns = stmt.returnsTable !== undefined ? tableType(stmt.returnsTable) : stmt.returns;
		if (returns === undefined) throw bindError("return type must be specified");
		if (language !== "sql" && [returns, ...args.map((a) => a.type)].some(hasVariant))
			throw notSupported("VARIANT in user-defined functions");
		const f: FunctionObject = {
			id: known?.id ?? this.catalog.allocate(),
			...at,
			owner: this.session.user,
			createdAt: this.cluster.now.value as bigint,
			kind: stmt.aggregate ? "aggregate" : "function",
			sql: normalizeSql(stmt.sql),
			args,
			returns,
			...(stmt.returnsTable === undefined ? {} : { returnsTable: stmt.returnsTable }),
			language,
			body: stmt.body ?? "",
			strict: stmt.alwaysNullOnNull,
			volatile: false,
			...(String(stmt.with.batch) === "true" ? { batch: true } : {}),
		};
		this.db.functions.check(this.session, f, stmt);
		if (known !== undefined) this.catalog.replace(f);
		else this.register(f);
		return stmt.aggregate ? "CREATE_AGGREGATE" : "CREATE_FUNCTION";
	}

	createSecret(stmt: Of<"createSecret">): string {
		const at = this.target(stmt.name);
		const backend = String(stmt.with.backend ?? "");
		if (backend !== "meta")
			throw bindError(backend === "" ? "secret backend is not specified in with clause" : `secret backend "${backend}" is not supported`);
		if (this.catalog.named("secret", stmt.name, this.session) !== undefined) {
			if (stmt.ifNotExists) return "CREATE_SECRET";
			throw new RisingWaveError(SqlState.DuplicateObject, `secret with name "${at.name}" exists`);
		}
		this.register({
			id: this.catalog.allocate(),
			...at,
			owner: this.session.user,
			createdAt: this.cluster.now.value as bigint,
			kind: "secret",
			sql: `CREATE SECRET ${at.name} WITH (backend = 'meta') AS '******'`,
			value: stmt.value,
		});
		return "CREATE_SECRET";
	}

	async createConnection(stmt: Of<"createConnection">): Promise<string> {
		const at = this.target(stmt.name);
		if (this.catalog.named("connection", stmt.name, this.session) !== undefined) {
			if (stmt.ifNotExists) return "CREATE_CONNECTION";
			throw new RisingWaveError(SqlState.DuplicateObject, `connection with name "${at.name}" exists`);
		}
		await this.db.connectors.checkConnection(this.session, stmt.with, { ...at, ...this.context(), owner: this.session.user });
		this.register({
			id: this.catalog.allocate(),
			...at,
			owner: this.session.user,
			createdAt: this.cluster.now.value as bigint,
			kind: "connection",
			sql: normalizeSql(stmt.sql),
			options: stmt.with,
		});
		return "CREATE_CONNECTION";
	}

	createUser(stmt: Of<"createUser">): string {
		const { users } = this.catalog;
		if (users.has(stmt.name)) throw new RisingWaveError(SqlState.DuplicateObject, `user "${stmt.name}" already exists`);
		if (stmt.name.startsWith("pg_")) throw new RisingWaveError(SqlState.InvalidName, `user name "${stmt.name}" is reserved`);
		const { options: o } = stmt;
		if (o.superuser === true && !this.self.superuser) throw denied("must be superuser to create superusers");
		if (!this.self.superuser && !this.self.createUser) throw denied("permission denied to create user");
		users.set(stmt.name, {
			id: this.catalog.allocate(),
			name: stmt.name,
			superuser: o.superuser ?? false,
			createDb: o.createDb ?? false,
			createUser: o.createUser ?? false,
			login: o.login ?? true,
			password: o.password === undefined || o.password === null || o.password === "" ? null : scramVerifier(o.password),
		});
		// There is no group for everybody, so a new user is let into the current database.
		this.catalog.access.grant(this.catalog.database(this.session.database).id, stmt.name, "connect", this.session.user, true);
		this.catalog.version++;
		return "CREATE_USER";
	}

	alterUser(stmt: Of<"alterUser">): string {
		const { users } = this.catalog;
		const user = users.get(stmt.name);
		if (user === undefined) throw notFound("user", [stmt.name]);
		const { options: o, rename } = stmt;
		if (user.name === "rwadmin") throw denied("rwadmin cannot be altered with admin option");
		const { self } = this;
		const ownPassword = user.name === self.name && rename === undefined && Object.keys(o).every((k) => k === "password");
		if (!self.superuser) {
			if (rename !== undefined) throw denied("must be superuser to rename users");
			if (user.superuser || o.superuser !== undefined)
				throw denied("must be superuser to alter superuser roles or change superuser attribute");
			if (!self.createUser && !ownPassword) throw denied("permission denied to alter user");
		}
		if (rename !== undefined) {
			if (user.name === self.name) throw new RisingWaveError(SqlState.ObjectInUse, "session user cannot be renamed");
			if (users.has(rename)) throw new RisingWaveError(SqlState.DuplicateObject, `user "${rename}" already exists`);
			this.renameUser(user.name, rename);
		}
		if (o.superuser !== undefined) user.superuser = o.superuser;
		if (o.createDb !== undefined) user.createDb = o.createDb;
		if (o.createUser !== undefined) user.createUser = o.createUser;
		if (o.login !== undefined) user.login = o.login;
		if (o.password !== undefined) user.password = o.password === null || o.password === "" ? null : scramVerifier(o.password);
		this.catalog.version++;
		return "UPDATE_USER";
	}

	/** Owners are kept by name. */
	private renameUser(from: string, to: string): void {
		const { catalog } = this;
		const user = catalog.users.get(from)!;
		catalog.users.delete(from);
		user.name = to;
		catalog.users.set(to, user);
		catalog.access.renameUser(from, to);
		for (const db of catalog.databases.values()) {
			if (db.owner === from) db.owner = to;
			for (const s of db.schemas.values()) if (s.owner === from) s.owner = to;
		}
		for (const o of catalog.objects.values()) if (o.owner === from) catalog.objects.set(o.id, { ...o, owner: to });
	}

	privileges(stmt: Of<"privileges">): string {
		const { catalog } = this;
		const { user } = this.session;
		for (const u of stmt.users) this.checkUser(u);
		if (stmt.by !== undefined) this.checkUser(stmt.by);
		const actions = actionsOf(stmt.object, stmt.actions);
		for (const o of stmt.schemas === undefined
			? stmt.names.map((n, i) => this.granted(stmt.object, n, stmt.args[i]))
			: this.allIn(stmt.object, stmt.schemas)) {
			for (const action of actions) {
				if (!catalog.allows(user, o, action, true))
					throw denied(`you do not have the grant option for ${action.toUpperCase()} on "${o.name}"`);
				for (const u of stmt.users) {
					if (stmt.grant) catalog.access.grant(o.id, u, action, user, stmt.option);
					else catalog.access.revoke(o.id, u, action, stmt.option);
				}
			}
		}
		catalog.version++;
		return stmt.grant ? "GRANT_PRIVILEGE" : "REVOKE_PRIVILEGE";
	}

	/** The object that a GRANT names. */
	private granted(
		object: ObjectKind,
		name: Name,
		args: readonly DataType[] | undefined,
	): { readonly id: number; readonly name: string; readonly owner: string } {
		const { catalog, session } = this;
		switch (object) {
			case "database":
				return catalog.database(name.at(-1)!);
			case "schema":
				return catalog.schema(name.length > 1 ? name.at(-2)! : session.database, name.at(-1)!);
			case "function":
			case "aggregate": {
				const f = this.functionOf(object, name, args);
				if (f === undefined) throw notFound(object, name);
				return f;
			}
			case "connection":
			case "secret": {
				const o = catalog.named(object, name, session);
				if (o === undefined) throw notFound(object, name);
				return o;
			}
			case "user":
				throw notSupported("privileges on users");
			case "table": {
				// The word TABLE can be left out, also for views and sources.
				const o = catalog.findRelation(name, session);
				if (o === undefined) throw notFound("table", name);
				if (o.kind === "table" || o.kind === "view") return o;
				throw new RisingWaveError(SqlState.DatatypeMismatch, `${o.name} is not a table`);
			}
			default:
				return catalog.relation(object, name, session);
		}
	}

	private allIn(object: ObjectKind, schemas: readonly Name[]): CatalogObject[] {
		const names = schemas.map((s) => this.catalog.schema(this.session.database, s.at(-1)!).name);
		return [...this.catalog.objects.values()].filter(
			(o) => o.kind === object && o.database === this.session.database && names.includes(o.schema),
		);
	}

	defaultPrivileges(stmt: Of<"defaultPrivileges">): string {
		const { catalog, session } = this;
		const { database, user } = session;
		const owners = stmt.owners ?? [user];
		for (const u of [...owners, ...stmt.users]) this.checkUser(u);
		if (!this.self.superuser && owners.some((o) => o !== user)) throw denied("Only superuser can alter default privileges for other users");
		const forSchemas = stmt.object === "schema";
		if (forSchemas && stmt.schemas !== undefined) throw bindError("cannot use IN SCHEMA clause when using GRANT/REVOKE ON SCHEMAS");
		const all = [...catalog.database(database).schemas.keys()].filter((s) => !(SYSTEM_SCHEMAS as readonly string[]).includes(s));
		const schemas = forSchemas ? [null] : (stmt.schemas?.map((s) => catalog.schema(database, s.at(-1)!).name) ?? all);
		for (const action of actionsOf(stmt.object, stmt.actions)) {
			for (const owner of owners)
				for (const schema of schemas)
					for (const u of stmt.users)
						catalog.access.setDefault(
							{ owner, database, schema, object: stmt.object, user: u, action, option: stmt.grant && stmt.option },
							stmt.grant,
							stmt.option,
						);
		}
		catalog.version++;
		return "ALTER_DEFAULT_PRIVILEGES";
	}

	comment(stmt: Of<"comment">): string {
		const path = stmt.object === "column" ? stmt.name.slice(0, -1) : stmt.name;
		const o = this.catalog.relation(["table", "source"], path, this.session);
		this.mustOwn(o);
		const text = stmt.comment === null || stmt.comment === "" ? {} : { description: stmt.comment };
		if (stmt.object === "table") {
			const { description: _, ...rest } = o;
			this.catalog.replace({ ...rest, ...text } as CatalogObject);
		} else {
			const at = this.columnOf(o, stmt.name.at(-1)!);
			const columns = o.columns.map((c, i) => {
				if (i !== at) return c;
				const { description: _, ...rest } = c;
				return { ...rest, ...text };
			});
			this.catalog.replace({ ...o, columns } as CatalogObject);
		}
		return "COMMENT";
	}

	// ---- DROP ----

	async drop(stmt: Of<"drop">): Promise<string> {
		const tag = `DROP_${stmt.object.toUpperCase().replaceAll(" ", "_")}`;
		for (const name of stmt.names) await this.dropOne(stmt, name);
		return tag;
	}

	private async dropOne(stmt: Of<"drop">, name: Name): Promise<void> {
		const { object, ifExists } = stmt;
		const label = name.join(".");
		const skip = (): void => {
			if (!ifExists) throw notFound(object, name);
			this.session.notice("NOTICE", `${object} "${label}" does not exist, skipping`);
		};
		switch (object) {
			case "database": {
				const db = this.catalog.databases.get(name.at(-1)!);
				if (db === undefined) return skip();
				if (db.name === this.session.database) throw new RisingWaveError(SqlState.ObjectInUse, "cannot drop the currently open database");
				this.mustOwnSchema(db);
				await this.db.removeAll([...this.catalog.objects.values()].filter((o) => o.database === db.name).map((o) => o.id));
				this.catalog.databases.delete(db.name);
				this.catalog.version++;
				return;
			}
			case "schema": {
				const schema = this.catalog.database(name.length > 1 ? name.at(-2)! : this.session.database).schemas.get(name.at(-1)!);
				if (schema === undefined) return skip();
				if ((SYSTEM_SCHEMAS as readonly string[]).includes(schema.name))
					throw new RisingWaveError(SqlState.InsufficientPrivilege, `cannot drop the system schema "${schema.name}"`);
				this.mustOwnSchema(schema);
				const inside = [
					...schema.relations.values(),
					...schema.connections.values(),
					...schema.secrets.values(),
					...[...schema.functions.values()].flat(),
				];
				if (inside.length > 0 && !stmt.cascade)
					throw new RisingWaveError(SqlState.DependentObjectsStillExist, "schema is not empty", {
						hint: "Use DROP SCHEMA ... CASCADE to drop the objects in it too.",
					});
				await this.db.removeAll(this.withDependents(inside));
				this.dropSchema(schema, name);
				return;
			}
			case "user":
				if (!this.catalog.users.has(name.at(-1)!)) return skip();
				this.dropUser(name.at(-1)!);
				this.catalog.version++;
				return;
			case "function":
			case "aggregate": {
				const f = this.functionOf(object, name, stmt.args);
				if (f === undefined) return skip();
				this.mustOwn(f);
				await this.removeWithDependents(f, object, stmt.cascade);
				return;
			}
			case "connection":
			case "secret": {
				const o = this.catalog.named(object, name, this.session);
				if (o === undefined) return skip();
				this.mustOwn(o);
				await this.removeWithDependents(o, object, stmt.cascade);
				return;
			}
		}
		const found = this.catalog.findRelation(name, this.session);
		if (found === undefined) return skip();
		if (found.kind !== object) {
			const other = KIND_NAMES[found.kind].toUpperCase();
			throw new RisingWaveError(
				SqlState.DatatypeMismatch,
				`Use \`DROP ${other}\` to drop ${/^[AEIOU]/.test(other) ? "an" : "a"} ${KIND_NAMES[found.kind]}.`,
			);
		}
		this.mustOwn(found);
		if (found.kind === "subscription" && this.remote(found.relation).length > 0 && !this.isSubscribed(found.relation, found.id)) {
			throw denied(`Referenced by ${this.remote(found.relation).length} cross-db objects.`);
		}
		await this.removeWithDependents(found, object, stmt.cascade);
	}

	/** The function with a name. The types of its arguments are needed when there are several. */
	private functionOf(object: "function" | "aggregate", name: Name, args: readonly DataType[] | undefined): FunctionObject | undefined {
		const all = this.catalog
			.functionsNamed(name, this.session)
			.filter(
				(f) =>
					f.kind === object && (args === undefined || (f.args.length === args.length && f.args.every((a, i) => a.type.equals(args[i]!)))),
			);
		if (all.length > 1)
			throw new RisingWaveError(SqlState.UndefinedFunction, `function name "${name.join(".")}" is not unique`, {
				hint: "Specify the argument list to select the function unambiguously.",
			});
		return all[0];
	}

	private mustBeUnused(f: FunctionObject): void {
		const { length } = this.catalog.dependents(f.id);
		if (length > 0)
			throw new RisingWaveError(
				SqlState.DependentObjectsStillExist,
				`function ${f.name} is used by ${length} other objects, so it cannot be changed`,
			);
	}

	private async removeWithDependents(found: CatalogObject, object: string, cascade: boolean): Promise<void> {
		const all = this.withDependents([found.id]);
		// The indexes of a table and the sinks into it go with it.
		const own = (o: CatalogObject) =>
			o === found || (o.kind === "index" && o.table === found.id) || (o.kind === "sink" && o.into === found.id);
		const others = all.filter((id) => !own(this.catalog.object(id)));
		if (others.length > 0 && !cascade) {
			throw new RisingWaveError(SqlState.DependentObjectsStillExist, `${object} used by ${others.length} other objects.`, {
				detail: others.map((id) => `${KIND_NAMES[this.catalog.object(id).kind]} ${this.catalog.object(id).name} depends on it`).join("\n"),
				hint: "Use DROP ... CASCADE to drop the dependent objects too.",
			});
		}
		if (all.some((id) => this.catalog.object(id).database !== found.database))
			throw denied(`Referenced by other objects in another database, please drop them manually`);
		await this.db.removeAll(all);
	}

	/** Tells whether the changes of a relation are kept, by a subscription other than the one given. */
	private isSubscribed(relation: number, except?: number): boolean {
		return [...this.catalog.objects.values()].some((o) => o.kind === "subscription" && o.relation === relation && o.id !== except);
	}

	/** Objects of other databases that read a relation. */
	private remote(relation: number): CatalogObject[] {
		const { database } = this.catalog.object(relation);
		return this.catalog.dependents(relation).filter((o) => o.database !== database);
	}

	private dropUser(name: string): void {
		const { catalog, self } = this;
		if (name === self.name) throw new RisingWaveError(SqlState.ObjectInUse, "current user cannot be dropped");
		if (name === "rwadmin") throw denied("rwadmin cannot be dropped");
		if (!self.superuser && (!self.createUser || catalog.users.get(name)!.superuser)) throw denied("permission denied to drop user");
		const owned =
			[...catalog.objects.values()].filter((o) => o.owner === name).length +
			[...catalog.databases.values()].filter((d) => d.owner === name || [...d.schemas.values()].some((s) => s.owner === name)).length;
		if (owned > 0)
			throw new RisingWaveError(SqlState.DependentObjectsStillExist, `user "${name}" cannot be dropped because it owns ${owned} objects`);
		catalog.users.delete(name);
		catalog.access.forgetUser(name);
	}

	private dropSchema(schema: Schema, name: Name): void {
		this.catalog.database(name.length > 1 ? name.at(-2)! : this.session.database).schemas.delete(schema.name);
		this.catalog.version++;
	}

	/** The objects and everything that uses them, users first. */
	private withDependents(ids: readonly number[]): number[] {
		const out: number[] = [];
		const seen = new Set<number>();
		const visit = (id: number) => {
			if (seen.has(id)) return;
			seen.add(id);
			for (const d of this.catalog.dependents(id)) visit(d.id);
			out.push(id);
		};
		for (const id of ids) visit(id);
		return out;
	}

	// ---- ALTER ----

	async alter(stmt: Of<"alter">): Promise<string> {
		const tag = `ALTER_${stmt.object.toUpperCase().replaceAll(" ", "_")}`;
		const { action } = stmt;
		switch (stmt.object) {
			case "schema":
				return this.alterSchema(stmt.name, action, tag);
			case "database":
				return this.alterDatabase(stmt.name, action, tag);
			case "connection":
			case "secret":
			case "function":
			case "aggregate":
				return this.alterOther(stmt, tag);
			case "user":
				throw notSupported("this ALTER USER");
		}
		const found = this.catalog.findRelation(stmt.name, this.session);
		if (found === undefined) {
			if (!stmt.ifExists) throw notFound(stmt.object, stmt.name);
			this.session.notice("NOTICE", `${stmt.object} "${stmt.name.join(".")}" does not exist, skipping`);
			return tag;
		}
		if (found.kind === "table" && found.connector !== undefined && stmt.object === "source")
			throw notSupported("alter table with connector using ALTER SOURCE statement", "try to use ALTER TABLE instead");
		if (found.kind !== stmt.object)
			throw new RisingWaveError(SqlState.DatatypeMismatch, `"${stmt.name.join(".")}" is not a ${stmt.object}`);
		this.mustOwn(found);
		switch (action.kind) {
			case "rename":
				this.rename(found, action.to);
				return tag;
			case "setSchema":
				this.move(found, action.schema);
				return tag;
			case "owner":
				if (!this.catalog.users.has(action.to)) throw notFound("user", [action.to]);
				this.catalog.replace({ ...found, owner: action.to });
				for (const i of this.catalog.indexesOf(found.id)) this.catalog.replace({ ...i, owner: action.to });
				return tag;
			case "swap":
				this.swap(found, action.with);
				return tag;
			case "setParameter": {
				if (found.kind === "subscription" && action.name === "retention") return this.setRetention(found, action.value, tag);
				const limited = /^(source|backfill|dml|sink)_rate_limit$/.exec(action.name);
				if (limited !== null) {
					const what = limited[1] as RateLimit;
					if (what === "source" && found.kind === "materialized view")
						throw bindError("ALTER MATERIALIZED VIEW SET SOURCE_RATE_LIMIT is not supported");
					this.limit(found.id, what, action.value);
					// Each view on a source that is not shared reads it for itself.
					if (found.kind === "source" && !found.shared)
						for (const o of this.catalog.dependents(found.id)) this.limit(o.id, what, action.value);
					return tag;
				}
				if (found.kind === "source" && !found.shared && action.name === "parallelism") {
					throw bindError(
						"cannot alter parallelism of non-shared source.",
						"Use `ALTER MATERIALIZED VIEW` to alter the materialized view using the source instead.",
					);
				}
				const known = this.catalog.jobSettings.get(found.id);
				if (known === undefined || action.name !== "parallelism") return tag;
				const parallelism = parallelismText("parallelism", action.value);
				if (Number(parallelism) > known.maxParallelism)
					throw invalidParam(
						"parallelism",
						`specified parallelism ${parallelism} should not exceed max parallelism ${known.maxParallelism}`,
					);
				this.catalog.jobSettings.set(found.id, { ...known, parallelism: parallelism === "default" ? "adaptive" : parallelism });
				return tag;
			}
			case "query":
				this.alterQuery(found as MaterializedViewObject, action);
				return tag;
			case "watermark":
				if (found.kind !== "table") throw notSupported(`this change to a ${found.kind}`);
				await this.alterWatermark(found, action.def);
				return tag;
			case "addColumn":
			case "dropColumn":
			case "alterColumn":
			case "renameColumn":
				if (found.kind !== "table") {
					if (found.kind !== "source" || action.kind !== "addColumn") throw notSupported(`this change to a ${found.kind}`);
					return this.addSourceColumn(found, action, tag);
				}
				return this.alterTable(found, action, tag);
			case "refreshSchema":
				if (found.kind === "source") await this.refreshSource(found, found.connector.encodeOptions, found.sql);
				else if (found.kind === "table") await this.refreshTable(found);
				else throw notSupported(`this change to a ${found.kind}`);
				return tag;
			case "format": {
				if (found.kind !== "source") throw notSupported(`this change to a ${found.kind}`);
				const { connector } = found;
				const [format, encode] = [action.format.format, action.format.encode].map((n) => n.toLowerCase());
				if (format !== connector.format || encode !== connector.encode) {
					throw refused(
						`the original definition is FORMAT ${connector.format.toUpperCase()} ENCODE ${connector.encode.toUpperCase()}, and altering them is not supported yet`,
					);
				}
				await this.refreshSource(found, action.format.options, changeFormat(found.sql, action.sql));
				return tag;
			}
			case "dropConnector":
				if (found.kind !== "table") throw notSupported(`this change to a ${found.kind}`);
				await this.dropConnector(found);
				return tag;
			case "connector":
				await this.alterConnector(found, action.options);
				return tag;
			default:
				throw notSupported(`ALTER ${stmt.object.toUpperCase()} with this action`);
		}
	}

	/** Gives a view another query. It keeps its rows, and follows what changes from now on. */
	private alterQuery(view: MaterializedViewObject, { query, sql }: { readonly query: Query; readonly sql: string }): void {
		if (view.refreshSeconds !== undefined) throw bindError("ALTER MATERIALIZED VIEW is not supported for batch refresh materialized views");
		const [old] = parseSql(view.sql) as [Of<"createView">];
		const text = normalizeSql(`${view.sql.slice(0, old.queryAt[0])}${sql}${view.sql.slice(old.queryAt[1])}`);
		const planned = this.db.definitions.query(this.session, query, {
			names: old.columns,
			onClose: view.emitOnWindowClose,
			label: view.name,
		});
		const next: MaterializedViewObject = {
			...view,
			...this.context(),
			...relationOf(planned),
			sql: text,
			query,
			watermarkColumns: planned.watermarkColumns,
			dependsOn: planned.dependsOn,
			altered: true,
		};
		const plain = (v: MaterializedViewObject) =>
			JSON.stringify([v.columns.map((c) => [c.name, c.type.toString(), c.hidden]), v.key, v.streamKey]);
		if (plain(next) !== plain(view))
			throw notSupported(
				"incompatible altering on the target materialized view",
				"The new query must give the same columns, with the same key.",
			);
		const definition = this.db.definitions.view(this.session, next, planned);
		if (definition.operators.some((o) => o !== definition.materialize && o.states.length > 0)) {
			throw notSupported(
				"ALTER MATERIALIZED VIEW with a query that joins, groups or orders rows",
				"Create a new materialized view, and swap the names with ALTER MATERIALIZED VIEW ... SWAP WITH.",
			);
		}
		const { uses: _, ...rest } = next;
		this.db.redefine(this.withUses(rest), definition);
	}

	private async alterWatermark(table: TableObject, def: WatermarkDef): Promise<void> {
		if (table.webhook !== undefined) throw notSupported("ALTER WATERMARK on a table with webhook");
		const column = table.columns.findIndex((c) => c.name === def.column);
		const old = table.watermarks.find((w) => w.column === column);
		if (old === undefined) throw bindError(`no watermark defined on column "${def.column}" of table "${table.name}"`);
		if ((old.withTtl === true) !== (def.withTtl === true))
			throw refused("toggling WITH TTL via ALTER WATERMARK is not supported", "drop and recreate the table");
		columnExpr(this.session, def.sql, table.columns[column]!.type, table.columns, "watermark");
		const watermarks = table.watermarks.map((w) => (w === old ? { ...w, sql: def.sql } : w));
		await this.reshape({ ...table, watermarks, sql: changeWatermark(table.sql, def) }, (row) => row);
	}

	private setRetention(o: SubscriptionObject, value: string, tag: string): string {
		const text = value.replace(/^'(.*)'$/s, "$1");
		const seconds = Number(this.session.interval(text).total() / 1_000_000n);
		const quoted = `'${text.replaceAll("'", "''")}'`;
		this.catalog.replace({
			...o,
			retentionSeconds: seconds,
			sql: o.sql.replace(/\(retention = '(?:[^']|'')*'/, () => `(retention = ${quoted}`),
		});
		return tag;
	}

	private checkUser(name: string): void {
		if (!this.catalog.users.has(name)) throw notFound("user", [name]);
	}

	private alterSchema(name: Name, action: AlterAction, tag: string): string {
		const db = this.catalog.database(name.length > 1 ? name.at(-2)! : this.session.database);
		const schema = this.catalog.schema(db.name, name.at(-1)!);
		if ((SYSTEM_SCHEMAS as readonly string[]).includes(schema.name)) throw denied(`cannot alter the system schema "${schema.name}"`);
		this.mustOwnSchema(schema);
		if (action.kind === "owner") {
			this.checkUser(action.to);
			schema.owner = action.to;
		} else if (action.kind === "rename") {
			this.renameSchema(db.name, schema.name, action.to);
		} else if (action.kind === "swap") {
			const other = action.with.at(-1)!;
			this.catalog.schema(db.name, other);
			this.renameSchema(db.name, other, "\0swap");
			this.renameSchema(db.name, schema.name, other);
			this.renameSchema(db.name, "\0swap", schema.name);
		} else {
			throw notSupported("this change to a schema");
		}
		this.catalog.version++;
		return tag;
	}

	private renameSchema(database: string, from: string, to: string): void {
		const db = this.catalog.database(database);
		if (db.schemas.has(to)) throw new RisingWaveError(SqlState.DuplicateObject, `schema "${to}" already exists`);
		const schema = db.schemas.get(from)!;
		db.schemas.delete(from);
		db.schemas.set(to, { ...schema, name: to });
		for (const o of this.catalog.objects.values())
			if (o.database === database && o.schema === from) this.catalog.objects.set(o.id, { ...o, schema: to });
	}

	private alterDatabase(name: Name, action: AlterAction, tag: string): string {
		const db = this.catalog.database(name.at(-1)!);
		this.mustOwnSchema(db);
		if (action.kind === "owner") {
			this.checkUser(action.to);
			db.owner = action.to;
		} else if (action.kind === "rename") {
			if (db.name === this.session.database) throw new RisingWaveError(SqlState.ObjectInUse, "current database cannot be renamed");
			if (this.catalog.databases.has(action.to))
				throw new RisingWaveError(SqlState.DuplicateObject, `database "${action.to}" already exists`);
			this.catalog.databases.delete(db.name);
			this.catalog.databases.set(action.to, { ...db, name: action.to });
			for (const o of this.catalog.objects.values())
				if (o.database === db.name) this.catalog.objects.set(o.id, { ...o, database: action.to });
		} else if (
			action.kind === "setParameter" &&
			(action.name === "barrier_interval_ms" || action.name === "checkpoint_frequency" || action.name === "resource_group")
		) {
			this.tune(db, action.name, action.value);
		} else {
			throw notSupported("this change to a database");
		}
		this.catalog.version++;
		return tag;
	}

	private async alterOther(stmt: Of<"alter">, tag: string): Promise<string> {
		const { action, object } = stmt;
		const found =
			object === "function" || object === "aggregate"
				? this.functionOf(object, stmt.name, stmt.args)
				: this.catalog.named(object as "connection" | "secret", stmt.name, this.session);
		if (found === undefined) throw notFound(object, stmt.name);
		this.mustOwn(found);
		if (action.kind === "owner") {
			this.checkUser(action.to);
			this.catalog.replace({ ...found, owner: action.to });
		} else if (action.kind === "setSchema") {
			this.catalog.schema(found.database, action.schema);
			if (found.kind === "function" || found.kind === "aggregate") this.mustBeUnused(found);
			this.catalog.replace({ ...found, schema: action.schema });
		} else if (action.kind === "secret" && found.kind === "secret") {
			this.catalog.replace({ ...found, value: action.value });
		} else if (action.kind === "connector" && found.kind === "connection") {
			await this.alterConnection(found, action.options);
		} else {
			throw notSupported(`this change to a ${object}`);
		}
		return tag;
	}

	/** Changes options of a connection, and of all that is using it. */
	private async alterConnection(connection: ConnectionObject, changes: Readonly<Record<string, SqlOption>>): Promise<void> {
		const { connectors } = this.db;
		if (changes.connection !== undefined) throw bindError("ALTER CONNECTION CONNECTOR does not support nested CONNECTION references");
		const kind = String(connection.options.type).toLowerCase();
		for (const name of Object.keys(changes)) {
			if (kind !== "kafka" || connectors.source("kafka").alterable?.(name) !== true)
				throw bindError(`Field '${name}' is not allowed to be altered on the fly for connection: ${kind}`);
		}
		const options = { ...connection.options, ...changes };
		const users = this.catalog.dependents(connection.id);
		await connectors.checkConnection(this.session, options, { ...connection, ...this.context() });
		this.catalog.replace(this.withNamed({ ...connection, options, sql: changeOptions(connection.sql, changes) }));
		for (const o of users) if (o.kind === "table" || o.kind === "source" || o.kind === "sink") await this.reconnect(o, changes, o.sql);
	}

	/** The object after a change of its options, with the secrets noted that it names now. */
	private withNamed<T extends ConnectionObject | TableObject | SourceObject | SinkObject>(o: T): T {
		const { connectors } = this.db;
		const all =
			o.kind === "connection"
				? [o.options]
				: o.kind === "sink"
					? [o.options, o.encodeOptions]
					: [o.connector!.options, o.connector!.encodeOptions];
		for (const options of all) connectors.merged(this.session, options);
		return this.withUses({ ...o, uses: (o.uses ?? []).filter((id) => this.catalog.objects.get(id)?.kind !== "secret") });
	}

	/** Puts changed options of a connector to use. */
	private async reconnect(
		o: TableObject | SourceObject | SinkObject,
		changes: Readonly<Record<string, SqlOption>>,
		sql: string,
		own: Readonly<Record<string, SqlOption>> = {},
	): Promise<void> {
		const { connectors } = this.db;
		if (o.kind === "sink") {
			const next = this.withNamed({ ...o, options: { ...o.options, ...changes }, sql });
			await connectors.checkSink(next);
			this.catalog.replace(next);
			this.db.runner.restart(next.id);
			return;
		}
		const changed = { with: { ...o.with, ...own }, connector: { ...o.connector!, options: { ...o.connector!.options, ...changes } }, sql };
		if (o.kind === "source") {
			await this.changeSource(this.withNamed({ ...o, ...changed }));
			this.db.runner.refeed(this.catalog.object<SourceObject>(o.id));
			return;
		}
		const next: TableObject = this.withNamed({ ...o, ...changed });
		await connectors.check(next);
		await this.reshape(next, (row) => row);
	}

	private move(o: RelationObject, schema: string): void {
		this.catalog.schema(o.database, schema);
		if (o.schema === schema) return;
		this.catalog.checkFree(o.database, schema, o.name);
		const indexes = this.catalog.indexesOf(o.id);
		for (const i of indexes) this.catalog.checkFree(o.database, schema, i.name);
		this.db.renamer.qualify(o, schema);
		this.catalog.replace({ ...this.catalog.object(o.id), schema } as CatalogObject);
		// Indexes stay with their table.
		for (const i of indexes) this.catalog.replace({ ...this.catalog.object<IndexObject>(i.id), schema });
	}

	private rename(o: RelationObject, to: string): void {
		if (o.name === to) return;
		this.catalog.checkFree(o.database, o.schema, to);
		this.db.renamer.relation(o, to);
	}

	private swap(a: RelationObject, name: Name): void {
		const b = this.catalog.relation(a.kind, name, this.session);
		if (a.id === b.id) throw bindError(`cannot swap ${a.kind} "${a.name}" with itself`);
		const names = [a.name, b.name] as const;
		this.db.renamer.relation(a, "\0swap");
		this.db.renamer.relation(this.catalog.object<RelationObject>(b.id), names[0]);
		this.db.renamer.relation(this.catalog.object<RelationObject>(a.id), names[1]);
	}

	/** Reads the schema of the messages again. */
	private async schemaOf(o: SourceObject | TableObject, encodeOptions = o.connector!.encodeOptions): Promise<MessageSchema> {
		return (await this.db.connectors.schema({ ...o.connector!, encodeOptions }, o))!;
	}

	/** Gives a source the columns that the schema of its messages has got since. */
	private async refreshSource(source: SourceObject, encodeOptions: SourceSpec["encodeOptions"], sql: string): Promise<void> {
		if (encodeOptions["schema.registry"] === undefined && encodeOptions["schema.location"] === undefined)
			throw notSupported("altering a source without schema registry", "try `ALTER SOURCE .. ADD COLUMN ...` instead");
		const schema = await this.schemaOf(source, encodeOptions);
		const taken = new Set(source.connector.include.map((i) => i.column));
		const own = source.columns.filter((c, i) => !c.hidden && c.generatedSql === undefined && !taken.has(i));
		const has = (list: readonly ConnectorColumn[], c: ConnectorColumn) => list.some((x) => x.name === c.name && x.type.equals(c.type));
		const gone = own.filter((c) => !has(schema.columns, c));
		if (gone.length > 0)
			throw refused(
				`this altering statement will drop columns, which is not supported yet: ${gone.map((c) => `(${c.name}: ${c.type})`).join(", ")}`,
			);
		const added = schema.columns
			.filter((c) => !has(own, c))
			.map((c): ColumnInfo => ({ ...c, hidden: false, since: this.catalog.nextId - 1 }));
		const columns = [...source.columns, ...added];
		checkUnique(columns);
		await this.changeSource({
			...source,
			connector: { ...source.connector, encodeOptions },
			columns,
			sql: added.reduce((text, c) => changeColumn(text, c.name, c), sql),
		});
	}

	private async changeSource(next: SourceObject): Promise<void> {
		await this.db.connectors.check(next);
		this.catalog.replace(next);
	}

	/** Gives a table the columns that the schema of its messages has now. */
	private async refreshTable(table: TableObject): Promise<void> {
		const { connector } = table;
		if (connector === undefined || !hasSchema(connector.encode, connector.encodeOptions))
			throw refused("tables without schema registry cannot be refreshed", "try `ALTER TABLE .. ADD/DROP COLUMN ...` instead");
		const schema = await this.schemaOf(table);
		const taken = new Set(connector.include.map((i) => i.column));
		const isOwn = (c: ColumnInfo, i: number) => !c.hidden && !taken.has(i);
		const generated = table.columns.filter((c, i) => isOwn(c, i) && c.generatedSql !== undefined);
		const own = [
			...schema.columns.map((c): ColumnInfo => {
				const old = table.columns.find((o, i) => o.name === c.name && isOwn(o, i) && o.generatedSql === undefined);
				if (old === undefined) return { ...c, hidden: false, since: this.catalog.nextId - 1 };
				return old.type.equals(c.type)
					? old
					: { ...old, type: c.type, before: [...(old.before ?? []), { type: old.type, last: this.catalog.nextId - 1 }] };
			}),
			...generated,
		];
		checkUnique(own);
		for (const g of generated) {
			try {
				this.checkColumns([...own.filter((c) => c.generatedSql === undefined), g]);
			} catch (error) {
				throw bindError(
					`failed to refresh schema because some of the columns to drop are referenced by a generated column "${g.name}"`,
					`Drop it first. ${messageOf(error)}`,
				);
			}
		}
		await this.remodel(table, [...own, ...table.columns.filter((c, i) => !isOwn(c, i))], arrange(table.sql, own));
	}

	/** Lets a table go on without its connector. It keeps its rows. */
	private async dropConnector(table: TableObject): Promise<void> {
		const { connector, ...rest } = table;
		if (connector === undefined) throw bindError(`Table ${table.name} is not associated with a connector`);
		const kept = Object.fromEntries(
			Object.entries(table.with).filter(([name]) => name === "commit_checkpoint_interval" || name === "retention_seconds"),
		);
		const included = connector.include.map((i) => table.columns[i.column]!).reverse();
		await this.reshape({ ...rest, with: kept, sql: withoutConnector(table.sql, included, kept) }, (row) => row);
	}

	/** Changes options of a connector while it is in use. */
	private async alterConnector(o: RelationObject, changes: Readonly<Record<string, SqlOption>>): Promise<void> {
		const { connectors } = this.db;
		if (o.kind !== "table" && o.kind !== "source" && o.kind !== "sink") throw notSupported(`this change to a ${o.kind}`);
		if (o.kind === "table" && o.connector === undefined) throw bindError("Only table with connector can use ALTER TABLE CONNECTOR syntax.");
		if (o.kind === "sink" && o.into !== undefined) throw bindError("a sink into a table has no connector");
		const connector = o.kind === "sink" ? o.connector : o.connector!.connector;
		const { alterable } = o.kind === "sink" ? connectors.sink(connector) : connectors.source(connector);
		if (changes.connection !== undefined) throw bindError(`ALTER ${o.kind.toUpperCase()} CONNECTOR does not support CONNECTION`);
		const [create] = parseSql(o.sql) as [Of<"createTable"> | CreateSink];
		const given = create.with;
		if (given.connection !== undefined) {
			const { connection: _, ...own } = given;
			const all = connectors.merged(this.session, given);
			if (Object.keys(changes).some((name) => all[name] !== undefined && own[name] === undefined))
				throw bindError("Cannot alter connector properties that are set by CONNECTION.");
		}
		for (const name of Object.keys(changes)) {
			if (alterable?.(name) !== true)
				throw bindError(
					`Field '${name}' is not allowed to be altered on the fly for ${o.kind === "sink" ? "sink" : "connector"}: ${connector}`,
				);
		}
		const named = Object.fromEntries(
			Object.entries(changes).map(([name, value]): [string, SqlOption] => {
				if (typeof value === "string") return [name, value];
				const secret = this.catalog.named("secret", value.secret, this.session);
				if (secret === undefined) throw notFound("secret", value.secret);
				return [name, { ...value, secret: [secret.schema, secret.name] }];
			}),
		);
		await this.reconnect(o, named, changeOptions(o.sql, named), named);
	}

	private async addSourceColumn(source: SourceObject, action: Extract<AlterAction, { kind: "addColumn" }>, tag: string): Promise<string> {
		const { encode, encodeOptions } = source.connector;
		if (hasSchema(encode, encodeOptions))
			throw notSupported("alter source with schema registry", "try `ALTER SOURCE .. FORMAT .. ENCODE .. (...)` instead");
		if (encode === "native")
			throw notSupported("alter source with encode Native", "Only source with encode JSON | BYTES | CSV | PARQUET can be altered");
		const [column] = this.columns([action.column]);
		if (source.columns.some((c) => c.name === column!.name))
			throw new RisingWaveError(SqlState.DuplicateColumn, `column "${column!.name}" of source "${source.name}" already exists`);
		const added: ColumnInfo = { ...column!, since: this.catalog.nextId - 1 };
		await this.changeSource({ ...source, columns: [...source.columns, added], sql: changeColumn(source.sql, added.name, added) });
		return tag;
	}

	private async alterTable(table: TableObject, action: AlterAction, tag: string): Promise<string> {
		const relation = `of relation "${table.name}"`;
		if (table.webhook !== undefined && ["addColumn", "dropColumn", "alterColumnType"].includes(action.kind))
			throw refused(
				"Adding/dropping a column of a table with webhook has not been implemented.",
				"Drop the table and create it with the new columns",
			);
		switch (action.kind) {
			case "renameColumn":
				throw notSupported("ALTER TABLE RENAME COLUMN");
			case "addColumn": {
				const { column } = action;
				if (table.columns.some((c) => c.name === column.name)) {
					if (!action.ifNotExists)
						throw new RisingWaveError(SqlState.DuplicateColumn, `column "${column.name}" ${relation} already exists`);
					this.session.notice("NOTICE", `column "${column.name}" ${relation} already exists, skipping`);
					return tag;
				}
				if (column.primaryKey) throw notSupported("adding a column to the primary key");
				const { primaryKey: _, ...plain } = column;
				const [added] = this.columns([plain]);
				if (added!.generatedSql !== undefined) throw notSupported("adding a generated column to a table");
				if (table.connector !== undefined && hasSchema(table.connector.encode, table.connector.encodeOptions))
					inSchema(await this.schemaOf(table), added!.name, added!.type);
				if (added!.notNull && added!.defaultSql === undefined) throw bindError("alter table add NOT NULL columns must have default value");
				const info: ColumnInfo = { ...added!, since: this.catalog.nextId - 1 };
				const value =
					info.defaultSql === undefined
						? null
						: await this.session.evaluate(columnExpr(this.session, info.defaultSql, info.type, [], "default value"));
				await this.reshape(
					this.withUses({ ...table, columns: [...table.columns, info], sql: changeColumn(table.sql, info.name, info) }),
					(row) => widen(row, [value]),
				);
				return tag;
			}
			case "dropColumn": {
				const at = table.columns.findIndex((c) => c.name === action.name && !c.hidden);
				if (at === -1) {
					if (!action.ifExists) this.columnOf(table, action.name);
					this.session.notice("NOTICE", `column "${action.name}" ${relation} does not exist, skipping`);
					return tag;
				}
				await this.dropColumn(table, at, action.cascade);
				return tag;
			}
			case "alterColumn": {
				const at = this.columnOf(table, action.name);
				const column = table.columns[at]!;
				const changed = (c: ColumnInfo): TableObject => ({
					...table,
					columns: table.columns.map((x, i) => (i === at ? c : x)),
					sql: changeColumn(table.sql, column.name, c),
				});
				const change = (c: ColumnInfo) => this.catalog.replace(this.withUses(changed(c)));
				if (action.change === "setDefault") {
					if (column.generatedSql !== undefined) throw bindError(`column "${column.name}" ${relation} is a generated column`);
					columnExpr(this.session, action.exprSql!, column.type, [], "default value");
					change({ ...column, defaultSql: action.exprSql! });
				} else if (action.change === "dropDefault") {
					const { defaultSql: _, ...rest } = column;
					change(rest);
				} else if (action.change === "dropNotNull" || action.change === "setNotNull") {
					if (action.change === "setNotNull") throw notSupported("ALTER COLUMN SET NOT NULL");
					const { notNull: _, ...rest } = column;
					await this.reshape(changed(rest), (row) => row);
				} else {
					if (!isComposite(column.type) || !isComposite(action.type!))
						throw bindError(
							`column "${column.name}" was persisted with type ${column.type} and cannot be altered to ${action.type}`,
							"Only the fields of a struct can change.",
						);
					const forth = reshaper(column.type, action.type!);
					const back = reshaper(action.type!, column.type);
					if (forth === null || back === null)
						throw bindError(
							`cannot alter column "${column.name}" from ${column.type} to ${action.type}`,
							"Fields can be added and dropped, but not change their type.",
						);
					if (table.primaryKey.includes(at) || column.generatedSql !== undefined)
						throw bindError(
							`cannot alter the type of column "${column.name}", because it is ${column.generatedSql === undefined ? "part of the primary key" : "generated"}`,
						);
					const info: ColumnInfo = {
						...column,
						type: action.type!,
						before: [...(column.before ?? []), { type: column.type, last: this.catalog.nextId - 1 }],
					};
					await this.reshape(
						changed(info),
						(row) => row.map((v, i) => (i === at ? forth(v) : v)),
						(reader) => reader.retype(at, back),
					);
				}
				return tag;
			}
		}
		throw notSupported("this change to a table");
	}

	private async dropColumn(table: TableObject, at: number, cascade: boolean): Promise<void> {
		if (cascade) throw notSupported("drop column cascade");
		const columns = table.columns.filter((_, i) => i !== at);
		this.mustBeFree(table, at);
		this.checkColumns(columns.filter((c) => !c.hidden));
		await this.remodel(table, columns, changeColumn(table.sql, table.columns[at]!.name, null));
	}

	/** Checks that nothing needs a column. */
	private mustBeFree(table: TableObject, at: number): void {
		const { name } = table.columns[at]!;
		if (table.primaryKey.includes(at)) throw bindError(`cannot drop column "${name}" since it is part of the primary key`);
		const followers = new Set(this.followers(table).map((s) => s.id));
		const users = this.db.usersOfColumn(table, at).filter((o) => !followers.has(o.id));
		if (users.length > 0) {
			throw new RisingWaveError(
				SqlState.DependentObjectsStillExist,
				`cannot drop column "${name}" because ${users.map((u) => `${KIND_NAMES[u.kind]} "${u.name}"`).join(", ")} uses it`,
				{
					hint: "Drop those objects first.",
				},
			);
		}
		if (table.ttlColumn === at || table.watermarks.some((w) => w.column === at))
			throw bindError(`cannot drop column "${name}" because it has a watermark`);
	}

	/** Gives a table a new list of columns. Those with the same name keep their values, whatever their place. */
	private async remodel(table: TableObject, columns: readonly ColumnInfo[], sql: string): Promise<void> {
		const from = columns.map((c) =>
			table.columns.findIndex(
				(o) => o.name === c.name && o.hidden === c.hidden && (o.generatedSql === undefined) === (c.generatedSql === undefined),
			),
		);
		const moved = (i: number) => from.indexOf(i);
		for (const i of table.columns.keys()) if (moved(i) === -1) this.mustBeFree(table, i);
		const retyped = from.flatMap((at, i) => {
			const old = table.columns[at];
			const { name, type } = columns[i]!;
			if (old === undefined || old.type.equals(type)) return [];
			const forth = isComposite(old.type) && isComposite(type) ? reshaper(old.type, type) : null;
			const back = forth === null ? null : reshaper(type, old.type);
			if (forth === null || back === null)
				throw bindError(
					`cannot alter column "${name}" from ${old.type} to ${type}`,
					"Fields can be added and dropped, but not change their type.",
				);
			if (table.primaryKey.includes(at))
				throw bindError(`cannot alter the type of column "${name}", because it is part of the primary key`);
			return [{ at, i, forth, back }];
		});
		const { ttlColumn, connector } = table;
		await this.reshape(
			{
				...table,
				columns,
				sql,
				primaryKey: table.primaryKey.map(moved),
				rowId: table.rowId === null ? null : moved(table.rowId),
				key: table.key.map((k) => ({ ...k, column: moved(k.column) })),
				streamKey: table.streamKey.map(moved),
				versionColumns: table.versionColumns.map(moved),
				watermarks: table.watermarks.map((w) => ({ ...w, column: moved(w.column) })),
				...(ttlColumn === undefined ? {} : { ttlColumn: moved(ttlColumn) }),
				...(connector === undefined
					? {}
					: { connector: { ...connector, include: connector.include.map((i) => ({ ...i, column: moved(i.column) })) } }),
			},
			(row) => {
				const next = from.map((at) => (at === -1 ? null : row[at]!));
				for (const r of retyped) next[r.i] = r.forth(row[r.at]!);
				return next;
			},
			(reader) => {
				for (const r of retyped) reader.retype(r.at, r.back);
				reader.move(moved);
			},
			moved,
		);
		for (const index of this.catalog.indexesOf(table.id))
			this.catalog.replace({ ...index, tableColumns: index.tableColumns.map((c) => (c === null ? null : moved(c))) });
	}

	/** Gives a table other columns. Jobs that read it go on where they were. */
	private async reshape(
		table: TableObject,
		map: (row: Row) => Row,
		adapt?: (reader: Input) => void,
		moved?: (column: number) => number,
	): Promise<void> {
		const followers = this.followers(table);
		for (const sink of followers) await this.db.runner.drain(sink.id);
		this.db.reshape(this.session, table, map, adapt, moved);
		this.follow(followers);
	}
}

/** Checks that a column that SQL names is one of the messages. */
function inSchema(schema: MessageSchema, name: string, type: DataType | undefined): void {
	const found = schema.columns.find((c) => c.name === name);
	if (found === undefined) throw bindError(`Column "${name}" is defined in SQL but not found in the source`);
	if (type !== undefined && !found.type.equals(type))
		throw bindError(`Data type mismatch for column "${name}". Defined in SQL as "${type}", but found in the source as "${found.type}"`);
}

const isTrue = (option: unknown): boolean => String(option).toLowerCase() === "true";

function relationOf(p: PlannedQuery): Pick<MaterializedViewObject, "columns" | "key" | "streamKey" | "appendOnly"> {
	return { columns: p.columns, key: p.key, streamKey: p.streamKey, appendOnly: p.appendOnly };
}

function tableType(columns: readonly { readonly name: string; readonly type: DataType }[]): DataType {
	return columns.length === 1 ? columns[0]!.type : DataType.struct(columns.map((c) => ({ name: c.name, type: c.type })));
}

/** Names of columns that PostgreSQL has in every table. */
const SYSTEM_COLUMNS = new Set(["tableoid", "xmin", "cmin", "xmax", "cmax", "ctid"]);
function checkName(name: string): void {
	if (SYSTEM_COLUMNS.has(name)) throw bindError(`column name "${name}" conflicts with a system column name`);
}

/** A VARIANT has no order of its own, so rows cannot be found by one. */
function refuseVariantKey(columns: readonly ColumnInfo[]): void {
	const wrong = columns.find((c) => hasVariant(c.type));
	if (wrong !== undefined) throw variantKey(`"${wrong.name}" is part of the storage primary key`);
}

const DISTANCES = ["inner_product", "l1", "l2", "cosine"];

function checkVectorIndex(table: StoredRelation, stmt: Of<"createIndex">): void {
	const { method, columns, with: options } = stmt;
	if (method === "hnsw") {
		for (const key of ["m", "ef_construction", "max_level"]) {
			const v = options[key];
			if (v === undefined) continue;
			if (!/^\d+$/.test(String(v))) throw bindError(`invalid ${key} value ${v}: failed to parse invalid digit found in string`);
			if (Number(v) === 0) throw bindError(`invalid ${key} value 0: should not be zero`);
		}
	} else if (method !== "flat") throw bindError(`invalid index method ${method}`);
	if (!table.appendOnly) throw bindError(`"${table.name}" is not append-only but vector index must be append-only`);
	if (columns.length !== 1) throw bindError(`vector index must be defined on exactly 1 column, but got ${columns.length}`);
	if (columns[0]!.ordered) throw bindError("vector index cannot specify order");
	if (stmt.distributedBy.length > 0) throw bindError("vector index cannot define DISTRIBUTED BY");
	const distance = options.distance_type;
	if (distance === undefined) throw bindError("vector index missing `distance_type` in with options");
	if (!DISTANCES.includes(String(distance))) throw bindError(`unsupported vector index distance type: ${distance}`);
}

const capital = (s: string): string => s[0]!.toUpperCase() + s.slice(1);

function checkUnique(columns: readonly { readonly name: string }[]): void {
	const seen = new Set<string>();
	for (const { name } of columns) {
		checkName(name);
		if (seen.has(name)) throw new RisingWaveError(SqlState.DuplicateColumn, `column "${name}" specified more than once`);
		seen.add(name);
	}
}
