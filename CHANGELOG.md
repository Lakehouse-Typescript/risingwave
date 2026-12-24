# Changelog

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
