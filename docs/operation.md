# Operation

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md) · [Guide](usage.md)

## What is stored when

With `dataDir` and implicit flushing enabled, a write is acknowledged after
`fsync`. Tables, views, source offsets, and pending sink messages are saved
together. After a crash, they recover from the same committed state.

Server clients default to `SET implicit_flush = false`. In this mode the server
acknowledges writes before persistence. The next epoch or an explicit `FLUSH`
makes them durable. A crash before that point can lose acknowledged writes.

With `background_ddl`, `CREATE MATERIALIZED VIEW` returns immediately.
A build in progress resumes after a restart.

| | At least | At most |
|---|---|---|
| Rows from a source in a view | once | once |
| Rows sent by a sink | once | again after a failure |

## The data directory

- One process uses it at a time. A second one gets an error, also when it runs in
  another container that shares the directory. When a container was killed, a new
  one waits ten seconds to be sure that the old one is gone.
- To back it up, close the database and copy the directory.
- Checksums protect every file. A mismatch stops the read with `XX001` before
  any partial data is returned. During recovery, the database discards a
  truncated final record whose write was still awaiting confirmation.
- A new version of this package can read the tables of an older one. When it
  stores the state of a view in another way, it makes that view again when the
  database opens, and `db.problems` says so.

A table of a million rows is loaded and stored in 2.7 seconds and takes 56 MB
on disk. With a view that has a `max` for each of 10,000 groups it is 112 MB,
and the database opens in 3 to 4 seconds. A statement with one row takes 1.7 ms with
the `fsync` on the machine that was measured.

## Memory

All rows and the state of all views are in memory. For the million rows of the
benchmark with eight views that is 1.9 GB. With a data directory, a second thread
sorts each 64 MB of changes into a file. The thread uses about 200 MB
while active and releases that memory after a few seconds of inactivity.

To reduce memory use, choose the features that fit your workload.

- `CREATE SOURCE` in place of a table with a connector, when you only need
  to query the derived results.
- A watermark together with `EMIT ON WINDOW CLOSE`, or a join over a time
  window: what lies behind the watermark is thrown away.
- `CREATE TABLE … APPEND ONLY WITH (retention_seconds = …)`, which drops old
  rows.

When the watermark closes a group, the view keeps its result and releases
the counters for aggregates such as `count(DISTINCT customer)`. Opening an
older database removes any leftover counters for closed groups from the next
checkpoint. Disk space is reclaimed when the files are merged.

Give Node.js enough room with `--max-old-space-size`, in MB:

```sh
NODE_OPTIONS=--max-old-space-size=8192 npx risingwave --data-dir ./data
```

## Speed

The engine runs on one thread. A new view is built in slices, so other
statements go on in between. One large change to a table is a single step and
holds up everything else until it is done. When the program has to stay
responsive meanwhile, run the database as a server of its own.

To slow down on purpose, `source_rate_limit`, `backfill_rate_limit` and
`sink_rate_limit` say how many rows a second are read, used for a new view and
sent. They can be changed later, and 0 pauses:

```sql
CREATE TABLE t (v int) WITH (source_rate_limit = 1000);
ALTER TABLE t SET source_rate_limit = default;
```

## Monitor connectors

Check `db.problems`, `onProblem` and the command output for background
diagnostics about broker connectivity, decoding and sink writes. Connector
retries start after 0.1 seconds and back off to a maximum of 30 seconds.

`EXPLAIN` shows how a query is run, and `rw_catalog` and `SHOW JOBS` show what
is there and what is being made.

## Safety

- SQL reaches files only in the directory of `files`, and runs JavaScript only
  with `javascript: true`. Both are off by default.
- SQL can name any broker or registry, and the process then connects to it. Let
  only people you trust create sources and sinks.
- Passwords are stored as hashes. Secrets are stored as they are.
- A query of a client can use up memory and time. `SET statement_timeout` ends
  the ones that take too long.
