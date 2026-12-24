import { parentPort } from "node:worker_threads";
import { type CompactTask, compact } from "./compact.ts";

parentPort!.on("message", (task: CompactTask) => {
	compact(task).then(
		(file) => parentPort!.postMessage({ file }),
		(error: Error) => parentPort!.postMessage({ error: error.message }),
	);
});
