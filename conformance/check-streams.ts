import { type Stream, StreamBuilder } from "../src/stream/build.ts";
import type { Chunk } from "../src/stream/chunk.ts";
import { type Key, type Row, rowKey, sameValues } from "../src/types/value.ts";

interface Emitter {
	emit(chunk: Chunk): void;
}

/**
 * Looks at the changes that every operator of every view passes on: a row is only added when
 * there is none with its key, and only removed when it is there. Operators rely on that, and
 * the result of a view can be right by chance when it does not hold.
 */
export function checkStreams(report: (problem: string) => void): void {
	const seen = new WeakMap<object, Set<string>>();
	StreamBuilder.onStream = (stream: Stream) => {
		const op = stream.op as unknown as Emitter & { readonly name: string };
		const known = seen.get(op) ?? new Set();
		seen.set(op, known);
		if (known.has(String(stream.key))) return;
		known.add(String(stream.key));
		const keyOf = rowKey(stream.types, stream.key);
		const same = sameValues(stream.types);
		const rows = new Map<Key, Row | null>();
		const emit = op.emit.bind(op);
		const wrong = (what: string, row: Row, other?: Row | null) =>
			report(
				`${op.name} ${what}: [${row.map(String)}]${other ? `, there is [${other.map(String)}]` : ""}, key ${stream.key}, columns ${stream.names}`,
			);
		op.emit = (chunk) => {
			for (let i = 0; i < chunk.rows.length; i++) {
				const row = chunk.rows[i]!;
				const key = keyOf(row);
				const old = rows.get(key);
				if (chunk.op(i) > 0) {
					if (old !== undefined && old !== null) wrong("adds a row twice", row, old);
					rows.set(key, row);
				} else {
					if (stream.appendOnly) wrong("only adds rows, and removes one", row);
					// A row that was never seen can be from before a restart.
					if (old === null) wrong("removes a row that has gone", row);
					else if (old !== undefined && !same(old, row)) wrong("removes another version of a row", row, old);
					rows.set(key, null);
				}
			}
			emit(chunk);
		};
	};
}
