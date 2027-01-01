// One category connector for each category (cinatra#7137). A connector states in its
// own manifest (`cinatra.category.is`) that it is the category connector of a
// category; its install record keeps that. A second connector that states the same
// category is refused at the installation and when an archived one is restored.
//
// The rule is for the whole installation. Every live record counts, so also one
// organization's own version of a connector. Only two connectors that no
// organization has together, each installed for one organization, do not meet.
//
// Categories are opaque names here; the label comes from the manifest.
//
// Two at the same moment take turns: every road that installs or restores takes
// the one turn for extension changes (`withGlobalExtensionLifecycleLock`, across
// servers too), so the second one reads the first one's record.

import type { InstalledExtension } from "./canonical-types";
import { isStaticBundleAnchorSource } from "./static-bundle-anchor";

type Declaration = Record<string, unknown> | null | undefined;

function categoryConnectorOf(declaration: Declaration): { is: string; label: string } | null {
  const category = declaration?.category as { is?: string; label?: string } | undefined;
  return category?.is === undefined ? null : { is: category.is, label: category.label ?? category.is };
}

/**
 * What an installed connector declares now. A built-in one runs the version this
 * image ships, so the generated map answers for it: its record can still carry the
 * fields of an earlier image, for example after a write that failed. It counts
 * also while an installed version replaces it: it comes back when that one goes.
 */
async function declarationInForce(row: InstalledExtension): Promise<Declaration> {
  if (!isStaticBundleAnchorSource(row.source)) return row.connectorConnectionDeclaration;
  const { GENERATED_CONNECTOR_CONNECTION_DECLARATIONS: generated } = await import("@/lib/generated/extensions.server");
  return Object.hasOwn(generated, row.packageName) ? generated[row.packageName] : null;
}

/**
 * The sentence that refuses `packageName` for `organizationId` (`null` = the whole
 * installation) because another installed connector is the category connector of the
 * category that `declaration` names; `null` when nothing stands in the way.
 */
export async function categoryTakenProblem(input: {
  packageName: string;
  organizationId: string | null;
  declaration: Declaration;
}): Promise<string | null> {
  const wanted = categoryConnectorOf(input.declaration);
  if (!wanted) return null;
  const { listInstalledExtensions } = await import("./canonical-store");
  for (const row of await listInstalledExtensions({ kind: "connector" })) {
    if (row.packageName === input.packageName) continue;
    if (row.status !== "active" && row.status !== "locked") continue;
    const onlyForAnother =
      row.organizationId !== null && input.organizationId !== null && row.organizationId !== input.organizationId;
    if (onlyForAnother) continue;
    const held = categoryConnectorOf(await declarationInForce(row));
    if (held?.is !== wanted.is) continue;
    return (
      `${row.packageName} is already the category connector for ${held.label} (cinatra.category.is: "${held.is}"), ` +
      `and a category has only one. Archive or uninstall ${row.packageName} first.`
    );
  }
  return null;
}

/**
 * The sentence that refuses `row` where it is about to count for `organizationId`
 * (`null` = the whole installation): when it is made live again, or moved there.
 */
export async function recordCategoryProblem(row: InstalledExtension, organizationId: string | null): Promise<string | null> {
  if (row.kind !== "connector") return null;
  return categoryTakenProblem({ packageName: row.packageName, organizationId, declaration: await declarationInForce(row) });
}

/**
 * Refuse to make the archived record `row` live again when its category has another
 * category connector by now.
 */
export async function assertRestoredCategoryIsFree(row: InstalledExtension): Promise<void> {
  const problem = await recordCategoryProblem(row, row.organizationId);
  if (problem) throw new Error(`Cannot restore ${row.packageName}: ${problem}`);
}

/**
 * Refuse a reinstall before it removes anything, where a record of `packageName` for
 * `organizationId` that stays through the removal could not come back: the installation that
 * follows brings those records back. A built-in record stays through every removal;
 * `removalKeepsRecords` says whether the others do, and a removal that deletes them leaves none.
 */
export async function assertKeptRecordsCanComeBack(
  packageName: string,
  organizationId: string | null,
  removalKeepsRecords: () => Promise<boolean>,
): Promise<void> {
  const { readInstalledExtensionsByPackageName } = await import("./canonical-store");
  for (const row of await readInstalledExtensionsByPackageName(packageName)) {
    if ((row.organizationId ?? null) !== organizationId) continue;
    const problem = await recordCategoryProblem(row, row.organizationId);
    if (problem && (isStaticBundleAnchorSource(row.source) || (await removalKeepsRecords()))) {
      throw new Error(`Cannot reinstall ${row.packageName}: ${problem}`);
    }
  }
}
