"use client";

// ---------------------------------------------------------------------------
// Headless AG-UI chat client (cinatra#1218, epic #1216 S2).
// ---------------------------------------------------------------------------
// The browser half of the unified assistant stream for first-party `/chat`:
// framework-free (no React), renders nothing. It
//   1. asserts the S1 capability handshake (fail-closed; cached per page),
//   2. POSTs a turn to the assistant endpoint (/api/assistants/chat),
//   3. parses the SSE frames (`id:` = the S1 Redis-entry resume cursor),
//   4. folds every event through the S3 reducer (`agUiReduce`) into the
//      `ConversationViewState` view model, invoking `onState` per fold,
//   5. on a mid-run transport drop (not an abort) resumes ONCE via the
//      durable-log tail (GET /api/assistants/runs/{runId}/stream), folding a
//      FULL replay into a FRESH state — replay-into-fresh-state is always
//      duplicate-free, so the resume needs no client-side cursor arithmetic —
//      and
//   6. exposes `driveAssistantChatTurn`, the complete `/chat` turn lifecycle
//      (bubble insert / per-fold projection / Slack atomic reveal / typing
//      indicators / retry-once / error surfacing) behind a small UI port, so
//      the chat page wires it with a ~25-line closure bundle and the whole
//      lifecycle is unit-testable without React.
//
// `projectConversationMessage` maps the reduced state onto the legacy
// `UiMessage` shape so the EXISTING `/chat` renderer (chat-messages-view)
// consumes the AG-UI wire unchanged — the zero-visual-regression seam the S3
// reducer was designed for. Slack mode deliberately omits `parts` (the
// bespoke Slack reveal never populated them; the renderer's
// thoughtGroups+content fallback is the pinned Slack layout).
//
// ROUTE-GRAPH BUDGET (the locked /chat dev-perf ceiling) shaped three choices:
//   - The wire-event guard is a LOCAL structural check, drift-pinned by a
//     unit test against the package's `AG_UI_EVENT_TYPES`, instead of pulling
//     the conformance module in for one function.
//   - The S1 handshake's pure negotiation runs SERVER-side (the capabilities
//     route executes `negotiateStreamContract` against this client's posted
//     hello) so `contract.ts`/`handshake.ts` stay off the /chat graph; this
//     module keeps only type-only (erased) imports and a drift-pinned literal
//     for the contract version. Fail-closed semantics are unchanged — the
//     surface mounts the AG-UI wire only on an `ok` negotiation, and both
//     sides of this first-party handshake are served by the same deployment.
//   - The thread-persistence fetch helpers (formerly `chat-persistence.ts`)
//     are ABSORBED below: they ride the same locked graph, and since the
//     cinatra#1218 predecessor 1 they target the first-class
//     /api/assistants/threads surface, so co-locating them keeps the module
//     count flat.
// ---------------------------------------------------------------------------

import type { AgUiEvent } from "@cinatra-ai/agent-ui-protocol";
import { isLifecycleCardReplacementDataPart } from "@cinatra-ai/agent-ui-protocol";
import type {
  StreamClientHello,
  StreamNegotiation,
} from "@cinatra-ai/agent-ui-protocol/handshake";
import {
  agUiReduce,
  initialConversationState,
  type ConversationViewState,
} from "./renderer/ag-ui-reducer";
// The SAME normalizer the reducer applies to a RUN_ERROR message, reused for a
// non-OK turn response so a rejection BEFORE the stream reads identically to one
// raised inside it (cinatra#2094 F10).
import { extractErrorMessage } from "./renderer/stream-normalizers";
// cinatra#2825 (S9l) — the ONE definition of "a lifecycle slot", shared with
// the renderer so the projection and the view cannot drift about which parts a
// layout mode may not suppress.
import { lifecycleSlotParts, turnCarriesLifecycleItems } from "./assistant-parts";
import type { UiMessage, UiThread, UiThreadSummary } from "./types";
import type { LlmAttachmentRef } from "@cinatra-ai/llm";

// ---------------------------------------------------------------------------
// Wire-event guard (drift-pinned local mirror of AG_UI_EVENT_TYPES)
// ---------------------------------------------------------------------------

/** Local mirror of the S1 event-type union. A unit test pins this set equal
 *  to `AG_UI_EVENT_TYPES` from `@cinatra-ai/agent-ui-protocol`. */
export const AG_UI_WIRE_EVENT_TYPES = new Set([
  "RUN_STARTED",
  "RUN_FINISHED",
  "RUN_ERROR",
  "TEXT_MESSAGE_START",
  "TEXT_MESSAGE_CONTENT",
  "TEXT_MESSAGE_END",
  "TOOL_CALL_START",
  "TOOL_CALL_END",
  "STATE_SNAPSHOT",
  "INTERRUPT",
  "RESUME",
  "DATA_PART",
]);

/** Structural wire-event check. Unknown/malformed frames are dropped by the
 *  read loop (never crash a live stream over one bad frame). */
export function isWireAgUiEvent(value: unknown): value is AgUiEvent {
  if (value === null || typeof value !== "object") return false;
  const t = (value as { type?: unknown }).type;
  return typeof t === "string" && AG_UI_WIRE_EVENT_TYPES.has(t);
}

// ---------------------------------------------------------------------------
// SSE frame parsing (id: / data: blocks, WHATWG-shaped)
// ---------------------------------------------------------------------------

export type SseFrame = { id?: string; data: string };

/** Parse one `\n\n`-delimited SSE block into { id?, data }. Comment-only
 *  blocks (`: keepalive`) and data-less blocks return null. Multiple `data:`
 *  lines are joined with `\n` per the SSE spec. */
export function parseSseFrame(block: string): SseFrame | null {
  let id: string | undefined;
  const dataLines: string[] = [];
  for (const line of block.split("\n")) {
    if (line.startsWith(":")) continue; // comment / keepalive
    if (line.startsWith("id:")) {
      id = line.slice(3).trim();
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trimStart());
    }
    // `event:` fields are not used by this wire (type travels in the JSON).
  }
  if (dataLines.length === 0) return null;
  return { id, data: dataLines.join("\n") };
}

// ---------------------------------------------------------------------------
// Capability handshake (fail-closed, cached per page load)
// ---------------------------------------------------------------------------

/** The contract versions this client speaks. LITERAL by design (importing the
 *  constant would pull `contract.ts` onto the locked /chat graph); a unit
 *  test pins it equal to `ASSISTANT_STREAM_CONTRACT_VERSION`. */
export const CLIENT_SUPPORTED_CONTRACTS: readonly string[] = ["1.0.0"];

const CLIENT_HELLO: StreamClientHello = {
  supportedContracts: CLIENT_SUPPORTED_CONTRACTS,
  authMode: "session",
  requiresResumable: true,
};

let negotiationCache: Promise<StreamNegotiation> | null = null;

/** Negotiate the S1 stream contract for the `/chat` surface (session auth).
 *  The pure negotiation executes SERVER-side against this client's posted
 *  hello (see the module docstring); the outcome is enforced HERE, fail-closed
 *  per CONTRACT.md §5 — since the cinatra#1218 delete stage there is no
 *  legacy fallback: the caller surfaces a turn error. Cached — one round-trip
 *  per page load. */
export function negotiateAssistantChatContract(): Promise<StreamNegotiation> {
  if (!negotiationCache) {
    negotiationCache = (async (): Promise<StreamNegotiation> => {
      const res = await fetch("/api/assistants/chat/capabilities", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(CLIENT_HELLO),
      });
      if (!res.ok) {
        throw new Error(`stream handshake request failed (${res.status})`);
      }
      return (await res.json()) as StreamNegotiation;
    })().catch((err) => {
      negotiationCache = null; // transient failure — retry on next call
      throw err;
    });
  }
  return negotiationCache;
}

/** Convenience: true only on an `ok` negotiation; every failure (fail-closed
 *  reason or transport error) logs loudly and returns false so the caller can
 *  surface a fail-closed turn error (there is no legacy wire to fall back to). */
