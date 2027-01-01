# Programming interface

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md) · [Guide](usage.md)

[Open and close](#open-and-close) · [Run statements](#run-statements) · [Follow changes](#follow-changes) · [Connections](#connections) · [Types](#types) · [Functions of your own](#functions-of-your-own) · [Errors](#errors)

Everything here is exported from `risingwave`. The server is in
`risingwave/server`, and the errors are also in
`risingwave/errors`.

## Open and close

```ts
import { RisingWave } from "risingwave";

const db = await RisingWave.open({
	dataDir: "./data",
	epochMs: 200,
	onProblem: (problem) => console.error(problem.source, problem.message),
});
await db.exec("CREATE TABLE IF NOT EXISTS users (id int PRIMARY KEY, name varchar)");
await db.close();
```

| Option | Default | |
|---|---|---|
| `dataDir` | none | Set a directory for persistence across restarts. The default in-memory store lasts until `close()`. Each directory supports one process at a time. |
| `epochMs` | 1000 | How often views show the data of sources. Statements that change tables make their changes visible at once. |
| `sources`, `sinks` | | [Connectors of your own](connectors.md#a-source-of-your-own). |
| `functions` | | [Functions of your own](#functions-of-your-own). |
| `files` | false | The directory that SQL may read and write files in, or `true` for all files. |
| `javascript` | false | Allows `CREATE FUNCTION … LANGUAGE javascript`. The code runs with the rights of the process. |
| `settings` | | Settings that sessions start with, as `SET` takes them. |
| `values` | | [How values come out](#types). |
| `onProblem` | | Receives background diagnostics, including message decoding errors. |
| `onNotice` | | Told about the notices of statements. |

`close()` stores what has come in and stops the connectors. The database also
has `Symbol.asyncDispose`, so with TypeScript, or Node.js 24 and later, this
closes it at the end of the block:

```ts
import { RisingWave } from "risingwave";

await using db = await RisingWave.open();
console.log((await db.query("SELECT 1 + 1 AS two")).rows);
```

```text
[ { two: 2 } ]
```

## Run statements

```ts
import { RisingWave } from "risingwave";

interface User {
	id: number;
	name: string | null;
}

const db = await RisingWave.open();
await db.exec("CREATE TABLE users (id int PRIMARY KEY, name varchar); CREATE INDEX by_name ON users (name)");

// Many rows at once. Columns that are left out get their default.
await db.insert<User>("users", [{ id: 1, name: "Ada" }, { id: 2, name: "Grace" }, { id: 3 }]);

// One statement, with values for $1, $2 and so on.
const { rows, columns, command, rowCount } = await db.query<User>("SELECT * FROM users WHERE name = $1", ["Ada"]);
console.log(rows[0]?.id, columns.map((c) => c.type), command, rowCount);

// Rows of a large result, one by one.
for await (const user of db.stream<User>("SELECT * FROM users ORDER BY id")) console.log(user.id, user.name);

await db.close();
```

```text
1 [ 'integer', 'character varying' ] SELECT 1 1
1 Ada
2 Grace
3 null
```

- `query(sql, params, { signal, rowMode })` runs one statement and gives its
  rows.
- `exec(sql, { signal })` runs several statements that are separated by `;`,
  and gives a result for each. It stops at the first error.
- `stream(sql, params, { signal, rowMode })` gives rows without holding all of
  them. The rows are those of the moment when the loop starts, and other
  statements can run inside of the loop, also on the same connection.
- `insert(table, rows)` adds an iterable of row objects.
- `insertArrow(table, batch)` reads a table or record batch by column name.
  It binds each vector once, converts values with the same rules as `insert`,
  and validates the full input before submitting the rows. Both methods return
  the number of input rows.

Pass an `AbortSignal` to cancel a statement. `query<User>` declares the expected
row shape for TypeScript. Validate rows in your application for runtime checks.

A row is an object with the names of the columns, so two columns with the same
name become one. Name them with `AS` when you need both, or ask for arrays:

```ts
import { RisingWave } from "risingwave";

const db = await RisingWave.open();
const { rows } = await db.query<[number, string]>("SELECT 1 AS x, 'a' AS x", [], { rowMode: "array" });
for (const [n, text] of rows) console.log(n + 1, text.toUpperCase());
await db.close();
```

```text
2 A
```

What `query` and `insert` have written can be read by the next statement, also
in the views that depend on it. `SET implicit_flush = false` turns that off:
writes are then faster and become visible with the next epoch, or after
`db.flush()`.

### Insert an Arrow batch

Both `arrow-typescript` and Apache Arrow JS provide the required table and
record batch interface. For a stream, submit each batch as it arrives.
Omitted columns receive their defaults. A null entry supplies SQL NULL.

```ts
import { field, schema, tableFromArrays } from "arrow-typescript";
import { RisingWave } from "risingwave";

const db = await RisingWave.open();
try {
  await db.exec("CREATE TABLE trips (id bigint PRIMARY KEY, station varchar)");
  const trips = tableFromArrays(
    { station: ["west", "east"], id: [9007199254740992n, 9007199254740993n] },
    schema([field("station", "utf8"), field("id", "int64")]),
  );
  for (const batch of trips.batches) await db.insertArrow("trips", batch);
} finally {
  await db.close();
}
```

## Follow changes

`subscribe(relation, { snapshot, signal })` follows a table or a materialized
view. By default it emits the current rows, then the changes from each epoch.
Set `snapshot: false` to receive just the changes. Each change includes `op` and
`row`, and updates also include `before`. The subscription captures changes from
the moment you call `subscribe()`, even if iteration begins later.

```ts
import { RisingWave } from "risingwave";

const db = await RisingWave.open();
await db.exec("CREATE TABLE stock (item varchar PRIMARY KEY, n int); INSERT INTO stock VALUES ('pen', 3)");

for await (const { changes, snapshot } of db.subscribe<{ item: string; n: number }>("stock")) {
	for (const c of changes) console.log(snapshot, c.op, c.row, c.op === "update" ? c.before : "");
	if (!snapshot) break;
	await db.query("UPDATE stock SET n = 2 WHERE item = 'pen'");
}
await db.close();
```

```text
true insert { item: 'pen', n: 3 } 
false update { item: 'pen', n: 2 } { item: 'pen', n: 3 }
```

Changes arrive in groups called epochs. The subscription merges epochs to bound
memory use when updates outpace the reader. Dropping the relation or closing
the database ends the loop. Aborting `signal` throws the supplied reason.

## Connections

The object from `open()` is a connection as the user `root`. `connect()` gives
more of them, with settings and a user of their own. The statements of one
connection run one after the other.

```ts
import { RisingWave } from "risingwave";

const db = await RisingWave.open();
await db.exec("CREATE TABLE secrets (v varchar); CREATE USER reader");
const reader = db.connect({ user: "reader", settings: { timezone: "Europe/Berlin" } });
await reader.query("SELECT * FROM secrets").catch((error) => console.log(error.code, error.message));
await reader.close();
await db.close();
```

```text
42501 Permission denied: permission denied for table "secrets"
```

## Types

| SQL | JavaScript | |
|---|---|---|
| `boolean` | `boolean` | |
| `smallint`, `integer`, `real`, `double precision` | `number` | |
| `bigint`, `rw_int256` | `bigint` | `values: { int8: "number" }` gives numbers, and throws for one that is too large to be exact |
| `numeric` | `Decimal` | `values: { numeric: "string" }` keeps the digits and scale. `"number"` gives rounded numbers |
| `varchar` | `string` | |
| `bytea` | `Uint8Array` | |
| `timestamptz` | `Date` | `"string"` keeps the microseconds. `"microseconds"` gives a `bigint` since the Unix epoch |
| `date` | `string` | `"days"` gives a `number` of days since 1970-01-01 |
| `time` | `string` | `"microseconds"` gives a `bigint` since midnight |
| `timestamp` | `string` | `"microseconds"` gives a `bigint` since 1970-01-01 00:00:00 on the local clock |
| `interval` | `string` | such as `1 mon 2 days` |
| `jsonb` | the plain value | |
| `T[]`, `vector` | `Array` | |
| `struct<…>` | object | |
| `map(K, V)` | `Map` | |
| NULL | `null` | |

Parameters and `insert()` take the same values, and also text in the form that
SQL reads. `undefined` counts as NULL in a parameter, and in `insert()` as a
column that was left out.

### Rows from Iceberg and Delta

`insert()`, parameters and native sources accept integer day counts and
`bigint` microseconds directly. The SQL column determines the unit and the
time zone semantics. Choose the same units on output to pass rows from
queries, streams and subscriptions on to another table.

```ts
import { RisingWave } from "risingwave";

const db = await RisingWave.open({
	values: {
		date: "days", time: "microseconds", timestamp: "microseconds",
		timestamptz: "microseconds", numeric: "string",
	},
});
await db.exec("CREATE TABLE events (id bigint, day date, ts timestamptz, price numeric)");
await db.insert("events", [{ id: 9007199254740993n, day: -1, ts: -1n, price: "12.3400" }]);
console.log((await db.query("SELECT * FROM events")).rows[0]);
await db.close();
```

```text
{ id: 9007199254740993n, day: -1, ts: -1n, price: '12.3400' }
```

Use `date: "days"` for Iceberg and `date: "string"` for Delta. For SQL
`timestamp` values with nanosecond precision, the default string keeps all
nine fractional digits. Requesting microseconds checks that the conversion
is exact. [Native sinks](connectors.md#a-sink-of-your-own) take these options
on `batch.changes(values)`.

### Numeric precision

`count(*)` returns a `bigint`. Convert it to a decimal string to preserve its
full precision in JSON. For counts in range, cast with `count(*)::int` or
request numbers with `values: { int8: "number" }`. `jsonb` returns large
integers outside the exact `number` range as `bigint` too.

Use the arithmetic and comparison methods on `Decimal` for SQL semantics.

```ts
import { Decimal } from "risingwave";

const price = Decimal.parse("19.99");
const total = price.mul(Decimal.fromNumber(3)).round(1);
console.log(String(total), total.compare(price) > 0, total.toNumber());
```

```text
60.0 true 60
```

## Functions of your own

A function of the program can be used in SQL once it is declared there.

```ts
import { RisingWave } from "risingwave";

const db = await RisingWave.open({
	functions: {
		domain: (email: string) => email.split("@")[1] ?? null,
		*words(text: string) {
			yield* text.split(" ");
		},
		spread: {
			createState: () => ({ low: Infinity, high: -Infinity }),
			accumulate: (s: { low: number; high: number }, v: number) => ({ low: Math.min(s.low, v), high: Math.max(s.high, v) }),
			finish: (s: { low: number; high: number }) => s.high - s.low,
		},
	},
});
await db.exec(`
	CREATE FUNCTION domain(varchar) RETURNS varchar LANGUAGE typescript AS 'domain';
	CREATE FUNCTION words(varchar) RETURNS TABLE (word varchar) LANGUAGE typescript AS 'words';
	CREATE AGGREGATE spread(int) RETURNS int LANGUAGE typescript AS 'spread';
`);
console.log((await db.query("SELECT domain('ada@example.com') AS d")).rows);
console.log((await db.query("SELECT word FROM words('a b') AS t(word)")).rows);
console.log((await db.query("SELECT spread(v) AS s FROM (VALUES (3), (10), (5)) AS t(v)")).rows);
await db.close();
```

```text
[ { d: 'example.com' } ]
[ { word: 'a' }, { word: 'b' } ]
[ { s: 7 } ]
```

- Give the same functions each time you open the directory, because views use them.
- Use synchronous functions that give the same result for the same arguments.
  Keep them bounded because they run on the main thread.
- An aggregate with `retract(state, …)` can take rows back. Without it, a group
  that loses a row is computed again.

## Errors

Errors of the database are a `RisingWaveError`. Its `code` is the SQLSTATE that
PostgreSQL has for the same error, and `SqlState` has names for them. Some
errors have a `detail`, a `hint` or a `position` in the statement.

```ts
import { RisingWave, RisingWaveError, SqlState } from "risingwave";

const db = await RisingWave.open();
try {
	await db.query("SELECT * FROM nowhere");
} catch (error) {
	if (error instanceof RisingWaveError && error.code === SqlState.UndefinedTable) console.log(error.code, error.message);
	else throw error;
}
await db.close();
```

```text
42P01 table or source not found: nowhere
```

The database retries connector errors in the background while statements
continue. Check `db.problems` or `onProblem` for diagnostics.
