/**
 * The setup page of the installed connector that declares a connection key, or
 * the connector list when none does. Both readings are loaded on the call: they
 * reach the extension map, which the page needs only when it draws this link.
 */
export async function setupHrefForConnection(key: string): Promise<string> {
  const [{ connectorPackageForKey }, { getConnectorRegistryEntryByPackageId }] = await Promise.all([
    import("@/lib/connection-identity-seam"),
    import("@/lib/connectors-registry.server"),
  ]);
  const packageId = await connectorPackageForKey(key);
  const entry = packageId ? getConnectorRegistryEntryByPackageId(packageId) : undefined;
  return entry?.setupHref ?? "/connectors";
}