export async function ensureAssistantChatWireNegotiated(): Promise<boolean> {
  try {
    const negotiation = await negotiateAssistantChatContract();
    if (!negotiation.ok) {
      console.error("[chat] AG-UI stream handshake failed (fail-closed):", negotiation);
      return false;
    }
    return true;
  } catch (err) {
    console.error("[chat] AG-UI stream handshake request failed:", err);
    return false;
  }
}

/** Test seam: reset the cached negotiation. */
export function __resetAssistantChatNegotiation(): void {
  negotiationCache = null;
}

// ---------------------------------------------------------------------------
// The headless turn stream
// ---------------------------------------------------------------------------

export type AssistantTurnRequestMessage = {
  role: "user" | "assistant";
  content: string;
  attachments?: LlmAttachmentRef[];
};

/** The /chat container a turn asserts (cinatra#2650) — see `chatContainer`
 *  below. Structurally the wire shape; `resolveChatTurnContainer`
 *  (chat-client-url.ts) is what produces it. */
export type ChatTurnContainerRef = { assistantPackage: string; instanceId: string | null };

export type StreamAssistantTurnOptions = {
  threadId: string;
  messages: AssistantTurnRequestMessage[];
  signal: AbortSignal;
  /** Whether the message this turn answers is gone; asked after a wait for the first save. */
  isPromptGone?: () => boolean;
  /** Invoked after every folded event with the CURRENT reduced state. */
  onState: (state: ConversationViewState) => void;
  /** Optional per-event hook (widget-refresh detection, diagnostics). */
  onEvent?: (event: AgUiEvent, state: ConversationViewState) => void;
  endpoint?: string;
  /** OPTIONAL producer SELECTOR (cinatra#1875 W2 AC#2): the CANONICAL handle of a
   *  declared host-runtime assistant to drive this turn AS. Sent as `body.assistant`
   *  so the unified `/api/assistants/chat` endpoint resolves that assistant's own
   *  runtime config + audience gate. OMITTED for the @cinatra host default (an
   *  absent selector keeps the byte-identical `runChatTurn` path). */
  assistant?: string;
  /** OPTIONAL /chat CONTAINER (cinatra#1878 W3 binding, persisted by
   *  cinatra#2650): the assistant container the browser is IN, sent as
   *  `body.chatContainer` so the server binds a newly-created thread to its home
   *  at insert. The server does NOT trust it — it re-resolves the value through
   *  the caller's audience + per-instance authority and binds the registry's own
   *  canonical package, 404-ing an assertion the caller has no standing for.
   *  OMITTED ⇒ the server's implicit-default container (byte-identical to the
   *  pre-#2650 wire). */
  chatContainer?: ChatTurnContainerRef;
  /**
   * The BOUND CARD claim for this turn (cinatra#2932, lifecycle-b W5a) —
   * forwarded verbatim as `body.boundCard`. The server re-resolves every ref
   * under the reader's own access; this is what the composer could SEE, not a
   * decision it made.
   */
  boundCard?: {
    refs: string[];
    focused: string | null;
    /** Runs whose WAITING SCREEN the composer sits under (cinatra#2934). The
     *  server mints that screen's own ref; the page claims nothing about it. */
    screenRunIds?: readonly string[];
  };
  resumeEndpointFor?: (runId: string) => string;
  // ----- S5 Lane B embed seams (cinatra#1221 §9.1) — ADDITIVE; every field is
  // optional and defaults to today's session behaviour so `/chat` is
  // byte-unchanged when the token-broker seams are unused. The producer SELECTOR
  // itself is the `assistant` field above (W2 cinatra#1875 AC#2, canonical
  // `string`); the embed handles ("wordpress"|"drupal") are assignable to it and,
  // in the broker-auth branch, that same `assistant` value resolves the closed
  // widget binding server-side. -----
  /** A `token-broker` provider returning `{ Authorization: "Bearer <citToken>",
   *  "X-Cinatra-Widget-User-Token": "<cwuToken>" }`. Applied to the TURN POST and
   *  the CAPABILITY fetch. NOT applied to the resume GET — the resume endpoint has
   *  its OWN audience (§9.3(A) OWNER RULING option A: the `cit_`/`cwu_` broker
   *  pair is REJECTED there), and the resume CORS preflight deliberately does not
   *  allow `X-Cinatra-Widget-User-Token`; use `resumeAuthHeaders` for the resume.
   *  ABSENT = no extra headers (session path). */
  authHeaders?: () => Record<string, string>;
  /** In `token-broker` mode ALL requests use `credentials: "omit"` so ambient
   *  Cinatra cookies cannot create an auth-confusion / silent session fallback
   *  (§B11). ABSENT/`"include"` = today's cookie-session behaviour. */
  credentialsMode?: "include" | "omit";
  /** Resume-ONLY: the DISTINCT run-bound resume token provider (§9.3(A)) — its
   *  OWN audience (`Authorization: Bearer <resume-token>` only, NEVER the
   *  `cwu_` pair). The resume GET carries THESE headers and nothing else. ABSENT
   *  (this core slice: §9.3 delivery seam is Lane-A/owner-gated) = the resume GET
   *  carries NO broker auth, so the run-bound-token route 401s and the turn
   *  degrades to a FRESH MOUNT — the shipped, honest gated behaviour. It is
   *  never defaulted to `authHeaders` (that would present the wrong audience and
   *  a CORS-disallowed header). */
  resumeAuthHeaders?: () => Record<string, string>;
  /** Several assistants: the page draws a card of the message there, and a card of a step only
   *  where the step started a run. */
  slackMode?: boolean;
};

function defaultResumeEndpoint(runId: string): string {
  return `/api/assistants/runs/${encodeURIComponent(runId)}/stream`;
}

/** Read an SSE body, folding each valid AG-UI event. Throws on transport
 *  failure; stops (and releases the reader) after a terminal event. */
async function foldSseBody(
  body: ReadableStream<Uint8Array>,
  initial: ConversationViewState,
  emit: (event: AgUiEvent, state: ConversationViewState) => void,
): Promise<ConversationViewState> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let state = initial;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split("\n\n");
      buffer = blocks.pop() ?? "";
      for (const block of blocks) {
        const frame = parseSseFrame(block);
        if (!frame) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(frame.data);
        } catch {
          continue; // malformed frame — skip, never crash the stream
        }
        if (!isWireAgUiEvent(parsed)) continue;
        state = agUiReduce(state, parsed);
        emit(parsed, state);
        if (state.status === "finished" || state.status === "error") {
          return state;
        }
      }
    }
    return state;
  } finally {
    reader.releaseLock();
  }
}

const GENERIC_TURN_REJECTION = "Chat request failed.";

/** The server's name for the run, on its response to a turn (cinatra#7964). The same literal
 *  as in the host's `ag-ui-stream-route.ts`, which this module cannot import; a test of the
 *  route reads it with this client. */
const RUN_ID_HEADER = "X-Cinatra-Run-Id";

/**
 * The ONE rejection code whose server-supplied reason this client will render.
 *
 * DRIFT-PINNED LITERAL, same reason as the contract-version literal above: this
 * module cannot value-import from the host app or from the `@cinatra-ai/llm`
 * barrel (the barrel pulls the whole host graph). The endpoint emits the same
 * string; drift FAILS CLOSED — an unrecognized code keeps the generic text — and
 * the F10 tests on both sides pin this exact value.
 */
const LLM_PROVIDER_UNAVAILABLE_CODE = "llm-provider-unavailable";

/** Longest reason this client will render — matches the reducer's own cap for a
 *  RUN_ERROR message, applied here AFTER unwrapping (the normalizer's own cap
 *  sits before its `{error}`/`{message}` unwrap, so it does not bound this). */
const MAX_RENDERED_REJECTION_LENGTH = 300;

