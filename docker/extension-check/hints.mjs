// The hints of one check of the service, for the person who approves an extension
// (packages/extensions/check/src/submission-hints.mjs). They stand beside the findings, never
// among them: no state, finding or verdict depends on them.
//
// They run in a thread of their own with a heap limit and a time limit of their own, 5 seconds:
// reading a package that is already in memory takes less, and check and hints together stay below
// what the caller waits. Where they fail or do not finish, the answer has no `hints` and the check
// still counts.
//
// Where the check found a key or a password in a file of the package, or could not read the
// package, no link target is quoted and no code file is named, as the import step quotes nothing
// more then (`quotesNoMore`): a README or a path can repeat a value in a form that the search of
// the hints does not know.

import { Worker } from "node:worker_threads";
import { HEAP_LIMIT_MB, superviseThread } from "../../packages/extensions/check/src/supervise.mjs";
import { checkPackage, quotesNoMore } from "./imports.mjs";

export const HINTS_TIME_LIMIT_MS = 5_000;
const WORKER = new URL("./hints-worker.mjs", import.meta.url);

/** As `checkPackage`, the list handed on to it, with `hints` beside the findings of a checked package. */
export async function checkWithHints({ bytes }, { check = checkPackage, timeLimitMs = HINTS_TIME_LIMIT_MS, worker = WORKER, log = console.error, list } = {}) {
  const result = await check({ bytes }, { list });
  if (result.state !== "checked") return result;
  const options = { workerData: { bytes }, resourceLimits: { maxOldGenerationSizeMb: HEAP_LIMIT_MB } };
  // The supervisor of a thread: what the worker posts stands in `findings`.
  const run = await superviseThread(() => () => new Worker(worker, options), { timeoutMs: timeLimitMs });
  if (run.state === "checked") {
    const quoteNone = result.findings.some(quotesNoMore);
    // A hint that is only counted stands as 0 (hints-worker.mjs).
    const unquoted = (hint) => {
      if (hint.code === "loaded_later" || hint.code === "hard_to_read") return { code: hint.code };
      return hint.target === undefined ? hint : { code: hint.code, file: hint.file };
    };
    return { ...result, hints: quoteNone ? run.findings.map(unquoted) : run.findings };
  }
  // The state alone: a reason can quote the package. The state of a thread that was ended has the
  // name of the supervisor's state, which speaks of the 20 seconds of a check.
  log(`The hints answered ${run.state}.`);
  return result;
}
