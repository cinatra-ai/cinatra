import "server-only";

// THE RECORDS A TOOL'S RESULT STATES. A registration may name an object type and
// the field of its result that holds the record or records. After a call that
// succeeded, the host stores them: under the caller's own rights, only where the
// call has an organisation, and only for a type that an artifact package the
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
import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server/request-context";
import type { ExtensionToolRecordsDeclaration } from "@cinatra-ai/sdk-extensions";

import {
  admitsArtifactType,
  resolveArtifactDependencyAdmission,
} from "@/lib/artifacts/extension-artifact-admission";
import { ensureArtifactTypesRegisteredWithStore } from "@/lib/artifacts/ensure-artifact-registry";
import { POLICY_VERSION, type ActorContext } from "@/lib/authz/actor-context";

type Caller = {
  packageName: string;
  packageVersion: string | null;
  installId: string | null;
  imageCode: boolean;
};

/**
 * The install record of the code that registered the tool, and no other: the row the loader
 * named, or for code of the host image the package's image anchor. It has to be live and, where
 * the registration states a version, of that version.
 */
async function registeringInstall(caller: Caller) {
  const row = caller.installId
    ? await readInstalledExtensionById(caller.installId)
    : caller.imageCode
      ? (await readInstalledExtensionsByPackageName(caller.packageName)).find(
          (r) => r.organizationId === null && isStaticBundleAnchorSource(r.source),
        )
      : null;
  if (!row || row.packageName !== caller.packageName) return null;
  if (row.status !== "active" && row.status !== "locked") return null;
  if (caller.packageVersion !== null && row.version !== caller.packageVersion) return null;
  return row;
}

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
    const frame = mcpRequestContextStorage.getStore();
    if (!frame?.orgId || !isRecord(result)) return;
    const held = result[declaration.resultField];
    const records = (Array.isArray(held) ? held : [held]).filter(isRecord);
    if (records.length === 0) return;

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
      orgId: frame.orgId,
    });
    if (!admitsArtifactType(admission, declaration.typeId)) {
      report(`${caller.packageName} declares no artifact dependency that owns this type`);
      return;
    }
    const base = {
      organizationId: frame.orgId,
      orgRole: "member" as const,
      authSource: "worker" as const,
      policyVersion: POLICY_VERSION,
    };
    const actor: ActorContext = frame.userId
      ? { principalType: "HumanUser", principalId: frame.userId, ...base }
      : { principalType: "System", principalId: "system", ...base };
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