/**
 * The operator-facing reason a turn was REJECTED before the stream existed
 * (cinatra#2094 F10).
 *
 * WHY THE BODY IS READ AT ALL. The endpoint rejects an unavailable bound default
 * provider with a 400 whose reason NAMES the provider to fix. Discarding the body
 * and throwing a fixed `"Chat request failed."` destroyed exactly that: the S6
 * contract's "unavailability is a VISIBLE error" reached the client and was thrown
 * away one line before the banner — which is what S7's block C captured.
 *
 * WHY IT IS NOT READ IN GENERAL (convergence round 1). A non-OK response can be
 * anything: an arbitrary 5xx, an HTML proxy error page, a JSON body carrying
 * stack detail. Rendering any of those in the chat banner would be an information
 * leak wearing a bug fix's clothes. So this is an ALLOW-LIST of exactly one
 * shape — HTTP 400 + `code === LLM_PROVIDER_UNAVAILABLE_CODE` + a string
 * `error` — and everything else, including an unparseable body, keeps the generic
 * text. The admitted reason is then whitespace-collapsed and hard-capped, because
 * the normalizer's own cap is applied BEFORE its `{error}` unwrap and therefore
 * does not bound an unwrapped value.
 */
async function turnRejectionMessage(response: Response): Promise<string> {
  if (response.status !== 400) return GENERIC_TURN_REJECTION;
  let raw = "";
  try {
    raw = await response.text();
  } catch {
    // A torn/unreadable error body must never mask the rejection itself.
    return GENERIC_TURN_REJECTION;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return GENERIC_TURN_REJECTION;
  }
  if (parsed === null || typeof parsed !== "object") return GENERIC_TURN_REJECTION;
  const body = parsed as { code?: unknown; error?: unknown };
  if (body.code !== LLM_PROVIDER_UNAVAILABLE_CODE) return GENERIC_TURN_REJECTION;
  if (typeof body.error !== "string") return GENERIC_TURN_REJECTION;
  // `extractErrorMessage` is the reducer's own normalizer, so an admitted
  // pre-stream rejection and a mid-stream RUN_ERROR render through one path.
  const reason = extractErrorMessage(body.error).replace(/\s+/g, " ").trim();
  if (!reason) return GENERIC_TURN_REJECTION;
  return reason.length > MAX_RENDERED_REJECTION_LENGTH
    ? `${reason.slice(0, MAX_RENDERED_REJECTION_LENGTH - 1)}…`
    : reason;
}

/**
 * Drive one assistant turn over the AG-UI wire. Resolves with the final
 * reduced state (status "finished" | "error", or the last folded state when
 * the server closed without a terminal — legacy-parity: the caller renders
 * what accumulated). Throws on abort (AbortError, caller-cleanup parity with
 * the legacy fetch) and on unrecoverable transport failure.
 */
export async function streamAssistantTurn(
  options: StreamAssistantTurnOptions,
): Promise<ConversationViewState> {
  const endpoint = options.endpoint ?? "/api/assistants/chat";
  const resumeFor = options.resumeEndpointFor ?? defaultResumeEndpoint;
  // §9.1 embed seams (additive; default to today's session behaviour).
  const credentials = options.credentialsMode ?? "include";
  const brokerHeaders = options.authHeaders?.() ?? {};
  // §9.3(A): the resume audience is DISTINCT — carry ONLY the run-bound resume
  // token when provided, NEVER the turn's cit_/cwu_ pair (rejected there + the
  // cwu_ header is CORS-disallowed on the resume route). Absent → no resume auth
  // → the route 401s → the caller degrades to a fresh mount (the shipped degrade).
  const resumeHeaders = options.resumeAuthHeaders?.() ?? {};

  let state = initialConversationState();
  let broken: { err: unknown } | null = null;
  /** What the last event gave. Null: no event came yet, from the response or from the log. */
  let last: ConversationViewState | null = null;
  const emit = (event: AgUiEvent, next: ConversationViewState): void => {
    last = next;
    options.onState(next);
    options.onEvent?.(event, next);
  };

  if (newChatProjects.has(options.threadId)) {
    await firstSaveOfNewChat(options.threadId, options.signal, options.isPromptGone);
  }

  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...brokerHeaders },
    credentials,
    body: JSON.stringify({
      threadId: options.threadId,
      messages: options.messages,
      // The producer selector — present ONLY for a declared host-runtime
      // assistant (incl. the embed handles "wordpress"|"drupal", whose
      // broker-auth branch needs it); an absent field keeps the endpoint's
      // byte-identical @cinatra default (`assistant === undefined` → `runChatTurn`).
      ...(options.assistant ? { assistant: options.assistant } : {}),
      // The thread's CONTAINER (cinatra#2650) — the assistant this conversation
      // is HOMED in, which is not the same question as who answers this turn.
      ...(options.chatContainer ? { chatContainer: options.chatContainer } : {}),
      // cinatra#2932 (lifecycle-b W5a) — the bound-card CLAIM. Omitted entirely
      // when the composer has no card on screen, so an ordinary turn's body is
      // byte-identical to what it was before this field existed.
      ...(options.boundCard ? { boundCard: options.boundCard } : {}),
    }),
    signal: options.signal,
  });
  if (!response.ok) throw new Error(await turnRejectionMessage(response));
  if (!response.body) throw new Error("No response stream.");

  // One-shot durable-log resume: the log is added to what the page has, so the page never takes
  // away what the person has (cinatra#7964). Nothing stands twice: the reducer knows a step, a
  // card and a source again. The words of the log need more:
  //   - The log keeps about its last 1000 events, and each piece of text is one. So a long answer
  //     has lost its start there, and words with it. The words of such a log come only to a page
  //     without words: nobody can say what is missing between them.
  //   - A log with its start can close or break before it has the words of the page. The page
  //     keeps its own until the log goes on from them. Then the log alone has all that the page has.
  //   - A log with its start can say other words. The page keeps its own until the log has its
  //     end too: then it is the whole answer of the server.
  let log = initialConversationState(); // The log alone. No run id: it has no start, or no event.
  const resumeOnce = async (runId: string): Promise<ConversationViewState> => {
    const resume = await fetch(resumeFor(runId), {
      headers: resumeHeaders,
      credentials,
      signal: options.signal,
    });
    if (!resume.ok || !resume.body) throw new Error("Chat request failed.");
    const had = state.message.content;
    const words = had.trim() !== "";
    // No message of the page is open for the log: its first words can be the middle of one.
    let fresh: ConversationViewState = { ...state, openTextMessageId: null };
    await foldSseBody(resume.body, initialConversationState(), (event, next) => {
      log = next;
      // The log lost the step of this card. With several assistants it has to be a card of the
      // message, also when the page knows the step: a card of a step is not drawn there. The step
      // of a run draws its cards, so a card of such a step stays at it.
      const lost = options.slackMode && event.type === "DATA_PART" &&
        ![...log.message.parts, ...lifecycleSlotParts(fresh.message.parts)].some((p) => p.kind === "tool_call" && p.id === event.toolCallId);
      const says = log.message.content;
      const goesOn = log.runId && !had.startsWith(says) && (says.startsWith(had) || log.status === "finished");
      if (words && goesOn) fresh = next;
      else if (!words || !event.type.startsWith("TEXT_MESSAGE_")) fresh = agUiReduce(fresh, lost ? { ...event, toolCallId: undefined } : event);
      emit(event, fresh);
    });
    return fresh;
  };

  try {
    state = await foldSseBody(response.body, state, (event, next) => {
      state = next;
      emit(event, next);
    });
    // A clean close WITHOUT a terminal frame is still a broken wire (the
    // server closes only after the terminal, a synthetic error, or an abort):
    // attempt the same one-shot resume, below, rather than silently truncating.
    // If the resume itself fails — or replays another nonterminal log — the
    // page keeps what arrived (a one-shot policy never loops).
    if (
      state.status === "finished" ||
      state.status === "error" ||
      options.signal.aborted ||
      (last && !state.runId)
    ) return state;
  } catch (err) {
    if (options.signal.aborted) throw err; // user abort / thread switch
    // Mid-run transport drop — resume from the durable run-stream tail.
    const runId = state.runId;
    if (runId && state.message.content.trim()) {
      return await resumeOnce(runId).catch(() => {
        throw err; // surface the ORIGINAL transport failure
      });
    }
    if (!runId && (last || !response.headers.has(RUN_ID_HEADER))) throw err;
    broken = { err };
  }
  // The response closed before its end, or it broke before a word, often WITHOUT ANY EVENT
  // (cinatra#7964). A response that names its run says that the server took the turn. To ask
  // again would start a second answer, so the page reads the log of that run first.
  const runId = state.runId ?? response.headers.get(RUN_ID_HEADER);
  let unread = false;
  const read = runId ? await resumeOnce(runId).then(() => last, () => { unread = true; return last; }) : null;
  if (options.signal.aborted) return read ?? state;
  // The log gave nothing either, whether it refused, broke or closed. A broken connection
  // stays what it was, so the caller asks the turn again.
  if (!runId || !read) throw broken ? broken.err : new Error(GENERIC_TURN_REJECTION);
  if (read.status === "error") return read;
  const ended = read.status === "finished";
  // A card that every layout draws is an answer without words.
  if (ended && turnCarriesLifecycleItems({ dataParts: read.dataParts, parts: read.message.parts })) return read;
  // A part with words stays as it is, like a stream that breaks after its first event, and so do
  // the sources of a step when the log was read: the page hides both in a message that has an error.
  // With several assistants it draws no sources without words, so there they take no error away.
  if (read.message.content.trim()) return read;
  if (!options.slackMode && read.message.citations.length && read.message.parts.length && !(broken && unread)) return read;
  // The server stops an answer whose connection broke. Its log can then have an end and
  // nothing for the person.
  if (log.runId && ended && !broken) return read;
  // A part without words would be an empty message. A card that it holds stays beside the error.
  // After an event the error is the one of the connection. It comes as an event too: an error
  // that is thrown takes the steps away where a turn appears only as a whole.
  const cause = state.runId && broken?.err instanceof Error ? broken.err.message : GENERIC_TURN_REJECTION;
  const failed: AgUiEvent = {
    type: "RUN_ERROR", threadId: options.threadId, runId, message: cause, timestamp: Date.now(),
  };
  const end = agUiReduce(read, failed);
  emit(failed, end);
  return end;
}

