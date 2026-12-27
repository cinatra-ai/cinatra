import "server-only";

// cinatra#7756: context items chosen when a run is started. They are checked
// before the run exists, with the rights of the person who starts it, kept with
// the run in the form of the run's context answers, and shown ticked on the
// context card. They are not an answer: nothing is chosen before Continue.

import { readAgentContextSlotsFromOas } from "@cinatra-ai/extensions/agent-context-slots-reader";
import { buildActorContextFromRun } from "@/lib/authz/build-actor-context-from-run";
import { readInstalledOasForPackage, resolveCandidates } from "@/lib/artifacts/context-route-io";

export type StartPick = { slotId: string; artifactId: string };

export type StartPickRef = {
  artifactId: string;
  representationRevisionId: string;
  semanticAssertionId: string;
};

export async function listAgentContextSlots(packageName: string) {
  const oas = await readInstalledOasForPackage(packageName);
  return oas ? readAgentContextSlotsFromOas(oas) : [];
}

export async function checkStartPicks(input: {
  packageName: string;
  picks: readonly StartPick[];
  run: { id: string; runBy: string | null; orgId: string };
  projectId: string | undefined;
}): Promise<{ ok: true; stored: string } | { ok: false; error: string }> {
  if (!input.run.runBy) {
    return { ok: false, error: "Items can be chosen only for a run that a person starts, so no run was started." };
  }
  const slots = await listAgentContextSlots(input.packageName);
  const actor = await buildActorContextFromRun(input.run);
  const stored: Record<string, StartPickRef[]> = {};
  const named = slots.map((slot) => `"${slot.slotId}"`).join(", ");

  for (const pick of input.picks) {
    const slot = slots.find((candidate) => candidate.slotId === pick.slotId);
    if (!slot) {
      return {
        ok: false,
        error: `Item ${pick.artifactId} was not taken: the agent has no context slot "${pick.slotId}"${
          named ? ` (its slots: ${named})` : " (it has no context slot)"
        }.`,
      };
    }
    // Exactly what the context card would offer this person: readable and fitting.
    const candidates = await resolveCandidates({ actor, slot, projectId: input.projectId, applyMaxItems: false });
    const found = candidates.find((candidate) => candidate.artifactId === pick.artifactId);
    if (!found) {
      return {
        ok: false,
        error: `Item ${pick.artifactId} cannot be used for "${slot.slotId}": you may not read it, or the slot does not take it.`,
      };
    }
    const chosen = (stored[slot.slotId] ??= []);
    if (chosen.some((ref) => ref.artifactId === pick.artifactId)) continue;
    const max = slot.resolutionMode === "override" ? 1 : slot.maxItems;
    if (typeof max === "number" && chosen.length >= max) {
      return {
        ok: false,
        error: `Item ${pick.artifactId} is one too many: "${slot.slotId}" takes at most ${max}.`,
      };
    }
    chosen.push({
      artifactId: found.artifactId,
      representationRevisionId: found.representationRevisionId,
      semanticAssertionId: found.semanticAssertionId,
    });
  }
  return { ok: true, stored: JSON.stringify(stored) };
}
