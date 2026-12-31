import "server-only";

import { addAbortListener } from "node:events";

import { z } from "zod";
import type { McpRuntimeToolServer, McpToolMarkings } from "@cinatra-ai/mcp-server";
import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server";
import { xaddRunEvent, readRecentRunEventsReverse, expireRunStream } from "@cinatra-ai/a2a";
import { resolveAssistantHandles, lookupAssistantHandlesByIds } from "@/lib/better-auth-db";
import {
  createAssistantThread,
  getAssistantThread,
  listAssistantThreadsForOrg,
  listAssistantThreadsForOrgVisibleTo,
  listAssistantTurns,
  touchAssistantThread,
  type AssistantThread,
  type AssistantTurn,
} from "@/lib/assistant-thread-store";
import { claimAnswer, CONVERSATION_SLOT, type EndReason } from "@/lib/assistant-answer-store";
import { closeAnswer, fromLog, keepAnswer } from "@/lib/assistant-runtime/answer-run";
import { evaluateAssistantThreadAccess } from "@/lib/assistant-thread-access";
import {
  resolveAssistantMcpPolicy,
  safeParseAssistantConfig,
  type AssistantConfig,
  type AssistantMcpPolicy,
} from "@/lib/assistant-config";
import { readAssistantConfigByPrincipalId } from "@cinatra-ai/agents";
import {
  buildAssistantRuntimeConfig,
  type AssistantRuntimeConfig,
} from "@/lib/assistant-runtime/ports";
import {
  cinatraAssistantConfig,
  getCinatraAssistantRuntimeConfig,
} from "@/lib/assistant-runtime/cinatra-assistant-config";
import { runAssistantTurn } from "@/lib/assistant-runtime/runtime";
import { resolveUserContextForUserId } from "@/lib/auth-session";
import { isAssistantInCallerAudience } from "@/lib/assistant-audience-closure";

// ---------------------------------------------------------------------------
// Generalized assistant MCP surface (cinatra#1037 P5.5).
//
// The platform-owned, registry-driven successor of the hardcoded chat_thread_*
// registration (packages/chat/src/mcp) — whose teardown is P5.6, so that
// surface stays UNTOUCHED here. Three parameterized tools over the STRUCTURED
// assistant_threads / assistant_turns store (P2.3) and the landed handle
// registry (P5.1, PR #1531):
//
//   assistant_send(handle, threadId?, message, waitMs?)
//     -> { status: 'completed'|'running', runId, threadId, finalMessage?, streamRef }
//     BOUNDED-WAIT (unlike the legacy unbounded chat_thread_send): on timeout
//     the turn keeps running server-side and the caller polls
//     assistant_thread_get; the turn's AG-UI-adjacent event trail is XADD'd to
//     the durable per-run stream (cinatra:a2a:events:{runId} — the SAME log the
//     stream contract owns), which `streamRef` names.
//   assistant_thread_list  — policy-filtered list over assistant_threads.
//   assistant_thread_get   — policy-filtered single-thread read (turns + the
//     recoverable per-turn text from the durable event log).
//
// AUTH — authorizeAssistantMcpTurn generalizes the G2 seam
// (evaluateChatThreadAccess) against the structured store; four components:
//   1. handle -> assistantUserId via the platform-unique handle REGISTRY
//      (resolveAssistantHandles). The registry is global; "org-scoped" applies
//      to the CALLER's authorization context, not handle uniqueness.
//   2. target access policy — the assistant-level `mcp.enabled/restriction`
//      sidecar block (src/lib/assistant-config.ts, new P5.5 ground). A
//      disabled/restricted target 404-hides.
//   3. thread/grant — evaluateAssistantThreadAccess (owner / bound-assistant
//      participant / platform-admin allow; cross-org + cross-user +
//      legacy-ownerless deny-to-non-admin; EVERY deny 404-hides).
//   4. NO self-asserted identity: the caller is resolved EXCLUSIVELY from
//      mcpRequestContextStorage (the transport-verified frame). There is no
//      assistantClientId analog — the legacy self-assertion path is NOT
//      carried forward, and the `.strict()` schemas REFUSE any smuggled
//      identity operand (userId / orgId / assistantClientId / platformRole).
//
// RUNTIME BINDING is handle-generic: handle -> assistantUserId -> the
// template-linked config (P1.3 LANDED — the 1:1 agent_templates.assistant_user_id
// link, resolveTemplateLinkedAssistantConfig) -> else the built-in Cinatra
// reference config for the built-in principal when no link is resolvable yet ->
// otherwise fail CLOSED as the sealed-room NOT_FOUND (a config-less principal is
// not an addressable target, and a distinguishable code would make assistant_send
// a handle-existence oracle over the platform-global registry; the real reason is
// logged server-side). A linked-but-CORRUPT sidecar also fails closed (never a
// silent fallback). Nothing here re-hardcodes Cinatra as "the" assistant — any
// principal with a valid linked assistant template resolves.
//
// AGENT-RUN OBO CEILING: assistant threads carry ORG scoping only, a sent turn
// runs with the target user's FULL server-resolved context, the platform-admin
// thread-access allow fires BEFORE the org seal, and driveTurn drives a NESTED
// turn under a fresh ceiling-less delegation token (the runtime mints
// `delegation:"chat"`). So this surface can honor NEITHER a sub-organization
// bound NOR the org floor itself, and it cannot propagate the ceiling into the
// nested turn. Fail-closed posture: EVERY agent-run OBO delegation (any
// `oboCeiling` on the frame) is denied on the whole surface until the ceiling
// can be expressed AND propagated. The MCP boundary's cannot-express gate
// (src/lib/authz/mcp-boundary.ts, surface "assistant") denies at the coarse
// boundary; resolveCaller() enforces the same handler-side as defense-in-depth.
//
// DELEGATED-CHAT POLICY (the epic's explicitly-open decision, resolved here):
// `assistant_send` keeps its name; its "send" verb token IS on
// DENIED_VERB_TOKENS and that is CORRECT — a prompt-injected delegated chat
// must not open turns with other assistants (recursion/abuse), exactly the
// rationale that keeps chat_thread_send off that perimeter today. NO CarveOut
// is added and NO rename is made; the deny is intentional and pinned by test.
// assistant_thread_list/get are likewise deny-by-default (not allowlisted).
//
// Never throws to the transport: every failure resolves to a structured
// envelope (guarded() backstop), and no raw exception text reaches the model.
// ---------------------------------------------------------------------------