// ---------------------------------------------------------------------------
// UiMessage projection — the zero-visual-regression seam
// ---------------------------------------------------------------------------

export type ProjectConversationMessageOptions = {
  /** The client-minted assistant bubble id (list identity in `/chat`). */
  assistantId: string;
  /** Set for external-author turns (Slack mode attribution). */
  authorUserId?: string;
  /** Slack mode: whole-turn atomic reveal — deliberately NO `parts`. */
  slackMode?: boolean;
};

/**
 * Project the reduced conversation state onto the legacy `UiMessage` shape the
 * existing `/chat` renderer consumes. Field-presence mirrors the bespoke
 * appliers (keys appear only once populated) so persisted thread JSON keeps
 * the legacy shape.
 */
export function projectConversationMessage(
  state: ConversationViewState,
  opts: ProjectConversationMessageOptions,
): UiMessage {
  const m = state.message;
  // cinatra#2565 — the reducer has always carried `dataParts` + `interrupt`;
  // this projection used to DROP both, which is why `/chat` could not show a
  // renderable view the embed's shared renderer already drew off the same wire.
  // Both are projected here under the SAME field-presence discipline as every
  // other optional key (absent until populated), so a turn that carries neither
  // serializes byte-identically to before.
  const carried = {
    ...(state.dataParts.length > 0 ? { dataParts: state.dataParts } : {}),
    ...(state.interrupt ? { interrupt: state.interrupt } : {}),
  };
  if (opts.slackMode) {
    // cinatra#2825 (S9l) — the lifecycle SLOTS of the trace, and only those.
    // The pinned Slack layout still omits the ordered `parts` below; what it may
    // not omit is the anchor a held or actionable card mounts at, because a
    // presentation mode must never be able to hide a decision the reader owes.
    // Same field-presence discipline as every other optional key: absent unless
    // this turn actually carries one.
    const lifecycleParts = lifecycleSlotParts(m.parts);
    return {
      id: opts.assistantId,
      role: "assistant",
      content: m.content,
      ...(opts.authorUserId ? { authorUserId: opts.authorUserId } : {}),
      // Slack layout parity: thoughtGroups + flat content, never `parts`.
      ...(m.thoughtGroups.length > 0 ? { thoughtGroups: m.thoughtGroups } : {}),
      ...(lifecycleParts.length > 0 ? { lifecycleParts } : {}),
      ...(m.citations.length > 0 ? { citations: m.citations } : {}),
      // Carried in Slack mode too: a renderable view is an ADJUNCT (like
      // citations, which Slack already reveals), not part of the pinned
      // `parts` layout the Slack branch deliberately omits.
      ...carried,
      ...(m.error ? { error: m.error } : {}),
    };
  }
  return {
    id: opts.assistantId,
    role: "assistant",
    content: m.content,
    parts: m.parts,
    thoughtGroups: m.thoughtGroups,
    ...(opts.authorUserId ? { authorUserId: opts.authorUserId } : {}),
    ...(m.citations.length > 0 ? { citations: m.citations } : {}),
    ...carried,
    ...(m.error ? { error: m.error, errorRaw: m.errorRaw } : {}),
    ...(m.liveStatus !== undefined ? { liveStatus: m.liveStatus } : {}),
  };
}

// ---------------------------------------------------------------------------
// The `/chat` turn DRIVER — the full lifecycle behind a small UI port
// ---------------------------------------------------------------------------

/** The UI operations the chat page injects. Every message write goes through
 *  `updateMessages`, which the page wraps with its thread-switch guard. */
export type AssistantChatTurnUiPort = {
  /** Guarded setMessages: the page short-circuits when the origin thread is
   *  no longer active (its `stillOnOriginThread` invariant). */
  updateMessages: (updater: (prev: UiMessage[]) => UiMessage[]) => void;
  /** Slack typing indicator on/off for this turn's assistant bubble id. */
  setTypingIndicator: (on: boolean) => void;
  /** Widget-refresh parity: the bespoke wire keyed on tool_result's name. */
  isWidgetRefreshTool: (toolName: string) => boolean;
  onWidgetRefresh: () => void;
  /**
   * A MOUNTED CARD WAS REPLACED IN PLACE (cinatra#2853, the second fix leg).
   *
   * A typed change to a schedule card presses that card's own `adjust`, which
   * RE-PROPOSES: a new ref, the old one still addressable. The page holds a card
   * mounted on the old ref, so the server says which ref it is now looking at
   * and the surface hands that to its mounted cards. Without it the card kept
   * drawing the schedule the person had just asked to change, Confirm and all.
   *
   * IT CARRIES NO DECISION AND NO CONTENT — two refs, both minted for this same
   * reader, and the card re-resolves the new one under its own access exactly as
   * it does on mount. So the worst an announcement can cost is a re-resolve.
   *
   * OPTIONAL: a surface that mounts no lifecycle cards has nothing to do with
   * it and passes nothing.
   */
  onLifecycleCardReplaced?: (replacement: {
    supersededRef: string;
    replacementRef: string;
  }) => void;
  /**
   * THE SERVER'S OWN NAME FOR THIS TURN (cinatra#2823 S9j), reported as soon as
   * the wire carries it and on every fold after that — the port implementation
   * is expected to be idempotent about it.
   *
   * The bubble id above is minted in the page, so a turn that never reaches a
   * saved transcript leaves NO server-side row carrying any name this page knows.
   * The run id is the one identity both sides hold, and a truncation that removes
   * a still-streaming or just-ended turn can only be acted on through it
   * (`packages/chat/src/turn-stream-registry.ts`). OPTIONAL: a surface that never
   * truncates has nothing to do with it.
   */
  noteRunId?: (runId: string) => void;
};

