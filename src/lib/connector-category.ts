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

/** The category role of one installed connector, as one organization uses it. */
export type InstalledConnectorCategory = ConnectorCategoryRole & { packageName: string };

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

type RankedRow = { organizationId: string | null; ownerLevel: string };

/**
 * The order that holds for connectors everywhere (`findLiveWorkspaceRow`,
 * connector-access-resolver.ts): a live installation for the whole workspace is in
 * force for every organization, also beside an own one; then the organization's own;
 * then the one that comes with the app.
 */
function rank(row: RankedRow): number {
  if (row.organizationId !== null) return 1;
  return row.ownerLevel === "platform" ? 2 : 0;
}

/**
 * Every connector that `organizationId` uses and that belongs to a category.
 *
 * Organizations can have different versions of one connector, and the versions can
 * state different categories. So for each package the ONE installation that counts
 * for the organization is taken first: a workspace installation, which replaces the
 * organizations' own ones, else its own, else the one that comes with the app. Only
 * then is its category read: an own version of no category is not replaced by
 * another version that has one. Counted are live records (`active` or `locked`) of the package's
 * default version.
 *
 * `null` = a call without an organization. It gets the installations of the whole
 * system only, never one that belongs to an organization.
 *
 * Read from the database at each call, so an install or a removal by another
 * process is seen.
 */
export async function listInstalledConnectorCategories(organizationId: string | null): Promise<InstalledConnectorCategory[]> {
  const { listInstalledExtensions } = await import("@cinatra-ai/extensions/canonical-store");
  const inUse = new Map<string, Awaited<ReturnType<typeof listInstalledExtensions>>[number]>();
  for (const row of await listInstalledExtensions({ kind: "connector" })) {
    if ((row.status !== "active" && row.status !== "locked") || row.isDefault === false) continue;
    if (row.organizationId !== null && row.organizationId !== organizationId) continue;
    const held = inUse.get(row.packageName);
    if (!held || rank(row) < rank(held)) inUse.set(row.packageName, row);
  }
  const found: InstalledConnectorCategory[] = [];
  for (const row of inUse.values()) {
    const role = connectorCategoryOf(row.packageName, row.connectorConnectionDeclaration);
    if (role !== null) found.push({ packageName: row.packageName, ...role });
  }
  return found;
}

/**
 * The category that `packageName` is the category connector of for
 * `organizationId`, with the providers of that organization; `null` when the
 * package is no category connector there. Which installation counts, and what a
 * call without an organization gets: see {@link listInstalledConnectorCategories}.
 */
export async function readCategoryServedBy(
  packageName: string,
  organizationId: string | null,
): Promise<{
  category: string;
  label: string;
  needsProvider: boolean;
  providers: InstalledConnectorCategory[];
} | null> {
  const installed = await listInstalledConnectorCategories(organizationId);
  const is = installed.find((entry) => entry.packageName === packageName)?.is;
  if (!is) return null;
  return { ...is, providers: installed.filter((entry) => entry.provides.includes(is.category)) };
}
