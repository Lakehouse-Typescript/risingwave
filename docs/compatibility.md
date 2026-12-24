# Compatibility with RisingWave

## How it is tested

RisingWave 3.1.2 comes with files of SQL statements and the results they have
to give. `conformance/` runs them against this package.

| Tests | Files that pass whole | Checks that pass |
|---|---:|---:|
| `ddl`, `dml` | 52 of 67 | 2,136 of 2,227 |
| `batch` | 28 of 34 | 9,997 of 10,036 |
| `streaming` | 124 of 133 | 3,790 of 3,845 |
| Kafka sources | 18 of 30 | 759 of 821 |
| Kafka sinks and older formats | 11 of 16 | 608 of 630 |

For a statement that has to fail, the check is that it fails. The texts of
errors are often the same, and not always.

These files show what somebody has thought of. So there are random tests, too:

- Random queries and expressions run on this package and on a real server, and
  the results are compared.
- Random views are changed at random, and after each change they have to be
  equal to the same query on the tables. The database is closed and opened in
  between. This is a part of the unit tests.
- A process that writes is killed at random moments, and what it had confirmed
  has to be there.

psql, JDBC, psycopg, asyncpg, node-postgres and postgres.js have been run
against the server. Avro and Protobuf messages in the tests are written by
`fastavro` and `protoc`.

## What is missing

**Connectors.** Change data capture straight from PostgreSQL, MySQL, SQL Server
and MongoDB (their Debezium events in Kafka can be read); Pulsar, Kinesis,
Pub/Sub, NATS and MQTT; S3 and other cloud storage; Iceberg; and all sinks but
Kafka, files, tables and your own. AWS Glue as a schema registry. Webhooks over
WebSocket.

**Functions.** Functions in Python, Rust and WebAssembly, functions on another
server, asynchronous functions, `ai_decide` and `openai_embedding`.

**The column `_rw_timestamp`** of every table, which tells when a row was last
written. A column with `DEFAULT now()` tells at least when it was added.

**What belongs to a cluster.** Several nodes, resource groups, `ALTER … SET
PARALLELISM` (accepted, without effect), compaction groups, `DESCRIBE
FRAGMENTS`, tables that show internal state, and engine settings for one job.

## What is different on purpose

**More is allowed.** Cross joins and joins without an equality in views; window
functions without `PARTITION BY` in views; outer columns in lambdas; `PREPARE`;
`(a, b) IN (SELECT …)`; `\d a_table` and `\dt pattern` of psql 14 to 19, with
the columns of `pg_class` and other catalogs that psql asks for; `pg_size_pretty`;
more formats for Kafka tables; `bootstrap-insert` of Maxwell; `fixed` and
`timestamp-nanos` of Avro.

**Results that RisingWave gets wrong.** This package gives what the query says:

- A full join keeps rows whose columns are all NULL.
- `bool_and`, `bit_xor` and `sum` of floats are NULL for a group that has lost
  all its values. RisingWave gives true, 0 and 0 in a view.
- `var_samp` and `stddev` of integers do not overflow.
- `approx_count_distinct` gives the exact number.
- `coth(0)`, `regexp_replace` with a start, and `DISTINCT` or `ORDER BY` over a
  subquery with one row.

**More care.** A function that a view uses cannot be dropped. `ALTER SYSTEM`
needs a superuser. The server does not listen on other addresses without
passwords.

**Small things.** `EXPLAIN` and the text of index definitions; the last digit
of some floating-point results; `rw_vnode` of floats, decimals and dates;
`pg_settings` has only the settings that exist here; a row that a sink cannot
write stops the sink until the row is gone or the sink is changed, and
RisingWave drops it.

## Run the tests yourself

Get the sources of RisingWave 3.1.2, and give the folders to test:

```sh
git clone --depth 1 --branch v3.1.2 https://github.com/risingwavelabs/risingwave
node conformance/run.ts --verbose risingwave/e2e_test/batch risingwave/e2e_test/streaming
```

With `--kafka` it starts a broker and a schema registry in the process.
`RISINGWAVE_SOURCES` then has to be the folder of the sources. With
`--server host:port` the same files run against a real server, and
`SLT_RESTART=3` closes and opens the database before every third statement.

```sh
RANDOM_SEEDS=1-200 npm test
node conformance/random.ts --server 127.0.0.1:4566 --kind queries
```
