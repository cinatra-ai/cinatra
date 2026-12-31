import "server-only";

// Taking values from foreign code, without trusting their form.

import { types } from "node:util";

const lookedAfter = new WeakSet<object>();

/**
 * Whether a promise can be waited for without running or reading anything of the foreign code that made it. Waiting
 * reads the `constructor` of a promise, and calls its own `then` when that is not the built-in one. So a promise that
 * is not plain gets the built-in one here. One that is closed against that is never waited for.
 */
export function canWaitFor(promise: object): boolean {
  if (Object.getPrototypeOf(promise) === Promise.prototype && !Object.prototype.hasOwnProperty.call(promise, "constructor")) return true;
  return Reflect.defineProperty(promise, "constructor", { value: Promise, writable: false, configurable: false });
}

/**
 * Every value that foreign code returned or threw goes through here. Says whether it is a promise. One that
 * nobody waits for may then fail later without an unhandled error, and so may a promise it fails with. That does not
 * hold for one that `canWaitFor` refuses.
 */
export function lookAfter(value: unknown): boolean {
  if (!types.isPromise(value)) return false;
  if (lookedAfter.has(value)) return true;
  lookedAfter.add(value);
  if (canWaitFor(value)) Promise.prototype.then.call(value, lookAfter, lookAfter);
  return true;
}

/** Takes one value from foreign code. When it throws instead, the value is null. */
export function take(get: () => unknown): unknown {
  try {
    const value = get();
    lookAfter(value);
    return value;
  } catch (thrown) {
    lookAfter(thrown);
    return null;
  }
}

/** What a connector registered to say whether it is ready: its `read`, and whether it is a promise. Core's own record. */
export type RegisteredReadiness = Readonly<{ impl: unknown; read: unknown; isPromise: boolean }>;

/** Takes it once, when it is registered. A later change of the object, or of what it holds, changes nothing here. */
export function takeReadiness(registered: unknown): RegisteredReadiness {
  const impl = registered as { then?: unknown; read?: unknown };
  const isPromise = lookAfter(impl) || take(() => impl.then) !== undefined;
  return Object.freeze({ impl, read: take(() => impl.read), isPromise });
}
