// cinatra#7756: what a choice made at the start of a run changes in the plan of its
// context slots and in the mode of a slot. The ticks of the card are set where core
// makes the card's values (withStartChoiceTicked in @cinatra-ai/agents/orchestrator-gate-predicate).
import { startChoiceBySlot } from "@cinatra-ai/agents/orchestrator-gate-predicate";

/**
 * The choice that counts for the slot a context step asks for. Items are chosen
 * for the slots of the agent that was started, not for those of an agent inside
 * its flow.
 */
export function startChoiceFor(ctx: {
  run: { contextPicks?: string | null };
  trustedPackageName: string;
  trustedSlotPackageName: string;
  verifiedSlots: unknown[] | null;
}): string | null {
  const ownSlot = ctx.verifiedSlots === null && ctx.trustedSlotPackageName === ctx.trustedPackageName;
  return ownSlot ? (ctx.run.contextPicks ?? null) : null;
}

/**
 * Whether a choice was made for the slot. Then the card is shown, also when the slot
 * offers none of the chosen items any more: a slot that chooses by itself would take
 * another item in their place without a word.
 */
export function hasStartChoice(contextPicks: string | null, slotId: string): boolean {
  return startChoiceBySlot(contextPicks).has(slotId);
}

/**
 * The ranks the allocation plans with: what was chosen at the start stands ahead
 * of what is assigned to the agent, so that a slot's maximum keeps the choice.
 */
export function withStartChoice(
  assigned: ReadonlyMap<string, ReadonlyMap<string, number>>,
  contextPicks: string | null | undefined,
): Map<string, ReadonlyMap<string, number>> {
  const merged = new Map(assigned);
  for (const [slotId, refs] of startChoiceBySlot(contextPicks)) {
    const ranks = new Map<string, number>();
    for (const ref of refs) if (!ranks.has(ref.artifactId)) ranks.set(ref.artifactId, ranks.size);
    const rest = [...(assigned.get(slotId) ?? [])].sort((a, b) => a[1] - b[1]);
    for (const [artifactId] of rest) if (!ranks.has(artifactId)) ranks.set(artifactId, ranks.size);
    merged.set(slotId, ranks);
  }
  return merged;
}
