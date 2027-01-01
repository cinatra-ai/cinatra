import "server-only";

import { upsertChatThreadInDatabase } from "@/lib/database";
import {
  buildThreadHomeQuery,
  classifyThreadContainerBind,
  reconstructThreadPayload,
  getAssistantThread,
  type ThreadContainer,
} from "@/lib/assistant-thread-store";
import {
  listAssistantThreadSummariesForAdmin,
  listAssistantThreadSummariesForOwnerInOrg,
} from "@/lib/assistant-thread-snapshot";
import { resolveChatContainerForCurrentActor } from "@/lib/chat-route-resolver";
import {
  isActorTeamMemberForChat,
  readChatThreadOwnershipById,
} from "@/lib/chat-thread-store";
import {
  readNamedAssistantsForActor,
} from "@/lib/assistant-registry-reader";
import { readAssistantThreadPayloadForActor } from "@/lib/assistant-thread-read";
import { evaluateChatThreadAccess } from "@/lib/chat-thread-access";
import {
  getAuthSession,
  isPlatformAdmin,
  resolveActorGrantsForUserInOrg,
} from "@/lib/auth-session";
// The project gate the conversation's creation-time scope freeze needs
// (cinatra#2815 S3, epic #2812). `readProjectById` answers the tenancy half
// (does this project belong to the acting organization) and
// `assertProjectReadAccess` the readability half, which is the very check an
// agent-run surface applies to a supplied project.
import { readProjectById } from "@/lib/projects-store-dao";
import { assertProjectReadAccess } from "@/lib/sealed-room";
import type { ProjectGrant } from "@/lib/authz/actor-context";

// ---------------------------------------------------------------------------
// First-class structured-thread persistence handlers on the ASSISTANTS surface
// (cinatra#1218, epic #1216 S2 — predecessor 1 of the bespoke-wire delete
// stage). These back GET/POST /api/assistants/threads and
// GET /api/assistants/threads/[threadId].
//
// WHY A NEW SURFACE, LEGACY LEFT INTACT. The AG-UI /chat client still persists
// every thread through the LEGACY /api/chat/{save,threads,thread/:id}
// subroutes, which are delete targets. Those cannot be removed while the kept
// AG-UI path calls them, so this module reproduces their authz/session
// semantics VERBATIM on the assistants surface; the client migrates onto these
// handlers and the legacy subroutes are then deletable (a later stage — they
// stay in place, untouched, until then). The authorization primitives are the
// SAME lib helpers the legacy routes import, so the ownership/tenant matrix is
// byte-identical (personal → owner; team → member-of-owning-org-or-admin;
// legacy unowned → public; missing/denied read → 404, existence not disclosed
// across tenants).
// ---------------------------------------------------------------------------

/**
 * THE PROJECT A CONVERSATION IS CREATED IN IS CHECKED HERE (cinatra#2815 S3).
 *
 * The mirror freezes the conversation's assignment scopes as it creates the
 * row, and the project it freezes is the one this request named. The column is
 * written once and no later turn can correct it, so an unchecked project is a
 * permanent grant: a person naming a project of another tenant would receive
 * that project's assigned skills in every turn of that conversation.
 *
 * TWO HALVES, BOTH REQUIRED, and they are the pair an agent-run surface
 * applies to a supplied project:
 *
 *   · TENANCY. The project row must belong to the acting organization. A
 *     platform administrator does NOT bypass this half: standing lets somebody
 *     read across projects, it does not make another tenant's project coherent
 *     with the organization this conversation is anchored in.
 *   · READABILITY. `assertProjectReadAccess` demands a read grant and lets a
 *     platform administrator through, exactly as it does on every other
 *     project-scoped surface. An unresolved grant axis fails closed there.
 *
 * ONE REFUSAL FOR BOTH, and it is the sealed-room answer: a project the caller
 * cannot reach must not be disclosed to exist, so "belongs to another tenant",
 * "no grant" and "no such row" are indistinguishable. REFUSED, never silently
 * dropped: a save that quietly discarded the project would look accepted and
 * leave the person with a conversation that is not in the project they named.
 */
