import "server-only";

// THE RECORDS A TOOL'S RESULT STATES. A registration may name an object type and
// the field of its result that holds the record or records. After a call that
// succeeded, the host stores them as the own, private record of the person the host
// reads for the call: only where the call has a person in an organisation, and only for
// a type that an artifact package the registrant declares as a dependency owns. A save
// that fails or is refused is reported and never fails the call.
//
// Nothing in this file names a package, a type or a tool.

import { createSessionObjectsClient } from "@cinatra-ai/objects";
import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server/request-context";
import {
  readInstalledExtensionById,
  readInstalledExtensionsByPackageName,
} from "@cinatra-ai/extensions/canonical-store";
import { isStaticBundleAnchorSource } from "@cinatra-ai/extensions/static-bundle-anchor";
import type { ExtensionToolRecordsDeclaration } from "@cinatra-ai/sdk-extensions";

import {
  admitsArtifactType,
  resolveArtifactDependencyAdmission,
} from "@/lib/artifacts/extension-artifact-admission";
import { ensureArtifactTypesRegisteredWithStore } from "@/lib/artifacts/ensure-artifact-registry";
import { POLICY_VERSION, type ActorContext } from "@/lib/authz/actor-context";
import { resolveExtensionActorContext, resolveExtensionActorSummary } from "@/lib/extension-host-actor";

type Caller = {
  packageName: string;
  packageVersion: string | null;
  installId: string | null;
  imageCode: boolean;
};

/**
 * The install record of the code that registered the tool, and no other: the row the loader
 * named, or for code of the host image the package's image anchor. It has to be live and of
 * the version of that code: the registered one, or for image code the one the image holds.
 */
async function registeringInstall(caller: Caller) {
  if (caller.installId) {
    const row = await readInstalledExtensionById(caller.installId);
    return row?.packageName === caller.packageName && isLive(row) && row.version === caller.packageVersion
      ? row
      : null;
  }
  if (!caller.imageCode) return null;
  const { STATIC_EXTENSION_RECORDS } = await import("@/lib/generated/extensions.server");
  const version = STATIC_EXTENSION_RECORDS.find((r) => r.packageName === caller.packageName)?.version;
  const rows = await readInstalledExtensionsByPackageName(caller.packageName);
  return (
    rows.find(
      (row) =>
        row.organizationId === null &&
        isStaticBundleAnchorSource(row.source) &&
        row.source.version === version &&
        isLive(row),
    ) ?? null
  );
}

const isLive = (row: { status: string }) => row.status === "active" || row.status === "locked";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export async function storeToolResultRecords(
  caller: Caller,
  declaration: ExtensionToolRecordsDeclaration,
  result: unknown,
): Promise<void> {
  const report = (why: string) =>
    console.warn(`[tool-records] ${caller.packageName}: no record of "${declaration.typeId}" stored: ${why}`);
  try {
    if (!isRecord(result)) return;
    const held = result[declaration.resultField];
    const records = (Array.isArray(held) ? held : [held]).filter(isRecord);
    if (records.length === 0) return;
    // WHOSE RECORD IT IS: the person the host reads for the call, in that person's organisation.
    const person = await resolveExtensionActorSummary();
    const orgId = person?.organizationId;
    if (!orgId) return;

    await ensureArtifactTypesRegisteredWithStore();
    const install = await registeringInstall(caller);
    if (!install) {
      report("the registration has no live install record of its version");
      return;
    }
    const admission = resolveArtifactDependencyAdmission({
      packageName: caller.packageName,
      packageVersion: caller.packageVersion,
      cinatra: { dependencies: install.dependencies },
      orgId,
    });
    if (!admitsArtifactType(admission, declaration.typeId)) {
      report(`${caller.packageName} declares no artifact dependency that owns this type`);
      return;
    }
    // A record is stored as a person's own and private; without a person it would be open to
    // the whole organisation, so nothing is stored.
    // A service account carries its creator's id (`userIsCaller` false): that is no person
    // who made the call.
    const frame = mcpRequestContextStorage.getStore();
    const userId = !frame?.a2aActorContext && frame?.userIsCaller === false ? undefined : person.userId;
    if (!userId) {
      report("the call names no person whose record it would be");
      return;
    }
    // The person's own roles, as a page of theirs has them: a team administrator keeps a
    // team's record current.
    const { resolveActorGrantsForUserInOrg } = await import("@/lib/auth-session");
    const grants = await resolveActorGrantsForUserInOrg(userId, orgId);
    const orgRole = (person.orgRole as ActorContext["orgRole"]) ?? grants.orgRole;
    if (!orgRole) {
      report("the caller is no member of the organisation");
      return;
    }
    // An agent run's ceiling travels with the save, so that its record is no wider than the run.
    const oboCeiling =
      (await resolveExtensionActorContext())?.oboCeiling ??
      (frame?.a2aActorContext ? undefined : frame?.oboCeiling);
    // A run whose ceiling names a project stores in that project. Otherwise no project, and
    // never one of the frame alone: it would open the record to the project's members.
    const projectId = oboCeiling?.find((c) => c.tier === "project")?.id;
    const client = createSessionObjectsClient({
      principalType: "HumanUser",
      principalId: userId,
      organizationId: orgId,
      orgRole,
      teamIds: grants.teamIds,
      ...(grants.teamRoles ? { teamRoles: grants.teamRoles } : {}),
      projectGrants: grants.projectGrants,
      authSource: "worker",
      policyVersion: POLICY_VERSION,
      ...(oboCeiling ? { oboCeiling } : {}),
    });
    const save = (record: Record<string, unknown>) =>
      client.save({
        // The claim says who owns the type, the registry who defines it here: both.
        typeHint: declaration.typeId,
        rawData: record,
        definedBy: admission.admittedPackages,
        ...(projectId ? {} : { projectId: null }),
      });
    // The store reads the project of a row from the frame.
    const inRunProject = (record: Record<string, unknown>) =>
      projectId
        ? mcpRequestContextStorage.run({ ...frame, projectContext: { projectId } }, () => save(record))
        : save(record);
    for (const record of records) {
      try {
        await inRunProject(record);
      } catch (err) {
        report(err instanceof Error ? err.message : String(err));
      }
    }
  } catch (err) {
    report(err instanceof Error ? err.message : String(err));
  }
}
