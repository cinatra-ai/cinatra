import "server-only";

// THE UNDO OF A SUPPLIED INSTALL THAT COULD NOT BE COMPLETED (cinatra#5596).
//
// NOT a "use server" module, and not in this package's export map: the only
// caller is the install road itself, after `requireAdminSession` and the
// install-target checks have admitted the person, under the install lock.
//
// THE AUTHORITY. The undo acts as the person whose install it undoes, with the
// platform role their own session carries. It adds no role, so the lifecycle
// checks of the dispatcher decide exactly as they would for that person. (It
// used to act as a system actor with no role, which those checks refuse.)
//
// THE REACH. A platform administrator's uninstall removes the package for the
// WHOLE application, so it is used only when this install created everything
// there is: no other installation of the package, live or archived, and no agent
// registered before it. Otherwise only the row this install wrote is taken
// back, and what another installation uses (template, files, settings) is never
// deleted.

import type { InstalledExtension } from "@cinatra-ai/extensions/canonical-types";

type RowIdentity = {
  organizationId: string | null;
  ownerLevel: string;
  ownerId: string | null;
  packageName: string;
};

export type SuppliedInstallUndoActor = {
  actorType: "human";
  source: "ui";
  userId?: string;
  orgId: string;
  platformRole?: "platform_admin";
};

/** What stood before the install, read under the install lock. */
export type SuppliedInstallBefore = {
  rows: InstalledExtension[];
  agentRegistered: boolean;
};

/**
 * - `undone`      nothing of this install is left in use;
 * - `undone-shared`  as `undone`, and what was there of the package before stays
 *                 (an installation, live or archived, or a registered agent);
 *                 its files may be the ones this install wrote;
 * - `files-left`  the install is gone, but the agent's runtime files are not;
 * - `archived`    the removal failed; the row is archived, so nobody can use it;
 * - `replaced-left`  the install is out of use, but an installation it had
 *                 replaced could not be put back in force;
 * - `still-live`  nothing worked: the package is still installed.
 */
export type SuppliedInstallUndoOutcome =
  | "undone"
  | "undone-shared"
  | "files-left"
  | "archived"
  | "replaced-left"
  | "still-live";

/** What the person is told when an undo left something behind: what it is. */
export function incompleteUndoMessage(
  undo: Exclude<SuppliedInstallUndoOutcome, "undone">,
): string {
  switch (undo) {
    case "undone-shared":
      return "The install was rolled back. What was there of this package before the upload stays, but its files may be those of the version you uploaded.";
    case "files-left":
      return "The install was rolled back, but the agent's files could not be deleted from the flow runtime's folder on the server. An administrator of the server has to delete them.";
    case "archived":
      return "The install could not be removed completely, so it was taken out of use. Files of the version you uploaded may still be on the server. If the package is on the archived extensions list, uninstall it there before retrying.";
    case "replaced-left":
      return "The install was taken out of use, but an installation it had replaced is still archived. Restore it from the archived extensions list. Files of the version you uploaded may still be on the server.";
    case "still-live":
      return "The install could not be rolled back, so the package may still be installed with its default access — this needs recovery. Archive or uninstall it on the installed-extensions list before retrying.";
  }
}

const isLive = (row: { status: string }) => row.status === "active" || row.status === "locked";

export async function readBeforeSuppliedInstall(input: {
  kind: string;
  packageName: string;
}): Promise<SuppliedInstallBefore> {
  const { readInstalledExtensionsByPackageName } = await import(
    "@cinatra-ai/extensions/canonical-store"
  );
  const rows = await readInstalledExtensionsByPackageName(input.packageName);
  if (input.kind !== "agent") return { rows, agentRegistered: false };
  const { readAgentTemplateByPackageName } = await import("./store");
  return {
    rows,
    agentRegistered: (await readAgentTemplateByPackageName(input.packageName)) != null,
  };
}

