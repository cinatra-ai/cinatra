"use server";

import {
  upsertChatThreadInDatabase,
  deleteChatThreadFromDatabase,
  deleteAllChatThreadsFromDatabase,
} from "@/lib/database";
import {
  requireActorContext,
  requireAuthSession,
  resolveOrgRoleForUser,
  isPlatformAdmin,
} from "@/lib/auth-session";
import { evaluateChatThreadAccess } from "@/lib/chat-thread-access";
import { loadChatThreadForActorAccess, readChatThreadOwnershipById } from "@/lib/chat-thread-store";
import {
  getAssistantThread,
  getAssistantThreadByTeamId,
  renameAssistantThread,
  setAssistantThreadPauseParticipant,
  type ThreadOwnership,
} from "@/lib/assistant-thread-store";
import { ownAssistantPackageOfChat } from "@/lib/chat-own-assistant";
import { listAssistantThreadSummariesForOwnerInOrg } from "@/lib/assistant-thread-snapshot";
import { betterAuthDb } from "@/lib/better-auth-db";
import { sql } from "drizzle-orm";
import { classifyMentions } from "./classify-mentions";
import { buildAudienceRoutingContext, type AudienceRoutingContext } from "./server-audience-resolver";
import { decideMessageRouting, type ChatOwnAssistant } from "./route-decision";
import type { ChatTurnContainer } from "./chat-client-url";
import type { MessageRoutingResult } from "./chat-routing";

// THE SIDE EXTRACTION IS GONE (cinatra#2934, lifecycle-b W5c).
//
// `extractHitlGateValuesAction` was the second, hidden model the chat page
// reached when its deterministic ladder could not read form values out of a
// typed sentence - the plan's "guesswork that read a form value out of your
// sentence, and the second, hidden model that guessed when the guessing
// failed". It is retired with the ladder itself and with the loader that
// resolved its internal `chat.hitl-prompt-drive` skill.
//
// WHAT STAYS, AND WHY: the skill PACKAGE that declares that capability lives
// in the companion extensions repository and cannot be deleted from this one.
// Nothing in this repository resolves the capability any more, so the package
// is unreferenced here; removing the package itself is a change to that
// repository.
//
// The replacement is the plan's: the screen lends its own fill and submit
// controls, and the conversation's assistant fills the form through them
// under the person's own permissions.

type ThreadSummary = {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  /** The assistant the chat belongs to: its address names it. */
  assistantPackage: string | null;
  instanceId: string | null;
};

export type TeamSummary = { id: string; name: string; orgName: string };

/**
 * The owner and the team of a stored chat that the signed-in person may use, by the
 * rule of the route that reads a chat; null for every other chat and for one that is
 * not stored, so both get the same answer. An action on a chat asks this first, and
 * its write counts only while the chat still has this owner and this team. Deleting
 * asks it for a personal chat, and has a rule of its own for the others (cinatra#7807).
 */
async function chatOfThisPerson(threadId: string): Promise<ThreadOwnership | null> {
  const session = await requireAuthSession();
  const actor = { actorUserId: session.user.id, isPlatformAdmin: isPlatformAdmin(session) };
  const chat = loadChatThreadForActorAccess({ threadId, ...actor });
  if (!chat || !evaluateChatThreadAccess({ ...chat, ...actor })) return null;
  return { ownerUserId: chat.ownerUserId, teamId: chat.teamId };
}

