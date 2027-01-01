// Starts the worker of one run and turns what it does into one answer
// (run-check.mjs). Not exported by the package.

import { isUint8Array } from "node:util/types";
import { Worker } from "node:worker_threads";
import { FILE_LIST_LIMITS } from "./list-limits.mjs";
import { superviseThread } from "./supervise.mjs";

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
  const prepare = () => {
    if (typeof input !== "object" || input === null) throw new TypeError("The input must be an object.");
    if (Reflect.ownKeys(input).some((key) => key !== "bytes" && key !== "files")) throw new TypeError("Only bytes or files can be given.");
    const { bytes, files } = input;
    const options = { ...workerInput(bytes, files), resourceLimits: { maxOldGenerationSizeMb: heapMb } };
    // Written out, so that a bundler can find the file of the worker.
    return () => (worker ? new Worker(worker, options) : new Worker(new URL("./run-worker.mjs", import.meta.url), options));
  };
  return superviseThread(prepare, { timeoutMs });
}
