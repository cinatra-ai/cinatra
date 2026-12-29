"use server";

// cinatra#6427 — the administrator sets the limits on agent proposals.

import { revalidatePath } from "next/cache";

import { requireAdminSession } from "@/lib/auth-session";
import {
  AGENT_CREATION_LIMIT_KEYS,
  writeAgentCreationLimits,
} from "@cinatra-ai/agents/agent-creation-limits";

export type SaveAgentProposalLimitsResult = { ok: true } | { ok: false; error: string } | { ok: false; unknown: true };

export async function saveAgentProposalLimitsAction(formData: FormData): Promise<SaveAgentProposalLimitsResult> {
  const session = await requireAdminSession();
  const values = Object.fromEntries(AGENT_CREATION_LIMIT_KEYS.map((key) => [key, formData.get(key)]));
  const result = await writeAgentCreationLimits({
    orgId: session.session?.activeOrganizationId ?? null,
    actorUserId: session.user.id,
    values,
  });
  if (!result.ok && "error" in result) return { ok: false, error: result.error };
  // The limits are new, or may be. Without this the browser's Back shows the old
  // ones, and the next save, which sends all four, writes them back.
  revalidatePath("/configuration/agents/proposals");
  return result.ok ? { ok: true } : { ok: false, unknown: true };
}
