# Connectors

A source brings rows in and a sink sends them out. Both are named in SQL with
`WITH (connector = '…')`.

| Connector | Source | Sink |
|---|---|---|
| `kafka` | yes | yes |
| `webhook` | tables | |
| `posix_fs`, `fs` (files) | yes | yes |
| `datagen`, `nexmark` (made-up rows) | yes | |
| `blackhole` (throws rows away) | | yes |
| your own | yes | yes |

`CREATE SOURCE` does not keep the rows. Each view reads them from the start of
the source. `CREATE TABLE … WITH (connector = …)` keeps them, so that they can
have a primary key, be updated, and be read again without the source.

```sql
CREATE TABLE measured (id int, celsius double precision)
WITH (connector = 'datagen', datagen.rows.per.second = 100, fields.id.kind = 'sequence', fields.id.start = 1, fields.id.end = 50)
FORMAT PLAIN ENCODE JSON;
```

## Kafka

Install `kafka-platform` next to this package.

```sql ignore
CREATE SOURCE clicks (user_id int, page varchar, at timestamptz, WATERMARK FOR at AS at - INTERVAL '5 seconds')
INCLUDE KEY AS key INCLUDE partition AS part INCLUDE offset AS pos INCLUDE timestamp AS sent
WITH (
	connector = 'kafka',
	topic = 'clicks',
	properties.bootstrap.server = 'broker-1:9092,broker-2:9092',
	scan.startup.mode = 'earliest'
) FORMAT PLAIN ENCODE JSON;

CREATE SINK totals_out FROM totals
WITH (connector = 'kafka', topic = 'totals', properties.bootstrap.server = 'broker-1:9092', primary_key = 'customer')
FORMAT UPSERT ENCODE JSON;
```

- `scan.startup.mode` is `earliest` (default) or `latest`.
  `scan.startup.timestamp.millis` starts at a time.
