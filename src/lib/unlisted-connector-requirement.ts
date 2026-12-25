import "server-only";

// What a REQUIRED connector dependency means when the connector is not in the
// connector catalog (cinatra#4107). The catalog lists the connectors a person
// connects. The others hold no connection of their own, so asking for one can
// never be answered:
//
//   - a CATEGORY connector routes to providers. It is met when one of its
//     providers is usable;
//   - a connector that needs NO SETUP is met when it is in service;
//   - any other one (a provider outside the catalog) is judged on the status it
//     reports itself.
//
// Everything is read from what the extensions registered when they came into
// service; no connector is named here. The start gate and the readiness on the
// cards both ask `resolveUnlistedConnectorRequirement`, and differ only in how
// they judge a provider that IS in the catalog: each uses its own existing check.

import type { ActorContext } from "@/lib/authz/actor-context";
import {
  BLOG_PROVIDER_CAPABILITY,
  BLOG_SYSTEM_CAPABILITY,
  CRM_LIST_READER_CAPABILITY_ID,
  CRM_PROVIDER_CAPABILITY,
  EMAIL_SEND_CAPABILITY,
  EMAIL_SYSTEM_CAPABILITY,
  SOCIAL_MEDIA_SYSTEM_CAPABILITY,
  SOCIAL_POST_CAPABILITY,
} from "@cinatra-ai/sdk-extensions/internal";
import {
  resolveCapabilityProviders,
  snapshotCapabilityProviders,
} from "@/lib/extension-capabilities-registry";
import { getConnectorRegistryEntryByPackageId } from "@/lib/connectors-registry.server";
import { readSetupNeed } from "@/lib/extension-setup-need";

/**
 * Where every refusal of an unlisted connector leads: it has no setup page the
 * host can vouch for, and this page lists the connectors a person can set up.
 */
export const CONNECTORS_PAGE_HREF = "/connectors";

/** The surface a category connector registers -> the capability its providers register. */
const PROVIDER_CAPABILITY_BY_CATEGORY_SURFACE: ReadonlyMap<string, string> = new Map([
  [BLOG_SYSTEM_CAPABILITY, BLOG_PROVIDER_CAPABILITY],
  [CRM_LIST_READER_CAPABILITY_ID, CRM_PROVIDER_CAPABILITY],
  [EMAIL_SYSTEM_CAPABILITY, EMAIL_SEND_CAPABILITY],
  [SOCIAL_MEDIA_SYSTEM_CAPABILITY, SOCIAL_POST_CAPABILITY],
]);

export type UnlistedConnectorKind =
  | { kind: "not_in_service" }
  | { kind: "category"; providerCapability: string }
  | { kind: "no_setup" }
  | { kind: "own_status" };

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
  const needsSetup = readSetupNeed(packageId);
  if (needsSetup === undefined) return { kind: "not_in_service" };
  const registered = snapshotCapabilityProviders().filter((p) => p.packageName === packageId);
  for (const { capability } of registered) {
    const providerCapability = PROVIDER_CAPABILITY_BY_CATEGORY_SURFACE.get(capability);
    if (providerCapability) return { kind: "category", providerCapability };
  }
  return needsSetup === false ? { kind: "no_setup" } : { kind: "own_status" };
}

async function reportsConnected(impl: unknown, userId: string | null): Promise<boolean> {
  const getStatus = (impl as { getStatus?: unknown } | null | undefined)?.getStatus;
  if (typeof getStatus !== "function") return false;
  const result: unknown = await getStatus.call(impl, userId ? { userId } : undefined);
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
  if (what.kind === "not_in_service") return { met: false, reason: "unknown_connector" };
  if (what.kind === "no_setup") return { met: true };

  const candidates =
    what.kind === "category"
      ? resolveCapabilityProviders(what.providerCapability).filter((p) => p.packageName !== packageId)
      : [...new Set(snapshotCapabilityProviders().filter((p) => p.packageName === packageId).map((p) => p.capability))]
          .flatMap((capability) => resolveCapabilityProviders(capability))
          .filter((p) => p.packageName === packageId);

  // One usable provider is enough. A provider whose state could not be read is
  // not "absent": it is reported as unreadable when no other provider answers.
  let unreadable: { error: unknown } | null = null;
  for (const provider of candidates) {
    try {
      const usable = isUnlistedConnector(provider.packageName)
        ? await reportsConnected(provider.impl, userId)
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
