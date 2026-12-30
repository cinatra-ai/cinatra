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
// one error. The findings of a set of rules that had finished stay beside it;
// those of the set that met the fault are not kept. A fault of the check itself,
// of the function that reads the files or of the arguments is "could-not-run".
// The run never throws and never rejects.
//
// The stop: the copy of the files and the rules run synchronously inside
// `node:vm` with its `timeout`, which ends an endless loop and a regular
// expression that backtracks without end. It does not catch the JavaScript heap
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
// - the load of the parser;
// - synchronous work of the function that reads the files, before it returns or
//   after one of its waits, and other work on the same thread, which keep the
//   timer from firing;
// - a single built-in operation that is running when the time is up;
// - making the answer from the findings, which grows with their number.

import { createRequire } from "node:module";
import { createContext, Script } from "node:vm";
import { forgetTypeScriptParser, loadTypeScriptParser, ScannerError } from "./conformance-rules.mjs";
import { checkExtensionFiles } from "./index.mjs";
import { checkSubmissionFiles, copyOfBytes, entryFault } from "./submission-rules.mjs";
import { TarballError } from "./tarball-error.mjs";

export const RUN_TIME_LIMIT_MS = 20_000;

const STOPPED = "stopped-after-20-seconds";
const LATE = Symbol("late");
// The longest time a timer takes.
const LONGEST_MS = 2_147_483_647;
// What V8 says of a stack that has run out; other range errors say other things.
const STACK_OUT = "Maximum call stack size exceeded";

/** The text of `error`, also for a value that cannot be turned into one. */
function textOf(error) {
  try {
    return String(error?.message ?? error);
  } catch {
    return "The error cannot be written as text.";
  }
}

/** `error[key]`, or nothing when it cannot be read. */
function read(error, key) {
  try {
    return error?.[key];
  } catch {
    return undefined;
  }
}

/** The next load reads `parser` anew, from the module cache and from the rules' own. */
function dropParser(parser) {
  forgetTypeScriptParser();
  const cache = createRequire(import.meta.url).cache;
  // A bundler can leave no module cache.
  for (const key of Object.keys(cache ?? {})) if (cache[key]?.exports === parser) delete cache[key];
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

/** The options of a run, each read once and checked. Throws on any that is not of its form. */
function readOptions(given) {
  const { expectedKind, rules, submission = false, timeoutMs = RUN_TIME_LIMIT_MS } = given;
  if (expectedKind !== undefined && typeof expectedKind !== "string") throw new TypeError("expectedKind must be a text.");
  if (rules !== undefined && (rules === null || typeof rules !== "object")) throw new TypeError("rules must be an object.");
  if (typeof submission !== "boolean") throw new TypeError("submission must be true or false.");
  if (!(Number.isFinite(timeoutMs) && timeoutMs > 0 && timeoutMs <= LONGEST_MS)) {
    throw new TypeError(`timeoutMs must be a number above 0 and at most ${LONGEST_MS}.`);
  }
  return { expectedKind, rules, submission, timeoutMs };
}

/**
 * Run the check over `files`, a list of `{ path, bytes }`, or a function that
 * gives that list (or a promise of it), so that reading a tarball counts toward
 * the time: `() => readPackageTarball(bytes)`.
 *
 * - `expectedKind`, `rules`: as for `checkExtensionFiles`.
 * - `version`: what the answer states as the version of the check, as given.
 * - `submission`: true to also run the rules for a submitted package.
 * - `timeoutMs`: the time of the whole run, above 0 and at most 2147483647.
 */
export async function runExtensionCheck(files, options) {
  let version;
  const answer = (state, rest) => ({ state, ...(version === undefined ? {} : { version }), ...rest });
  const failed = (error) => answer("could-not-run", { reason: textOf(error) });
  // The arguments are read and checked before anything is worked out from them.
  let settings;
  try {
    const given = options === undefined ? {} : options;
    if (given === null || typeof given !== "object") throw new TypeError("The options must be an object.");
    version = given.version;
    settings = readOptions(given);
    if (typeof files !== "function" && !Array.isArray(files)) throw new TypeError("files must be a list or a function.");
  } catch (error) {
    return failed(error);
  }

  const { expectedKind, rules, submission, timeoutMs } = settings;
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
        if (error instanceof TarballError) return answer("checked", { findings: [oneError(`archive.${error.code}`, textOf(error))] });
        return failed(error);
      }
      if (list === LATE) return stopped();
      if (!Array.isArray(list)) return failed(new TypeError("The function that reads the files must give a list."));
    }

    // The parser is part of the check: it is loaded by itself, so that what fails
    // here is no fault of the package, and outside the part that is stopped, so
    // that it is never left half loaded.
    let parser;
    try {
      parser = loadTypeScriptParser();
    } catch (error) {
      return failed(error);
    }

    const work = () => {
      // One copy, so that both sets of rules judge the same bytes, of entries in the
      // form the rules for a submission take: another form would be copied as other bytes.
      const data = Array.from(list, (file) => {
        const path = file.path;
        const bytes = file.bytes;
        const fault = entryFault(path, bytes);
        if (fault !== null) throw new TypeError(`${fault}.`);
        return { path, bytes: copyOfBytes(bytes) };
      });
      const own = checkExtensionFiles(data, { expectedKind, rules }).findings;
      // The rules for a submission read plain paths only.
      const also = submission && !own.some((finding) => finding.rule === "files.unsafe-path");
      // Its work is done before it gives its promise back, so the time covers it.
      const submitted = also ? checkSubmissionFiles(data) : Promise.resolve({ findings: [] });
      // The stop can end the run before this is waited for: its failure is taken here.
      submitted.catch(() => {});
      return { own, also: submitted };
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
      const ended = read(error, "code") === "ERR_SCRIPT_EXECUTION_TIMEOUT";
      const overflow = error instanceof RangeError && read(error, "message") === STACK_OUT;
      if (ended || overflow) dropParser(parser);
      if (ended) return stopped();
      // The parser is loaded, so these two are about the package: an error of the
      // check, and a walk through a file that runs out of stack.
      const unreadable = (message) => answer("checked", { findings: [...own, oneError("check.package-unreadable", message)] });
      if (overflow) return unreadable("A file is nested too deeply to be checked.");
      if (error instanceof ScannerError) return unreadable(error.message);
      return failed(error);
    }
  };
  // Every answer of a step leaves here: past the deadline it is the stopped one.
  const result = await run().catch(failed);
  return performance.now() >= end ? stopped() : result;
}
