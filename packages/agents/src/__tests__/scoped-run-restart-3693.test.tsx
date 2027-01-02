// @vitest-environment jsdom
/**
 * A NEW RUN STARTED FROM A SCOPED RUN STAYS IN THE SCOPE (cinatra#3693).
 *
 * cinatra#2809's acceptance, verbatim: "A run launched from a non-personal
 * scope S gets anchor S and lives at the S-scoped canonical address". The
 * launcher at `<base>/agents/<vendor>/<package>/new` is the one place that
 * knows which vantage a launch was made from, and it mints the anchor itself.
 * But a finished, failed or stopped run offered its next run through the BARE
 * road — "Start new run" created an unanchored run and "Start fresh" opened the
 * bare launcher — so a run begun in a team's Agents tab restarted as a run of
 * no scope at all.
 *
 * D1 — for a scoped run, Start new run and Start fresh go to the scoped
 *      launcher, and no unanchored run is created on the way.
 * D2 — for an unscoped run both keep today's road exactly.
 * D3: for a PERSONAL run the same controls open the PERSONAL launcher
 *      (cinatra#3786). A user-anchored run lives at its bare address by
 *      design, so the bare base used to be all these controls were handed and
 *      the successor was written with no anchor at all. The launcher a
 *      successor opens is now its own value, and for this kind it is
 *      `/personal` while every address of the run itself stays bare.
 *
 * Run:
 *   cd packages/agents && pnpm exec vitest run \
 *     src/__tests__/scoped-run-restart-3693.test.tsx
 */
import React from "react";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const ORG_ID = "88c63f08-4d2e-4c7a-9f1b-2a0d6e5c4b31";
const ORG_BASE = `/organizations/${ORG_ID}`;
const AGENT_ID = "fixture-vendor/blog-draft-writer-agent";
const RUN_ID = "run-3693";
const SCOPED_LAUNCHER = `${ORG_BASE}/agents/${AGENT_ID}/new`;
const BARE_LAUNCHER = `/agents/${AGENT_ID}/new`;
const PERSONAL_BASE = "/personal";
const PERSONAL_LAUNCHER = `${PERSONAL_BASE}/agents/${AGENT_ID}/new`;

const routerPush = vi.hoisted(() => vi.fn());
const createAndTriggerRun = vi.hoisted(() => vi.fn());

vi.mock("lucide-react", () => {
  const StubIcon: React.FC = () => null;
  return new Proxy({} as Record<string, React.FC>, {
    get: (_t, prop) => {
      if (prop === "__esModule") return true;
      if (prop === "then") return undefined;
      if (typeof prop === "symbol") return undefined;
      return StubIcon;
    },
    has: () => true,
    ownKeys: () => ["default"],
    getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true, value: StubIcon }),
  });
});

