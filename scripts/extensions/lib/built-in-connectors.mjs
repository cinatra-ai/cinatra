import { CONNECTOR_DESCRIPTORS } from "../../../packages/connectors-catalog/src/descriptors.mjs";

// Setup routes use the short name. Hand entries reserve theirs, and a
// short name shared by new connectors cannot identify either one.
export function builtInConnectorDescriptors(records) {
  const reserved = new Set(CONNECTOR_DESCRIPTORS.map((d) => d.slug));
  const prefixes = new Map();
  function claim(packageId, values) {
    for (const prefix of values) {
      const owner = prefixes.get(prefix);
      if (owner && owner !== packageId) {
        throw new Error(`Tool prefix "${prefix}" is claimed by ${owner} and ${packageId}`);
      }
      prefixes.set(prefix, packageId);
    }
  }
  for (const d of CONNECTOR_DESCRIPTORS) claim(d.packageId, d.mcpPrimitivePrefixes);

  const bySlug = new Map();
  for (const record of records) {
    if (record.kind !== "connector" || (!record.hasSetupPage && record.uiSurface !== "schema-config")) continue;
    const { mcpPrimitivePrefixes, consumesConnectionFrom, connectionConfigurationOnly } =
      record.connectorConnectionDeclaration ?? {};
    const values = Array.isArray(mcpPrimitivePrefixes)
      ? mcpPrimitivePrefixes.filter((p) => typeof p === "string" && p.length)
      : [];
    claim(record.packageName, values);
    const slug = record.packageName.slice(record.packageName.lastIndexOf("/") + 1);
    if (reserved.has(slug)) continue;
    bySlug.set(slug, bySlug.has(slug) ? null : {
      packageId: record.packageName,
      slug,
      displayName: record.displayName || slug,
      setupSubroute: "setup",
      mcpPrimitivePrefixes: values,
      ...(typeof consumesConnectionFrom === "string" ? { consumesConnectionFrom } : {}),
      ...(connectionConfigurationOnly === true ? { connectionConfigurationOnly } : {}),
    });
  }
  return [...bySlug.values()].filter(Boolean);
}
