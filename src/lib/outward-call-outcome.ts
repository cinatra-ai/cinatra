import { AsyncLocalStorage } from "node:async_hooks";

// One observer for raw MCP answers and direct handlers. No payload or
// provider message goes into the consumption table or the warning.
export type OutcomeWriter = (answer: "success" | "error") => Promise<void>;
export type ObserveCall = <T>(invoke: () => T | Promise<T>) => Promise<T>;

function record(value: unknown): Record<string, unknown> {
  return value !== null && (typeof value === "object" || typeof value === "function") ? value as Record<string, unknown> : {};
}

// Only the host's registration checks have this scope. Close it before
// entering extension code so a nested dispatch cannot reopen its caller.
const registration = new AsyncLocalStorage<{ refusal?: Error }>();

export function refuseRegistration(error: Error): never {
  const check = registration.getStore();
  if (check) check.refusal = error;
  throw error;
}

export function runRegisteredHandler<T>(invoke: () => T): T {
  return registration.exit(invoke);
}

// The transport itself assigns this code to every peer failure.
const peerErrors = new WeakSet<object>();
export function markPeerError(error: Error): Error {
  peerErrors.add(error);
  return error;
}

function marked(value: Record<string, unknown>): boolean {
  return Object.hasOwn(value, "code") && value.code === "tool_error";
}

function classify(value: unknown, thrown: boolean): "success" | "error" | null {
  const answer = record(value);
  if (peerErrors.has(answer)) return null;
  if (thrown) return marked(answer) ? "error" : null;

  const fields = [answer, record(answer.structuredContent)];
  if (Array.isArray(answer.content)) {
    for (const part of answer.content) {
      if (part?.type !== "text" || typeof part.text !== "string") continue;
      try {
        fields.push(record(JSON.parse(part.text)));
      } catch { /* Plain text has no fields. */ }
    }
  }
  if (fields.some((part) => !peerErrors.has(part) && marked(part))) return "error";
  return fields.some((part) =>
    peerErrors.has(part) || part.isError === true || part.ok === false || part.success === false || part.error
  ) ? null : "success";
}

async function settle(writer: () => OutcomeWriter | undefined, outcome: () => "success" | "error" | null) {
  try {
    const write = writer();
    if (!write) return;
    const result = outcome();
    if (result) await write(result);
  } catch {
    console.warn("[publish-decision] Could not record the tool outcome.");
  }
}

export function recordPreDispatchRefusal(write: OutcomeWriter | undefined) {
  return settle(() => write, () => "error");
}

// A handler can spend its own release during invoke, so read the writer afterwards.
export function observeOutwardCall(writer: () => OutcomeWriter | undefined, checksRegistration = false): ObserveCall {
  return async (invoke) => {
    const check: { refusal?: Error } = {};
    try {
      const answer = await (checksRegistration ? registration.run(check, invoke) : invoke());
      await settle(writer, () => classify(answer, false));
      return answer;
    } catch (error) {
      if (check.refusal && check.refusal === error) await settle(writer, () => "error");
      else await settle(writer, () => classify(error, true));
      throw error;
    }
  };
}