export async function refuseUnreachableThreadProject(input: {
  projectId: string | null;
  orgId: string | null;
  projectGrants: ProjectGrant[];
  isAdmin: boolean;
}): Promise<Response | null> {
  if (!input.projectId) return null;
  const refusal = Response.json({ error: "Project not found" }, { status: 404 });
  if (!input.orgId) return refusal;
  const project = await readProjectById(input.projectId);
  if (!project || project.organizationId !== input.orgId) return refusal;
  try {
    assertProjectReadAccess(
      {
        projectGrants: input.projectGrants,
        ...(input.isAdmin ? { platformRole: "platform_admin" as const } : {}),
      },
      input.projectId,
    );
  } catch {
    return refusal;
  }
  return null;
}

type ThreadSummary = {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  /** The assistant the chat belongs to: its address names it. */
  assistantPackage: string | null;
  instanceId: string | null;
};

type Caller = Parameters<typeof readNamedAssistantsForActor>[0];
type SaveOptions = NonNullable<Parameters<typeof upsertChatThreadInDatabase>[1]>;
type SavedMessage = { role?: unknown; content?: unknown; mentions?: unknown; mentionState?: unknown; askedBy?: unknown };

/** Whom a user message names (`Mention`). */
function namedIn(message: SavedMessage | null): string[] {
  if (message?.role !== "user" || !Array.isArray(message.mentions)) return [];
  return message.mentions.map((mention) => mention?.assistantUserId).filter((id) => typeof id === "string" && id !== "");
}

/**
 * What a save says about assistants, as the server lets it stand (cinatra#7877).
 *
 * THE MARKS. A save brings names and no marks. A message with a text waits for each assistant that it
 * names, that this caller may see, and that is told by webhook or by poll; the upsert keeps
 * a mark that is stored already. A copy that says "handled" was read after the answer: it
 * does not ask again, and it settles a mark that waits, as before, whoever saves it and also
 * when the copy lacks the name.
 *
 * WHO ASKS. `askedBy` says for each name whose save brought it, and only a save of that
 * person makes the message wait for that assistant: in a chat of several people nobody else's
 * rights count. The server writes it; what is stored first stays (the upsert). When a copy
 * brings back a message that is gone, only the names that this caller brought keep it.
 * The page writes it with the names of a message. A name without it, sent or stored, never
 * waits.
 *
 * WHO TAKES PART is told later messages. A save adds those that this caller may see and
 * passes on no other one. Those that are stored stay, by the upsert.
 *
 * When it cannot be read whom the caller may see, or that has changed when the save is
 * written (`stands`), nobody is asked or added and the chat is still saved: the next save brings the
 * names again.
 *
 * It is awaited BEFORE a save reads the stored chat: between that read and the write
 * nothing is awaited, so what others did to the chat meanwhile is what the save goes by.
 */
async function namedAssistants(
  thread: Record<string, unknown>,
  caller: Caller,
): Promise<{ said: Record<string, unknown>; stands?: SaveOptions["stands"] }> {
  const messages: (SavedMessage | null)[] = Array.isArray(thread.messages) ? thread.messages : [];
  const tagged: unknown[] | null = Array.isArray(thread.taggedAssistantUserIds) ? thread.taggedAssistantUserIds : null;
  const visible = new Set<unknown>();
  const outside = new Set<string>();
  const named = new Set<unknown>([...messages.flatMap(namedIn), ...(tagged ?? [])]);
  let stands: SaveOptions["stands"];
  if (named.size > 0) {
    try {
      const seen = await readNamedAssistantsForActor(caller, named);
      for (const { assistantUserId, delivery } of seen.assistants) {
        if (!assistantUserId) continue;
        visible.add(assistantUserId);
        if (delivery === "webhook" || delivery === "mcp-poll") outside.add(assistantUserId);
      }
      stands = seen.stands;
    } catch (error) {
      console.error("[assistant-threads] the assistants of the caller could not be read:", error);
    }
  }
  const marked = messages.map((message) => {
    if (typeof message !== "object" || message === null) return message;
    const names = namedIn(message);
    const asked = message.askedBy as Record<string, unknown> | null | undefined;
    const brought = names.filter((id) => asked?.[id] === caller.userId);
    const says = typeof message.content === "string" && message.content !== "";
    const waits = brought.filter((id) => says && outside.has(id)).map((id) => [id, "pending"]);
    const copy = message.mentionState;
    const read = message.role === "user" && typeof copy === "object" && copy !== null && !Array.isArray(copy) ? Object.entries(copy) : [];
    const answered = read.filter(([, state]) => state === "handled");
    const marks = [...waits, ...answered];
    return {
      ...message,
      mentionState: marks.length > 0 ? Object.fromEntries(marks) : undefined,
      askedBy: brought.length > 0 ? Object.fromEntries(brought.map((id) => [id, caller.userId])) : undefined,
    };
  });
  const said = {
    ...(Array.isArray(thread.messages) ? { messages: marked } : {}),
    ...(tagged ? { taggedAssistantUserIds: tagged.filter((id) => visible.has(id)) } : {}),
  };
  return { said, stands };
}

