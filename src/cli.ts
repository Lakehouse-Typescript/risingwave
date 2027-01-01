#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { messageOf } from "./errors.ts";
import { RisingWave } from "./risingwave.ts";
import { serve, serveWebhooks } from "./server/index.ts";

const HELP = `Usage: risingwave [options]

Runs a RisingWave database that PostgreSQL clients can connect to.

Options:
  -d, --data-dir <dir>      Where the data is kept. Without it, everything is in memory
  -p, --port <port>         Port to listen on (default 4566)
  -h, --host <host>         Address to listen on (default 127.0.0.1)
      --auth <how>          password or trust. Default: password once a user has one
      --tls-cert <file>     Certificate for TLS, with --tls-key
      --tls-key <file>      Private key for TLS
      --require-tls         Refuses connections without TLS
      --webhook-port <port> Takes HTTP requests for tables with the webhook connector here
      --files <dir>         Lets SQL read and write files in this directory
      --allow-javascript    Allows CREATE FUNCTION with JavaScript code
      --epoch-ms <ms>       How often materialized views show new data (default 1000)
      --run <file>          Runs the SQL in a file first
      --version             Print the installed version
      --help                Prints this text (also -h on its own)

Example:
  risingwave --data-dir ./data --port 4566
`;

const { values } = (() => {
	try {
		return parseArgs({
			args: process.argv.length === 3 && process.argv[2] === "-h" ? ["--help"] : process.argv.slice(2),
			options: {
				"data-dir": { type: "string", short: "d" },
				port: { type: "string", short: "p", default: "4566" },
				host: { type: "string", short: "h", default: "127.0.0.1" },
				auth: { type: "string" },
				"tls-cert": { type: "string" },
				"tls-key": { type: "string" },
				"require-tls": { type: "boolean" },
				"webhook-port": { type: "string" },
				files: { type: "string" },
				"allow-javascript": { type: "boolean" },
				"epoch-ms": { type: "string" },
				run: { type: "string" },
				version: { type: "boolean" },
				help: { type: "boolean" },
			},
		});
	} catch (error) {
		return fail(messageOf(error));
	}
})();

function fail(message: string): never {
	console.error(`${message}\nSee risingwave --help`);
	process.exit(2);
}

function whole(name: "port" | "webhook-port" | "epoch-ms", max: number): number | undefined {
	const text = values[name];
	if (text === undefined) return undefined;
	const n = Number(text);
	if (!/^\d+$/.test(text) || n > max) fail(`--${name} takes a number up to ${max}, not "${text}"`);
	return n;
}

async function main(): Promise<void> {
	if (values.help) return console.log(HELP);
	if (values.version)
		return console.log((JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version);
	const { auth } = values;
	if (auth !== undefined && auth !== "password" && auth !== "trust") return fail(`--auth is password or trust, not "${auth}"`);
	const cert = values["tls-cert"];
	const key = values["tls-key"];
	if ((cert === undefined) !== (key === undefined)) return fail("--tls-cert and --tls-key belong together");
	const port = whole("port", 65_535)!;
	const webhookPort = whole("webhook-port", 65_535);
	const epochMs = whole("epoch-ms", 3_600_000);

	const dataDir = values["data-dir"];
	const db = await RisingWave.open({
		...(dataDir === undefined ? {} : { dataDir }),
		...(epochMs === undefined ? {} : { epochMs }),
		...(values.files === undefined ? {} : { files: values.files }),
		...(values["allow-javascript"] ? { javascript: true } : {}),
		onProblem: (p) => console.error(`${p.source}: ${p.message}`),
	});
	try {
		if (values.run !== undefined) await db.exec(readFileSync(values.run, "utf8"));
		const tls = cert === undefined ? {} : { tls: { cert: readFileSync(cert), key: readFileSync(key!) } };
		const server = await serve(db, {
			host: values.host,
			port,
			...(auth === undefined ? {} : { auth }),
			...tls,
			...(values["require-tls"] ? { requireTls: true } : {}),
			onError: (error) => console.error(`connection: ${error.message}`),
		});
		const webhooks =
			webhookPort === undefined
				? undefined
				: await serveWebhooks(db, {
						host: values.host,
						port: webhookPort,
						...tls,
						onError: (error) => console.error(`webhook: ${error.message}`),
					});
		console.log(`Listening on ${server.url}`);
		if (webhooks !== undefined) console.log(`Webhooks go to ${webhooks.url}/<database>/<schema>/<table>`);
		console.log(dataDir === undefined ? "Everything is in memory. Give --data-dir to keep it." : `The data is in ${dataDir}`);
		let stopping = false;
		const stop = async () => {
			// A second signal ends the program at once. What was confirmed is on disk by then.
			if (stopping) process.exit(130);
			stopping = true;
			await webhooks?.close();
			await server.close();
			await db.close();
			process.exit(0);
		};
		process.on("SIGINT", stop);
		process.on("SIGTERM", stop);
	} catch (error) {
		await db.close();
		throw error;
	}
}

main().catch((error: Error & { hint?: string }) => {
	console.error(error.message);
	if (error.hint !== undefined) console.error(`Hint: ${error.hint}`);
	process.exit(1);
});
