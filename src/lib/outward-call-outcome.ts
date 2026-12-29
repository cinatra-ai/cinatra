import { AsyncLocalStorage } from "node:async_hooks";

export type OutcomeWriter = () => Promise<void>;
export type ObserveCall = <T>(invoke: () => T | Promise<T>) => Promise<T>;

// The refusal of an item used before a retry of the failed run. They live here, not in
// run-action-refusal, so that the authorization boundary pulls no more modules into a route.
export const EARLIER_RELEASE = "action_already_used_in_run";
export const SETTLED_ITEM = "This item was already sent, or sending it was tried, earlier in this run. It is settled. Do not call again for this item. It can be sent in a new run.";

// Boot and route bundles must see the same registration check.
type Check = { refused: boolean };
const key = Symbol.for("@cinatra-ai/host:outward-registration-als/v1");
const shared = globalThis as typeof globalThis & { [key]?: AsyncLocalStorage<Check | undefined> };
const registration = shared[key] ??= new AsyncLocalStorage<Check | undefined>();

export function refuseRegistration(error: Error): never {
  const check = registration.getStore();
  if (check) check.refused = true;
  throw error;
}

/** Runs the tool's handler outside the check: what it calls and throws never counts as a refusal before it ran. */
export function runRegisteredHandler<T>(invoke: () => T | Promise<T>): Promise<T> {
  return registration.run(undefined, async () => invoke());
}

export async function recordPreDispatchRefusal(write: OutcomeWriter | undefined) {
  try {
    await write?.();
  } catch {
    console.warn("[publish-decision] Could not record the pre-dispatch refusal.");
  }
}

/** Runs one admitted call. Only a refusal raised before the tool's handler was entered is recorded; whatever happens
 *  from the handler on, also inside a call the handler makes, leaves the use counted. */
export function observeOutwardCall(write: OutcomeWriter): ObserveCall {
  return async (invoke) => {
    const check: Check = { refused: false };
    try {
      return await registration.run(check, invoke);
    } catch (error) {
      if (check.refused) await recordPreDispatchRefusal(write);
      throw error;
    }
  };
}
