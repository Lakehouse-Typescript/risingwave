import { bindError, RisingWaveError, SqlState } from "../errors.ts";
import type { ObjectKind, PrivilegeAction } from "../sql/ast.ts";

const READ: readonly PrivilegeAction[] = ["select"];
const WRITE: readonly PrivilegeAction[] = ["insert", "select", "update", "delete"];

/** What can be granted on each kind of object. */
const ACTIONS: Partial<Record<ObjectKind, readonly PrivilegeAction[]>> = {
	database: ["create", "connect"],
	schema: ["usage", "create"],
	table: WRITE,
	view: WRITE,
	"materialized view": READ,
	source: READ,
	sink: READ,
	subscription: READ,
	index: READ,
	function: ["execute"],
	aggregate: ["execute"],
	connection: ["usage"],
	secret: ["usage"],
};

/** Letters of the actions in access lists, in the order they are shown. */
const LETTERS: readonly [PrivilegeAction, string][] = [
	["insert", "a"],
	["select", "r"],
	["update", "w"],
	["delete", "d"],
	["execute", "X"],
	["usage", "U"],
	["create", "C"],
	["connect", "c"],
];

interface Grant {
	readonly by: string;
	readonly option: boolean;
}

/** Privileges that new objects get. */
export interface DefaultPrivilege {
	/** Whose objects get it. */
	readonly owner: string;
	readonly database: string;
	/** Null for schemas themselves. */
	readonly schema: string | null;
	readonly object: ObjectKind;
	readonly user: string;
	readonly action: PrivilegeAction;
	readonly option: boolean;
}

/** One privilege, as it is written to disk. */
export type GrantRecord = readonly [id: number, user: string, action: PrivilegeAction, by: string, option: boolean];

export function actionsOf(object: ObjectKind, wanted: readonly PrivilegeAction[] | "all"): readonly PrivilegeAction[] {
	const all = ACTIONS[object];
	if (all === undefined) throw bindError("Invalid privilege type for the given object.");
	if (wanted === "all") return all;
	if (wanted.some((a) => !all.includes(a))) throw bindError("Invalid privilege type for the given object.");
	return wanted;
}

/** Who may do what with the objects of the catalog. Owners and superusers need no grants. */
export class Access {
	/** By object, user and action. */
	private readonly grants = new Map<number, Map<string, Map<PrivilegeAction, Grant>>>();
	private defaults: DefaultPrivilege[] = [];

	grant(id: number, user: string, action: PrivilegeAction, by: string, option: boolean): void {
		let users = this.grants.get(id);
		if (users === undefined) this.grants.set(id, (users = new Map()));
		let actions = users.get(user);
		if (actions === undefined) users.set(user, (actions = new Map()));
		actions.set(action, { by, option: option || actions.get(action)?.option === true });
	}

	/** Takes back a privilege, or only the right to pass it on. */
	revoke(id: number, user: string, action: PrivilegeAction, onlyOption: boolean): void {
		const actions = this.grants.get(id)?.get(user);
		const known = actions?.get(action);
		if (known === undefined) return;
		if (onlyOption) actions!.set(action, { ...known, option: false });
		else actions!.delete(action);
	}

	has(id: number, user: string, action: PrivilegeAction, option = false): boolean {
		const known = this.grants.get(id)?.get(user)?.get(action);
		return known !== undefined && (!option || known.option);
	}

	/** True when a user was given anything at all on an object. */
	knows(id: number, user: string): boolean {
		return (this.grants.get(id)?.get(user)?.size ?? 0) > 0;
	}

	forget(id: number): void {
		this.grants.delete(id);
	}

	forgetUser(user: string): void {
		for (const users of this.grants.values()) users.delete(user);
		this.defaults = this.defaults.filter((d) => d.user !== user && d.owner !== user);
	}

	renameUser(from: string, to: string): void {
		for (const users of this.grants.values()) {
			const actions = users.get(from);
			if (actions !== undefined) {
				users.delete(from);
				users.set(to, actions);
			}
			for (const list of users.values()) for (const [a, g] of list) if (g.by === from) list.set(a, { ...g, by: to });
		}
		this.defaults = this.defaults.map((d) => ({ ...d, user: d.user === from ? to : d.user, owner: d.owner === from ? to : d.owner }));
	}

	/** Changes what new objects get. */
	setDefault(d: DefaultPrivilege, grant: boolean, onlyOption: boolean): void {
		const same = (x: DefaultPrivilege) =>
			x.owner === d.owner &&
			x.database === d.database &&
			x.schema === d.schema &&
			x.object === d.object &&
			x.user === d.user &&
			x.action === d.action;
		const known = this.defaults.find(same);
		this.defaults = this.defaults.filter((x) => !same(x));
		if (grant) this.defaults.push({ ...d, option: d.option || known?.option === true });
		else if (onlyOption && known !== undefined) this.defaults.push({ ...known, option: false });
	}

	/** Gives a new object the default privileges. */
	created(id: number, object: ObjectKind, owner: string, database: string, schema: string | null): void {
		for (const d of this.defaults) {
			if (d.owner === owner && d.object === object && d.database === database && d.schema === schema)
				this.grant(id, d.user, d.action, owner, d.option);
		}
	}

	/** An access list the way PostgreSQL shows it. */
	list(id: number, object: ObjectKind, owner: string): string[] {
		const show = (user: string, by: string, has: (a: PrivilegeAction) => Grant | undefined) =>
			`${user}=${LETTERS.flatMap(([a, letter]) => (has(a) === undefined ? [] : [letter + (has(a)!.option ? "*" : "")])).join("")}/${by}`;
		const own = ACTIONS[object] ?? [];
		const out = [show(owner, owner, (a) => (own.includes(a) ? { by: owner, option: false } : undefined))];
		for (const [user, actions] of this.grants.get(id) ?? [])
			if (user !== owner && actions.size > 0) out.push(show(user, [...actions.values()][0]!.by, (a) => actions.get(a)));
		return out;
	}

	save(): { grants: GrantRecord[]; defaults: readonly DefaultPrivilege[] } {
		const grants: GrantRecord[] = [];
		for (const [id, users] of this.grants)
			for (const [user, actions] of users) for (const [a, g] of actions) grants.push([id, user, a, g.by, g.option]);
		return { grants, defaults: this.defaults };
	}

	load(saved: { readonly grants: readonly GrantRecord[]; readonly defaults: readonly DefaultPrivilege[] }): void {
		for (const g of saved.grants) this.grant(...g);
		this.defaults = [...saved.defaults];
	}
}

const ACTION_NAMES = new Set<string>(LETTERS.map(([a]) => a));

/** Reads `SELECT, INSERT WITH GRANT OPTION`. */
export function parseActions(text: string): { action: PrivilegeAction; option: boolean }[] {
	return text.split(",").map((part) => {
		const m = /^ ?(\w+)( with grant option)?$/i.exec(part);
		const action = m?.[1]?.toLowerCase();
		if (action === undefined || !ACTION_NAMES.has(action))
			throw new RisingWaveError(SqlState.InvalidParameterValue, `unrecognized privilege type: "${part.trim()}"`);
		return { action: action as PrivilegeAction, option: m![2] !== undefined };
	});
}
