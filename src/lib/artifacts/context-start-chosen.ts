// cinatra#7756: the items chosen at the start of a run, among what the slot
// offers now. Both context routes read it, so they agree on the slot's mode. An
// item whose offered revision is no longer the chosen one is not ticked.

type Ref = { artifactId: string; representationRevisionId: string };

export function startChosenCandidates<C extends Ref>(
  run: { contextPicks?: string | null },
  slotId: string,
  candidates: readonly C[],
): C[] {
  if (!run.contextPicks) return [];
  let chosen: unknown;
  try {
    chosen = (JSON.parse(run.contextPicks) as Record<string, unknown>)[slotId];
  } catch {
    return [];
  }
  if (!Array.isArray(chosen)) return [];
  return (chosen as Ref[]).flatMap((ref) => {
    const found = candidates.find(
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
  if (!contextPicks) return merged;
  let chosen: Record<string, unknown>;
  try {
    chosen = JSON.parse(contextPicks) as Record<string, unknown>;
  } catch {
    return merged;
  }
  for (const [slotId, refs] of Object.entries(chosen ?? {})) {
    if (!Array.isArray(refs)) continue;
    const ranks = new Map<string, number>();
    for (const ref of refs as Ref[]) ranks.set(ref.artifactId, ranks.size);
    const rest = [...(assigned.get(slotId) ?? [])].sort((a, b) => a[1] - b[1]);
    for (const [artifactId] of rest) if (!ranks.has(artifactId)) ranks.set(artifactId, ranks.size);
    merged.set(slotId, ranks);
  }
  return merged;
}
