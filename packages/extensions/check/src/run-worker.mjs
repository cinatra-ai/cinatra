// The work of one run, in a thread of its own (run-check.mjs). It posts the
// findings; a failure of the check is left uncaught, and ends the thread.

import { parentPort, workerData } from "node:worker_threads";
import { formatFindings } from "./result.mjs";
import { findingsOf } from "./run-findings.mjs";

parentPort.postMessage(formatFindings(await findingsOf(workerData)));
