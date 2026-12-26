import { AsyncLocalStorage } from "node:async_hooks";

export type OutcomeWriter = (answer: "success" | "error") => Promise<void>;
export type ObserveCall = <T>(invoke: () => T | Promise<T>) => Promise<T>;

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

function failed(value: unknown) {
  if (value == null) return false;
  const part = Object(value) as Record<string, unknown>;
  return part.isError === true || part.ok === false || part.success === false || "error" in part;
}

async function record(writer: () => OutcomeWriter | undefined, outcome: "success" | "error", answer?: unknown) {
  try {
    const write = writer();
    if (!write || failed(answer) || failed((answer as { structuredContent?: unknown } | null)?.structuredContent)) return;
    await write(outcome);
  } catch {
    console.warn("[publish-decision] Could not record the tool outcome.");
  }
}

export function recordPreDispatchRefusal(write: OutcomeWriter | undefined) {
  return record(() => write, "error");
}

export function observeOutwardCall(writer: () => OutcomeWriter | undefined, checksRegistration = false): ObserveCall {
  return async (invoke) => {
    const check: Check | undefined = checksRegistration ? { state: "checking" } : undefined;
    try {
      const answer = await registration.run(check, invoke);
      await record(writer, "success", answer);
      return answer;
    } catch (error) {
      if (check?.state === "refused") await record(writer, "error");
      throw error;
    }
  };
}
