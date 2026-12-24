import type { DefaultPrivilege, GrantRecord } from "../catalog/access.ts";
import type { JobSettings, RateLimit, User } from "../catalog/catalog.ts";
import type { CatalogObject } from "../catalog/objects.ts";
import { DataType, type TypeKind } from "../types/data-type.ts";
import type { Cluster } from "./cluster.ts";
import { queryOf } from "./renamer.ts";

/** Where the states of a job are. */
export interface SavedJob {
	readonly id: number;
	readonly run: number;
	/** What its states look like, to notice when a new version of this package makes them differently. */
	readonly states: readonly string[];
}

interface Saved {
	readonly clusterId: string;
	readonly nextId: number;
	readonly nextRun: number;
	readonly databases: readonly {
		id: number;
		name: string;
		owner: string;
		barrier_interval_ms?: number;
		checkpoint_frequency?: number;
		resource_group?: string | undefined;
		schemas: { id: number; name: string; owner: string }[];
	}[];
	readonly users: readonly User[];
	readonly objects: readonly CatalogObject[];
	readonly access: { readonly grants: readonly GrantRecord[]; readonly defaults: readonly DefaultPrivilege[] };
	readonly jobSettings: readonly (readonly [number, JobSettings])[];
	readonly rateLimits: readonly (readonly [number, Partial<Record<RateLimit, number>>])[];
	readonly parameters: Readonly<Record<string, string>>;
	readonly sessionDefaults: Readonly<Record<string, string>>;
	readonly jobs: readonly SavedJob[];
}

type SavedType = {
	readonly $type: TypeKind;
	readonly elem?: SavedType;
	readonly fields?: readonly (readonly [string, SavedType])[];
	readonly key?: SavedType;
	readonly value?: SavedType;
	readonly dimension?: number;
};

function saveType(t: DataType): SavedType {
	return {
		$type: t.kind,
		...(t.elem === undefined ? {} : { elem: saveType(t.elem) }),
		...(t.fields === undefined ? {} : { fields: t.fields.map((f) => [f.name, saveType(f.type)] as const) }),
		...(t.key === undefined ? {} : { key: saveType(t.key), value: saveType(t.value!) }),
		...(t.dimension === undefined ? {} : { dimension: t.dimension }),
	};
}

function loadType(s: SavedType): DataType {
	switch (s.$type) {
		case "list":
			return DataType.list(loadType(s.elem!));
		case "struct":
			return DataType.struct(s.fields!.map(([name, type]) => ({ name, type: loadType(type) })));
		case "map":
			return DataType.map(loadType(s.key!), loadType(s.value!));
		case "vector":
			return DataType.vector(s.dimension!);
		default:
			return DataType[s.$type as "int4"];
	}
}

/** Copies plain data, with types and bigints in a form that JSON has. The query is read from the SQL again. */
function pack(v: unknown): unknown {
	if (v instanceof DataType) return saveType(v);
	if (typeof v === "bigint") return { $bigint: String(v) };
	if (Array.isArray(v)) return v.map(pack);
	if (typeof v === "object" && v !== null)
		return Object.fromEntries(Object.entries(v).flatMap(([k, x]) => (k === "query" || x === undefined ? [] : [[k, pack(x)]])));
	return v;
}

function unpack(v: unknown): unknown {
	if (Array.isArray(v)) return v.map(unpack);
	if (typeof v !== "object" || v === null) return v;
	if ("$type" in v) return loadType(v as SavedType);
	if ("$bigint" in v) return BigInt(v.$bigint as string);
	return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, unpack(x)]));
}

/** Writes everything that is not in the states of the jobs. */
export function saveCatalog(cluster: Cluster, jobs: readonly SavedJob[], nextRun: number, skip: ReadonlySet<number>): string {
	const { catalog, parameters } = cluster;
	const kept = (id: number) => !skip.has(id);
	const access = catalog.access.save();
	const saved: Saved = {
		clusterId: cluster.id,
		nextId: catalog.nextId,
		nextRun,
		databases: [...catalog.databases.values()].map(({ schemas, ...d }) => ({
			...d,
			schemas: [...schemas.values()].map((s) => ({ id: s.id, name: s.name, owner: s.owner })),
		})),
		users: [...catalog.users.values()],
		objects: [...catalog.objects.values()].filter((o) => kept(o.id)).map((o) => pack(o) as CatalogObject),
		access: { grants: access.grants.filter((g) => kept(g[0])), defaults: access.defaults },
		jobSettings: [...catalog.jobSettings].filter(([id]) => kept(id)),
		rateLimits: [...catalog.rateLimits].filter(([id]) => kept(id)),
		parameters: Object.fromEntries(parameters.values),
		sessionDefaults: parameters.sessionDefaults,
		jobs,
	};
	return JSON.stringify(saved);
}

/** Fills an empty catalog. Gives back what is known about the jobs. */
export function loadCatalog(cluster: Cluster, text: string): { readonly jobs: readonly SavedJob[]; readonly nextRun: number } {
	const { catalog, parameters } = cluster;
	const saved = JSON.parse(text) as Saved;
	catalog.clear();
	cluster.id = saved.clusterId;
	for (const d of saved.databases) {
		const { schemas: _, ...kept } = d;
		Object.assign(catalog.addDatabase(d.name, d.owner, d.id), kept);
		for (const s of d.schemas) catalog.addSchema(d.name, s.name, s.owner, s.id);
	}
	for (const u of saved.users) catalog.users.set(u.name, u);
	for (const packed of [...saved.objects].sort((a, b) => a.id - b.id)) {
		const o = unpack(packed) as CatalogObject;
		catalog.add(o.kind === "view" || o.kind === "materialized view" || o.kind === "sink" ? { ...o, query: queryOf(o.sql)! } : o);
	}
	catalog.access.load(saved.access);
	for (const [id, s] of saved.jobSettings) catalog.jobSettings.set(id, s);
	for (const [id, l] of saved.rateLimits) catalog.rateLimits.set(id, l);
	for (const [k, v] of Object.entries(saved.parameters)) if (parameters.values.has(k)) parameters.values.set(k, v);
	Object.assign(parameters.sessionDefaults, saved.sessionDefaults);
	catalog.nextId = saved.nextId;
	return { jobs: saved.jobs, nextRun: saved.nextRun };
}