/**
 * The home of a chat that has none yet: the assistant whose chat the save says it is in,
 * looked up for this person as the turn does it (cinatra#7877). A turn gives a chat its
 * home too, but a first message can be answered from outside, and then no turn comes.
 * Null when the save says nothing, the chat has a home or gets none, or the person may not use that
 * assistant: the chat is saved without one then. A lookup that fails says none of this, so
 * the save fails with it, before anything is stored, and the page can send it again.
 */
async function homeForNewChat(
  body: { id: string } & Record<string, unknown>,
  actor: { userId: string; orgId: string | null },
): Promise<ThreadContainer | null> {
  const place = body.chatContainer as { assistantPackage?: unknown; instanceId?: unknown } | null | undefined;
  if (typeof place?.assistantPackage !== "string") return null;
  const asserted = {
    assistantPackage: place.assistantPackage,
    instanceId: typeof place.instanceId === "string" ? place.instanceId : null,
  };
  // A chat that has its home, or never gets one, as the chat of a team: nothing to look up.
  const thread = getAssistantThread(body.id);
  if (thread ? classifyThreadContainerBind(thread, asserted, actor) !== "bindable" : teamOfNewChat(body, actor.userId)) return null;
  const home = await resolveChatContainerForCurrentActor(asserted);
  // The check of a site says "no" also when it could not read the access.
  if (!home.ok && home.code === "unauthorized-instance") throw new Error("The access to the site of the chat could not be confirmed.");
  return home.ok ? home.container : null;
}

/** The team that a new chat belongs to: the one it names, when the person is a member of
 *  that team's organization. Else it is the person's own. */
function teamOfNewChat(body: Record<string, unknown>, userId: string): string | null {
  return typeof body.teamId === "string" && body.teamId && isActorTeamMemberForChat(body.teamId, userId) ? body.teamId : null;
}

/** POST /api/assistants/threads — upsert (save) a chat thread.
 *
 * Ownership axes are derived from the EXISTING persisted row (never from the
 * request body) so a caller can never spoof `ownerUserId`/`teamId` to overwrite
 * or hijack another user's thread. Mirrors the deleted legacy POST
 * /api/chat/save exactly. */
