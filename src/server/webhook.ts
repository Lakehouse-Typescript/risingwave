import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createSecureServer } from "node:https";
import type { AddressInfo } from "node:net";
import type { SecureContextOptions } from "node:tls";
import { WebhookError, Webhooks } from "../engine/webhook.ts";
import { messageOf, SqlState } from "../errors.ts";
import { checkOptions, type Known } from "../options.ts";
import type { RisingWave } from "../risingwave.ts";

/** How requests are answered. */
export interface WebhookOptions {
	/** Larger requests are refused. Default 2 MiB. */
	readonly maxBodyBytes?: number;
	/** Told about requests that fail for another reason than what is in them. */
	readonly onError?: (error: Error) => void;
}

/** Where to listen for requests. */
export interface ServeWebhooksOptions extends WebhookOptions {
	/** Default `127.0.0.1`, so that only programs on this machine can send. */
	readonly host?: string;
	/** Default 4560, the port of RisingWave. 0 takes a free one. */
	readonly port?: number;
	/** Certificate and key for HTTPS, as `tls.createSecureContext` takes them. */
	readonly tls?: SecureContextOptions;
}

const WEBHOOK_OPTIONS: Known<WebhookOptions> = { maxBodyBytes: true, onError: true };
const SERVE_WEBHOOKS_OPTIONS: Known<ServeWebhooksOptions> = { ...WEBHOOK_OPTIONS, host: true, port: true, tls: true };

/** A server that takes requests for webhook tables. */
export interface WebhookServer extends AsyncDisposable {
	/** The address it listens on. */
	readonly host: string;
	/** The port it listens on, also when 0 was asked for. */
	readonly port: number;
	/** Such as `http://127.0.0.1:4560/webhook`. The database, the schema and the table follow. */
	readonly url: string;
	/** Answers the requests that are there, and stops. */
	close(): Promise<void>;
}

const PATH = /\/webhook\/([^/]+)\/([^/]+)\/([^/]+)\/?$/;

interface Received {
	readonly method: string;
	readonly path: string;
	readonly headers: Readonly<Record<string, string>>;
	body(limit: number): Promise<Uint8Array>;
}

/** Reads no more than a request may have. */
async function readAll(chunks: AsyncIterable<Uint8Array>, limit: number): Promise<Uint8Array> {
	const out: Uint8Array[] = [];
	let size = 0;
	for await (const c of chunks) {
		size += c.length;
		if (size > limit) throw new WebhookError(413, SqlState.InvalidParameterValue, `the request has more than ${limit} bytes`);
		out.push(c);
	}
	return Buffer.concat(out);
}

/** Answers requests, however they came. */
function answerer(db: RisingWave, options: WebhookOptions): (r: Received) => Promise<{ status: number; error?: string }> {
	const webhooks = new Webhooks(db.engine);
	const limit = options.maxBodyBytes ?? 2 * 1024 * 1024;
	return async (r) => {
		try {
			const at = PATH.exec(r.path);
			if (at === null) return { status: 404, error: "requests go to /webhook/<database>/<schema>/<table>" };
			if (r.method !== "POST") return { status: 405, error: "only POST is possible" };
			let names: string[];
			try {
				names = at.slice(1).map(decodeURIComponent);
			} catch {
				return { status: 400, error: "the path is not valid" };
			}
			const [database, schema, table] = names as [string, string, string];
			await webhooks.receive({ database, schema, table, headers: r.headers, body: await r.body(limit) });
			return { status: 200 };
		} catch (error) {
			if (error instanceof WebhookError) return { status: error.status, error: error.message };
			options.onError?.(error as Error);
			return { status: 500, error: messageOf(error) };
		}
	};
}

/**
 * Answers requests to tables made with `connector = 'webhook'`, as part of an HTTP server that
 * works with the standard `Request` and `Response`. The path has to end in
 * `/webhook/<database>/<schema>/<table>`.
 *
 * ```ts
 * const handle = webhookHandler(db);
 * const response = await handle(new Request("http://localhost/webhook/dev/public/events", { method: "POST", body: "{}" }));
 * ```
 */
export function webhookHandler(db: RisingWave, options: WebhookOptions = {}): (request: Request) => Promise<Response> {
	checkOptions("webhookHandler", options, WEBHOOK_OPTIONS);
	const answer = answerer(db, options);
	return async (request) => {
		const { status, error } = await answer({
			method: request.method,
			path: new URL(request.url).pathname,
			headers: Object.fromEntries(request.headers),
			body: async (limit) => (request.body === null ? new Uint8Array() : readAll(request.body as AsyncIterable<Uint8Array>, limit)),
		});
		return error === undefined ? new Response(null, { status }) : Response.json({ error }, { status });
	};
}

const textHeaders = (headers: IncomingHttpHeaders): Record<string, string> =>
	Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(", ") : (v ?? "")]));

/**
 * Listens for HTTP requests to tables made with `connector = 'webhook'`. Whoever can reach the
 * port can add rows to a table without VALIDATE.
 *
 * ```ts
 * const webhooks = await serveWebhooks(db, { port: 4560 });
 * // POST http://127.0.0.1:4560/webhook/dev/public/events
 * ```
 */
export async function serveWebhooks(db: RisingWave, options: ServeWebhooksOptions = {}): Promise<WebhookServer> {
	checkOptions("serveWebhooks", options, SERVE_WEBHOOKS_OPTIONS);
	const { host = "127.0.0.1", port = 4560, tls } = options;
	const answer = answerer(db, options);
	const handle = async (request: IncomingMessage, response: ServerResponse) => {
		const { status, error } = await answer({
			method: request.method ?? "GET",
			path: (request.url ?? "/").split("?")[0]!,
			headers: textHeaders(request.headers),
			body: (limit) => readAll(request, limit),
		});
		// What is left of a request that is refused is not read.
		if (!request.complete) response.setHeader("Connection", "close");
		if (error === undefined) response.writeHead(status).end();
		else response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify({ error }));
	};
	const listener = (request: IncomingMessage, response: ServerResponse) => {
		// The client went away. There is nobody to answer.
		handle(request, response).catch(() => response.destroy());
	};
	const server = tls === undefined ? createServer(listener) : createSecureServer(tls, listener);
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, host, () => {
			server.off("error", reject);
			resolve();
		});
	});
	server.on("error", (error) => options.onError?.(error));
	const at = server.address() as AddressInfo;
	const close = () =>
		new Promise<void>((resolve) => {
			server.close(() => resolve());
			server.closeIdleConnections();
		});
	return {
		host,
		port: at.port,
		url: `${tls === undefined ? "http" : "https"}://${host.includes(":") ? `[${host}]` : host}:${at.port}/webhook`,
		close,
		[Symbol.asyncDispose]: close,
	};
}