export type DriveAssistantChatTurnOptions = {
  threadId: string;
  /** The client-minted assistant bubble id (list identity in `/chat`). */
  assistantId: string;
  messages: AssistantTurnRequestMessage[];
  slack: boolean;
  authorUserId?: string;
  signal: AbortSignal;
  /** As in `streamAssistantTurn`. */
  isPromptGone?: () => boolean;
  ui: AssistantChatTurnUiPort;
  /** AG-UI producer endpoint. Defaults to the unified Cinatra endpoint
   *  (`/api/assistants/chat`). Every declared assistant now streams over this
   *  ONE endpoint (cinatra#1875 W2 AC#2 — the per-built-in endpoints are retired);
   *  the target assistant is chosen by {@link assistant}. The durable-log resume
   *  endpoint is producer-agnostic (runId-keyed), so it stays default. */
  endpoint?: string;
  /** OPTIONAL producer SELECTOR — the CANONICAL handle of a declared host-runtime
   *  assistant to drive this turn AS (forwarded to the endpoint as `body.assistant`).
   *  Omitted for the @cinatra host default. */
  assistant?: string;
  /** The /chat CONTAINER this turn's thread is homed in (cinatra#2650) —
   *  forwarded as `body.chatContainer` so a thread created by this turn is bound
   *  to its assistant from its first persisted moment. DISTINCT from
   *  {@link assistant}, which picks the PRODUCER of this one turn. */
  chatContainer?: ChatTurnContainerRef;
  /**
   * The BOUND CARD this message is sent with (cinatra#2932, lifecycle-b W5a).
   *
   * A CLAIM, NEVER A CONCLUSION. It is what the composer can SEE — the refs of
   * the lifecycle cards on screen and the one the reader pressed — and the
   * server re-resolves every ref under the reader's own access before anything
   * binds. The page decides nothing: it cannot bind a card the reader may not
   * see, and it cannot suppress the platform's refusal when two are open.
   */
  boundCard?: {
    refs: string[];
    focused: string | null;
    /** Runs whose WAITING SCREEN the composer sits under (cinatra#2934). The
     *  server mints that screen's own ref; the page claims nothing about it. */
    screenRunIds?: readonly string[];
  };
  // ----- Broker-transport seams (cinatra#2683, epic #2564 S8f) — ADDITIVE.
  // `streamAssistantTurn` has carried these since S5 Lane B (#1221 §9.1); this
  // driver did not, so the embed could not use it and drove the wire itself
  // with a reduced single-turn state. Threading them here is what lets ONE turn
  // driver serve both surfaces: the widget conversation column gets the whole
  // `/chat` turn lifecycle (empty-bubble insert, per-fold projection,
  // retry-once, AbortError silence, transport-error surfacing on the bubble)
  // instead of a second implementation of it. Absent ⇒ byte-identical
  // cookie-session behaviour. ---------------------------------------------
  /** A `token-broker` header provider. Applied to the TURN POST exactly as
   *  `streamAssistantTurn` applies it; NEVER to the resume GET (its audience is
   *  distinct — see `resumeAuthHeaders` there). */
  authHeaders?: () => Record<string, string>;
  /** `"omit"` on a broker surface so an ambient Cinatra cookie cannot create a
   *  silent session fallback (§B11). Absent/`"include"` = cookie session. */
  credentialsMode?: "include" | "omit";
};

/**
 * Drive one complete `/chat` turn over the AG-UI wire — the unified-wire
 * counterpart of the bespoke `streamResponse` driver, lifecycle-identical:
 * empty-bubble insert (ChatGPT mode) / typing indicator (Slack), per-fold
 * projection, retry-once on a pre-stream network error (Turbopack
 * lazy-compile window parity), Slack whole-turn atomic reveal, AbortError
 * silence, transport-error surfacing on the bubble. NEVER throws — callers
 * `void`-dispatch it exactly like the legacy driver.
 */
