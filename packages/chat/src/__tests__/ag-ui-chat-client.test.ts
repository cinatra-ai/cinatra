// Headless AG-UI chat client (cinatra#1218) — unit matrix.
// Drift pins (wire guard · contract-version literal · reducer view classifier)
// · SSE frame parsing · fail-closed handshake (server-executed negotiation) ·
// stream folding incl. the one-shot durable-log resume · UiMessage projection
// field-presence · the full turn driver lifecycle. The bespoke-vs-AG-UI
// equivalence lives in the S2 parity gate
// (src/lib/assistant-runtime/__tests__/ag-ui-cutover-parity.test.ts).

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AG_UI_EVENT_TYPES,
  LIFECYCLE_CARD_REPLACEMENT_PART_KIND,
} from "@cinatra-ai/agent-ui-protocol";
import type { AgUiEvent } from "@cinatra-ai/agent-ui-protocol";
import { ASSISTANT_STREAM_CONTRACT_VERSION } from "@cinatra-ai/agent-ui-protocol/contract";
import { renderableViewType } from "@cinatra-ai/agent-ui-protocol/renderable-views";
import {
  AG_UI_WIRE_EVENT_TYPES,
  CLIENT_SUPPORTED_CONTRACTS,
  __resetAssistantChatNegotiation,
  driveAssistantChatTurn,
  ensureAssistantChatWireNegotiated,
  isWireAgUiEvent,
  negotiateAssistantChatContract,
  parseSseFrame,
  projectConversationMessage,
  streamAssistantTurn,
  type AssistantChatTurnUiPort,
} from "../ag-ui-chat-client";
import { reduceAgUiEvents, renderableViewTypeOf } from "../renderer/ag-ui-reducer";
import type { UiMessage } from "../types";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  __resetAssistantChatNegotiation();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sseBody(frames: Array<{ id?: string; event: AgUiEvent }>): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const { id, event } of frames) {
        const frame = id
          ? `id: ${id}\ndata: ${JSON.stringify(event)}\n\n`
          : `data: ${JSON.stringify(event)}\n\n`;
        controller.enqueue(encoder.encode(frame));
      }
      controller.close();
    },
  });
}

function turnFrames(): Array<{ id: string; event: AgUiEvent }> {
  return [
    { id: "1-0", event: { type: "RUN_STARTED", threadId: "th1", runId: "r1" } },
    { id: "2-0", event: { type: "TEXT_MESSAGE_START", messageId: "m1" } },
    { id: "3-0", event: { type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "Hello" } },
    { id: "4-0", event: { type: "TEXT_MESSAGE_END", messageId: "m1" } },
    { id: "5-0", event: { type: "RUN_FINISHED", threadId: "th1", runId: "r1" } },
  ];
}

// ---------------------------------------------------------------------------
// Drift pins — the local mirrors stay equal to the S1 modules
// ---------------------------------------------------------------------------

