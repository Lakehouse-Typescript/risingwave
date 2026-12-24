# Server and command line

## From the command line

```sh
npx risingwave-typescript --data-dir ./data
```

| Option | |
|---|---|
| `-d`, `--data-dir <dir>` | Where the data is kept. Without it, everything is in memory. |
| `-p`, `--port <port>` | Default 4566, the port of RisingWave. |
| `-h`, `--host <host>` | Default 127.0.0.1. |
| `--auth <how>` | `password` or `trust`. |
| `--tls-cert`, `--tls-key <file>` | For TLS. `--require-tls` refuses connections without it. |
| `--webhook-port <port>` | Takes HTTP requests for [webhook tables](connectors.md#webhooks). |
| `--files <dir>` | Lets SQL read and write files in this directory. |
| `--allow-javascript` | Allows functions with JavaScript code. Everybody who may create functions can then do what the process can do. |
| `--epoch-ms <ms>` | How often views show new data. Default 1000. |
| `--run <file>` | Runs the SQL in a file first. |

An interrupt (`Ctrl+C`) or a `SIGTERM` stores what has come in, and ends.

## From a program

```ts
import { RisingWave } from "risingwave-typescript";
import { serve } from "risingwave-typescript/server";

const db = await RisingWave.open();
const server = await serve(db, { port: 0 });
console.log(new URL(server.url).protocol);

// The program goes on using the database next to the clients.
await db.exec("CREATE TABLE t (v int)");

await server.close();
await db.close();
```

```text
postgres:
```

The database stays open when the server closes.

## Who may connect

As long as no user has a password, everybody who reaches the port is let in.
That is why the server then listens only on addresses of this machine, and
refuses to start on others. As soon as a user has a password, all users need
theirs, and a user without one cannot connect.

```sql
ALTER USER root WITH PASSWORD 'choose a long one';
CREATE USER app WITH PASSWORD 'and another one';
CREATE TABLE visits (id int PRIMARY KEY, page varchar);
CREATE MATERIALIZED VIEW pages AS SELECT page, count(*) AS n FROM visits GROUP BY page;
GRANT SELECT ON MATERIALIZED VIEW pages TO app;
```

Passwords are checked with SCRAM-SHA-256 and only a hash of them is stored.
They do not hide what is sent, so use TLS when the network is not yours:

```ts check
import { readFile } from "node:fs/promises";
import { RisingWave } from "risingwave-typescript";
import { serve } from "risingwave-typescript/server";

const db = await RisingWave.open({ dataDir: "/var/lib/risingwave" });
await serve(db, {
	host: "0.0.0.0",
	auth: "password",
	tls: { cert: await readFile("cert.pem"), key: await readFile("key.pem") },
	requireTls: true,
	maxConnections: 50,
});
```

`auth: "trust"` lets everybody in on any address. Use it only where the network
itself keeps others out.

## What clients see

- The server says it is PostgreSQL 13.14.0 with RisingWave, as RisingWave does.
  The catalogs `pg_catalog`, `information_schema` and `rw_catalog` are there for
  tools that look at them.
- Prepared statements, binary values, cursors, `COPY … FROM STDIN` and
  `COPY … TO STDOUT`, and cancelling a statement work.
- Writes become visible with the next epoch, as in RisingWave. After
  `SET implicit_flush = true`, or after `FLUSH`, a client reads what it has
  written.
- `\d`, `\d a_table`, `\dt`, `\dv`, `\dm`, `\di`, `\dn`, `\du`, `\l`, `\sv` and
  `\timing` of psql work. For functions, use `SHOW FUNCTIONS`.
- `BEGIN` and `COMMIT` are accepted, but only `BEGIN READ ONLY` has an effect,
  as in RisingWave: statements are not grouped into transactions.