export async function handleSaveAssistantThread(request: Request): Promise<Response> {
  const session = await getAuthSession();
  if (!session) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  const body = (await request.json()) as { id: string } & Record<string, unknown>;
  if (!body?.id || typeof body.id !== "string") {
    return Response.json({ error: "Missing thread id" }, { status: 400 });
  }

  const callerId = session.user.id;
  const isAdmin = isPlatformAdmin(session);
  const orgId = session.session?.activeOrganizationId ?? null;

  // ONE membership read, for TWO answers this save owes (cinatra#2815 S3): the
  // read grants that decide whether the body's project is reachable, and the
  // caller's teams, which the mirror freezes when it creates the conversation.
  // It is the same resolution lineage the first turn's freeze reads, under the
  // same active organization, so a conversation created by a save and one
  // created by a turn cannot disagree about the scopes their creator granted.
  const { projectGrants, teamIds } = orgId
    ? await resolveActorGrantsForUserInOrg(callerId, orgId)
    : { projectGrants: [] as ProjectGrant[], teamIds: [] as string[] };

  // The body's project, checked before anything is written. A project this
  // caller cannot reach is REFUSED below rather than frozen or dropped.
  const projectRefusal = await refuseUnreachableThreadProject({
    projectId: typeof body.projectId === "string" ? body.projectId.trim() || null : null,
    orgId,
    projectGrants,
    isAdmin,
  });
  const { said, stands } = await namedAssistants(body, { userId: callerId, activeOrgId: orgId, isPlatformAdmin: isAdmin });
  const place = await homeForNewChat(body, { userId: callerId, orgId });
  const home = place && buildThreadHomeQuery(body.id, place, { userId: callerId, orgId });

  // Authorization derives from the existing row, never the body. All that is awaited
  // is awaited above (`namedAssistants`).
  const existing = readChatThreadOwnershipById(body.id);

  let ownerUserId: string | null;
  let teamId: string | null;

  if (existing) {
    // Who may not read a thread is refused the save here, by the read's own rule
    // (cinatra#7807).
    const mayUse = evaluateChatThreadAccess({
      ...existing,
      actorUserId: callerId,
      isPlatformAdmin: isAdmin,
      isActorTeamMember:
        !existing.ownerUserId && !!existing.teamId && isActorTeamMemberForChat(existing.teamId, callerId),
    });
    if (!mayUse) {
      return Response.json({ error: "Forbidden" }, { status: 403 });
    }
    if (existing.ownerUserId) {
      ownerUserId = existing.ownerUserId;
      teamId = existing.teamId;
    } else if (existing.teamId) {
      // Team ownership is preserved (never made personal).
      ownerUserId = null;
      teamId = existing.teamId;
    } else {
      // Legacy unowned thread — stays unowned (public); a body owner is dropped.
      ownerUserId = null;
      teamId = null;
    }
  } else {
    // Create — the authenticated caller owns the new thread. A body-supplied
    // teamId is honored only when the caller is a member of that team's org.
    teamId = teamOfNewChat(body, callerId);
    ownerUserId = teamId ? null : callerId;
  }

  if (projectRefusal) return projectRefusal;

  // Persist with server-derived ownership axes overriding the body — any
  // client-supplied ownerUserId/teamId is dropped first so it can never spoof.
  const thread: { id: string } & Record<string, unknown> = { ...body, id: body.id };
  delete thread.ownerUserId;
  delete thread.teamId;
  delete thread.chatContainer;
  if (ownerUserId) thread.ownerUserId = ownerUserId;
  if (teamId) thread.teamId = teamId;

  // assistantMirrorOrgId anchors the structured assistant_threads mirror row
  // (cinatra#1037 P2b) to the caller's auth-derived org — distinct from the
  // pin-sync orgId. Team-owned threads mirror with a NULL org regardless (the
  // team→org anchoring decision is flagged on #1218, set-once/repairable).
  // `actorUserId` is the SESSION's user, never the body — the truncation
  // tombstone authorizes against it and would hand back its whole self-harm
  // boundary to a spoofable field. On a team or legacy-unowned thread this
  // caller is one writer among several, and the tombstone refuses itself there.
  upsertChatThreadInDatabase({ ...thread, ...said }, {
    orgId,
    assistantMirrorOrgId: orgId,
    actorUserId: callerId,
    // The creator's teams for the creation-time scope freeze. Read above from
    // this caller's own membership, never from the body.
    creatorTeamIds: teamIds,
    ...(stands ? { stands } : {}),
    // The chat and its assistant are stored together, or not at all (cinatra#7877).
    ...(home ? { home } : {}),
  });
  return Response.json({ ok: true });
}