vi.mock("@/lib/cinatra-toast", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: routerPush, replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/agents",
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("../orchestrator-actions", () => ({
  cancelOrchestratorAction: vi.fn(async () => ({ ok: true })),
  canResumeStoppedOrchestratorAction: vi.fn(async () => true),
  resumeStoppedOrchestratorAction: vi.fn(async () => ({ ok: true })),
}));

vi.mock("../run-actions", () => ({
  startDevChildPreviewRun: vi.fn(async () => ({ ok: false })),
  buildSubmissionMapByStepIndex: vi.fn(async () => []),
  createAndTriggerRun: (args: unknown) => createAndTriggerRun(args),
  resetAgentRun: vi.fn(async () => ({ ok: true })),
  readRunOutputEvidence: vi.fn(async () => ({
    ok: true,
    outputs: [],
    hasTranscript: false,
    hasStepResults: false,
  })),
}));

vi.mock("../run-recommendation-actions", () => ({
  getRunRecommendationHoldStateAction: vi.fn(async () => ({ state: "none" })),
  decideRunRecommendationAction: vi.fn(async () => ({ ok: true })),
}));

vi.mock("../run-name-actions", () => ({
  ensureOrCheckRunNameAction: vi.fn(async () => ({ ok: true, title: "Run 1" })),
}));

vi.mock("../hitl-actions", () => ({
  approveReviewTask: vi.fn(async () => ({ ok: true })),
}));

vi.mock("../server-actions", () => ({
  getFieldRendererContextForAgentBuilderAction: vi.fn(async () => ({})),
  getSkillsForAgentAction: vi.fn(async () => []),
}));

vi.mock("../a2a-actions", () => ({
  getAgentBuilderTask: vi.fn(() => new Promise<never>(() => {})),
  sendAgentBuilderMessage: vi.fn(async () => ({})),
}));

vi.mock("../use-ag-ui-run-stream", () => ({
  followRunAfterItsEnd: vi.fn((_runId: string, resume: () => Promise<unknown>) => resume()),
  useAgUiRunStream: (_runId: string, opts: { initialStatus?: string }) => ({
    status: opts?.initialStatus ?? "completed",
    interruptContext: null,
    messages: [],
    streamedText: "",
    presentationHint: null,
    dataPartFrames: [],
    error: null,
  }),
}));

vi.mock("../use-runtime-field-renderer-bindings", () => ({
  useRuntimeFieldRendererBindings: () => ({ bindings: {}, loading: false }),
}));

vi.mock("../review-gate-card", () => ({
  LIFECYCLE_VIEW_SCHEMA_VERSION: 1,
  ReviewGateCard: () => <div data-testid="review-gate-card" />,
}));

import { toast } from "@/lib/cinatra-toast";
import { resumeStoppedOrchestratorAction } from "../orchestrator-actions";
import { followRunAfterItsEnd } from "../use-ag-ui-run-stream";
import { CHOICE_STOP_RESUME_REFUSAL, DECISION_STOP_RESUME_REFUSAL } from "../hitl-gate-submit";
import { RunCompletionCard } from "../run-completion-affordances";
import { OrchestratorStepperPanel, type OrchestratorStepperPanelProps } from "../orchestrator-stepper-panel";
import { AgenticRunPanel } from "../agentic-run-panel";

beforeEach(() => {
  createAndTriggerRun.mockResolvedValue({ ok: true, runId: "run-next" });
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

afterAll(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
});

function stepperProps(overrides: Partial<OrchestratorStepperPanelProps>): OrchestratorStepperPanelProps {
  return {
    runId: RUN_ID,
    initialStatus: "failed",
    initialError: "WayFlow task failed",
    agUiEnabled: false,
    agentPackageName: "@fixture-vendor/blog-draft-writer-agent",
    inputParams: {},
    stepperSteps: [{ index: 1, stepNumber: 0, label: "Setup", xRenderer: "grouped-setup-form" }],
    agentId: AGENT_ID,
    lgThreadId: null,
    templateId: "tmpl-3693",
    templateName: "Blog draft writer",
    ...overrides,
  };
}

function agenticProps(status: string, launchBase?: string) {
  return {
    runId: RUN_ID,
    initialStatus: status,
    initialError: status === "failed" ? "WayFlow task failed" : null,
    initialMessages: [],
    agUiEnabled: false as boolean | null,
    agentId: AGENT_ID,
    inputParams: {},
    initialStreamedText: "",
    ...(launchBase ? { launchBase } : {}),
  };
}

async function press(name: RegExp) {
  const button = await screen.findByRole("button", { name });
  fireEvent.click(button);
}

describe("D1: a scoped run's next run starts in the same scope", () => {
  it("the completion card's Start new run opens the scoped launcher, creating nothing itself", async () => {
    render(<RunCompletionCard runId={RUN_ID} agentId={AGENT_ID} outputHint="transcript" launchBase={ORG_BASE} />);
    await press(/start new run/i);
    await waitFor(() => expect(routerPush).toHaveBeenCalledWith(SCOPED_LAUNCHER));
    expect(createAndTriggerRun).not.toHaveBeenCalled();
  });

  it("the stepper's completed card hands the base to Start new run", async () => {
    render(<OrchestratorStepperPanel {...stepperProps({ initialStatus: "completed", initialError: null, launchBase: ORG_BASE })} />);
    await press(/start new run/i);
    await waitFor(() => expect(routerPush).toHaveBeenCalledWith(SCOPED_LAUNCHER));
    expect(createAndTriggerRun).not.toHaveBeenCalled();
  });

  it("the stepper's failed card: Start fresh opens the scoped launcher", async () => {
    render(<OrchestratorStepperPanel {...stepperProps({ launchBase: ORG_BASE })} />);
    await press(/start fresh/i);
    expect(routerPush).toHaveBeenCalledWith(SCOPED_LAUNCHER);
  });

  it("the stepper's stopped card: Start fresh opens the scoped launcher", async () => {
    render(<OrchestratorStepperPanel {...stepperProps({ initialStatus: "stopped", initialError: null, launchBase: ORG_BASE })} />);
    await press(/start fresh/i);
    expect(routerPush).toHaveBeenCalledWith(SCOPED_LAUNCHER);
  });

  it("the run panel's failed block: Start new run opens the scoped launcher", async () => {
    render(<AgenticRunPanel {...agenticProps("failed", ORG_BASE)} />);
    await press(/start new run/i);
    await waitFor(() => expect(routerPush).toHaveBeenCalledWith(SCOPED_LAUNCHER));
    expect(createAndTriggerRun).not.toHaveBeenCalled();
  });

  it("the run panel's completion card: Start new run opens the scoped launcher", async () => {
    render(<AgenticRunPanel {...agenticProps("completed", ORG_BASE)} />);
    await press(/start new run/i);
    await waitFor(() => expect(routerPush).toHaveBeenCalledWith(SCOPED_LAUNCHER));
    expect(createAndTriggerRun).not.toHaveBeenCalled();
  });
});

describe("D2: an unscoped run keeps today's road", () => {
  it("Start new run creates the run and opens it at the bare address", async () => {
    render(<RunCompletionCard runId={RUN_ID} agentId={AGENT_ID} outputHint="transcript" />);
    await press(/start new run/i);
    await waitFor(() => expect(routerPush).toHaveBeenCalledWith(`/agents/${AGENT_ID}/run-next`));
    expect(createAndTriggerRun).toHaveBeenCalledWith({ templateSlug: AGENT_ID });
  });

  it("the run panel's failed block keeps it too", async () => {
    render(<AgenticRunPanel {...agenticProps("failed")} />);
    await press(/start new run/i);
    await waitFor(() => expect(routerPush).toHaveBeenCalledWith(`/agents/${AGENT_ID}/run-next`));
    expect(createAndTriggerRun).toHaveBeenCalledWith({ templateSlug: AGENT_ID });
  });

  it("Start fresh on a failed run opens the bare launcher", async () => {
    render(<OrchestratorStepperPanel {...stepperProps({})} />);
    await press(/start fresh/i);
    expect(routerPush).toHaveBeenCalledWith(BARE_LAUNCHER);
  });

  it("Start fresh on a stopped run opens the bare launcher", async () => {
    render(<OrchestratorStepperPanel {...stepperProps({ initialStatus: "stopped", initialError: null })} />);
    await press(/start fresh/i);
    expect(routerPush).toHaveBeenCalledWith(BARE_LAUNCHER);
  });
});

describe("D3: a personal run's next run starts at the personal launcher (cinatra#3786)", () => {
  it("the completion card's Start new run opens the personal launcher, creating nothing itself", async () => {
    render(
      <RunCompletionCard runId={RUN_ID} agentId={AGENT_ID} outputHint="transcript" launchBase={PERSONAL_BASE} />,
    );
    await press(/start new run/i);
    await waitFor(() => expect(routerPush).toHaveBeenCalledWith(PERSONAL_LAUNCHER));
    // The bare road is the one that wrote an unanchored successor. Nothing is
    // created here at all: the launcher mints the anchor and creates the run.
    expect(createAndTriggerRun).not.toHaveBeenCalled();
  });

  it("the stepper's completed card hands the personal base to Start new run", async () => {
    render(
      <OrchestratorStepperPanel
        {...stepperProps({ initialStatus: "completed", initialError: null, launchBase: PERSONAL_BASE })}
      />,
    );
    await press(/start new run/i);
    await waitFor(() => expect(routerPush).toHaveBeenCalledWith(PERSONAL_LAUNCHER));
    expect(createAndTriggerRun).not.toHaveBeenCalled();
  });

  it("the stepper's failed card: Start fresh opens the personal launcher", async () => {
    render(<OrchestratorStepperPanel {...stepperProps({ launchBase: PERSONAL_BASE })} />);
    await press(/start fresh/i);
    expect(routerPush).toHaveBeenCalledWith(PERSONAL_LAUNCHER);
  });

  it("the stepper's stopped card: Start fresh opens the personal launcher", async () => {
    render(
      <OrchestratorStepperPanel
        {...stepperProps({ initialStatus: "stopped", initialError: null, launchBase: PERSONAL_BASE })}
      />,
    );
    await press(/start fresh/i);
    expect(routerPush).toHaveBeenCalledWith(PERSONAL_LAUNCHER);
  });

  it("the run panel's failed block: Start new run opens the personal launcher", async () => {
    render(<AgenticRunPanel {...agenticProps("failed", PERSONAL_BASE)} />);
    await press(/start new run/i);
    await waitFor(() => expect(routerPush).toHaveBeenCalledWith(PERSONAL_LAUNCHER));
    expect(createAndTriggerRun).not.toHaveBeenCalled();
  });

  it("the run panel's completion card: Start new run opens the personal launcher", async () => {
    render(<AgenticRunPanel {...agenticProps("completed", PERSONAL_BASE)} />);
    await press(/start new run/i);
    await waitFor(() => expect(routerPush).toHaveBeenCalledWith(PERSONAL_LAUNCHER));
    expect(createAndTriggerRun).not.toHaveBeenCalled();
  });
});

describe.each(["stopped card", "inline pause"])("resume from the %s", (surface) => {
  it.each([
    ["a decision", DECISION_STOP_RESUME_REFUSAL, DECISION_STOP_RESUME_REFUSAL],
    ["a step that waited for a pick", CHOICE_STOP_RESUME_REFUSAL, CHOICE_STOP_RESUME_REFUSAL],
    ["another error", "other error", "Could not resume this run. Try again or start fresh."],
  ])("shows the expected toast for %s", async (_stop, error, message) => {
    vi.mocked(resumeStoppedOrchestratorAction).mockResolvedValueOnce({ ok: false, error });
    const props = stepperProps({
      initialStatus: surface === "inline pause" ? "running" : "stopped",
      initialError: null,
      lgThreadId: "thread-1",
    });
    render(<OrchestratorStepperPanel {...props} />);
    if (surface === "inline pause") fireEvent.click(await screen.findByRole("button", { name: "Pause" }));
    fireEvent.click(await screen.findByRole("button", { name: "Resume" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(message));
    expect(vi.mocked(followRunAfterItsEnd).mock.calls).toEqual([[RUN_ID, expect.any(Function)]]);
  });
});

describe("a step the host refused", () => {
  const sentence = "The tool does not accept the arguments of this call.";
  const refused = "error executing POST request to {{CINATRA_BASE_URL}}/api/agents/passthrough: 403, " +
    JSON.stringify({ error: sentence, code: "passthrough_step_arguments_invalid" });
  const other = refused.replace("passthrough_step_arguments_invalid", "unknown");

  it.each([["the host's sentence", refused, sentence], ["any other error as it is", other, other]])("the run panel shows %s", async (_what, initialError, shown) => {
    render(<AgenticRunPanel {...agenticProps("failed")} initialError={initialError} />);
    await waitFor(() => expect(Array.from(document.querySelectorAll("pre"), (el) => el.textContent)).toContain(shown));
  });

  it.each([["the host's sentence", refused, sentence], ["any other error as it is", other, other]])("the step view shows %s", async (_what, initialError, shown) => {
    render(<OrchestratorStepperPanel {...stepperProps({ initialError })} />);
    await waitFor(() => expect(document.body.textContent).toContain(shown));
    expect(document.body.textContent?.includes("error executing")).toBe(shown === other);
  });
});