/** The built-in reference assistant's registry handle (packages/chat/src/
 *  mentions.ts resolves the same literal for the default-mention path). */
const CINATRA_BUILTIN_HANDLE = "cinatra";

/** Bounded-wait window for assistant_send. The DEFAULT keeps a normal tool
 *  round-trip synchronous; the MAX keeps the MCP call bounded no matter what
 *  the caller asks for (the turn itself continues server-side after timeout). */
export const ASSISTANT_SEND_DEFAULT_WAIT_MS = 45_000;
export const ASSISTANT_SEND_MIN_WAIT_MS = 1_000;
export const ASSISTANT_SEND_MAX_WAIT_MS = 120_000;

/** How many of a thread's most recent turns get their text recovered from the
 *  durable event log on a get/history read (bounded Redis fan-out). */
const TURN_TEXT_RECOVERY_LIMIT = 10;

/** The ONE 404-hide envelope. An unresolvable handle, a registered handle with
 *  no runnable config, a disabled/restricted target, a missing thread, a
 *  cross-org/cross-user/ownerless-denied thread, and a thread bound to a
 *  different assistant are all BYTE-IDENTICAL — the sealed-room contract
 *  forbids a distinguishing error. */
const NOT_FOUND_CODE = "NOT_FOUND";
const NOT_FOUND_MESSAGE = "assistant thread or handle not found";

// ── agent-suppliable input schemas (`.strict()` refuses trust operands) ──────
// No orgId / userId / assistantClientId / platformRole is declared on ANY
// tool, and `.strict()` rejects them (fail-closed) if a caller supplies one.

const sendSchema = z
  .object({
    handle: z.string().min(1).max(120),
    threadId: z.string().min(1).optional(),
    message: z.string().min(1).max(64_000),
    waitMs: z
      .number()
      .int()
      .min(ASSISTANT_SEND_MIN_WAIT_MS)
      .max(ASSISTANT_SEND_MAX_WAIT_MS)
      .optional(),
  })
  .strict();

const listSchema = z
  .object({
    limit: z.number().int().min(1).max(200).optional(),
  })
  .strict();

const getSchema = z
  .object({
    threadId: z.string().min(1),
  })
  .strict();

const TOOL_META = {
  assistant_send: {
    description:
      "Send a message to a platform assistant by its registry handle and wait (bounded) for the reply. You supply { handle, threadId?, message, waitMs? }; the host derives your identity and organization from the authenticated request — never pass a user/org/client identity. Omit threadId to start a new thread. Returns { status: 'completed', runId, threadId, finalMessage, streamRef } when the turn finishes within the wait window, or { status: 'running', runId, threadId, streamRef } on timeout — the turn keeps running; poll assistant_thread_get until the turn's status is 'completed' and read its text. A thread gives one answer at a time: while another one runs, the message is not sent and the result is ANSWER_RUNNING. When somebody stops the answer, finalMessage holds the text so far and stopped is true; without any text the result is ANSWER_STOPPED. An unknown handle or an inaccessible thread returns NOT_FOUND.",
    inputSchema: sendSchema,
    annotations: { title: "Send a message to an assistant", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true } satisfies McpToolMarkings,
  },
  assistant_thread_list: {
    description:
      "List the assistant threads visible to you in your active organization (owner, bound-assistant participant, or platform admin), most recently updated first. You supply { limit? }; the host derives your identity and organization. Returns { status: 'ok', threads: [{ threadId, title, assistantHandle, createdAt, updatedAt }] }. Read-only.",
    inputSchema: listSchema,
    annotations: { title: "List assistant threads", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } satisfies McpToolMarkings,
  },
  assistant_thread_get: {
    description:
      "Read one assistant thread you can access: its metadata and its turns (one turn per assistant run: { turnId, runId, role, status: 'running'|'completed'|'error', stopped?, createdAt, text? }). text is recovered from the durable per-run event log for recent turns when still retained. stopped: true means that somebody stopped the answer: its text is cut, or missing when it had none yet. Use this to poll a turn started by assistant_send. An inaccessible or unknown thread returns NOT_FOUND. Read-only.",
    inputSchema: getSchema,
    // Not a read: a turn still marked running gets its missed end status stored (handleThreadGet).
    annotations: { title: "Read an assistant thread", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false } satisfies McpToolMarkings,
  },
} as const;

// ── envelope helpers ─────────────────────────────────────────────────────────

function envelope(payload: Record<string, unknown>) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

function rejected(code: string, message: string, extra?: Record<string, unknown>) {
  return envelope({ status: "rejected", code, message, ...(extra ?? {}) });
}

function failed(code: string, message: string, extra?: Record<string, unknown>) {
  return envelope({ status: "failed", code, message, ...(extra ?? {}) });
}

/** The single sealed-room miss — byte-identical across every deny path. */
function notFound() {
  return rejected(NOT_FOUND_CODE, NOT_FOUND_MESSAGE);
}

