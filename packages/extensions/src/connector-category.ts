// One category connector for each category (cinatra#7137). A connector states in its
// own manifest (`cinatra.category.is`) that it is the category connector of a
// category; its install record keeps that. A second connector that states the same
// category is refused at the installation and when an archived one is restored.
//
// The rule holds for the whole installation. Every live record counts, so also one
// organization's own version of a connector. Only two connectors that no
// organization has together, each installed for one organization, do not meet.
//
// Categories are opaque names here; the label comes from the manifest.
//
// LIMIT: the installation lock is per package. Two installations of different
// packages that run at the same moment do not see each other's record.

import type { InstalledExtension } from "./canonical-types";
import { isStaticBundleAnchorSource } from "./static-bundle-anchor";

type Declaration = Record<string, unknown> | null | undefined;

function categoryConnectorOf(declaration: Declaration): { is: string; label: string } | null {
  const category = declaration?.category as { is?: string; label?: string } | undefined;
  return category?.is === undefined ? null : { is: category.is, label: category.label ?? category.is };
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
    const held = categoryConnectorOf(row.connectorConnectionDeclaration);
    if (held?.is !== wanted.is) continue;
    return (
      `${row.packageName} is already the category connector for ${held.label} (cinatra.category.is: "${held.is}"), ` +
      `and a category has only one. Archive or uninstall ${row.packageName} first.`
    );
  }
  return null;
}

/**
 * Refuse to make the archived record `row` live again when its category has another
 * category connector by now. The restore of a built-in connector brings back the
 * version this image ships, so the generated map is read for it: its record can still
 * hold the fields of an earlier image.
 */
export async function assertRestoredCategoryIsFree(row: InstalledExtension): Promise<void> {
  if (row.kind !== "connector") return;
  let declaration: Declaration = row.connectorConnectionDeclaration;
  if (isStaticBundleAnchorSource(row.source)) {
    const { GENERATED_CONNECTOR_CONNECTION_DECLARATIONS: generated } = await import("@/lib/generated/extensions.server");
    declaration = Object.hasOwn(generated, row.packageName) ? generated[row.packageName] : null;
  }
  const problem = await categoryTakenProblem({
    packageName: row.packageName,
    organizationId: row.organizationId,
    declaration,
  });
  if (problem) throw new Error(`Cannot restore ${row.packageName}: ${problem}`);
}
