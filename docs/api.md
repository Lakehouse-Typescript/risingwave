# Programming interface

Everything here is exported from `risingwave-typescript`. The server is in
`risingwave-typescript/server`, and the errors are also in
`risingwave-typescript/errors`.

## Open and close

```ts
import { RisingWave } from "risingwave-typescript";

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
| `dataDir` | none | Where the data is kept. Without it everything is in memory and gone after `close()`. One process at a time can use a directory. |
| `epochMs` | 1000 | How often views show the data of sources. Statements that change tables make their changes visible at once. |
| `sources`, `sinks` | | [Connectors of your own](connectors.md#a-source-of-your-own). |
| `functions` | | [Functions of your own](#functions-of-your-own). |
| `files` | false | The directory that SQL may read and write files in, or `true` for all files. |
| `javascript` | false | Allows `CREATE FUNCTION … LANGUAGE javascript`. The code runs with the rights of the process. |
| `settings` | | Settings that sessions start with, as `SET` takes them. |
| `values` | | [How values come out](#types). |
| `onProblem` | | Told about trouble that no statement reports, such as a message that cannot be read. |
| `onNotice` | | Told about the notices of statements. |

`close()` stores what has come in and stops the connectors. The database also
has `Symbol.asyncDispose`, so with TypeScript, or Node.js 24 and later, this
closes it at the end of the block:

```ts
import { RisingWave } from "risingwave-typescript";

await using db = await RisingWave.open();
console.log((await db.query("SELECT 1 + 1 AS two")).rows);
```

```text
[ { two: 2 } ]
```

## Run statements

```ts
import { RisingWave } from "risingwave-typescript";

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
  and gives a result for each. It stops at the first that fails.
- `stream(sql, params, { signal, rowMode })` gives rows without holding all of
  them. The rows are those of the moment when the loop starts, and other
  statements can run inside of the loop, also on the same connection.
- `insert(table, rows)` is the fastest way to add many rows.

An `AbortSignal` stops a statement. The type in `query<User>` is what you say
the rows are. It is not checked.

A row is an object with the names of the columns, so two columns with the same
name become one. Name them with `AS` when you need both, or ask for arrays:

```ts
import { RisingWave } from "risingwave-typescript";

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

## Follow changes

`subscribe(relation, { snapshot, signal })` follows a table or a materialized
view. It first gives the rows that are there, unless `snapshot` is false, and
then the changes of each epoch. A change has `op` and `row`, and an update also
has `before`. It counts from the call: nothing is missed when the loop starts
later.

```ts
import { RisingWave } from "risingwave-typescript";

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

The changes of an epoch belong together. For a reader that is slower than the
changes come, epochs are merged, so that memory does not fill up. The loop ends
when the relation is dropped and when the database is closed. When `signal` is
aborted, it throws the reason, as everything with a signal does.

## Connections

The object from `open()` is a connection as the user `root`. `connect()` gives
more of them, with settings and a user of their own. The statements of one
connection run one after the other.

```ts
import { RisingWave } from "risingwave-typescript";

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
| `numeric` | `Decimal` | `String(d)` and `Number(d)` convert it. `values: { numeric: "number" }` gives numbers, which are rounded |
| `varchar` | `string` | |
| `bytea` | `Uint8Array` | |
| `timestamptz` | `Date` | `values: { timestamptz: "string" }` keeps the microseconds |
| `date`, `time`, `timestamp`, `interval` | `string` | such as `2024-02-29` and `2024-02-29 13:00:00` |
| `jsonb` | the plain value | |
| `T[]`, `vector` | `Array` | |
| `struct<…>` | object | |
| `map(K, V)` | `Map` | |
| NULL | `null` | |

Parameters and `insert()` take the same values, and also text in the form that
SQL reads. `undefined` counts as NULL in a parameter, and in `insert()` as a
column that was left out.

`JSON.stringify` cannot write a `bigint`, and `count(*)` is one. Cast it, as in
`count(*)::int`, or ask for numbers with `values: { int8: "number" }`. In
`jsonb`, too, whole numbers that a `number` cannot hold exactly come as
`bigint`.

A `Decimal` cannot be used with `+` and `<`. It has methods for that, which give
the same results as SQL:

```ts
import { Decimal } from "risingwave-typescript";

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
import { RisingWave } from "risingwave-typescript";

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
- A function has to give the same result for the same arguments, and cannot be
  asynchronous. One that never returns stops the whole process.
- An aggregate with `retract(state, …)` can take rows back. Without it, a group
  that loses a row is computed again.

## Errors

Errors of the database are a `RisingWaveError`. Its `code` is the SQLSTATE that
PostgreSQL has for the same error, and `SqlState` has names for them. Some
errors have a `detail`, a `hint` or a `position` in the statement.

```ts
import { RisingWave, RisingWaveError, SqlState } from "risingwave-typescript";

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

A connector that fails does not stop a statement. It is tried again, and
`db.problems` and `onProblem` tell what happened.