/**
 * POST /api/assistants/threads — the SAME upsert, for a WIDGET principal
 * (cinatra#2683, epic #2564 S8f item 1, WRITE HALF).
 *
 * WHY IT EXISTS. The read half restored a widget's transcript after a reload —
 * and restored nothing, because nothing had ever been written. A widget turn
 * streams, renders, and then the frame reloads and the conversation is gone: the
 * turn's own durable rows are the RUN's rows (`run_id` set), and the payload
 * reconstruction reads only the legacy-mirror rows (`id LIKE 'legacy:%' AND
 * run_id IS NULL`) that this upsert writes. `/chat` writes them on every turn
 * through its cookie-bound writer; the widget could not, because the embed frame
 * is same-origin to the Cinatra app and a cookie request from it is answered as
 * whoever else is signed in on that browser. So the reader's own conversation was
 * the last thing the widget could show but not keep.
 *
 * ONE PAYLOAD CONTRACT, ONE PERSISTENCE CALL. The body is the same object
 * `/chat` posts and the persistence is the same `upsertChatThreadInDatabase` with
 * the same mirror anchoring, so the rows this produces are the rows the
 * reconstruction already knows how to assemble. Nothing about the read changed to
 * accommodate the writer — which is the point: the read is proven, and this makes
 * it have something to answer with.
 *
 * WHAT IS NARROWER THAN THE FIRST-PARTY WRITER, and deliberately:
 *
 *   · PLATFORM STANDING IS FLOORED. There is no admin branch at all. A platform
 *     admin writing through a widget writes as a member — the same floor every
 *     other widget path imposes, and the floor can only narrow.
 *   · THE TOKEN'S ORG IS A HARD WALL, and it is EXTRA. A `cwu_` is minted for ONE
 *     org and cannot leave it, so a thread anchored in another org is refused
 *     even when its owner is this very person. Mirrors the read exactly.
 *   · ONLY THE CALLER'S OWN PERSONAL THREAD. A team-owned thread mirrors with a
 *     NULL org anchor by policy and is therefore not READABLE through a widget;
 *     it is not writable either. A legacy UNOWNED thread is public to read, so
 *     letting a widget append to one would let a site-embedded surface put text
 *     into a conversation anybody can read. Both are refused rather than
 *     inherited — the narrowing direction, stated rather than discovered.
 *   · IT CANNOT CREATE A THREAD (codex round 0, MEDIUM 2). An id with no row is
 *     refused, exactly like an id with somebody else's row — which is what makes
 *     the refusals INDISTINGUISHABLE. The first draft created on an absent row,
 *     and that made the endpoint a clean existence oracle: POST a guessed id,
 *     read 404 for "taken by someone else" and 200 for "free, and now yours".
 *     Nothing is lost by refusing, because the TURN already created the row —
 *     `streamAgUiChatTurn` binds the structured row before the first token, with
 *     this same principal and this same org — so by the time there is a
 *     transcript to keep, there is a row to keep it on. A conversation is
 *     started by talking, never by saving.
 *   · THE BODY IS AN ALLOW-LIST, not a strip-list (codex round 0, LOW). Only the
 *     six transcript fields are forwarded. A deny-list left every OTHER
 *     server-decided column the mirror reads — `projectId`, `contextId`,
 *     `instanceId`, `assistantPackage`, `titleSlug` — writable from a public
 *     website, and each new column would have silently joined them.
 *   · A REFUSAL IS A 404, not a 403. The first-party writer answers 403 because
 *     its caller already proved they hold a session in this tenant. This caller
 *     did not, so distinguishing "exists but not yours" from "does not exist"
 *     would make the endpoint an oracle for other people's thread ids — exactly
 *     what the widget READ refuses to be. One answer for every refusal.
 *
 * NO AMBIENT FALLBACK: the route decides the branch from the presented
 * credential, and a failed consume 401s at the door rather than dropping to a
 * cookie. This function never reads a session at all — it cannot, there is no
 * `getAuthSession()` in it, which is the property the guard test pins.
 *
 * THE RESIDUALS, STATED.
 *
 *   · THE READ AND THE WRITE ARE TWO ROUND TRIPS (codex round 0, HIGH; round 1
 *     confirmed it as narrowed rather than closed). What the gap can still carry
 *     is ONE case and it is remote: the row this caller owns is DELETED and a
 *     different principal recreates the same thread id in the window between
 *     them. It cannot carry the case codex first constructed — a row appearing
 *     where there was none — because an absent row is refused rather than
 *     created, and it cannot carry an ownership change, because `owner_user_id`
 *     and the mirror's `org_id` anchor are SET-ONCE on an existing row. Closing
 *     it properly means one atomic authorize-and-write, which is a change to the
 *     SHARED upsert both surfaces use; it is not smuggled in behind a widget.
 *   · A TURN THAT NEVER REACHED THE SERVER LEAVES NOTHING TO KEEP (codex round
 *     1). The row is bound by the turn, so a turn that failed before it was
 *     accepted — no provider, an unreachable app, an immediate abort — has no
 *     row, and this refuses the save with the same 404. On screen the reader
 *     still sees their message and the error; after a reload, neither is there.
 *     That is the honest reading of "a conversation is started by talking": if
 *     the talking never arrived, there is no conversation to restore. It is
 *     stated rather than papered over with a create path, because the create
 *     path is exactly what made this endpoint an existence oracle.
 */
