# Changelog

## Unreleased

- `NOT IN` subqueries now follow SQL three-valued logic in filters and
  materialized views, including empty sets, duplicates and `NULL` values.

### Upgrading materialized views

Rebuild existing materialized views that filter on a nullable `NOT IN`
subquery. Stored results from earlier versions survive a restart. Create a
replacement with the original query and a new name, then check its results
against a direct query. For a standalone view named `outstanding`, switch
the names after verification.

```sql
ALTER MATERIALIZED VIEW outstanding SWAP WITH outstanding_rebuilt;
```

The previous view remains available as `outstanding_rebuilt`. Dependencies
follow the original object, so rebuild dependent views in order and verify
downstream consumers before retiring the old objects.

## 0.1.0

The first version.

- SQL of RisingWave 3.1: tables, sources, sinks, materialized views, indexes,
  subscriptions, functions, users and privileges.
- Views are kept up to date row by row: joins, aggregates, top-N, window
  functions, time windows, watermarks and `EMIT ON WINDOW CLOSE`.
- Runs inside a program, or as a server for PostgreSQL clients with passwords
  and TLS.
- Kafka, files and webhooks, and sources, sinks and functions of the program.
- JSON, Avro, Protobuf, CSV, a schema registry, and change events of Debezium,
  Maxwell and Canal.
- Keeps its data on disk, and comes back after a crash.
