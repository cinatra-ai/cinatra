"use server";

import {
  upsertChatThreadInDatabase,
  deleteChatThreadFromDatabase,
  deleteAllChatThreadsFromDatabase,
} from "@/lib/database";
import {
  requireActorContext,
  requireAuthSession,
  resolveOrgRoleForSession,
  resolveOrgRoleForUser,
  isPlatformAdmin,
} from "@/lib/auth-session";
import { canDo } from "@/lib/authz/enforce";
import { evaluateChatThreadAccess } from "@/lib/chat-thread-access";
import { loadChatThreadForActorAccess, readChatThreadOwnershipById } from "@/lib/chat-thread-store";
import {
  bindThreadContainerIfUnbound,
  getAssistantThread,
  getAssistantThreadByTeamId,
  reconstructThreadPayload,
  renameAssistantThread,
  setAssistantThreadPauseParticipant,
  tellOutsideAssistants,
  listAssistantThreadSummariesForOwnerInOrg,
  type ThreadOwnership,
} from "@/lib/assistant-thread-store";
import { betterAuthDb } from "@/lib/better-auth-db";
import { resolveChatContainerForCurrentActor } from "@/lib/chat-route-resolver";
import { sql } from "drizzle-orm";
import { classifyMentions } from "./classify-mentions";
import { buildAudienceRoutingContext } from "./server-audience-resolver";
import { decideMessageRouting, withoutOutside, type RoutingBroadcastContext } from "./route-decision";
import { DEFAULT_ASSISTANT_PACKAGE } from "./chat-path-codec";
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
};

export type TeamSummary = { id: string; name: string; orgName: string };

/**
 * The owner and the team of a stored chat that the signed-in person may use, by the
 * rule of the route that reads a chat; null for every other chat and for one that is
 * not stored, so both get the same answer. An action on a chat asks this first, and
 * its write counts only while the chat still has this owner and this team. Deleting
 * has a rule of its own (cinatra#7807).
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
  return listAssistantThreadSummariesForOwnerInOrg(activeOrgId, session.user.id).map((t) => ({
    id: t.id,
    title: t.title ?? "",
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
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
  const callerId = session.user.id;
  const orgId =
    (session.session as { activeOrganizationId?: string | null } | undefined)
      ?.activeOrganizationId ?? null;

  // Permission gate (cinatra#1037 P5.6 PR2 CUTOVER) — OWNER-or-ORG-ADMIN,
  // FAIL-CLOSED. The prior form let ANY authenticated user delete ANY thread by
  // id (codex flagged this as a cross-tenant delete vuln). Ownership is read
  // from the PERSISTED row (never caller input); admin power is mapped through
  // the REAL permission catalog — `object.delete` is granted to org_admin /
  // org_owner + platform_admin, NOT to a plain member.
  const ownership = readChatThreadOwnershipById(threadId);
  if (!ownership) return; // absent → idempotent no-op (nothing to delete; no cross-tenant probe signal)

  const isOwner = !!ownership.ownerUserId && ownership.ownerUserId === callerId;
  if (!isOwner) {
    let adminAllowed = isPlatformAdmin(session);
    if (!adminAllowed && ownership.ownerUserId) {
      // Personal thread owned by ANOTHER user → an org_admin/org_owner of the
      // thread's OWN org (the structured mirror anchor). A non-null org lets the
      // kernel's cross-org guard deny a foreign-org admin; a NULL/legacy anchor
      // is fail-closed (only the owner or a platform admin can delete it).
      const threadOrgId = getAssistantThread(threadId)?.orgId ?? undefined;
      const orgRole = await resolveOrgRoleForSession(session);
      adminAllowed =
        threadOrgId !== undefined &&
        canDo(
          session,
          "object.delete",
          { resourceType: "object", resourceId: threadId, organizationId: threadOrgId },
          orgRole ? { orgRole } : {},
        );
    } else if (!adminAllowed && ownership.teamId) {
      // Team thread — the mirror org is NULL by policy, so canDo's org guard
      // cannot scope it (codex convergence). Authorize an org_admin/org_owner of
      // the TEAM'S OWN org: resolve the team's org, then the caller's role IN
      // that org. A plain member (even of the team's org) is NOT authorized to
      // delete — "owner-or-org-admin" per the ruling.
      const teamOrgRows = await betterAuthDb.execute(sql`
        SELECT "organizationId" FROM public.team WHERE id = ${ownership.teamId} LIMIT 1
      `);
      const teamOrgId =
        (teamOrgRows.rows?.[0] as { organizationId?: string } | undefined)?.organizationId ?? null;
      if (teamOrgId) {
        const roleInTeamOrg = await resolveOrgRoleForUser(teamOrgId, callerId);
        adminAllowed = roleInTeamOrg === "org_admin" || roleInTeamOrg === "org_owner";
      }
    }
    if (!adminAllowed) {
      throw new Error("Forbidden: not authorized to delete this chat thread.");
    }
  }

  deleteChatThreadFromDatabase(threadId, { orgId });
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
 *   - a DECLARED webhook/mcp-poll assistant → told here, before this returns
 *     (`externalMentions`), the connector delivers out of band;
 *   - @cinatra → the host Cinatra reply;
 *   - no assistant named → the assistant of the chat, read from the stored
 *     conversation (cinatra#7877): Cinatra, or the one the chat was opened with;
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
  /** The assistant whose chat the page is in. Counts only while the conversation is not
   *  stored with one yet. */
  place?: ChatTurnContainer,
  /** Whether the message is sent while a card waits in the conversation. */
  cardWaits = false,
  /** The message that is asked about. An outside assistant is told on the stored one. */
  messageId?: string,
): Promise<MessageRoutingResult> {
  await requireAuthSession();
  // ONE audience-scoped read: the classifier resolver, the delivery lookup, and
  // the Cinatra host principal, all built from the W1 registry reader filtered to
  // this actor's audience.
  const { resolver, deliveryFor, handleById, cinatraHostId } = await buildAudienceRoutingContext();

  // Phase 1+2: lex the message and classify each token against the audience
  // registry (an out-of-audience or unknown token never classifies as assistant).
  const classified = await classifyMentions(message, resolver);
  const conversation = await readConversation(threadId, place, handleById);

  // Pure decision: declared assistants → planner-driven dispatch; @cinatra host
  // default + broadcast preserved byte-for-byte.
  const routing = decideMessageRouting({
    classified,
    deliveryFor,
    cinatraHostId,
    broadcastContext: conversation.broadcastContext,
    ownAssistant: conversation.ownPackage ? await resolver.byPackageRef(conversation.ownPackage) : null,
    cardWaits,
  });
  const outside = routing.externalMentions ?? [];
  if (outside.length === 0) return routing;
  const { hostRuntimeMention: host } = routing;
  // The outside assistants are told on the stored message, and only here: whatever the page
  // does next, they can read it. A message that is not stored tells nobody.
  const told =
    conversation.chat &&
    messageId &&
    tellOutsideAssistants({
      ...conversation.chat,
      messageId,
      question: message,
      assistantUserIds: outside.map((m) => m.assistantUserId),
      mentions: host ? [...outside, host] : outside,
    });
  return told ? routing : withoutOutside(routing, cinatraHostId);
}