export async function handleSaveAssistantThreadForWidget(
  request: Request,
  principal: { userId: string; orgId: string },
): Promise<Response> {
  if (!principal.userId || !principal.orgId) {
    return Response.json({ error: "Not found" }, { status: 404 });
  }

  let body: ({ id?: unknown } & Record<string, unknown>) | null = null;
  try {
    body = (await request.json()) as { id?: unknown } & Record<string, unknown>;
  } catch {
    return Response.json({ error: "Missing thread id" }, { status: 400 });
  }
  const threadId = typeof body?.id === "string" ? body.id : "";
  if (!threadId) {
    return Response.json({ error: "Missing thread id" }, { status: 400 });
  }

  // Awaited before the row is read (`namedAssistants`). A widget adds nobody to a chat.
  const { said, stands } = await namedAssistants(
    { messages: body?.messages },
    { userId: principal.userId, activeOrgId: principal.orgId, isPlatformAdmin: false },
  );

  // The EXISTING row decides, never the body — the same order the first-party
  // writer and the read path use, so a caller can never write a thread they
  // could not read. ALL FOUR refusals below answer identically.
  const anchored = getAssistantThread(threadId);
  const writable =
    anchored !== null &&
    // The org wall: a `cwu_` is minted for ONE org and cannot leave it.
    anchored.orgId === principal.orgId &&
    // Personal AND this caller's. An ownerless row is the legacy-unowned shape
    // (public to read); a row carrying a team is team-owned even when an owner
    // axis is also set, and neither is a widget's to write.
    anchored.teamId === null &&
    anchored.ownerUserId === principal.userId;
  if (!writable) {
    return Response.json({ error: "Not found" }, { status: 404 });
  }

  // OMISSION IS A MUTATION HERE, so the fields this caller does not own are
  // CARRIED FORWARD rather than left out (codex round 1). The mirror upsert
  // writes `scalars` WHOLESALE from the payload (but for the tagged assistants, which it
  // keeps itself), so a body that simply omitted them would erase the thread's `/chat`
  // render state (the Slack mode) on every widget turn. The project is stated as it is stored;
  // the upsert keeps it for a payload that names none. The values come from the
  // PERSISTED row, never from the request: the caller cannot set them and
  // cannot clear them.
  const persisted = reconstructThreadPayload(threadId);
  const carried: Record<string, unknown> = {};
  if (anchored.projectId) carried.projectId = anchored.projectId;
  if (typeof persisted?.slackMode === "boolean") carried.slackMode = persisted.slackMode;

  // THE ALLOW-LIST. Everything the mirror reads and this caller does not decide
  // is simply not carried: ownership, org anchoring and container scope are the
  // server's, and a field that is never forwarded cannot be spoofed by a body
  // that names it.
  const thread: { id: string } & Record<string, unknown> = {
    ...carried,
    id: threadId,
    ownerUserId: principal.userId,
    ...(typeof body.title === "string" ? { title: body.title } : {}),
    ...said,
    ...(typeof body.createdAt === "string" ? { createdAt: body.createdAt } : {}),
    ...(typeof body.updatedAt === "string" ? { updatedAt: body.updatedAt } : {}),
    ...(typeof body.activeAssistantHandle === "string"
      ? { activeAssistantHandle: body.activeAssistantHandle }
      : {}),
    // THE TRUNCATION INTENT (cinatra#2823 S9j). Forwarded, because this surface
    // really does truncate: the shared column's `onEditAndResend` rewrites a
    // message and drops every successor, and the save that follows carries the
    // truncated transcript. Without the assertion the reconcile DELETE takes the
    // removed turns' mirror rows while their run-bound rows — minted when each
    // run started — survive, and the reload folds them back in above the edited
    // prompt. A widget reader's edit would come undone on every reload.
    //
    // ADDING IT TO THE ALLOW-LIST IS SAFE BECAUSE THE TOMBSTONE AUTHORIZES
    // ITSELF, and this route cannot widen that. The statement reaches a
    // run-bound row only on a thread the acting writer PERSONALLY OWNS
    // (`buildSupersedeRunBoundTurnsQuery`), checked against the thread row
    // inside the write's own transaction — and the `writable` gate above has
    // ALREADY proved exactly that for this principal, so the predicate re-states
    // what was authorized rather than trusting this body. What the body decides
    // is only WHICH of the caller's own turns to drop, which is the one thing
    // the caller is entitled to decide about their own thread.
    //
    // SHAPE-VALIDATED HERE, not just downstream. `extractRemovedMessageIdsFromThread`
    // is defensive and would drop the garbage anyway; validating at the edge
    // keeps a public-website body from reaching the mirror builder as a shape it
    // has to be defensive ABOUT. A non-array is no assertion at all, so it is
    // omitted rather than passed through empty.
    ...(Array.isArray(body.removedMessageIds)
      ? {
          removedMessageIds: body.removedMessageIds.filter(
            (id): id is string => typeof id === "string" && id.length > 0,
          ),
        }
      : {}),
    // ...and the STREAMING half of the same intent: the run ids of turns this
    // reader removed while they were still streaming, or after they ended
    // without their reveal ever landing in a saved transcript. Those turns have
    // no mirror row for the tombstone to read an identity out of, so the run id
    // is the only identity they carry on both sides. Allow-listed and
    // shape-validated on exactly the same terms — the tombstone still authorizes
    // itself against the thread's ownership, which the `writable` gate above has
    // already proved for this principal.
    ...(Array.isArray(body.removedRunIds)
      ? {
          removedRunIds: body.removedRunIds.filter(
            (runId): runId is string => typeof runId === "string" && runId.length > 0,
          ),
        }
      : {}),
  };

  // BOTH orgs are the TOKEN's org: the pin-sync scope and the structured
  // mirror's set-once anchor. The anchor already equals this value (the check
  // above proved it), so this states the invariant rather than moving anything.
  upsertChatThreadInDatabase(thread, {
    orgId: principal.orgId,
    assistantMirrorOrgId: principal.orgId,
    // The token-verified widget principal. The write already proved this thread
    // is personally owned BY that principal (the `writable` check above), so the
    // tombstone's own ownership predicate simply re-states what was authorized.
    actorUserId: principal.userId,
    ...(stands ? { stands } : {}),
  });
  return Response.json({ ok: true });
}

