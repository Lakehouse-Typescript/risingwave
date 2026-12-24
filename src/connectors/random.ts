/** Random numbers that are the same for the same seed. */
export class Random {
	private state: number;

	constructor(seed: number) {
		this.state = seed >>> 0;
		// Seeds that are close together give numbers that are not.
		for (let i = 0; i < 3; i++) this.next();
	}

	/** A number from 0 up to 2^32, without the end. */
	next(): number {
		this.state = (this.state + 0x9e3779b9) >>> 0;
		let z = this.state;
		z = Math.imul(z ^ (z >>> 16), 0x21f0aaad);
		z = Math.imul(z ^ (z >>> 15), 0x735a2d97);
		return (z ^ (z >>> 15)) >>> 0;
	}

	/** From 0 up to 1, without the end. */
	float(): number {
		return (this.next() * 2 ** 21 + (this.next() >>> 11)) / 2 ** 53;
	}

	/** A whole number from 0 up to `end`, without it. */
	below(end: number): number {
		return Math.floor(this.float() * end);
	}

	/** A whole number between two others, both included. */
	int(low: number, high: number): number {
		return low + Math.floor(this.float() * (high - low + 1));
	}

	bigint(low: bigint, high: bigint): bigint {
		const span = high - low + 1n;
		const n = (((BigInt(this.next()) << 32n) | BigInt(this.next())) << 32n) | BigInt(this.next());
		return low + (n % span);
	}

	text(length: number, alphabet: string): string {
		let out = "";
		for (let i = 0; i < length; i++) out += alphabet[this.next() % alphabet.length];
		return out;
	}
}
