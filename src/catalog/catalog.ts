import { RisingWaveError, SqlState } from "../errors.ts";
import type { Name, ObjectKind, PrivilegeAction } from "../sql/ast.ts";
import type { DataType } from "../types/data-type.ts";
import { Access } from "./access.ts";
import type { CatalogObject, FunctionObject, RelationObject, SystemTable } from "./objects.ts";

export interface Schema {
	readonly id: number;
	readonly name: string;
	owner: string;
	/** Tables, sources, views, sinks, indexes and subscriptions share one name space. */
	readonly relations: Map<string, number>;
	/** Overloads of each function. */
	readonly functions: Map<string, number[]>;
	readonly connections: Map<string, number>;
	readonly secrets: Map<string, number>;
}

export interface Database {
	readonly id: number;
	readonly name: string;
	owner: string;
	readonly schemas: Map<string, Schema>;
	barrier_interval_ms?: number;
	checkpoint_frequency?: number;
	resource_group?: string | undefined;
}

export interface User {
	readonly id: number;
	name: string;
	superuser: boolean;
	createDb: boolean;
	createUser: boolean;
	login: boolean;
	/** `scram` verifier or null when the user has no password. */
	password: string | null;
}

/** Where a name without a schema is looked up. */
export interface NameContext {
	readonly database: string;
	readonly searchPath: readonly string[];
	readonly user: string;
}

/** Ids of the system tables start here. */
export const FIRST_SYSTEM_ID = 2_147_478_647;

export const SYSTEM_SCHEMAS = ["pg_catalog", "rw_catalog", "information_schema"] as const;

export const KIND_NAMES: Record<CatalogObject["kind"], string> = {
	table: "table",
	"materialized view": "materialized view",
	index: "index",
	source: "source",
	view: "view",
	sink: "sink",
	subscription: "subscription",
	function: "function",
	aggregate: "aggregate",
	connection: "connection",
	secret: "secret",
};

/**
 * What was asked for with `streaming_parallelism`. Jobs run on the main thread whatever it says;
 * it is kept so that tools find what they have set.
 */
export interface JobSettings {
	readonly parallelism: string;
	readonly maxParallelism: number;
}

/** What a rate limit is for. */
export type RateLimit = "source" | "backfill" | "dml" | "sink";

/** All the objects of a cluster. Changes happen on the main thread between statements. */
export class Catalog {
	readonly databases = new Map<string, Database>();
	readonly objects = new Map<number, CatalogObject>();
	readonly users = new Map<string, User>();
	readonly access = new Access();
	/** How the jobs were asked to run, by the id of their object. */
	readonly jobSettings = new Map<number, JobSettings>();
	/** Rows per second that an object may handle, where that is limited. */
	readonly rateLimits = new Map<number, Partial<Record<RateLimit, number>>>();
	/** System tables by `schema.name`. */
	readonly system = new Map<string, SystemTable>();
	nextId = 1;
	/** Goes up with every change, so that prepared plans can tell they are out of date. */
	version = 0;

	/** Leaves only the system tables. */
	clear(): void {
		this.databases.clear();
		this.objects.clear();
		this.users.clear();
	}

	allocate(): number {
		return this.nextId++;
	}

	addDatabase(name: string, owner: string, id: number = this.allocate()): Database {
		if (this.databases.has(name)) throw new RisingWaveError(SqlState.DuplicateObject, `database "${name}" already exists`);
		const db: Database = { id, name, owner, schemas: new Map() };
		this.databases.set(name, db);
		this.version++;
		return db;
	}

	database(name: string): Database {
		const db = this.databases.get(name);
		if (db === undefined) throw new RisingWaveError(SqlState.InvalidCatalogName, `database "${name}" does not exist`);
		return db;
	}

	addSchema(database: string, name: string, owner: string, id: number = this.allocate()): Schema {
		const db = this.database(database);
		if (db.schemas.has(name)) throw new RisingWaveError(SqlState.DuplicateObject, `schema "${name}" already exists`);
		const schema: Schema = { id, name, owner, relations: new Map(), functions: new Map(), connections: new Map(), secrets: new Map() };
		db.schemas.set(name, schema);
		this.version++;
		return schema;
	}

	schema(database: string, name: string): Schema {
		const schema = this.database(database).schemas.get(name);
		if (schema === undefined) throw new RisingWaveError(SqlState.InvalidSchemaName, `schema "${name}" does not exist`);
		return schema;
	}

	object<T extends CatalogObject = CatalogObject>(id: number): T {
		const o = this.objects.get(id);
		if (o === undefined) throw new RisingWaveError(SqlState.UndefinedObject, `object ${id} does not exist`);
		return o as T;
	}

