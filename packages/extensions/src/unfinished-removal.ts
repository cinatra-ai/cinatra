import "server-only";

// An uninstall that deletes an extension, recorded before its first deletion.
//
// It deletes in many separate steps. `removeRecorded` writes one record first
// and drops it after the last step. If the process ends in between, or a step
// fails, the record is still there: the next server start, an install or restore
// of the same package or a second uninstall by a platform administrator then
// runs the same `finish` again. Every step in it may run twice. Settings and
// secrets go first and the install records last: while a secret is left, the
// extension is still in the list, and can be uninstalled again.
//
// Callers hold the package's install lock. The lock of the store adds the other
// processes: at a restart the old one may still be at work.

import type { Actor, PackageRef } from "@cinatra-ai/extension-types";
import type { ExtensionKind } from "./canonical-types";

export type UnfinishedRemoval = {
  id: string;
  packageName: string;
  typeId: string;
  /** As the caller gave it: a skill package is found by where it came from. */
  ref: PackageRef;
  /** The install records that existed at the start. Another one means: installed again. */
  rows: { id: string; kind: ExtensionKind }[];
  templateIds: string[];
  skillFolder: string | null;
  /** Everything is gone but files, access rows and references that nobody owns any more. */
  removed: boolean;
};

/** The parts of an uninstall that the dispatcher owns. */
export type RemovalSteps = {
  /** The checks of the uninstall itself: throws when the extension has to stay. */
  assertRemovable: (removal: UnfinishedRemoval) => Promise<{ archivedDependentExists: boolean }>;
  meansItMustStay: (error: unknown) => Promise<boolean>;
  hasRuns: (removal: UnfinishedRemoval) => Promise<boolean>;
  archive: (removal: UnfinishedRemoval, actor: Actor) => Promise<void>;
  retireClaims: (removal: UnfinishedRemoval, actor: Actor) => Promise<void>;
  removeBacking: (removal: UnfinishedRemoval, actor: Actor) => Promise<void>;
  removeRows: (removal: UnfinishedRemoval, actor: Actor) => Promise<void>;
};

/** Who finishes a removal. The audit entry written at its start names the person. */
const FINISHER: Actor = { actorType: "system", source: "worker" };

/** `install`: the package is about to be installed or restored again. */
type Run = "first" | "later" | "install";

const store = () => import("@/lib/extension-removal-store");
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export async function removeRecorded(
  input: { typeId: string; ref: PackageRef; actor: Actor },
  steps: RemovalSteps,
): Promise<void> {
  const { withRemovalLock, readRemoval, saveRemoval } = await store();
  await withRemovalLock(input.ref.packageName, async () => {
    const removal = await describe(input.typeId, input.ref);
    // What an earlier uninstall could not delete yet is still to be deleted.
    const earlier = await readRemoval(removal.packageName);
    removal.rows.push(...(earlier?.rows ?? []));
    removal.templateIds.push(...(earlier?.templateIds ?? []));
    await saveRemoval(removal);
    await finish(removal, steps, input.actor, "first");
  });
}

/**
 * Finish the removal that is recorded for this package. True: it did what the
 * uninstall was for. False: nothing was recorded, or the package was installed
 * again. Throws when it cannot be finished now; the record then stays.
 */
export async function finishRemoval(
  packageName: string,
  steps: RemovalSteps,
  run: Exclude<Run, "first"> = "later",
): Promise<boolean> {
  const { withRemovalLock, readRemoval } = await store();
  if (!(await readRemoval(packageName))) return false;
  return withRemovalLock(packageName, async () => {
    const removal = await readRemoval(packageName);
    return removal ? finish(removal, steps, FINISHER, run) : false;
  });
}

/** Refuses to bring a package back while the settings of the removed one may still be there. */
export async function assertNoUnfinishedRemoval(packageName: string): Promise<void> {
  const removal = await (await store()).readRemoval(packageName);
  if (removal && !removal.removed) {
    throw new Error(`The removal of ${packageName} is not finished. Uninstall it again first.`);
  }
}

async function describe(typeId: string, ref: PackageRef): Promise<UnfinishedRemoval> {
  const { packageName } = ref;
  const { readInstalledExtensionsByPackageName } = await import("./canonical-store");
  const { readAgentTemplateByPackageName } = await import("@cinatra-ai/agents");
  const template = await readAgentTemplateByPackageName(packageName);
  let skillFolder: string | null = null;
  if (typeId === "skill") {
    const { readInstalledSkillFolder } = await import("@cinatra-ai/skills/extension-handler");
    skillFolder = await readInstalledSkillFolder(ref);
  }
  return {
    id: crypto.randomUUID(),
    packageName,
    typeId,
    ref,
    rows: (await readInstalledExtensionsByPackageName(packageName)).map(({ id, kind }) => ({ id, kind })),
    templateIds: template ? [template.id] : [],
    skillFolder,
    removed: false,
  };
}

