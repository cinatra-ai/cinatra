// @vitest-environment jsdom
//
// The links of a run in the embedded conversation (cinatra#6985). Each case
// mounts the widget's real conversation column, with its real run card, run
// panel and screen card, and stands in what the server answers. Each case reads
// one place and fails when that place loses its new tab. /chat is not read
// here, and neither is the launcher that "Start new run" opens.
import { cleanup, fireEvent, render, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GATE_DRAWING_HINT } from "@cinatra-ai/agent-ui-protocol";
import { ViewerAdminProvider } from "@/components/crumb-epoch-context";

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
  error: null as string | null,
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
  hitlContext: null as Record<string, unknown> | null,
  reviewGate: { ref: null, awaiting: false, producedReviewPark: false, reviewTaskId: null },
};

const failed = (error: string) => ({ ...COMPLETED, status: "failed", error });

/** A gate of a run during its work, as the run API names it. */
function gate(xRenderer: string, inputSchema: Record<string, unknown>) {
  return { xRenderer, childRunId: null, reviewTaskId: `wayflow-${TASK}`, inputSchema, currentValues: {} };
}

/** The screen read's answer for that gate, of a run that states no moment. */
function screenOf({ reviewTaskId, xRenderer, inputSchema, currentValues }: ReturnType<typeof gate>) {
  return {
    state: "asking",
    runId: RUN,
    screenRef: null,
    gate: { reviewTaskId, xRenderer, inputSchema, currentValues, fieldName: null },
  };
}

const waiting = (hitlContext: Record<string, unknown>) => ({
  ...COMPLETED,
  status: "pending_approval",
  completedAt: null,
  hitlContext,
});

let services: ReturnType<typeof installWidgetServiceStub>;

// The message list is loaded lazily; load it before the first mount.
beforeAll(async () => {
  await import("../chat-messages-view");
}, 120_000);

beforeEach(() => {
  nav.push.mockClear();
  nav.replace.mockClear();
  nav.refresh.mockClear();
  unused.mockClear();
  createRun.mockReset();
  createRun.mockImplementation(async () => ({ ok: true, runId: "run-next" }));
  readEvidence.mockReset();
  readEvidence.mockImplementation(async ({ runId }: { runId: string }) =>
    runId === RUN
      ? {
          ok: true,
          outputs: [{ id: "obj-1", type: "blog_post", title: "How to ship" }],
          hasTranscript: false,
          hasStepResults: false,
          outputsUnavailable: false,
          unlinkableOutputs: false,
        }
      : { ok: false, error: "run not found" },
  );
});
afterEach(() => {
  expect(unused).not.toHaveBeenCalled();
  cleanup();
  services.restore();
  vi.restoreAllMocks();
});

/**
 * The widget's column over a server that answers this run, to a request with
 * the widget's own credential only. `administrator` is the standing the app's
 * root layout publishes for a signed-in administrator.
 */
function mountWidget(
  run: typeof COMPLETED | ReturnType<typeof waiting>,
  { screen, administrator = false }: { screen?: Record<string, unknown>; administrator?: boolean } = {},
) {
  services = installWidgetServiceStub({
    runSeed: (id) => (id === RUN ? run : null),
    recommendationHold: () => ({ state: "none" }),
    autosave: { enabled: false, userCanConfigure: false, userCanSeeIndicator: false },
    ...(screen ? { hitlScreen: (id: string) => (id === RUN ? screen : null) } : {}),
  });
  const server = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
    String(input).startsWith("/api/") && !new Headers(init?.headers).get("X-Cinatra-Widget-User-Token")
      ? new Response("{}", { status: 401 })
      : server(input, init)) as typeof fetch;
  const column = surfaceElement("widget", { messages: parityAgentRunMessages() });
  const { container } = render(
    administrator ? <ViewerAdminProvider value>{column}</ViewerAdminProvider> : column,
  );
  return within(container);
}

/** A link a person can reach in the column, waited for. */
const link = (column: ReturnType<typeof mountWidget>, name: string | RegExp) =>
  column.findByRole("link", { name }, { timeout: 20_000 });

function expectNewTab(anchor: HTMLElement, href: string) {
  expect(anchor.getAttribute("href")).toBe(href);
  expect(anchor.getAttribute("target")).toBe("_blank");
  expect((anchor.getAttribute("rel") ?? "").split(" ").sort()).toEqual(["noopener", "noreferrer"]);
}

describe("links of a run in the embedded conversation (cinatra#6985)", () => {
  it('a run waiting for approval gives "Review approval" a new-tab target', async () => {
    const column = mountWidget(waiting(gate("", { [GATE_DRAWING_HINT]: null })));
    expectNewTab(await link(column, "Review approval"), `/notifications?run=${RUN}`);
  });

  it("a run that failed on the OpenAI key gives an administrator's key link a new-tab target", async () => {
    const column = mountWidget(
      failed("401 Incorrect API key provided: sk-proj-****. See https://platform.openai.com/account/api-keys."),
      { administrator: true },
    );
    expectNewTab(await link(column, /update your openai api key/i), "/configuration/llm?modal=openai");
  });

  it("a run that failed on the MCP server gives an administrator's configuration link a new-tab target", async () => {
    const column = mountWidget(failed("424 Failed Dependency: could not list the tools of the MCP server."), {
      administrator: true,
    });
    expectNewTab(await link(column, /check your mcp server configuration/i), "/configuration/mcp");
  });

  it("a completed run gives its result link a new-tab target", async () => {
    const column = mountWidget(COMPLETED);
    expectNewTab(await link(column, "How to ship"), "/artifacts/obj-1");
  });

  it('"Start new run" asks for the launcher in a new tab, with no router call and no run creation in the press', async () => {
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const column = mountWidget(COMPLETED);
    const button = await column.findByRole("button", { name: "Start new run" }, { timeout: 20_000 });
    fireEvent.click(button);
    expect(open.mock.calls).toEqual([
      ["/agents/example/draft-writer-agent/new", "_blank", "noopener,noreferrer"],
    ]);
    expect(nav.push).not.toHaveBeenCalled();
    expect(nav.replace).not.toHaveBeenCalled();
    expect(nav.refresh).not.toHaveBeenCalled();
    expect(createRun).not.toHaveBeenCalled();
  });

  it('a card list the run asks about gives its "View" link a new-tab target', async () => {
    const asked = gate("cinatra.schema-field:output", {
      [GATE_DRAWING_HINT]: { type: "card_list", items: [{ title: "Inside", viewUrl: "/artifacts/a-1" }] },
    });
    const column = mountWidget(waiting(asked), { screen: screenOf(asked) });
    expectNewTab(await link(column, /view/i), "/artifacts/a-1");
  });

  it("a table the run asks about gives its cell link a new-tab target", async () => {
    const asked = gate("cinatra.schema-field:output", {
      [GATE_DRAWING_HINT]: {
        type: "contacts_table",
        columns: ["Doc", "docUrl"],
        columnLinks: { Doc: "docUrl" },
        rows: [{ Doc: "Inside", docUrl: "/artifacts/a-1" }],
      },
    });
    const column = mountWidget(waiting(asked), { screen: screenOf(asked) });
    expectNewTab(await link(column, "Inside"), "/artifacts/a-1");
  });
});
