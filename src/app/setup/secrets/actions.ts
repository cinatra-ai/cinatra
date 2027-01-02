// The save action of the setup SECRETS step (cinatra#5500).
//
// The step names no connection provider: the form is saved by the provider of
// the `connection-service-setup` capability (SDK S2), which runs its own manage
// guard before it stores anything and does not redirect. This action asks the
// same rule the page asks (an owner or admin of the organization, or a platform
// admin) before it reaches the provider, then returns the operator to the
// wizard, which forwards to the next open step.

"use server";

import { redirect } from "next/navigation";
import { requireActorContext } from "@/lib/auth-session";
import { isOrgAdmin } from "@/lib/connector-policy";
import { getConnectionServiceSetupProvider } from "@/lib/connection-service-setup";
import type { SetupErrorCode } from "../setup-flash";

/** Why a provider stored nothing: the `code` of the error its save throws, and what the step then says. */
const REFUSALS = new Map<unknown, SetupErrorCode>([
  ["secret-key-rejected", "connection-service-key-refused"],
  ["unreachable", "connection-service-unreachable"],
  ["service-unavailable", "connection-service-failed"],
  ["changed-meanwhile", "connection-service-changed-meanwhile"],
  ["set-by-environment", "connection-service-set-by-environment"],
  ["secret-key-required", "connection-service-key-required"],
]);

export async function saveConnectionServiceSetupAction(formData: FormData): Promise<void> {
  const actor = await requireActorContext();
  if (!isOrgAdmin(actor)) {
    throw new Error("Only an administrator of this instance can save the connection service setup.");
  }
  const provider = getConnectionServiceSetupProvider();
  if (!provider) {
    throw new Error("No installed connector provides the connection service setup.");
  }
  try {
    await provider.save(formData);
  } catch (error) {
    const refusal = REFUSALS.get((error as { code?: unknown } | null)?.code);
    if (!refusal) throw error;
    // `stay`: with an earlier key still saved, the step would otherwise lead on to the next one.
    redirect(`/setup/secrets?stay=1&error=${refusal}`);
  }
  redirect("/setup");
}