export async function driveAssistantChatTurn(
  options: DriveAssistantChatTurnOptions,
): Promise<void> {
  const { assistantId, authorUserId, slack, signal, ui } = options;
  let caughtError = "";
  // The last state the reducer folded — declared HERE, beside `caughtError`,
  // because the `finally` below is the only reader and it sits outside the try
  // (cinatra#2825, S9l). Slack reveals nothing until the turn ends, so a
  // transport failure used to append a bare error bubble and throw the reduced
  // turn away, including a lifecycle card the run had already produced. The
  // ChatGPT branch never had that hole: its error is written ONTO the projected
  // bubble, which already carries the items.
  let lastState: ConversationViewState | undefined;
  try {
    if (slack) {
      ui.setTypingIndicator(true);
    } else {
      ui.updateMessages((prev) => [
        ...prev,
        {
          id: assistantId,
          role: "assistant",
          content: "",
          thoughtGroups: [],
          parts: [],
          liveStatus: "Thinking",
          ...(authorUserId ? { authorUserId } : {}),
        },
      ]);
    }

    // Track whether any wire event arrived — the retry below only covers a
    // pre-stream network failure; a mid-stream failure is resumed by
    // streamAssistantTurn itself via the durable-log tail.
    let anyEventSeen = false;
    // Widget refreshes fire ONCE per toolCallId across the whole turn — a
    // durable-log resume replays completed TOOL_CALL_ENDs, and side effects
    // are not covered by the reducer's fold idempotence.
    const widgetRefreshFired = new Set<string>();
    const drive = () =>
      streamAssistantTurn({
        threadId: options.threadId,
        messages: options.messages,
        slackMode: slack,
        // cinatra#2932 — carried on the initial attempt AND the retry, so a
        // transport hiccup cannot silently drop the person's binding and turn a
        // bound message into an unbound one.
        ...(options.boundCard ? { boundCard: options.boundCard } : {}),
        // Propagated on BOTH the initial attempt and the retry (this closure
        // is re-invoked for the retry-once path) so the producer endpoint +
        // assistant selector are never silently downgraded to the default
        // @cinatra turn.
        ...(options.endpoint ? { endpoint: options.endpoint } : {}),
        ...(options.assistant ? { assistant: options.assistant } : {}),
        // Same reason: a retry must assert the SAME container, or the retried
        // turn would home the thread in the default instead (cinatra#2650).
        ...(options.chatContainer ? { chatContainer: options.chatContainer } : {}),
        // Same reason again, and it is the load-bearing one on a broker surface
        // (cinatra#2683): a retry that silently dropped the credential would
        // re-issue the turn with NO proof — and, without `credentials: "omit"`
        // carried alongside, would re-issue it under whatever ambient Cinatra
        // cookie happens to be in that browser. Both travel together, on every
        // attempt, or neither does.
        ...(options.authHeaders ? { authHeaders: options.authHeaders } : {}),
        ...(options.credentialsMode ? { credentialsMode: options.credentialsMode } : {}),
        signal,
        isPromptGone: options.isPromptGone,
        onState: (state) => {
          anyEventSeen = true;
          lastState = state;
          if (slack) return; // whole-turn atomic reveal below
          ui.updateMessages((prev) =>
            prev.map((msg) =>
              msg.id === assistantId
                ? projectConversationMessage(state, { assistantId, authorUserId })
                : msg,
            ),
          );
        },
        onEvent: (event, state) => {
          // THE SERVER'S OWN NAME FOR THIS TURN, as soon as the wire carries it
          // (cinatra#2823 S9j). Reported for EVERY mode — Slack above all, since
          // Slack is the mode that lets a user edit while a turn streams, and a
          // turn removed mid-stream has no other identity the server can act on.
          // `onEvent` fires on the same fold as `onState` (see `emit`), so this
          // is live rather than end-of-turn; the port is idempotent about it.
          if (state.runId) ui.noteRunId?.(state.runId);
          // TOOL_CALL_END carries only the id; the name resolves from the
          // folded state (TOOL_CALL_START recorded it).
          // THE CARD-REPLACEMENT ANNOUNCEMENT (cinatra#2853). Read off the
          // EVENT rather than the folded state, for the reason the reducer
          // states where it consumes it: it is not content, so it is not IN the
          // folded state. Guarded and total — an announcement the port does not
          // want, or a payload that is not one, is simply not delivered.
          if (event.type === "DATA_PART" && ui.onLifecycleCardReplaced) {
            if (isLifecycleCardReplacementDataPart(event.data)) {
              ui.onLifecycleCardReplaced({
                supersededRef: event.data.supersededRef,
                replacementRef: event.data.ref,
              });
            }
          }
          if (event.type === "TOOL_CALL_END" && !widgetRefreshFired.has(event.toolCallId)) {
            const name = state.message.thoughtGroups[0]?.toolCalls.find(
              (tc) => tc.id === event.toolCallId,
            )?.name;
            if (name && ui.isWidgetRefreshTool(name)) {
              widgetRefreshFired.add(event.toolCallId);
              ui.onWidgetRefresh();
            }
          }
        },
      });

    let finalState: ConversationViewState;
    try {
      finalState = await drive();
    } catch (err) {
      if (signal.aborted || anyEventSeen) throw err;
      // Network error before any event (TypeError: Failed to fetch) — wait
      // briefly and retry once, mirroring the legacy driver's handling of
      // Turbopack's lazy-compilation window.
      if (!(err instanceof TypeError)) throw err;
      await new Promise((resolve) => setTimeout(resolve, 3000));
      if (signal.aborted) throw err;
      finalState = await drive();
    }

    // Slack mode: reveal the fully reduced turn in one atomic write. The
    // projection deliberately omits `parts` (the pinned Slack layout).
    if (slack) {
      const revealed = projectConversationMessage(finalState, {
        assistantId,
        authorUserId,
        slackMode: true,
      });
      // A turn is revealed when it has anything to show. Text, a thought group
      // and an error were the whole test until cinatra#2825 (S9l): a turn whose
      // ONLY content is a lifecycle card passed all three and was dropped, so
      // the reader never saw a decision that was waiting for them.
      if (
        revealed.content.length > 0 ||
        (revealed.thoughtGroups?.length ?? 0) > 0 ||
        revealed.error ||
        turnCarriesLifecycleItems(revealed)
      ) {
        ui.updateMessages((prev) => [...prev, revealed]);
      }
    }
  } catch (error) {
    // Internal error boundary — never rethrow (void-dispatched by callers).
    if (error instanceof Error && error.name === "AbortError") {
      // Stop button or thread switch — clean exit, no toast.
    } else {
      const rawError =
        error instanceof Error ? error.stack ?? error.message : "Something went wrong.";
      const message = error instanceof Error ? error.message : "Something went wrong.";
      if (!slack) {
        ui.updateMessages((prev) =>
          prev.map((msg) =>
            msg.id === assistantId ? { ...msg, error: message, errorRaw: rawError } : msg,
          ),
        );
      } else {
        caughtError = message;
      }
    }
  } finally {
    if (slack) {
      ui.setTypingIndicator(false);
      if (caughtError) {
        // The error bubble keeps this turn's LIFECYCLE ITEMS (cinatra#2825,
        // S9l). The pinned error shape is otherwise unchanged — no text, no
        // thought groups — because a stream that failed has nothing to say; what
        // it may still be holding is a decision, and an unrelated transport
        // failure must not be what hides it. A turn that produced none (the
        // failure-before-any-event case) serializes exactly as before.
        const carried = lastState
          ? projectConversationMessage(lastState, {
              assistantId,
              ...(authorUserId ? { authorUserId } : {}),
              slackMode: true,
            })
          : null;
        const lifecycleItems = carried
          ? {
              ...(carried.dataParts ? { dataParts: carried.dataParts } : {}),
              ...(carried.lifecycleParts ? { lifecycleParts: carried.lifecycleParts } : {}),
            }
          : {};
        ui.updateMessages((prev) => {
          const alreadyInserted = prev.some((m) => m.id === assistantId);
          if (alreadyInserted) return prev;
          return [
            ...prev,
            {
              id: assistantId,
              role: "assistant" as const,
              content: "",
              ...lifecycleItems,
              error: caughtError,
            },
          ];
        });
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Thread persistence fetch helpers — absorbed from chat-persistence.ts
// ---------------------------------------------------------------------------
// Moved here VERBATIM (cinatra#918 extracted them from chat-page; cinatra#1218
// co-locates them with the stream client so the locked /chat route-graph
// budget stays flat through the cutover transition — one module replaces one).
//
// As of cinatra#1218 (predecessor 1 of the bespoke-wire delete stage) these
// target the FIRST-CLASS /api/assistants/threads persistence surface — the
// assistants handlers reproduce the legacy authz/session matrix exactly. The
// legacy /api/chat/{save,threads,thread/:id} subroutes were deleted by the
// delete stage itself.
//
// Plain fetch instead of a Next.js server action — avoids the RSC re-render
// that server actions trigger, which caused a corrective navigation (visible
// "page reload") when the URL had been changed via pushState while Next.js's
// internal router state still pointed at the old route. Keeping this
// fetch-based is a hard requirement (the reload regression must not return).

export const MAX_STORED_THREADS = 50;

export function generateId() {
  return crypto.randomUUID();
}

export function deriveThreadTitle(firstUserMessage: string) {
  const cleaned = firstUserMessage.replace(/\n/g, " ").trim();
  return cleaned.length > 60 ? `${cleaned.slice(0, 57)}...` : cleaned;
}

export function extractAgentName(text: string): string | null {
  const match = text.match(/the agent'?s?\s+name\s+is[:\s]+([^\n.!?,]+)/i);
  const name = match?.[1]?.trim();
  return name && name.length > 0 ? name : null;
}

/**
 * HOW LONG ONE THREAD SAVE MAY STAY OPEN before it is abandoned (cinatra#2823
 * S9j, convergence round 4 finding 3).
 *
 * A browser applies NO default timeout to `fetch`, and these saves are now
 * CHAINED per thread, so an unbounded request is not just one lost save: it is
 * every later save for that thread, for the life of the tab, and `editAndResend`
 * awaits that chain. The bound is what makes "the chain slot settles" true.
 *
 * 30 seconds, because the bound has to sit ABOVE any save that could still
 * succeed and BELOW the point where waiting is pointless. A whole-transcript
 * POST carries the entire thread over whatever uplink the reader has and the
 * route commits it in one transaction, so a slow-but-live save is measured in
 * seconds, not tens of them, and a request still open at 30s is one whose
 * connection is gone rather than one that is working. It is a UX-and-liveness
 * bound, chosen for that shape — not a number read off a server ceiling, and it
 * is deliberately generous so that abandoning a save that WOULD have returned
 * stays rare. The cost of being wrong is small in both directions: an abandoned
 * save that would have landed is re-issued by the next real activity (the
 * baseline advances only on a save that landed), and the edit path reports the
 * failure on its never-blank bubble instead of hanging.
 *
 * THE RESIDUAL, STATED RATHER THAN IMPLIED (codex, on this change). An abort
 * stops this client READING the response; it does not stop the server committing
 * the request it already holds. So ANY attempt this bound abandons — an ordinary
 * save, a user-message save, a gate-ack save, or either attempt of the truncation
 * intent — may still commit AFTER the saves the chain issued behind it. Two
 * consequences, both real: an older whole-transcript body can overwrite newer
 * content (and carry an older `updatedAt` with it), and any abandoned save that
 * asserts NO truncation — the ordinary one, the user-message one, the gate-ack
 * one — can re-create the mirror rows a later intent removed, because its stale
 * body still carries them. The intent's `attempts` retry does not make its two
 * attempts race EACH OTHER — they carry the same body, so their order between
 * themselves cannot matter — but a timed-out first attempt is in this residual
 * like every other abandoned request, and issuing a second attempt WIDENS the
 * window in which the first can land late.
 *
 * IT IS NOT CLOSED HERE, and the reason is that closing it is a change to the
 * save CONTRACT: it needs a server-side fence — a per-thread write version the
 * route rejects a stale save against — which no client-side bound can stand in
 * for, and which nothing in this leg is allowed to introduce. The bound is still
 * the right trade: without it the wedge is CERTAIN and permanent for the tab,
 * while this needs a connection that hangs past 30s AND a server that commits it
 * late AND another save inside that window.
 */
export const CHAT_THREAD_SAVE_TIMEOUT_MS = 30_000;

/**
 * The project a new chat was opened in, by the id of the chat (cinatra#7070).
 *
 * The request that stores a new chat records its scopes for good, and only a save
 * names the project. So every save names it until one is accepted, and the turns
 * of the chat wait for that. After it no save names the project: a save that does
 * moves the chat there, and is refused once the person may no longer read it. A
 * chat that is never stored stays in here until the page is loaded again: the
 * person can still come back to it and send the next message.
 */
const newChatProjects = new Map<string, { projectId: string; stored: Promise<void>; noteStored: () => void }>();

export function openNewChatInProject(threadId: string, projectId: string): void {
  let noteStored = () => {};
  const stored = new Promise<void>((resolve) => { noteStored = resolve; });
  newChatProjects.set(threadId, { projectId, stored, noteStored });
}

/**
 * Waits for the first accepted save, or for the end of all saves that were issued
 * before this turn. They are sent one after the other, and each try ends at the
 * latest after `CHAT_THREAD_SAVE_TIMEOUT_MS`.
 *
 * Much can happen to the message meanwhile, so the turn is sent only when the
 * person has not stopped it and still wants it (`isPromptGone`). Both end it without
 * a word, like every stopped turn. Without an accepted save it fails as a refused
 * turn does, and the next message saves the chat again.
 */
async function firstSaveOfNewChat(threadId: string, signal: AbortSignal, isPromptGone?: () => boolean): Promise<void> {
  await Promise.race([
    newChatProjects.get(threadId)?.stored,
    chatThreadSaveChains.get(threadId),
    new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true })),
  ]);
  signal.throwIfAborted();
  if (isPromptGone?.()) throw Object.assign(new Error("The message is gone."), { name: "AbortError" });
  if (newChatProjects.has(threadId)) throw new Error(GENERIC_TURN_REJECTION);
}

/**
 * POST one whole-transcript thread save.
 *
 * A NON-OK RESPONSE IS A FAILURE, and it says so (cinatra#2823 S9j). A redirected one is too.
 * It used to resolve on any response at all, so "the save landed" and "the
 * server rejected it" were the same value to every caller. That is tolerable for
 * a best-effort save whose caller only logs, and it is NOT tolerable for the
 * TRUNCATION INTENT (`removedMessageIds`), which is the one save whose success
 * the edit path has to be able to wait on before it does anything irreversible.
 * Every pre-existing caller already `.catch()`es this, so the only behaviour
 * change is that a rejected save is now visible to a caller that wants to look.
 *
 * AND IT ALWAYS SETTLES: the POST is bound by `CHAT_THREAD_SAVE_TIMEOUT_MS`. The
 * signal is built here rather than taken from a caller, because the bound is a
 * property of this save and not of the surface issuing it; `timeoutMs` exists so
 * an arm can state the bound in test time rather than wall time.
 */
export async function saveChatThreadViaFetch(
  thread: Record<string, unknown> & { id: string },
  options?: { timeoutMs?: number },
): Promise<void> {
  const timeoutMs = options?.timeoutMs ?? CHAT_THREAD_SAVE_TIMEOUT_MS;
  // A controller plus a cleared timer, not `AbortSignal.timeout`: the same
  // bound, in every runtime this bundle reaches, and with the timer provably
  // gone the moment the request settles rather than left to be collected.
  const bound = new AbortController();
  const expire = setTimeout(
    () => bound.abort(new Error(`saveChatThread: POST /api/assistants/threads timed out after ${timeoutMs}ms`)),
    timeoutMs,
  );
  try {
    const res = await fetch("/api/assistants/threads", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectId: newChatProjects.get(thread.id)?.projectId, ...thread }),
      signal: bound.signal,
    });
    // The sign-in page that an ended session is sent on to stores nothing, whatever it answers.
    if (!res.ok || res.redirected) {
      throw new Error(`saveChatThread: POST /api/assistants/threads returned ${res.status}${res.redirected ? " after a redirect" : ""}`);
    }
    newChatProjects.get(thread.id)?.noteStored();
    newChatProjects.delete(thread.id);
  } finally {
    clearTimeout(expire);
  }
}

