import "server-only";

// Reading a value that foreign code made, without trusting its form.

import { types } from "node:util";

/** Reads one field once. A field that cannot be read is null. A promise in its place may fail later. */
export function readOnce(holder: unknown, name: string): unknown {
  try {
    const value = (holder as Record<string, unknown>)[name];
    ignoreLateFailure(value);
    return value;
  } catch {
    return null;
  }
}

/** Says whether this is a promise. One that nobody waits for may then fail later without an unhandled error. */
export function ignoreLateFailure(value: unknown): boolean {
  if (!types.isPromise(value)) return false;
  try {
    Promise.prototype.then.call(value, undefined, () => undefined);
  } catch {
    // This promise takes no handler.
  }
  return true;
}
