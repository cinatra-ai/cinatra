// One thread with a time limit, and one answer for whatever it does. Not exported by
// the package: a run of the check (run-supervisor.mjs) and an installation use it.

/** The time of one check, and the heap its thread gets. */
export const RUN_TIME_LIMIT_MS = 20_000;
export const HEAP_LIMIT_MB = 512;

/** The first words of the reason of a check that used up its memory. */
export const OUT_OF_MEMORY = "The check ran out of memory.";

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
 * Starts a thread and turns what it does into one answer: `checked` with the first
 * message of the thread as `findings`, `could-not-run`, or `stopped-after-20-seconds`.
 * `prepare` runs before the time starts and gives the function that constructs the
 * thread, which is inside the time.
 *
 * With `onPart` a thread can say parts of its answer before the last one, each as a message
 * `{ part }`. A part that comes from the deadline on is dropped, and the answer is "stopped".
 */
export function superviseThread(prepare, { timeoutMs, onPart }) {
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
      const construct = prepare();
      // Set before the worker is constructed: its construction is inside the time.
      deadline = performance.now() + timeoutMs;
      thread = construct();
    } catch (error) {
      couldNotRun("The check could not be started.", error);
      return;
    }
    thread.on("message", (message) => {
      if (!onPart || message?.part === undefined) answer("checked", { findings: message });
      else if (answered) return;
      else if (performance.now() < deadline) onPart(message.part);
      else answer(STOPPED, stopped);
    });
    thread.on("messageerror", (error) => couldNotRun("The answer of the check could not be read.", error));
    // A failure is told at the exit: by then every message sent before it is here, and at "error" one can still be on its way.
    let failure;
    thread.on("error", (error) => void (failure ??= { error }));
    thread.on("exit", () => {
      if (!failure) couldNotRun("The check ended without an answer.");
      else couldNotRun(failure.error?.code === "ERR_WORKER_OUT_OF_MEMORY" ? OUT_OF_MEMORY : "The check failed.", failure.error);
    });
    // The timer gets what the construction has left; with nothing left the worker
    // is ended at once. The listeners are on before, so no error is left unheard.
    judge();
  });
}
