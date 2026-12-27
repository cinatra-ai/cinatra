import "server-only";

// WHICH PACKAGE'S TABLES A CALL OF THE EXTENSION-DATA TOOL REACHES (cinatra#6254).
//
// The owner decided (wiki entry 3410, "3410 B") that an artifact extension owns
// the table of its items, and an artifact extension may declare tables of its
// own (piece 1 of the issue). An agent that files such an item must write and
// read that table. So a request may name the package whose table it uses:
//
//   { operation: "insert", package: "<the artifact package>", table: "…", values: { … } }
//
// The rule is the smallest one that is safe:
//
//   - no `package`, or the caller's own name: the caller's own declared tables,
//     exactly as before;
//   - any other name is admitted ONLY when the caller's own pinned manifest
//     (the run's declaration, never a request field) carries a
//     `kind: "artifact"` dependency edge on that package, AND the package is an
//     INSTALLED, live artifact extension for the run's organisation, AND the
//     manifest of that installed version says it is an artifact. Then the call
//     reaches that package's DECLARED tables and nothing else.
//
// Everything else is refused here, before the statement builder and before any
// read of the target table. The organisation, run and scope columns are bound
// by the host exactly as for the caller's own tables, because the statement is
// compiled by the same builder; it runs under the TARGET package's own database
// role, which holds privileges on that package's prefixed tables and nothing
// else, so no new privilege and no new grant exist.

import { currentVersionOfRow, type ExtensionSource } from "@cinatra-ai/extensions/canonical-types";
import { parseDeclaredTables, type DeclaredTable } from "@cinatra-ai/sdk-extensions/manifest";

import { ExtensionDataRefusal } from "@/lib/extension-data-tool";
import { loadPinnedExtensionManifest, type RunExtensionContext } from "@/lib/extension-run-package";

/** The package whose declared tables a call reaches, and those tables. */
export type ExtensionDataTarget = {
  packageName: string;
  tables: DeclaredTable[];
  /** Set only when the target is a dependency: the calling extension. */
  callerPackageName?: string;
};

/** The fields of an installed row this rule reads. */
export type ExtensionDataInstallRow = {
  packageName: string;
  kind: string;
  status: string;
  organizationId: string | null;
  source?: ExtensionSource;
  version?: string;
  isDefault?: boolean;
};

export type ExtensionDataDependencyDeps = {
  readInstallRows?: (packageName: string) => Promise<readonly ExtensionDataInstallRow[]>;
  loadManifest?: (input: {
    packageName: string;
    packageVersion: string | null;
  }) => Promise<Record<string, unknown> | null>;
};

const defaultReadInstallRows = async (packageName: string) => {
  const { readInstalledExtensionsByPackageName } = await import(
    "@cinatra-ai/extensions/canonical-store"
  );
  return readInstalledExtensionsByPackageName(packageName);
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Does the caller's own manifest declare a `kind: "artifact"` edge on this package? */
function declaresArtifactDependency(cinatra: Record<string, unknown>, packageName: string): boolean {
  const raw = cinatra.dependencies;
  if (!Array.isArray(raw)) return false;
  return raw.some(
    (edge) => isPlainRecord(edge) && edge.kind === "artifact" && edge.packageName === packageName,
  );
}

/**
 * The ONE installed version of the artifact package that governs the run's
 * organisation: its live artifact rows of this organisation or of the whole
 * workspace. One version among them, or one default version, is the answer;
 * none, or several that the default flag cannot tell apart, is refused.
 */
function governingArtifactVersion(
  rows: readonly ExtensionDataInstallRow[],
  orgId: string,
): string | null | "ambiguous" {
  const governing = rows.filter(
    (r) =>
      r.kind === "artifact" &&
      (r.status === "active" || r.status === "locked") &&
      (r.organizationId === orgId || r.organizationId === null),
  );
  const versions = (list: readonly ExtensionDataInstallRow[]) =>
    [...new Set(list
      .map(({ source, version }) => (source ? currentVersionOfRow({ source, version }) : null) ?? version)
      .filter((v): v is string => typeof v === "string" && v !== ""))];
  const all = versions(governing);
  if (all.length === 0) return null;
  if (all.length === 1) return all[0];
  const defaults = versions(governing.filter((r) => r.isDefault !== false));
  return defaults.length === 1 ? defaults[0] : "ambiguous";
}

/**
 * Resolve the package and the declared tables one call of the tool reaches.
 * Throws an `ExtensionDataRefusal` with a plain sentence for every case it does
 * not admit.
 */
export async function resolveExtensionDataTarget(
  input: {
    caller: RunExtensionContext;
    /** The request's `package` field, as the caller sent it. */
    requestedPackage: unknown;
    /** The run's organisation, the host's value. */
    orgId: string;
  },
  deps: ExtensionDataDependencyDeps = {},
): Promise<ExtensionDataTarget> {
  const { caller, requestedPackage } = input;
  if (requestedPackage === undefined || requestedPackage === caller.packageName) {
    const tables = parseDeclaredTables(caller.cinatra.declaredTables, caller.packageName);
    if (tables.length === 0) {
      throw new ExtensionDataRefusal(
        "declares-no-tables",
        `extension_data: ${caller.packageName} declares no tables — the tool operates only on the ` +
          `calling extension's declared tables`,
      );
    }
    return { packageName: caller.packageName, tables };
  }
  if (typeof requestedPackage !== "string" || requestedPackage.trim() === "") {
    throw new ExtensionDataRefusal(
      "invalid-request",
      "extension_data: `package` must be the name of a package, or be left out",
    );
  }
  const target = requestedPackage;
  if (!declaresArtifactDependency(caller.cinatra, target)) {
    throw new ExtensionDataRefusal(
      "package-not-an-artifact-dependency",
      `extension_data: ${caller.packageName} does not declare ${target} as an artifact ` +
        `dependency — the tool reaches only the caller's own tables and the tables of the ` +
        `artifact extensions it depends on`,
    );
  }
  const notInstalled = () =>
    new ExtensionDataRefusal(
      "dependency-not-an-installed-artifact",
      `extension_data: ${target} is not an installed artifact extension for this organisation`,
    );
  let rows: readonly ExtensionDataInstallRow[];
  try {
    rows = await (deps.readInstallRows ?? defaultReadInstallRows)(target);
  } catch {
    throw notInstalled();
  }
  const version = governingArtifactVersion(rows, input.orgId);
  if (version === "ambiguous") {
    throw new ExtensionDataRefusal(
      "dependency-install-ambiguous",
      `extension_data: ${target} is installed at several versions for this organisation and ` +
        `none is the default — refusing rather than guessing which declaration applies`,
    );
  }
  if (version === null) throw notInstalled();
  let manifest: Record<string, unknown> | null;
  try {
    manifest = await (deps.loadManifest ?? loadPinnedExtensionManifest)({
      packageName: target,
      packageVersion: version,
    });
  } catch {
    manifest = null;
  }
  const cinatra = isPlainRecord(manifest) && isPlainRecord(manifest.cinatra) ? manifest.cinatra : null;
  if (!cinatra || cinatra.kind !== "artifact") throw notInstalled();
  const tables = parseDeclaredTables(cinatra.declaredTables, target);
  if (tables.length === 0) {
    throw new ExtensionDataRefusal(
      "declares-no-tables",
      `extension_data: ${target} declares no tables — there is no table of it to use`,
    );
  }
  return { packageName: target, tables, callerPackageName: caller.packageName };
}
