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
// A fault of the package (no package.json, a code file that does not parse, a
// file nested too deeply to be walked, a tarball that is refused) is "checked" with
// one error. The findings of a set of rules that had finished stay beside it;
// those of the set that met the fault are not kept. A failure while the list is
// taken and copied, of the check itself or of the function that reads the files
// is "could-not-run".
//
// The caller is our own code. Of what it passes, only the list is checked: that
// it is one, each path a text and each content a Uint8Array. It passes the other
// arguments in the forms told at `runExtensionCheck`, and its function fails
// with an Error. Then the run answers for whatever the package holds and does
// not reject, as long as the heap holds (below).
//
// The stop: the rules run synchronously inside `node:vm` with its `timeout`,
// which ends an endless loop and a regular expression that backtracks without
// end. It does not catch the JavaScript heap
// running out: that ends the process, with no answer. The rules block the thread
// while they run.
//
// A parse that is ended half way, by the stop or by the stack running out, can
// leave state in the parser that makes it refuse valid code from then on. After
// such a run the parser is dropped and the next run loads it anew. Code that
// had loaded the same parser module before keeps the one that was touched.
//
// One deadline holds for the whole run: what a step gives after it (a list, a
// refusal, an error, findings) does not count, and the answer is the stopped one.
// That answer can still arrive after the deadline, because nothing ends these:
// - the load of the parser and the copy of the list;
// - synchronous work of the function that reads the files, before it returns or
//   after one of its waits, and other work on the same thread, which keep the
//   timer from firing;
// - a single built-in operation that is running when the time is up;
// - making the answer from the findings, which grows with their number.

import { createRequire } from "node:module";
import { createContext, Script } from "node:vm";
import { forgetTypeScriptParser, loadTypeScriptParser, ScannerError } from "./conformance-rules.mjs";
import { checkExtensionFiles } from "./index.mjs";
import { copyOfBytes, entryFault, submissionFindings } from "./submission-rules.mjs";
import { TarballError } from "./tarball-error.mjs";

export const RUN_TIME_LIMIT_MS = 20_000;

const STOPPED = "stopped-after-20-seconds";
const LATE = Symbol("late");
// What V8 says of a stack that has run out; other range errors say other things.
const STACK_OUT = "Maximum call stack size exceeded";

/** The next load reads `parser` anew, from the module cache and from the rules' own. */
function dropParser(parser) {
  forgetTypeScriptParser();
  const cache = createRequire(import.meta.url).cache;
  for (const key in cache) if (cache[key].exports === parser) delete cache[key];
}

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

/** A copy of the list, so that both sets of rules judge the same bytes. Throws on another form. */
function copyOfList(list) {
  if (!Array.isArray(list)) throw new TypeError("The files must be given as a list, or by a function that gives one.");
  return Array.from(list, (file) => {
    const path = file.path;
    const bytes = file.bytes;
    // Another form would be copied as other bytes.
    const fault = entryFault(path, bytes);
    if (fault !== null) throw new TypeError(`${fault}.`);
    return { path, bytes: copyOfBytes(bytes) };
  });
}

/**
 * Run the check over `files`, a list of `{ path, bytes }`, or a function that
 * gives that list (or a promise of it), so that reading a tarball counts toward
 * the time: `() => readPackageTarball(bytes)`.
 *
 * - `expectedKind` (a text), `rules` (an object, as `builtInRules` gives it):
 *   as for `checkExtensionFiles`.
 * - `version`: what the answer states as the version of the check, as given.
 * - `submission` (true or false): true to also run the rules for a submitted
 *   package.
 * - `timeoutMs`: the time of the whole run, above 0 and at most 2147483647.
 */
export async function runExtensionCheck(files, { expectedKind, rules, version, submission = false, timeoutMs = RUN_TIME_LIMIT_MS } = {}) {
  const answer = (state, rest) => ({ state, ...(version === undefined ? {} : { version }), ...rest });
  const failed = (error) => answer("could-not-run", { reason: String(error?.message ?? error) });
  const end = performance.now() + timeoutMs;
  const stopped = () => answer(STOPPED, { reason: `The check did not finish within ${timeoutMs / 1000} seconds.` });
  const oneError = (rule, message) => ({ rule, severity: "error", file: "", message });

  const run = async () => {
    let list = files;
    if (typeof files === "function") {
      try {
        list = await within(end, files());
      } catch (error) {
        // The tarball reader's refusal. Every other error is a failure of the reader.
        if (!(error instanceof TarballError)) throw error;
        return answer("checked", { findings: [oneError(`archive.${error.code}`, error.message)] });
      }
      if (list === LATE) return stopped();
    }
    // Taken and copied before the rules start: what fails here is no fault of the package.
    const data = copyOfList(list);
    // The parser is part of the check: it is loaded by itself, so that what fails
    // here is no fault of the package either, and outside the part that is stopped,
    // so that it is never left half loaded.
    const parser = loadTypeScriptParser();

    let own = [];
    let also = [];
    // No promise is made here: the stop could leave one without a handler.
    const work = () => {
      own = checkExtensionFiles(data, { expectedKind, rules }).findings;
      // The rules for a submission read plain paths only.
      if (submission && !own.some((finding) => finding.rule === "files.unsafe-path")) also = submissionFindings(data).findings;
    };
    try {
      // Made before the time left is read, so that making them is not on top of it.
      const script = new Script("work()");
      const context = createContext({ work });
      const left = Math.floor(end - performance.now());
      if (left < 1) return stopped();
      script.runInContext(context, { timeout: left });
    } catch (error) {
      const ended = error?.code === "ERR_SCRIPT_EXECUTION_TIMEOUT";
      const overflow = error instanceof RangeError && error.message === STACK_OUT;
      if (ended || overflow) dropParser(parser);
      if (ended) return stopped();
      // The list is copied and the parser is loaded, so these two are about the
      // package: an error of the check, and a walk that runs out of stack.
      const unreadable = (message) => answer("checked", { findings: [...own.map(answered), oneError("check.package-unreadable", message)] });
      if (overflow) return unreadable("A file is nested too deeply to be checked.");
      if (error instanceof ScannerError) return unreadable(error.message);
      throw error;
    }
    return answer("checked", { findings: [...own, ...also].map(answered) });
  };
  // Every answer of a step leaves here: past the deadline it is the stopped one.
  const result = await run().catch(failed);
  return performance.now() >= end ? stopped() : result;
}
