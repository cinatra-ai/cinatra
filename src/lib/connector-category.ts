// Which category an installed connector belongs to (cinatra#7137): the category
// connector of one, a provider for some, or none. The one source is the
// connector's own manifest field `cinatra.category`, which its install record
// carries among its declared fields (`connectorConnectionDeclaration`), stamped at
// install, at the boot registration of the built-in connectors and at dev setup.
// So a built-in connector and one installed later are read the same way.
//
// The names of the categories are opaque here, and labels come from the manifest.
// What a connector registers while it runs is never asked.
//
// FROM A CATEGORY TO ITS PROVIDERS. A category's name is never translated into the
// id of a capability, so core needs no list of pairs. The capability registry keys
// every registration by package name, and so do these records: when a category
// connector asks for a provider, its own `is` says which category is meant, and
// the providers are the packages that state it (`readCategoryServedBy`).

import { connectorConnectionProblems } from "../../scripts/extensions/lib/connector-connection-fields.mjs";

export type ConnectorCategoryRole = {
  /** Set for a category connector. */
  is: { category: string; label: string; needsProvider: boolean } | null;
  /** The categories the connector is a provider for; empty for none. */
  provides: readonly string[];
};

/** The category role of one live install record. */
export type InstalledConnectorCategory = ConnectorCategoryRole & {
  packageName: string;
  ownerLevel: string;
  /** The organization the connector is installed for; `null` = for all of them. */
  organizationId: string | null;
};

/**
 * The category role in the declared fields of one connector, or `null` when it
 * belongs to no category. A declaration that breaks the shared rule is refused
 * before it is stored; one that stands there all the same is reported and read as
 * no category.
 */
export function connectorCategoryOf(
  packageName: string,
  declaration: Record<string, unknown> | null | undefined,
): ConnectorCategoryRole | null {
  if (declaration == null || !Object.hasOwn(declaration, "category")) return null;
  const problems = connectorConnectionProblems({ category: declaration.category }, packageName);
  if (problems.length > 0) {
    console.warn(`[connector-category] ${packageName}: not read. ${problems.join(" ")}`);
    return null;
  }
  const declared = declaration.category as {
    is?: string;
    label?: string;
    needsProvider?: boolean;
    provides?: string[];
  };
  return {
    is:
      declared.is === undefined
        ? null
        : { category: declared.is, label: (declared.label as string).trim(), needsProvider: declared.needsProvider ?? true },
    provides: [...(declared.provides ?? [])],
  };
}

/**
 * Every live (`active` or `locked`) install record of a connector that belongs to
 * a category, at the package's default version. Read from the database at each
 * call, so an install or a removal by another process is seen. A package installed
 * for several organizations has one entry for each; the caller keeps the ones its
 * organization can use.
 */
export async function listInstalledConnectorCategories(): Promise<InstalledConnectorCategory[]> {
  const { listInstalledExtensions } = await import("@cinatra-ai/extensions/canonical-store");
  const found: InstalledConnectorCategory[] = [];
  for (const row of await listInstalledExtensions({ kind: "connector" })) {
    if ((row.status !== "active" && row.status !== "locked") || row.isDefault === false) continue;
    const role = connectorCategoryOf(row.packageName, row.connectorConnectionDeclaration);
    if (role === null) continue;
    found.push({ packageName: row.packageName, ownerLevel: row.ownerLevel, organizationId: row.organizationId, ...role });
  }
  return found;
}

/**
 * The category that `packageName` is the category connector of, with the install
 * records of its providers; `null` when the package is no installed category
 * connector. The caller keeps the records its organization can use.
 */
export async function readCategoryServedBy(packageName: string): Promise<{
  category: string;
  label: string;
  needsProvider: boolean;
  providers: InstalledConnectorCategory[];
} | null> {
  const installed = await listInstalledConnectorCategories();
  const is = installed.find((entry) => entry.packageName === packageName && entry.is !== null)?.is;
  if (!is) return null;
  return { ...is, providers: installed.filter((entry) => entry.provides.includes(is.category)) };
}
