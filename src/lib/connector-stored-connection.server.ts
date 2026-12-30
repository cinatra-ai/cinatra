import "server-only";

// What core can say about the connection of ANY connector, without a readiness
// probe of its own in core: whether the connector states that it saves a
// connection (`cinatra.connectionKeys`), and which connections are saved under
// those keys.

import type { ActorContext } from "@/lib/authz/actor-context";
import type { ConnectorReadiness, ConnectorReadinessContext } from "@/lib/connectors-registry.server";

/**
 * What the connector states about its connection: in its live install records,
 * else in the manifest that this image was built with.
 */
async function statedConnections(packageId: string): Promise<Readonly<Record<string, unknown>>[]> {
  const { readInstalledConnector } = await import("@/lib/static-bundle-lifecycle");
  const installed = await readInstalledConnector(packageId);
  if (installed.length > 0) return installed.map((record) => record.connectionDeclaration ?? {});
  const { GENERATED_CONNECTOR_CONNECTION_DECLARATIONS: built } = await import("@/lib/generated/extensions.server");
  return Object.hasOwn(built, packageId) ? [built[packageId]!] : [];
}

/** The keys under which the connector saves connections. */
function keysOf(stated: readonly Readonly<Record<string, unknown>>[]): string[] {
  const keys = stated.flatMap(({ connectionKeys }) => (Array.isArray(connectionKeys) ? connectionKeys : []));
  return [...new Set(keys.filter((key): key is string => typeof key === "string" && key.length > 0))];
}

const UNDECIDED: ConnectorReadiness = { connected: false, undecided: true };

/**
 * Connected: a connection of this person, or of the whole app, is saved under a
 * key of the connector. Not connected: nothing is saved under its keys.
 * Undecided: the connector states no key, only other people have saved one (it
 * may be shared), or it cannot be read.
 */
export async function readStoredConnectionReadiness(
  packageId: string,
  { userId }: ConnectorReadinessContext,
): Promise<ConnectorReadiness> {
  try {
    const keys = keysOf(await statedConnections(packageId));
    if (keys.length === 0) return UNDECIDED;
    const { readStoredConnectionRecords } = await import("@/lib/connection-use-gate");
    const records = await readStoredConnectionRecords();
    const saved = keys.flatMap((key) => {
      const list = records && Object.hasOwn(records, key) ? records[key] : [];
      if (!Array.isArray(list)) throw new Error("The saved connections of a key are no list.");
      return list as { scope?: unknown; userId?: unknown }[];
    });
    if (saved.some((record) => record.scope !== "user" || (userId !== null && record.userId === userId))) {
      return { connected: true };
    }
    return saved.length === 0 ? { connected: false } : UNDECIDED;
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
 * When any of it cannot be read, the usual check of the connection decides.
 */
export async function savesNoConnection(packageId: string, actor: ActorContext): Promise<boolean> {
  try {
    const stated = await statedConnections(packageId);
    if (keysOf(stated).length > 0) return false;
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
