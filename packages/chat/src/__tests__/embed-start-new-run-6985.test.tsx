// @vitest-environment jsdom
//
// "Start new run" in the embedded conversation (cinatra#6985). The case mounts
// the widget's real conversation column, with its real run card and run panel,
// and stands in what the server answers. The page at the new-run address, which
// creates the run, is not read here.
import { cleanup, fireEvent, render, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const nav = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => nav,
  usePathname: () => "/embed/assistant",
  useSearchParams: () => new URLSearchParams(),
}));

const createRun = vi.hoisted(() => vi.fn());
const readEvidence = vi.hoisted(() => vi.fn());

// The run card mounts the panel from the agents package's client entry, whose
// other exports this package's runner cannot resolve: the real panel alone.
vi.mock("@cinatra-ai/agents/client-entry", async () => ({
  AgenticRunPanel: (await import("../../../agents/src/agentic-run-panel")).AgenticRunPanel,
}));
// The server actions the column imports. The cases reach the two above and the
// two of the panel's reads below; any other answers nothing, and a case fails
// if it is called.
const unused = vi.hoisted(() => vi.fn(() => new Promise<never>(() => {})));
vi.mock("../../../agents/src/run-actions", () => ({
  createAndTriggerRun: createRun,
  resetAgentRun: unused,
  readRunOutputEvidence: readEvidence,
}));
vi.mock("../../../agents/src/run-recommendation-actions", () => ({
  getRunRecommendationHoldStateAction: unused,
  confirmRunRecommendationAction: unused,
  skipRunRecommendationAction: unused,
}));
vi.mock("../../../agents/src/agent-hitl-screen-actions", () => ({
  getAgentHitlScreenStateAction: unused,
}));
vi.mock("../../../agents/src/a2a-actions", () => ({
  getAgentBuilderTask: unused,
  sendAgentBuilderMessage: unused,
}));
vi.mock("../../../agents/src/hitl-actions", () => ({
  approveReviewTask: unused,
  rejectReviewTask: unused,
}));
vi.mock("../../../agents/src/server-actions", () => ({
  getRunRecommendedSkillsAction: unused,
  getSkillsForAgentAction: async () => [],
  getFieldRendererContextForAgentBuilderAction: async () => ({ connectedApps: [] }),
  confirmRunSkillSelectionAction: unused,
}));
vi.mock("../pending-call-actions", () => ({
  listPendingToolConfirmations: unused,
  decidePendingToolCall: unused,
}));
vi.mock("../undo-actions", () => ({
  recentUndoableChangeSetForRunAction: unused,
}));
vi.mock("@/components/data-safety/undo-toast", () => ({
  undoDeepLink: (id: string) => `/objects?undo=${id}`,
}));

import {
  installWidgetServiceStub,
  parityAgentRunMessages,
  surfaceElement,
} from "./conversation-column-harness";

/** The run the conversation's messages name, and its task. */
const RUN = "run-2683";
const TASK = "task-2683";

/** The run as the run API answers it: completed, with no review of an output. */
const COMPLETED = {
  status: "completed",
  error: null,
  inputParams: {},
  startedAt: "2027-01-01T00:00:00.000Z",
  completedAt: "2027-01-01T00:01:00.000Z",
  templateId: "tmpl-1",
  agentPackageName: "@example/draft-writer-agent",
  agUiEnabled: false,
  taskId: TASK,
  traceId: null,
  lifecycleMoment: null,
  lifecycleCard: null,
  messages: [],
  hitlContext: null,
  reviewGate: { ref: null, awaiting: false, producedReviewPark: false, reviewTaskId: null },
};

let services: ReturnType<typeof installWidgetServiceStub>;

// The message list is loaded lazily; load it before the first mount.
beforeAll(async () => {
  await import("../chat-messages-view");
}, 120_000);

beforeEach(() => {
  createRun.mockReset();
  readEvidence.mockReset();
  readEvidence.mockImplementation(async () => ({
    ok: true,
    outputs: [],
    hasTranscript: false,
    hasStepResults: false,
    outputsUnavailable: false,
    unlinkableOutputs: false,
  }));
});
afterEach(() => {
  expect(unused).not.toHaveBeenCalled();
  cleanup();
  services.restore();
  vi.restoreAllMocks();
});

/**
 * The widget's column over a server that answers this run, to a request with
 * the widget's own credential only.
 */
function mountWidget() {
  services = installWidgetServiceStub({
    runSeed: (id) => (id === RUN ? COMPLETED : null),
    recommendationHold: () => ({ state: "none" }),
    autosave: { enabled: false, userCanConfigure: false, userCanSeeIndicator: false },
  });
  const server = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
    String(input).startsWith("/api/") && !new Headers(init?.headers).get("X-Cinatra-Widget-User-Token")
      ? new Response("{}", { status: 401 })
      : server(input, init)) as typeof fetch;
  const { container } = render(surfaceElement("widget", { messages: parityAgentRunMessages() }));
  return within(container);
}

describe('"Start new run" in the embedded conversation (cinatra#6985)', () => {
  it("asks once for the new-run page in a new tab, with no router call and no run created in the press", async () => {
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const column = mountWidget();
    const button = await column.findByRole("button", { name: "Start new run" }, { timeout: 20_000 });

    // A double press.
    fireEvent.click(button);
    fireEvent.click(button);

    expect(open.mock.calls).toEqual([
      ["/agents/example/draft-writer-agent/new", "_blank", "noopener,noreferrer"],
    ]);
    expect(nav.push).not.toHaveBeenCalled();
    expect(nav.replace).not.toHaveBeenCalled();
    expect(nav.refresh).not.toHaveBeenCalled();
    expect(createRun).not.toHaveBeenCalled();
  });
});
