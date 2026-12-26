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
type Frame = { nested: WeakSet<object>; readonly parent: Frame | undefined; finished: boolean };

// Boot and route bundles have separate module caches in the same process.
const registrationKey = Symbol.for("@cinatra-ai/host:outward-registration-als/v1");
const callsKey = Symbol.for("@cinatra-ai/host:outward-calls-als/v1");
const shared = globalThis as typeof globalThis & {
  [registrationKey]?: AsyncLocalStorage<Registration | undefined>;
  [callsKey]?: AsyncLocalStorage<Frame>;
};
const registration = shared[registrationKey] ??= new AsyncLocalStorage<Registration | undefined>();
const calls = shared[callsKey] ??= new AsyncLocalStorage<Frame>();

export function refuseRegistration(error: Error): never {
  const check = registration.getStore();
  if (check?.writer) check.refusal = error;
  throw error;
}

export function runRegisteredHandler<T>(invoke: () => T | Promise<T>): Promise<T> {
  const check = registration.getStore();
  const writer = check?.writer;
  if (check) delete check.writer;
  return observeOutwardCall(writer)(invoke);
}

function passTo(parent: Frame | undefined, error: unknown) {
  // An unawaited call may outlive several intermediate callers.
  while (parent?.finished) parent = parent.parent;
  if (parent && isObject(error)) parent.nested.add(error);
}

// The transport makes a new error object for every failure, so its mark may stay
// on the object. A peer failure never opens an item.
const peerErrorKey = Symbol.for("@cinatra-ai/host:outward-peer-error/v1");
export function markPeerError(error: Error): Error {
  Object.defineProperty(error, peerErrorKey, { value: true, enumerable: false });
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
    Object.hasOwn(part, peerErrorKey) || part.isError === true || part.ok === false || part.success === false || part.error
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
    const parent = calls.getStore();
    if (checksRegistration) {
      const check: Registration = { writer };
      try {
        return await registration.run(check, invoke);
      } catch (error) {
        const refused = check.writer && check.refusal !== undefined && check.refusal === error;
        delete check.writer;
        if (refused) await settle(writer, () => "error");
        passTo(parent, error);
        throw error;
      } finally {
        delete check.writer;
        delete check.refusal;
      }
    }

    const frame: Frame = { nested: new WeakSet(), parent, finished: false };
    try {
      const answer = await calls.run(frame, () => registration.run(undefined, invoke));
      await settle(writer, () => classifyAnswer(answer));
      return answer;
    } catch (error) {
      if (isObject(error) && !frame.nested.has(error) && !Object.hasOwn(error, peerErrorKey)) {
        await settle(writer, () => Object.hasOwn(error, "code") && record(error).code === "tool_error" ? "error" : null);
      }
      passTo(frame.parent, error);
      throw error;
    } finally {
      frame.finished = true;
    }
  };
}
