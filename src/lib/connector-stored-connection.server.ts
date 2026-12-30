import "server-only";

// What core can say about the connection of ANY connector, without a readiness
// probe of its own in core: whether the connection that a start would use for
// this person is saved. It is what a page and an agent's card show; the start of
// a run decides on its own.

import type { ActorContext } from "@/lib/authz/actor-context";
import type { ConnectorReadiness, ConnectorReadinessContext } from "@/lib/connectors-registry.server";

/**
 * The keys under which the connector saves connections, as the installation that is
 * active for this actor states them now. Another organization can have another
 * version, which states other keys.
 */
async function statedKeys(packageId: string, actor: ActorContext): Promise<string[]> {
  const { readInstalledExtensionsByPackageName } = await import("@cinatra-ai/extensions/canonical-store");
  const { buildActorScopeForPick, pickActiveInstall } = await import("@/lib/extension-install-resolution");
  const { declaredConnectionKeys, toInstalledConnectorEntry } = await import("@/lib/static-bundle-lifecycle");
  const active = pickActiveInstall(await readInstalledExtensionsByPackageName(packageId), buildActorScopeForPick(actor));
  const entry = active && toInstalledConnectorEntry(active);
  return entry ? [...new Set(declaredConnectionKeys(entry))] : [];
}

const UNDECIDED: ConnectorReadiness = { connected: false, undecided: true };

/**
 * Whether the connection that a start would use for this person is there. The
 * start check chooses it (`selectConnectionForStart`), so the two cannot differ
 * about which one it is; only the start asks the provider for it.
 *
 * Not connected: there is none, and saving one is possible.
 * Undecided: the acting person is not known here, several people share one with
 * them, the connector states no key or one that is not its alone, a saved
 * connection is registered for nobody, or something cannot be read.
 */
export async function readStoredConnectionReadiness(
  packageId: string,
  { userId }: ConnectorReadinessContext,
): Promise<ConnectorReadiness> {
  try {
    const { connectionSubjectUserId, readStoredConnectionRecords, savedAddressesOf, selectConnectionForStart } = await import(
      "@/lib/connection-use-gate"
    );
    const { resolveExtensionActorContext } = await import("@/lib/extension-host-actor");
    const actor = await resolveExtensionActorContext();
    if (!actor || !userId || connectionSubjectUserId(actor) !== userId) return UNDECIDED;

    const selection = await selectConnectionForStart(packageId, actor);
    if (selection.state === "ambiguous") return UNDECIDED;
    if (selection.state === "selected" && selection.selected) {
      if ((await savedAddressesOf([selection.selected], selection.records)).length > 0) return { connected: true };
    }

    const keys = await statedKeys(packageId, actor);
    if (keys.length === 0) return UNDECIDED;
    const records = await readStoredConnectionRecords();
    const { readConnectionKeyOwner } = await import("@/lib/static-bundle-lifecycle");
    const { readNangoConnectionByNaturalKey } = await import("@cinatra-ai/extensions/connection-identity-store");
    for (const key of keys) {
      if ((await readConnectionKeyOwner(key)) !== packageId) return UNDECIDED;
      const saved = records && Object.hasOwn(records, key) ? records[key] : [];
      if (!Array.isArray(saved)) return UNDECIDED;
      for (const { connectionId, scope, userId: savedBy } of saved as { connectionId: string; scope?: unknown; userId?: unknown }[]) {
        if (scope === "user" && savedBy !== userId) continue;
        if (!(await readNangoConnectionByNaturalKey(key, connectionId))) return UNDECIDED;
      }
    }
    return { connected: false };
  } catch (err) {
    console.warn(
      "[connector-stored-connection] the saved connection of \"%s\" could not be read:",
      packageId,
      err instanceof Error ? err.name : typeof err,
    );
    return UNDECIDED;
  }
}
