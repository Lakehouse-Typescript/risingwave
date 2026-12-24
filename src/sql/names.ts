import { RisingWaveError, SqlState } from "../errors.ts";
import type { Name } from "./ast.ts";

/** Splits a name written as text, such as `public."My Table"`. */
export function parseName(text: string): Name {
	const out: Name = [];
	const part = /\s*(?:"((?:[^"]|"")*)"|([^".\s]+))\s*(\.|$)/y;
	for (;;) {
		const m = part.exec(text);
		if (m === null) throw new RisingWaveError(SqlState.InvalidName, `invalid name syntax: ${text}`);
		out.push(m[1] !== undefined ? m[1].replaceAll('""', '"') : m[2]!.toLowerCase());
		if (m[3] === "") return out;
	}
}
