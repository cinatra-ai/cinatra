// The work of the hints of one run, in a thread of its own (hints.mjs). A failure is left
// uncaught, and ends the thread.

import { parentPort, workerData } from "node:worker_threads";
import { readPackageTarball } from "../../packages/extensions/check/src/read-tarball.mjs";
import { submissionHints } from "../../packages/extensions/check/src/submission-hints.mjs";

const hints = await submissionHints(await readPackageTarball(workerData.bytes));
// The answer keeps 20 links of a README, so that they do not push out the other hints, and 100
// hints in all. Of the others only their number leaves this thread, for a package can give very
// many of them, each with the path of its file: a 0 stands for each (server.mjs).
let links = 0;
let kept = 0;
parentPort.postMessage(
  hints.map((hint) => {
    if (hint.code === "readme_link" && (links += 1) > 20) return 0;
    return (kept += 1) <= 100 ? hint : 0;
  }),
);
