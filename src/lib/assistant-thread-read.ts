import "server-only";

import { reconstructThreadPayload, type CheckedThreadOwnership } from "@/lib/assistant-thread-store";
import { loadChatThreadForActorAccess } from "@/lib/chat-thread-store";
import { evaluateChatThreadAccess } from "@/lib/chat-thread-access";

// ---------------------------------------------------------------------------
// THE THREAD READ, ONE FUNCTION FOR EVERY CALLER (cinatra#4453).
//
// The thread read route (`GET /api/assistants/threads/[threadId]`, through
// `assistant-thread-http.ts`) and the /chat route's server render, which names
// the thread in the breadcrumb, both read a thread through this function. A
// thread's title is a disclosure, so the render may name a thread only where the
// read route would return it; one function is how the two cannot drift.
//
// THE RULE, in order:
//   1. ACCESS: `admitActorToThread`, the shared owner / team / admin /
//      legacy-ownerless matrix (`evaluateChatThreadAccess`) over the row's
//      access axes. The chat's server actions ask the same table.
//   2. DURABLE CONTENT (the PR2 cutover, cinatra#1037 P5.6): the payload is
//      reconstructed from the structured store. A thread with no durable turn
//      content (a content-less mirror shadow minted before PR1 EXPAND, or an
//      empty thread) reconstructs to null and is treated as NOT FOUND, matching
//      the list-path exclusion. The snapshot that is read must still have the
//      owner and the team of step 1.
//
// A refusal, a missing row and a thread with no durable content all answer
// `null`, so a caller cannot tell them apart and a thread's existence is never
// disclosed across tenants.
// ---------------------------------------------------------------------------
type ThreadActor = {
  threadId: string;
  actorUserId: string;
  isPlatformAdmin: boolean;
};

/** The owner and the team the person was admitted for, or null when refused or missing. */
export function admitActorToThread(input: ThreadActor): CheckedThreadOwnership | null {
  const { threadId, actorUserId, isPlatformAdmin: admin } = input;
  const info = loadChatThreadForActorAccess({ threadId, actorUserId, isPlatformAdmin: admin });
  if (!info) return null;
  const allowed = evaluateChatThreadAccess({
    ownerUserId: info.ownerUserId,
    teamId: info.teamId,
    actorUserId,
    isPlatformAdmin: admin,
    isActorTeamMember: info.isActorTeamMember,
  });
  return allowed ? { ownerUserId: info.ownerUserId, teamId: info.teamId } : null;
}

export function readAssistantThreadPayloadForActor(
  input: ThreadActor,
): Record<string, unknown> | null {
  const checked = admitActorToThread(input);
  return checked && reconstructThreadPayload(input.threadId, checked);
}
