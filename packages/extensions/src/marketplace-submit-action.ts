"use server";

import { revalidatePath } from "next/cache";

import { requireAdminSession } from "@/lib/auth-session";
import {
  submitExtensionForMarketplaceReview,
  type MarketplaceSubmitInput,
  type MarketplaceSubmitResult,
} from "./marketplace-submit";

const SUBMISSIONS_PATH = "/configuration/marketplace/submissions";

/**
 * An administrator sends one version of an extension of this instance to the
 * marketplace for review (cinatra#6601). The result is a pending submission
 * that the My extension submissions page lists. The extension stays private
 * on this instance: nothing here changes its visibility or publishes it to
 * the public registry.
 */
export async function submitExtensionForReviewAction(
  input: MarketplaceSubmitInput,
): Promise<MarketplaceSubmitResult> {
  const session = await requireAdminSession();
  const result = await submitExtensionForMarketplaceReview(input);
  if (!result.ok) return result;

  revalidatePath(SUBMISSIONS_PATH);

  // An audit write failure never undoes the submission the marketplace holds.
  try {
    const { logAuditEvent, POLICY_VERSION } = await import("@/lib/authz");
    void Promise.resolve(
      logAuditEvent({
        actorPrincipalId: session.user.id,
        actorPrincipalType: "human",
        authSource: "ui",
        resourceType: "extension_registry",
        resourceId: input.packageName.trim(),
        operation: "submit_for_review",
        decision: "allowed",
        policyVersion: POLICY_VERSION,
        metadata: {
          package_name: input.packageName.trim(),
          package_version: input.packageVersion.trim(),
          submission_id: result.submissionId,
          status: result.status,
        },
      }),
    ).catch(() => {});
  } catch {
    // ignored: see above
  }
  return result;
}