/**
 * Whether an outside assistant has answered a message. The page asks at the end of its
 * wait, because it may not have read that answer yet: then Cinatra does not answer too.
 */
export async function wasAnsweredOutside(threadId: string, messageId: string): Promise<boolean> {
  if (!(await chatOfThisPerson(threadId))) return false;
  const { messages } = (reconstructThreadPayload(threadId) ?? {}) as { messages?: Record<string, unknown>[] };
  const marks = messages?.find((m) => m.id === messageId)?.mentionState;
  return Object.values(marks ?? {}).includes("handled");
}

/**
 * What decides who answers in a conversation: who takes part, who is paused, and the
 * package of the assistant it belongs to, null for Cinatra (cinatra#7877). All of it is
 * read here from the stored conversation. The place that the page says counts only while
 * no assistant is stored, and it is stored here first, by the rule of the turn: a first
 * message can be answered from outside, and then no turn comes that would store it. A
 * conversation of somebody else counts as one that is not stored; the turn refuses it.
 */
async function readConversation(
  threadId: string | null,
  place: ChatTurnContainer | undefined,
  handleById: ReadonlyMap<string, string>,
): Promise<{
  broadcastContext: RoutingBroadcastContext;
  ownPackage: string | null;
  /** The stored conversation and whose it is; null when there is none for this person. */
  chat: ({ threadId: string } & ThreadOwnership) | null;
}> {
  const session = await requireAuthSession();
  const checked = threadId ? await chatOfThisPerson(threadId) : null;
  const thread = threadId && checked ? getAssistantThread(threadId) : null;
  const actor = {
    userId: session.user.id,
    orgId:
      (session.session as { activeOrganizationId?: string | null } | undefined)
        ?.activeOrganizationId ?? null,
  };
  let home = thread?.assistantPackage ?? null;
  // The chat of a team is a chat of Cinatra.
  if (thread?.teamId) home = null;
  else if (!home && place) {
    const named = await resolveChatContainerForCurrentActor(place);
    if (named.ok && thread) {
      bindThreadContainerIfUnbound(thread.id, named.container, actor);
      home = getAssistantThread(thread.id)?.assistantPackage ?? null;
    } else if (named.ok) {
      home = named.container.assistantPackage;
    }
  }
  const stored = thread ? reconstructThreadPayload(thread.id) : null;
  const idsOf = (list: unknown) => (Array.isArray(list) ? (list as string[]) : []);
  const taggedAssistantUserIds = idsOf(stored?.taggedAssistantUserIds);
  return {
    broadcastContext: {
      taggedAssistantUserIds,
      pausedParticipants: idsOf(stored?.pausedParticipants),
      // Who takes part comes from a save of the page: only the assistants that this person
      // may see have a handle here, and one without a handle is not told.
      handleMap: Object.fromEntries(handleById),
    },
    chat: thread && checked ? { threadId: thread.id, ...checked } : null,
    ownPackage: home?.toLowerCase() === DEFAULT_ASSISTANT_PACKAGE.toLowerCase() ? null : home,
  };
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
