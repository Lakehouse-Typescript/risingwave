const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Reads the binary forms of Avro and Protobuf. Throws at the end of the input. */
export class ByteReader {
	at = 0;
	end: number;
	private readonly buffer: Buffer;

	constructor(bytes: Uint8Array, start = 0) {
		this.buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		this.at = start;
		this.end = bytes.byteLength;
	}

	/** Moves over `n` bytes and tells where they start. */
	private take(n: number): number {
		const from = this.at;
		if (!(n >= 0 && n <= this.end - from)) throw new Error("the message ends too early");
		this.at = from + n;
		return from;
	}

	skip(n: number): void {
		this.take(n);
	}

	byte(): number {
		return this.buffer[this.take(1)]!;
	}

	/** A variable-length number without a sign, of at most 64 bits. */
	varint(): number | bigint {
		let value = 0;
		let unit = 1;
		for (let i = 0; i < 7; i++) {
			const b = this.byte();
			value += (b & 0x7f) * unit;
			if (b < 0x80) return value;
			unit *= 128;
		}
		let big = BigInt(value);
		for (let shift = 49n; shift < 70n; shift += 7n) {
			const b = this.byte();
			big |= BigInt(b & 0x7f) << shift;
			if (b < 0x80) return BigInt.asUintN(64, big);
		}
		throw new Error("a number has more than 10 bytes");
	}

	/** A signed number in the zigzag form. */
	zigzag(): bigint {
		const n = this.varint();
		if (typeof n === "number") return BigInt(n % 2 === 0 ? n / 2 : -(n + 1) / 2);
		return n & 1n ? -(n >> 1n) - 1n : n >> 1n;
	}

	/** A zigzag number that has to fit into a double. */
	small(): number {
		const n = this.varint();
		if (typeof n !== "number") throw new Error("a number is out of range");
		return n % 2 === 0 ? n / 2 : -(n + 1) / 2;
	}

	/** The length of what comes next, as Protobuf writes it. */
	length(): number {
		const n = this.varint();
		if (typeof n !== "number" || n > this.end - this.at) throw new Error("the message ends too early");
		return n;
	}

	float(): number {
		return this.buffer.readFloatLE(this.take(4));
	}

	double(): number {
		return this.buffer.readDoubleLE(this.take(8));
	}

	uint32(): number {
		return this.buffer.readUInt32LE(this.take(4));
	}

	int32(): number {
		return this.buffer.readInt32LE(this.take(4));
	}

	uint64(): bigint {
		return this.buffer.readBigUInt64LE(this.take(8));
	}

	int64(): bigint {
		return this.buffer.readBigInt64LE(this.take(8));
	}

	/** A copy, which does not keep the whole message in memory. */
	bytes(n: number): Uint8Array {
		const from = this.take(n);
		return new Uint8Array(this.buffer.subarray(from, from + n));
	}

	text(n: number): string {
		const from = this.take(n);
		const text = this.buffer.toString("utf8", from, from + n);
		return text.includes("\ufffd") ? strict.decode(this.buffer.subarray(from, from + n)) : text;
	}

	/** Bytes between two places, without a copy. */
	view(from: number, to: number): Uint8Array {
		return this.buffer.subarray(from, to);
	}
}

/** Writes the binary forms of Avro and Protobuf. */
export class ByteWriter {
	private buffer: Buffer = Buffer.allocUnsafe(256);
	private at = 0;

	private room(n: number): number {
		const from = this.at;
		if (from + n > this.buffer.length) {
			const next = Buffer.allocUnsafe(Math.max(this.buffer.length * 2, from + n));
			this.buffer.copy(next, 0, 0, from);
			this.buffer = next;
		}
		this.at = from + n;
		return from;
	}

	get length(): number {
		return this.at;
	}

	byte(b: number): this {
		const from = this.room(1);
		this.buffer[from] = b;
		return this;
	}

	varint(n: number | bigint): this {
		if (typeof n === "number") {
			for (; n >= 0x80; n = Math.floor(n / 128)) this.byte((n % 128) | 0x80);
			return this.byte(n);
		}
		for (n = BigInt.asUintN(64, n); n >= 0x80n; n >>= 7n) this.byte(Number(n & 0x7fn) | 0x80);
		return this.byte(Number(n));
	}

	zigzag(n: number | bigint): this {
		if (typeof n === "number") return this.varint(n < 0 ? -n * 2 - 1 : n * 2);
		return this.varint(n < 0n ? -n * 2n - 1n : n * 2n);
	}

	float(n: number): this {
		const from = this.room(4);
		this.buffer.writeFloatLE(n, from);
		return this;
	}

	double(n: number): this {
		const from = this.room(8);
		this.buffer.writeDoubleLE(n, from);
		return this;
	}

	uint32(n: number): this {
		const from = this.room(4);
		this.buffer.writeUInt32LE(n, from);
		return this;
	}

	int32(n: number): this {
		const from = this.room(4);
		this.buffer.writeInt32LE(n, from);
		return this;
	}

	int64(n: bigint): this {
		const from = this.room(8);
		this.buffer.writeBigInt64LE(n, from);
		return this;
	}

	raw(bytes: Uint8Array): this {
		const from = this.room(bytes.length);
		this.buffer.set(bytes, from);
		return this;
	}

	/** What has been written, as bytes of their own. */
	finish(): Uint8Array {
		return new Uint8Array(this.buffer.subarray(0, this.at));
	}
}

/** The bytes of a whole number in two's complement, the highest first. */
export function signedBytes(n: bigint, size?: number): Uint8Array {
	const bits = (n < 0n ? -n - 1n : n).toString(2).length;
	const needed = n === 0n || n === -1n ? 1 : Math.floor(bits / 8) + 1;
	if (size !== undefined && needed > size) throw new Error(`${n} does not fit into ${size} bytes`);
	const out = new Uint8Array(size ?? needed);
	let rest = BigInt.asUintN(out.length * 8, n);
	for (let i = out.length - 1; i >= 0; i--, rest >>= 8n) out[i] = Number(rest & 0xffn);
	return out;
}

/** The other way round. */
export function fromSignedBytes(bytes: Uint8Array): bigint {
	if (bytes.length === 0) return 0n;
	return BigInt.asIntN(bytes.length * 8, BigInt(`0x${Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("hex")}`));
}
