/** Orders strings by their UTF-8 bytes, which differs from `<` for surrogate pairs. */
export function compareUtf8(a: string, b: string): number {
	if (a === b) return 0;
	const n = Math.min(a.length, b.length);
	for (let i = 0; i < n; i++) {
		const x = a.charCodeAt(i);
		const y = b.charCodeAt(i);
		if (x !== y) {
			const sx = x >= 0xd800 && x <= 0xdfff;
			const sy = y >= 0xd800 && y <= 0xdfff;
			return sx === sy ? x - y : sx ? 1 : -1;
		}
	}
	return a.length - b.length;
}
