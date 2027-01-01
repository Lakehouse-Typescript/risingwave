# RisingWave TypeScript features

[Project overview](README.md) · [Quick start](README.md#quick-start) · [CLI](README.md#command-line) · [Guide](docs/usage.md)

## Maintain streaming views

- Define SQL materialized views and update the results as source rows change.
- Combine joins, aggregates, top-N queries, time windows and watermarks.

## Subscribe to results

- Start with a snapshot or follow only incoming changes.
- Stop a pending read with an abort signal and rebuild a local view after reconnecting.

## Connect producers and readers

- Read and write Kafka records using JSON, Avro, Protobuf or CSV.
- Embed the database in Node.js or expose it through the PostgreSQL protocol.

[Run it as a server](docs/usage.md#run-it-as-a-server) · [Read a stream](docs/usage.md#read-a-stream) · [Rebuild after an interruption](docs/usage.md#rebuild-after-an-interruption) · [Connector guide](docs/connectors.md)
