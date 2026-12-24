/** A Kafka broker and a schema registry in a process of their own. Tells the parent where they listen. */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createKafkaTestBroker } from "kafka-platform/testing";

interface Entry {
	readonly subject: string;
	readonly version: number;
	readonly id: number;
	readonly schema: string;
	readonly schemaType?: string;
	readonly references?: unknown[];
}

/** The part of the registry's interface that the files use. It takes schemas as they are, as the one of Confluent does. */
const subjects = new Map<string, Entry[]>();
const byId: string[] = [];
const registry = createServer((request, response) => {
	let body = "";
	request.setEncoding("utf8");
	request.on("data", (part: string) => {
		body += part;
	});
	request.on("end", () => {
		const reply = (status: number, value: unknown) => {
			response.writeHead(status, { "content-type": "application/vnd.schemaregistry.v1+json" });
			response.end(JSON.stringify(value));
		};
		const [, area, name, versions, version] = new URL(request.url!, "http://registry").pathname.split("/").map(decodeURIComponent);
		if (area === "schemas") {
			const found = byId[Number(versions) - 1];
			return found === undefined
				? reply(404, { error_code: 40403, message: `Schema ${versions} not found` })
				: reply(200, JSON.parse(found));
		}
		if (name === undefined) return reply(200, [...subjects.keys()]);
		if (request.method === "DELETE") {
			subjects.delete(name);
			return reply(200, [1]);
		}
		const known = subjects.get(name) ?? [];
		if (request.method === "POST") {
			const { schema, schemaType, references } = JSON.parse(body) as Entry;
			const content = JSON.stringify({
				schema,
				...(schemaType === undefined || schemaType === "AVRO" ? {} : { schemaType }),
				...(references?.length ? { references } : {}),
			});
			let id = byId.indexOf(content) + 1;
			if (id === 0) id = byId.push(content);
			if (!known.some((k) => k.id === id))
				subjects.set(name, [...known, { subject: name, version: known.length + 1, id, ...(JSON.parse(content) as { schema: string }) }]);
			return reply(200, { id });
		}
		const found = version === "latest" ? known.at(-1) : known.find((k) => k.version === Number(version));
		if (versions !== undefined && version === undefined)
			return reply(
				200,
				known.map((k) => k.version),
			);
		return found === undefined ? reply(404, { error_code: 40401, message: `Subject '${name}' not found.` }) : reply(200, found);
	});
});

const { brokers } = await createKafkaTestBroker();
registry.listen(0, "127.0.0.1", () => {
	const { port } = registry.address() as AddressInfo;
	process.send!({ brokers: brokers[0], registry: `http://127.0.0.1:${port}` });
});
