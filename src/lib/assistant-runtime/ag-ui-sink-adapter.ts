// ---------------------------------------------------------------------------
// Bespoke-sink → AG-UI producer adapter (cinatra#1218, epic #1216 S2).
// ---------------------------------------------------------------------------
// `runAssistantTurn` (the #1037 P2 assistant runtime) emits the BESPOKE sink
// vocabulary — `text` / `thinking_start` / `thinking_end` / `tool_call` /
// `tool_result` / `citations` / `error` / `done` — via its `send(event, data)`
// ChatStreamSink. This adapter wraps a durable-log `publish(AgUiEvent)` into
// that sink shape, mapping the bespoke vocabulary onto the S1 AG-UI event
// union (@cinatra-ai/agent-ui-protocol) so the runtime becomes an AG-UI
// producer WITHOUT the runtime module changing (keeping the locked /api/mcp
// route graph flat — the runtime is reachable from the MCP chat handlers).
//
// The mapping is the EXACT inverse the S3 reducer contract ratifies
// (packages/chat/src/renderer/ag-ui-reducer.ts — "the bespoke → AG-UI mapping
// gaps"):
//   text            → TEXT_MESSAGE_START (fresh per-segment messageId) +
//                     TEXT_MESSAGE_CONTENT deltas
//   tool_call       → seal any open text segment (TEXT_MESSAGE_END), then
//                     TOOL_CALL_START { toolCallId, toolCallName }
//   tool_result     → TOOL_CALL_END { toolCallId } — deliberately NO
//                     resultLabel/serverLabel/result payload (the ratified
//                     gap: chip labels derive from the tool NAME client-side);
//                     when the tool is `agent_run` and its result carries a
//                     runId, a `DATA_PART { kind: "agent_run", toolCallId,
//                     runId }` follows so the client pins the inline run card
//                     (NEVER from TOOL_CALL_END — the reducer contract).
//   thinking_start/ → dropped: AG-UI has no thinking frames. The tool-round
//   thinking_end      paragraph separator keys on TOOL_CALL_END client-side.
//                     A tool_result carrying the RESERVED lifecycle-view
//                     envelope from the allowlisted cinatra self-MCP (server,
//                     tool) tuple additionally emits a `DATA_PART { viewType,
//                     schemaVersion, ref }` — an opaque ref, never content
//                     (cinatra#2565; see ./lifecycle-view-envelope) — stamped
//                     with the PRODUCING `toolCallId` on the event (cinatra#2827)
//                     so the client can fold the card into the ordered trace at
//                     that call rather than after the turn. Every DATA_PART but
//                     `citations` is ALSO kept in the durable content
//                     (cinatra#2823 S9j), because a card the wire carries and
//                     the durable row drops is a card that renders live and is
//                     gone after a reload.
//   citations       → DATA_PART { kind: "citations", citations }
//   error           → seal open text, RUN_ERROR (terminal)
//   done            → seal open text, RUN_FINISHED (terminal)
//
// FRESH SEGMENT IDS (parity-critical): the reducer permanently seals a
// messageId at TEXT_MESSAGE_END — a replayed START for a sealed id is a no-op.
// So every text segment after a seal gets a NEW messageId
// (`${runId}#t<n>`); reusing one id would silently drop all post-tool text.
//
// TERMINAL EXACTLY-ONCE: the first terminal (RUN_ERROR / RUN_FINISHED) wins;
// every later sink event is ignored (the runtime's `catch` can follow its own
// `error` with nothing else, and `done` after `error` must not resurrect the
// run). The ROUTE owns the guarantee that a terminal is always published:
// `ensureTerminal()` covers runtime paths that return without `done` (the
// explicit-dispatch short-circuits and the pre-`try` error returns).
//
// SERIALIZED, AWAITED PUBLISHES: sink calls are synchronous (the runtime fires
// them from stream callbacks); publishes are chained so the durable log
// receives events IN ORDER. A publish failure marks the adapter broken —
// `drain()` rethrows it so the route can surface a transport-level failure
// instead of hanging a subscriber that will never see a terminal frame.
//
// Pure module: no imports beyond the S1 event types. Unit-tested in
// __tests__/ag-ui-sink-adapter.test.ts and exercised end-to-end by the S2
// parity gate (__tests__/ag-ui-cutover-parity.test.ts).
// ---------------------------------------------------------------------------

