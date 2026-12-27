# RisingWave TypeScript — Streaming SQL and materialized views

Run streaming SQL in TypeScript and keep materialized views up to date as rows arrive and change. Use [RisingWave](https://risingwave.com) 3.1 SQL inside Node.js or connect PostgreSQL clients to the server.

Node.js 22.15+ · [`risingwave` on npm][lh-pkg] · [Ecosystem][lh-hub]

[Quick start](#quick-start) · [Streaming](#read-a-stream) · [Features](https://github.com/Lakehouse-Typescript/risingwave/blob/main/FEATURES.md) · [Server](#run-it-as-a-server) · [Guides](#guides) · [How it compares](#how-it-compares-with-risingwave) · [Deployment planning](#deployment-planning)

- Maintain joins, aggregates, top-N results and windowed views as rows change.
- Read and write Kafka records in JSON, Avro, Protobuf and CSV. Use a schema
  registry and process change events from Debezium, Maxwell and Canal.
- Connect webhooks, files and custom sources or sinks.
- Run in memory or supply a data directory to preserve confirmed writes through
  restarts. The TypeScript library has one runtime dependency.

This project is independent of RisingWave Labs.

## Quick start

Use Node.js 22.15 or later.

```sh
npm install risingwave
```

Save this as `example.mts` and run `node --experimental-strip-types example.mts`.
The view groups purchases by customer as they arrive. Query customer `a`
before and after a new purchase to see the count and total change.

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

```text
a: 2 orders, 46.50
a: 3 orders, 47.75
```

Use `RisingWave.open({ dataDir: "./data" })` to persist tables and views.
Reopen the same directory to continue from the saved state.

### Follow the results

`subscribe()` gives the rows of a table or a view, and then every change.

```ts
import { RisingWave } from "risingwave";

const db = await RisingWave.open({ epochMs: 100 });
await db.exec("CREATE TABLE readings (sensor int, celsius double precision)");
await db.exec("CREATE MATERIALIZED VIEW highest AS SELECT sensor, max(celsius) AS celsius FROM readings GROUP BY sensor");
await db.insert("readings", [{ sensor: 1, celsius: 20.5 }, { sensor: 2, celsius: 19 }]);

let seen = 0;
const watching = (async () => {
	for await (const { changes } of db.subscribe<{ sensor: number; celsius: number }>("highest")) {
		for (const change of changes) console.log(change.op, change.row.sensor, change.row.celsius);
		seen += changes.length;
		if (seen >= 3) break;
	}
})();
while (seen < 2) await new Promise((resolve) => setTimeout(resolve, 10));
await db.insert("readings", [{ sensor: 1, celsius: 18 }, { sensor: 2, celsius: 23 }]);
await watching;
await db.close();
```

Sensor 1 keeps its maximum of 20.5 °C. Only sensor 2 sets a new maximum, so
the subscription emits one update.

```text
insert 1 20.5
insert 2 19
update 2 23
```

## Run it as a server

```sh
npx risingwave --data-dir ./data
```

```sh
psql -h 127.0.0.1 -p 4566 -d dev -U root
```

Clients for PostgreSQL work as they are: psql, JDBC, psycopg, asyncpg,
node-postgres and postgres.js are tested. The [server guide](docs/server.md)
has passwords, TLS and webhooks, and shows how to serve a database that your
program has open.

## Read a stream

Kafka needs the package `kafka-platform` next to this one. The offsets are
stored together with the views, so after a crash each message counts once.

```sql ignore
CREATE SOURCE orders (id int, customer varchar, amount numeric, placed timestamptz)
WITH (connector = 'kafka', topic = 'orders', properties.bootstrap.server = 'localhost:9092', scan.startup.mode = 'earliest')
FORMAT PLAIN ENCODE JSON;

CREATE MATERIALIZED VIEW per_minute AS
SELECT window_start, count(*) AS orders, sum(amount) AS total
FROM tumble(orders, placed, INTERVAL '1 minute')
GROUP BY window_start;
```

Anything that a program can read can be a source too. See
[connectors](docs/connectors.md).

## Guides

- [Programming interface](docs/api.md): opening, queries, types, subscriptions,
  functions of your own, errors
- [SQL](docs/sql.md): tables, views, joins, time windows, watermarks, what is
  different from RisingWave and from PostgreSQL
- [Connectors](docs/connectors.md): Kafka, formats, files, webhooks, your own
  sources and sinks
- [Server and command line](docs/server.md): users, passwords, TLS
- [Operation](docs/operation.md): what is stored when, memory, speed, trouble
- [RisingWave compatibility](docs/compatibility.md) covers comparison tests,
  connectors, and SQL behavior.

## How it compares with RisingWave

RisingWave is a distributed database written in Rust. This package does the
work of one node in one process. Choose it when the data fits on one machine
and a service of its own is more than you want: in tests, in a program or at
the edge, or for a dashboard. Choose RisingWave when you need several
machines, data larger than memory, Iceberg tables or its many cloud connectors.

The SQL is checked against RisingWave 3.1.2 with its own test files. Of the
16,108 checks for SQL, views and streaming, 15,923 give the same result
(98.9%). The [compatibility guide](docs/compatibility.md) documents the remaining differences.

The table shows milliseconds for a million rows on four cores. The embedded engine runs in memory.
RisingWave uses its single-node playground mode. PostgreSQL 16 measures one-time view creation,
while the streaming engines also maintain each view as new rows arrive.

| | this package | RisingWave 3.1.2 | PostgreSQL 16 |
|---|---:|---:|---:|
| Load the rows | 1,952 | 974 | 1,847 |
| Create a view with a filter | 83 | 582 | 40 |
| Create a view with 10,000 groups | 1,341 | 2,231 | 127 |
| Create a view with a join and groups | 1,894 | 1,993 | 114 |
| Create a view with time windows | 2,907 | 14,095 | 1,210 |
| Create a view with the top 3 of each group | 1,425 | 1,844 | 652 |
| Change 1 row under 8 views | 0.5 | 15.5 | – |
| Change 20,000 rows under 8 views | 361 | 762 | – |
| Query with groups | 156 | 433 | 58 |
| Query with a join | 585 | 2,971 | 107 |
| Query with time windows | 3,575 | 2,948 | 2,983 |

These are the middle of three runs of this package and the better of two of
RisingWave, which uses all four cores while this package uses one. `npm run
bench` runs them again. The views hold all their state in memory: the million
rows with eight views take 1.9 GB.

## Deployment planning

- **Size memory for the working set.** Tables and views live in memory. The disk directory restores their state after a restart.
- **Choose a batch size.** One thread applies changes in order. In the benchmark above, a batch of 20,000 rows occupied the thread for 0.4 seconds across eight views.
- **Make sink writes idempotent.** Recovery replays batches that were awaiting confirmation when the process stopped.
- **Stream database changes through Kafka.** Read [Debezium events](docs/connectors.md#formats) and extend queries with [SQL, JavaScript, or TypeScript functions](docs/sql.md#functions).

## Finish a subscription

```js
async function firstUpdate(db, signal) {
  for await (const batch of db.subscribe("totals", { snapshot: false, signal })) {
    return batch.changes;
  }
  return [];
}
```

Returning from the loop closes the iterator and leaves later buffered
changes unread. To interrupt a pending read, pass an `AbortController`'s
signal and call `controller.abort()`. The pending read rejects with the
signal reason and the subscription stops delivering buffered changes.
Open a new subscription with `snapshot: true` to start with the current rows.

## Rebuild after an interruption

A fresh snapshot represents current state. Replace your local view with it, then apply live changes. This example disconnects after the first snapshot, writes another row while offline and reconnects to the same database.

```ts
import { RisingWave } from "risingwave";

const db = await RisingWave.open();
try {
  await db.exec("CREATE TABLE readings (id int PRIMARY KEY)");
  await db.insert("readings", [{ id: 1 }]);
  const first = db.subscribe<{ id: number }>("readings", { snapshot: true });
  for await (const batch of first) {
    console.log(batch.changes.map(c => c.row.id)); // [1]
    break;
  }
  await db.insert("readings", [{ id: 2 }]);
  const current = new Set<number>();
  for await (const batch of db.subscribe<{ id: number }>("readings", { snapshot: true })) {
    for (const { op, row } of batch.changes) {
      if (op === "delete") current.delete(row.id);
      else current.add(row.id);
    }
    if (current.size === 2) break;
  }
  console.log([...current].sort()); // [1, 2]
} finally {
  await db.close();
}
```

## Narrow caught errors

Import `isRisingWaveError` from `risingwave` or `risingwave/errors` to narrow
a caught value. `isRisingWaveError(error, '42P01')` checks the class and the
exact `code`. Pass several values to handle a group, or just the error to
match the whole class. The root entry also exports `SqlState`.

## Development

```sh
npm install
npm run check
```

The tests run locally with the installed dependencies. [Compatibility](docs/compatibility.md#run-the-tests-yourself)
tells how to run the tests of RisingWave.

### Check crash recovery

The crash fixture stops a running process and reopens the store. It compares
the recovered data with the writes the client had already seen confirmed.

```sh
node --experimental-strip-types --test test/crash.test.ts
```

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

[lh-pkg]: https://www.npmjs.com/package/risingwave
[lh-hub]: https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs
