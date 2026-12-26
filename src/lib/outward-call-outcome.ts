import { AsyncLocalStorage } from "node:async_hooks";

export type OutcomeWriter = () => Promise<void>;
export type ObserveCall = <T>(invoke: () => T | Promise<T>) => Promise<T>;

// The refusal of an item used under an earlier release. They live here, not in
// run-action-refusal, so that the authorization boundary pulls no more modules into a route.
export const EARLIER_RELEASE = "action_already_used_in_run";
export const SETTLED_ITEM = "This item was already sent or tried without an answer in this run. It is settled. Do not call again for this item.";

// Boot and route bundles must see the same registration check.
type Check = { state: "checking" | "entered" | "refused" };
const key = Symbol.for("@cinatra-ai/host:outward-registration-als/v1");
const shared = globalThis as typeof globalThis & { [key]?: AsyncLocalStorage<Check | undefined> };
const registration = shared[key] ??= new AsyncLocalStorage<Check | undefined>();

export function refuseRegistration(error: Error): never {
  const check = registration.getStore();
  if (check?.state === "checking") check.state = "refused";
  throw error;
}

export function runRegisteredHandler<T>(invoke: () => T | Promise<T>): Promise<T> {
  const check = registration.getStore();
  if (check) check.state = "entered"; // The wrapper may still serialize the answer.
  return registration.run(undefined, async () => invoke());
}

export async function recordPreDispatchRefusal(write: OutcomeWriter | undefined) {
  try {
    await write?.();
  } catch {
    console.warn("[publish-decision] Could not record the pre-dispatch refusal.");
  }
}

export function observeOutwardCall(write: OutcomeWriter): ObserveCall {
  return async (invoke) => {
    const check: Check = { state: "checking" };
    try {
      return await registration.run(check, invoke);
    } catch (error) {
      if (check.state === "refused") await recordPreDispatchRefusal(write);
      throw error;
    }
  };
}