describe("drift pins", () => {
  it("AG_UI_WIRE_EVENT_TYPES is EXACTLY the S1 AG_UI_EVENT_TYPES vocabulary", () => {
    expect(new Set(AG_UI_EVENT_TYPES)).toEqual(AG_UI_WIRE_EVENT_TYPES);
  });

  it("CLIENT_SUPPORTED_CONTRACTS carries the S1 contract version", () => {
    expect(CLIENT_SUPPORTED_CONTRACTS).toContain(ASSISTANT_STREAM_CONTRACT_VERSION);
  });

  it("the reducer's local renderableViewTypeOf matches the S1 classifier", () => {
    const matrix: unknown[] = [
      { viewType: "content_change_proposal", fields: [] }, // registered view
      { viewType: "totally_unknown_view" }, // unregistered view
      { viewType: "" }, // empty discriminator
      { viewType: 42 }, // non-string discriminator
      { kind: "citations", citations: [] }, // plain structural payload
      {},
      [],
      null,
      "viewType",
    ];
    for (const payload of matrix) {
      expect(renderableViewTypeOf(payload)).toBe(renderableViewType(payload));
    }
    // Hostile getter: both sides THROW (the reducer's guarded call site treats
    // a throw as "is a view" so the safe fallback renders).
    const hostile = new Proxy({}, { get() { throw new Error("trap"); } });
    expect(() => renderableViewTypeOf(hostile)).toThrow();
    expect(() => renderableViewType(hostile)).toThrow();
  });

  it("isWireAgUiEvent accepts every S1 type and rejects junk", () => {
    for (const type of AG_UI_EVENT_TYPES) {
      expect(isWireAgUiEvent({ type })).toBe(true);
    }
    expect(isWireAgUiEvent(null)).toBe(false);
    expect(isWireAgUiEvent("RUN_STARTED")).toBe(false);
    expect(isWireAgUiEvent({ type: "text" })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// SSE frame parsing
// ---------------------------------------------------------------------------

describe("parseSseFrame", () => {
  it("parses id + data frames", () => {
    expect(parseSseFrame('id: 12-0\ndata: {"type":"RUN_STARTED"}')).toEqual({
      id: "12-0",
      data: '{"type":"RUN_STARTED"}',
    });
  });
  it("returns null for keepalive comments and data-less blocks", () => {
    expect(parseSseFrame(": keepalive")).toBeNull();
    expect(parseSseFrame("id: 1-0")).toBeNull();
  });
  it("joins multiple data lines per the SSE spec", () => {
    expect(parseSseFrame("data: a\ndata: b")).toEqual({ data: "a\nb" });
  });
});

// ---------------------------------------------------------------------------
// Fail-closed capability handshake (the negotiation executes server-side; the
// client posts its hello and ENFORCES the outcome)
// ---------------------------------------------------------------------------

describe("negotiateAssistantChatContract", () => {
  it("posts the client hello and caches an ok negotiation", async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({ ok: true, contract: "1.0.0", authMode: "session", requiredViews: [] }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const first = await negotiateAssistantChatContract();
    const second = await negotiateAssistantChatContract();
    expect(first.ok).toBe(true);
    expect(second).toBe(first);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/assistants/chat/capabilities");
    expect(init.method).toBe("POST");
    const hello = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(hello).toEqual({
      supportedContracts: ["1.0.0"],
      authMode: "session",
      requiresResumable: true,
    });
  });

  it("ensureAssistantChatWireNegotiated fails CLOSED on a non-ok negotiation", async () => {
    globalThis.fetch = vi.fn(async () =>
      Response.json({
        ok: false,
        reason: "no_mutual_contract",
        clientSupported: ["1.0.0"],
        serverSupported: ["9.0.0"],
      }),
    ) as unknown as typeof fetch;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await ensureAssistantChatWireNegotiated()).toBe(false);
    expect(errorSpy).toHaveBeenCalled();
  });

  it("fails CLOSED (false) on a transport failure and does not cache it", async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValue(
        Response.json({ ok: true, contract: "1.0.0", authMode: "session", requiredViews: [] }),
      );
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await ensureAssistantChatWireNegotiated()).toBe(false);
    expect(errorSpy).toHaveBeenCalled();
    expect(await ensureAssistantChatWireNegotiated()).toBe(true); // retried
  });
});

// ---------------------------------------------------------------------------
// streamAssistantTurn — fold + resume
// ---------------------------------------------------------------------------

describe("streamAssistantTurn", () => {
  it("folds a full turn and reports every state to onState", async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(sseBody(turnFrames()), { status: 200 }),
    ) as unknown as typeof fetch;
    const states: string[] = [];
    const final = await streamAssistantTurn({
      threadId: "th1",
      messages: [{ role: "user", content: "hi" }],
      signal: new AbortController().signal,
      onState: (s) => states.push(s.status),
    });
    expect(final.status).toBe("finished");
    expect(final.message.content).toBe("Hello");
    expect(states[0]).toBe("running");
    expect(states[states.length - 1]).toBe("finished");
  });

  it("throws on a non-ok response (legacy error-message parity)", async () => {
    globalThis.fetch = vi.fn(async () => new Response("nope", { status: 500 })) as unknown as typeof fetch;
    await expect(
      streamAssistantTurn({
        threadId: "th1",
        messages: [],
        signal: new AbortController().signal,
        onState: () => {},
      }),
    ).rejects.toThrow("Chat request failed.");
  });

  // -------------------------------------------------------------------------
  // cinatra#2094 F10 — the ALLOW-LIST for a server-supplied rejection reason.
  // -------------------------------------------------------------------------
  // Exactly one shape is rendered: HTTP 400 + code "llm-provider-unavailable" +
  // a string `error`. That is where the exact-binding failure NAMES the stored
  // provider (which the client used to discard one line before the banner). Every
  // other non-ok response — any status, any body — keeps the generic text, so a
  // 5xx / HTML proxy page / stack-bearing JSON can never reach the banner.
  const PROVIDER_UNAVAILABLE_BODY = {
    code: "llm-provider-unavailable",
    error:
      'The configured default LLM provider "anthropic" is not available (its connector is not ' +
      "installed/active, or its credentials are missing or invalid). Fix that provider's " +
      "configuration, choose a different default provider, or enable ordered failover in LLM settings.",
  };
  const rejectWith = (body: BodyInit, status: number) => {
    globalThis.fetch = vi.fn(async () => new Response(body, { status })) as unknown as typeof fetch;
    return streamAssistantTurn({
      threadId: "th1",
      messages: [],
      signal: new AbortController().signal,
      onState: () => {},
    });
  };

  it("F10: an ADMITTED 400 rejection NAMES the stored provider", async () => {
    await expect(rejectWith(JSON.stringify(PROVIDER_UNAVAILABLE_BODY), 400)).rejects.toThrow(
      PROVIDER_UNAVAILABLE_BODY.error,
    );
  });

  it("F10: refuses every body OUTSIDE the allow-list (fail closed)", async () => {
    const refused: Array<[string, BodyInit, number]> = [
      // Right shape, wrong status — a 5xx must never render a server reason.
      ["500 with the right code", JSON.stringify(PROVIDER_UNAVAILABLE_BODY), 500],
      // 400 with NO code — e.g. the schema-validation rejection.
      ["400 without a code", JSON.stringify({ error: "Invalid assistant chat request shape" }), 400],
      // 400 with a DIFFERENT code.
      ["400 with another code", JSON.stringify({ code: "something-else", error: "leak me" }), 400],
      // A JSON body whose `error` is not a string.
      ["400 with a non-string error", JSON.stringify({ code: "llm-provider-unavailable", error: { stack: "x" } }), 400],
      // An HTML proxy/error page.
      ["400 HTML page", "<html><body>Internal stack trace here</body></html>", 400],
      // A body-less failure.
      ["empty body", "", 502],
    ];
    for (const [label, body, status] of refused) {
      await expect(rejectWith(body, status), label).rejects.toThrow("Chat request failed.");
    }
  });

  it("F10: an oversized admitted reason cannot flood the banner", async () => {
    // Two independent bounds, both exercised. Passing the UNWRAPPED reason into
    // the normalizer restores its 300-char guard (the normalizer applies that cap
    // BEFORE its own `{error}` unwrap, which is why handing it the raw body
    // bypassed it), and the explicit slice below backstops a reason that is
    // ITSELF nested JSON — the one shape that still slips past the normalizer.
    await expect(
      rejectWith(JSON.stringify({ code: "llm-provider-unavailable", error: "x".repeat(5000) }), 400),
    ).rejects.toThrow("The request failed. Please try again in a moment.");

    await expect(
      rejectWith(
        JSON.stringify({
          code: "llm-provider-unavailable",
          error: JSON.stringify({ message: "y".repeat(5000) }),
        }),
        400,
      ),
    ).rejects.toThrow(/^y{299}…$/);
  });

  it("resumes ONCE from the durable-log tail after a mid-stream transport drop", async () => {
    const frames = turnFrames();
    // POST body: RUN_STARTED delivered, then the stream ERRORS mid-run.
    // (Erroring in start() would DISCARD the queued chunk per the streams
    // spec — error on the second pull so the first frame is actually read.)
    let pulls = 0;
    const brokenBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls === 1) {
          const enc = new TextEncoder();
          controller.enqueue(
            enc.encode(`id: 1-0\ndata: ${JSON.stringify(frames[0].event)}\n\n`),
          );
        } else {
          controller.error(new Error("connection reset"));
        }
      },
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(brokenBody, { status: 200 }))
      // Resume GET: the FULL replay from the durable log.
      .mockResolvedValueOnce(new Response(sseBody(frames), { status: 200 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const final = await streamAssistantTurn({
      threadId: "th1",
      messages: [{ role: "user", content: "hi" }],
      signal: new AbortController().signal,
      onState: () => {},
    });
    expect(final.status).toBe("finished");
    expect(final.message.content).toBe("Hello");
    const resumeUrl = fetchMock.mock.calls[1][0] as string;
    expect(resumeUrl).toBe("/api/assistants/runs/r1/stream");
  });

  it("resumes when the stream closes CLEANLY without a terminal frame", async () => {
    const frames = turnFrames();
    const fetchMock = vi
      .fn()
      // POST body: RUN_STARTED + one delta, then a clean close (no terminal).
      .mockResolvedValueOnce(new Response(sseBody(frames.slice(0, 3)), { status: 200 }))
      .mockResolvedValueOnce(new Response(sseBody(frames), { status: 200 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const final = await streamAssistantTurn({
      threadId: "th1",
      messages: [],
      signal: new AbortController().signal,
      onState: () => {},
    });
    expect(final.status).toBe("finished");
    expect(final.message.content).toBe("Hello");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not resume when aborted (clean AbortError propagation)", async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const signal = init?.signal;
      return new Response(
        new ReadableStream<Uint8Array>({
          start(sc) {
            const enc = new TextEncoder();
            sc.enqueue(enc.encode(`data: ${JSON.stringify(turnFrames()[0].event)}\n\n`));
            signal?.addEventListener("abort", () => {
              const err = new Error("The operation was aborted.");
              err.name = "AbortError";
              sc.error(err);
            });
          },
        }),
        { status: 200 },
      );
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const pending = streamAssistantTurn({
      threadId: "th1",
      messages: [],
      signal: controller.signal,
      onState: (s) => {
        if (s.runId) controller.abort();
      },
    });
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).toHaveBeenCalledTimes(1); // no resume attempt
  });
});

// ---------------------------------------------------------------------------
// Projection field-presence (the persisted-JSON shape seam)
// ---------------------------------------------------------------------------

describe("projectConversationMessage", () => {
  const finishedState = reduceAgUiEvents(turnFrames().map((f) => f.event));

  it("ChatGPT mode carries parts/thoughtGroups and drops cleared liveStatus", () => {
    const msg = projectConversationMessage(finishedState, { assistantId: "a1" });
    expect(msg.id).toBe("a1");
    expect(msg.content).toBe("Hello");
    expect(Array.isArray(msg.parts)).toBe(true);
    expect("liveStatus" in msg).toBe(false);
    expect("citations" in msg).toBe(false);
    expect("error" in msg).toBe(false);
  });

  it("attributes external authors only when supplied", () => {
    const withAuthor = projectConversationMessage(finishedState, { assistantId: "a1", authorUserId: "u9" });
    const without = projectConversationMessage(finishedState, { assistantId: "a1" });
    expect(withAuthor.authorUserId).toBe("u9");
    expect("authorUserId" in without).toBe(false);
  });

  it("Slack mode NEVER carries parts (the pinned Slack layout)", () => {
    const msg = projectConversationMessage(finishedState, { assistantId: "a1", slackMode: true });
    expect("parts" in msg).toBe(false);
    expect(msg.content).toBe("Hello");
  });

  // -------------------------------------------------------------------------
  // cinatra#2565 — the projection KEEPS `dataParts` + the interrupt slice.
  // Both used to be dropped here, which is why `/chat` could not draw a
  // renderable view the embed already drew off the same wire.
  // -------------------------------------------------------------------------

  it("REGRESSION: a turn carrying neither keeps the exact legacy shape", () => {
    const msg = projectConversationMessage(finishedState, { assistantId: "a1" });
    expect("dataParts" in msg).toBe(false);
    expect("interrupt" in msg).toBe(false);
  });

  it("carries a lifecycle DATA_PART through to the projected turn", () => {
    const view = {
      viewType: "artifact_review_gate",
      schemaVersion: 1,
      ref: "ref-abc",
    };
    const state = reduceAgUiEvents([
      ...turnFrames().map((f) => f.event),
      { type: "DATA_PART", data: view } as AgUiEvent,
    ]);
    const msg = projectConversationMessage(state, { assistantId: "a1" });
    expect(msg.dataParts).toEqual([view]);
    // Slack mode reveals adjuncts too (it already reveals citations).
    const slack = projectConversationMessage(state, { assistantId: "a1", slackMode: true });
    expect(slack.dataParts).toEqual([view]);
  });

  it("REGRESSION: the reducer's own DATA_PART kinds are still consumed, never projected", () => {
    const state = reduceAgUiEvents([
      { type: "RUN_STARTED", threadId: "t", runId: "r" } as AgUiEvent,
      { type: "TOOL_CALL_START", toolCallId: "tc1", toolCallName: "agent_run" } as AgUiEvent,
      { type: "TOOL_CALL_END", toolCallId: "tc1" } as AgUiEvent,
      {
        type: "DATA_PART",
        data: { kind: "agent_run", toolCallId: "tc1", runId: "child" },
      } as AgUiEvent,
      { type: "DATA_PART", data: { kind: "citations", citations: [] } } as AgUiEvent,
      { type: "RUN_FINISHED", threadId: "t", runId: "r", status: "completed" } as AgUiEvent,
    ]);
    const msg = projectConversationMessage(state, { assistantId: "a1" });
    expect("dataParts" in msg).toBe(false);
  });

  it("carries an OPEN interrupt slice, and drops it once the reducer clears it", () => {
    const open = reduceAgUiEvents([
      { type: "RUN_STARTED", threadId: "t", runId: "r" } as AgUiEvent,
      {
        type: "INTERRUPT",
        threadId: "t",
        runId: "r",
        reviewTaskId: "rt1",
        xRenderer: "form",
        schema: {},
        values: {},
      } as unknown as AgUiEvent,
    ]);
    expect(open.interrupt).not.toBeNull();
    const openMsg = projectConversationMessage(open, { assistantId: "a1" });
    expect(openMsg.interrupt).toEqual(open.interrupt);

    const resumed = reduceAgUiEvents([
      { type: "RUN_STARTED", threadId: "t", runId: "r" } as AgUiEvent,
      {
        type: "INTERRUPT",
        threadId: "t",
        runId: "r",
        reviewTaskId: "rt1",
        xRenderer: "form",
        schema: {},
        values: {},
      } as unknown as AgUiEvent,
      { type: "RESUME", threadId: "t", runId: "r" } as unknown as AgUiEvent,
    ]);
    expect(resumed.interrupt).toBeNull();
    expect("interrupt" in projectConversationMessage(resumed, { assistantId: "a1" })).toBe(
      false,
    );
  });
});

// ---------------------------------------------------------------------------
// driveAssistantChatTurn — the full lifecycle behind the UI port
// ---------------------------------------------------------------------------

function fakePort() {
  let messages: UiMessage[] = [];
  const typing: boolean[] = [];
  const refreshes: string[] = [];
  const replacements: Array<{ supersededRef: string; replacementRef: string }> = [];
  const port: AssistantChatTurnUiPort = {
    updateMessages: (updater) => {
      messages = updater(messages);
    },
    setTypingIndicator: (on) => typing.push(on),
    isWidgetRefreshTool: (name) => name === "widget_update",
    onWidgetRefresh: () => refreshes.push("hit"),
    onLifecycleCardReplaced: (r) => replacements.push(r),
  };
  return { port, get messages() { return messages; }, typing, refreshes, replacements };
}

describe("driveAssistantChatTurn", () => {
  it("ChatGPT mode: inserts the empty bubble then projects per fold", async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(sseBody(turnFrames()), { status: 200 }),
    ) as unknown as typeof fetch;
    const f = fakePort();
    await driveAssistantChatTurn({
      threadId: "th1",
      assistantId: "a1",
      messages: [{ role: "user", content: "hi" }],
      slack: false,
      signal: new AbortController().signal,
      ui: f.port,
    });
    expect(f.messages).toHaveLength(1);
    expect(f.messages[0].id).toBe("a1");
    expect(f.messages[0].content).toBe("Hello");
    expect(f.typing).toEqual([]); // no indicator in ChatGPT mode
  });

  it("Slack mode: typing indicator on/off and ONE atomic parts-less reveal", async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(sseBody(turnFrames()), { status: 200 }),
    ) as unknown as typeof fetch;
    const f = fakePort();
    await driveAssistantChatTurn({
      threadId: "th1",
      assistantId: "a1",
      messages: [{ role: "user", content: "hi" }],
      slack: true,
      authorUserId: "u7",
      signal: new AbortController().signal,
      ui: f.port,
    });
    expect(f.typing).toEqual([true, false]);
    expect(f.messages).toHaveLength(1);
    expect(f.messages[0].authorUserId).toBe("u7");
    expect("parts" in f.messages[0]).toBe(false);
  });

  it("fires the widget-refresh hook from TOOL_CALL_END via the folded tool name", async () => {
    const frames: Array<{ id: string; event: AgUiEvent }> = [
      { id: "1-0", event: { type: "RUN_STARTED", threadId: "th1", runId: "r1" } },
      { id: "2-0", event: { type: "TOOL_CALL_START", toolCallId: "t1", toolCallName: "widget_update" } },
      { id: "3-0", event: { type: "TOOL_CALL_END", toolCallId: "t1" } },
      { id: "4-0", event: { type: "RUN_FINISHED", threadId: "th1", runId: "r1" } },
    ];
    globalThis.fetch = vi.fn(async () =>
      new Response(sseBody(frames), { status: 200 }),
    ) as unknown as typeof fetch;
    const f = fakePort();
    await driveAssistantChatTurn({
      threadId: "th1",
      assistantId: "a1",
      messages: [],
      slack: false,
      signal: new AbortController().signal,
      ui: f.port,
    });
    expect(f.refreshes).toEqual(["hit"]);
  });

  // THE CARD-REPLACEMENT ANNOUNCEMENT REACHES THE SURFACE, AND DRAWS NOTHING
  // (cinatra#2853). The turn driver is the only path between the wire and the
  // page's settle bus, so it is where "the replacement ref reaches the mounted
  // card" is actually decided — and the same frames must leave the transcript
  // with no card of their own.
  it("hands a card-replacement announcement to the port and draws nothing for it", async () => {
    const frames: Array<{ id: string; event: AgUiEvent }> = [
      { id: "1-0", event: { type: "RUN_STARTED", threadId: "th1", runId: "r1" } },
      {
        id: "2-0",
        event: {
          type: "DATA_PART",
          data: {
            kind: LIFECYCLE_CARD_REPLACEMENT_PART_KIND,
            cardViewType: "trigger_schedule_proposal",
            supersededRef: "ref-0900",
            ref: "ref-0800",
          },
        } as unknown as AgUiEvent,
      },
      { id: "3-0", event: { type: "RUN_FINISHED", threadId: "th1", runId: "r1" } },
    ];
    globalThis.fetch = vi.fn(async () =>
      new Response(sseBody(frames), { status: 200 }),
    ) as unknown as typeof fetch;
    const f = fakePort();
    await driveAssistantChatTurn({
      threadId: "th1",
      assistantId: "a1",
      messages: [],
      slack: false,
      signal: new AbortController().signal,
      ui: f.port,
    });
    expect(f.replacements).toEqual([
      { supersededRef: "ref-0900", replacementRef: "ref-0800" },
    ]);
    // Nothing renderable came out of it: no data part on the projected message.
    const drawn = f.messages[0] as { parts?: unknown[]; dataParts?: unknown[] };
    expect(drawn?.dataParts ?? []).toHaveLength(0);
  });

  it("surfaces a transport error on the bubble (never throws)", async () => {
    globalThis.fetch = vi.fn(async () => new Response("boom", { status: 500 })) as unknown as typeof fetch;
    const f = fakePort();
    await driveAssistantChatTurn({
      threadId: "th1",
      assistantId: "a1",
      messages: [],
      slack: false,
      signal: new AbortController().signal,
      ui: f.port,
    });
    expect(f.messages[0].error).toBe("Chat request failed.");
  });

  it("F10: the error bubble NAMES the unavailable stored provider", async () => {
    const reason =
      'The configured default LLM provider "anthropic" is not available (its connector is not ' +
      "installed/active, or its credentials are missing or invalid). Fix that provider's " +
      "configuration, choose a different default provider, or enable ordered failover in LLM settings.";
    globalThis.fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ code: "llm-provider-unavailable", error: reason }), {
          status: 400,
        }),
    ) as unknown as typeof fetch;
    const f = fakePort();
    await driveAssistantChatTurn({
      threadId: "th1",
      assistantId: "a1",
      messages: [],
      slack: false,
      signal: new AbortController().signal,
      ui: f.port,
    });
    expect(f.messages[0].error).toContain("anthropic");
    expect(f.messages[0].error).toBe(reason);
  });

  it("Slack mode surfaces a caught error as an error bubble in finally", async () => {
    globalThis.fetch = vi.fn(async () => new Response("boom", { status: 500 })) as unknown as typeof fetch;
    const f = fakePort();
    await driveAssistantChatTurn({
      threadId: "th1",
      assistantId: "a1",
      messages: [],
      slack: true,
      signal: new AbortController().signal,
      ui: f.port,
    });
    expect(f.typing).toEqual([true, false]);
    expect(f.messages).toHaveLength(1);
    expect(f.messages[0].error).toBe("Chat request failed.");
    expect(f.messages[0].content).toBe("");
  });

  it("defaults to the Cinatra producer endpoint when none is given", async () => {
    const fetchMock = vi.fn(async (_url: string) => new Response(sseBody(turnFrames()), { status: 200 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const f = fakePort();
    await driveAssistantChatTurn({
      threadId: "th1",
      assistantId: "a1",
      messages: [{ role: "user", content: "hi" }],
      slack: false,
      signal: new AbortController().signal,
      ui: f.port,
    });
    expect(fetchMock.mock.calls[0][0]).toBe("/api/assistants/chat");
  });

  it("routes to a custom producer endpoint when one is given", async () => {
    const fetchMock = vi.fn(async (_url: string) => new Response(sseBody(turnFrames()), { status: 200 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const f = fakePort();
    await driveAssistantChatTurn({
      threadId: "th1",
      assistantId: "a1",
      messages: [{ role: "user", content: "hi" }],
      slack: false,
      endpoint: "/api/assistants/custom-producer",
      signal: new AbortController().signal,
      ui: f.port,
    });
    expect(fetchMock.mock.calls[0][0]).toBe("/api/assistants/custom-producer");
    expect(f.messages[0].content).toBe("Hello");
  });

  it("preserves the custom endpoint on the retry-once (pre-stream network failure) path", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi
        .fn()
        // First attempt: a pre-stream network failure (TypeError: Failed to fetch).
        .mockRejectedValueOnce(new TypeError("Failed to fetch"))
        // Retry: succeeds.
        .mockResolvedValueOnce(new Response(sseBody(turnFrames()), { status: 200 }));
      globalThis.fetch = fetchMock as unknown as typeof fetch;
      const f = fakePort();
      const pending = driveAssistantChatTurn({
        threadId: "th1",
        assistantId: "a1",
        messages: [{ role: "user", content: "retry me" }],
        slack: false,
        endpoint: "/api/assistants/custom-producer",
        signal: new AbortController().signal,
        ui: f.port,
      });
      await vi.advanceTimersByTimeAsync(3000); // the retry-once backoff
      await pending;
      expect(fetchMock).toHaveBeenCalledTimes(2);
      // BOTH the initial attempt and the retry target the custom endpoint —
      // never a silent downgrade to the Cinatra default endpoint.
      expect(fetchMock.mock.calls[0][0]).toBe("/api/assistants/custom-producer");
      expect(fetchMock.mock.calls[1][0]).toBe("/api/assistants/custom-producer");
    } finally {
      vi.useRealTimers();
    }
  });

  it("is silent on abort (no error patch, indicator cleaned up)", async () => {
    const controller = new AbortController();
    globalThis.fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const signal = init?.signal;
      return new Response(
        new ReadableStream<Uint8Array>({
          start(sc) {
            const enc = new TextEncoder();
            sc.enqueue(enc.encode(`data: ${JSON.stringify(turnFrames()[0].event)}\n\n`));
            signal?.addEventListener("abort", () => {
              const err = new Error("The operation was aborted.");
              err.name = "AbortError";
              sc.error(err);
            });
          },
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    const f = fakePort();
    let writes = 0;
    const pending = driveAssistantChatTurn({
      threadId: "th1",
      assistantId: "a1",
      messages: [],
      slack: false,
      signal: controller.signal,
      ui: {
        ...f.port,
        updateMessages: (updater) => {
          f.port.updateMessages(updater);
          // Abort once the FIRST projection lands (write 1 is the empty
          // bubble insert, which happens before the fetch).
          writes += 1;
          if (writes === 2) controller.abort();
        },
      },
    });
    await pending; // resolves silently
    for (const m of f.messages) expect(m.error).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// The stream of a turn closes before its first event (cinatra#7964)
// ---------------------------------------------------------------------------

describe("a turn whose stream gives no event", () => {
  const failed = "Chat request failed.";
  const named = { "X-Cinatra-Run-Id": "r1" };
  const frames = turnFrames();
  const stream = (some: ReturnType<typeof turnFrames>, headers: Record<string, string> = {}) =>
    () => new Response(sseBody(some), { status: 200, headers });
  const onlyKeepalive = () => new Response(new ReadableStream({
    start: (body) => { body.enqueue(new TextEncoder().encode(": keepalive\n\n")); body.close(); },
  }), { status: 200, headers: named });
  const breaks = (headers: Record<string, string> = {}) =>
    () => new Response(new ReadableStream({ pull: (body) => body.error(new TypeError("network error")) }), { status: 200, headers });
  /** Gives some events, and then the connection breaks. */
  const breaksAfter = (some: ReturnType<typeof turnFrames>) => () => {
    const reader = sseBody(some).getReader();
    return new Response(new ReadableStream({
      pull: async (body) => {
        const { done, value } = await reader.read();
        if (done) body.error(new TypeError("network error"));
        else body.enqueue(value);
      },
    }), { status: 200 });
  };
  const part = frames.slice(0, 3);
  const noNetwork = () => { throw new TypeError("Failed to fetch"); };
  const ended = { id: "2-0", event: { type: "RUN_ERROR", threadId: "th1", runId: "r1", message: "The assistant failed." } as AgUiEvent };

  /** The replies of the server in their order; `asks` is each request that the page made, and when. */
  const CASES: Array<{
    name: string; replies: Array<() => Response>; options?: Record<string, unknown>; stops?: boolean;
    asks: string[]; shows: string; error?: string;
  }> = [
    { name: "the log has the whole answer", replies: [stream([], named), stream(frames)], asks: ["turn", "log r1"], shows: "Hello" },
    { name: "only comments came", replies: [onlyKeepalive, stream(frames)], asks: ["turn", "log r1"], shows: "Hello" },
    { name: "the log says that the answer failed", replies: [stream([], named), stream([frames[0], ended])], asks: ["turn", "log r1"], shows: "", error: "The assistant failed." },
    { name: "the log has a part and no end", replies: [stream([], named), stream(part)], asks: ["turn", "log r1"], shows: "Hello", error: failed },
    { name: "the log has a part, and its reading breaks", replies: [stream([], named), breaksAfter(part)], asks: ["turn", "log r1"], shows: "Hello", error: failed },
    { name: "the log is gone", replies: [stream([], named), stream([])], asks: ["turn", "log r1"], shows: "", error: failed },
    { name: "the server does not let this person read it", replies: [stream([], named), () => new Response("Not Found", { status: 404 })], asks: ["turn", "log r1"], shows: "", error: failed },
    { name: "no network for the log: the turn is not asked again", replies: [stream([], named), noNetwork], asks: ["turn", "log r1"], shows: "", error: failed },
    { name: "it breaks before an event, and the log has the answer", replies: [breaks(named), stream(frames)], asks: ["turn", "log r1"], shows: "Hello" },
    { name: "it breaks before an event, and the log has a part and no end", replies: [breaks(named), stream(part)], asks: ["turn", "log r1"], shows: "Hello", error: failed },
    { name: "it breaks before an event, and the reading of the log breaks after a part", replies: [breaks(named), breaksAfter(part)], asks: ["turn", "log r1"], shows: "Hello", error: failed },
    { name: "it breaks before an event, and no network for the log: the turn is asked again", replies: [breaks(named), noNetwork, stream(frames)], asks: ["turn", "log r1", "3 s later: turn"], shows: "Hello" },
    { name: "it breaks before an event, and the log closes without one: the turn is asked again", replies: [breaks(named), stream([]), stream(frames)], asks: ["turn", "log r1", "3 s later: turn"], shows: "Hello" },
    { name: "it breaks before an event, and so does the log: the turn is asked again", replies: [breaks(named), breaks(), stream(frames)], asks: ["turn", "log r1", "3 s later: turn"], shows: "Hello" },
    { name: "the second try breaks too", replies: [breaks(named), noNetwork, breaks(named), noNetwork], asks: ["turn", "log r1", "3 s later: turn", "3 s later: log r1"], shows: "", error: "network error" },
    { name: "a proxy took the header away", replies: [stream([])], asks: ["turn"], shows: "", error: failed },
    {
      name: "the window on a public site: its keys do not go to the log", replies: [stream([], named), () => new Response("Unauthorized", { status: 401 })],
      options: { authHeaders: () => ({ Authorization: "Bearer cit" }), credentialsMode: "omit" },
      asks: ["turn omit Bearer cit", "log r1 omit"], shows: "", error: failed,
    },
    {
      name: "the window, and it breaks before an event: the turn is asked again", replies: [breaks(named), () => new Response("Unauthorized", { status: 401 }), stream(frames)],
      options: { authHeaders: () => ({ Authorization: "Bearer cit" }), credentialsMode: "omit" },
      asks: ["turn omit Bearer cit", "log r1 omit", "3 s later: turn omit Bearer cit"], shows: "Hello",
    },
    { name: "several assistants, the whole answer", replies: [stream([], named), stream(frames)], options: { slack: true }, asks: ["turn", "log r1"], shows: "Hello" },
    { name: "several assistants, the log has a part and no end", replies: [stream([], named), stream(part)], options: { slack: true }, asks: ["turn", "log r1"], shows: "Hello", error: failed },
    { name: "several assistants, the reading of the log breaks after a part", replies: [breaks(named), breaksAfter(part)], options: { slack: true }, asks: ["turn", "log r1"], shows: "Hello", error: failed },
    { name: "several assistants, the log is gone", replies: [stream([], named), stream([])], options: { slack: true }, asks: ["turn", "log r1"], shows: "", error: failed },
    { name: "several assistants, it breaks, and the log closes without an event", replies: [breaks(named), stream([]), stream(frames)], options: { slack: true }, asks: ["turn", "log r1", "3 s later: turn"], shows: "Hello" },
    { name: "several assistants, no header", replies: [stream([])], options: { slack: true }, asks: ["turn"], shows: "", error: failed },
    { name: "the person stops while the log is read", replies: [stream([], named), stream([])], stops: true, asks: ["turn", "log r1"], shows: "" },
    // As before.
    { name: "as before: one event, then the log", replies: [stream(frames.slice(0, 1), named), stream(frames)], asks: ["turn", "log r1"], shows: "Hello" },
    { name: "as before: a part, and the log cannot be read", replies: [stream(part, named), noNetwork], asks: ["turn", "log r1"], shows: "Hello" },
    { name: "as before: it breaks before an event, and nothing names the run: the turn is asked again", replies: [breaks(), stream(frames)], asks: ["turn", "3 s later: turn"], shows: "Hello" },
    { name: "as before: the turn did not reach the server", replies: [noNetwork, stream(frames)], asks: ["turn", "3 s later: turn"], shows: "Hello" },
  ];

  it("shows the answer from its log or an error, and never an empty message", async () => {
    vi.useFakeTimers();
    try {
      const found: unknown[] = [];
      for (const { name, replies, options, stops } of CASES) {
        const stop = new AbortController();
        const asks: string[] = [];
        const began = Date.now();
        globalThis.fetch = (async (url: string, init: RequestInit) => {
          const later = (Date.now() - began) / 1000;
          const log = /^\/api\/assistants\/runs\/(.+)\/stream$/.exec(url);
          const keys = new Headers(init.headers).get("Authorization");
          asks.push([...(later ? [`${later} s later:`] : []), log ? `log ${log[1]}` : "turn", ...(init.credentials === "omit" ? ["omit"] : []), ...(keys ? [keys] : [])].join(" "));
          if (log && stops) stop.abort();
          init.signal?.throwIfAborted();
          return replies[asks.length - 1]();
        }) as typeof fetch;
        const page = fakePort();
        const turn = driveAssistantChatTurn({
          threadId: "th1", assistantId: "a1", messages: [], slack: false, signal: stop.signal, ui: page.port, ...options,
        });
        await vi.advanceTimersByTimeAsync(3000);
        await turn;
        const [message, ...more] = page.messages;
        expect(more).toEqual([]);
        found.push({ name, asks, shows: message?.content ?? "no message", ...(message?.error ? { error: message.error } : {}) });
      }
      expect(found).toEqual(CASES.map(({ name, asks, shows, error }) => ({ name, asks, shows, ...(error ? { error } : {}) })));
    } finally {
      vi.useRealTimers();
    }
  });
});
