import "server-only";

// What core can say about the connection of ANY connector, without a readiness
// probe of its own in core: whether this person has a connection of it that they
// may use, and whether the connector states that it saves one at all
// (`cinatra.connectionKeys`).

import type { ActorContext } from "@/lib/authz/actor-context";
import type { ConnectorReadiness, ConnectorReadinessContext } from "@/lib/connectors-registry.server";

type Stated = Readonly<Record<string, unknown>>;

/**
 * What the connector states about its connection, in each of its live install
 * records. A record that holds nothing says either that the connector states
 * nothing or that its statement was not stored, so the manifest that this image
 * was built with answers for it, as it does without a record. `null`: neither
 * knows the connector.
 */
async function statedConnections(packageId: string): Promise<Stated[] | null> {
  const { readInstalledConnector } = await import("@/lib/static-bundle-lifecycle");
  const recorded = (await readInstalledConnector(packageId)).map((record) => record.connectionDeclaration);
  const stated = recorded.filter((declaration) => declaration !== null);
  if (stated.length > 0 && stated.length === recorded.length) return stated;
  const { GENERATED_CONNECTOR_CONNECTION_DECLARATIONS: built, STATIC_EXTENSION_MANIFEST: image } = await import(
    "@/lib/generated/extensions.server"
  );
  if (Object.hasOwn(built, packageId)) return [...stated, built[packageId]!];
  return Object.hasOwn(image, packageId) ? [...stated, {}] : null;
}

/** The keys under which the connector saves connections. */
function keysOf(stated: readonly Stated[]): string[] {
  const keys = stated.flatMap(({ connectionKeys }) => (Array.isArray(connectionKeys) ? connectionKeys : []));
  return [...new Set(keys.filter((key): key is string => typeof key === "string" && key.length > 0))];
}

const UNDECIDED: ConnectorReadiness = { connected: false, undecided: true };

/**
 * Whether this person has a connection of the connector's own package that they
 * may use: the question of the start check (`listUsableConnections`).
 *
 * Not connected: they have none, and saving one is possible.
 * Undecided: the acting person is not known here, several people share one with
 * them, the connector states no key or one that is not its alone, a saved
 * connection is registered for nobody, or something cannot be read.
 */
export async function readStoredConnectionReadiness(
  packageId: string,
  { userId }: ConnectorReadinessContext,
): Promise<ConnectorReadiness> {
  try {
    const { connectionSubjectUserId, listUsableConnections, readStoredConnectionRecords } = await import(
      "@/lib/connection-use-gate"
    );
    const { resolveExtensionActorContext } = await import("@/lib/extension-host-actor");
    const actor = await resolveExtensionActorContext();
    if (!actor || !userId || connectionSubjectUserId(actor) !== userId) return UNDECIDED;

    const records = await readStoredConnectionRecords();
    const savedUnder = (key: string) => {
      const list = records && Object.hasOwn(records, key) ? records[key] : [];
      if (!Array.isArray(list)) throw new Error("The saved connections of a key are no list.");
      return list as { connectionId: string; scope?: unknown; userId?: unknown }[];
    };
    const { own, shared } = await listUsableConnections(packageId, actor);
    const usable = (own.length > 0 ? own : shared).filter((row) =>
      savedUnder(row.connectorKey).some((record) => record.connectionId === row.connectionId),
    );
    if (usable.length > 0) return own.length > 0 || shared.length === 1 ? { connected: true } : UNDECIDED;

    const keys = keysOf((await statedConnections(packageId)) ?? []);
    if (keys.length === 0) return UNDECIDED;
    const { readConnectionKeyOwner } = await import("@/lib/static-bundle-lifecycle");
    const { readNangoConnectionByNaturalKey } = await import("@cinatra-ai/extensions/connection-identity-store");
    for (const key of keys) {
      if ((await readConnectionKeyOwner(key)) !== packageId) return UNDECIDED;
      for (const { connectionId, scope, userId: savedBy } of savedUnder(key)) {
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

/**
 * Whether being installed is all that a start can ask of the connector: core has
 * no check for it, it uses no other connector's connection, it does more than
 * configure a client, and it states no key under which it would save a connection.
 * When any of it is not known or cannot be read, the usual check of the connection decides.
 */
export async function savesNoConnection(packageId: string, actor: ActorContext): Promise<boolean> {
  try {
    const stated = await statedConnections(packageId);
    if (stated === null || keysOf(stated).length > 0) return false;
    if (stated.some((s) => s.consumesConnectionFrom || s.connectionConfigurationOnly)) return false;
    const { hasConnectorReadinessProbe, isConnectorInstalledForActor } = await import("@/lib/connectors-registry.server");
    if (hasConnectorReadinessProbe(packageId)) return false;
    // Without the platform-wide standing, which would also find an install that
    // belongs to another organization.
    return await isConnectorInstalledForActor(packageId, { ...actor, platformRole: undefined });
  } catch (err) {
    console.warn(
      "[connector-stored-connection] whether \"%s\" saves a connection could not be read:",
      packageId,
      err instanceof Error ? err.name : typeof err,
    );
    return false;
  }
}
