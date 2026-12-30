import "server-only";

// The DURABLE half of extension teardown.
//
// Distinct from `capability-teardown-hook` (which clears the CURRENT process's
// IN-MEMORY registrations and is fire-and-forget): this hook performs DURABLE,
// cross-process data cleanup — physically deleting an uninstalled extension's
// org-scoped settings/secrets rows (`ext:<pkg>:` / `ext-secret:<pkg>:` on the
// `connector_config` KV); a forthcoming dev-fixtures contract extends the same
// hook to also reap its provenance-tagged dev-fixture rows. The cleanup
// IMPLEMENTATION lives in the host (`@/lib`),
// which `@cinatra-ai/extensions` cannot import (it would invert the dependency
// direction), so the host injects it via a `globalThis`-anchored slot — the
// same pattern as `setExtensionCapabilityTeardownHook` — and the lifecycle
// dispatchers AWAIT it.
//
// FIRES ONLY ON HARD REMOVAL — the registry `uninstall` hard-delete branch,
// `forceDelete`, and the purge saga. It MUST NOT fire on `archive` (an archived
// extension preserves run history and is restorable, so its org-scoped config
// must survive) — see ExtensionRegistryImpl.uninstall.
//
// AWAITED + IDEMPOTENT: a prefix delete of already-absent rows is a no-op, so
// re-running is safe; the caller awaits so cleanup completes before the
// lifecycle op returns. On failure the hook is logged and the caller is TOLD: an
// uninstall then stops, keeps the install record and can be repeated.
// `forceDelete` and the purge saga go on: for them a failure is only logged.

/**
 * What the destructive step KNEW before it destroyed anything.
 *
 * The hook fires after the rows are gone, so anything a participant needs to
 * identify the destroyed work has to travel with the call. Today that is the
 * package's agent-run ids: the execution plane uses them to cancel queued
 * sandbox work and collect retained run workspaces (cinatra#1705 AC9), and it
 * has no other way to learn them — `agent_runs` is deleted by the very step
 * that fires this hook.
 *
 * OPTIONAL BY CONTRACT. A caller that cannot capture the ids (a kind with no
 * run rows, a read that failed) omits the context, and every participant must
 * treat that as "nothing to do here", never as "there were none".
 */
export type ExtensionDataTeardownContext = {
  /** Ids of the agent_runs the destructive step deleted. */
  runIds?: readonly string[];
  /** True when the id list was capped — there were MORE runs than are listed. */
  runIdsTruncated?: boolean;
};

export type ExtensionDataTeardownResult = {
  /** No deletion of a setting or secret failed. Also true when no hook is wired. */
  dataDeleted: boolean;
};

/** Performs the durable data cleanup for a hard-removed package. A hook that
 *  returns nothing did all of it. May be sync or async; the firer awaits it. */
export type ExtensionDataTeardownHook = (
  packageName: string,
  context?: ExtensionDataTeardownContext,
) => ExtensionDataTeardownResult | void | Promise<ExtensionDataTeardownResult | void>;

/** What an uninstall says when a setting or secret cannot be deleted, at whichever of its steps. */
export function settingsNotDeletedMessage(packageName: string): string {
  return `The stored settings of ${packageName} could not be deleted. Uninstall it again.`;
}

const DATA_TEARDOWN_HOOK_SLOT = Symbol.for("cinatra.extensions.dataTeardownHook.v1");
type HookHolder = { hook: ExtensionDataTeardownHook | null };
function hookHolder(): HookHolder {
  const g = globalThis as unknown as Record<symbol, HookHolder | undefined>;
  return (g[DATA_TEARDOWN_HOOK_SLOT] ??= { hook: null });
}

/** Host wiring entry: inject the durable data teardown. Pass `null` to clear
 *  (tests). */
export function setExtensionDataTeardownHook(hook: ExtensionDataTeardownHook | null): void {
  hookHolder().hook = hook;
}

/** Fire (and AWAIT) the injected durable teardown for `packageName`. No-op when
 *  no host hook is wired (e.g. a worker that never loaded the host module).
 *  Never throws: a throwing hook is logged and reported as not done. */
export async function fireExtensionDataTeardown(
  packageName: string,
  context?: ExtensionDataTeardownContext,
): Promise<ExtensionDataTeardownResult> {
  const { hook } = hookHolder();
  try {
    return (await hook?.(packageName, context)) ?? { dataDeleted: true };
  } catch (err) {
    console.warn(
      '[cinatra:extensions] data teardown hook threw for "%s" ' +
        "(durable cleanup is idempotent + re-runnable):",
      packageName,
      err instanceof Error ? err.message : err,
    );
    return { dataDeleted: false };
  }
}
