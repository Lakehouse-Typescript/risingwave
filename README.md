# RisingWave TypeScript — Streaming SQL and materialized views

Maintain SQL aggregates as rows arrive in Node.js. Run this independent implementation of RisingWave 3.1 SQL in memory, persist views on disk, or connect PostgreSQL clients to its server.

Node.js 22.15+ · [`risingwave` on npm](https://www.npmjs.com/package/risingwave) · [Quick start](#quick-start) · [Features](https://github.com/Lakehouse-Typescript/risingwave/blob/main/FEATURES.md) · [Streaming examples and deployment](docs/usage.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE) · [Notices](NOTICE)

## Quick start

```sh
npm install risingwave
```

Save this as `example.mts` and run `node --experimental-strip-types example.mts`. The materialized view updates the order count and total for each customer after every insert.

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

Customer `a` places a third order worth 1.25.

```text
a: 2 orders, 46.50
a: 3 orders, 47.75
```

Pass `{ dataDir: "./data" }` to `RisingWave.open()` to keep tables and views across restarts.

## Guides

[Subscribe to updates](docs/usage.md#follow-the-results) · [Stream Kafka records](docs/connectors.md) · [Run a server](docs/server.md) · [SQL reference](docs/sql.md) · [Compatibility](docs/compatibility.md)
