import { CONNECTOR_DESCRIPTORS } from "../../../packages/connectors-catalog/src/descriptors.mjs";

// Setup routes use the short name. Hand entries reserve theirs, and a
// short name shared by new connectors cannot identify either one.
export function builtInConnectorDescriptors(records) {
  const reserved = new Set(CONNECTOR_DESCRIPTORS.map((d) => d.slug));
  const bySlug = new Map();
  for (const record of records) {
    if (record.kind !== "connector" || (!record.hasSetupPage && record.uiSurface !== "schema-config")) continue;
    const slug = record.packageName.slice(record.packageName.lastIndexOf("/") + 1);
    if (reserved.has(slug)) continue;
    bySlug.set(slug, bySlug.has(slug) ? null : record);
  }

  const additions = [];
  for (const [slug, record] of bySlug) {
    if (!record) continue;
    const { mcpPrimitivePrefixes, consumesConnectionFrom, connectionConfigurationOnly } =
      record.connectorConnectionDeclaration ?? {};
    additions.push({
      packageId: record.packageName,
      slug,
      displayName: record.displayName || slug,
      setupSubroute: "setup",
      mcpPrimitivePrefixes: Array.isArray(mcpPrimitivePrefixes)
        ? mcpPrimitivePrefixes.filter((p) => typeof p === "string" && p.length)
        : [],
      ...(typeof consumesConnectionFrom === "string" ? { consumesConnectionFrom } : {}),
      ...(connectionConfigurationOnly === true ? { connectionConfigurationOnly } : {}),
    });
  }

  const owners = new Map();
  for (const { packageId, mcpPrimitivePrefixes } of [...CONNECTOR_DESCRIPTORS, ...additions]) {
    for (const prefix of mcpPrimitivePrefixes) {
      const owner = owners.get(prefix);
      if (owner && owner !== packageId) {
        throw new Error(`Tool prefix "${prefix}" is claimed by ${owner} and ${packageId}`);
      }
      owners.set(prefix, packageId);
    }
  }
  return additions;
}
