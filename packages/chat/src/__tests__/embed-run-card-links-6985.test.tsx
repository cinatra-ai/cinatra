// @vitest-environment jsdom
//
// The run card as the REAL conversation column of both hosts mounts it: in the
// embedded conversation its result link and its "Start new run" open a new tab,
// on /chat they navigate in place (cinatra#6985). This reads that the host's
// declaration reaches the card through the column; each card's own links are
// read in packages/agents.
//
// red-first-pin: the run card on /chat stays in place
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

describe("the run card in the conversation column (cinatra#6985)", () => {
  it("the run card in the embedded conversation opens its result in a new tab and asks for the launcher in one", async () => {
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const { link, button } = await runCard("widget");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    await act(async () => {
      fireEvent.click(button);
      // Let what the press left for later run before "nothing" is read.
      await new Promise<void>((done) => setTimeout(done, 0));
    });
    expect(open.mock.calls).toEqual([
      ["/agents/example/draft-writer-agent/new", "_blank", "noopener,noreferrer"],
    ]);
    expect(createRun).not.toHaveBeenCalled();
    expect(nav.push).not.toHaveBeenCalled();
    expect(nav.replace).not.toHaveBeenCalled();
  });

  it("the run card on /chat stays in place", async () => {
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const { link, button } = await runCard("chat");
    expect(link.getAttribute("target")).toBeNull();
    expect(link.getAttribute("rel")).toBeNull();
    await act(async () => {
      fireEvent.click(button);
      await new Promise<void>((done) => setTimeout(done, 0));
    });
    expect(createRun.mock.calls).toEqual([[{ templateSlug: "example/draft-writer-agent" }]]);
    expect(nav.push.mock.calls).toEqual([["/agents/example/draft-writer-agent/run-next"]]);
    expect(nav.replace).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });
});
