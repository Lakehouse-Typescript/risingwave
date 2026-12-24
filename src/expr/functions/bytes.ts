import { createCipheriv, createDecipheriv, createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { crc32 } from "node:zlib";
import { invalidInput, invalidParam, messageOf, RisingWaveError, SqlState } from "../../errors.ts";
import { parseBytea } from "../../types/value.ts";
import { define } from "../registry.ts";

const safe = { safe: true };
const bytes = (b: Uint8Array): Buffer => Buffer.from(b.buffer, b.byteOffset, b.length);

const badFormat = (f: string) => invalidParam("format", `unrecognized encoding: "${f}"`);
define("encode(bytea, varchar) -> varchar", (b: Uint8Array, format: string) => {
	switch (format) {
		case "base64":
			return bytes(b)
				.toString("base64")
				.replace(/(.{76})/g, "$1\n");
		case "hex":
			return bytes(b).toString("hex");
		case "escape": {
			let out = "";
			for (const c of b) out += c === 0 || c > 127 ? `\\${c.toString(8).padStart(3, "0")}` : c === 92 ? "\\\\" : String.fromCharCode(c);
			return out;
		}
		default:
			throw badFormat(format);
	}
});
define("decode(varchar, varchar) -> bytea", (s: string, format: string) => {
	switch (format) {
		case "base64": {
			const t = s.replace(/[\r\n \t]/g, "");
			if (!/^[A-Za-z0-9+/]*={0,2}$/.test(t)) throw invalidInput("base64", s);
			if (t.length % 4 !== 0) throw invalidParam("data", "invalid base64 end sequence");
			return Buffer.from(t, "base64");
		}
		case "hex": {
			const t = s.replace(/[\r\n \t]/g, "");
			if (t.length % 2 === 1 || !/^[0-9a-fA-F]*$/.test(t)) throw invalidInput("hex", s);
			return Buffer.from(t, "hex");
		}
		case "escape":
			return /^\\x/i.test(s) ? Buffer.from(s) : parseBytea(s);
		default:
			throw badFormat(format);
	}
});
const checkEncoding = (name: string): void => {
	if (!/^utf-?8$/i.test(name)) throw invalidParam("encoding", `unrecognized encoding: "${name}"`);
};
const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
define("convert_from(bytea, varchar) -> varchar", (b: Uint8Array, encoding: string) => {
	checkEncoding(encoding);
	try {
		return strictUtf8.decode(b);
	} catch {
		throw invalidParam("data", "invalid utf-8 sequence");
	}
});
define("convert_to(varchar, varchar) -> bytea", (s: string, encoding: string) => {
	checkEncoding(encoding);
	return Buffer.from(s, "utf8");
});

const md5 = (data: string | Uint8Array) => createHash("md5").update(data).digest("hex");
define("md5(varchar) -> varchar", md5, safe);
define("md5(bytea) -> varchar", md5, safe);
for (const name of ["sha1", "sha224", "sha256", "sha384", "sha512"]) {
	define(`${name}(bytea) -> bytea`, (b: Uint8Array) => createHash(name).update(b).digest(), safe);
}
define("hmac(varchar, bytea, varchar) -> bytea", (secret: string, payload: Uint8Array, algorithm: string) => {
	if (algorithm !== "sha1" && algorithm !== "sha256")
		throw new RisingWaveError(SqlState.InvalidParameterValue, `Unsupported SHA type: ${algorithm}`);
	return createHmac(algorithm, secret).update(payload).digest();
});
define(
	"secure_compare(varchar, varchar) -> boolean",
	(a: string, b: string) => {
		const x = Buffer.from(a);
		const y = Buffer.from(b);
		return x.length === y.length && timingSafeEqual(x, y);
	},
	safe,
);
define("crc32(bytea) -> int8", (b: Uint8Array) => BigInt(crc32(b)), safe);
const CRC32C = new Uint32Array(256).map((_, i) => {
	let c = i;
	for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0x82f63b78 : c >>> 1;
	return c >>> 0;
});
define(
	"crc32c(bytea) -> int8",
	(b: Uint8Array) => {
		let c = 0xffffffff;
		for (const x of b) c = CRC32C[(c ^ x) & 255]! ^ (c >>> 8);
		return BigInt((c ^ 0xffffffff) >>> 0);
	},
	safe,
);

function cipher(key: Uint8Array, mode: string): { name: string; iv: Buffer | null; pad: boolean } {
	const m = /^aes(?:-(cbc|ecb))?(?:\/pad:(pkcs|none))?$/.exec(mode);
	if (m === null) throw invalidParam("mode", `invalid mode: ${mode}, expect pattern algorithm[-mode][/pad:padding]`);
	if (![16, 24, 32].includes(key.length)) throw invalidParam("key", `invalid key length: ${key.length}, expect 16, 24 or 32`);
	const block = m[1] ?? "cbc";
	return { name: `aes-${key.length * 8}-${block}`, iv: block === "ecb" ? null : Buffer.alloc(16), pad: m[2] !== "none" };
}
for (const [name, create] of [
	["encrypt", createCipheriv],
	["decrypt", createDecipheriv],
] as const) {
	define(`${name}(bytea, bytea, varchar) -> bytea`, (data: Uint8Array, key: Uint8Array, mode: string) => {
		const c = cipher(key, mode);
		try {
			const run = create(c.name, key, c.iv).setAutoPadding(c.pad);
			return Buffer.concat([run.update(data), run.final()]);
		} catch (cause) {
			throw new RisingWaveError(SqlState.DataException, `${name} failed: ${messageOf(cause)}`, { cause });
		}
	});
}

const bitIndex = (name: string, b: Uint8Array, n: bigint): number => {
	const max = BigInt(b.length * 8);
	if (n < 0n || n >= max) throw invalidParam(name, `index ${n} out of valid range, 0..${max - 1n}`);
	return Number(n);
};
const byteIndex = (name: string, b: Uint8Array, n: number): number => {
	if (n < 0 || n >= b.length) throw invalidParam(name, `index ${n} out of valid range, 0..${b.length - 1}`);
	return n;
};
define("get_bit(bytea, int8) -> int4", (b: Uint8Array, n: bigint) => {
	const i = bitIndex("get_bit", b, n);
	return (b[i >> 3]! >> (i & 7)) & 1;
});
define("set_bit(bytea, int8, int4) -> bytea", (b: Uint8Array, n: bigint, v: number) => {
	const i = bitIndex("set_bit", b, n);
	if (v !== 0 && v !== 1) throw invalidParam("set_bit", `value ${v} is invalid, new bit must be 0 or 1`);
	const out = Buffer.from(b);
	out[i >> 3] = v === 1 ? out[i >> 3]! | (1 << (i & 7)) : out[i >> 3]! & ~(1 << (i & 7));
	return out;
});
define("get_byte(bytea, int4) -> int4", (b: Uint8Array, n: number) => b[byteIndex("get_byte", b, n)]!);
define("set_byte(bytea, int4, int4) -> bytea", (b: Uint8Array, n: number, v: number) => {
	const out = Buffer.from(b);
	out[byteIndex("set_byte", b, n)] = v & 255;
	return out;
});
define(
	"bit_count(bytea) -> int8",
	(b: Uint8Array) => {
		let n = 0;
		for (let x of b) for (; x !== 0; x &= x - 1) n++;
		return BigInt(n);
	},
	safe,
);
define(
	"pgwire_send(int8) -> bytea",
	(n: bigint) => {
		const out = Buffer.alloc(8);
		out.writeBigInt64BE(n);
		return out;
	},
	safe,
);
define("pgwire_recv(bytea) -> int8", (b: Uint8Array) => {
	if (b.length !== 8) throw invalidParam("bytea", "int8recv needs 8 bytes");
	return bytes(b).readBigInt64BE();
});
define("gen_random_uuid() -> varchar", () => randomUUID(), { volatile: true, safe: true });

const badAddress = (s: string) => invalidParam("str", `Invalid IP address: ${s}`);
define("inet_aton(varchar) -> int8", (s: string) => {
	const parts = s.split(".");
	if (parts.length < 4) throw badAddress(s);
	let n = 0n;
	for (const p of parts.slice(0, 4)) {
		if (!/^\+?\d+$/.test(p) || Number(p) > 255) throw badAddress(s);
		n = (n << 8n) | BigInt(Number(p));
	}
	return n;
});
define("inet_ntoa(int8) -> varchar", (n: bigint) => {
	if (n < 0n || n > 0xffffffffn) throw invalidParam("num", `Invalid IP number: ${n}`);
	return [24n, 16n, 8n, 0n].map((s) => (n >> s) & 255n).join(".");
});
define("hex_to_int256(varchar) -> int256", (s: string) => {
	const m = /^(-?)0[xX]([0-9a-fA-F]+)$/.exec(s);
	if (m === null) throw new RisingWaveError(SqlState.InvalidTextRepresentation, `Parse error: failed to parse hex '${s.slice(0, 66)}'`);
	const n = BigInt(`0x${m[2]}`);
	if (n >= 1n << 256n) throw new RisingWaveError(SqlState.NumericValueOutOfRange, "Numeric out of range");
	return BigInt.asIntN(256, m[1] === "-" ? -n : n);
});
