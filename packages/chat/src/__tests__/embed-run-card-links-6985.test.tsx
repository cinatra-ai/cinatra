// @vitest-environment jsdom
//
// The links of a run in the embedded conversation (cinatra#6985). Each case
// mounts the widget's real conversation column, with its real run card, run
// panel and screen card, and stands in what the server answers. Each case reads
// one place and fails when that place loses its new tab. /chat is not read
// here, and neither is the launcher that "Start new run" opens.
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GATE_DRAWING_HINT } from "@cinatra-ai/agent-ui-protocol";
import { ViewerAdminProvider } from "@/components/crumb-epoch-context";

const nav = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: nav.push, replace: nav.replace, refresh: vi.fn() }),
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
// The server actions the column imports, each answering in the action's shape.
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
  getAgentHitlScreenStateAction: async () => ({ state: "none" }),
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
  getFieldRendererContextForAgentBuilderAction: async () => ({ connectedApps: [] }),
  confirmRunSkillSelectionAction: async () => ({ ok: true }),
}));
vi.mock("../pending-call-actions", () => ({
  listPendingToolConfirmations: async () => ({ rows: [] }),
  decidePendingToolCall: async () => ({ ok: true }),
}));
vi.mock("../undo-actions", () => ({
  recentUndoableChangeSetForRunAction: async () => null,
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

/** A gate of a run during its work, as the run API and the screen read name it. */
function gate(xRenderer: string, inputSchema: Record<string, unknown>) {
  return { xRenderer, childRunId: null, reviewTaskId: `wayflow-${TASK}`, inputSchema, currentValues: {} };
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
    expect(createRun).not.toHaveBeenCalled();
  });

  it('a card list the run asks about gives its "View" link a new-tab target', async () => {
    const asked = gate("cinatra.schema-field:output", {
      [GATE_DRAWING_HINT]: { type: "card_list", items: [{ title: "Inside", viewUrl: "/artifacts/a-1" }] },
    });
    const column = mountWidget(waiting(asked), {
      screen: { state: "asking", runId: RUN, screenRef: "hitl-screen-ref-6985", gate: { ...asked, fieldName: null } },
    });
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
    const column = mountWidget(waiting(asked), {
      screen: { state: "asking", runId: RUN, screenRef: "hitl-screen-ref-6985", gate: { ...asked, fieldName: null } },
    });
    expectNewTab(await link(column, "Inside"), "/artifacts/a-1");
  });
});
