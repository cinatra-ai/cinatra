import "server-only";

import type { ActorContext } from "@/lib/authz/actor-context";
import { readArtifactRowForActor } from "./artifact-read";
import type { ContextCandidate } from "./context-route-support";

/** Longer than any title a row shows; a stopped run's sentence repeats it. */
const NAME_MAX_CHARS = 200;

/** The item's title as this actor reads it, on one line; its id without one. */
export function contextItemName(
  actor: ActorContext,
  ref: Pick<ContextCandidate, "artifactId">,
): string {
  const row = actor.organizationId
    ? readArtifactRowForActor({ artifactId: ref.artifactId, orgId: actor.organizationId, actor })
    : null;
  const title = (row?.data as { title?: unknown } | null | undefined)?.title;
  const name = (typeof title === "string" ? title : "").replace(/[\s\p{Cc}\p{Cs}]+/gu, " ").trim();
  return Array.from(name).slice(0, NAME_MAX_CHARS).join("") || ref.artifactId;
}

/** The refs as a person sees them: each with its name. */
export function withContextItemNames(
  actor: ActorContext,
  refs: readonly ContextCandidate[],
): ContextCandidate[] {
  return refs.map((ref) => ({ ...ref, displayName: contextItemName(actor, ref) }));
}
