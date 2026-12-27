// @vitest-environment jsdom
/**
 * THE RUN'S OWN PAGE — the completion card, the transcript pointer, and the
 * card's drawn items (cinatra#3002, forward + fix leg 3).
 *
 * Every frame of the third proof round sat on the conversation mount, so
 * acceptance item 1 — "a run that executes on the agent runtime and finishes
 * `completed` presents its produced text on the run page" — was never shown on
 * the run page at all, and the drawn misses the round did record were recorded
 * against the wrong surface. This suite drives the RUN PAGE's own production
 * mount: `SetupCompletionWatcher`, whose own prop documentation names it "the
 * run page's ONLY production mount of AgenticRunPanel outside the chat".
 *
 * What each case pins, and the sentence of the ratified drawing it is built to
 * (specs/app-artifact-review.html at design main 033a697c, example
 * `run-schedule-step-fired` — the completed run's whole reading):
 *
 *   1. the card's title — "Run complete"
 *   2. the card's sentence, verbatim —
 *      "This run finished. Its output is in the run transcript below."
 *   3. the transcript row the sentence points at, BELOW the card
 *   4. the primary control the drawing puts inside the card —
 *      `<button class="btn primary">Start new run</button>`
 *   5. the status pill —
 *      `<span class="pill approved"><span class="dot"></span>completed</span>`,
 *      i.e. the design system's `.pill` family (tinted ground from the status
 *      colour, same-colour text, border at higher alpha — app-components.html
 *      `.pill.approved`) carrying the drawing's 7px dot, NOT the generic badge
 *   6. NO second panel beside the one the sentence names. The drawing's
 *      completed reading is the header pill plus ONE card; a raw "Agent output"
 *      dump above a card that says the output is in the transcript below is the
 *      "undrawn second panel" the third round recorded.
 *   7. the row the sentence points at — the run's `final` message, labelled
 *      "Final response" — drawn as the run's ANSWER: the row form §I.2 draws
 *      (`border: 1px solid var(--line); border-radius: 8px; background:
 *      var(--surface-strong)`) with a sans label and the answer in body type.
 *      The design system puts mono on metadata, tokens, labels and code
 *      (app-components.html) — never on a run's prose answer, which the third
 *      round measured at 2773 characters.
 *
 * Run:
 *   cd packages/agents && pnpm exec vitest run \
 *     src/__tests__/run-page-completion-card-drawn.test.tsx
 */
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";

vi.mock("lucide-react", () => {
  const StubIcon: React.FC = () => null;
  return new Proxy({} as Record<string, React.FC>, {
    get: (_target, prop) => {
      if (prop === "__esModule") return true;
      if (prop === "then") return undefined;
      if (typeof prop === "symbol") return undefined;
      return StubIcon;
    },
    has: () => true,
    ownKeys: () => ["AlertCircle", "ArrowRight", "CalendarClock", "Clock", "default"],
    getOwnPropertyDescriptor: () => ({
      enumerable: true,
      configurable: true,
      value: StubIcon,
    }),
  });
});

vi.mock("@/lib/cinatra-toast", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock("../server-actions", () => ({
  getFieldRendererContextForAgentBuilderAction: vi.fn(async () => ({})),
  getSkillsForAgentAction: vi.fn(async () => []),
}));

vi.mock("../a2a-actions", () => ({
  getAgentBuilderTask: vi.fn(() => new Promise<never>(() => {})),
  sendAgentBuilderMessage: vi.fn(async () => ({})),
}));

const routerPush = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: routerPush, replace: vi.fn(), refresh: vi.fn() }),
}));

// The run page's own stream state. `agUiEnabled` is false in every case here, so
// the panel takes the poll path; the module is still imported unconditionally,
// so it is mocked at module scope like every sibling panel suite.
const hookState = {
  streamedText: "",
  hasTranscript: true,
  artifact: false,
  dataPartFrames: [] as unknown[],
};
vi.mock("../use-ag-ui-run-stream", () => ({
  useAgUiRunStream: () => ({
    status: "completed",
    error: null,
    presentationHint: null,
    isLive: false,
    interruptContext: null,
    streamedText: hookState.streamedText,
    dataPartFrames: hookState.dataPartFrames,
  }),
}));

