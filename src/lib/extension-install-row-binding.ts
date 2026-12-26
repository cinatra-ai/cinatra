import "server-only";

// ---------------------------------------------------------------------------
// AN UPDATE WRITES TO THE INSTALLATION IT CHOSE, OR TO NONE (cinatra#7108).
//
// The install lock lives in one process. While an update runs, another process
// can remove the installation and install the package again: a new row under the
// same package and organization. Writes to the row itself match its id. The
// journal, grants and chat admissions can survive replacement, so each write
// holds the chosen row and fails if it is gone.
// ---------------------------------------------------------------------------

import type { HeldInstalledRow } from "@cinatra-ai/extensions/canonical-store";
import type { InstallPipelineDeps } from "@/lib/extension-install-pipeline";

/** After commit, only a missing installation stops the update. */
export async function holdRowAfterFinalize(
  held: HeldInstalledRow,
  step: string,
  write: () => Promise<void>,
): Promise<void> {
  try {
    const { withInstalledRowHeld } = await import("@cinatra-ai/extensions/canonical-store");
    await withInstalledRowHeld(held, write);
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code === "INSTALLED_ROW_GONE") throw err;
    console.error(`[extension-install] ${step} failed for ${held.packageName}`, err);
  }
}

/** Writes of the new version before finalize. */
const FORWARD_WRITES = [
  "beginInstallOp",
  "recordRequestedGrant",
  "approveGrant",
  "recordRequestedOwnershipGrant",
  "approveOwnershipGrant",
  "recordWidgetStreamMetadataGrant",
  "applyMigrations",
] as const satisfies readonly (keyof InstallPipelineDeps)[];

/** Writes that also put the previous version back, or only do that. */
const RESTORING_WRITES = [
  "recordProvenance",
  "persistDependencyEdges",
  "persistAccessDeclaration",
  "persistWidgetAuthTokenKeys",
  "persistConnectorConnectionDeclaration",
  "restoreGrant",
  "revokeOwnershipGrant",
  "restoreOwnershipGrant",
  "restoreWidgetStreamMetadataGrant",
  "deleteUnapprovedWidgetStreamMetadataGrant",
] as const satisfies readonly (keyof InstallPipelineDeps)[];

/**
 * The same deps, with every write bound to the row `held`. Two writes stay as they
 * are: `advanceInstallOpPhase` matches the attempt's own journal id, and the store
 * files are named by their content, never by an installation.
 */
export function bindInstallWritesToRow(deps: InstallPipelineDeps, held: HeldInstalledRow): InstallPipelineDeps {
  const bound: Record<string, unknown> = { ...deps };
  const bind = (name: keyof InstallPipelineDeps, evenArchived: () => boolean) => {
    const write = deps[name] as ((...args: unknown[]) => Promise<unknown>) | undefined;
    if (!write) return;
    bound[name] = async (...args: unknown[]) => {
      const { withInstalledRowHeld } = await import("@cinatra-ai/extensions/canonical-store");
      return withInstalledRowHeld(held, () => write(...args), { evenArchived: evenArchived() });
    };
  };
  for (const name of FORWARD_WRITES) bind(name, () => false);
  for (const name of RESTORING_WRITES) bind(name, () => true);
  const admit = deps.admitInstalledChatTools;
  if (admit) {
    bound.admitInstalledChatTools = (input: Parameters<typeof admit>[0]) =>
      holdRowAfterFinalize(held, "admitInstalledChatTools", () => admit(input));
  }
  // The first finalize commits the new version. A later one restores the previous version.
  let finalizes = 0;
  bind("finalizeInstallOp", () => finalizes++ > 0);
  return bound as InstallPipelineDeps;
}
