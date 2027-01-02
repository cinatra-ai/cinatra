import "server-only";

import { randomUUID } from "node:crypto";
import { createAgUiSinkAdapter } from "@/lib/assistant-runtime/ag-ui-sink-adapter";
import { classifyAssistantRuntimeError } from "@/lib/assistant-runtime/ports";
import {
  appendAssistantTurn,
  bindThreadContainerIfUnbound,
  createAssistantThread,
  freezeAssistantThreadAssignmentScopeIfAbsent,
  getAssistantThread,
  touchAssistantThread,
  updateAssistantTurn,
  type ThreadContainer,
} from "@/lib/assistant-thread-store";
import {
  isActorTeamMemberForChat,
  readChatThreadOwnershipById,
} from "@/lib/chat-thread-store";
import { xaddRunEvent, expireRunStream } from "@cinatra-ai/a2a";
import { subscribeToAgUiEventsWithId } from "@cinatra-ai/agent-ui-protocol/server";
import type { AgUiEvent } from "@cinatra-ai/agent-ui-protocol";
import { WIDGET_CHAT_RESUME_TOKEN_HEADER } from "@/lib/widget-chat-resume-token";

// ---------------------------------------------------------------------------
// Shared AG-UI chat-turn streaming harness (cinatra#1218, epic #1216 S2 —
// predecessor 3 of the delete stage).
//
// Extracted VERBATIM from POST /api/assistants/chat as a producer-AGNOSTIC
// substrate: any AG-UI producer reuses the exact durable-log substrate, turn
// linkage, TOCTOU-safe thread binding, abort lifecycle, terminal-exactly-once
// guarantee, and resume window — rather than duplicating that security-critical
// machinery. The ONLY per-producer difference is the `runProducer` callback: the
// Cinatra endpoint (the sole in-tree consumer) drives `runChatTurn`, emitting the
// bespoke sink vocabulary that `createAgUiSinkAdapter` maps onto AG-UI events.
//
// The existing `/api/assistants/chat` route tests are the extraction-parity
// gate: the default endpoint's behavior is byte-identical because it now calls
// this harness with `runProducer = runChatTurn`.
//
// The caller owns validation + authentication + authorization BEFORE invoking
// this harness (parse the request once; this harness uses `request` only for
// cancellation/lifecycle). A producer with stricter posture requirements
// enforces its own same-origin + authorization + audit ordering before the
// body is even read.
// ---------------------------------------------------------------------------

const KEEPALIVE_MS = 15_000;
/** Names the run on the response, for a page whose stream closes before its first event
 *  (cinatra#7964). `packages/chat/src/ag-ui-chat-client.ts` reads the same literal. */
const RUN_ID_HEADER = "X-Cinatra-Run-Id";

/** ChatStreamSink-shaped producer: drives the assistant turn, emitting bespoke
 *  sink events (`text` / `thinking_*` / `tool_*` / `citations` / `error` /
 *  `done`) that the AG-UI adapter translates. Resolves when the turn is done;
 *  the harness calls `ensureTerminal()` for producers that return without a
 *  `done` event, and surfaces a throw as a terminal RUN_ERROR. */
export type AgUiChatRunProducer = (
  send: (event: string, data: unknown) => void,
  signal: AbortSignal,
  /**
   * The DURABLE identity of the turn the harness just bound (cinatra#2240) —
   * the `assistant_turns` row id plus the freshly-minted AG-UI run id. Handed
   * to the producer so the assistant runtime can key its per-turn
   * skill-delivery record to the same row the resume/authorization paths use,
   * instead of the runtime inventing a second identity nothing else knows.
   */
  turnIdentity: { turnId: string; runId: string },
) => Promise<void>;

/** The answer to a refused start, unless the caller gives another one. */
const FORBIDDEN = { status: 403, error: "Forbidden" };

/** A chat with an owner is that person's alone; no role replaces this. */
function mayStartTurn(
  thread: { ownerUserId: string | null },
  callerId: string,
  isAdmin: boolean,
): boolean {
  return thread.ownerUserId ? thread.ownerUserId === callerId : isAdmin;
}

/** Who may send in a stored chat, decided on the row that the caller has read: its owner
 *  alone; in a chat of a team, a member of the team's organization or an administrator.
 *  A legacy unowned thread is grandfathered writable (save-route parity). */
