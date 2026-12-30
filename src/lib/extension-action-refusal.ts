import "server-only";

import type { ExtensionActionMode } from "@cinatra-ai/sdk-extensions";

/** Why the guard of extension actions refused: nobody is signed in, or the person may not do what the mode says. */
export type ExtensionActionRefusal = "signed-out" | ExtensionActionMode;

// The guard is wired at boot and read in a route, which Next.js may build as two module
// instances, so the refusals stand in one place of the process.
const SLOT = Symbol.for("@cinatra-ai/host:extension-action-refusals/v1");
const slots = globalThis as { [SLOT]?: WeakMap<object, ExtensionActionRefusal> };
const refusals = (slots[SLOT] ??= new WeakMap());

/**
 * Run `leave`, the redirect by which the guard refuses, and remember that what it throws is
 * the guard's refusal. A server action follows the redirect as before; a route, which
 * cannot, asks `extensionActionRefusalOf` for the reason.
 */
export function refuseExtensionAction(reason: ExtensionActionRefusal, leave: () => never): never {
  try {
    leave();
  } catch (thrown) {
    if (typeof thrown === "object" && thrown !== null) refusals.set(thrown, reason);
    throw thrown;
  }
}

/** The reason when `thrown` is the guard's own refusal. Any other redirect or error answers undefined. */
export function extensionActionRefusalOf(thrown: unknown): ExtensionActionRefusal | undefined {
  return typeof thrown === "object" && thrown !== null ? refusals.get(thrown) : undefined;
}
