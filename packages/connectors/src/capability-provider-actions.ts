"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { z } from "zod";

import { requireAdminSession } from "@/lib/auth-session";
import {
  getCapabilityProviderChoice,
  listCapabilityProviderStates,
  setCapabilityProviderChoice,
} from "@/lib/pm-work-store-selection";
import { takesProviderChoice } from "./capability-provider-choices";

// Codes-only flash protocol: the redirect carries a stable code; the section
// maps it to a static message, so no form value reaches a toast.
function redirectBack(params: Record<string, string>): never {
  redirect(`/connectors?${new URLSearchParams(params).toString()}`);
}

// One text value per field. An absent, repeated or non-text field is refused:
// nothing missing is read as a selection.
const submission = z.object({
  capability: z.tuple([z.string()]),
  packageName: z.tuple([z.string()]),
});

/**
 * Set the provider of a capability, or clear it with a submitted empty string
 * (Automatic). The stored provider sent back unchanged is kept as it is,
 * whatever its state.
 */
export async function setCapabilityProviderAction(formData: FormData): Promise<void> {
  await requireAdminSession();

  const parsed = submission.safeParse({
    capability: formData.getAll("capability"),
    packageName: formData.getAll("packageName"),
  });
  if (!parsed.success || !takesProviderChoice(parsed.data.capability[0])) {
    redirectBack({ error: "unknown-capability" });
  }
  const [capability] = parsed.data.capability;
  const [packageName] = parsed.data.packageName;

  // Clearing is always allowed, so a choice whose connector is gone can be
  // removed. A new choice must be an installed provider the chooser would use.
  if (packageName === "") {
    setCapabilityProviderChoice(capability, null);
  } else if (packageName !== getCapabilityProviderChoice(capability)) {
    const provider = listCapabilityProviderStates(capability).find(
      (p) => p.packageName === packageName,
    );
    if (!provider) redirectBack({ error: "provider-not-installed" });
    if (!provider.usable) redirectBack({ error: "provider-not-usable" });
    setCapabilityProviderChoice(capability, packageName);
  }
  revalidatePath("/connectors");
  redirectBack({ saved: "provider" });
}
