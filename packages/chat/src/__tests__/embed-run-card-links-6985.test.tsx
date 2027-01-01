// @vitest-environment jsdom
//
// The run card as the REAL conversation column of both hosts mounts it: in the
// embedded conversation its result link and its "Start new run" open a new tab,
// on /chat they navigate in place (cinatra#6985). This reads that the host's
// declaration reaches the card through the column; each card's own links are
// read in packages/agents.
//
// red-first-pin: the run card on /chat has no new-tab target and starts its new run in place
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const nav = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: nav.push, replace: nav.replace, refresh: vi.fn() }),
  usePathname: () => "/chat",
  useSearchParams: () => new URLSearchParams(),
}));

const createRun = vi.hoisted(() => vi.fn());
const readEvidence = vi.hoisted(() => vi.fn());

// The run card mounts the panel from the agents package's client entry, whose
// other exports this package's runner cannot resolve: the real panel alone.
vi.mock("@cinatra-ai/agents/client-entry", async () => ({
  AgenticRunPanel: (await import("../../../agents/src/agentic-run-panel")).AgenticRunPanel,
}));
// The server actions of the cards: only the run's evidence and its successor
// are what this file reads.
vi.mock("../../../agents/src/run-actions", () => ({
  createAndTriggerRun: createRun,
  resetAgentRun: async () => ({ ok: true }),
  readRunOutputEvidence: readEvidence,
}));
vi.mock("../../../agents/src/run-recommendation-actions", () => ({
  getRunRecommendationHoldStateAction: async () => ({ state: "none" }),
  confirmRunRecommendationAction: async () => ({ ok: true, dispatched: true }),
  skipRunRecommendationAction: async () => ({ ok: true, dispatched: true }),
}));
vi.mock("../../../agents/src/agent-hitl-screen-actions", () => ({
  getAgentHitlScreenStateAction: () => Promise.resolve({ state: "none" }),
}));
vi.mock("../../../agents/src/a2a-actions", () => ({
  getAgentBuilderTask: () => new Promise<never>(() => {}),
  sendAgentBuilderMessage: async () => ({}),
}));
vi.mock("../../../agents/src/hitl-actions", () => ({
  approveReviewTask: async () => undefined,
  rejectReviewTask: async () => undefined,
}));
vi.mock("../../../agents/src/server-actions", () => ({
  getRunRecommendedSkillsAction: async () => [],
  getSkillsForAgentAction: async () => [],
  getFieldRendererContextForAgentBuilderAction: async () => ({}),
  confirmRunSkillSelectionAction: async () => ({ ok: true }),
}));
vi.mock("../pending-call-actions", () => ({
  listPendingToolConfirmations: async () => ({ rows: [] }),
  decidePendingToolCall: async () => ({ ok: true }),
}));
vi.mock("../undo-actions", () => ({
  recentUndoableChangeSetForRunAction: async () => ({ changeSetId: null }),
}));
vi.mock("@/components/data-safety/undo-toast", () => ({
  undoDeepLink: (id: string) => `/objects?undo=${id}`,
}));

import {
  installWidgetServiceStub,
  mountSurface,
  parityAgentRunMessages,
  type SurfaceName,
} from "./conversation-column-harness";

/** The run the conversation's messages name. */
const RUN = "run-2683";

const SEED = {
  status: "completed",
  error: null,
  inputParams: {},
  templateId: "tmpl-1",
  agentPackageName: "@example/draft-writer-agent",
  agUiEnabled: false,
  taskId: null,
  traceId: null,
  messages: [],
  hitlContext: null,
  startedAt: "2027-01-01T00:00:00.000Z",
  completedAt: "2027-01-01T00:01:00.000Z",
  lifecycleMoment: null,
  lifecycleCard: null,
  // The run API always states the review slot: here, no review of an output.
  reviewGate: { ref: null, awaiting: false, producedReviewPark: false, reviewTaskId: null },
};

let services: ReturnType<typeof installWidgetServiceStub>;

// The message list is loaded lazily; load it before the first mount.
beforeAll(async () => {
  await import("../chat-messages-view");
}, 120_000);

beforeEach(() => {
  nav.push.mockClear();
  nav.replace.mockClear();
  createRun.mockReset();
  createRun.mockImplementation(async () => ({ ok: true, runId: "run-next" }));
  readEvidence.mockReset();
  readEvidence.mockImplementation(async () => ({
    ok: true,
    outputs: [{ id: "obj-1", type: "blog_post", title: "How to ship" }],
    hasTranscript: false,
    hasStepResults: false,
  }));
  services = installWidgetServiceStub();
  const serviceFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
    new URL(String(input), "http://conversation").pathname === `/api/agents/runs/${RUN}`
      ? new Response(JSON.stringify(SEED), { headers: { "Content-Type": "application/json" } })
      : serviceFetch(input, init)) as typeof fetch;
});
afterEach(() => {
  cleanup();
  services.restore();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function runCard(surface: SurfaceName) {
  const { container } = await mountSurface(surface, { messages: parityAgentRunMessages() });
  const find = () => container.querySelector<HTMLAnchorElement>('a[href="/artifacts/obj-1"]');
  await waitFor(() => expect(find()).not.toBeNull(), { timeout: 20_000 });
  const button = [...container.querySelectorAll("button")].find(
    (candidate) => candidate.textContent === "Start new run",
  );
  expect(button).toBeDefined();
  // The result shown is the one read for the conversation's own run.
  expect([...new Set(readEvidence.mock.calls.map(([asked]) => asked.runId))]).toEqual([RUN]);
  return { link: find()!, button: button! };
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

/** Lets a minute pass on the fake clock, and runs what was left for later in it. */
async function passAMinute() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60_000);
  });
}

describe("the run card in the conversation column (cinatra#6985)", () => {
  it("the run card in the embedded conversation gives its result a new-tab target and asks for the launcher in a new tab", async () => {
    // The clock is faked before the card mounts, so that what the card leaves
    // for later at the mount runs in the minute below.
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: [...TIMERS] });
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const { link, button } = await runCard("widget");
    expect(link.getAttribute("target")).toBe("_blank");
    expect((link.getAttribute("rel") ?? "").split(" ").sort()).toEqual(["noopener", "noreferrer"]);
    const tab = ["/agents/example/draft-writer-agent/new", "_blank", "noopener,noreferrer"];
    await passAMinute();
    expect(open).not.toHaveBeenCalled();
    expect(createRun).not.toHaveBeenCalled();
    expect(nav.push).not.toHaveBeenCalled();
    expect(nav.replace).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(open.mock.calls).toEqual([tab]);
    await passAMinute();
    expect(open.mock.calls).toEqual([tab]);
    expect(createRun).not.toHaveBeenCalled();
    expect(nav.push).not.toHaveBeenCalled();
    expect(nav.replace).not.toHaveBeenCalled();
  });

  it("the run card on /chat has no new-tab target and starts its new run in place", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: [...TIMERS] });
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const { link, button } = await runCard("chat");
    expect(link.getAttribute("target")).toBeNull();
    expect(link.getAttribute("rel")).toBeNull();
    await passAMinute();
    expect(open).not.toHaveBeenCalled();
    expect(createRun).not.toHaveBeenCalled();
    expect(nav.push).not.toHaveBeenCalled();
    expect(nav.replace).not.toHaveBeenCalled();
    fireEvent.click(button);
    await passAMinute();
    expect(createRun.mock.calls).toEqual([[{ templateSlug: "example/draft-writer-agent" }]]);
    expect(nav.push.mock.calls).toEqual([["/agents/example/draft-writer-agent/run-next"]]);
    expect(nav.replace).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });
});