/** GET /api/assistants/threads — the caller's own, ORG-SCOPED thread list.
 * Mirrors the deleted legacy GET /api/chat/threads. Team threads belong in the
 * team panel, not this list.
 *
 * ─── THE #134 LISTING CONTRACT (cinatra#1037 P5.6 PR2 CUTOVER) ───────────────
 * Owner ruling relayed on cinatra#1037 (2026-07-20, "#134" listing contract):
 * "The per-assistant conversation history list is bound to the access scope of
 * the assistant."
 * DURABLE per-assistant contract for #1873 W3: each thread list is scoped to the
 * AUDIENCE of the assistant whose history it is — the assistant's audience
 * binding (workspace / org / team / user) is the tenancy boundary of its list.
 *
 * INTERIM (this flat, single-built-in-assistant list): the built-in Cinatra
 * assistant is a WORKSPACE-audience assistant, so its audience is the acting
 * ORG. The list is therefore ORG-SCOPED to `activeOrganizationId` via the
 * structured mirror's `org_id` anchor (chat_threads has no org column). When
 * #1873 W3 lands per-assistant audiences, replace the org-scope here with the
 * acting assistant's resolved audience predicate — the seam is this function.
 *
 * OWNERLESS QUARANTINE: legacy rows with NO owner and NO team predate per-thread
 * ownership and carry no tenancy anchor; they were previously shown to EVERY
 * caller cross-org (codex: a latent tenant leak). They are now ADMIN-QUARANTINED
 * — visible only to a platform admin, never to a regular member.
 */
export async function handleListAssistantThreads(): Promise<Response> {
  const session = await getAuthSession();
  if (!session) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  const userId = session.user.id;
  const isAdmin = isPlatformAdmin(session);
  const activeOrgId = session.session?.activeOrganizationId ?? null;

  // PR2 CUTOVER (cinatra#1037 P5.6): served ENTIRELY from the structured store —
  // ZERO chat_threads reads. The durable-content gate, the #134 org+owner
  // scoping, the ownerless-quarantine and the team exclusion are all resolved
  // against the structured mirror.
  // One awaited query in each case, so a slow database never stops the server (cinatra#9008).
  const listed = isAdmin
    ? // A platform administrator bypasses the org scope AND additionally sees the
      // ownerless-quarantined legacy rows; team threads still live in the team panel.
      await listAssistantThreadSummariesForAdmin(userId)
    : activeOrgId
      ? // Everyone else: the caller's own durable-content threads anchored to the
        // acting org (team + ownerless + cross-org rows are excluded by the query).
        await listAssistantThreadSummariesForOwnerInOrg(activeOrgId, userId, 200, { forOwner: true })
      : // No active org — fail-closed to an empty list.
        [];
  const result: ThreadSummary[] = listed.map((t) => ({
    id: t.id,
    title: t.title ?? "",
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
    assistantPackage: t.assistantPackage,
    instanceId: t.instanceId,
  }));

  // Sidebar ordering PINNED createdAt DESC (cinatra#1037 PR2 hardening) — the
  // legacy sidebar sorts by creation, never updated_at (that would be drift).
  result.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  return Response.json(result);
}

