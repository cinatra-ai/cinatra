// cinatra#7756: the items a person chose when a run was started, kept with the run.
// They are no answer: the context card opens with them ticked, and the person decides there.

type Ref = { artifactId: string; representationRevisionId: string };

/** The stored choice per slot. Nothing for a run without one, or with one that cannot be read. */
export function startChoiceBySlot(contextPicks: string | null | undefined): Map<string, Ref[]> {
  if (!contextPicks) return new Map();
  try {
    const stored = JSON.parse(contextPicks) as Record<string, unknown> | null;
    return new Map(Object.entries(stored ?? {}).filter((entry): entry is [string, Ref[]] => Array.isArray(entry[1])));
  } catch {
    return new Map();
  }
}

/**
 * The values of a context card, with the ticks a choice made at the start asks for:
 * the chosen items that the card still offers in the revision that was chosen, and no
 * other item. A slot without a choice keeps its values.
 *
 * Decided here and not in the flow, because every context card passes here, whatever
 * flow asked for it. The slot id names the choice: a choice is made for the slots of
 * the started agent, and the flow runtime refuses a flow in which an agent inside it
 * asks for a slot of the same name.
 */
export function withStartChoiceTicked(
  values: Record<string, unknown>,
  contextPicks: string | null | undefined,
): Record<string, unknown> {
  const slotId = (values.slotMeta as { slotId?: unknown } | null | undefined)?.slotId;
  const made = typeof slotId === "string" ? startChoiceBySlot(contextPicks).get(slotId) : undefined;
  if (!made) return values;
  const offered = Array.isArray(values.candidates) ? (values.candidates as Ref[]) : [];
  const selectedRefs = made.flatMap(
    (ref) =>
      offered.find(
        (item) => item.artifactId === ref.artifactId && item.representationRevisionId === ref.representationRevisionId,
      ) ?? [],
  );
  return { ...values, selectedRefs };
}