export function maySendInStoredThread(
  thread: { ownerUserId: string | null; teamId: string | null },
  callerId: string,
  isAdmin: boolean,
): boolean {
  if (thread.ownerUserId) return mayStartTurn(thread, callerId, isAdmin);
  return !thread.teamId || isAdmin || isActorTeamMemberForChat(thread.teamId, callerId);
}

export type ThreadAuthorization =
  | { ok: true; mirrorOrgId: string | null; needsStructuredRow: boolean }
  | { ok: false; status: number; error: string };

/** Authorize the caller against the thread's PERSISTED ownership axes (the
 *  POST /api/chat/save matrix), never against request-body claims. Shared by
 *  every AG-UI chat producer so the authorization posture cannot drift between
 *  endpoints. */
export function authorizeThreadForTurn(params: {
  threadId: string;
  callerId: string;
  isAdmin: boolean;
  sessionOrgId: string | null;
}): ThreadAuthorization {
  const { threadId, callerId, isAdmin, sessionOrgId } = params;

  const legacy = readChatThreadOwnershipById(threadId);
  if (legacy) {
    if (!maySendInStoredThread(legacy, callerId, isAdmin)) return { ok: false, ...FORBIDDEN };
    return {
      ok: true,
      // Team threads keep the NULL org anchor (P2b mirror policy; the
      // team→org anchoring decision is flagged on #1218 — set-once keeps it
      // repairable), and so does a legacy unowned thread.
      mirrorOrgId: legacy.ownerUserId ? sessionOrgId : null,
      needsStructuredRow: getAssistantThread(threadId) === null,
    };
  }

  // No legacy row. A structured row may exist (created by a previous turn on
  // this wire before the client's unawaited legacy save landed, or a
  // post-cutover thread): authorize against ITS owner axis. FAIL-CLOSED for
  // an ownerless structured row (an administrator only) — this route always
  // claims new rows with an owner, and the resume route denies ownerless
  // structured rows to non-admins too (POST/GET policy symmetry).
  const structured = getAssistantThread(threadId);
  if (structured) {
    if (!mayStartTurn(structured, callerId, isAdmin)) return { ok: false, ...FORBIDDEN };
    return { ok: true, mirrorOrgId: sessionOrgId, needsStructuredRow: false };
  }

  // Absent everywhere — a brand-new /chat-initiated personal thread; the
  // caller claims it.
  return { ok: true, mirrorOrgId: sessionOrgId, needsStructuredRow: true };
}

/** Publish one AG-UI event to the durable log. FAIL-LOUD (unlike the
 *  best-effort publishAgUiEvent): the log IS the wire here — a lost append
 *  would strand every subscriber without a terminal frame, so the adapter
 *  surfaces the failure instead of swallowing it. */
async function publishToRunLog(runId: string, event: AgUiEvent): Promise<void> {
  await xaddRunEvent(runId, {
    channel: "ag-ui",
    ...(event as unknown as Record<string, unknown>),
  });
}

/**
 * Stream one assistant turn over the unified AG-UI wire. Binds the thread's
 * structured row (TOCTOU-safe), appends the `assistant_turns` row, drives
 * `runProducer` through the bespoke→AG-UI adapter into the durable Redis-Streams
 * log, and streams THE LOG back as SSE (each frame carrying the Redis entry id
 * as the S1 resume cursor). Returns the streaming Response.
 *
 * Every caller has already validated the body and authorized `threadId`
 * (`authorizeThreadForTurn`) against the persisted ownership axes.
 */
