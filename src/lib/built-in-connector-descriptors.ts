import type { NormalizedExtensionRecord } from "@cinatra-ai/sdk-extensions";

const key = Symbol.for("cinatra.built-in-connector-descriptors");

/**
 * Gives the lookups of the connector catalog (packages/connectors-catalog) the
 * connectors of this build that have a setup surface (cinatra#5317). The generated
 * server map calls it when it is loaded. The catalog imports nothing from the host,
 * so the two sides share this process-wide key.
 */
export function publishBuiltInConnectorDescriptors(
  manifest: Record<string, NormalizedExtensionRecord>,
  declarations: Record<string, Record<string, unknown>>,
) {
  const descriptors: unknown[] = [];
  for (const record of Object.values(manifest)) {
    if (record.kind !== "connector" || (!record.hasSetupPage && record.uiSurface !== "schema-config")) continue;
    const packageId = record.packageName;
    const slug = packageId.slice(packageId.lastIndexOf("/") + 1);
    const { mcpPrimitivePrefixes, consumesConnectionFrom, connectionConfigurationOnly } = declarations[packageId] ?? {};
    descriptors.push({
      packageId,
      slug,
      displayName: record.displayName || slug,
      mcpPrimitivePrefixes: Array.isArray(mcpPrimitivePrefixes) ? [...mcpPrimitivePrefixes] : [],
      setupSubroute: "setup",
      ...(typeof consumesConnectionFrom === "string" ? { consumesConnectionFrom } : {}),
      ...(connectionConfigurationOnly === true ? { connectionConfigurationOnly } : {}),
    });
  }
  (globalThis as Record<symbol, unknown>)[key] = descriptors;
}
