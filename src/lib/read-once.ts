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

/** A promise that nobody waits for may fail later without an unhandled error. */
export function ignoreLateFailure(value: unknown): void {
  try {
    if (types.isPromise(value)) Promise.prototype.then.call(value, undefined, () => undefined);
  } catch {
    // This promise takes no handler.
  }
}
