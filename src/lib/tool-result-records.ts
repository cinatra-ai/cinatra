import "server-only";

// THE RECORDS A TOOL'S RESULT STATES. A registration may name an object type and
// the field of its result that holds the record or records. After a call that
// succeeded, the host stores them as the own, private record of the person who made
// the call: only for a person's own call in an organisation they are a member of at
// the save, outside an agent run, and only for a type that an artifact package the
// registrant declares as a dependency owns. A save that fails or is refused is
// reported and never fails the call.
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
import { POLICY_VERSION } from "@/lib/authz/actor-context";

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
    return row?.packageName === caller.packageName && isLive(row) && sourceVersion(row) === caller.packageVersion
      ? row
      : null;
  }
  if (!caller.imageCode) return null;
  const { STATIC_EXTENSION_RECORDS } = await import("@/lib/generated/extensions.server");
  const image = STATIC_EXTENSION_RECORDS.find((r) => r.packageName === caller.packageName);
  const rows = await readInstalledExtensionsByPackageName(caller.packageName);
  const anchor = rows.find(
    (row) =>
      row.organizationId === null &&
      isStaticBundleAnchorSource(row.source) &&
      row.source.version === image?.version &&
      isLive(row),
  );
  // The code that runs is the image's, so its declaration says what it depends on:
  // the record keeps the dependencies it was first written with.
  return anchor ? { ...anchor, dependencies: image?.dependencies ?? [] } : null;
}

/**
 * The version the loader hands a registration: what the row's source names, or none, as for
 * a repository or an archive install. The `version` column is not asked: it can stay behind an
 * update in place, and holds a floor where the source names no version.
 */
function sourceVersion(row: { source?: unknown }): string | null {
  const named = (row.source as { version?: unknown } | null | undefined)?.version;
  return typeof named === "string" ? named : null;
}

const isLive = (row: { status: string }) => row.status === "active" || row.status === "locked";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The person whose own call this is, or why there is none. Only a call that is
 * positively that counts: the person of a session or of their own token, as the
 * transport states it, or the person of a chat turn. A call of an agent run does not.
 */
function callingPerson(): { userId: string; orgId: string } | string {
  const frame = mcpRequestContextStorage.getStore();
  if (!frame) return NO_PERSON;
  if (frame.runId || frame.runAttempt || frame.oboCeiling || frame.delegatedActor?.delegation === "agent_run") {
    return "a call of an agent run is not stored";
  }
  if (frame.a2aActorContext) return NO_PERSON;
  const chat = frame.delegatedActor?.delegation === "chat" ? frame.delegatedActor : null;
  const userId = chat ? chat.userId : frame.personOfCall?.userId;
  const orgId = chat ? chat.orgId : frame.personOfCall?.organizationId;
  return userId && orgId ? { userId, orgId } : NO_PERSON;
}
const NO_PERSON = "the call names no person whose record it would be";

export async function storeToolResultRecords(
  caller: Caller,
  declaration: ExtensionToolRecordsDeclaration,
  result: unknown,
): Promise<void> {
  const report = (why: string) =>
    console.warn(`[tool-records] ${caller.packageName}: no record of "${declaration.typeId}" stored: ${why}`);
  try {
    // An answer marked as an error is a failed call, also when the handler did not throw.
    if (!isRecord(result) || result.isError === true) return;
    const held = result[declaration.resultField];
    if (held === undefined || held === null) return;
    const entries = Array.isArray(held) ? held : [held];
    const records = entries.filter(isRecord);
    if (records.length < entries.length) report(`${entries.length - records.length} of its entries are no record`);
    if (records.length === 0) return;
    const person = callingPerson();
    if (typeof person === "string") {
      report(person);
      return;
    }
    const { userId, orgId } = person;

    await ensureArtifactTypesRegisteredWithStore();
    const { resolveActorGrantsForUserInOrg } = await import("@/lib/auth-session");
    const { betterAuthDb } = await import("@/lib/better-auth-db");
    for (const record of records) {
      // What belongs to one record is in its own try: a lookup that fails drops that record only.
      try {
        // Installation and membership as they are now, asked again for every record.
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
        // Read on the database itself, so that nothing comes from the cache of the request.
        const { orgRole } = await resolveActorGrantsForUserInOrg(userId, orgId, betterAuthDb);
        if (!orgRole) {
          report("the caller is no member of the organisation");
          return;
        }
        const client = createSessionObjectsClient({
          principalType: "HumanUser",
          principalId: userId,
          organizationId: orgId,
          orgRole,
          authSource: "worker",
          policyVersion: POLICY_VERSION,
        });
        await client.save({
          // The claim says who owns the type, the registry who defines it here: both.
          typeHint: declaration.typeId,
          rawData: record,
          definedBy: admission.admittedPackages,
          // Stated on every save: a record that now has a wider scope is not written again.
          ownerLevel: "user",
          ownerId: userId,
          visibility: "private",
          // No project of the request may open the record to that project's members.
          projectId: null,
        });
      } catch (err) {
        report(err instanceof Error ? err.message : String(err));
      }
    }
  } catch (err) {
    report(err instanceof Error ? err.message : String(err));
  }
}