import type { AgUiEvent } from "@cinatra-ai/agent-ui-protocol";
import {
  LIFECYCLE_CARD_REPLACEMENT_PART_KIND,
  buildConfirmationInterrupt,
  buildInterruptedRunFinished,
  type AgUiInterrupt,
} from "@cinatra-ai/agent-ui-protocol";
import {
  LIFECYCLE_PRODUCER_SERVER_LABEL,
  recognizeLifecycleReplacementAnnouncement,
  recognizeLifecycleViewEnvelope,
  type LifecycleViewDataPart,
} from "./lifecycle-view-envelope";

export type AgUiPublish = (event: AgUiEvent) => Promise<void>;

/** Durable per-turn content the adapter accumulates from the bespoke sink for
 *  structured persistence (cinatra#1037 P5.6 drop-history PR1 EXPAND). Written
 *  to `assistant_turns.content` by the route at terminal so a NEW conversation's
 *  assistant turn survives in Postgres, not only in the bounded/lossy Redis log.
 *  `content` is the concatenated assistant text; `parts` is the ordered render
 *  trace (text / tool-call / tool-result / citations) — more than terminal text,
 *  as the design requires; `dataParts` is the turn's minted renderable views
 *  (cinatra#2823 S9j), without which a lifecycle card has nothing to be redrawn
 *  from after a reload. */
export type AgUiTurnDurableContent = {
  format: "assistant-turn-v1";
  role: "assistant";
  content: string;
  parts: Array<Record<string, unknown>>;
  /**
   * The structured `DATA_PART` payloads this turn minted, in emission order
   * (cinatra#2823, epic #2784 S9j) — the persistence half of the lifecycle-card
   * bridge.
   *
   * WHY IT HAS TO BE HERE. The sink mints a lifecycle card's DATA_PART from the
   * SAME tool result it captures durably two lines above, but the durable row
   * used to keep only `content` + `parts`. So the card existed on the wire and
   * nowhere else: live it rendered, and after a reload — no Redis, no client
   * memory — there was nothing left to render it FROM. The payload is a bounded
   * opaque REF, never content, so persisting it stores a pointer whose state is
   * re-resolved server-side against the reader on every mount.
   *
   * CITATIONS ARE DELIBERATELY ABSENT. They are the one DATA_PART that already
   * has a durable home — an ordered `citations` entry in `parts`, written so the
   * text/citations/text boundary survives. Capturing them twice would project
   * one turn's sources into two renders.
   *
   * OMITTED WHEN EMPTY, so a turn that minted none serializes byte-identically
   * to what it serialized before this field existed.
   */
  dataParts?: Array<Record<string, unknown>>;
  /**
   * The PRODUCING SLOT of each entry in `dataParts`, positionally aligned with
   * it (cinatra#2823 S9j) — the `toolCallId` the event carried,
   * or `null` for an entry that named no call.
   *
   * OUT OF BAND, AND THAT IS THE WHOLE POINT. The slot may not go INSIDE the
   * view payload: `dataParts[i]` has to stay the byte-identical strict
   * `{ viewType, schemaVersion, ref }` object a `.strict()` parser accepts on
   * re-read, and a slot written into it would be re-emitted AS PAYLOAD on reload
   * and rejected there. So it rides a sibling array, which the reload projection
   * consumes and never re-emits — the same separation the live wire already
   * makes, where the stamp rides the EVENT and never `data`
   * (`DataPartEvent.toolCallId`).
   *
   * Without it a reloaded card kept its content and lost its position: the live
   * render draws it inside its producing step (S9i, #2879) and the reload drew it
   * after the turn. #2879 named that follow-up; this field is its durable half.
   *
   * OMITTED unless at least one entry is stamped, so a turn whose DATA_PARTs
   * named no call persists byte-identically to what it persisted before this
   * field existed.
   */
  dataPartSlots?: Array<string | null>;
  /**
   * WHO DELIVERED each entry in `dataParts`, positionally aligned with it
   * (cinatra#2930, epic #2926 W3).
   *
   *   `platform_injected` — the run reached a moment and the platform wrote the
   *     card into this turn. No model was asked and none could withhold it.
   *   `tool_represented`  — a "show me" tool brought the card back into view.
   *   `null`              — a part that is not a lifecycle view (the `agent_run`
   *     pointer), which has no delivery to record.
   *
   * OUT OF BAND, for exactly the reason `dataPartSlots` is: `dataParts[i]` has
   * to stay the byte-identical strict `{ viewType, schemaVersion, ref }` object a
   * `.strict()` parser accepts on re-read, so a provenance written into it would
   * be re-emitted AS PAYLOAD on reload and rejected there.
   *
   * WHY IT IS RECORDED AT ALL. The plan keeps the pull tools and keeps them
   * second — "recorded as exactly that" — and a delivery nobody wrote down is a
   * delivery nobody can tell apart afterwards: the injected card and the
   * re-presented one are the same card, and only the record says which arrived.
   *
   * OMITTED unless at least one entry has one, so a turn that minted no
   * lifecycle view persists byte-identically to what it persisted before this
   * field existed.
   */
  dataPartProvenance?: Array<string | null>;
};

