import "server-only";

// Taking values from foreign code, without trusting their form.

import { types } from "node:util";

const lookedAfter = new WeakSet<object>();

/**
 * Every value that foreign code returned or threw goes through here. Says whether it is a promise. One that
 * nobody waits for may then fail later without an unhandled error, and so may a promise it fails with.
 */
export function lookAfter(value: unknown): boolean {
  if (!types.isPromise(value)) return false;
  if (lookedAfter.has(value)) return true;
  lookedAfter.add(value);
  try {
    Promise.prototype.then.call(value, lookAfter, lookAfter);
  } catch (thrown) {
    lookAfter(thrown);
  }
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
