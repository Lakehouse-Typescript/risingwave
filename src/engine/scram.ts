import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";

const ITERATIONS = 4096;
const hmac = (key: Uint8Array, text: string) => createHmac("sha256", key).update(text).digest();
const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest();

/** What is stored of a password, in the format of PostgreSQL. The password cannot be read from it. */
export function scramVerifier(password: string, salt: Uint8Array = randomBytes(16)): string {
	const salted = pbkdf2Sync(password.normalize("NFKC"), salt, ITERATIONS, 32, "sha256");
	const stored = sha256(hmac(salted, "Client Key"));
	return `SCRAM-SHA-256$${ITERATIONS}:${Buffer.from(salt).toString("base64")}$${stored.toString("base64")}:${hmac(salted, "Server Key").toString("base64")}`;
}