export async function fetchChatThreads(): Promise<ThreadSummary[]> {
  const session = await requireAuthSession();
  const activeOrgId =
    (session.session as { activeOrganizationId?: string | null } | undefined)
      ?.activeOrganizationId ?? null;

  // PR2 CUTOVER (cinatra#1037 P5.6): the flat /chat list is served from the
  // structured store, scoped in BOTH the org and owner axes (#134 audience
  // contract: the built-in assistant's list is org-scoped to the acting org).
  // Only the caller's own durable-content threads anchored to the acting org are
  // returned — team threads live in the team panel (owner axis excludes them),
  // and pre-cutover content-less shadows + ownerless legacy rows are excluded
  // (the ownerless-quarantine seam). Ordered createdAt DESC by the store op.
  // Fail-closed with an empty list when there is no active org.
  if (!activeOrgId) return [];
  const threads = await listAssistantThreadSummariesForOwnerInOrg(activeOrgId, session.user.id, 200, { forOwner: true });
  return threads.map((t) => ({
    id: t.id,
    title: t.title ?? "",
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
    assistantPackage: t.assistantPackage,
    instanceId: t.instanceId,
  }));
}

export async function fetchUserTeams(): Promise<TeamSummary[]> {
  const session = await requireAuthSession();
  // Show every team in an organization the user belongs to: direct
  // `teamMember` rows OR org-level membership. An org owner who has not
  // joined any individual team still expects to see their org's teams
  // here so they can open a team chat without first having to add
  // themselves as a teamMember.
  const rows = await betterAuthDb.execute(sql`
    SELECT DISTINCT t.id, t.name, o.name as "orgName"
    FROM public.team t
    JOIN public.organization o ON o.id = t."organizationId"
    WHERE EXISTS (
      SELECT 1 FROM public."teamMember" tm
      WHERE tm."teamId" = t.id AND tm."userId" = ${session.user.id}
    )
    OR EXISTS (
      SELECT 1 FROM public.member m
      WHERE m."organizationId" = t."organizationId" AND m."userId" = ${session.user.id}
    )
    ORDER BY "orgName", t.name
  `);
  return rows.rows as unknown as TeamSummary[];
}

export async function ensureTeamThread(teamId: string, teamName: string): Promise<string> {
  // Hardening (cinatra#1037 P5.6 PR2 CUTOVER) — verify ACTIVE-ORG team
  // membership before touching a team thread. Without this a caller could
  // probe/pre-create another tenant's team thread by id. Fail-closed: the team
  // must belong to the caller's active org AND the caller must be a member of
  // that org.
  const session = await requireAuthSession();
  const callerId = session.user.id;
  const activeOrgId =
    (session.session as { activeOrganizationId?: string | null } | undefined)
      ?.activeOrganizationId ?? null;
  if (!activeOrgId) {
    throw new Error("Forbidden: an active organization is required to open a team thread.");
  }
  const authRows = await betterAuthDb.execute(sql`
    SELECT 1
    FROM public.team t
    JOIN public.member m ON m."organizationId" = t."organizationId"
    WHERE t.id = ${teamId}
      AND t."organizationId" = ${activeOrgId}
      AND m."userId" = ${callerId}
    LIMIT 1
  `);
  if (!authRows.rows || authRows.rows.length === 0) {
    throw new Error("Forbidden: not an active-org member of this team.");
  }

  // PR2 CUTOVER (cinatra#1037 P5.6): probe the structured store for the team's
  // existing thread (existence/ownership probe — no durable-content filter, so a
  // freshly-minted empty team thread is found) instead of scanning chat_threads.
  const existing = getAssistantThreadByTeamId(teamId);
  if (existing) return existing.id;

  const { randomUUID } = await import("node:crypto");
  const now = new Date().toISOString();
  const id = randomUUID();
  const newThread = {
    id,
    title: `#${teamName}`,
    messages: [],
    createdAt: now,
    updatedAt: now,
    teamId,
  };
  upsertChatThreadInDatabase(newThread);
  return id;
}

