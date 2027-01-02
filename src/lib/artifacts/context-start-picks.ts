import "server-only";

// cinatra#7756: the context items a person chose when a run is started. They are
// checked before the run exists and kept with it. The check plans the context of
// the coming run with the functions of the context card, so an item is taken
// exactly when the card will offer it: the starting person may read it, the place
// of the run may read it (the reading rule over the limits stored with the run),
// and it fits the slot.

import type { AgentRunRecord } from "@cinatra-ai/agents";
import { probeInstalledOasPathForRead } from "@cinatra-ai/agents/installed-oas-path";
import { readAgentContextSlotsFromOas } from "@cinatra-ai/extensions/agent-context-slots-reader";
import { planAllocationForGate } from "./context-allocation-gate";
import { allocationForSlot } from "./context-allocation-planner";
import { contextProjectOfRun, deriveContextPersonForRun, readInstalledOasForPackage } from "./context-route-io";

/** What the coming run will store and the context card will read. */
export type RunToStart = Pick<
  AgentRunRecord,
  "id" | "orgId" | "runBy" | "projectId" | "sourceType" | "oboCeiling" | "assignmentScopeSnapshot"
>;

/** The context slots of an agent; none for one without an installed flow. Throws when they cannot be read. */
export async function listAgentContextSlots(packageName: string) {
  if (!probeInstalledOasPathForRead(packageName).path) return [];
  const oas = await readInstalledOasForPackage(packageName);
  if (!oas) throw new Error(`the installed flow of ${packageName} cannot be read`);
  return readAgentContextSlotsFromOas(oas);
}

const refused = (error: string) => ({ ok: false as const, error: `${error} Nothing was started.` });

export async function checkStartPicks(input: {
  packageName: string;
  picks: ReadonlyArray<{ slotId: string; artifactId: string }>;
  run: RunToStart;
}): Promise<{ ok: true; stored: string } | { ok: false; error: string }> {
  const { packageName, picks, run } = input;
  const slots = await listAgentContextSlots(packageName).catch((error: unknown) => {
    console.error(`[context-start-picks] the context slots of ${packageName} cannot be read`, error);
    return null;
  });
  if (!slots) return refused("The items cannot be checked: the context slots of the agent cannot be read.");
  const named = slots.map((slot) => JSON.stringify(slot.slotId)).join(", ");

  const chosen = new Map<string, string[]>();
  for (const { slotId, artifactId } of picks) {
    const slot = slots.find((candidate) => candidate.slotId === slotId);
    if (!slot) {
      return refused(
        `Item ${artifactId} was not taken: the agent has no context slot ${JSON.stringify(slotId)}. ` +
          (named ? `Its slots: ${named}.` : "It has no context slot."),
      );
    }
    const ids = chosen.get(slotId) ?? [];
    if (ids.includes(artifactId)) continue;
    const max = slot.resolutionMode === "override" ? 1 : slot.maxItems;
    if (typeof max === "number" && ids.length >= max) {
      return refused(`Item ${artifactId} is one too many: the slot ${JSON.stringify(slotId)} takes at most ${max}.`);
    }
    chosen.set(slotId, [...ids, artifactId]);
  }
  for (const { slotId, minItems = 0 } of slots) {
    const ids = chosen.get(slotId);
    if (ids && ids.length < minItems) {
      return refused(
        `Too few items for the slot ${JSON.stringify(slotId)}: it needs at least ${minItems}, and only ${ids.join(", ")} was chosen.`,
      );
    }
  }

  const person = run.oboCeiling?.length ? await deriveContextPersonForRun(run) : null;
  if (!person) return refused("The items cannot be checked: the person or the scope of the run is not known.");

  const { allocation } = await planAllocationForGate(
    {
      actor: { ...person, oboCeiling: run.oboCeiling ?? undefined },
      // A key of its own: a plan is kept for some seconds under this id, and the
      // card has to plan against what is there when it opens.
      runId: `start-check:${run.id}`,
      trustedSlotPackageName: packageName,
      projectId: contextProjectOfRun(run),
      assignmentScope: { snapshot: run.assignmentScopeSnapshot, durableOrgId: run.orgId },
      chosenAtStart: JSON.stringify(
        Object.fromEntries([...chosen].map(([slotId, ids]) => [slotId, ids.map((artifactId) => ({ artifactId }))])),
      ),
    },
    { fresh: true },
  );

  const stored: Record<string, { artifactId: string; representationRevisionId: string; semanticAssertionId: string }[]> = {};
  for (const [slotId, ids] of chosen) {
    const offered = allocationForSlot(allocation, slotId)?.refs ?? [];
    stored[slotId] = [];
    for (const artifactId of ids) {
      const found = offered.find((ref) => ref.artifactId === artifactId);
      if (!found) {
        return refused(
          `Item ${artifactId} cannot be used for the slot ${JSON.stringify(slotId)}: ` +
            "the person or the run may not read it, the slot does not take it, or it belongs to a project this run is not in.",
        );
      }
      const { representationRevisionId, semanticAssertionId } = found;
      stored[slotId].push({ artifactId, representationRevisionId, semanticAssertionId });
    }
  }
  return { ok: true, stored: JSON.stringify(stored) };
}