	/** Splits a name into database, schema and object, using the search path of the session. */
	private candidates(path: Name, ctx: NameContext, system: boolean): { database: string; schemas: string[]; name: string } {
		const name = path.at(-1)!;
		if (path.length > 3)
			throw new RisingWaveError(SqlState.InvalidName, `improper qualified name (too many dotted names): ${path.join(".")}`);
		if (path.length > 1) return { database: path.length === 3 ? path[0]! : ctx.database, schemas: [path.at(-2)!], name };
		return { database: ctx.database, schemas: [...(system ? ["rw_catalog", "pg_catalog"] : []), ...searchPath(ctx)], name };
	}

	/** The schema a new object goes into. */
	targetSchema(path: Name, ctx: NameContext): { database: string; schema: string; name: string } {
		const { database, schemas, name } = this.candidates(path, ctx, false);
		const db = this.database(database);
		const schema = path.length > 1 ? schemas[0]! : schemas.find((s) => db.schemas.has(s));
		if (schema === undefined) throw new RisingWaveError(SqlState.InvalidSchemaName, "no schema has been selected to create in");
		if ((SYSTEM_SCHEMAS as readonly string[]).includes(schema)) {
			throw new RisingWaveError(SqlState.InsufficientPrivilege, `permission denied to create objects in the system schema "${schema}"`);
		}
		this.schema(database, schema);
		return { database, schema, name };
	}

	findRelation(path: Name, ctx: NameContext): RelationObject | undefined {
		const { database, schemas, name } = this.candidates(path, ctx, false);
		const db = this.databases.get(database);
		for (const s of schemas) {
			const id = db?.schemas.get(s)?.relations.get(name);
			if (id !== undefined) return this.objects.get(id) as RelationObject;
		}
		return undefined;
	}

	findSystemTable(path: Name, ctx: NameContext): SystemTable | undefined {
		if (path.length > 2) this.database(path.at(-3)!);
		for (const s of this.candidates(path, ctx, true).schemas) {
			const table = this.system.get(`${s}.${path.at(-1)}`);
			if (table !== undefined) return table;
		}
		return undefined;
	}

	/** Finds a relation of one kind, or explains why there is none. */
	relation<K extends RelationObject["kind"]>(kind: K | readonly K[], path: Name, ctx: NameContext): Extract<RelationObject, { kind: K }> {
		const kinds = (typeof kind === "string" ? [kind] : kind) as readonly string[];
		const found = this.findRelation(path, ctx);
		const label = KIND_NAMES[kinds[0] as K];
		if (found === undefined) throw notFound(label, path);
		if (!kinds.includes(found.kind)) throw new RisingWaveError(SqlState.DatatypeMismatch, `"${path.join(".")}" is not a ${label}`);
		return found as Extract<RelationObject, { kind: K }>;
	}

	functionsNamed(path: Name, ctx: NameContext): FunctionObject[] {
		const { database, schemas, name } = this.candidates(path, ctx, false);
		const db = this.databases.get(database);
		return schemas.flatMap((s) => (db?.schemas.get(s)?.functions.get(name) ?? []).map((id) => this.object<FunctionObject>(id)));
	}

	/** Finds a connection or a secret. */
	named<K extends "connection" | "secret">(kind: K, path: Name, ctx: NameContext): Extract<CatalogObject, { kind: K }> | undefined {
		const { database, schemas, name } = this.candidates(path, ctx, false);
		const db = this.databases.get(database);
		for (const s of schemas) {
			const schema = db?.schemas.get(s);
			const id = (kind === "secret" ? schema?.secrets : schema?.connections)?.get(name);
			if (id !== undefined) return this.object(id) as Extract<CatalogObject, { kind: K }>;
		}
		return undefined;
	}

	/** Whether a user is the owner, a superuser, or was allowed to do something. */
	allows(user: string, on: Owned, action: PrivilegeAction, option = false): boolean {
		return this.owns(user, on) || this.access.has(on.id, user, action, option);
	}

	/** True for the owner and for superusers. */
	owns(user: string, on: { readonly owner: string }): boolean {
		return on.owner === user || this.users.get(user)?.superuser === true;
	}

	/** Whether a user gets to see that an object exists. */
	shows(user: string, on: Owned): boolean {
		return this.owns(user, on) || this.access.knows(on.id, user);
	}

	require(user: string, on: Owned, kind: ObjectKind, action: PrivilegeAction): void {
		if (!this.allows(user, on, action)) throw denied(`permission denied for ${kind} "${on.name}"`);
	}