export async function deleteChatThread(threadId: string): Promise<void> {
  const session = await requireAuthSession();
  // Whose the chat is comes from the stored row, never from the caller.
  const stored = readChatThreadOwnershipById(threadId);
  if (!stored) return; // absent: nothing to delete, and nothing said about it

  if (stored.ownerUserId) {
    // A personal chat is its person's alone, by the rule that reads and renames it
    // (cinatra#7807). Refused, it is answered like a chat that does not exist.
    const checked = await chatOfThisPerson(threadId);
    if (checked?.ownerUserId) deleteChatThreadFromDatabase(threadId, checked);
    return;
  }

  // A chat without a person: an administrator of the platform, and for the chat of a
  // team also an org_admin/org_owner of the TEAM'S OWN org. The chat of a team stores no
  // org, so the role is asked in the org of the team. A plain member may not delete it.
  let adminAllowed = isPlatformAdmin(session);
  if (!adminAllowed && stored.teamId) {
    const teamOrgRows = await betterAuthDb.execute(sql`
      SELECT "organizationId" FROM public.team WHERE id = ${stored.teamId} LIMIT 1
    `);
    const teamOrgId =
      (teamOrgRows.rows?.[0] as { organizationId?: string } | undefined)?.organizationId ?? null;
    if (teamOrgId) {
      const roleInTeamOrg = await resolveOrgRoleForUser(teamOrgId, session.user.id);
      adminAllowed = roleInTeamOrg === "org_admin" || roleInTeamOrg === "org_owner";
    }
  }
  if (!adminAllowed) {
    throw new Error("Forbidden: not authorized to delete this chat thread.");
  }
  deleteChatThreadFromDatabase(threadId, stored);
}

export async function deleteAllChatThreads(): Promise<void> {
  // Scoped to the caller's OWN 'legacy-chat' threads (cinatra#1037 P5.6 PR2
  // CUTOVER) — no longer a global cross-tenant wipe. The DB helper restricts by
  // the structured mirror's owner_user_id + origin axes, so a runtime-native
  // thread and every other user's/team's thread are untouched. Ownership scope
  // IS the permission gate here (an authenticated caller may clear only rows it
  // owns); an org-wide admin wipe is intentionally NOT this action's semantic.
  const session = await requireAuthSession();
  deleteAllChatThreadsFromDatabase(session.user.id);
}

export async function renameChatThread(threadId: string, newTitle: string): Promise<void> {
  const checked = await chatOfThisPerson(threadId);
  // The title alone is written. A rename is not conversational activity, so the chat
  // keeps its place in the activity-sorted sidebar (#283).
  if (checked) renameAssistantThread(threadId, newTitle, checked);
}

/**
 * Resolve whether — and how — a message dispatches to assistants.
 *
 * DECLARATION-DRIVEN (cinatra#1875 W2, Epic #1873 — AC#2). This is the retirement
 * site of the hardcoded `chatgpt`/`gemini` routing: the message's mention tokens
 * are CLASSIFIED against the actor's AUDIENCE-FILTERED registry (`classifyMentions`
 * over the W1 reader — a forged out-of-audience mention never classifies as an
 * assistant), then the classified assistants are PLANNED by their DECLARED
 * delivery channel (`decideMessageRouting` → `planAssistantDispatch`). An
 * assistant dispatches because it is a REGISTERED, IN-AUDIENCE assistant with a
 * DECLARED delivery — never because its handle matches a built-in table.
 *
 * Ruling (Epic #1873 plan-of-record, 2026-07-21): there is no built-in assistant
 * class and no `@chatgpt` token — the former `@chatgpt` route is GONE, so an
 * `@chatgpt` mention is now an HONEST NO-RESPONDER (delisted; it neither streams
 * nor hangs). The OpenAI assistant returns as the `@openai` connector-backed
 * package in W6. @cinatra remains the implicit host default (byte-parity).
 *
 * Routing outcomes (see `decideMessageRouting`):
 *   - a DECLARED host-runtime assistant → in-band AG-UI stream, attributed to its
 *     own principal (`hostRuntimeMention`);
 *   - a DECLARED webhook/mcp-poll assistant → persisted pending (`externalMentions`),
 *     the connector delivers out of band;
 *   - @cinatra → the host Cinatra reply;
 *   - no assistant named → the assistant of the chat, read from the stored chat
 *     (cinatra#7877): Cinatra, or the one the chat was opened with;
 *   - tagged participants (no explicit assistant mention) → broadcast;
 *   - a scoped ref that missed the registry (the canonical explicit
 *     agent-dispatch form) → the host reply streams, so the request reaches the
 *     server-side explicit-dispatch pre-router (cinatra#2820);
 *   - an @-token that is neither an assistant nor an agent ref (a delisted
 *     handle, a human tag) → honest no-responder.
 */
