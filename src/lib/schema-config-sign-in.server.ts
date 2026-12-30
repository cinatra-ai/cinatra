import "server-only";

import type { ExtensionHostContext } from "@cinatra-ai/sdk-extensions";
import type { SchemaConfigSignIn } from "@/components/extensions/schema-config-connector-form";
import type { NangoConnectField, SchemaConfigSurface } from "@/lib/extension-schema-config";

/**
 * What the Connect button of a surface's `nango-connect` field needs from the
 * host, read through the connector's own port: the addresses of the connection
 * service and the person's saved connection. Undefined, so the button stays
 * off, without such a field, without a signed-in person, or when the
 * connection service does not answer. Who may save under the key is decided
 * where the connection is saved.
 */
export async function resolveSchemaConfigSignIn(
  surface: SchemaConfigSurface,
  userId: string | null,
  port: ExtensionHostContext["nango"],
): Promise<SchemaConfigSignIn | undefined> {
  const field = [surface.fields, ...(surface.tabs ?? []).map((tab) => tab.fields)]
    .flat()
    .find((f): f is NangoConnectField => f.kind === "nango-connect");
  if (!field || !userId) return undefined;
  const connectorKey = field.connectionKey;
  try {
    const frontendConfig = (await port.getFrontendConfig?.()) ?? {};
    const saved = await port.getPrimarySavedConnection?.(connectorKey, { scope: "user", userId });
    return { connectorKey, frontendConfig, ...(saved ? { connectionId: saved.connectionId } : {}) };
  } catch {
    return undefined;
  }
}