export type AgUiSinkAdapter = {
  /** ChatStreamSink-shaped sink to hand to `runAssistantTurn`. */
  send: (event: string, data: unknown) => void;
  /** Publish RUN_STARTED. Call once, before the runtime runs. */
  start: () => void;
  /**
   * Guarantee exactly one terminal frame: publishes RUN_ERROR(message) when
   * given a message, else RUN_FINISHED — unless a terminal was already
   * emitted. Call after the runtime resolves (covers `done`-less returns) or
   * throws.
   */
  ensureTerminal: (errorMessage?: string, errorCode?: string) => void;
  /**
   * Await every queued publish. Rethrows the FIRST publish failure (the
   * durable log is the wire — a lost append means subscribers never complete).
   */
  drain: () => Promise<void>;
  /** True once a terminal frame (RUN_ERROR / RUN_FINISHED) has been queued. */
  readonly terminal: boolean;
  /** "error" | "completed" once terminal; null while running. */
  readonly outcome: "completed" | "error" | null;
  /**
   * The durable content accumulated from the sink (PR1 EXPAND), or null when the
   * turn produced nothing (no text, no tool calls) — the route persists this to
   * `assistant_turns.content` at completion. Independent of the AG-UI segment
   * mapping: it captures the full assistant text, the ordered part trace, and
   * (cinatra#2823 S9j) the DATA_PART payloads the turn minted.
   */
  durableContent(): AgUiTurnDurableContent | null;
};

/**
 * The tool names whose result may carry a started run's id (cinatra#2935,
 * lifecycle-b W5d).
 *
 * DUPLICATED FROM `packages/chat/src/run-start-tool-names.ts` ON PURPOSE, and
 * machine-compared rather than trusted: this module lives in the app tree and
 * the two renderers that read the same list live in the chat package, and
 * neither vitest root resolves the other's specifier. The same dependency-free
 * doctrine the delegated tool policies use for their allowlists — a duplicated
 * literal that a test pins EQUAL in both directions cannot drift, while an
 * import only some roots can resolve fails at collection time rather than at
 * review. The pin is
 * `packages/chat/src/__tests__/run-start-tool-names.test.ts`.
 */
const RUN_START_TOOL_NAMES: readonly string[] = ["agent_run", "agent_named_start"];

function isRunStartToolName(name: unknown): boolean {
  return typeof name === "string" && RUN_START_TOOL_NAMES.includes(name);
}

/** Parse an `agent_run` tool result for the runId to pin on the run card.
 *  Mirrors the legacy client's `extractAgentRunId` (defensive: silent null). */
export function extractAgentRunIdFromResult(result: unknown): string | null {
  if (typeof result !== "string") return null;
  try {
    const parsed = JSON.parse(result) as { runId?: unknown };
    if (typeof parsed.runId === "string" && parsed.runId.length > 0) {
      return parsed.runId;
    }
  } catch {
    // Not JSON — no run pointer.
  }
  return null;
}