function zodMessage(error: z.ZodError): string {
  return error.issues.map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`).join("; ");
}

/** Log a raw fault server-side and return ONLY a generic, display-safe message
 *  to the model — never the underlying exception text (provider internals,
 *  file paths, SQL). Mirrors the approvals posture. */
function sanitize(context: string, err: unknown, generic: string): string {
  console.warn(`[assistant-mcp] ${context}:`, err instanceof Error ? err.message : err);
  return generic;
}

/** Never-throw backstop: any unexpected fault resolves to a structured,
 *  sanitized `failed` envelope instead of reaching the MCP transport. */
function guarded(handler: (input: unknown) => Promise<ReturnType<typeof envelope>>) {
  return async (input: unknown) => {
    try {
      return await handler(input);
    } catch (err) {
      return failed(
        "ASSISTANT_MCP_ERROR",
        sanitize("unhandled tool error", err, "the assistant tool encountered an unexpected error"),
      );
    }
  };
}

// ── caller identity (fail-closed; NEVER from tool input) ────────────────────

type ResolvedCaller = {
  userId: string;
  orgId: string;
  platformRole: "platform_admin" | "member";
};

type CallerResolution =
  | { ok: true; caller: ResolvedCaller }
  | { ok: false; code: "AUTH_REQUIRED"; message: string };

/**
 * Resolve the calling identity from the MCP request CONTEXT — the frame the
 * transport stamps after verifying the session cookie / OAuth Bearer / OBO
 * token. There is deliberately NO input-supplied override (the legacy
 * assistantClientId self-assertion path is NOT carried forward). Fail-closed:
 * no verified userId+orgId → refused; the delegated-chat restricted perimeter
 * is refused explicitly too (defense-in-depth — the tool policy already denies
 * these tools there); ANY agent-run OBO caller (an `oboCeiling` on the frame —
 * present iff `delegation === "agent_run"`) is refused likewise, org floor
 * included (defense-in-depth — the boundary's cannot-express "assistant" gate
 * denies it first; this surface can neither express nor propagate the ceiling,
 * see the module header).
 */
function resolveCaller(): CallerResolution {
  const ctx = mcpRequestContextStorage.getStore();
  if (ctx?.delegatedRestricted) {
    return {
      ok: false,
      code: "AUTH_REQUIRED",
      message: "a restricted delegated caller cannot use the assistant tools (fail-closed)",
    };
  }
  if (ctx?.oboCeiling && ctx.oboCeiling.length > 0) {
    return {
      ok: false,
      code: "AUTH_REQUIRED",
      message:
        "an agent-run caller cannot use the assistant tools — this surface cannot honor the OBO scope ceiling (fail-closed)",
    };
  }
  const userId = (ctx?.userId ?? "").trim();
  const orgId = (ctx?.orgId ?? "").trim();
  if (!userId || !orgId) {
    return {
      ok: false,
      code: "AUTH_REQUIRED",
      message:
        "no authenticated user/organization identity in the request context (fail-closed)",
    };
  }
  return {
    ok: true,
    caller: {
      userId,
      orgId,
      platformRole: ctx?.platformRole === "platform_admin" ? "platform_admin" : "member",
    },
  };
}

// ── handle-generic runtime-config resolution ─────────────────────────────────

type ResolvedAssistantTarget = {
  handle: string;
  assistantUserId: string;
  /** The parsed sidecar backing the policy decision (built-in reference config
   *  for the built-in principal; template-linked once P1.3 lands). */
  config: AssistantConfig | null;
};

/**
 * The P1.3 template-linked config lookup (cinatra#1037 P1.3 — LANDED). Resolves a
 * persisted assistant sidecar from a principal id through the 1:1
 * `agent_templates.assistant_user_id` link (readAssistantConfigByPrincipalId).
 * Three outcomes drive the handle-generic binding below:
 *   - `ok`      — a linked assistant template with a VALID sidecar; the surface
 *                 binds it (this is now the forward path for the built-in Cinatra
 *                 principal once its registration link is live);
 *   - `invalid` — a linked row exists but its persisted sidecar is MALFORMED;
 *                 the send fails CLOSED (never silently falls back to the
 *                 hardcoded reference config — that would hide the corruption);
 *   - `none`    — no linked assistant template for this principal (a store fault
 *                 degrades to this too, never a throw / oracle); the built-in
 *                 handle keeps its reference-config fallback, any other principal
 *                 fails closed.
 */
type LinkedConfigResolution =
  | { kind: "ok"; config: AssistantConfig }
  | { kind: "invalid" }
  | { kind: "none" };

async function resolveTemplateLinkedAssistantConfig(
  assistantUserId: string,
): Promise<LinkedConfigResolution> {
  let raw: string | null;
  try {
    raw = await readAssistantConfigByPrincipalId(assistantUserId);
  } catch (err) {
    sanitize(`readAssistantConfigByPrincipalId(${assistantUserId})`, err, "");
    return { kind: "none" };
  }
  if (raw == null) return { kind: "none" };
  const parsed = safeParseAssistantConfig(raw);
  if (!parsed.ok) {
    sanitize(`assistant_config parse(${assistantUserId})`, parsed.error, "");
    return { kind: "invalid" };
  }
  return { kind: "ok", config: parsed.config };
}

/** Resolve the effective MCP target policy for a resolved principal. An
 *  unresolvable config falls back to the built-in default policy ONLY for the
 *  built-in principal; other principals keep their (future) linked config's
 *  policy — today they fail closed at config resolution before policy matters
 *  for send, and list/get do not consult the target policy at all (it gates
 *  ADDRESSABILITY, not a caller's access to their own threads). */
function policyFor(target: ResolvedAssistantTarget): AssistantMcpPolicy {
  return resolveAssistantMcpPolicy(target.config ?? {});
}

type RuntimeConfigResolution =
  | { ok: true; runtimeConfig: AssistantRuntimeConfig }
  | { ok: false; code: "ASSISTANT_CONFIG_UNAVAILABLE" };

/**
 * handle-generic config resolution: attempt the template-linked config first,
 * fall back to the built-in Cinatra reference config for the built-in
 * principal, otherwise fail closed (structured — never a raw exception).
 */
async function resolveRuntimeConfigForTarget(
  target: ResolvedAssistantTarget,
): Promise<RuntimeConfigResolution> {
  const linked = await resolveTemplateLinkedAssistantConfig(target.assistantUserId);
  if (linked.kind === "ok") {
    // P1.3 forward path: build from the persisted sidecar with defaults.
    const runtimeConfig = buildAssistantRuntimeConfig(linked.config, { assistant: target.assistantUserId });
    return { ok: true, runtimeConfig };
  }
  if (linked.kind === "invalid") {
    // A corrupt linked sidecar fails CLOSED — never fall back to the reference
    // config (that would mask corruption). 404-hidden at the call site.
    return { ok: false, code: "ASSISTANT_CONFIG_UNAVAILABLE" };
  }
  // kind === "none": no linked template. The built-in Cinatra principal keeps the
  // reference config (transitional until its registration link is resolvable);
  // any other principal fails closed.
  if (target.handle === CINATRA_BUILTIN_HANDLE) {
    return { ok: true, runtimeConfig: await getCinatraAssistantRuntimeConfig() };
  }
  return { ok: false, code: "ASSISTANT_CONFIG_UNAVAILABLE" };
}

// ── authorizeAssistantMcpTurn (the generalized G2 seam) ──────────────────────

type TurnAuthorization =
  | {
      ok: true;
      target: ResolvedAssistantTarget;
      /** The existing thread when threadId was supplied; null = create new. */
      thread: AssistantThread | null;
    }
  | { ok: false; miss: ReturnType<typeof envelope> };

/**
 * Input-time authorization for an assistant_send turn: (1) org-scoped caller
 * (already resolved fail-closed), (2) handle -> assistantUserId via the
 * registry, (3) the assistant-level mcp.enabled/restriction target policy,
 * (4) the thread/grant check against the structured store. EVERY deny returns
 * the ONE byte-identical NOT_FOUND envelope (sealed-room 404-hide).
 */
export async function authorizeAssistantMcpTurn(
  caller: ResolvedCaller,
  handle: string,
  threadId: string | undefined,
): Promise<TurnAuthorization> {
  // (2) handle resolution — registry-only, platform-unique.
  const normalized = handle.trim().toLowerCase();
  const resolvedHandles = await resolveAssistantHandles([normalized]);
  const assistantUserId = resolvedHandles.get(normalized);
  if (!assistantUserId) return { ok: false, miss: notFound() };

  // (2b) AUDIENCE CLOSURE (cinatra#1875 W2, AC#6). The handle registry is
  // platform-GLOBAL, so a resolved handle alone is not authorization to address
  // it: the caller must also be IN THE ASSISTANT'S AUDIENCE. Evaluated ACTOR-SIDE
  // at turn creation through the SAME W1 audience-filtered registry the browser
  // surfaces use (the builtin stays universally visible; every installed
  // assistant is gated by its `assistant_audience` grants). A forged
  // out-of-audience target 404-hides, byte-identical with an unresolvable handle.
  // Because this runs per send, a shrunk audience denies the NEXT turn while any
  // already-queued delivery completes (the revocation contract).
  const inAudience = await isAssistantInCallerAudience(assistantUserId, caller);
  if (!inAudience) return { ok: false, miss: notFound() };

  // (3) target access policy (mcp.enabled/restriction). The config source is
  // the same resolution ladder the runtime binding uses; a principal with no
  // resolvable config carries the platform-default policy at this step (its
  // send still fails closed later at config resolution).
  const linked = await resolveTemplateLinkedAssistantConfig(assistantUserId);
  const config =
    linked.kind === "ok"
      ? linked.config
      : linked.kind === "none" && normalized === CINATRA_BUILTIN_HANDLE
        ? cinatraAssistantConfig
        : null;
  const target: ResolvedAssistantTarget = { handle: normalized, assistantUserId, config };
  const policy = policyFor(target);
  if (!policy.enabled) return { ok: false, miss: notFound() };
  if (policy.restriction === "platform-admins" && caller.platformRole !== "platform_admin") {
    return { ok: false, miss: notFound() };
  }

  // (4) thread/grant — the generalized G2 decision over the structured store.
  if (!threadId) return { ok: true, target, thread: null };
  const thread = getAssistantThread(threadId);
  if (!thread) return { ok: false, miss: notFound() };
  const allowed = evaluateAssistantThreadAccess({
    threadAssistantUserId: thread.assistantUserId,
    threadOwnerUserId: thread.ownerUserId,
    threadOrgId: thread.orgId,
    actorUserId: caller.userId,
    actorOrgId: caller.orgId,
    isPlatformAdmin: caller.platformRole === "platform_admin",
  });
  if (!allowed) return { ok: false, miss: notFound() };
  // A thread bound to a DIFFERENT assistant principal does not exist "for this
  // handle" — 404-hide rather than cross-bind. An unbound thread (null — e.g.
  // a legacy-mirror row) is targetable; the turn rows carry attribution.
  if (thread.assistantUserId && thread.assistantUserId !== assistantUserId) {
    return { ok: false, miss: notFound() };
  }
  return { ok: true, target, thread };
}

// ── durable per-turn event trail ─────────────────────────────────────────────
//
// The structured store persists turn metadata, the run pointer and, since
// cinatra#7964, the text of an answer (`inRow`); the user's message rides only the
// durable per-run Redis-Streams log the stream contract owns
// (cinatra:a2a:events:{runId}).
// assistant_send XADDs the user message and the terminal frame under the
// minted runId so a poller (assistant_thread_get) and a future AG-UI
// subscriber read one trail. Recovery is BEST-EFFORT: streams are trimmed +
// TTL'd after terminal. Then the row gives the text, and a turn from before has none.

const EVENT_CHANNEL = "assistant-mcp";

function streamRefFor(runId: string): string {
  return `cinatra:a2a:events:${runId}`;
}

/** `stopped`: somebody stopped the answer, so its text is cut (cinatra#7964). */
type RecoveredTerminal = (({ kind: "final"; text: string } | { kind: "error" }) & { stopped: boolean }) | null;

/** Read the turn's TERMINAL frame from the durable stream, when retained.
 *  Doubles as the read-time reconciliation source: the terminal frame is
 *  authoritative when the turn ROW missed its status update (codex round-1
 *  #2 — a transiently-failed terminalization must not leave a poller on
 *  'running' forever while the stream already carries the outcome). */
async function recoverTurnTerminal(runId: string): Promise<RecoveredTerminal> {
  try {
    const entries = await readRecentRunEventsReverse(runId, 50);
    for (const { event } of entries) {
      if (event.channel !== EVENT_CHANNEL) continue;
      const stopped = event.stopped === true;
      if (event.type === "final_message" && typeof event.content === "string") {
        return { kind: "final", text: event.content, stopped };
      }
      if (event.type === "turn_error") {
        return { kind: "error", stopped };
      }
    }
  } catch (err) {
    sanitize(`recoverTurnTerminal(${runId})`, err, "");
  }
  return null;
}

/** Best-effort conversation reconstruction for a continuation send: for each
 *  prior assistant turn (newest-bounded), read its user_message +
 *  final_message frames from the durable log. Turns whose streams have been
 *  trimmed/expired are skipped — degradation is documented tool behavior.
 *  All turns are read at the same time, each with a limit of its own: one that fails or
 *  is late leaves out only itself (cinatra#7964). */
async function reconstructThreadMessages(
  turns: AssistantTurn[],
): Promise<Array<{ role: "user" | "assistant"; content: string }>> {
  const assistantTurns = turns
    .filter((t) => t.role === "assistant" && t.runId)
    .slice(-TURN_TEXT_RECOVERY_LIMIT);
  const read = assistantTurns.map(async (turn) => {
    const messages: Array<{ role: "user" | "assistant"; content: string }> = [];
    try {
      const entries = await fromLog(readRecentRunEventsReverse(turn.runId as string, 50));
      let userMessage: string | null = null;
      let finalMessage: string | null = null;
      for (const { event } of entries) {
        if (event.channel !== EVENT_CHANNEL) continue;
        if (finalMessage === null && event.type === "final_message" && typeof event.content === "string") {
          finalMessage = event.content;
        }
        if (userMessage === null && event.type === "user_message" && typeof event.content === "string") {
          userMessage = event.content;
        }
      }
      if (userMessage) messages.push({ role: "user", content: userMessage });
      if (finalMessage) messages.push({ role: "assistant", content: finalMessage });
    } catch (err) {
      sanitize(`reconstructThreadMessages(${turn.id})`, err, "");
    }
    return messages;
  });
  return (await Promise.all(read)).flat();
}

// ── assistant_send ───────────────────────────────────────────────────────────

async function handleSend(input: unknown) {
  const parsed = sendSchema.safeParse(input ?? {});
  if (!parsed.success) return rejected("INVALID_INPUT", zodMessage(parsed.error));

  const resolution = resolveCaller();
  if (!resolution.ok) return rejected(resolution.code, resolution.message);
  const { caller } = resolution;

  const { handle, threadId, message } = parsed.data;
  const waitMs = parsed.data.waitMs ?? ASSISTANT_SEND_DEFAULT_WAIT_MS;

  const auth = await authorizeAssistantMcpTurn(caller, handle, threadId);
  if (!auth.ok) return auth.miss;
  const { target } = auth;

  // Handle-generic runtime binding (fail-closed for a config-less principal).
  const configRes = await resolveRuntimeConfigForTarget(target);
  if (!configRes.ok) {
    // A registered handle with NO runnable config is not an ADDRESSABLE
    // target — 404-hide it, byte-identical with an unresolvable handle. A
    // distinguishable code here would make assistant_send a platform-global
    // handle-existence oracle (the registry is global; the caller may have no
    // relationship to the owning principal). The real reason is logged
    // server-side for operators.
    sanitize(`config resolution(${target.handle})`, configRes.code, "");
    return notFound();
  }

  // Resolve or create the structured thread (owner = the verified caller).
  const continued = auth.thread !== null;
  const thread =
    auth.thread ??
    createAssistantThread({
      assistantUserId: target.assistantUserId,
      ownerUserId: caller.userId,
      orgId: caller.orgId,
      title: message.slice(0, 60),
    });

  // cinatra#7964: one answer at a time, whoever asks. The claim writes the user turn
  // and the running assistant turn (one AG-UI run); a refused message writes nothing.
  const claim = await claimAnswer({
    threadId: thread.id,
    checked: thread,
    askedBy: caller.userId,
    assistantUserId: target.assistantUserId,
    messageId: null,
    promptMessageId: null,
    slot: CONVERSATION_SLOT,
    withQuestion: true,
  });
  if (claim.kind === "gone") return notFound();
  if (claim.kind !== "started") {
    return rejected(
      "ANSWER_RUNNING",
      `another answer is still running in this conversation (run ${claim.runId}). Your message was not sent. Poll assistant_thread_get for threadId "${thread.id}" until that turn has ended, then send it again`,
    );
  }
  const { runId, turnId } = claim;
  // The answer is renewed from here on: the log and the history below can be slow.
  const abort = new AbortController();
  let order: Order | null = null;
  const keeping = keepAnswer(runId, (given) => {
    order = given;
    abort.abort(new Error(`assistant answer ${given}`));
  });

  // From here the turn row exists at status 'running' — NOTHING between here
  // and driveTurn (whose own error handling terminalizes) may strand it. Any
  // pre-drive fault finalizes the row as an error before surfacing the
  // structured failure (codex round-0 #2a).
  let turnPromise: Promise<TurnOutcome>;
  try {
    touchAssistantThread(thread.id);

    // Durable trail: the user message opens the run's event stream.
    try {
      await fromLog(xaddRunEvent(runId, { channel: EVENT_CHANNEL, type: "user_message", content: message }));
    } catch (err) {
      sanitize("xadd user_message", err, ""); // stream is best-effort; the turn proceeds
    }

    // Best-effort history for a continuation (see reconstructThreadMessages doc).
    // Read after the claim: it can have waited for the answer before this one. The turn of
    // this answer is among them as long as the conversation is the one that was claimed.
    const turns = continued ? listAssistantTurns(thread.id) : [];
    const history = turns.some((turn) => turn.id === turnId)
      ? await reconstructThreadMessages(turns.filter((turn) => turn.id !== turnId))
      : [];

    // Drive the turn. driveTurn OWNS all terminal persistence (turn row + event
    // log) so the bounded-wait race below can time out without dropping it.
    turnPromise = driveTurn({
      runId,
      turnId,
      runtimeConfig: configRes.runtimeConfig,
      caller,
      messages: [...history, { role: "user", content: message }],
      keeping,
      signal: abort.signal,
      order: () => order,
    });
  } catch (err) {
    const generic = sanitize(`pre-drive(${runId})`, err, "the assistant turn failed unexpectedly");
    await finalizeTurn(runId, keeping, { error: generic });
    return failed("TURN_FAILED", generic, {
      runId,
      threadId: thread.id,
      streamRef: streamRefFor(runId),
    });
  }

  // Bounded wait. The timer is cleared on early completion so a finished call
  // does not retain a timer for the full window (codex round-0 #6).
  let waitTimer: NodeJS.Timeout | undefined;
  const outcome = await Promise.race([
    turnPromise,
    new Promise<"timeout">((resolve) => {
      waitTimer = setTimeout(() => resolve("timeout"), waitMs);
    }),
  ]).finally(() => clearTimeout(waitTimer));

  if (outcome === "timeout") {
    // The turn continues server-side; driveTurn's own error handling keeps the
    // dangling promise from ever rejecting unhandled.
    return envelope({
      status: "running",
      runId,
      threadId: thread.id,
      streamRef: streamRefFor(runId),
      message: `the turn is still running after ${waitMs}ms — poll assistant_thread_get for threadId "${thread.id}" until the turn completes`,
    });
  }

  if (!outcome.ok) {
    return failed(outcome.code, outcome.message, {
      runId,
      threadId: thread.id,
      streamRef: streamRefFor(runId),
    });
  }

  return envelope({
    status: "completed",
    runId,
    threadId: thread.id,
    finalMessage: outcome.text,
    ...(outcome.stopped ? { stopped: true } : {}),
    streamRef: streamRefFor(runId),
  });
}

/** "stop": somebody asked the answer to stop. "ended": somebody closed it. */
type Order = Parameters<Parameters<typeof keepAnswer>[1]>[0];

type TurnOutcome =
  | { ok: true; text: string; /** Somebody stopped it: the text is cut. */ stopped: boolean }
  | { ok: false; code: string; message: string };

/** Run one assistant turn to terminal state and persist EVERYTHING (turn-row
 *  status, terminal event frame, stream TTL) regardless of whether the caller
 *  is still waiting. Never rejects. */
async function driveTurn(args: {
  runId: string;
  turnId: string;
  runtimeConfig: AssistantRuntimeConfig;
  caller: ResolvedCaller;
  messages: Array<{ role: "user" | "assistant"; content: string }>;
  keeping: ReturnType<typeof keepAnswer>;
  /** Aborts when the answer has to end; `order` then says why. */
  signal: AbortSignal;
  order: () => Order | null;
}): Promise<TurnOutcome> {
  const { runId, turnId, runtimeConfig, caller, messages, keeping, signal, order } = args;
  // An order does not wait for the assistant (cinatra#7964). After "Stop" the text so
  // far counts. An answer that somebody closed ends as a failure.
  const ordered = new Promise<void>((resolve) => { addAbortListener(signal, () => resolve()); });
  let own = "";
  let runtimeError: string | null = null;
  const toolResults: Array<{ name: string; resultLabel: string }> = [];
  try {
    // The caller's FULL actor context (teams, project grants) — resolved
    // server-side from the verified identity, exactly like the legacy MCP
    // send path (packages/chat/src/mcp/handlers.ts step 5).
    const userCtx = await resolveUserContextForUserId(caller.userId, {
      activeOrganizationId: caller.orgId,
      platformRole: caller.platformRole,
    });
    const answering = runAssistantTurn(runtimeConfig, {
      messages,
      actorContext: userCtx.actorContext,
      userId: caller.userId,
      platformRole: userCtx.platformRole,
      sessionOrgId: userCtx.sessionOrgId,
      // cinatra#2240 — the in-process `chat_thread_send` surface mints the same
      // turn/run pair the HTTP harness does; it keys this turn's durable
      // skill-delivery record so an MCP-driven chat turn is as auditable as a
      // browser one.
      turnIdentity: { turnId, runId },
      stopSignal: signal,
      beforeTool: keeping.beforeTool,
      // The reads before the model stop the whole process while they wait, so no renewal can
      // have seen that the answer was closed.
      beforeModel: keeping.beforeModel,
      send: (event, data) => {
        if (order()) return;
        const d = (data ?? {}) as Record<string, unknown>;
        if (event === "text") {
          if (typeof d.content === "string" && d.content) own += d.content;
        } else if (event === "tool_result") {
          toolResults.push({
            name: String(d.name ?? ""),
            resultLabel: String(d.resultLabel ?? ""),
          });
        } else if (event === "error") {
          if (typeof d.message === "string" && d.message) runtimeError = d.message;
        }
      },
    });
    await Promise.race([answering, ordered]);
  } catch (err) {
    // What fails after an order does not count: see below.
    if (!order()) {
      const generic = sanitize(`driveTurn(${runId})`, err, "the assistant turn failed unexpectedly");
      await finalizeTurn(runId, keeping, { error: generic });
      return { ok: false, code: "TURN_FAILED", message: generic };
    }
  }

  const given = order();
  if (given === "ended") {
    const message = "the answer was closed before its end";
    await finalizeTurn(runId, keeping, { error: message });
    return { ok: false, code: "TURN_FAILED", message };
  }
  const stopped = given === "stop";
  const noText = { ok: false, code: "ANSWER_STOPPED", message: NO_TEXT } as const;
  if (stopped && !own) {
    await finalizeTurn(runId, keeping, { error: noText.message }, "stopped");
    return noText;
  }
  if (runtimeError) {
    if (!own) {
      // Runtime 'error' events can carry upstream provider/SDK text (the LLM
      // stream error path forwards err.message) — treat them as server-side
      // detail like every other raw fault: log verbatim, surface + persist ONLY
      // the generic message (codex round-0 #3). The structured code is the
      // caller's actionable signal.
      const generic = sanitize(`runtime error(${runId})`, runtimeError, "the assistant turn failed");
      await finalizeTurn(runId, keeping, { error: generic });
      return { ok: false, code: "TURN_FAILED", message: generic };
    }
    // Partial text followed by a runtime error: the turn completes with the
    // streamed text (matching the legacy send path), but the raw error must
    // not vanish — log it server-side like every other raw fault (it is
    // still never surfaced to the caller or the durable log).
    sanitize(`runtime error(${runId}) after partial text`, runtimeError, "");
  }

  const did = toolResults.map((r) => `- ${r.name}: ${r.resultLabel}`).join("\n");
  const said: Said = own || !did
    ? { text: own, own: true }
    : { text: `The assistant completed the following actions:\n${did}`, own: false };
  // Only the row knows of a "Stop" that came just before the end.
  const ended = await finalizeTurn(runId, keeping, said, stopped ? "stopped" : "done");
  if (!endedWell(ended)) return { ok: false, code: "TURN_FAILED", message: NOT_COMPLETE };
  const text = textOf(said, ended === "stopped");
  return ended === "stopped" && !text ? noText : { ok: true, text, stopped: ended === "stopped" };
}

/** What a caller reads when the assistant came to its end, and that end is not the end of
 *  the answer: somebody closed it before, or it could not be stored. */
const NOT_COMPLETE = "the assistant turn ended before its answer was complete";
const NO_TEXT = "the answer was stopped before it had any text";
const endedWell = (ended: EndReason | null): boolean => ended === "done" || ended === "stopped";

/** What an answer gives its caller. `own`: the assistant said it. Else it is a list of the
 *  tools that ran, for an answer that came to its end without a word. */
type Said = { text: string; own: boolean };
/** Somebody stopped it: then that list would look like an answer, and it has no text. */
const textOf = ({ text, own }: Said, stopped: boolean): string => (stopped && !own ? "" : text);

/** The text in the row of an answer to `assistant_send`. The log keeps it for one hour, and
 *  can lose it. No page shows this format. */
const SAID_FORMAT = "assistant-send-v1";
const inRow = (said: Said) => (said.text ? { format: SAID_FORMAT, ...said } : null);
const fromRow = ({ status, stopped, content }: AssistantTurn): string =>
  status === "completed" && content?.format === SAID_FORMAT ? textOf(content as unknown as Said, stopped === true) : "";

/** Terminal persistence for one turn: the end of its answer with its text (`closeAnswer`
 *  tries again; assistant_thread_get repairs what it could not write from the frame),
 *  the terminal event frame, and the stream TTL. Gives the end that the answer has now. Null:
 *  not the one of this run, so neither the caller nor a reader of the frame hears of a success. */
async function finalizeTurn(
  runId: string,
  keeping: ReturnType<typeof keepAnswer>,
  terminal: Said | { error: string },
  reason: EndReason = "error",
): Promise<EndReason | null> {
  const isError = "error" in terminal;
  const closed = await closeAnswer({ runId, reason, content: isError ? null : inRow(terminal) });
  keeping.stop();
  const stopped = closed === "stopped" ? { stopped: true } : {};
  try {
    await fromLog(xaddRunEvent(
      runId,
      isError || !endedWell(closed)
        ? { channel: EVENT_CHANNEL, type: "turn_error", message: isError ? terminal.error : NOT_COMPLETE, ...stopped }
        : { channel: EVENT_CHANNEL, type: "final_message", content: textOf(terminal, closed === "stopped"), ...stopped },
    ));
  } catch (err) {
    sanitize(`finalizeTurn(${runId}) stream`, err, "");
  }
  // Independent of the terminal XADD: a failed frame write must not leave the
  // stream (which carries the user prompt) unexpired (codex round-0 #4). Nobody needs the reply.
  void expireRunStream(runId).catch((err) => sanitize(`finalizeTurn(${runId}) expire`, err, ""));
  return closed;
}

// ── assistant_thread_list ────────────────────────────────────────────────────

async function handleThreadList(input: unknown) {
  const parsed = listSchema.safeParse(input ?? {});
  if (!parsed.success) return rejected("INVALID_INPUT", zodMessage(parsed.error));

  const resolution = resolveCaller();
  if (!resolution.ok) return rejected(resolution.code, resolution.message);
  const { caller } = resolution;
  const limit = parsed.data.limit ?? 50;

  const isAdmin = caller.platformRole === "platform_admin";
  // Non-admins read through the store-side VISIBILITY predicate (owner OR
  // bound-assistant participant, org-sealed) so the page can never be crowded
  // out by newer rows the caller may not see (codex round-1 #1); admins read
  // the org-wide window. The pure decision is re-applied per row as
  // defense-in-depth against predicate drift — never the sole gate.
  const rows = isAdmin
    ? listAssistantThreadsForOrg(caller.orgId, limit)
    : listAssistantThreadsForOrgVisibleTo(caller.orgId, caller.userId, limit);
  const threads = rows.filter((t) =>
    evaluateAssistantThreadAccess({
      threadAssistantUserId: t.assistantUserId,
      threadOwnerUserId: t.ownerUserId,
      threadOrgId: t.orgId,
      actorUserId: caller.userId,
      actorOrgId: caller.orgId,
      isPlatformAdmin: isAdmin,
    }),
  );

  // Reverse handle lookup for display (registry-driven, no per-row query).
  const principalIds = [...new Set(threads.map((t) => t.assistantUserId).filter((v): v is string => !!v))];
  const handles = await lookupAssistantHandlesByIds(principalIds);

  return envelope({
    status: "ok",
    threads: threads.map((t) => ({
      threadId: t.id,
      title: t.title,
      assistantHandle: t.assistantUserId ? (handles.get(t.assistantUserId) ?? null) : null,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
    })),
  });
}

// ── assistant_thread_get ─────────────────────────────────────────────────────

async function handleThreadGet(input: unknown) {
  const parsed = getSchema.safeParse(input ?? {});
  if (!parsed.success) return rejected("INVALID_INPUT", zodMessage(parsed.error));

  const resolution = resolveCaller();
  if (!resolution.ok) return rejected(resolution.code, resolution.message);
  const { caller } = resolution;

  const thread = getAssistantThread(parsed.data.threadId);
  if (!thread) return notFound();
  const allowed = evaluateAssistantThreadAccess({
    threadAssistantUserId: thread.assistantUserId,
    threadOwnerUserId: thread.ownerUserId,
    threadOrgId: thread.orgId,
    actorUserId: caller.userId,
    actorOrgId: caller.orgId,
    isPlatformAdmin: caller.platformRole === "platform_admin",
  });
  if (!allowed) return notFound();

  const turns = listAssistantTurns(thread.id);
  // Bounded terminal-frame recovery for the most recent assistant turns —
  // BOTH already-terminal rows (text recovery) AND rows still marked
  // 'running' (read-time reconciliation, codex round-1 #2: when the stream
  // carries a terminal frame that the row's status update missed, the frame
  // is authoritative — the poller sees the terminal status and the row is
  // best-effort repaired, so a transiently-failed terminalization can never
  // strand a poller on 'running').
  const recoverable = new Set(
    turns
      .filter((t) => t.role === "assistant" && t.runId)
      .slice(-TURN_TEXT_RECOVERY_LIMIT)
      .map((t) => t.id),
  );
  const texts = new Map<string, string | null>();
  const reconciledStatus = new Map<string, "completed" | "error">();
  // The row and the frame both know of a "Stop": the frame can be gone, and the row was read
  // before it.
  const stopped = new Set(turns.filter((t) => t.stopped).map((t) => t.id));
  for (const t of turns) {
    if (!recoverable.has(t.id)) continue;
    const terminal = await recoverTurnTerminal(t.runId as string);
    if (!terminal) {
      const text = fromRow(t);
      if (text) texts.set(t.id, text);
      continue;
    }
    if (terminal.kind === "final") texts.set(t.id, terminal.text);
    if (terminal.stopped) stopped.add(t.id);
    if (t.status === "running") {
      const reason: EndReason = terminal.stopped ? "stopped" : terminal.kind === "final" ? "done" : "error";
      reconciledStatus.set(t.id, reason === "error" ? "error" : "completed");
      // Only while the answer still runs, which its row knows (cinatra#7964).
      const content = terminal.kind === "final" ? inRow({ text: terminal.text, own: true }) : null;
      void closeAnswer({ runId: t.runId as string, reason, content });
    }
  }

  const handleMap = thread.assistantUserId
    ? await lookupAssistantHandlesByIds([thread.assistantUserId])
    : new Map<string, string>();

  return envelope({
    status: "ok",
    thread: {
      threadId: thread.id,
      title: thread.title,
      assistantHandle: thread.assistantUserId
        ? (handleMap.get(thread.assistantUserId) ?? null)
        : null,
      contextId: thread.contextId,
      createdAt: thread.createdAt,
      updatedAt: thread.updatedAt,
    },
    turns: turns.map((t) => ({
      turnId: t.id,
      runId: t.runId,
      role: t.role,
      status: reconciledStatus.get(t.id) ?? t.status,
      ...(stopped.has(t.id) ? { stopped: true } : {}),
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
      ...(texts.has(t.id) ? { text: texts.get(t.id) } : {}),
      ...(t.runId ? { streamRef: streamRefFor(t.runId) } : {}),
    })),
  });
}

// ── registration ─────────────────────────────────────────────────────────────

export function registerAssistantMcpPrimitives(server: McpRuntimeToolServer): void {
  server.registerTool(
    "assistant_send",
    { title: "assistant_send", ...TOOL_META.assistant_send },
    guarded(handleSend) as never,
  );
  server.registerTool(
    "assistant_thread_list",
    { title: "assistant_thread_list", ...TOOL_META.assistant_thread_list },
    guarded(handleThreadList) as never,
  );
  server.registerTool(
    "assistant_thread_get",
    { title: "assistant_thread_get", ...TOOL_META.assistant_thread_get },
    guarded(handleThreadGet) as never,
  );
}

export function createAssistantMcpModule() {
  return { registerCapabilities: registerAssistantMcpPrimitives };
}