async function finish(removal: UnfinishedRemoval, steps: RemovalSteps, actor: Actor, run: Run): Promise<boolean> {
  const first = run === "first";
  const { saveRemoval, dropRemoval } = await store();
  const { readAgentTemplateByPackageName } = await import("@cinatra-ai/agents");
  const { readInstalledExtensionsByPackageName } = await import("./canonical-store");
  const { fireExtensionCapabilityTeardown } = await import("./capability-teardown-hook");
  const { packageName } = removal;
  const rows = await readInstalledExtensionsByPackageName(packageName);
  const template = await readAgentTemplateByPackageName(packageName);
  const live = rows.some((row) => row.status !== "archived");
  // A bundled extension keeps its record, archived: live again, it was installed again.
  const installedAgain =
    rows.some((row) => !removal.rows.some(({ id }) => id === row.id)) ||
    (template != null && !removal.templateIds.includes(template.id)) ||
    (removal.removed && live);
  const goesOn = !removal.removed && !installedAgain;

  if (goesOn) {
    let archivedDependentExists = false;
    if (!first && rows.length > 0) {
      try {
        ({ archivedDependentExists } = await steps.assertRemovable(removal));
      } catch (error) {
        if (run !== "install" || !(await steps.meansItMustStay(error))) throw error;
        // It has to stay, and somebody asks for it again: that withdraws the uninstall.
        await dropRemoval(removal);
        return false;
      }
    }
    // An uninstall never deletes run history: an agent used by now is archived.
    // So is a package that an archived one needs, unless its agent is gone already.
    const agentIsGone = removal.templateIds.length > 0 && !template;
    if ((archivedDependentExists && !agentIsGone) || (template && (await steps.hasRuns(removal)))) {
      await steps.archive(removal, actor);
      fireExtensionCapabilityTeardown(packageName);
      await dropRemoval(removal);
      return true;
    }
    await steps.retireClaims(removal, actor);
    fireExtensionCapabilityTeardown(packageName);
  }

  const { fireExtensionDataTeardown } = await import("./data-teardown-hook");
  const { dataDeleted, complete } = await fireExtensionDataTeardown(
    packageName,
    // Once deleted, never again: what is stored by then belongs to a restored extension.
    removal.removed || installedAgain ? { keepData: true, keepReferences: installedAgain } : undefined,
  );
  if (!dataDeleted) throw new Error(`The stored settings of ${packageName} could not be deleted. Uninstall it again.`);
  if (goesOn) {
    // Before the backing: the skill catalog is rebuilt from the folders that are there.
    if (!first && removal.skillFolder) {
      const { removeInstalledSkillFolder } = await import("@cinatra-ai/skills/extension-handler");
      await removeInstalledSkillFolder(removal.skillFolder);
    }
    await steps.removeBacking(removal, actor);
    await steps.removeRows(removal, actor);
    removal.removed = true;
    await saveRemoval(removal);
  }

  let done = complete;
  try {
    await removeRest(removal, installedAgain, first);
  } catch (error) {
    done = false;
    console.warn(`[extension-removal] files or access rows of ${packageName} are left: ${message(error)}`);
  }
  if (done) await dropRemoval(removal);
  else console.warn(`[extension-removal] the removal of ${packageName} is finished at the next start`);
  // A bundled extension archived since then: a new uninstall has its own work to do.
  return goesOn || (!installedAgain && rows.length === 0);
}

/** What a step deletes after its main row is gone: a stop in between leaves it without an owner. */
async function removeRest(removal: UnfinishedRemoval, installedAgain: boolean, first: boolean): Promise<void> {
  const { packageName, templateIds } = removal;
  const { readInstalledExtensionById } = await import("./canonical-store");
  for (const { id, kind } of removal.rows) {
    if (kind !== "connector" && kind !== "artifact" && kind !== "workflow") continue;
    // A bundled extension keeps its archived record, and with it its access rows.
    if (await readInstalledExtensionById(id)) continue;
    const { deleteExtensionPermissions } = await import("./permissions-store");
    await deleteExtensionPermissions(kind, id);
  }
  for (const templateId of templateIds) {
    const { removeAgentRest } = await import("@cinatra-ai/agents/extension-handler-rollback");
    await removeAgentRest({ packageName, templateId, installedAgain, first });
  }
}