	private slot(o: CatalogObject): Map<string, number> {
		const schema = this.schema(o.database, o.schema);
		return o.kind === "secret" ? schema.secrets : o.kind === "connection" ? schema.connections : schema.relations;
	}

	checkFree(database: string, schema: string, name: string): void {
		const id = this.schema(database, schema).relations.get(name);
		if (id !== undefined)
			throw new RisingWaveError(SqlState.DuplicateTable, `${KIND_NAMES[this.object(id).kind]} with name "${name}" exists`);
	}

	add(o: CatalogObject): void {
		if (o.kind === "function" || o.kind === "aggregate") {
			const { functions } = this.schema(o.database, o.schema);
			const list = functions.get(o.name) ?? [];
			if (list.some((id) => sameTypes(this.object<FunctionObject>(id).args, o.args))) {
				throw new RisingWaveError(
					SqlState.DuplicateObject,
					`function with name "${o.name}(${o.args.map((a) => a.type).join(",")})" exists`,
				);
			}
			functions.set(o.name, [...list, o.id]);
		} else {
			const slot = this.slot(o);
			if (slot.has(o.name)) {
				throw new RisingWaveError(
					SqlState.DuplicateTable,
					`${KIND_NAMES[this.object(slot.get(o.name)!).kind]} with name "${o.name}" exists`,
				);
			}
			slot.set(o.name, o.id);
		}
		this.objects.set(o.id, o);
		if (o.id >= this.nextId) this.nextId = o.id + 1;
		this.version++;
	}

	remove(id: number): void {
		const o = this.objects.get(id);
		if (o === undefined) return;
		if (o.kind === "function" || o.kind === "aggregate") {
			const { functions } = this.schema(o.database, o.schema);
			const rest = (functions.get(o.name) ?? []).filter((x) => x !== id);
			if (rest.length === 0) functions.delete(o.name);
			else functions.set(o.name, rest);
		} else {
			this.slot(o).delete(o.name);
		}
		this.objects.delete(id);
		this.access.forget(id);
		this.jobSettings.delete(id);
		this.rateLimits.delete(id);
		this.version++;
	}

	/** Puts a changed version of an object in place of the old one. The name and the number can differ. */
	replace(o: CatalogObject, id: number = o.id): void {
		const old = this.object(id);
		if (old.name !== o.name || old.schema !== o.schema || old.id !== o.id) {
			const { access } = this;
			const kept = access.save().grants.filter((g) => g[0] === id);
			const settings = this.jobSettings.get(id);
			const limits = this.rateLimits.get(id);
			this.remove(id);
			this.add(o);
			for (const [, user, action, by, option] of kept) access.grant(o.id, user, action, by, option);
			if (settings !== undefined) this.jobSettings.set(o.id, settings);
			if (limits !== undefined) this.rateLimits.set(o.id, limits);
			return;
		}
		this.objects.set(o.id, o);
		this.version++;
	}

	/** Objects that would stop working without this one. */
	dependents(id: number): CatalogObject[] {
		const out: CatalogObject[] = [];
		for (const o of this.objects.values()) {
			const uses =
				("dependsOn" in o && o.dependsOn.includes(id)) ||
				o.uses?.includes(id) ||
				(o.kind === "index" && o.table === id) ||
				(o.kind === "sink" && o.into === id) ||
				(o.kind === "subscription" && o.relation === id);
			if (uses && o.id !== id) out.push(o);
		}
		return out;
	}

	indexesOf(table: number): Extract<CatalogObject, { kind: "index" }>[] {
		const out: Extract<CatalogObject, { kind: "index" }>[] = [];
		for (const o of this.objects.values()) if (o.kind === "index" && o.table === table) out.push(o);
		return out;
	}
}

interface Owned {
	readonly id: number;
	readonly name: string;
	readonly owner: string;
}

export const denied = (message: string): RisingWaveError =>
	new RisingWaveError(SqlState.InsufficientPrivilege, `Permission denied: ${message}`);

export function searchPath(ctx: NameContext): string[] {
	return ctx.searchPath.map((s) => (s === "$user" ? ctx.user : s));
}

function sameTypes(a: readonly { type: DataType }[], b: readonly { type: DataType }[]): boolean {
	return a.length === b.length && a.every((x, i) => x.type.equals(b[i]!.type));
}

export function notFound(kind: string, path: Name): RisingWaveError {
	const code = kind === "table" || kind === "relation" || kind === "materialized view" ? SqlState.UndefinedTable : SqlState.UndefinedObject;
	return new RisingWaveError(code, `${kind} "${path.join(".")}" does not exist`);
}
