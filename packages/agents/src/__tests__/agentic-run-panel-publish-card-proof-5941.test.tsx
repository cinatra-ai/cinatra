// @vitest-environment jsdom
/**
 * cinatra#5941 — THE RUN PANEL RAISES CORE'S PUBLISH CARD FROM THE PARKED DECISION.
 *
 * A run parked at its publish gate carries no moment: the panel reads the
 * run's parked decision (`usePublishDecisionCardRead`, through the publish
 * decision card's state action) and mounts core's publish card from that read.
 * This renders the real `AgenticRunPanel` for a made-up run; only the server
 * action that returns the decision record is replaced. Removing the panel's
 * read, or the card it mounts, turns the proof red.
 *
 * This file is the proof unit `agents:run-panel-publish`: its proof records at
 * its end that it ran, and the file's closing check fails the run when it did
 * not.
 */
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";

vi.mock("@cinatra-ai/sdk-ui", () => ({
  LoadingSpinner: () => null,
  PromptField: ({ placeholder }: { placeholder?: string }) => <div data-testid="field-assist-prompt-stub">{placeholder}</div>,
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("lucide-react", () => {
  const StubIcon = () => null;
  return new Proxy({} as Record<string, () => null>, {
    get: (_t, prop) => {
      if (prop === "__esModule") return true;
      if (prop === "then") return undefined;
      if (typeof prop === "symbol") return undefined;
      return StubIcon;
    },
    has: () => true,
    ownKeys: () => ["ArrowRight", "Check", "CheckCircle2", "ChevronDown", "Circle", "CircleDot", "ClipboardList", "ExternalLink", "Loader2", "XCircle", "default"],
    getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true, value: StubIcon }),
  });
});
vi.mock("../hitl-actions", () => ({
  approveReviewTask: vi.fn(async () => undefined),
  rejectReviewTask: vi.fn(async () => undefined),
}));
vi.mock("../a2a-actions", () => ({ getAgentBuilderTask: vi.fn(async () => null) }));
vi.mock("../server-actions", () => ({
  getFieldRendererContextForAgentBuilderAction: vi.fn(async () => ({ connectedApps: [], gmailAliases: [], runId: "run-made-up-publish" })),
  getAuditAvailabilityAction: vi.fn(async () => ({ visible: false, promptCount: 0, skillCount: 0 })),
  getSkillsForAgentAction: vi.fn(async () => []),
}));
vi.mock("../agent-ui-override-registry", () => ({ agentUIOverrideRegistry: { resolve: () => null } }));

// The decision record, as the server action reads it for the run.
const publishStateMock = vi.hoisted(() => vi.fn());
vi.mock("../publish-decision-card-actions", () => ({
  getPublishDecisionCardStateAction: (input: { runId: string }) => publishStateMock(input),
  decidePublishDecisionCardAction: vi.fn(),
}));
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

import {
  expectEveryLifecycleCardProved,
  provedLifecycleCard,
} from "../../../agent-ui-protocol/src/__tests__/support/lifecycle-card-proofs";


const RUN_ID = "run-made-up-publish";
const PARKED = {
  state: "pending",
  runId: RUN_ID,
  agentName: "Made-up publisher",
  rows: [{ label: "Title", value: "A made-up post" }],
  decisionId: "decision-made-up",
  mayDecide: true,
};

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    await Promise.resolve();
  });
}

async function mountPanel() {
  const { AgenticRunPanel } = await import("../agentic-run-panel");
  const mounted = render(
    <AgenticRunPanel
      runId={RUN_ID}
      initialStatus={"pending_approval"}
      initialError={null}
      initialMessages={[]}
      agUiEnabled={true}
    />,
  );
  await flush();
  return mounted;
}

beforeEach(() => {
  cleanup();
  publishStateMock.mockReset();
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("the run panel raises core's publish card (cinatra#5941)", () => {
  // red-first-pin: the run panel reads the parked decision and mounts core's publish card on the run card
  it("the run panel reads the parked decision and mounts core's publish card on the run card", async () => {
    publishStateMock.mockImplementation(async () => PARKED);

    const mounted = await mountPanel();

    // The panel read the run's decision record...
    expect(publishStateMock).toHaveBeenCalled();
    expect((publishStateMock.mock.calls[0] as unknown as [{ runId: string }])[0].runId).toBe(RUN_ID);
    // ...and mounted core's publish card from it, once, on the run card host.
    const cards = mounted.container.querySelectorAll('[data-lifecycle-card="publish_decision"]');
    expect(cards).toHaveLength(1);
    expect(cards[0]!.getAttribute("data-lifecycle-card-host")).toBe("run_card");
    expect(mounted.container.textContent).toContain("A made-up post");
    provedLifecycleCard("publish_decision", "the run panel reads the parked decision and mounts core's publish card");
  });

  // red-first-pin: a run with no parked decision gets no publish card
  it("a run with no parked decision gets no publish card", async () => {
    publishStateMock.mockImplementation(async () => ({ state: "none" }));

    const mounted = await mountPanel();

    expect(mounted.container.querySelector('[data-lifecycle-card="publish_decision"]')).toBeNull();
  });
});

// Proof unit agents:run-panel-publish, closed at the END of the file: its
// closing test runs after the proofs and fails the run when one of them did not
// run (cinatra#5941).
// red-first-pin: every proof of this lifecycle proof unit ran in this run
expectEveryLifecycleCardProved("agents:run-panel-publish");
