// Lets the tests run with the built files in place of the sources: node --import ./scripts/use-dist.mjs --test
import { registerHooks } from "node:module";

const src = new URL("../src/", import.meta.url).href;
const dist = new URL("../dist/", import.meta.url).href;

registerHooks({
	resolve(specifier, context, next) {
		const found = next(specifier, context);
		return found.url.startsWith(src) ? { ...found, url: found.url.replace(src, dist).replace(/\.ts$/, ".js"), format: "module" } : found;
	},
});
