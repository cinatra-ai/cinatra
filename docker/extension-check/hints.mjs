// The hints of one check of the service, for the person who approves an extension
// (packages/extensions/check/src/submission-hints.mjs). They stand beside the findings, never
// among them: no state, finding or verdict depends on them.
//
// They run in a thread of their own with a heap limit and what is left of the time of the run
// after the check and after the copy of the package for that thread. Where they fail, do not
// finish or have no time left, the answer has no `hints` and the check still counts.

import { Worker } from "node:worker_threads";
import { HEAP_LIMIT_MB, RUN_TIME_LIMIT_MS, superviseThread } from "../../packages/extensions/check/src/supervise.mjs";
import { checkPackage } from "./imports.mjs";

const WORKER = new URL("./hints-worker.mjs", import.meta.url);
const NO_TIME = "The hints had no time left.";

/** As `checkPackage`, with `hints` beside the findings of a checked package. */
export async function checkWithHints(
  { bytes },
  { check = checkPackage, timeLimitMs = RUN_TIME_LIMIT_MS, worker = WORKER, log = console.error, now = () => performance.now(), copy = (view) => new Uint8Array(view) } = {},
) {
  const endsAt = now() + timeLimitMs;
  const result = await check({ bytes });
  if (result.state !== "checked") return result;
  /** The answer of the check alone, and why in the log. */
  const alone = (line) => {
    log(line);
    return result;
  };
  // Nothing is copied.
  if (endsAt - now() <= 0) return alone(NO_TIME);
  let data;
  try {
    data = copy(bytes);
  } catch {
    return alone("The hints answered could-not-run.");
  }
  // Asked again: the copy takes its time too, and the thread gets only what is left after it.
  const leftMs = endsAt - now();
  if (leftMs <= 0) return alone(NO_TIME);
  const options = { workerData: { bytes: data }, transferList: [data.buffer], resourceLimits: { maxOldGenerationSizeMb: HEAP_LIMIT_MB } };
  // The supervisor of a thread: what the worker posts stands in `findings`.
  const run = await superviseThread(() => () => new Worker(worker, options), { timeoutMs: leftMs });
  if (run.state === "checked") return { ...result, hints: run.findings };
  // The state alone: a reason can quote the package.
  return alone(`The hints answered ${run.state}.`);
}