export function createAgUiSinkAdapter(params: {
  runId: string;
  threadId: string;
  publish: AgUiPublish;
  /** Invoked ONCE, on the FIRST publish failure (the wire is broken for this
   *  run). Lets the route abort the runtime + the log tail immediately
   *  instead of discovering the failure only at drain(). */
  onPublishFailure?: (error: unknown) => void;
  /**
   * cinatra#6324: the store reading that confirms a held tool call — true only
   * when a stored park record names this pending call, made by this turn's
   * person during this turn (`heldToolCallRecordMatches`). Without
   * it no hold is recognised: a tool result's text alone never makes one.
   */
  verifyHeldToolCall?: VerifyHeldToolCall;
}): AgUiSinkAdapter {
  const { runId, threadId, publish, onPublishFailure, verifyHeldToolCall } = params;

  let openMessageId: string | null = null;
  let segmentCounter = 0;
  let terminal = false;
  let outcome: "completed" | "error" | null = null;
  let chain: Promise<void> = Promise.resolve();
  // Durable-content accumulation (PR1 EXPAND). Independent of the AG-UI segment
  // machinery: `contentText` is every text delta concatenated; `contentParts` is
  // the ordered render trace; `openContentTextPart` is the in-progress text part
  // (a new one starts after each seal, mirroring the AG-UI segment sealing).
  let contentText = "";
  const contentParts: Array<Record<string, unknown>> = [];
  // The structured DATA_PART payloads this turn minted (cinatra#2823 S9j). See
  // `AgUiTurnDurableContent.dataParts` for why the durable row needs them and
  // why `citations` is not one of them.
  const contentDataParts: Array<Record<string, unknown>> = [];
  /** Positionally aligned with `contentDataParts` — see `dataPartSlots`. */
  const contentDataPartSlots: Array<string | null> = [];
  /** Positionally aligned with `contentDataParts` — see `dataPartProvenance`. */
  const contentDataPartProvenance: Array<string | null> = [];
  let openContentTextPart: { type: "text"; text: string } | null = null;
  // cinatra#6324: the confirmation interrupts of this turn — one per tool call
  // the cinatra server held for the person's confirmation, each confirmed by
  // its stored park record (the checks run while the turn goes on; the terminal
  // frame waits for them). A turn that has any ends with the AG-UI interrupt
  // outcome instead of success.
  const heldChecks: Array<Promise<AgUiInterrupt | null>> = [];
  // Separate broken flag: a thrown `null`/`undefined` must still trip the
  // sentinel (never keyed on the error VALUE).
  let broken = false;
  let publishError: unknown = null;

  function emit(event: AgUiEvent | (() => Promise<AgUiEvent>)): void {
    chain = chain.then(async () => {
      if (broken) return; // broken wire — stop appending
      try {
        await publish(typeof event === "function" ? await event() : event);
      } catch (err) {
        broken = true;
        publishError = err;
        try {
          onPublishFailure?.(err);
        } catch {
          // The failure hook must never break the chain.
        }
      }
    });
  }

  /**
   * Emit a DATA_PART and keep it durably, in ONE call.
   *
   * The two must not drift: a DATA_PART the wire carries and the durable row
   * does not is precisely a card that renders live and vanishes on reload
   * (cinatra#2823). Routing both through one function is what makes "the sink
   * emitted it" and "the sink kept it" the same statement rather than two
   * statements a later edit can separate. `citations` deliberately does NOT come
   * through here — it has its own ordered durable part.
   *
   * `producingToolCallId` is the SLOT STAMP (cinatra#2827 S9i): it rides the
   * EVENT and is deliberately NOT written into `data`, because the durable
   * payload has to stay the byte-identical strict `{ viewType, schemaVersion,
   * ref }` object a `.strict()` parser accepts on re-read — a slot written into
   * the payload would be re-emitted as payload on reload and rejected there.
   * The DURABLE half of the same separation is `dataPartSlots` — a sibling array
   * on the persisted content, positionally aligned with `dataParts`, which this
   * function keeps in step with `contentDataParts` so the wire's stamp and the
   * row's stamp cannot drift (#2879's named follow-up, closed here). Omitted when
   * absent, so an unstamped emit is byte-identical to what it was before the
   * field existed.
   */
  function emitDurableDataPart(
    data: Record<string, unknown>,
    producingToolCallId?: string,
    provenance?: string,
  ): void {
    contentDataParts.push(data);
    contentDataPartSlots.push(producingToolCallId ?? null);
    contentDataPartProvenance.push(provenance ?? null);
    emit({
      type: "DATA_PART",
      data,
      ...(producingToolCallId !== undefined ? { toolCallId: producingToolCallId } : {}),
      timestamp: Date.now(),
    } as AgUiEvent);
  }

  function sealOpenText(): void {
    // Seal the durable-content text part too (a new one starts on the next
    // delta) — independent of the AG-UI segment below.
    openContentTextPart = null;
    if (openMessageId === null) return;
    emit({ type: "TEXT_MESSAGE_END", messageId: openMessageId, timestamp: Date.now() });
    openMessageId = null;
  }

  function emitTerminal(kind: "finished" | "error", message?: string, code?: string): void {
    if (terminal) return;
    terminal = true;
    sealOpenText();
    if (kind === "error") {
      outcome = "error";
      emit({
        type: "RUN_ERROR",
        threadId,
        runId,
        message: message ?? "Chat request failed.",
        // S5 (cinatra#2390): the stable classification code rides the terminal
        // frame so clients can key recovery affordances on it.
        ...(code ? { code } : {}),
        timestamp: Date.now(),
      });
    } else {
      outcome = "completed";
      const checks = [...heldChecks];
      emit(async () => {
        const interrupts: AgUiInterrupt[] = [];
        for (const interrupt of await Promise.all(checks)) {
          if (interrupt && !interrupts.some((known) => known.id === interrupt.id)) interrupts.push(interrupt);
        }
        return interrupts.length > 0
          ? buildInterruptedRunFinished({ threadId, runId, interrupts, timestamp: Date.now() })
          : {
              type: "RUN_FINISHED",
              threadId,
              runId,
              status: "completed",
              timestamp: Date.now(),
            };
      });
    }
  }

  /** Checks a result that names a held call against its stored park record. */
  function noteHeldCall(id: string, d: Record<string, unknown>): void {
    // cinatra#6324: a call the cinatra server HELD for the person's
    // confirmation becomes a confirmation interrupt of this turn. The
    // result text only names a CANDIDATE pending call (bound to the cinatra
    // server label, so another server's result names none); the hold is
    // recognised only when its stored park record confirms it, so ordinary
    // tool output that imitates the text mints nothing.
    const heldCallId = recognizeHeldToolCall(d.serverLabel, d.result);
    const heldToolName = typeof d.name === "string" ? d.name : "";
    if (heldCallId && heldToolName && verifyHeldToolCall) {
      heldChecks.push(
        Promise.resolve()
          .then(() => verifyHeldToolCall({ pendingCallId: heldCallId, toolName: heldToolName, toolCallId: id }))
          .then(
            (confirmed) => (confirmed === true ? buildConfirmationInterrupt({ id: heldCallId, toolCallId: id }) : null),
            () => null,
          ),
      );
    }
  }

  function send(event: string, data: unknown): void {
    if (terminal) return; // terminal exactly-once: later sink events are ignored
    const d = (data ?? {}) as Record<string, unknown>;
    switch (event) {
      case "text": {
        const delta = typeof d.content === "string" ? d.content : "";
        if (!delta) return;
        // Durable-content accumulation (PR1 EXPAND).
        contentText += delta;
        if (openContentTextPart === null) {
          openContentTextPart = { type: "text", text: "" };
          contentParts.push(openContentTextPart);
        }
        openContentTextPart.text += delta;
        if (openMessageId === null) {
          segmentCounter += 1;
          openMessageId = `${runId}#t${segmentCounter}`;
          emit({ type: "TEXT_MESSAGE_START", messageId: openMessageId, timestamp: Date.now() });
        }
        emit({
          type: "TEXT_MESSAGE_CONTENT",
          messageId: openMessageId,
          delta,
          timestamp: Date.now(),
        });
        return;
      }
      case "tool_call": {
        const id = typeof d.id === "string" ? d.id : String(d.id ?? "");
        const name = typeof d.name === "string" ? d.name : String(d.name ?? "");
        if (!id || !name) return;
        sealOpenText();
        // Durable part is LOSSLESS at the sink boundary: capture every field the
        // sink delivers (id/name/serverLabel). Tool-call ARGUMENTS are not in the
        // bespoke sink vocabulary — the runtime's onToolCall never emits them —
        // so they cannot be captured here; that is a sink-contract limit, not a
        // persistence gap this leg introduces.
        contentParts.push({
          type: "tool_call",
          id,
          name,
          ...(d.serverLabel !== undefined ? { serverLabel: d.serverLabel } : {}),
        });
        emit({ type: "TOOL_CALL_START", toolCallId: id, toolCallName: name, timestamp: Date.now() });
        return;
      }
      case "tool_result": {
        const id = typeof d.id === "string" ? d.id : String(d.id ?? "");
        if (!id) return;
        sealOpenText();
        // Durable part keeps the FULL result payload the sink carries
        // (name/serverLabel/resultLabel/result) — the AG-UI wire drops these by
        // the ratified reducer gap, but faithful reconstruction after Redis loss
        // needs them, so durability captures them.
        contentParts.push({
          type: "tool_result",
          id,
          ...(d.name !== undefined ? { name: d.name } : {}),
          ...(d.serverLabel !== undefined ? { serverLabel: d.serverLabel } : {}),
          ...(d.resultLabel !== undefined ? { resultLabel: d.resultLabel } : {}),
          ...(d.result !== undefined ? { result: d.result } : {}),
        });
        emit({ type: "TOOL_CALL_END", toolCallId: id, timestamp: Date.now() });
        noteHeldCall(id, d);
        // agent_run results carry the spawned run's id — pinned client-side on
        // the tool_call part via DATA_PART (the reducer contract's only
        // sanctioned source for the inline-run-card runId).
        // BOTH START DOORS, not one literal (cinatra#2935, lifecycle-b W5d).
        // The widget's `agent_named_start` produces the SAME run through the
        // SAME primitive; comparing against `agent_run` alone meant a widget
        // start that succeeded and drew nothing — silence with a run behind it.
        if (isRunStartToolName(d.name)) {
          const agentRunId = extractAgentRunIdFromResult(d.result);
          if (agentRunId) {
            emitDurableDataPart({ kind: "agent_run", toolCallId: id, runId: agentRunId });
          }
        }
        // LIFECYCLE TYPED-VIEW PRODUCER (cinatra#2565): a reserved, versioned
        // envelope from the ALLOWLISTED cinatra self-MCP (server, tool) tuple
        // becomes a renderable-view DATA_PART carrying an opaque ref only. The
        // recognizer is producer-bound and never throws — an external MCP
        // server (or a model echoing an envelope through one) mints nothing.
        const lifecycleView: LifecycleViewDataPart | null =
          recognizeLifecycleViewEnvelope({
            serverLabel: d.serverLabel,
            toolName: d.name,
            result: d.result,
          });
        if (lifecycleView) {
          // SLOT IDENTITY (cinatra#2827): the producing tool call rides the
          // EVENT, never the payload — the payload stays the strict
          // `{ viewType, schemaVersion, ref }` a `.strict()` schema accepts, and
          // the client folds the card into the ordered trace at this call
          // instead of appending it after the turn. It rides the durable-emit
          // helper (cinatra#2823 S9j) so the stamp and the durable keep stay one
          // statement: this call emits the slotted card AND retains its payload.
          //
          // THE PAYLOAD IS SPELLED OUT (cinatra#2930). The recognition now
          // carries WHO produced it, and provenance is not payload: spreading
          // the answer would put a fourth key inside the strict object and the
          // reload parser would reject the card it is meant to restore. So the
          // three payload fields are named and the delivery rides beside them,
          // the same separation the slot already makes.
          emitDurableDataPart(
            {
              viewType: lifecycleView.viewType,
              schemaVersion: lifecycleView.schemaVersion,
              ref: lifecycleView.ref,
            },
            id,
            lifecycleView.provenance,
          );
        }
        // THE CARD-REPLACEMENT ANNOUNCEMENT (cinatra#2853, the second fix leg).
        //
        // A typed schedule change presses the card's own `adjust`, which
        // RE-PROPOSES — a new ref, the old one still addressable. The mounted
        // card is drawn from the old one, so the page needs to be told which ref
        // it is now looking at or it keeps offering the schedule the person just
        // asked to change. This is that word, recognized under the same
        // producer bind the view envelope takes.
        //
        // NOT DURABLE, DELIBERATELY. `emitDurableDataPart` is for what a turn
        // PRODUCED; this describes what a MOUNTED card should do now. Keeping it
        // would also put a fourth payload shape in front of the reload parser
        // for no reader: on a reload every card is drawn from the transcript's
        // own refs again, which is exactly what the card's own Adjust button
        // already leaves behind. Same-session only, same as the settle bus it
        // feeds.
        //
        // IT DRAWS NOTHING. A renderable view here would mint a SECOND card,
        // which is the defect this closes rather than the fix.
        const replaced = recognizeLifecycleReplacementAnnouncement({
          serverLabel: d.serverLabel,
          toolName: d.name,
          result: d.result,
        });
        if (replaced) {
          emit({
            type: "DATA_PART",
            data: {
              kind: LIFECYCLE_CARD_REPLACEMENT_PART_KIND,
              // `cardViewType`, never `viewType`: the renderer draws every data
              // part carrying a non-empty `viewType`, and a drawn announcement
              // IS the second card this closes. The protocol's own guard
              // refuses a payload that carries one.
              cardViewType: replaced.viewType,
              supersededRef: replaced.supersededRef,
              ref: replaced.ref,
            },
            timestamp: Date.now(),
          });
        }
        return;
      }
      case "citations": {
        // Seal ONLY the durable-content text part (not the AG-UI segment) so the
        // ordered part trace preserves the citation boundary: text A / citations
        // / text B → [text "A", citations, text "B"], not [text "AB", citations].
        // The AG-UI wire deliberately does NOT seal the text segment on citations
        // (the reducer contract keeps one open message), so we must NOT call
        // sealOpenText() here — that would emit a TEXT_MESSAGE_END and change the
        // wire. `content` (the concatenated full text) is unaffected either way.
        openContentTextPart = null;
        contentParts.push({ type: "citations", citations: d.citations ?? [] });
        emit({
          type: "DATA_PART",
          data: { kind: "citations", citations: d.citations ?? [] },
          timestamp: Date.now(),
        });
        return;
      }
      case "thinking_start":
      case "thinking_end":
        // No AG-UI equivalent (ratified mapping gap) — the client keys the
        // tool-round separator on TOOL_CALL_END.
        return;
      case "error": {
        const message = typeof d.message === "string" ? d.message : "Chat request failed.";
        const code = typeof d.code === "string" ? d.code : undefined;
        emitTerminal("error", message, code);
        return;
      }
      case "held_tool_call": {
        // The hold of a step that is not shown: the interrupt, and nothing drawn.
        if (typeof d.id === "string" && d.id) noteHeldCall(d.id, d);
        return;
      }
      case "done": {
        emitTerminal("finished");
        return;
      }
      default:
        // Unknown bespoke event — never crash the producer over vocabulary
        // drift; the durable log simply doesn't carry it.
        return;
    }
  }

  return {
    send,
    start(): void {
      emit({ type: "RUN_STARTED", threadId, runId, timestamp: Date.now() });
    },
    ensureTerminal(errorMessage?: string, errorCode?: string): void {
      emitTerminal(errorMessage !== undefined ? "error" : "finished", errorMessage, errorCode);
    },
    async drain(): Promise<void> {
      await chain;
      if (broken) {
        throw publishError instanceof Error
          ? publishError
          : new Error("assistant stream durable publish failed");
      }
    },
    get terminal(): boolean {
      return terminal;
    },
    get outcome(): "completed" | "error" | null {
      return outcome;
    },
    durableContent(): AgUiTurnDurableContent | null {
      // Nothing produced (e.g. an immediate error before any text/tool) → no
      // durable content to persist; the turn row keeps content NULL.
      //
      // A DATA_PART IS SOMETHING PRODUCED (cinatra#2930, epic #2926 W3). The
      // test used to read text and the ordered trace only, so a turn whose ONLY
      // content was an injected lifecycle card persisted NOTHING: the card
      // rendered live and was gone after a reload — the exact defect S9j was
      // filed for, reappearing on the one turn shape this wave creates. A run
      // that parks at a moment while the assistant says nothing is not an empty
      // turn; it is a turn that is entirely a card.
      if (
        contentText.length === 0 &&
        contentParts.length === 0 &&
        contentDataParts.length === 0
      ) {
        return null;
      }
      return {
        format: "assistant-turn-v1",
        role: "assistant",
        content: contentText,
        parts: contentParts,
        // Field-presence discipline: absent until populated, so a turn that
        // minted no DATA_PART persists exactly the object it persisted before
        // this field existed.
        ...(contentDataParts.length > 0 ? { dataParts: contentDataParts } : {}),
        // The slot array rides ALONGSIDE, never inside a payload, and only when
        // something was actually stamped (see `dataPartSlots`).
        ...(contentDataPartSlots.some((slot) => slot !== null)
          ? { dataPartSlots: contentDataPartSlots }
          : {}),
        // The delivery record rides alongside on the same terms (cinatra#2930).
        ...(contentDataPartProvenance.some((p) => p !== null)
          ? { dataPartProvenance: contentDataPartProvenance }
          : {}),
      };
    },
  };
}

