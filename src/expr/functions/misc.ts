import { crc32 } from "node:zlib";
import { bindError } from "../../errors.ts";
import { DataType, typeByOid } from "../../types/data-type.ts";
import { ROW_ID_EPOCH_MS } from "../../types/datetime.ts";
import { opsOf, type Value } from "../../types/value.ts";
import { define } from "../registry.ts";

define("rw_epoch_to_ts(int8) -> timestamptz", (epoch: bigint) => ((epoch >> 16n) + ROW_ID_EPOCH_MS) * 1000n, { safe: true });
define("format_type(int4, int4) -> varchar", (oid: number | null) => (oid === null ? null : (typeByOid(oid)?.toString() ?? "???")), {
	safe: true,
	strict: false,
});

const NULL_BYTES = Buffer.from([0xf0, 0xff, 0xff, 0xff]);

/** The bytes of a value that go into the hash of its row. */
function hashedBytes(type: DataType): (v: Value) => Uint8Array {
	const ops = opsOf(type);
	const fixed = (size: number, write: (b: Buffer, v: Value) => void) => (v: Value) => {
		const b = Buffer.alloc(size);
		write(b, v);
		return b;
	};
	switch (type.kind) {
		case "boolean":
			return fixed(1, (b, v) => b.writeUInt8(Number(v)));
		case "int2":
			return fixed(2, (b, v) => b.writeInt16LE(v as number));
		case "int4":
			return fixed(4, (b, v) => b.writeInt32LE(v as number));
		case "int8":
		case "serial":
			return fixed(8, (b, v) => b.writeBigInt64LE(v as bigint));
		default:
			return (v) => Buffer.concat([Buffer.from(ops.toText(v, "UTC")), Buffer.from([0xff])]);
	}
}

/** The virtual node of a key, for `rw_vnode(count, ...)`. */
define("rw_vnode(int4, ...) -> int2", null, {
	strict: false,
	make: ({ types, constants }) => {
		const count = constants[0];
		if (count === undefined) throw bindError("the first argument (vnode count) must be a constant");
		if (count === null) throw bindError("the first argument (vnode count) must not be NULL");
		if ((count as number) < 1 || (count as number) > 32768) {
			throw bindError("the first argument (vnode count) must be in range 1..=32768");
		}
		const bytes = types.slice(1).map(hashedBytes);
		return (_, ...args: Value[]) => {
			let h = 0;
			for (const [i, v] of args.entries()) h = crc32(v === null ? NULL_BYTES : bytes[i]!(v), h);
			return h % (count as number);
		};
	},
});

/** Applies the lambda to every element. */
define("array_transform(anyarray, any) -> anyarray", null, {
	ret: ([, body]) => DataType.list(body!),
	build: ([list, body], { args }) => {
		const lambda = args[1]!;
		if (lambda.kind !== "lambda" || lambda.params.length !== 1)
			throw bindError("array_transform needs a lambda with one argument, like |x| x + 1");
		const { cell } = lambda.params[0]!;
		return (row) => {
			const items = list!(row) as Value[] | null;
			if (items === null) return null;
			return items.map((x) => {
				cell.value = x;
				return body!(row);
			});
		};
	},
});
define("map_filter(anymap, any) -> anymap", null, {
	ret: ([map]) => map!,
	build: ([map, body], { args }) => {
		const lambda = args[1]!;
		if (lambda.kind !== "lambda" || lambda.params.length !== 2)
			throw bindError("map_filter needs a lambda with two arguments, like |k, v| v > 1");
		const [k, v] = lambda.params;
		return (row) => {
			const entries = map!(row) as [Value, Value][] | null;
			if (entries === null) return null;
			return entries.filter((e) => {
				k!.cell.value = e[0];
				v!.cell.value = e[1];
				return body!(row) === true;
			});
		};
	},
});