- New partitions are found while the source runs.
- `properties.security.protocol`, `properties.sasl.*` and `properties.ssl.*`
  have the names that RisingWave uses. Keep passwords out of the statement with
  [secrets](#secrets).
- Offsets are stored in the same step as the rows they belong to, so each
  message counts once in the views. The consumer group is not used for that.
- A sink writes a batch again when it was not confirmed, so messages can come
  twice after a crash. With `FORMAT UPSERT` that does no harm.

## Formats

| `FORMAT` | `ENCODE` | |
|---|---|---|
| `PLAIN` | `JSON`, `AVRO`, `PROTOBUF`, `CSV`, `BYTES`, `TEXT` | Each message is a row |
| `UPSERT` | `JSON`, `AVRO`, `PROTOBUF` | The key says which row it is. An empty value deletes it |
| `DEBEZIUM` | `JSON`, `AVRO` | Change events |
| `DEBEZIUM_MONGO`, `MAXWELL`, `CANAL` | `JSON` | Change events |

Avro, Protobuf and JSON Schema can come from a schema registry, and then the
columns come from the schema:

```sql ignore
CREATE TABLE events (*, PRIMARY KEY (id))
WITH (connector = 'kafka', topic = 'events', properties.bootstrap.server = 'localhost:9092')
FORMAT PLAIN ENCODE AVRO (schema.registry = 'http://localhost:8081');

ALTER TABLE events REFRESH SCHEMA;
```

Messages are read with the schema they were written with. A message whose
schema the registry does not know is left out and reported. When the registry
cannot be reached, the source waits for it.

What does not fit into a column becomes NULL, and a message that cannot be read
at all is left out. Both show in `db.problems`.

## Files

SQL can use files only when the program allows it, with the option `files` or
`--files`. A path that leads out of the directory is refused.

```sql
CREATE TABLE logged (id int, at timestamp, kind varchar)
WITH (connector = 'posix_fs', posix_fs.root = '.', match_pattern = '*.csv')
FORMAT PLAIN ENCODE CSV (without_header = 'false', delimiter = ',');

CREATE SINK copies FROM logged
WITH (connector = 'fs', fs.path = 'out', type = 'append-only')
FORMAT PLAIN ENCODE JSON (force_append_only = 'true');
```

The sink writes a file for each epoch with changes. While it is written, its name
ends in `.tmp`.

Files to read can end in `.gz`. New files and new lines at the end of a file are found
every `refresh.interval.sec` seconds. Other changes to a file are not seen.

A last line without a line break may be one that is still being written. It is read
once the file has not changed for ten seconds. When more of the line comes even later,
the whole line is read as another row, and `db.problems` tells of it.

## Webhooks

A table with the connector `webhook` gets a row for each HTTP request to
`/webhook/<database>/<schema>/<table>`. `VALIDATE` checks the signature.

```sql
CREATE SECRET signing_key WITH (backend = 'meta') AS 'shared with the sender';

CREATE TABLE pushes (data jsonb)
WITH (connector = 'webhook')
VALIDATE SECRET signing_key AS secure_compare(
	headers->>'x-hub-signature-256',
	'sha256=' || encode(hmac(signing_key, data, 'sha256'), 'hex')
);
```

Requests are answered once the row is stored: 200, or 401 for a wrong
signature. A server of their own takes them with `--webhook-port`, or with
`serveWebhooks()` in a program. Both refuse requests of more than 2 MB, which
`maxBodyBytes` changes. `webhookHandler()` fits into servers that use
the standard `Request` and `Response`:

```ts
import { RisingWave } from "risingwave-typescript";
import { webhookHandler } from "risingwave-typescript/server";

const db = await RisingWave.open();
await db.exec("CREATE TABLE events (id int PRIMARY KEY, kind varchar) WITH (connector = 'webhook')");
const handle = webhookHandler(db);

const response = await handle(
	new Request("http://localhost/webhook/dev/public/events", { method: "POST", body: '{"id": 1, "kind": "push"}' }),
);
console.log(response.status, (await db.query("SELECT * FROM events")).rows);
await db.close();
```

```text
200 [ { id: 1, kind: 'push' } ]
```

Whoever reaches the port can add rows to a table without `VALIDATE`.

## A source of your own

Give an object with `read()`. It yields batches of rows, and an offset with
each. After a restart, `offsets` has the last one that was stored.

```ts
import { setTimeout } from "node:timers/promises";
import { RisingWave, type SourceConnector } from "risingwave-typescript";

const ticker: SourceConnector = {
	options: ["symbol"],
	async *read({ options, offsets, signal }) {
		let next = Number(offsets.get("0") ?? 0);
		while (!signal.aborted && next < 3) {
			yield { rows: [{ symbol: options.symbol, n: next, price: 100 + next }], offset: String(++next) };
			await setTimeout(1);
		}
	},
};

const db = await RisingWave.open({ epochMs: 10, sources: { ticker } });
await db.exec("CREATE TABLE prices (symbol varchar, n int, price double precision) WITH (connector = 'ticker', symbol = 'RW')");
await db.exec("CREATE MATERIALIZED VIEW last AS SELECT symbol, count(*) AS n, max(price) AS high FROM prices GROUP BY symbol");
while ((await db.query("SELECT * FROM last WHERE n = 3")).rows.length === 0) await setTimeout(10);
console.log((await db.query("SELECT * FROM last")).rows);
await db.close();
```

```text
[ { symbol: 'RW', n: 3n, high: 102 } ]
```

- When `read()` throws, it is called again after a while with the last offsets.
- `signal` says when to stop: when the table is dropped or the database closes.
  Pass it on to whatever `read()` waits for. `close()` waits a second for a
  source that does not listen to it, and then goes on without it.
- `report(message)` tells of something wrong in the data. It shows in `db.problems`.
- A source with several parts, such as partitions, gives each batch a `split`.
  `offsets` has an offset for each.
- `deleted` in a batch takes rows away from a table with a primary key.
- With `formats`, the source gives `messages` in place of `rows`, and `FORMAT …
  ENCODE …` in SQL says how to read them.

## A sink of your own

`write()` gets the changes of an epoch. When it throws, it gets the same batch
again. `epoch` is then the same too, so a store that remembers the last epoch
can leave out what it already has.

```ts
import { setTimeout } from "node:timers/promises";
import { RisingWave, type SinkConnector } from "risingwave-typescript";

const seen: string[] = [];
const collector: SinkConnector = {
	open: () => ({
		write(batch) {
			for (const change of batch.changes()) seen.push(`${change.op} ${JSON.stringify(change.row)}`);
		},
	}),
};

const db = await RisingWave.open({ epochMs: 10, sinks: { collector } });
await db.exec("CREATE TABLE t (id int PRIMARY KEY, v varchar)");
await db.exec("CREATE SINK s FROM t WITH (connector = 'collector', type = 'upsert', primary_key = 'id')");
await db.query("INSERT INTO t VALUES (1, 'a')");
await db.query("UPDATE t SET v = 'b' WHERE id = 1");
await db.query("DELETE FROM t WHERE id = 1");
while (seen.length < 3) await setTimeout(10);
console.log(seen.join("\n"));
await db.close();
```

```text
insert {"id":1,"v":"a"}
update {"id":1,"v":"b"}
delete {"id":1,"v":"b"}
```

`CREATE SINK … INTO a_table` needs no connector: it writes the rows of a query
into a table.

## Secrets

```sql
CREATE SECRET broker_password WITH (backend = 'meta') AS 'not shown again';
```

`properties.sasl.password = secret broker_password` then uses it. Statements
such as `SHOW CREATE` show its name and not its value. In the data directory it
is stored as it is, so protect the directory.
