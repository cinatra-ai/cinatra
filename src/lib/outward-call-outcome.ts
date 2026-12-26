import { AsyncLocalStorage } from "node:async_hooks";

// One observer for raw MCP answers and direct handlers. No payload or
// provider message goes into the consumption table or the warning.
export type OutcomeWriter = (answer: "success" | "error") => Promise<void>;
export type ObserveCall = <T>(invoke: () => T | Promise<T>) => Promise<T>;

function isObject(value: unknown): value is object {
  return value !== null && (typeof value === "object" || typeof value === "function");
}

function record(value: unknown): Record<string, unknown> {
  return isObject(value) ? value as Record<string, unknown> : {};
}

// Only the host's registration checks have this scope. Close it before
// entering extension code so a nested dispatch cannot reopen its caller.
type Registration = { writer?: () => OutcomeWriter | undefined; refusal?: Error };
const registration = new AsyncLocalStorage<Registration>();

export function refuseRegistration(error: Error): never {
  const check = registration.getStore();
  if (check) check.refusal = error;
  throw error;
}

export function runRegisteredHandler<T>(invoke: () => T | Promise<T>): Promise<T> {
  const check = registration.getStore();
  const writer = check?.writer;
  if (check) delete check.writer;
  return registration.exit(() => observeOutwardCall(writer)(invoke));
}

// Only the first boundary to catch an object may judge it. The transport
// already knows its peer failures aren't the calling handler's refusals.
const seenErrors = new WeakSet<object>();
export function markPeerError(error: Error): Error {
  seenErrors.add(error);
  return error;
}

function classifyAnswer(value: unknown): "success" | null {
  const answer = record(value);

  const fields = [answer, record(answer.structuredContent)];
  if (Array.isArray(answer.content)) {
    for (const part of answer.content) {
      if (part?.type !== "text" || typeof part.text !== "string") continue;
      try {
        fields.push(record(JSON.parse(part.text)));
      } catch { /* Plain text has no fields. */ }
    }
  }
  // Returned data can signal uncertainty, but can never reopen an item.
  return fields.some((part) =>
    seenErrors.has(part) || part.isError === true || part.ok === false || part.success === false || part.error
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
export function observeOutwardCall(
  writer: () => OutcomeWriter | undefined = () => undefined,
  checksRegistration = false,
): ObserveCall {
  return async (invoke) => {
    const check: Registration | undefined = checksRegistration ? { writer } : undefined;
    try {
      if (check) return await registration.run(check, invoke);
      const answer = await invoke();
      await settle(writer, () => classifyAnswer(answer));
      return answer;
    } catch (error) {
      if (!isObject(error) || seenErrors.has(error)) throw error;
      seenErrors.add(error);
      if (!check) {
        await settle(writer, () => Object.hasOwn(error, "code") && record(error).code === "tool_error" ? "error" : null);
      } else if (check.writer && check.refusal === error) {
        await settle(writer, () => "error");
      }
      throw error;
    }
  };
}
