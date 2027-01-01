// @vitest-environment jsdom
//
// The cards of the embedded conversation open app pages in a new tab; on /chat
// they navigate in place, as before (cinatra#6985). The cards are mounted under
// the declaration each host makes: the widget's broker declaration, and the
// cookie declaration of /chat. The link cases read each rendered link and press
// none; the cases of "Start new run" press the button.
//
// red-first-pin: /chat gives "Review approval" no new-tab target
// red-first-pin: /chat gives the OpenAI key link no new-tab target
// red-first-pin: /chat gives the server configuration link no new-tab target
// red-first-pin: /chat gives the result link no new-tab target
// red-first-pin: /chat opens the new run in place
// red-first-pin: /chat opens the launcher of a scoped run in place
// red-first-pin: /chat gives a "View" link to an app path no new-tab target
// red-first-pin: /chat gives a table cell link to an app path no new-tab target
import React, { type ReactNode } from "react";
import { GATE_DRAWING_HINT } from "@cinatra-ai/agent-ui-protocol";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const nav = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: nav.push, replace: nav.replace, refresh: vi.fn() }),
}));

vi.mock("@/lib/cinatra-toast", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const createRun = vi.hoisted(() => vi.fn());
vi.mock("../run-actions", () => ({
  createAndTriggerRun: createRun,
  resetAgentRun: vi.fn(async () => ({ ok: true })),
  readRunOutputEvidence: vi.fn(async () => ({
    ok: true, outputs: [], hasTranscript: false, hasStepResults: false,
  })),
}));
vi.mock("../server-actions", () => ({
  getFieldRendererContextForAgentBuilderAction: vi.fn(async () => ({})),
  getSkillsForAgentAction: vi.fn(async () => []),
}));
vi.mock("../a2a-actions", () => ({
  getAgentBuilderTask: vi.fn(() => new Promise<never>(() => {})),
  sendAgentBuilderMessage: vi.fn(async () => ({})),
}));
vi.mock("../hitl-actions", () => ({
  approveReviewTask: vi.fn(async () => undefined),
  rejectReviewTask: vi.fn(async () => undefined),
}));
// A run that waits at a gate, and a stream that holds no interrupt of it: the
// gate is the one the run API answers with (waitingRun below).
vi.mock("../use-ag-ui-run-stream", () => ({
  useAgUiRunStream: vi.fn(() => ({
    status: "pending_approval",
    error: null,
    presentationHint: null,
    isLive: true,
    interruptContext: null,
    streamedText: "",
  })),
}));

import { ViewerAdminProvider } from "@/components/crumb-epoch-context";
import { AgenticRunPanel } from "../agentic-run-panel";
import { LifecycleCardSurfaceProvider } from "../lifecycle-card-runtime";
import { CardListRenderer } from "../result-renderers/card-list-renderer";
import { TableRenderer } from "../result-renderers/table-renderer";
import { RunCompletionCard, StartNewRunButton } from "../run-completion-affordances";

const AGENT = "example/draft-writer-agent";
const KEY_ERROR =
  "401 Incorrect API key provided: sk-proj-****. See https://platform.openai.com/account/api-keys.";
const MCP_ERROR = "424 Failed Dependency: could not list the tools of the MCP server.";

/** The embedded conversation's declaration. Values are structural, not real. */
function inEmbed(children: ReactNode) {
  return (
    <LifecycleCardSurfaceProvider
      host="site_widget"
      auth={{
        // Both of the widget's tokens: without the reader's own, a card reads nothing.
        headers: () => ({ Authorization: "Bearer cit_site", "X-Cinatra-Widget-User-Token": "cwu_user" }),
        credentials: "omit",
      }}
      frame={{ assistant: "wordpress", instanceId: "inst-1" }}
    >
      {children}
    </LifecycleCardSurfaceProvider>
  );
}

/** `/chat`'s declaration. */
function onChat(children: ReactNode) {
  return <LifecycleCardSurfaceProvider host="chat_thread">{children}</LifecycleCardSurfaceProvider>;
}

function expectNewTab(link: HTMLElement, href: string) {
  expect(link.getAttribute("href")).toBe(href);
  expect(link.getAttribute("target")).toBe("_blank");
  const rel = (link.getAttribute("rel") ?? "").split(" ");
  expect(rel).toContain("noopener");
  expect(rel).toContain("noreferrer");
}

function expectInPlace(link: HTMLElement, href: string) {
  expect(link.getAttribute("href")).toBe(href);
  expect(link.getAttribute("target")).toBeNull();
  expect(link.getAttribute("rel")).toBeNull();
}

/** The review slot of a run with no review of an output, as the run API answers it. */
const NO_REVIEW = { ref: null, awaiting: false, producedReviewPark: false, reviewTaskId: null };

function failedRun(error: string) {
  return (
    <ViewerAdminProvider value>
      <AgenticRunPanel
        runId="run-6985"
        initialStatus="failed"
        initialError={error}
        initialMessages={[]}
        agUiEnabled={false}
        surface="chat"
        initialReviewGate={NO_REVIEW}
      />
    </ViewerAdminProvider>
  );
}

const readSlot = async () => NO_REVIEW;

/** "Review approval", once every pending answer has been applied. */
async function reviewApprovalLink() {
  await act(() => new Promise<void>((done) => setTimeout(done, 0)));
  // The decision row is drawn from the gate's own id, so the gate was read.
  expect(screen.getByRole("button", { name: "Approve" })).toBeDefined();
  return screen.getByRole("link", { name: "Review approval" });
}

/**
 * A run waiting at a gate with no screen of its own: the banner that carries
 * "Review approval". The gate is what the run API derives for a WayFlow run
 * whose interrupt and stored gate can no longer be read (hitl-context.ts).
 */
const GATE = {
  xRenderer: "",
  childRunId: null,
  reviewTaskId: "wayflow-task-6985",
  inputSchema: { [GATE_DRAWING_HINT]: null },
  currentValues: {},
};

function waitingRun() {
  return (
    <AgenticRunPanel
      runId="run-6985"
      initialStatus="pending_approval"
      initialError={null}
      initialMessages={[]}
      agUiEnabled={true}
      surface="chat"
      initialHitlContext={GATE}
      // The run has no review of an output to draw, and its reader says so.
      initialReviewGate={NO_REVIEW}
      readReviewSlot={readSlot}
    />
  );
}

function completedRun() {
  return (
    <RunCompletionCard
      runId="run-6985"
      outputHint="transcript"
      initialEvidence={{
        outputs: [{ id: "obj-1", type: "blog_post", title: "How to ship" }],
        hasTranscript: false,
        hasStepResults: false,
      }}
    />
  );
}

const CARDS = {
  type: "card_list" as const,
  items: [
    { title: "Inside", viewUrl: "/artifacts/a-1" },
    { title: "Outside", viewUrl: "https://example.com/doc" },
  ],
};

const TABLE = {
  type: "contacts_table" as const,
  columns: ["Doc", "docUrl"],
  columnLinks: { Doc: "docUrl" },
  rows: [
    { Doc: "Inside", docUrl: "/artifacts/a-1" },
    { Doc: "Outside", docUrl: "https://example.com/doc" },
  ],
};

function pressStartNewRun() {
  fireEvent.click(screen.getByRole("button", { name: "Start new run" }));
}

/** Every way a press can leave something for later, intervals and frames included. */
const TIMERS = [
  "setTimeout",
  "clearTimeout",
  "setInterval",
  "clearInterval",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "Date",
  "performance",
] as const;

/** Lets time pass on the fake clock, and runs what was left for later in it. */
async function pass(ms: number) {
  await act(() => vi.advanceTimersByTimeAsync(ms));
}

/** The tabs asked for, the runs created and the router calls, each read exactly. */
function expectDone(
  open: { mock: { calls: unknown[][] } },
  { opened = [], created = [], pushed = [] }: { opened?: unknown[][]; created?: unknown[][]; pushed?: unknown[][] },
) {
  expect(open.mock.calls).toEqual(opened);
  expect(createRun.mock.calls).toEqual(created);
  expect(nav.push.mock.calls).toEqual(pushed);
  expect(nav.replace).not.toHaveBeenCalled();
}

/** The request for a new tab on an agent's launcher. */
const newTabOn = (address: string) => [address, "_blank", "noopener,noreferrer"];

beforeEach(() => {
  nav.push.mockClear();
  nav.replace.mockClear();
  createRun.mockReset();
  createRun.mockImplementation(async () => ({ ok: true, runId: "run next" }));
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const NEW_RUN = `/agents/${AGENT}/run%20next`;
const LAUNCHER = `/teams/t-1/agents/${AGENT}/new`;

describe("cards of the embedded conversation (cinatra#6985)", () => {
  it('gives "Review approval" a new-tab target in the embedded conversation', async () => {
    render(inEmbed(waitingRun()));
    const link = await reviewApprovalLink();
    expectNewTab(link, "/notifications?run=run-6985");
  });

  it('/chat gives "Review approval" no new-tab target', async () => {
    render(onChat(waitingRun()));
    const link = await reviewApprovalLink();
    expectInPlace(link, "/notifications?run=run-6985");
  });

  it("gives the OpenAI key link a new-tab target in the embedded conversation", () => {
    render(inEmbed(failedRun(KEY_ERROR)));
    const link = screen.getByRole("link", { name: /update your openai api key/i });
    expectNewTab(link, "/configuration/llm?modal=openai");
  });

  it("/chat gives the OpenAI key link no new-tab target", () => {
    render(onChat(failedRun(KEY_ERROR)));
    const link = screen.getByRole("link", { name: /update your openai api key/i });
    expectInPlace(link, "/configuration/llm?modal=openai");
  });

  it("gives the server configuration link a new-tab target in the embedded conversation", () => {
    render(inEmbed(failedRun(MCP_ERROR)));
    const link = screen.getByRole("link", { name: /check your mcp server configuration/i });
    expectNewTab(link, "/configuration/mcp");
  });

  it("/chat gives the server configuration link no new-tab target", () => {
    render(onChat(failedRun(MCP_ERROR)));
    const link = screen.getByRole("link", { name: /check your mcp server configuration/i });
    expectInPlace(link, "/configuration/mcp");
  });

  it("gives the result link a new-tab target in the embedded conversation", () => {
    render(inEmbed(completedRun()));
    expectNewTab(screen.getByRole("link", { name: "How to ship" }), "/artifacts/obj-1");
  });

  it("/chat gives the result link no new-tab target", () => {
    render(onChat(completedRun()));
    expectInPlace(screen.getByRole("link", { name: "How to ship" }), "/artifacts/obj-1");
  });

  it("asks for the launcher in a new tab in the press itself, and creates no run here", async () => {
    vi.useFakeTimers({ toFake: [...TIMERS] });
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    render(inEmbed(<StartNewRunButton agentId={AGENT} />));
    await pass(60_000);
    expectDone(open, {});
    pressStartNewRun();
    // Asked for in the press itself, before anything is awaited, or the browser
    // blocks it; "noopener" so the new tab has no handle on the conversation.
    expect(open.mock.calls).toEqual([newTabOn(`/agents/${AGENT}/new`)]);
    // No run is created here and the router is not asked to move, so a blocked
    // tab leaves no run behind. The run is the launcher's at that address, which
    // this case does not drive.
    await pass(60_000);
    expectDone(open, { opened: [newTabOn(`/agents/${AGENT}/new`)] });
  });

  it("asks for no second tab 999 ms after the press that opened one, and for one at 1000 ms", async () => {
    vi.useFakeTimers({ toFake: [...TIMERS] });
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const tab = newTabOn(`/agents/${AGENT}/new`);
    render(inEmbed(<StartNewRunButton agentId={AGENT} />));
    // The first press is not at a round time on the clock, so the window is
    // measured from that press and from nothing else.
    await pass(4_700);
    expectDone(open, {});
    pressStartNewRun();
    expectDone(open, { opened: [tab] });
    // Every tab that opens starts a run of its own.
    await pass(999);
    pressStartNewRun();
    expectDone(open, { opened: [tab] });
    await pass(1);
    expectDone(open, { opened: [tab] });
    pressStartNewRun();
    // In the press itself, like the first one.
    expectDone(open, { opened: [tab, tab] });
    await pass(60_000);
    expectDone(open, { opened: [tab, tab] });
  });

  it("asks for no tab later on behalf of the press it ignored", async () => {
    vi.useFakeTimers({ toFake: [...TIMERS] });
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const tab = newTabOn(`/agents/${AGENT}/new`);
    render(inEmbed(<StartNewRunButton agentId={AGENT} />));
    await pass(4_700);
    expectDone(open, {});
    pressStartNewRun();
    expectDone(open, { opened: [tab] });
    await pass(999);
    pressStartNewRun();
    await pass(60_000);
    expectDone(open, { opened: [tab] });
  });

  it("/chat opens the new run in place", async () => {
    vi.useFakeTimers({ toFake: [...TIMERS] });
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    render(onChat(<StartNewRunButton agentId={AGENT} />));
    await pass(60_000);
    expectDone(open, {});
    pressStartNewRun();
    await pass(60_000);
    expectDone(open, { created: [[{ templateSlug: AGENT }]], pushed: [[NEW_RUN]] });
  });

  it("asks for the launcher of a scoped run in a new tab in the embedded conversation", async () => {
    vi.useFakeTimers({ toFake: [...TIMERS] });
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    render(inEmbed(<StartNewRunButton agentId={AGENT} launchBase="/teams/t-1" />));
    await pass(60_000);
    expectDone(open, {});
    pressStartNewRun();
    expect(open.mock.calls).toEqual([newTabOn(LAUNCHER)]);
    await pass(60_000);
    expectDone(open, { opened: [newTabOn(LAUNCHER)] });
  });

  it("/chat opens the launcher of a scoped run in place", async () => {
    vi.useFakeTimers({ toFake: [...TIMERS] });
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    render(onChat(<StartNewRunButton agentId={AGENT} launchBase="/teams/t-1" />));
    await pass(60_000);
    expectDone(open, {});
    pressStartNewRun();
    await pass(60_000);
    expectDone(open, { pushed: [[LAUNCHER]] });
  });

  it('gives a "View" link to an app path a new-tab target in the embedded conversation', () => {
    render(inEmbed(<CardListRenderer hint={CARDS} />));
    const [inside, outside] = screen.getAllByRole("link", { name: /view/i });
    expectNewTab(inside!, "/artifacts/a-1");
    expectNewTab(outside!, "https://example.com/doc");
    // The mark of an outside link stays on the outside link only.
    expect(inside!.querySelector("svg")).toBeNull();
    expect(outside!.querySelector("svg")).not.toBeNull();
  });

  it('/chat gives a "View" link to an app path no new-tab target', () => {
    render(onChat(<CardListRenderer hint={CARDS} />));
    const [inside, outside] = screen.getAllByRole("link", { name: /view/i });
    expectInPlace(inside!, "/artifacts/a-1");
    expectNewTab(outside!, "https://example.com/doc");
  });

  it("gives a table cell link to an app path a new-tab target in the embedded conversation", () => {
    render(inEmbed(<TableRenderer hint={TABLE} />));
    const inside = screen.getByRole("link", { name: "Inside" });
    expectNewTab(inside, "/artifacts/a-1");
    expect(inside.querySelector("svg")).toBeNull();
    expectNewTab(screen.getByRole("link", { name: "Outside" }), "https://example.com/doc");
  });

  it("/chat gives a table cell link to an app path no new-tab target", () => {
    render(onChat(<TableRenderer hint={TABLE} />));
    expectInPlace(screen.getByRole("link", { name: "Inside" }), "/artifacts/a-1");
    expectNewTab(screen.getByRole("link", { name: "Outside" }), "https://example.com/doc");
  });
});