/**
 * The per-thread SAVE CHAIN (cinatra#2823 S9j).
 *
 * WHY ORDER IS A CORRECTNESS PROPERTY AND NOT A PREFERENCE. Every /chat save
 * posts the WHOLE transcript, and the server reconciles it by DELETING the
 * mirror rows the payload no longer carries. Exactly one save also carries an
 * explicit TRUNCATION INTENT — `editAndResend`'s `removedMessageIds` — and the
 * server reads the removed turns' identity OUT OF THE VERY ROWS that DELETE
 * removes. So a plain save from the same tab, carrying the same truncated
 * transcript and asserting nothing, DESTROYS the evidence the intent needs: if
 * it commits first, the intent arrives to an empty `removed` set, tombstones
 * nothing, and the turn the user deliberately edited away folds back in on the
 * next reload. Permanently.
 *
 * Concurrent `fetch`es have no order, so "issued first" did not mean "committed
 * first". Chaining them per thread makes it mean that: a save is not POSTed until
 * the previous save to that thread has settled, so same-tab saves commit in the
 * order the surface issued them.
 *
 * KEYED PER THREAD, not globally — two threads have no reconcile in common and
 * serialising them would only add latency. The chain entry is dropped once its
 * tail settles, so the map holds only threads with saves in flight.
 *
 * `attempts` retries INSIDE the chained slot rather than by re-enqueuing, so a
 * retry cannot end up behind a save that was issued after it — which for the
 * truncation intent would put it back in exactly the losing position.
 *
 * The returned promise REJECTS when the save ultimately failed (see above). The
 * chain itself never rejects, so one failed save cannot poison the thread's
 * later ones.
 *
 * EVERY SLOT SETTLES, which is what makes the chain safe to queue behind. Each
 * POST is bound by `CHAT_THREAD_SAVE_TIMEOUT_MS` (convergence round 4, finding 3):
 * without it a single hung connection wedged this thread's persistence — and the
 * edit that awaits it — for the life of the tab.
 */
const chatThreadSaveChains = new Map<string, Promise<void>>();

export function saveChatThreadInOrder(
  thread: Record<string, unknown> & { id: string },
  options?: { attempts?: number; timeoutMs?: number },
): Promise<void> {
  const attempts = Math.max(1, options?.attempts ?? 1);
  const prior = chatThreadSaveChains.get(thread.id) ?? Promise.resolve();
  const result = prior.then(async () => {
    let lastError: unknown;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        await saveChatThreadViaFetch(thread, { timeoutMs: options?.timeoutMs });
        return;
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError;
  });
  const forget = () => {
    if (chatThreadSaveChains.get(thread.id) === tail) chatThreadSaveChains.delete(thread.id);
  };
  const tail: Promise<void> = result.then(forget, forget);
  chatThreadSaveChains.set(thread.id, tail);
  return result;
}

export async function fetchThreadByIdViaFetch(threadId: string): Promise<Record<string, unknown> | null> {
  const res = await fetch(`/api/assistants/threads/${threadId}`);
  if (!res.ok) return null;
  return res.json() as Promise<Record<string, unknown> | null>;
}

