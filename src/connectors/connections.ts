import type { ConnectionObject } from "../catalog/objects.ts";
import { bindError, invalidParam } from "../errors.ts";
import type { SqlOption } from "../sql/ast.ts";
import { required } from "./options.ts";

type Options = Readonly<Record<string, SqlOption>>;

const each = (prefix: string, names: string): string[] => names.split(" ").map((n) => prefix + n);

/** Options for reaching the brokers of Kafka. */
export const BROKER_OPTIONS: readonly string[] = [
	...each(
		"properties.",
		"bootstrap.server security.protocol ssl.endpoint.identification.algorithm ssl.ca.location ssl.ca.pem ssl.certificate.location ssl.certificate.pem ssl.key.location ssl.key.pem ssl.key.password",
	),
	...each(
		"properties.sasl.",
		"mechanism username password kerberos.service.name kerberos.keytab kerberos.principal kerberos.kinit.cmd kerberos.min.time.before.relogin oauthbearer.config",
	),
	"kafka.brokers",
	"broker.rewrite.endpoints",
	...each(
		"aws.",
		"region endpoint_url credentials.access_key_id credentials.secret_access_key credentials.session_token credentials.role.arn credentials.role.external_id profile msk.signer_timeout_sec",
	),
];

/** What a connection can be for: the options it takes, with the one it needs first. */
const KINDS: Readonly<Record<string, readonly string[]>> = {
	kafka: BROKER_OPTIONS,
	schema_registry: ["schema.registry", "schema.registry.username", "schema.registry.password"],
};

const nameOf = (type: string): string =>
	type
		.split("_")
		.map((w) => w[0]!.toUpperCase() + w.slice(1))
		.join("");

/** Checks the options of a connection, and tells what it is for. */
export function kindOfConnection(options: Options): string {
	const { type, ...rest } = options;
	if (type === undefined) throw bindError('Required property "type" is not provided');
	const kind = String(type).toLowerCase();
	const known = KINDS[kind];
	if (known === undefined)
		throw bindError(
			`Connection type "${typeof type === "string" ? type : "secret"}" is not supported`,
			`There are ${Object.keys(KINDS).join(" and ")}.`,
		);
	const unknown = Object.keys(rest).find((name) => !known.includes(name));
	if (unknown !== undefined)
		throw invalidParam(unknown, `unknown field \`${unknown}\`, expected one of ${known.map((n) => `\`${n}\``).join(", ")}`);
	if (kind !== "kafka" || rest["kafka.brokers"] === undefined) required(rest as Record<string, string>, known[0]!);
	return kind;
}

/** Puts the options of a connection beside those of a statement that names it. */
export function withConnection(own: Options, connection: ConnectionObject, wanted: string): Options {
	const { type, ...shared } = connection.options;
	const kind = String(type).toLowerCase();
	if (kind !== wanted) throw bindError(`connector ${wanted} and connection type ${nameOf(kind)} are not compatible`);
	const twice = Object.keys(own).find((name) => shared[name] !== undefined);
	if (twice !== undefined) throw invalidParam(twice, `Duplicated key in both WITH clause and Connection catalog: ${twice}`);
	return { ...shared, ...own };
}
