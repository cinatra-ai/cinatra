// What an install did not bring along (cinatra#7014): the optional and the peer
// dependencies of the package that are not installed. An install brings only the
// required ones that are no peers (`isInstallBlockingEdge`).
//
// Read after the install, from the package's own install record, which every
// road writes the declared dependencies to. Nothing is written here, and it
// never throws: the install is done by then.

import "server-only";

import { readInstalledExtensionsByPackageName, readInstalledExtensionsByPackageNames } from "./canonical-store";
import type { DependencyEdgeType, DependencyRequirement } from "./canonical-types";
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

export async function readNotInstalledDependencies(
  packageName: string,
  organizationId: string | null,
): Promise<NotInstalledDependencies> {
  try {
    const own = await readInstalledExtensionsByPackageName(packageName);
    const installed = makeScopedManifestLookup(own, organizationId)(packageName);
    if (!installed) return { dependenciesNotRead: `There is no install record of ${packageName}.` };
    const edges = installed.dependencies.filter((edge) => !isInstallBlockingEdge(edge));
    const rows = await readInstalledExtensionsByPackageNames(edges.map((edge) => edge.packageName));
    // From the place of the install: a platform install cannot use what one organization has.
    const usable = makeScopedManifestLookup([...rows.values()].flat(), installed.organizationId);
    return {
      notInstalledDependencies: edges
        .filter((edge) => !usable(edge.packageName))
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