vi.mock("../agent-ui-override-registry", () => ({
  agentUIOverrideRegistry: { resolve: () => null },
}));

vi.mock("../run-actions", () => ({
  resetAgentRun: vi.fn(async () => ({ ok: true })),
  createAndTriggerRun: vi.fn(async () => ({ ok: true, runId: "run-next" })),
  // Stream-only answers can appear before the evidence read finds a transcript.
  readRunOutputEvidence: vi.fn(async () => ({
    ok: true,
    outputs: hookState.artifact ? [{ id: "saved", title: "Report", type: "blog_post" }] : [],
    hasTranscript: hookState.hasTranscript,
    hasStepResults: false,
    outputsUnavailable: false,
    unlinkableOutputs: 0,
  })),
}));

import { hasTranscriptEvidence } from "../run-status";
import { SetupCompletionWatcher } from "../setup-completion-watcher";
import type { SerializedAgentRunMessage } from "../agentic-run-panel";

type WatcherProps = React.ComponentProps<typeof SetupCompletionWatcher>;

const FINAL_ANSWER =
  "The review found three issues in the diff and none of them block the merge.";

function finalTranscriptRow(text = FINAL_ANSWER): SerializedAgentRunMessage {
  return {
    id: "msg-final-1",
    runId: "run-3002",
    sequence: 1,
    role: "assistant" as const,
    messageType: "final" as const,
    toolCallId: null,
    toolName: null,
    body: { messageType: "final" as const, role: "assistant" as const, text },
    createdAt: "2026-09-04T01:32:09.185Z",
  };
}

function textRow(text: string, role: "assistant" | "system" = "assistant"): SerializedAgentRunMessage {
  return {
    ...finalTranscriptRow(),
    id: role,
    role,
    messageType: "text",
    body: { messageType: "text", role, text },
  };
}

function toolTranscriptRow(): SerializedAgentRunMessage {
  return {
    id: "msg-tool-1",
    runId: "run-3002",
    sequence: 2,
    role: "tool",
    messageType: "tool_result",
    toolCallId: "call-1",
    toolName: "read_file",
    body: {
      messageType: "tool_result",
      role: "tool",
      toolName: "read_file",
      toolCallId: "call-1",
      result: { path: "a.ts" },
      isError: false,
    },
    createdAt: "2026-09-04T01:31:00.000Z",
  };
}

/**
 * A turn the READER typed into the run window (cinatra#2933) — a transcript row
 * that is not the run's produced output. Used to pin that the raw-panel
 * stand-down asks whether the transcript carries the run's OWN output, not
 * merely whether it has rows.
 */
function readerTurnRow(): SerializedAgentRunMessage {
  return {
    id: "msg-user-1",
    runId: "run-3002",
    sequence: 1,
    role: "user",
    messageType: "text",
    toolCallId: null,
    toolName: null,
    body: { messageType: "text" as const, role: "user" as const, text: "any update?" },
    createdAt: "2026-09-04T01:30:00.000Z",
  };
}

/** The run page's own mount, for a run that EXECUTED on the agent runtime. */
function runPageProps(overrides: Partial<WatcherProps> = {}): WatcherProps {
  return {
    runId: "run-3002",
    agentId: "cinatra-ai/code-reviewer-agent",
    instanceId: "run-3002",
    initialStatus: "completed",
    initialError: null,
    initialMessages: [finalTranscriptRow()],
    requiredFields: [],
    initialInputParams: {},
    agUiEnabled: false,
    // Terminal AND executed: every redirect path in the watcher is off, which is
    // what keeps the reader on the run's own page instead of the scheduler.
    runHasExecuted: true,
    triggerConfigured: true,
    initialStreamedText: "",
    ...overrides,
  };
}

