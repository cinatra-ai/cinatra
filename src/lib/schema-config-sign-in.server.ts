import "server-only";

import type { SchemaConfigSignIn } from "@/components/extensions/schema-config-connector-form";
import type { NangoConnectField, SchemaConfigSurface } from "@/lib/extension-schema-config";
import { getNangoSystem } from "@/lib/nango-system";

/**
 * What the Connect button of a surface's `nango-connect` field needs from the
 * host: the key of the integration it names, the addresses of the connection
 * service, and the person's own saved connection. Undefined, so the button
 * stays off, without such a field, without a signed-in person, without a
 * connection service, or for an integration this instance does not know.
 */
export function resolveSchemaConfigSignIn(
  surface: SchemaConfigSurface,
  userId: string | null,
): SchemaConfigSignIn | undefined {
  const field = [surface.fields, ...(surface.tabs ?? []).map((tab) => tab.fields)]
    .flat()
    .find((f): f is NangoConnectField => f.kind === "nango-connect");
  const nango = field && userId ? getNangoSystem() : null;
  if (!field || !userId || !nango) return undefined;
  const connectorKey = Object.entries(nango.providerConfigKeys).find(
    ([, key]) => key === field.providerConfigKey,
  )?.[0];
  if (!connectorKey) return undefined;
  const saved = nango.getPrimarySavedNangoConnection(connectorKey, { scope: "user", userId });
  return {
    connectorKey,
    frontendConfig: nango.getNangoFrontendConfig(),
    ...(saved ? { connectionId: saved.connectionId } : {}),
  };
}
