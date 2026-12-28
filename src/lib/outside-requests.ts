/**
 * Work of the server that belongs to no request (cinatra#7965).
 *
 * Node hands the surroundings of a call on to everything that starts in it: the request
 * of Next with its session, the actor of an MCP call, the frame of a person. So work that
 * the server does for person B, but that starts at the end of a request of person A,
 * would find A there. Nothing fails then: it silently gets the wrong person.
 *
 * So the server keeps the surroundings of its own start, where no request is, and runs
 * such work in them.
 */
import { AsyncLocalStorage } from "node:async_hooks";

const START = Symbol.for("cinatra.surroundingsOfTheStart");
/** On `globalThis`, because the bundler can load this module more than once. */
const kept = globalThis as { [START]?: <Result>(work: () => Result) => Result };

/** Called when the server starts (`src/instrumentation.ts`), and only there. */
export function keepStartOfServer(): void {
  kept[START] ??= AsyncLocalStorage.snapshot();
}

/** Run this, and everything that it starts, outside of the request that we are in. */
export function outsideRequests<Result>(work: () => Result): Result {
  const run = kept[START];
  if (!run) throw new Error("outsideRequests: the start of the server was not kept (keepStartOfServer)");
  return run(work);
}
