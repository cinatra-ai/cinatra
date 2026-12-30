// What an install did not bring along (cinatra#7014): the optional and the peer
// dependencies of the package that are not installed. An install brings only the
// required ones that are no peers (`isInstallBlockingEdge`).
//
// Read after the install, from the package's own install record, where an install
// writes the declared dependencies. Nothing is written here, and it never throws:
// the install is done by then.
//
// LIMIT: a record that a start of the application repaired, took over or
// refreshed can hold no or old dependencies; the list is then made from those.

import "server-only";

import { readInstalledExtensionsByPackageName, readInstalledExtensionsByPackageNames } from "./canonical-store";
import type { DependencyEdgeType, DependencyRequirement, InstallRowOwnership } from "./canonical-types";
import { isInstallBlockingEdge, makeScopedManifestLookup } from "./dependency-closure";
import { versionConstraintToRange } from "./manifest-dependencies";

export type NotInstalledDependencies = {
  notInstalledDependencies?: Array<{
    packageName: string;
    kind: string | null;
    edgeType: DependencyEdgeType;
    requirement: DependencyRequirement;
    version: string;
  }>;
  /** Why nobody looked; given in place of the list, never beside it. */
  dependenciesNotRead?: string;
};

/**
 * `anchor` is the one the install wrote its record at (`resolveInstallRowAnchor`).
 * Several installations of a package can stand side by side, also with no
 * organization (workspace and platform); one anchor has one default version.
 *
 * `installerOrgId`: an agent that a workspace install needs is installed in the
 * organization of the person who installs (`resolveMemberRowOwnership`), so it is
 * looked for there. For every other anchor that is the anchor's own organization.
 */
export async function readNotInstalledDependencies(
  packageName: string,
  anchor: InstallRowOwnership,
  installerOrgId: string | null = anchor.organizationId,
): Promise<NotInstalledDependencies> {
  try {
    const installed = (await readInstalledExtensionsByPackageName(packageName)).find(
      (row) =>
        (row.status === "active" || row.status === "locked") &&
        row.isDefault !== false &&
        row.organizationId === anchor.organizationId &&
        row.ownerLevel === anchor.ownerLevel,
    );
    if (!installed) return { dependenciesNotRead: `There is no install record of ${packageName}.` };
    const edges = installed.dependencies.filter((edge) => !isInstallBlockingEdge(edge));
    const rows = await readInstalledExtensionsByPackageNames(edges.map((edge) => edge.packageName));
    // From the place of the install: a platform install cannot use what one organization has.
    const all = [...rows.values()].flat();
    const usable = makeScopedManifestLookup(all, installed.organizationId);
    const usableAgent = makeScopedManifestLookup(all, installerOrgId);
    return {
      notInstalledDependencies: edges
        // A dependency of no stated kind counts as an agent, as at its install.
        .filter((edge) => !((edge.kind ?? "agent") === "agent" ? usableAgent : usable)(edge.packageName))
        .map((edge) => ({
          packageName: edge.packageName,
          kind: edge.kind ?? null,
          edgeType: edge.edgeType,
          requirement: edge.requirement,
          version: versionConstraintToRange(edge.versionConstraint),
        })),
    };
  } catch (error) {
    console.warn("[extensions] the dependencies of %s could not be read after its install:", packageName, error);
    return { dependenciesNotRead: "The installed extensions could not be read." };
  }
}
