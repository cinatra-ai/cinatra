"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";

import { requireAdminSession } from "@/lib/auth-session";
import { setCapabilityProviderChoice } from "@/lib/pm-work-store-selection";
import { isRegisteredProvider, takesProviderChoice } from "./capability-provider-choices";

// Codes-only flash protocol: the redirect carries a stable code; the section
// maps it to a static message, so no form value reaches a toast.
function redirectBack(params: Record<string, string>): never {
  redirect(`/connectors?${new URLSearchParams(params).toString()}`);
}

/** Set the provider of a capability, or clear it with an empty selection. */
export async function setCapabilityProviderAction(formData: FormData): Promise<void> {
  await requireAdminSession();

  const capability = String(formData.get("capability") ?? "");
  const packageName = String(formData.get("packageName") ?? "").trim();

  if (!takesProviderChoice(capability)) {
    redirectBack({ error: "unknown-capability" });
  }
  // Only an installed provider can be chosen. Clearing is always allowed, so a
  // choice whose connector is gone can be removed.
  if (packageName && !isRegisteredProvider(capability, packageName)) {
    redirectBack({ error: "provider-not-installed" });
  }

  setCapabilityProviderChoice(capability, packageName || null);
  revalidatePath("/connectors");
  redirectBack({ saved: "provider" });
}
