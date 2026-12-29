// One run of the extension check, with its run states (cinatra#7011).
//
// The answer is one of:
//   { state: "checked", version, findings: [{ rule, severity, file, message }] }
//   { state: "could-not-run", version, reason }
//   { state: "stopped-after-20-seconds", version, reason }
// The last two hold no `findings` key, so neither reads as a package without one.
// `version` is what the caller gave, and is left out when it gave none.
// `severity` is "warning" for what a rule marks as advisory or info, else "error".
//
// A fault of the package (a list or a code file the rules cannot read, a file
// nested too deeply to be walked, a tarball that is refused) is "checked" with
// one error, beside the findings made before it was met; a fault of the check
// itself is "could-not-run".
//
// The stop: the copy of the files and the rules run synchronously inside
// `node:vm` with its `timeout`, which ends an endless loop and a regular
// expression that backtracks without end. It does not catch a process that runs
// out of memory: that ends the process, with no answer. The rules block the
// thread while they run.
//
// One deadline holds for the whole run: what a step gives after it (a list, a
// refusal, an error, findings) does not count, and the answer is the stopped one.
// That answer can still arrive after the deadline, because nothing ends these:
// - the load of the parser;
// - synchronous work of the function that reads the files, before it returns or
//   after one of its waits, and other work on the same thread, which keep the
//   timer from firing;
// - a single built-in operation that is running when the time is up;
// - making the answer from the findings, which grows with their number.

import { createContext, Script } from "node:vm";
import { loadTypeScriptParser, ScannerError } from "./conformance-rules.mjs";
import { checkExtensionFiles } from "./index.mjs";
import { checkSubmissionFiles } from "./submission-rules.mjs";

export const RUN_TIME_LIMIT_MS = 20_000;

const STOPPED = "stopped-after-20-seconds";
const LATE = Symbol("late");

/**
 * `work` when it settles before `end`, else LATE. What it does goes on; only the
 * wait ends. The time left is read here, when the work has already been started.
 */
async function within(end, work) {
  const left = end - performance.now();
  if (left <= 0) {
    // Not waited for, so a failure of it is taken here and is not left unhandled.
    Promise.resolve(work).catch(() => {});
    return LATE;
  }
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(resolve, left, LATE);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

const answered = ({ rule, severity, file, detail }) => ({
  rule,
  severity: severity === "advisory" || severity === "info" ? "warning" : "error",
  file,
  message: detail,
});

/**
 * Run the check over `files`, a list of `{ path, bytes }`, or a function that
 * gives that list (or a promise of it), so that reading a tarball counts toward
 * the time: `() => readPackageTarball(bytes)`.
 *
 * - `expectedKind`, `rules`: as for `checkExtensionFiles`.
 * - `version`: what the answer states as the version of the check.
 * - `submission`: also run the rules for a submitted package.
 * - `timeoutMs`: the time of the whole run.
 */
export async function runExtensionCheck(files, { expectedKind, rules, version, submission = false, timeoutMs = RUN_TIME_LIMIT_MS } = {}) {
  const end = performance.now() + timeoutMs;
  const past = () => performance.now() >= end;
  const answer = (state, rest) => ({ state, ...(version === undefined ? {} : { version }), ...rest });
  const stopped = () => answer(STOPPED, { reason: `The check did not finish within ${timeoutMs / 1000} seconds.` });
  const failed = (error) => answer("could-not-run", { reason: String(error?.message ?? error) });
  const oneError = (rule, message) => ({ rule, severity: "error", file: "", message });

  const run = async () => {
    // The parser is part of the check: it is loaded first and by itself, so that
    // what fails here is no fault of the package. Nothing stops it half
    // way, or it would be left half done for the next run.
    try {
      loadTypeScriptParser();
    } catch (error) {
      return failed(error);
    }
    // No reading is started for a run that is over.
    if (past()) return stopped();

    let list = files;
    if (typeof files === "function") {
      try {
        list = await within(end, files());
      } catch (error) {
        // The tarball reader's refusal, told by its class name.
        if (error?.name === "TarballError") return answer("checked", { findings: [oneError(`archive.${error.code}`, error.message)] });
        return failed(error);
      }
      if (list === LATE) return stopped();
    }

    const work = () => {
      // One copy, so that both sets of rules judge the same bytes.
      const data = list.map((file) => ({ path: file.path, bytes: Buffer.from(Buffer.from(file.bytes)) }));
      const own = checkExtensionFiles(data, { expectedKind, rules }).findings;
      // The rules for a submission read plain paths only.
      const also = submission && !own.some((finding) => finding.rule === "files.unsafe-path");
      // Its work is done before it gives its promise back, so the time covers it.
      return { own, also: also ? checkSubmissionFiles(data) : { findings: [] } };
    };
    // Kept when the rules for a submission meet a fault that the others did not.
    let own = [];
    try {
      // Made before the time left is read, so that making them is not on top of it.
      const script = new Script("work()");
      const context = createContext({ work });
      const left = Math.floor(end - performance.now());
      if (left < 1) return stopped();
      const ran = script.runInContext(context, { timeout: left });
      own = ran.own.map(answered);
      return answer("checked", { findings: [...own, ...(await ran.also).findings.map(answered)] });
    } catch (error) {
      if (error?.code === "ERR_SCRIPT_EXECUTION_TIMEOUT") return stopped();
      // The parser is loaded, so these two are about the package: an error of the
      // check, and a walk through a file that runs out of stack.
      const unreadable = (message) => answer("checked", { findings: [...own, oneError("check.package-unreadable", message)] });
      if (error instanceof RangeError) return unreadable("A file is nested too deeply to be checked.");
      if (error instanceof ScannerError) return unreadable(error.message);
      return failed(error);
    }
  };
  // Every answer of a step leaves here: past the deadline it is the stopped one.
  const result = await run();
  return past() ? stopped() : result;
}
