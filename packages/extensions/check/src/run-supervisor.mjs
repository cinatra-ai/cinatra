// Starts the worker of one run and turns what it does into one answer
// (run-check.mjs). Not exported by the package.

import { Worker } from "node:worker_threads";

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
    // in time and this thread, being busy, takes only now.
    const answer = (state, rest) => {
      if (answered) return;
      answered = true;
      clearTimeout(timer);
      thread?.terminate();
      resolve(performance.now() < deadline ? { state, ...rest } : { state: STOPPED, ...stopped });
    };
    const couldNotRun = (sentence, error) => answer("could-not-run", { reason: reasonOf(sentence, error) });
    try {
      if (typeof input !== "object" || input === null) throw new TypeError("The input must be an object.");
      if (Reflect.ownKeys(input).some((key) => key !== "bytes" && key !== "files")) throw new TypeError("Only bytes or files can be given.");
      const { bytes, files } = input;
      const options = { workerData: { bytes, files }, resourceLimits: { maxOldGenerationSizeMb: heapMb } };
      // Written out, so that a bundler can find the file of the worker.
      thread = worker ? new Worker(worker, options) : new Worker(new URL("./run-worker.mjs", import.meta.url), options);
    } catch (error) {
      couldNotRun("The check could not be started.", error);
      return;
    }
    deadline = performance.now() + timeoutMs;
    timer = setTimeout(answer, timeoutMs, STOPPED, stopped);
    thread.on("message", (findings) => answer("checked", { findings }));
    thread.on("messageerror", (error) => couldNotRun("The answer of the check could not be read.", error));
    thread.on("error", (error) => couldNotRun(error?.code === "ERR_WORKER_OUT_OF_MEMORY" ? "The check ran out of memory." : "The check failed.", error));
    thread.on("exit", () => couldNotRun("The check ended without an answer."));
  });
}