beforeEach(() => {
  hookState.streamedText = "";
  hookState.hasTranscript = true;
  hookState.artifact = false;
  hookState.dataPartFrames = [];
  routerPush.mockClear();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      new Response(JSON.stringify({ reviewGate: { ref: null, awaiting: false } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    ),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function renderRunPage(overrides: Partial<WatcherProps> = {}) {
  render(<SetupCompletionWatcher {...runPageProps(overrides)} />);
  await waitFor(() =>
    expect(document.querySelector("[data-run-completion]")).not.toBeNull(),
  );
  // The card mounts with its output evidence still in flight and names the
  // outcome once the read lands, so every reading below waits for the SETTLED
  // card rather than the indeterminate one it paints first.
  await waitFor(() =>
    expect(screen.queryByText(/could not be loaded here/i)).toBeNull(),
  );
}

describe("completed transcript rows", () => {
  const transcript = "This run finished. Its output is in the run transcript below.";
  const empty = "This run reached the end of its steps but produced no output — nothing was returned and nothing was saved. Start a new run to try again.";
  const saved = "This run finished and saved its output.";

  it.each<[string, SerializedAgentRunMessage[], string, boolean, string, [string, string][]]>([
    ["final", [finalTranscriptRow()], "", false, transcript, [["Final response", FINAL_ANSWER]]],
    ["assistant text", [textRow("Reply")], "", false, transcript, [["Assistant", "Reply"]]],
    ["blank final", [finalTranscriptRow(" \n")], "", false, empty, []],
    ["blank assistant text", [textRow("\t")], "", false, empty, []],
    ["stream", [], "Stream", false, transcript, [["Final response", "Stream"]]],
    ["blank stream", [], " \n", false, empty, []],
    ["artifact", [], "", true, saved, []],
    ["artifact and final", [finalTranscriptRow()], "", true, saved, [["Final response", FINAL_ANSWER]]],
    ["reader", [readerTurnRow()], "", false, empty, [["Input", "any update?"]]],
    ["nothing", [], "", false, empty, []],
    ["system", [textRow("Context", "system")], "", false, empty, [["System", "Context"]]],
    ["tool", [toolTranscriptRow()], "", false, empty, [["Tool result: read_file", '{\n  "path": "a.ts"\n}']]],
  ])("%s", async (_, messages, streamedText, artifact, sentence, rows) => {
    hookState.streamedText = streamedText;
    hookState.artifact = artifact;
    hookState.hasTranscript = false;
    await renderRunPage({ initialMessages: messages });

    const card = document.querySelector("[data-run-completion]")!;
    await waitFor(() => expect(card.textContent).toContain(sentence));
    expect(Array.from(card.querySelectorAll("[data-run-output-link]"), (el) => el.getAttribute("href")))
      .toEqual(artifact ? ["/artifacts/saved"] : []);
    expect(Array.from(document.querySelectorAll("[data-run-transcript-row]"), (row) => [
      row.querySelector("[data-run-transcript-label]")?.textContent,
      row.querySelector("[data-run-transcript-body]")?.textContent,
    ])).toEqual(rows);
  });
});

describe("the run's own page — the completion card and the transcript pointer (cinatra#3002 acceptance 1)", () => {
  it("draws the card's title and the drawing's sentence verbatim, and stays on the run page", async () => {
    await renderRunPage();

    expect(screen.queryByText("Run complete")).not.toBeNull();
    expect(
      screen.queryByText(
        "This run finished. Its output is in the run transcript below.",
      ),
    ).not.toBeNull();
    // The reader is not bounced to the scheduler: the run page IS the surface.
    expect(routerPush).not.toHaveBeenCalled();
  });

  it("renders the run's produced text in a transcript row BELOW the card", async () => {
    await renderRunPage();

    const card = document.querySelector("[data-run-completion]");
    const row = document.querySelector('[data-run-transcript-row="final"]');
    expect(card).not.toBeNull();
    expect(row).not.toBeNull();
    expect(row?.textContent).toContain(FINAL_ANSWER);
    // DOCUMENT_POSITION_FOLLOWING — the row comes AFTER the card, which is what
    // the drawing's sentence promises ("in the run transcript below").
    expect(
      (card as Element).compareDocumentPosition(row as Element) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });
});

describe("the completion card's drawn items on the run's own page", () => {
  it("carries the drawing's primary control, 'Start new run'", async () => {
    await renderRunPage();

    const control = screen.queryByRole("button", { name: /start new run/i });
    expect(control).not.toBeNull();
    // Inside the card, where the drawing puts it — not loose on the page.
    expect(
      document.querySelector("[data-run-completion]")?.contains(control as Node),
    ).toBe(true);
  });

  it("draws the completed status in the design system's pill family, with the drawing's dot", async () => {
    await renderRunPage();

    const pill = document.querySelector('[data-slot="status-pill"]');
    expect(pill).not.toBeNull();
    // `.pill.approved` — the completed run's own family.
    expect(pill?.getAttribute("data-status")).toBe("approved");
    expect(pill?.textContent?.trim()).toBe("completed");
    // `<span class="dot"></span>` — the drawing's 7px dot, in the status colour.
    const dot = pill?.querySelector('[data-slot="status-pill-dot"]');
    expect(dot).not.toBeNull();
    // The generic badge is gone from this header.
    expect(document.querySelector('[data-slot="badge"]')).toBeNull();
  });

  it("draws NO second output panel beside the transcript the sentence names", async () => {
    hookState.streamedText = FINAL_ANSWER;
    hookState.dataPartFrames = [{ answer: FINAL_ANSWER }];
    await renderRunPage();

    // The drawing's completed reading is the header pill plus ONE card. A raw
    // dump above a card that says the output is in the transcript below is the
    // undrawn second panel the third proof round recorded.
    expect(screen.queryByText("Agent output")).toBeNull();
    expect(screen.queryByText("Structured output")).toBeNull();
    const rows = document.querySelectorAll('[data-run-transcript-row="final"]');
    expect(rows).toHaveLength(1);
    expect(rows[0].textContent).toContain(FINAL_ANSWER);
  });

  it.each([
    { streamedText: "  \n\t", initialMessages: [] },
    { streamedText: "", initialMessages: [finalTranscriptRow(" \t ")] },
  ])("shows no output for blank text (%j)", async ({ streamedText, initialMessages }) => {
    hookState.streamedText = streamedText;
    hookState.hasTranscript = hasTranscriptEvidence({ streamedText, messageCount: 0 });
    await renderRunPage({ initialMessages });

    expect(await screen.findByText(
      "This run reached the end of its steps but produced no output — nothing was returned and nothing was saved. Start a new run to try again.",
    )).toBeTruthy();
    expect(screen.queryByText("Agent output")).toBeNull();
    expect(document.querySelector('[data-run-transcript-row="final"]')).toBeNull();
  });

  it.each([false, true])("ignores a trailing blank final (earlier answer present: %s)", async (earlier) => {
    hookState.streamedText = "Streamed answer";
    const blank = { ...finalTranscriptRow(" \n "), id: "blank", sequence: 2 };
    await renderRunPage({ initialMessages: earlier ? [finalTranscriptRow(), blank] : [blank] });

    expect(await screen.findByText("This run finished. Its output is in the run transcript below.")).toBeTruthy();
    const rows = document.querySelectorAll('[data-run-transcript-row="final"]');
    expect(rows).toHaveLength(1);
    expect(rows[0].querySelector("[data-run-transcript-label]")?.textContent).toBe("Final response");
    expect(rows[0].querySelector("[data-run-transcript-body]")?.textContent).toBe(
      earlier ? FINAL_ANSWER : "Streamed answer",
    );
  });

  it.each([false, true])("draws the streamed answer below the card (reader turn present: %s)", async (withReaderTurn) => {
    hookState.streamedText = FINAL_ANSWER;
    hookState.hasTranscript = false;
    await renderRunPage({ initialMessages: withReaderTurn ? [readerTurnRow()] : [] });

    expect(screen.queryByText("Agent output")).toBeNull();
    const card = document.querySelector("[data-run-completion]")!;
    expect(card.textContent).toContain(
      "This run finished. Its output is in the run transcript below.",
    );
    const rows = document.querySelectorAll('[data-run-transcript-row="final"]');
    expect(rows).toHaveLength(1);
    expect(rows[0].textContent).toContain(FINAL_ANSWER);
    expect(card.compareDocumentPosition(rows[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    if (withReaderTurn) {
      const reader = document.querySelector('[data-run-transcript-row="text"]')!;
      expect(reader.textContent).toContain("any update?");
      expect(reader.compareDocumentPosition(rows[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
  });

  it("draws the 'Final response' row as the run's answer, not as a raw mono dump", async () => {
    await renderRunPage();

    const row = document.querySelector('[data-run-transcript-row="final"]');
    expect(row).not.toBeNull();
    // The row form §I.2 draws: 1px line border, 8px radius, surface-strong ground.
    expect(row?.className).toContain("bg-surface-strong");
    expect(row?.className).toContain("border-line");
    // Sans label in the row-title form — the drawing's rows title themselves in
    // sans; mono is the design system's metadata/code type.
    const label = row?.querySelector('[data-run-transcript-label=""]');
    expect(label?.textContent).toBe("Final response");
    expect(label?.className ?? "").not.toContain("font-mono");
    // The answer itself is prose, so it is set in body type and wraps on words —
    // never `font-mono` and never `break-all`, which breaks a word mid-character.
    const answer = row?.querySelector('[data-run-transcript-body=""]');
    expect(answer?.textContent).toBe(FINAL_ANSWER);
    expect(answer?.className ?? "").not.toContain("font-mono");
    expect(answer?.className ?? "").not.toContain("break-all");
  });

  it("leaves a tool row in mono — the design system's own type for code", async () => {
    await renderRunPage({
      initialMessages: [
        finalTranscriptRow(),
        toolTranscriptRow(),
      ],
    });

    const toolRow = document.querySelector('[data-run-transcript-row="tool_result"]');
    expect(toolRow).not.toBeNull();
    expect(
      toolRow?.querySelector('[data-run-transcript-body=""]')?.className ?? "",
    ).toContain("font-mono");
  });
});

describe("the convergence round's three findings, pinned on the run's own page", () => {
  it("keeps the status pill where the rail frames the detail — the heading retires, the status does not", async () => {
    // The run page frames the run detail for every run with a recommendation
    // step, an input step or a schedule step (`railFramesTheRunDetail`,
    // instance-screens.tsx) — which is the ratified drawing's own completed
    // reading, the schedule-step example. cinatra#3068 retires the plate's
    // HEADING on that reading; it does not retire the run's status, and no
    // other mount on the page draws one.
    await renderRunPage({ railDrawsTheFrame: true });

    expect(screen.queryByText(/Agentic Run Progress/i)).toBeNull();

    const pill = document.querySelector('[data-slot="status-pill"]');
    expect(pill).not.toBeNull();
    expect(pill!.getAttribute("data-status")).toBe("approved");
    expect(pill!.getAttribute("data-glyph")).toBe("dot");
    expect(pill!.querySelector('[data-slot="status-pill-dot"]')).not.toBeNull();
    expect(pill!.textContent).toContain("completed");
  });

  it("still stands the panel down when the transcript does carry the run's answer", async () => {
    // The guard on the guard: the fix above must not reopen the second panel
    // the drawing does not give.
    hookState.streamedText = "the answer this run produced";

    await renderRunPage({ initialMessages: [readerTurnRow(), finalTranscriptRow()] });

    expect(screen.queryByText("Agent output")).toBeNull();
    expect(
      document.querySelector('[data-run-transcript-row="final"]'),
    ).not.toBeNull();
  });
});
