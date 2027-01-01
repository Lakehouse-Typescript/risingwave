# Connectors

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md) · [Guide](usage.md)

[Kafka](#kafka) · [Formats](#formats) · [Files](#files) · [Webhooks](#webhooks) · [A source of your own](#a-source-of-your-own) · [A sink of your own](#a-sink-of-your-own) · [Secrets](#secrets)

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

Use `CREATE SOURCE` for direct reads. Each view reads from the beginning of
the external source. Use `CREATE TABLE … WITH (connector = …)` to store rows
locally, define a primary key, update rows and query them independently.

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
  message counts once in the views, independently of consumer group offsets.
- Sinks retry unconfirmed batches after a restart, so delivery is at least
  once. Use `FORMAT UPSERT` with a stable key so the destination can apply
  repeated updates to the same row.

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

The source reads each message with its writer schema. It reports and skips
messages with unknown schema IDs. During a registry outage, the source waits
for the registry to recover.

For a primary key change, send every key field in the new row and the previous
key in Debezium `before`, Maxwell `old` or Canal `old`. Use an explicit `null`
for a nullable key. The JSON reader fills omitted fields
of the previous row from the new one. For a Canal update, pair each entry in
`data` with an object at the same position in `old`. The reader checks the
whole update before moving keys, so two rows can exchange keys in one message.

A Debezium JSON tombstone uses the fields in the message key. Supply each
source field used by a generated primary key so the reader can compute it.
For example, when `k AS id + 1` is the primary key, `{"id":1}` deletes the
row with `k = 2`. An explicit `{"id":null}` selects the NULL key. The reader
keeps existing rows intact when a required key field is missing, a field
has the wrong type or the key expression raises an error.

The source converts incompatible field values to NULL. The source keeps the previous row
until its replacement satisfies the `NOT NULL` checks. Check `db.problems`
for these diagnostics and for skipped messages, including malformed UTF-8.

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

The source accepts `.gz` files. On restart, the reader decompresses the saved
prefix and continues with the next record. At the end of a gzip file it saves
both the compressed size and the decompressed position. Every
`refresh.interval.sec` seconds, it checks for new files, appended lines and
appended gzip members. Publish a new file to capture in-place edits.

A newline marks a complete record. For an unterminated final line, the source
waits for ten seconds of file inactivity before reading it. If more bytes arrive
later, the source reads the extended line as another row and reports the replay
in `db.problems`.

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
import { RisingWave } from "risingwave";
import { webhookHandler } from "risingwave/server";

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
import { RisingWave, type SourceConnector } from "risingwave";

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
  Forward the signal to each operation that `read()` awaits. `close()` gives
  the source one second to stop before continuing.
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

`batch.changes(values)` accepts the [same value options as queries](api.md#types)
for both the current and previous rows. For example,
`batch.changes({ timestamptz: "microseconds", numeric: "string" })` gives
exact instants and decimal strings to a table writer.

```ts
import { setTimeout } from "node:timers/promises";
import { RisingWave, type SinkConnector } from "risingwave";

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

`CREATE SINK … INTO a_table` writes query results directly into a table.

## Secrets

```sql
CREATE SECRET broker_password WITH (backend = 'meta') AS 'not shown again';
```

`properties.sasl.password = secret broker_password` then uses it. Statements
such as `SHOW CREATE` display only the secret name. Protect the data
directory because it stores secret values in plain text.
