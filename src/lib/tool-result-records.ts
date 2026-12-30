import "server-only";

// THE RECORDS A TOOL'S RESULT STATES. A registration may name an object type and
// the field of its result that holds the record or records. After a call that
// succeeded, the host stores them: under the actor the host reads for the call, only
// where the call has an organisation, and only for a type that an artifact package the
// registrant declares as a dependency owns. A save that fails or is refused is
// reported and never fails the call.
//
// Nothing in this file names a package, a type or a tool.

import { createSessionObjectsClient } from "@cinatra-ai/objects";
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
import { resolveExtensionActorContext } from "@/lib/extension-host-actor";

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
    // The actor the host reads for the call, the one the extension's own object port uses.
    const actor = await resolveExtensionActorContext();
    const orgId = actor?.organizationId;
    if (!actor || !orgId) return;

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
    const client = createSessionObjectsClient(actor);
    for (const record of records) {
      try {
        // The claim says who owns the type, the registry who defines it here: both.
        await client.save({ typeHint: declaration.typeId, rawData: record, definedBy: admission.admittedPackages });
      } catch (err) {
        report(err instanceof Error ? err.message : String(err));
      }
    }
  } catch (err) {
    report(err instanceof Error ? err.message : String(err));
  }
}
