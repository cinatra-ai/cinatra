import { CONNECTOR_DESCRIPTORS } from "../../../packages/connectors-catalog/src/descriptors.mjs";

/**
 * The catalog descriptors of the built-in connectors that have no hand entry.
 *
 * The short name of every built-in connector belongs to it alone, because page
 * loaders and readiness checks are keyed by it. A connector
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

/**
 * The same descriptors as the running product gets them. The chat offers the
 * tools of a prefix only to a person with a saved connection of its connector. A
 * connector that declares no connection key never has one, so its prefixes stay
 * out and do not tie its tools to a connection. A shorter prefix of another
 * connector still can. `holdsNoConnection` says the same to a start of an agent:
 * it asks such a connector to be installed, not to be connected.
 */
export function servedConnectorDescriptors(records) {
  const keyed = new Set(
    records.filter((r) => r.connectorConnectionDeclaration?.connectionKeys?.length > 0).map((r) => r.packageName),
  );
  return builtInConnectorDescriptors(records).map((d) => (keyed.has(d.packageId) ? d : { ...d, mcpPrimitivePrefixes: [], holdsNoConnection: true }));
}
