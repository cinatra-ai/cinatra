// The work of the hints of one run, in a thread of its own (hints.mjs). A failure is left
// uncaught, and ends the thread.

import { parentPort, workerData } from "node:worker_threads";
import { readPackageTarball } from "../../packages/extensions/check/src/read-tarball.mjs";
import { submissionHints } from "../../packages/extensions/check/src/submission-hints.mjs";

parentPort.postMessage(submissionHints(await readPackageTarball(workerData.bytes)));
