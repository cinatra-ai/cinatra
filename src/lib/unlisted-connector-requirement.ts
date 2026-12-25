import "server-only";

// What a REQUIRED connector dependency means when the connector is not in the
// connector catalog (cinatra#4107). The catalog lists the connectors a person
// connects. The others hold no connection of their own, so asking for one can
// never be answered:
//
//   - a CATEGORY connector routes to providers. It is met when one of its
//     active providers is usable;
//   - any other one is met when it is active, unless it reports a status itself
//     and that status is not "connected".
//
// How each category core resolves today is served:
//
//   email   providers register `email-send` in `register(ctx)` under their own
//           package name. In the catalog: the person's connection. Outside it:
//           `getStatus`, which the contract requires.
//   CRM     `crm-provider`, same road and identity. The contract has no status;
//           a catalog provider is judged by its connection.
//   social  `social-post`, same road and identity, judged as email.
//   blog    NOT a category here. The connector registers its own generic
//           default when it activates, so it needs no provider; site connectors
//           are extras, and those that come through the SDK slot carry a
//           made-up identity and no status. It is met when it is active.
//
// A provider without `getStatus` has nothing to report: active is usable.
// No connector is named here. The start gate and the readiness on the cards
// both ask `resolveUnlistedConnectorRequirement`, and differ only in how they
// judge a provider that IS in the catalog: each uses its own existing check.

import type { ActorContext } from "@/lib/authz/actor-context";
import {
  CRM_LIST_READER_CAPABILITY_ID,
  CRM_PROVIDER_CAPABILITY,
  EMAIL_SEND_CAPABILITY,
  EMAIL_SYSTEM_CAPABILITY,
  SOCIAL_MEDIA_SYSTEM_CAPABILITY,
  SOCIAL_POST_CAPABILITY,
} from "@cinatra-ai/sdk-extensions/internal";
import { isExtensionActivated } from "@/lib/activated-extensions";
import {
  resolveCapabilityProviders,
  snapshotCapabilityProviders,
} from "@/lib/extension-capabilities-registry";
import { getConnectorRegistryEntryByPackageId } from "@/lib/connectors-registry.server";

/**
 * Where every refusal of an unlisted connector leads: it has no setup page the
 * host can vouch for, and this page lists the connectors a person can set up.
 */
export const CONNECTORS_PAGE_HREF = "/connectors";

/** The surface a category connector registers -> the capability its providers register. */
export const PROVIDER_CAPABILITY_BY_CATEGORY_SURFACE: ReadonlyMap<string, string> = new Map([
  [CRM_LIST_READER_CAPABILITY_ID, CRM_PROVIDER_CAPABILITY],
  [EMAIL_SYSTEM_CAPABILITY, EMAIL_SEND_CAPABILITY],
  [SOCIAL_MEDIA_SYSTEM_CAPABILITY, SOCIAL_POST_CAPABILITY],
]);

export type UnlistedConnectorKind =
  | { kind: "not_active" }
  | { kind: "category"; providerCapability: string }
  | { kind: "single" };

export type UnlistedConnectorRequirement =
  | { met: true }
  | { met: false; reason: "unknown_connector" | "no_usable_provider" | "no_usable_connection" }
  // A state that could not be read is neither usable nor absent. The start
  // refuses a required dependency with `error` and skips an optional one.
  | { met: false; reason: "status_unreadable"; error: unknown };

export function isUnlistedConnector(packageId: string): boolean {
  return !getConnectorRegistryEntryByPackageId(packageId);
}

/** THE SEAM: what an unlisted connector is. A declared category would be read here. */
export function classifyUnlistedConnector(packageId: string): UnlistedConnectorKind {
  if (!isExtensionActivated(packageId)) return { kind: "not_active" };
  const registered = snapshotCapabilityProviders().filter((p) => p.packageName === packageId);
  for (const { capability } of registered) {
    const providerCapability = PROVIDER_CAPABILITY_BY_CATEGORY_SURFACE.get(capability);
    if (providerCapability) return { kind: "category", providerCapability };
  }
  return { kind: "single" };
}

type StatusReader = (opts?: { userId: string }) => unknown;
function statusReader(impl: unknown): StatusReader | null {
  const getStatus = (impl as { getStatus?: unknown } | null | undefined)?.getStatus;
  return typeof getStatus === "function" ? (opts) => getStatus.call(impl, opts) : null;
}

/** `true` also for an implementation that has no status to report. */
async function isImplementationUsable(impl: unknown, userId: string | null): Promise<boolean> {
  const readStatus = statusReader(impl);
  if (!readStatus) return true;
  const result = await readStatus(userId ? { userId } : undefined);
  return (result as { status?: unknown } | null | undefined)?.status === "connected";
}

export async function resolveUnlistedConnectorRequirement(input: {
  packageId: string;
  userId: string | null;
  /** The caller's own check for a connector that is in the catalog. */
  isListedConnectorUsable: (packageId: string) => Promise<boolean>;
}): Promise<UnlistedConnectorRequirement> {
  const { packageId, userId } = input;
  const what = classifyUnlistedConnector(packageId);
  if (what.kind === "not_active") return { met: false, reason: "unknown_connector" };

  const candidates =
    what.kind === "category"
      ? resolveCapabilityProviders(what.providerCapability).filter(
          (p) => p.packageName !== packageId && isExtensionActivated(p.packageName),
        )
      : [...new Set(snapshotCapabilityProviders().filter((p) => p.packageName === packageId).map((p) => p.capability))]
          .flatMap((capability) => resolveCapabilityProviders(capability))
          .filter((p) => p.packageName === packageId && statusReader(p.impl) !== null);
  if (what.kind === "single" && candidates.length === 0) return { met: true };

  // One usable provider is enough. A provider whose state could not be read is
  // not "absent": it is reported as unreadable when no other provider answers.
  let unreadable: { error: unknown } | null = null;
  for (const provider of candidates) {
    try {
      const usable = isUnlistedConnector(provider.packageName)
        ? await isImplementationUsable(provider.impl, userId)
        : await input.isListedConnectorUsable(provider.packageName);
      if (usable) return { met: true };
    } catch (error) {
      unreadable ??= { error };
    }
  }
  if (unreadable) return { met: false, reason: "status_unreadable", error: unreadable.error };
  return { met: false, reason: what.kind === "category" ? "no_usable_provider" : "no_usable_connection" };
}

/** Audit the run-start answer for a connector outside the catalog (cinatra#4107). */
export async function auditUnlistedConnectorDecision(
  packageId: string,
  actor: ActorContext,
  input: { mode: string; requirement: "required" | "optional"; reason: string | null },
): Promise<void> {
  const { logAuditEvent } = await import("@/lib/authz/audit");
  await logAuditEvent({
    organizationId: actor.organizationId,
    actorPrincipalId: actor.principalId,
    actorPrincipalType: "human",
    authSource: "agent",
    resourceType: "connector_instance",
    resourceId: packageId,
    operation: input.mode,
    decision: input.reason === null ? "allowed" : "denied",
    policyVersion: "connector-scope-use-policy",
    metadata: {
      packageId,
      requirement: input.requirement,
      ...(input.reason === null ? {} : { reason: input.reason }),
    },
  });
}