// ---------------------------------------------------------------------------
// READ-SOURCE SEAM — PR2 CUTOVER (cinatra#1037 P5.6 drop-history).
//
// The structured store is now the AUTHORITATIVE read AND write source: the
// payload is reconstructed from `assistant_threads` + the durable
// `assistant_turns.content` + `assistant_thread_pause_state`
// (reconstructThreadPayload), NOT the legacy `chat_threads.payload`. The final
// teardown DROPPED the legacy chat_threads INSERT (the structured mirror is the
// SOLE writer) and ARMED the DB fence (any stray chat_threads INSERT/UPDATE
// fail-closes), so the reconstruction is faithful for every post-cutover thread.
//
// The access decision and the reconstruction live in ONE function,
// `readAssistantThreadPayloadForActor` (`assistant-thread-read.ts`), which the
// /chat route's server render also calls to name the thread in its breadcrumb
// (cinatra#4453). A thread with no durable turn content reconstructs to null
// there and is NOT FOUND here, matching the list-path exclusion.
// ---------------------------------------------------------------------------

/** GET /api/assistants/threads/[threadId] — tenant-scoped single-thread read.
 * Mirrors GET /api/chat/thread/[threadId]: a missing row or a denial both
 * surface as 404 so a thread's existence is not disclosed across tenants. */
export async function handleGetAssistantThreadById(threadId: string): Promise<Response> {
  const session = await getAuthSession();
  if (!session) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  return readAssistantThreadForActor({
    threadId,
    actorUserId: session.user.id,
    isPlatformAdmin: isPlatformAdmin(session),
  });
}

/**
 * The thread read for a WIDGET principal (cinatra#2683, epic #2564 S8f).
 *
 * WHY IT EXISTS. Reloading the frame used to empty the widget's transcript: the
 * shared column seeds from `initialMessages`, and the only way to fill them is
 * this read — which was cookie-bound, so the widget could not ask. Restoring the
 * conversation is the last thing the widget did differently from `/chat`.
 *
 * IT IS THE SAME MATRIX, NOT A WIDGET MATRIX. The ownership/tenant evaluation
 * below is the shared one, run with the widget principal as the actor: personal
 * → owner-only; team → member of the owning org; a missing row and a denial are
 * both 404 so a thread's existence is never disclosed across tenants. The widget
 * turn already binds its threads with exactly this principal
 * (`authorizeThreadForTurn`, `isAdmin: false`), so a reader gets back precisely
 * the threads they were allowed to create.
 *
 * PLATFORM STANDING IS FLOORED, matching every other widget path: a platform
 * admin reading through a widget reads as a member. The floor can only narrow.
 */
export async function handleGetAssistantThreadByIdForWidget(
  threadId: string,
  principal: { userId: string; orgId: string },
): Promise<Response> {
  if (!principal.userId || !principal.orgId) {
    return Response.json({ error: "Not found" }, { status: 404 });
  }
  // THE TOKEN'S ORG IS A HARD WALL, and it is EXTRA — the shared matrix runs
  // first and this can only refuse more (codex round 1, finding 1 on the routes).
  //
  // A cookie session has an active org it can switch; a `cwu_` is minted for ONE
  // org and cannot leave it. Without this, a person who belongs to two orgs
  // could read a thread anchored in org B through a widget signed in for org A —
  // the reader is entitled to that thread IN THE APP, but not through a
  // credential bound elsewhere, and the site framing that widget has standing in
  // neither.
  //
  // A thread with NO org anchor is refused rather than allowed: the anchor is
  // what proves the row belongs to this token's org, and a widget's own threads
  // always carry one (its turns bind the mirror to the widget principal's org).
  // Team-owned threads mirror with a NULL anchor by policy, so they are not
  // readable through a widget — the narrowing direction, stated rather than
  // discovered.
  return readAssistantThreadForActor({
    threadId,
    actorUserId: principal.userId,
    isPlatformAdmin: false,
    orgId: principal.orgId,
  });
}

/**
 * THE read, for whichever actor proved themselves at the door. One access
 * evaluation and one reconstruction, so the two credentials cannot drift into
 * disagreeing about who may read a thread.
 */
async function readAssistantThreadForActor(input: {
  threadId: string;
  actorUserId: string;
  isPlatformAdmin: boolean;
  orgId?: string;
}): Promise<Response> {
  // A denied, a missing and a pre-cutover thread (no durable content) all read
  // as null → 404, so a thread's existence is not disclosed.
  const payload = await readAssistantThreadPayloadForActor(input);
  if (payload === null) {
    return Response.json({ error: "Not found" }, { status: 404 });
  }
  return Response.json(payload);
}
