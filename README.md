# RisingWave TypeScript

Define a report once as a materialized view. As orders arrive, the view keeps each customer’s order count and total up to date.

This independent TypeScript implementation of RisingWave 3.1 streaming SQL runs in memory or on disk. PostgreSQL clients can connect to the Node.js server.

Node.js 22.15+ · [`risingwave` on npm](https://www.npmjs.com/package/risingwave) · [Quick start](#quick-start) · [Install from source](#install-from-source) · [CLI](#command-line) · [Features](https://github.com/Lakehouse-Typescript/risingwave/blob/main/FEATURES.md) · [Streaming examples and deployment](docs/usage.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE) · [Notices](NOTICE)

## Quick start

Compare the `totals` view before and after a purchase.

```sh
npm install risingwave
```

Save this as `example.mts` and run `node --experimental-strip-types example.mts`.

```ts
import { RisingWave } from "risingwave";

const db = await RisingWave.open();

try {
	await db.exec(`
		CREATE TABLE purchases (customer varchar, amount numeric);
		CREATE MATERIALIZED VIEW totals AS
			SELECT customer, count(*) AS orders, sum(amount) AS total
			FROM purchases GROUP BY customer;
	`);
	await db.query("INSERT INTO purchases VALUES ('a', 12), ('b', 20), ('a', 34.50)");

	async function showTotal(id: string) {
		const { rows } = await db.query("SELECT * FROM totals WHERE customer = $1", [id]);
		for (const { customer, orders, total } of rows) console.log(`${customer}: ${orders} orders, ${total}`);
	}
	await showTotal("a");
	await db.query("INSERT INTO purchases VALUES ('a', 1.25)");
	await showTotal("a");
} finally {
	await db.close();
}
```

A third purchase of 1.25 raises the total for customer `a` from 46.50 to 47.75.

```text
a: 2 orders, 46.50
a: 3 orders, 47.75
```

Pass `{ dataDir: "./data" }` to `RisingWave.open()` to keep tables and views across restarts.

## Command line

Run `npx risingwave --help` to see available options. Run `npx risingwave --version` to check the installed version.

When you move from the embedded example to a server, set `--data-dir` for the saved state and `--port` for clients. Reopen the same directory to check the view after a restart.

## Run the example locally

From the repository root, run `npm run demo` after installing dependencies to try the [local example](examples/quickstart.mts). The order count increases from two to three and the total reaches 47.75.

## Install from source

### Run the local CLI

After `npm install` and `npm run build` in the repository root, use these commands to see the options and version for `risingwave`.

```sh
npm run --silent cli -- --help
npm run --silent cli -- --version
```

### Test the npm archive

Pack the checkout and install the archive in a temporary project. The final command prints the version of `risingwave` from that project.

```sh
npm install
app=$(mktemp -d)
npm pack --silent --pack-destination "$app"
npm --prefix "$app" install "$app"/*.tgz
"$app/node_modules/.bin/risingwave" --version
```

## Guides

[Subscribe to updates](docs/usage.md#follow-the-results) · [Stream Kafka records](docs/connectors.md) · [Run a server](docs/server.md) · [SQL reference](docs/sql.md) · [Compatibility](docs/compatibility.md)
