// The hints of one check of the service, for the person who approves an extension
// (packages/extensions/check/src/submission-hints.mjs). They stand beside the findings, never
// among them: no state, finding or verdict depends on them.
//
// They run in a thread of their own with a heap limit and the time that the check has left of
// the run. Where they fail or do not finish, the answer has no `hints` and the check still counts.
// The time that is left is taken before the package is copied to that thread: the copy, a few
// milliseconds as for the run of the check, comes on top of it.

import { RUN_TIME_LIMIT_MS } from "../../packages/extensions/check/src/run-check.mjs";
import { superviseRun } from "../../packages/extensions/check/src/run-supervisor.mjs";
import { checkPackage } from "./imports.mjs";

const WORKER = new URL("./hints-worker.mjs", import.meta.url);
const HEAP_LIMIT_MB = 512;

/** As `checkPackage`, with `hints` beside the findings of a checked package. */
export async function checkWithHints({ bytes }, { check = checkPackage, timeLimitMs = RUN_TIME_LIMIT_MS, worker = WORKER, log = console.error } = {}) {
  const began = performance.now();
  const result = await check({ bytes });
  if (result.state !== "checked") return result;
  const leftMs = timeLimitMs - (performance.now() - began);
  if (leftMs <= 0) {
    // Nothing is copied and no thread is made.
    log("The hints had no time left.");
    return result;
  }
  // The supervisor of a run: what its worker posts stands in `findings`.
  const run = await superviseRun({ bytes }, { timeoutMs: leftMs, heapMb: HEAP_LIMIT_MB, worker });
  if (run.state === "checked") return { ...result, hints: run.findings };
  // The state alone: a reason can quote the package.
  log(`The hints answered ${run.state}.`);
  return result;
}
