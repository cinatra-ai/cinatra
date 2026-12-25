/**
 * This file proves that each moment the run states writes core's own card onto
 * the run: the recommendation card of a held launch, the review card, the agent
 * input card and the schedule card, each by its written-down card kind. It is
 * one of the proofs for cinatra#5941 that a lifecycle card stays raised by core.
 *
 * The real coordinator runs over a simulated run row for a made-up agent; only
 * the store, the enqueue and the skills hold decision are replaced.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const RUN_ID = "run-made-up-coord-5941";
const ORG_ID = "org-made-up-coord";

const { StubRunTransitionError } = vi.hoisted(() => ({
  StubRunTransitionError: class RunTransitionError extends Error {
    readonly code: string;
    constructor(code: string) {
      super(code);
      this.name = "RunTransitionError";
      this.code = code;
    }
  },
}));

type Row = {
  id: string;
  orgId: string;
  status: string;
  lifecycleMoment: string | null;
  lifecycleCardKind: string | null;
  lifecycleCardRef: string | null;
};
let row: Row;

const store = vi.hoisted(() => ({
  // The launch asks the access setting of the agent (cinatra#7093); this agent has none.
  readAgentTemplateById: vi.fn(async () => null),
  RunTransitionError: null as unknown,
  readAgentRunById: vi.fn(),
  transitionRunStatus: vi.fn(),
  recordRunLifecycleMoment: vi.fn(),
  createAgentRunPendingInput: vi.fn(),
  createAgentRun: vi.fn(),
}));
store.RunTransitionError = StubRunTransitionError;

const enqueue = vi.hoisted(() => ({
  enqueueAgentRun: vi.fn(async () => undefined),
  enqueueDepsForTemplate: vi.fn(() => ({})),
}));
const hold = vi.hoisted(() => ({
  maybeHoldRunForRecommendation: vi.fn(async (): Promise<{ held: boolean; parkId?: string }> => ({ held: false })),
  readRecommendationParkForRun: vi.fn(async () => null),
}));

vi.mock("../store", () => store);
vi.mock("@/lib/agent-run-enqueue", () => enqueue);
vi.mock("@/lib/org-write/run-creation-authority", () => ({
  resolveRunCreationAuthority: vi.fn(async () => ({ kind: "system" })),
}));
vi.mock("../recommendation-hold", () => hold);

import {
  launchAgentRun,
  onAgentHitl,
  onRunStoppedAtReviewGate,
  stateRunScheduleMoment,
} from "../lifecycle-coordinator";

const AUTHORITY = { kind: "system" } as never;

beforeEach(() => {
  vi.clearAllMocks();
  row = {
    id: RUN_ID,
    orgId: ORG_ID,
    status: "pending_input",
    lifecycleMoment: null,
    lifecycleCardKind: null,
    lifecycleCardRef: null,
  };
  store.readAgentRunById.mockImplementation(async (id: string) => (id === row.id ? { ...row } : null));
  store.transitionRunStatus.mockImplementation(async (id: string, from: string, to: string) => {
    if (id !== row.id || row.status !== from) throw new StubRunTransitionError("stale_from_status");
    row.status = to;
  });
  store.recordRunLifecycleMoment.mockImplementation(
    async (input: {
      runId: string;
      moment: string | null;
      cardKind?: string | null;
      cardRef?: string | null;
      onlyWhileStatus?: string;
      onlyWhileMoment?: string | null;
    }) => {
      if (input.runId !== row.id) return;
      if (input.onlyWhileStatus !== undefined && row.status !== input.onlyWhileStatus) return;
      if (input.onlyWhileMoment !== undefined && row.lifecycleMoment !== input.onlyWhileMoment) return;
      row.lifecycleMoment = input.moment;
      row.lifecycleCardKind = input.cardKind ?? null;
      row.lifecycleCardRef = input.cardRef ?? null;
    },
  );
});

describe("the moments the run states raise core's cards (cinatra#5941)", () => {
  // red-first-pin: a person's launch held for its skills question states the recommendation moment
  it("a person's launch held for its skills question states the recommendation moment", async () => {
    store.createAgentRunPendingInput.mockResolvedValueOnce({ id: RUN_ID, orgId: ORG_ID, status: "pending_input" });
    hold.maybeHoldRunForRecommendation.mockResolvedValueOnce({ held: true, parkId: "park-made-up-1" });

    const answer = await launchAgentRun({
      producer: "test_interactive_pre_dispatch",
      frame: { userId: "user-made-up" },
      interactive: true,
      create: {
        kind: "pre_dispatch",
        input: { templateId: "tmpl-made-up", runBy: "user-made-up", inputParams: {}, orgId: ORG_ID },
      },
      dispatch: { kind: "enqueue", options: { jobId: RUN_ID } },
      authority: AUTHORITY,
    } as never);

    expect(answer.moment).toBe("recommendation");
    expect(answer.status).toBe("pending_input");
    expect(row.lifecycleMoment).toBe("recommendation");
    expect(row.lifecycleCardKind).toBe("recommendation_hold");
    expect(row.lifecycleCardRef).toBe("park-made-up-1");
    expect(enqueue.enqueueAgentRun).not.toHaveBeenCalled();
  });

  // red-first-pin: a launch the skills question does not hold states no recommendation moment
  it("a launch the skills question does not hold states no recommendation moment", async () => {
    store.createAgentRunPendingInput.mockResolvedValueOnce({ id: RUN_ID, orgId: ORG_ID, status: "pending_input" });

    await launchAgentRun({
      producer: "test_interactive_pre_dispatch",
      frame: { userId: "user-made-up" },
      interactive: true,
      create: {
        kind: "pre_dispatch",
        input: { templateId: "tmpl-made-up", runBy: "user-made-up", inputParams: {}, orgId: ORG_ID },
      },
      dispatch: { kind: "enqueue", options: { jobId: RUN_ID } },
      authority: AUTHORITY,
    } as never);

    // The launch went ahead: it was queued, and no moment was stated.
    expect(enqueue.enqueueAgentRun).toHaveBeenCalledTimes(1);
    expect(row.status).toBe("queued");
    expect(row.lifecycleMoment).toBeNull();
  });

  // red-first-pin: the review moment writes core's review card onto the run
  it("the review moment writes core's review card onto the run", async () => {
    row.status = "pending_approval";
    await onRunStoppedAtReviewGate({
      run: { id: RUN_ID, orgId: ORG_ID, status: "pending_approval" },
      gateRef: "gate-made-up",
      authority: AUTHORITY,
    });
    expect(row.lifecycleMoment).toBe("review");
    expect(row.lifecycleCardKind).toBe("artifact_review_gate");
    expect(row.lifecycleCardRef).toBe("gate-made-up");
  });

  // red-first-pin: the agent input moment writes core's agent input card onto the run
  it("the agent input moment writes core's agent input card onto the run", async () => {
    row.status = "pending_approval";
    await onAgentHitl({
      run: { id: RUN_ID, orgId: ORG_ID, status: "pending_approval" },
      screenRef: "screen-made-up",
      authority: AUTHORITY,
    });
    expect(row.lifecycleMoment).toBe("hitl");
    expect(row.lifecycleCardKind).toBe("agent_hitl_screen");
    expect(row.lifecycleCardRef).toBe("screen-made-up");
  });

  // red-first-pin: the schedule moment writes core's schedule card onto a run waiting at its trigger choice
  it("the schedule moment writes core's schedule card onto a run waiting at its trigger choice", async () => {
    row.status = "pending_trigger";
    await stateRunScheduleMoment({
      run: { id: RUN_ID, orgId: ORG_ID },
      cardRef: "trigger-made-up",
      authority: AUTHORITY,
    });
    expect(row.lifecycleMoment).toBe("schedule");
    expect(row.lifecycleCardKind).toBe("trigger_schedule_proposal");
    expect(row.lifecycleCardRef).toBe("trigger-made-up");
  });
});
