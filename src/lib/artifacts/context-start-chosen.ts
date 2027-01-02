// cinatra#7756: the items a person chose at the start of a run. They are no answer:
// the context card opens with them ticked, and the person decides there.

type Ref = { artifactId: string; representationRevisionId: string };

/** The stored choice per slot. Nothing for a run without one, or with one that cannot be read. */
function choiceBySlot(contextPicks: string | null | undefined): Map<string, Ref[]> {
  if (!contextPicks) return new Map();
  try {
    const stored = JSON.parse(contextPicks) as Record<string, unknown> | null;
    return new Map(Object.entries(stored ?? {}).filter((entry): entry is [string, Ref[]] => Array.isArray(entry[1])));
  } catch {
    return new Map();
  }
}

/**
 * The choice that counts for the slot a context step asks for. Items are chosen
 * for the slots of the agent that was started. An agent inside its flow may
 * declare a slot of the same name; no choice was made for that one.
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
 * The chosen items among what the slot offers now, or null when no choice was made
 * for the slot. One whose offered revision is no longer the chosen one is left out.
 * With a choice the card is shown, also when nothing is left of it: a slot that
 * chooses by itself would take another item in its place without a word.
 */
export function startChosenCandidates<C extends Ref>(
  contextPicks: string | null,
  slotId: string,
  offered: readonly C[],
): C[] | null {
  const made = choiceBySlot(contextPicks).get(slotId);
  if (!made) return null;
  return made.flatMap((ref) => {
    const found = offered.find(
      (candidate) =>
        candidate.artifactId === ref.artifactId &&
        candidate.representationRevisionId === ref.representationRevisionId,
    );
    return found ? [found] : [];
  });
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
  for (const [slotId, refs] of choiceBySlot(contextPicks)) {
    const ranks = new Map<string, number>();
    for (const ref of refs) if (!ranks.has(ref.artifactId)) ranks.set(ref.artifactId, ranks.size);
    const rest = [...(assigned.get(slotId) ?? [])].sort((a, b) => a[1] - b[1]);
    for (const [artifactId] of rest) if (!ranks.has(artifactId)) ranks.set(artifactId, ranks.size);
    merged.set(slotId, ranks);
  }
  return merged;
}