export async function resolveMessageRouting(
  message: string,
  threadId: string | null,
  /** Client-side hint for the thread's current active assistant handle (from React state). */
  clientActiveHandle?: string,
  /** Broadcast context: all tagged IDs + paused IDs + userId→handle map from client state. */
  broadcastContext?: {
    taggedAssistantUserIds: string[];
    pausedParticipants: string[];
    handleMap: Record<string, string>;
  },
  /** The assistant whose chat the page is in. Counts only while none is stored. */
  place?: ChatTurnContainer,
): Promise<MessageRoutingResult> {
  const session = await requireAuthSession();
  // ONE audience-scoped read: the classifier resolver, the delivery lookup, and
  // the Cinatra host principal, all built from the W1 registry reader filtered to
  // this actor's audience.
  const context = await buildAudienceRoutingContext();
  const { resolver, deliveryFor, cinatraHostId } = context;

  // Phase 1+2: lex the message and classify each token against the audience
  // registry (an out-of-audience or unknown token never classifies as assistant).
  const classified = await classifyMentions(message, resolver);

  // Pure decision: declared assistants → planner-driven dispatch; @cinatra host
  // default + broadcast preserved byte-for-byte.
  const ownAssistant = await ownAssistantOf(threadId, place ?? null, session, context);
  return { ...decideMessageRouting({ classified, deliveryFor, cinatraHostId, broadcastContext, ownAssistant }), askedBy: session.user.id };
}

/**
 * The assistant that a chat belongs to, among those that this person may use; null when it
 * is Cinatra (cinatra#7877). The chat of somebody else tells nothing here, and its turn is
 * refused. An assistant that answers through an outside service does not take Cinatra's
 * place yet.
 */
async function ownAssistantOf(
  threadId: string | null,
  place: ChatTurnContainer | null,
  session: Awaited<ReturnType<typeof requireAuthSession>>,
  { resolver, deliveryFor }: AudienceRoutingContext,
): Promise<ChatOwnAssistant | null> {
  const mayUse = threadId ? (await chatOfThisPerson(threadId)) !== null : false;
  const thread = threadId ? getAssistantThread(threadId) : null;
  if (thread && !mayUse) return null;
  const packageName = ownAssistantPackageOfChat({
    thread,
    place: place?.assistantPackage ?? null,
    actor: {
      userId: session.user.id,
      orgId: (session.session as { activeOrganizationId?: string | null } | undefined)?.activeOrganizationId ?? null,
    },
  });
  if (!packageName) return null;
  const found = await resolver.byPackageRef(packageName);
  if (!found) return { kind: "unavailable" };
  return (deliveryFor(found) ?? "host-runtime") === "host-runtime" ? { kind: "assistant", ...found } : null;
}

/**
 * Pause or resume a participant (assistantUserId or "cinatra") in a thread.
 * Optimistically called from the client; idempotent.
 */
export async function setAssistantPauseState(
  threadId: string,
  assistantId: string,
  paused: boolean,
): Promise<void> {
  // PR2 CUTOVER (cinatra#1037 P5.6): write the pause DIRECTLY to the structured
  // assistant_thread_pause_state table (atomic INSERT-or-DELETE) instead of the
  // read-chat_threads + whole-payload re-upsert (which last-writer-wins under
  // concurrency). An absent thread is an idempotent no-op. The store op
  // deliberately does not bump updated_at (#283).
  const checked = await chatOfThisPerson(threadId);
  if (checked) setAssistantThreadPauseParticipant(threadId, assistantId, paused, checked);
}
