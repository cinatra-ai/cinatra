/**
 * cinatra#7954: a completed run whose last decision was "Allow" ended after its review. The slot says so and keeps
 * naming the review, because the rail keeps its row. Only the database transport and the decision read are replaced.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const data = vi.hoisted(() => ({
  gates: [] as Array<{ reviewTaskId: string; status: string; createdAt: Date }>,
  run: { status: "completed", stepResults: [] as unknown[] },
  decision: null as null | { status: string; createdAt: Date },
}));
vi.mock("../db", () => {
  const rows = (table: object) => {
    const name = (table as Record<symbol, unknown>)[Symbol.for("drizzle:Name")];
    return name === "artifact_review_gates" ? data.gates : name === "agent_runs" ? [data.run] : [];
  };
  const select = () => {
    let table: object = {};
    const chain = {
      from: (t: object) => ((table = t), chain),
      where: () => chain,
      orderBy: () => chain,
      limit: async (n: number) => rows(table).slice(0, n),
      then: (ok: (value: unknown) => unknown, no?: (error: unknown) => unknown) => Promise.resolve(rows(table)).then(ok, no),
    };
    return chain;
  };
  return { db: { select }, agentBuilderPool: {} };
});
vi.mock("../publish-decision-store", () => ({
  readLatestDecisionForRun: vi.fn(async () => data.decision),
}));
vi.mock("../store", () => ({ readAgentRunById: vi.fn(), readAgentTemplateById: vi.fn(), readRunCoOwners: vi.fn() }));
vi.mock("../run-transition", () => ({ transitionRunStatus: vi.fn() }));
vi.mock("../auth-policy", () => ({ enforceRunAccess: vi.fn(), resolveEffectivePolicy: vi.fn() }));

import { readRunReviewSlot } from "../artifact-review-gate-store";
import { runReviewStepReading } from "../run-review-slot-reading";

const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second));

beforeEach(() => {
  data.gates = [{ reviewTaskId: "review", status: "resolved", createdAt: at(1) }];
  data.run = { status: "completed", stepResults: [] };
  data.decision = { status: "released", createdAt: at(5) };
});

describe("the review slot of a run that ended after a decision", () => {
  it("only a completed run whose last decision was Allow ended after its review", async () => {
    const reading = async () => (await readRunReviewSlot("run")).endedAfterAllow === true;
    const readings: Record<string, boolean> = { allowed: await reading() };
    data.decision = { status: "declined", createdAt: at(5) };
    readings.declined = await reading();
    data.decision = null;
    readings.noDecision = await reading();
    data.decision = { status: "released", createdAt: at(5) };
    data.run.status = "running";
    readings.running = await reading();
    data.run.status = "completed";
    data.gates = [{ reviewTaskId: "later", status: "resolved", createdAt: at(9) }, ...data.gates];
    readings.reviewedAgainAfterAllow = await reading();
    data.gates = [{ reviewTaskId: "open", status: "pending", createdAt: at(1) }];
    readings.openReview = await reading();
    // red-first-expect: Only Allow after the review ends it
    expect(readings, "Only Allow after the review ends it").toEqual({
      allowed: true,
      declined: false,
      noDecision: false,
      running: false,
      reviewedAgainAfterAllow: false,
      openReview: false,
    });
  });

  it("the slot still names the review, so the rail keeps its row", async () => {
    const slot = await readRunReviewSlot("run");
    // red-first-expect: The slot names the review and that the run ended after Allow
    expect(slot, "The slot names the review and that the run ended after Allow").toEqual({
      reviewTaskId: "review",
      endedAfterAllow: true,
      awaiting: false,
      parkedOnProducedReview: false,
    });
    expect(runReviewStepReading(slot)).toBe("review");
  });
});