export async function fetchThreadListViaFetch(): Promise<UiThreadSummary[]> {
  const res = await fetch("/api/assistants/threads");
  if (!res.ok) return [];
  return res.json() as Promise<UiThreadSummary[]>;
}

export async function fetchThreadList(): Promise<UiThreadSummary[]> {
  try {
    const list = await fetchThreadListViaFetch();
    return list.slice(0, MAX_STORED_THREADS);
  } catch {
    return [];
  }
}

export async function fetchThreadById(threadId: string): Promise<UiThread | null> {
  try {
    return await fetchThreadByIdViaFetch(threadId) as UiThread | null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Attachment upload (moved VERBATIM from chat-page.tsx by cinatra#1218 —
// plain-fetch client transport belongs in this seam; chat-page.tsx is a
// tracked file-size bottleneck at its ceiling).
// ---------------------------------------------------------------------------

/** One upload that the server (or transport) refused, surfaced to the user
 *  instead of being silently dropped (cinatra#1890 — the "chat silent-drop
 *  failure"). A `415` refusal for an unsupported MIME carries `marketplaceHref`
 *  (the "install a type that accepts this" recourse deep link). Other failures
 *  (413 too large, 5xx, network) carry no link — nothing to install. */
export type ChatAttachmentRefusal = {
  filename: string;
  /** The refused MIME, echoed by the server when known. */
  mime?: string;
  /** HTTP status (0 for a network/parse failure). */
  status: number;
  /** Human-readable reason for the refusal surface. */
  message: string;
  /** Marketplace deep link for the refused MIME — present only when installing
   *  a type is the recourse (a `no_type` 415). */
  marketplaceHref?: string;
};

export type UploadChatAttachmentsResult = {
  /** Successfully uploaded, enriched attachment refs. */
  refs: LlmAttachmentRef[];
  /** Per-file refusals to surface in the thread. Empty on full success. */
  refusals: ChatAttachmentRefusal[];
};

/** Is the id the same in a header and in a web address? Only then does the page ask for
 *  the file to belong to the chat (cinatra#7751). The upload route checks it again. */
const isPlainThreadId = (id: string): boolean =>
  id.length <= 256 && encodeURIComponent(id) === id && id !== "." && id !== "..";

export type UploadChatAttachmentsOptions = {
  /** The active chat thread id — sent as `X-Artifact-Chat-Thread-Id` so the
   *  server's classifier-signals composer captures the conversation context.
   *  Omitted (or absent thread) means no thread context is captured; the upload
   *  still succeeds. */
  threadId?: string;
  /**
   * The BROKER seam (cinatra#2683, epic #2564 S8f) — the same pair the turn
   * driver takes, for the same reason, so an attachment and the turn it rides on
   * prove who is asking in exactly one way.
   *
   * Absent ⇒ the first-party cookie upload, byte-identical to before.
   * Present ⇒ the headers are built AT CALL TIME from the host's closure-held
   * tokens and `credentialsMode: "omit"` is load-bearing: this endpoint is
   * same-origin to the embed frame, so an ambient cookie would file the reader's
   * attachment into whoever else's account is signed in on that browser.
   */
  authHeaders?: () => Record<string, string>;
  credentialsMode?: "include" | "omit";
};

/** Upload picked files to /api/artifacts/upload.
 *
 *  Sends `X-Artifact-Chat-Thread-Id` when a thread id is supplied so the
 *  server captures chat context into the upload's classifier signals
 *  (cinatra#1890). Returns BOTH the enriched refs AND per-file refusals — a
 *  refused upload is no longer swallowed silently; the caller surfaces it with
 *  recourse. */
export async function uploadChatAttachments(
  files: File[],
  options: UploadChatAttachmentsOptions = {},
): Promise<UploadChatAttachmentsResult> {
  const refs: LlmAttachmentRef[] = [];
  const refusals: ChatAttachmentRefusal[] = [];
  const threadId =
    typeof options.threadId === "string" && options.threadId.length > 0
      ? options.threadId
      : undefined;
  for (const file of files) {
    try {
      const r = await fetch("/api/artifacts/upload", {
        method: "POST",
        credentials: options.credentialsMode ?? "include",
        headers: {
          "Content-Type": file.type || "application/octet-stream",
          "X-Artifact-Filename": file.name,
          "X-Artifact-Title": file.name,
          // Opt-in chat-context signal — only when a thread id is known.
          ...(threadId ? { "X-Artifact-Chat-Thread-Id": threadId } : {}),
          // The file belongs to the project of this chat. Without it the file is private.
          ...(threadId && isPlainThreadId(threadId) ? { "X-Artifact-In-Chat": "1" } : {}),
          // Built at call time, never held — see the options doc.
          ...(options.authHeaders?.() ?? {}),
        },
        body: file,
      });
      const j = (await r.json().catch(() => null)) as
        | {
            ok?: boolean;
            ref?: LlmAttachmentRef;
            error?: string;
            mime?: string;
            marketplaceHref?: string;
          }
        | null;
      if (r.ok && j?.ok && j.ref) {
        // The server's ArtifactRef is the minimal {artifactId,
        // representationRevisionId, digest, mime, originKind} shape.
        // Enrich with the original File metadata so the host-side
        // providerUpload (attachment-resolver-ports.ts) can pass a
        // real filename to OpenAI/Anthropic/Gemini Files-API
        // — otherwise it falls back to ref.artifactId (a UUID),
        // and OpenAI rejects the file with "context stuffing file
        // type ... but got none" because the .pdf extension is lost.
        refs.push({
          ...j.ref,
          filename: file.name,
          title: file.name,
          size: file.size,
        });
      } else {
        // A refused/failed upload is SURFACED, not swallowed (cinatra#1890).
        // A 415 WITH a marketplaceHref is the "no installed type accepts this"
        // recourse case; a 415 WITHOUT one (e.g. an AMBIGUOUS refusal — multiple
        // types accept it) must NOT claim no type accepts it, so the copy falls
        // back to the server's reason / neutral wording.
        refusals.push({
          filename: file.name,
          status: r.status,
          mime: j?.mime ?? (file.type || undefined),
          message: refusalMessageFor(
            r.status,
            file.name,
            j?.error,
            !!j?.marketplaceHref,
          ),
          ...(j?.marketplaceHref ? { marketplaceHref: j.marketplaceHref } : {}),
        });
      }
    } catch {
      // Network/parse failures still surface a refusal so the user knows the
      // file did not attach (no marketplace link — nothing to install).
      refusals.push({
        filename: file.name,
        status: 0,
        mime: file.type || undefined,
        message: `"${file.name}" could not be uploaded (network error). Try again.`,
      });
    }
  }
  return { refs, refusals };
}

/** Human-readable refusal copy per HTTP status. Keeps the transport module the
 *  single source of the refusal wording so the UI stays presentation-only. */
function refusalMessageFor(
  status: number,
  filename: string,
  serverError?: string,
  hasInstallRecourse = false,
): string {
  if (status === 415) {
    // Only claim "no installed type accepts it" when installing a type is the
    // actual recourse (the server offered a marketplace link). Otherwise
    // (ambiguous / no-MIME) prefer the server reason or neutral copy.
    if (hasInstallRecourse) {
      return `"${filename}" can't be attached — no installed type accepts this file format.`;
    }
    return serverError
      ? `"${filename}" can't be attached: ${serverError}`
      : `"${filename}" can't be attached — this file type isn't supported here.`;
  }
  if (status === 413) {
    return `"${filename}" is too large to attach.`;
  }
  if (status === 401 || status === 403) {
    return `"${filename}" could not be attached — you are not authorized to upload here.`;
  }
  return serverError
    ? `"${filename}" could not be attached: ${serverError}`
    : `"${filename}" could not be attached. Try again.`;
}