export async function streamAgUiChatTurn(params: {
  request: Request;
  threadId: string;
  /** The answer when another person's chat took the id meanwhile. Default: 403. */
  refusal?: { status: number; error: string };
  /** From the caller's `authorizeThreadForTurn` result. */
  mirrorOrgId: string | null;
  needsStructuredRow: boolean;
  /**
   * The SERVER-RESOLVED container this turn's thread is homed in
   * (cinatra#2650) — the thread's `assistant_package` (+ optional instance
   * scope) from its first persisted moment.
   *
   * The CALLER owns the resolution and every gate on it: the cookie-session
   * branch re-resolves the client's assertion through the actor's
   * audience+instance authority (`resolveChatContainerForCurrentActor`,
   * 404-hiding a refusal); the broker-auth widget branch takes it from its
   * already server-verified principal and IGNORES anything the embed says.
   * Nothing client-named ever reaches this harness.
   *
   * This is the thread's CONTAINER, deliberately NOT the turn's PRODUCER: a
   * `@mention` answers one turn without re-homing the conversation (see the
   * bind-at-creation section of assistant-thread-store.ts).
   */
  container: ThreadContainer;
  /** The turn names nobody, so the assistant of `container` was chosen to answer it. It is
   *  refused when another request gave the chat another home meanwhile (cinatra#7877). */
  namesNobody?: boolean;
  /** Resolved caller identity (owner claim + create-race reauthorization). */
  userId: string;
  isAdmin: boolean;
  runProducer: AgUiChatRunProducer;
  /**
   * OPTIONAL resume-credential mint (S5 broker-auth widget path, cinatra#1221).
   * Given the freshly-minted `runId`, returns a DISTINCT run-bound resume token
   * (`cinatra.widget.chat-resume`) to DELIVER to the cross-origin embed on the
   * turn response so it can resume under broker auth (the resume route is
   * session-only otherwise). ABSENT on the cookie-session path — that path
   * resumes via its ambient session and this response stays byte-identical (no
   * header emitted). The callback owns the mint (it holds the server-verified
   * widget principal); the harness only delivers the returned token as a header.
   */
  mintResumeToken?: (runId: string) => string | null;
  /**
   * The PRODUCING assistant's user id, when the caller resolved one
   * (cinatra#2823).
   *
   * Recorded on the turn ROW so the server's own record of the turn knows WHO
   * produced it — which is what a recovered turn is attributed by
   * (`projectDurableAssistantTurn` carries it through as `authorUserId`, the
   * same field the live projection sets for an external-author turn). Absent on
   * the historical @cinatra binding, which names no assistant principal; the
   * transcript's own `?? "cinatra"` fallback covers that, exactly as it does for
   * a live turn.
   *
   * DELIBERATELY NOT the container. The thread's home is `container` above; this
   * is the turn's producer, and a @mention answers one turn without re-homing
   * the conversation.
   */
  producerAssistantUserId?: string | null;
  /**
   * The human whose act opens this conversation (cinatra#2815 S3, epic #2812).
   *
   * An `ActorContext` satisfies the shape. It is the source of the IMMUTABLE
   * assignment scopes the thread freezes: the same derivation an agent run
   * freezes at creation. Absent, the conversation carries no frozen scope and
   * assigned-skill delivery resolves the sole legacy fallback.
   */
  scopeActor?: {
    readonly principalType: string;
    readonly principalId: string;
    readonly teamIds?: readonly string[] | null;
  } | null;
}): Promise<Response> {
  const { request, threadId, mirrorOrgId, needsStructuredRow, userId, isAdmin, runProducer, container } =
    params;

  // Bind the turn BEFORE the run starts so the resume route can authorize a
  // reconnect that races the very first events.
  //
  // cinatra#2650 — the CONTAINER is recorded here too, and it is recorded with
  // the row's FIRST PERSIST, never with the turn's success: a first turn that
  // fails after this point still leaves a bound thread.
  //
  // TWO ORDERINGS, BOTH BIND. The /chat client fires its thread save UNAWAITED
  // and BEFORE it routes or streams ("Always persist the user message
  // immediately — before routing, before LLM call", chat-page.tsx), so in the
  // field the legacy-mirror upsert usually INSERTs the row first and this turn
  // sees `needsStructuredRow === false`. Binding only inside the create arm
  // would therefore bind almost nothing in production. So: the create arm binds
  // as part of its atomic INSERT (no separate write to fail, no window), and
  // every other path falls through to ONE conditional set-once bind below.
  let createdHere = false;
  if (needsStructuredRow) {
    try {
      createAssistantThread({
        id: threadId,
        ownerUserId: userId,
        orgId: mirrorOrgId,
        assistantPackage: container.assistantPackage,
        instanceId: container.instanceId,
        // cinatra#2815 S3: the scopes this conversation is created under,
        // frozen inside the same atomic insert as the row.
        scopeActor: params.scopeActor ?? null,
      });
      createdHere = true;
    } catch {
      // Lost a create race (the legacy save's mirror or a concurrent turn).
      // The absence check was TOCTOU — RE-AUTHORIZE against the row that
      // actually won before binding a turn to it (fail-closed: without this,
      // a racing caller could append a turn to a thread another user claimed
      // in the window).
      const winner = getAssistantThread(threadId);
      if (!winner) {
        // Not a lost race — the create itself failed. Fail loud instead of
        // letting appendAssistantTurn hit the FK with no thread row.
        return Response.json({ error: "Could not bind the chat thread." }, { status: 500 });
      }
      if (!mayStartTurn(winner, userId, isAdmin)) {
        const { error, status } = params.refusal ?? FORBIDDEN;
        return Response.json({ error }, { status });
      }
    }
  }
  if (!createdHere) {
    // The row pre-existed this request (the mirror won the race — the field's
    // normal ordering — or the thread is simply older). ONE conditional
    // SET-ONCE bind, owner-scoped with NO admin bypass, re-asserting the whole
    // predicate in its own WHERE clause.
    //
    // EVERY outcome PROCEEDS, deliberately, but for the one below. A refusal (a foreign org, a team
    // thread, a slug already taken in the target container) leaves the row
    // EXACTLY as unbound as it is without this change — the state #2649's read-side alias and best-effort repair
    // already address — while failing the turn would break a working chat
    // message for a row this change did not create and cannot improve. And an
    // already-bound thread is simply left in the home it has: a later turn under
    // a different assistant is a PRODUCER change, never a re-homing.
    //
    // THE ONE: a turn that names nobody, in a chat that another request bound elsewhere
    // since the caller read it. Its producer is the assistant of the home that lost.
    const outcome = bindThreadContainerIfUnbound(threadId, container, { userId, orgId: mirrorOrgId });
    if (params.namesNobody && outcome.kind === "bound-elsewhere") {
      return Response.json({ error: "Assistant not found" }, { status: 404 });
    }
    // cinatra#2815 S3: a row created before this change still carries no
    // scopes, and the seam records them from the ROW'S OWN creation-time
    // columns. This turn's session is deliberately NOT passed: its participant
    // may be another member of a team chat, or the owner working in a
    // different organization, and either would write a provenance the
    // conversation never had. A row the mirror creates from here
    // on already froze its scopes in its own insert, so this call finds nothing
    // to do for it.
    freezeAssistantThreadAssignmentScopeIfAbsent(threadId);
  }
  const runId = randomUUID();
  const turn = appendAssistantTurn({
    threadId,
    runId,
    assistantUserId: params.producerAssistantUserId ?? null,
    role: "assistant",
    status: "running",
  });
  touchAssistantThread(threadId);

  // Mint the DISTINCT run-bound resume token NOW (the runId exists) so it rides
  // the turn response header for the cross-origin embed. Only the broker-auth
  // caller supplies the callback; on the cookie-session path it is absent and no
  // header is emitted (byte-identical response). A `null`/throwing mint never
  // fails the turn — resume simply degrades to a fresh mount (the shipped
  // degrade), never a silent auth-widening.
  let resumeToken: string | null = null;
  if (params.mintResumeToken) {
    try {
      resumeToken = params.mintResumeToken(runId);
    } catch {
      resumeToken = null;
    }
  }

  // Aborted when the client disconnects (stream cancel / request abort) so the
  // in-flight run stops consuming work (#503 — legacy-parity lifecycle), and
  // when the durable wire breaks (publish failure).
  const runAbort = new AbortController();
  // Aborts the log-tail subscription when the wire breaks — without this a
  // mid-run publish failure would leave the tail waiting on a terminal frame
  // that can never arrive (until the subscriber's inactivity timeout).
  const tailAbort = new AbortController();
  // An ALREADY-aborted request signal fires no further events — check first.
  if (request.signal.aborted) tailAbort.abort();
  request.signal.addEventListener("abort", () => tailAbort.abort(), { once: true });
  let publishFailure: unknown = null;

  const adapter = createAgUiSinkAdapter({
    runId,
    threadId,
    publish: (event) => publishToRunLog(runId, event),
    onPublishFailure: (err) => {
      // The durable log IS the wire — a lost append strands every subscriber.
      // Stop the runtime (don't burn work onto a dead wire) and release the
      // tail immediately; the finalizer below delivers a synthetic terminal to
      // THIS consumer.
      publishFailure = err;
      runAbort.abort(new Error("assistant chat durable publish failed"));
      tailAbort.abort();
    },
  });

  // Drive the producer concurrently with the log-tail below. The durable log
  // decouples production from delivery; this promise owns the terminal
  // guarantee. NEVER rejects (publish failures land in `publishFailure`).
  const runPromise = (async () => {
    adapter.start();
    try {
      await runProducer(adapter.send, runAbort.signal, { turnId: turn.id, runId });
      adapter.ensureTerminal();
    } catch (err) {
      // S5 (cinatra#2390): a producer throw — including skill-delivery /
      // provider failures raised BEFORE the runtime's own stream handling —
      // is CLASSIFIED into a stable code + sanitized actionable copy, never
      // forwarded raw.
      const classified = classifyAssistantRuntimeError(err);
      adapter.ensureTerminal(classified.message, classified.code);
      console.error(
        `[assistants/chat] runProducer threw (classified ${classified.code}):`,
        err,
      );
    }
    await adapter.drain().catch((err) => {
      publishFailure = publishFailure ?? err;
    });
  })();

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const keepalive = setInterval(() => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(": keepalive\n\n"));
        } catch {
          // Torn down — the next tick is a no-op.
        }
      }, KEEPALIVE_MS);

      const finish = (): void => {
        if (closed) return;
        closed = true;
        clearInterval(keepalive);
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      };

      const onAbort = (): void => {
        // The request went away without the stream's cancel() firing — stop
        // the run too (never rely on cancel() alone; #503 parity).
        runAbort.abort(new Error("assistant chat request aborted"));
        finish();
      };
      if (request.signal.aborted) onAbort();
      request.signal.addEventListener("abort", onAbort, { once: true });

      try {
        // Tail the durable log from the start of the stream — production and
        // delivery are decoupled, so a subscriber starting after the first
        // appends still replays the full turn. Frames carry the Redis entry
        // id as SSE `id:` (the S1 resume cursor).
        for await (const { id, event } of subscribeToAgUiEventsWithId(runId, {
          signal: tailAbort.signal,
        })) {
          if (closed) break;
          const frame = id
            ? `id: ${id}\ndata: ${JSON.stringify(event)}\n\n`
            : `data: ${JSON.stringify(event)}\n\n`;
          try {
            controller.enqueue(encoder.encode(frame));
          } catch {
            break; // consumer went away; cancel()/onAbort abort the run
          }
          // subscribeToAgUiEventsWithId returns after a terminal event.
        }
      } catch (err) {
        console.error(
          `[assistants/chat] SSE transport error for run ${runId}:`,
          err instanceof Error ? err.message : err,
        );
      }

      // Finalize: the run promise owns terminal-exactly-once (it never
      // rejects); reflect its outcome on the turn row and TTL the run stream
      // (terminal replay window, per the S1 contract).
      try {
        await runPromise;
        if (publishFailure !== null) {
          // The wire broke — the log may be missing the terminal frame, so
          // deliver one directly to THIS consumer before closing (a resume
          // would see an incomplete log).
          console.error(`[assistants/chat] durable publish failed for run ${runId}:`, publishFailure);
          updateAssistantTurn(turn.id, { status: "error" });
          try {
            const synthetic: AgUiEvent = {
              type: "RUN_ERROR",
              threadId,
              runId,
              message: "The assistant stream failed. Please try again.",
              timestamp: Date.now(),
            };
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(synthetic)}\n\n`));
          } catch {
            /* consumer already gone */
          }
        } else {
          // Persist the durable per-turn content (cinatra#1037 P5.6 drop-history
          // PR1 EXPAND) alongside the terminal status, so a NEW conversation's
          // assistant turn survives in Postgres — not only in the bounded/lossy
          // Redis AG-UI log. `null` (an empty turn) leaves content untouched.
          const durable = adapter.durableContent();
          updateAssistantTurn(turn.id, {
            status: adapter.outcome === "error" ? "error" : "completed",
            ...(durable !== null ? { content: durable } : {}),
          });
        }
      } finally {
        request.signal.removeEventListener("abort", onAbort);
        await expireRunStream(runId).catch(() => {});
        finish();
      }
    },
    cancel(reason) {
      // Client went away (refresh / navigation / stop). Abort the run so it
      // stops promptly instead of burning metered work unheard — byte-parity
      // with the legacy POST /api/chat lifecycle (#503).
      runAbort.abort(reason instanceof Error ? reason : new Error("assistant chat stream cancelled"));
      tailAbort.abort();
    },
  });

  const responseHeaders: Record<string, string> = {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
    [RUN_ID_HEADER]: runId,
  };
  if (resumeToken) {
    responseHeaders[WIDGET_CHAT_RESUME_TOKEN_HEADER] = resumeToken;
  }
  return new Response(stream, { headers: responseHeaders });
}