/** Undo a supplied install that had no live row before it. Never throws. */
export async function undoSuppliedInstall(input: {
  identity: RowIdentity;
  version: string;
  provenance: unknown;
  actor: SuppliedInstallUndoActor;
  before: SuppliedInstallBefore;
}): Promise<SuppliedInstallUndoOutcome> {
  const { identity, actor, before } = input;
  const { packageName } = identity;
  const transitionActor = { source: actor.source, orgId: actor.orgId, userId: actor.userId };
  const readOwnRow = async () => {
    const { readInstalledExtensionByIdentity } = await import(
      "@cinatra-ai/extensions/canonical-store"
    );
    return readInstalledExtensionByIdentity(identity as never);
  };

  let outcome: SuppliedInstallUndoOutcome;
  try {
    const row = await readOwnRow();
    outcome = "undone";
    if (row) {
      await takeBack(row);
      const after = await readOwnRow();
      if (after && isLive(after)) throw new Error("the row is still live after the undo");
      if (sharedBacking(row) || wasThereBefore(row)) {
        outcome = "undone-shared";
      } else if (row.kind === "agent") {
        const { extensionDirPresent } = await import("./extension-handler-rollback");
        if (extensionDirPresent(packageName)) outcome = "files-left";
      }
    }
  } catch (err) {
    logUndoFailure("undo", err);
    outcome = await archiveOwnRow();
  }

  // A workspace install archives the live organization rows it replaces. With the
  // install taken back, those installations are put back in force.
  if (outcome !== "still-live") {
    try {
      await restoreSupersededRows();
    } catch (err) {
      logUndoFailure("restoring the installation it replaced", err);
      outcome = "replaced-left";
    }
  }
  return outcome;

  function otherRows(row: InstalledExtension) {
    return before.rows.filter((r) => r.id !== row.id);
  }

  function wasThereBefore(row: InstalledExtension) {
    return before.rows.some((r) => r.id === row.id);
  }

  function sharedBacking(row: InstalledExtension) {
    return otherRows(row).length > 0 || (!wasThereBefore(row) && before.agentRegistered);
  }

  async function withCheckedRow(row: InstalledExtension, op: string, change: () => Promise<void>) {
    const { assertNobodyOnlySignsInThroughInstallation } = await import("@cinatra-ai/extensions/sign-in-use");
    const { withInstallLock } = await import("./materialize-agent-package");
    await withInstallLock(packageName, async () => {
      await assertNobodyOnlySignsInThroughInstallation(row, op);
      await change();
    });
  }

  async function takeBack(row: InstalledExtension): Promise<void> {
    const { extensionRegistry } = await import("@cinatra-ai/extensions");
    const { deleteScopedCanonicalRow, transitionExtensionLifecycle } = await import(
      "@cinatra-ai/extensions/lifecycle-primitive"
    );
    // The provenance travels along: it is what names a supplied skill's package.
    const ref = {
      registryUrl: "",
      packageName,
      version: input.version,
      provenance: input.provenance,
    } as never;
    const options = { rowSelector: { ownerLevel: row.ownerLevel } };
    const reactivated = wasThereBefore(row);

    if (!reactivated && !sharedBacking(row)) {
      await extensionRegistry.uninstall(row.kind, ref, actor as never, options);
      return;
    }
    if (otherRows(row).some(isLive)) {
      // Another installation is in use. The dispatcher's archive would also drop
      // the package's in-process registrations, which that installation needs.
      await withCheckedRow(row, reactivated ? "archive" : "uninstall", async () => {
        if (reactivated) {
          await transitionExtensionLifecycle(row.id, "archive", {
            actor: transitionActor,
            reason: "undo of a supplied install",
          });
        } else {
          await deleteScopedCanonicalRow(row.id);
        }
      });
      return;
    }
    await extensionRegistry.archive(row.kind, ref, actor as never, options);
    if (!reactivated) await deleteScopedCanonicalRow(row.id);
  }

  /** The removal failed: take the package out of use, by this install's row alone. */
  async function archiveOwnRow(): Promise<SuppliedInstallUndoOutcome> {
    try {
      const row = await readOwnRow();
      if (row && isLive(row)) {
        const { transitionExtensionLifecycle } = await import(
          "@cinatra-ai/extensions/lifecycle-primitive"
        );
        await withCheckedRow(row, "archive", async () => {
          await transitionExtensionLifecycle(row.id, "archive", {
            actor: transitionActor,
            reason: "undo of a supplied install whose removal failed",
          });
        });
      }
      return "archived";
    } catch (err) {
      logUndoFailure("archiving after the failed undo", err);
      return "still-live";
    }
  }

  async function restoreSupersededRows(): Promise<void> {
    if (identity.organizationId !== null) return;
    const replaced = before.rows.filter((r) => r.organizationId != null && r.status === "active");
    if (replaced.length === 0) return;
    const { readInstalledExtensionById } = await import("@cinatra-ai/extensions/canonical-store");
    const { transitionExtensionLifecycle } = await import(
      "@cinatra-ai/extensions/lifecycle-primitive"
    );
    for (const { id } of replaced) {
      const now = await readInstalledExtensionById(id);
      if (now?.status !== "archived") continue;
      await transitionExtensionLifecycle(id, "activate", {
        actor: transitionActor,
        reason: "undo of the workspace install that replaced it",
      });
    }
  }

  function logUndoFailure(step: string, err: unknown): void {
    console.error(
      "[supplied-install-undo] %s of %s failed:",
      step,
      packageName,
      err instanceof Error ? err.message : err,
    );
  }
}