/** Confirms a candidate held tool call against its stored park record (cinatra#6324). */
export type VerifyHeldToolCall = (input: {
  pendingCallId: string;
  toolName: string;
  toolCallId: string;
}) => Promise<boolean>;

/** The fields of a stored park record the hold check reads. */
export type HeldToolCallRecord = {
  id: string;
  callKind?: string;
  toolName: string;
  surface: string;
  userId: string;
  status: string;
  createdAt: string;
};

/** Tolerance between the app's clock (the turn start) and the store's (the
 * record's creation time). */
const HELD_RECORD_CLOCK_SKEW_MS = 30_000;

/**
 * True when the stored record is the park of this held call: a plain tool call
 * parked on the chat surface for this turn's person, still pending, and made
 * during this turn (cinatra#6324). The parked tool is not compared with the
 * tool that answered: the held call can be one that tool made inside the same
 * request. The id (random), person, surface, state and time bind the record.
 */
export function heldToolCallRecordMatches(
  record: HeldToolCallRecord | null | undefined,
  expected: { pendingCallId: string; userId: string; turnStartedAt: number },
): boolean {
  if (!record || record.id !== expected.pendingCallId) return false;
  if (record.callKind !== "tool") return false;
  if (record.surface !== "chat" || record.userId !== expected.userId || record.status !== "pending") return false;
  const createdAt = Date.parse(record.createdAt);
  return Number.isFinite(createdAt) && createdAt >= expected.turnStartedAt - HELD_RECORD_CLOCK_SKEW_MS;
}

/** The CANDIDATE pending-call id a cinatra tool call's result names, or null
 * (cinatra#6324). Never a hold by itself: `verifyHeldToolCall` confirms it
 * against the stored park record. */
export function recognizeHeldToolCall(serverLabel: unknown, result: unknown): string | null {
  if (serverLabel !== LIFECYCLE_PRODUCER_SERVER_LABEL || typeof result !== "string") return null;
  const at = result.indexOf(HELD_RESULT_PREFIX);
  if (at < 0 || at > 64) return null;
  const match = /\bpending call (cipc_[0-9a-f]{32})\b/.exec(result.slice(at));
  return match ? match[1]! : null;
}

const HELD_RESULT_PREFIX = "pending_confirmation:";
