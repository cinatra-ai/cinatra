// Starts the worker of one run and turns what it does into one answer
// (run-check.mjs). Not exported by the package.

import { isUint8Array } from "node:util/types";
import { Worker } from "node:worker_threads";
import { FILE_LIST_LIMITS } from "./list-limits.mjs";

const STOPPED = "stopped-after-20-seconds";
const REASON_LENGTH = 500;

/** The fixed sentence, then the message of `error` when it is a text with more than blanks. */
function reasonOf(sentence, error) {
  try {
    const { message } = error;
    if (typeof message === "string" && message.trim() !== "") return `${sentence} ${message.slice(0, REASON_LENGTH)}`;
  } catch {
    // Anything can be thrown: the sentence stands alone.
  }
  return sentence;
}

/**
 * One entry of a file list, each property read once, and whether a run takes it: an
 * object with a path that is a text and a content that is a Uint8Array. Behind a
 * path that is no text the content is not read. The one place that judges an entry:
 * what is copied and what is refused cannot differ.
 */
export function readEntry(file) {
  const given = file !== null && typeof file === "object" ? file.path : null;
  const path = typeof given === "string" ? given : null;
  const bytes = path === null ? null : file.bytes;
  return { path, bytes, taken: isUint8Array(bytes) };
}

/**
 * What the worker is given: a copy of exactly the bytes of each view, made at the
 * call and moved to the worker, never the rest of the memory under it. An archive
 * over the limit is cut one byte behind it, which the reader refuses as it refuses
 * the whole. What is no bytes is not copied: null stands for it and is refused.
 *
 * No method of the caller's values runs: a list is read by index, and its length,
 * each entry, each path and each content once. The reading ends at the first entry
 * the run refuses (`readEntry`), which the worker then names. A length that is no
 * count is refused here, so that no object is asked again at each entry. No size
 * and no limit on a count is judged here: the worker judges the copies.
 */
function workerInput(bytes, files) {
  const transferList = [];
  const copyOf = (view, most = Infinity) => {
    if (!isUint8Array(view)) return null;
    // Throws where the view is detached or out of bounds: it would read as empty.
    Uint8Array.prototype.keys.call(view);
    // Read through the prototype, then copied: no property of the view's own decides.
    const at = (name) => Reflect.get(Uint8Array.prototype, name, view);
    const copy = new Uint8Array(new Uint8Array(at("buffer"), at("byteOffset"), Math.min(at("length"), most)));
    transferList.push(copy.buffer);
    return copy;
  };
  const listOf = (files) => {
    const { length } = files;
    if (!Number.isSafeInteger(length) || length < 0) throw new TypeError("The length of the file list is no count.");
    const list = [];
    for (let index = 0; index < length; index += 1) {
      const { path, bytes, taken } = readEntry(files[index]);
      list[index] = { path, bytes: copyOf(bytes) };
      if (!taken) break;
    }
    return list;
  };
  const workerData = {
    bytes: bytes === undefined ? undefined : copyOf(bytes, FILE_LIST_LIMITS.totalBytes + 1),
    files: Array.isArray(files) ? listOf(files) : files,
  };
  return { workerData, transferList };
}

/** As `runExtensionCheck`, with its limits given. `worker` stands in for the worker in a test. */
export function superviseRun(input, { timeoutMs, heapMb, worker }) {
  return new Promise((resolve) => {
    let thread;
    let timer;
    let deadline = Infinity;
    let answered = false;
    const stopped = { reason: `The check did not finish within ${timeoutMs / 1000} seconds.` };
    // Once: what comes after the first answer is dropped. The time is judged here,
    // by a clock that does not go back, and not by which callback runs first: from
    // the deadline on, what the worker brings is "stopped", also a message it sent
    // in time and this thread, being busy, takes only now. `at` is read before
    // anything else is done with what was brought.
    const answer = (state, rest, at = performance.now()) => {
      if (answered) return;
      answered = true;
      clearTimeout(timer);
      thread?.terminate();
      resolve(at < deadline ? { state, ...rest } : { state: STOPPED, ...stopped });
    };
    const couldNotRun = (sentence, error) => {
      const at = performance.now();
      answer("could-not-run", { reason: reasonOf(sentence, error) }, at);
    };
    // The one place that waits for the time: a timer can fire before its time, so
    // the clock is asked, and before the deadline it is set again for the rest.
    const judge = () => {
      const left = deadline - performance.now();
      if (left > 0) timer = setTimeout(judge, Math.ceil(left));
      else answer(STOPPED, stopped);
    };
    try {
      if (typeof input !== "object" || input === null) throw new TypeError("The input must be an object.");
      if (Reflect.ownKeys(input).some((key) => key !== "bytes" && key !== "files")) throw new TypeError("Only bytes or files can be given.");
      const { bytes, files } = input;
      const options = { ...workerInput(bytes, files), resourceLimits: { maxOldGenerationSizeMb: heapMb } };
      // Set before the worker is constructed: its construction is inside the time.
      deadline = performance.now() + timeoutMs;
      // Written out, so that a bundler can find the file of the worker.
      thread = worker ? new Worker(worker, options) : new Worker(new URL("./run-worker.mjs", import.meta.url), options);
    } catch (error) {
      couldNotRun("The check could not be started.", error);
      return;
    }
    thread.on("message", (findings) => answer("checked", { findings }));
    thread.on("messageerror", (error) => couldNotRun("The answer of the check could not be read.", error));
    thread.on("error", (error) => couldNotRun(error?.code === "ERR_WORKER_OUT_OF_MEMORY" ? "The check ran out of memory." : "The check failed.", error));
    thread.on("exit", () => couldNotRun("The check ended without an answer."));
    // The timer gets what the construction has left; with nothing left the worker
    // is ended at once. The listeners are on before, so no error is left unheard.
    judge();
  });
}
