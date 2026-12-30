import { CONNECTOR_DESCRIPTORS } from "../../../packages/connectors-catalog/src/descriptors.mjs";

/**
 * The catalog descriptors of the built-in connectors that have no hand entry.
 *
 * The short name of every built-in connector belongs to it alone, because setup
 * routes, page loaders and the needs of an agent are keyed by it. A connector
 * with a setup surface (a setup page or a schema-config form) also owns its tool
 * prefixes. The hand entries claim both. A second claim stops the build and
 * names both packages.
 *
 * A connector that uses the connection of another one, or whose setup only
 * configures a client, gets no descriptor here: the chat and the connection
 * check do not yet judge such a connection alike. It needs a hand entry.
 */
export function builtInConnectorDescriptors(records) {
  const owners = new Map();
  function claim(what, value, packageId) {
    const key = `${what} "${value}"`;
    const owner = owners.get(key) ?? packageId;
    if (owner !== packageId) throw new Error(`${key} is claimed by ${owner} and ${packageId}`);
    owners.set(key, packageId);
  }
  function claimPrefixes(prefixes, packageId) {
    for (const prefix of prefixes) claim("Tool prefix", prefix, packageId);
  }
  for (const d of CONNECTOR_DESCRIPTORS) {
    claimPrefixes(d.mcpPrimitivePrefixes, d.packageId);
    claim("Short name", d.slug, d.packageId);
  }
  const known = new Set(CONNECTOR_DESCRIPTORS.map((d) => d.packageId));

  const descriptors = [];
  for (const record of records) {
    if (record.kind !== "connector") continue;
    const slug = record.packageName.slice(record.packageName.lastIndexOf("/") + 1);
    const hasSetupSurface = record.hasSetupPage || record.uiSurface === "schema-config";
    const { mcpPrimitivePrefixes, consumesConnectionFrom, connectionConfigurationOnly } =
      record.connectorConnectionDeclaration ?? {};
    const prefixes = Array.isArray(mcpPrimitivePrefixes)
      ? mcpPrimitivePrefixes.filter((p) => typeof p === "string" && p.length)
      : [];
    if (hasSetupSurface) claimPrefixes(prefixes, record.packageName);
    claim("Short name", slug, record.packageName);
    if (!hasSetupSurface) continue;
    if (known.has(record.packageName) || consumesConnectionFrom || connectionConfigurationOnly) continue;
    descriptors.push({
      packageId: record.packageName,
      slug,
      displayName: record.displayName || slug,
      setupSubroute: "setup",
      mcpPrimitivePrefixes: prefixes,
    });
  }
  return descriptors;
}
