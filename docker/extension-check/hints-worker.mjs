// The work of the hints of one run, in a thread of its own (hints.mjs). A failure is left
// uncaught, and ends the thread.

import { parentPort, workerData } from "node:worker_threads";
import { readPackageTarball } from "../../packages/extensions/check/src/read-tarball.mjs";
import { submissionHints } from "../../packages/extensions/check/src/submission-hints.mjs";

const hints = await submissionHints(await readPackageTarball(workerData.bytes));
// The answer keeps 20 links of a README, so that they do not push out the other hints. A 0 stands
// for a hint that is only counted (server.mjs).
let links = 0;
parentPort.postMessage(hints.map((hint) => (hint.code === "readme_link" && (links += 1) > 20 ? 0 : hint)));
