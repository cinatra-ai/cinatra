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
import { objectTypeRegistry } from "@cinatra-ai/objects/registry";
import { listInstalledExtensions } from "@cinatra-ai/extensions/canonical-store";
import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server/request-context";
import type { ExtensionToolRecordsDeclaration } from "@cinatra-ai/sdk-extensions";

import {
  admitsArtifactType,
  resolveArtifactDependencyAdmission,
} from "@/lib/artifacts/extension-artifact-admission";
import { ensureArtifactTypesRegisteredWithStore } from "@/lib/artifacts/ensure-artifact-registry";
import { POLICY_VERSION, type ActorContext } from "@/lib/authz/actor-context";

type Caller = { packageName: string; packageVersion: string | null };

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
    const rows = [
      ...(await listInstalledExtensions({ organizationId: null })),
      ...(await listInstalledExtensions({ organizationId: frame.orgId })),
    ].filter((row) => row.packageName === caller.packageName);
    const admission = resolveArtifactDependencyAdmission({
      ...caller,
      // The organisation's own row wins over the platform's.
      cinatra: { dependencies: rows.at(-1)?.dependencies ?? [] },
      orgId: frame.orgId,
    });
    if (!admitsArtifactType(admission, declaration.typeId)) {
      report(`${caller.packageName} declares no artifact dependency that owns this type`);
      return;
    }
    const identityKey = objectTypeRegistry.resolve(declaration.typeId)?.identityKey;
    if (!identityKey) {
      report("the type declares no identity, so a repeated call could not be told apart");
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
      if (!identityKey(record as never)) {
        report("a record gives no identity");
        continue;
      }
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
