/**
 * cinatra#7954: after "Allow" the run page names the step that runs. The name is the one the author gave the step in the
 * graph the run is bound to; it is told only while the run is running, and a step without a name of its own has none.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

process.env.BETTER_AUTH_SECRET ??= "test-secret-for-publish-card-step-name";

const data = vi.hoisted(() => ({ graph: null as string | null, released: 4 as number | null }));
vi.mock("../store", () => ({
  readAgentRunById: vi.fn(),
  readAgentTemplateById: vi.fn(async () => ({ id: "template", name: "List curator" })),
  readRunCoOwners: vi.fn(async () => []),
  transitionRunStatus: vi.fn(),
}));
vi.mock("../publish-decision-store", () => ({
  readLatestDecisionForRun: vi.fn(async () => ({
    id: "decision", runId: "run", nodeId: "create", status: "released", declaredRows: [], surfacedValues: {},
    decidedBy: "user", decisionNote: null, releasedPauseGeneration: data.released,
  })),
  readRunBoundGraph: vi.fn(async () => data.graph),
}));
vi.mock("../publish-decision-actions", async (actual) => ({
  ...(await actual<typeof import("../publish-decision-actions")>()),
  releasedPublishAwaitsResume: vi.fn(async () => false),
}));
vi.mock("@/lib/lifecycle/lifecycle-settled-outcome", () => ({ readDeciderName: vi.fn(async () => "Ana") }));

import { parsePublishDecisionCardState } from "../publish-decision-card";
import { publishDecisionCardStateForRun } from "../publish-decision-card-core";

const NAME = "Create the list and add its members";
const graph = (...steps: Array<Record<string, unknown>>) =>
  JSON.stringify({ $referenced_components: Object.fromEntries(steps.map((step, i) => [`step-${i}`, step])) });
// The release was recorded at pause generation 4, and the resume raised it to 5.
const card = async (status = "running", pauseGeneration = 5) => {
  const run = { id: "run", templateId: "template", orgId: "org", runBy: "user", status, pauseGeneration };
  const who = { actor: { actorType: "human", source: "ui", userId: "user" }, roleHints: {} };
  const state = await publishDecisionCardStateForRun(run as never, who as never);
  return parsePublishDecisionCardState(JSON.parse(JSON.stringify(state)));
};

beforeEach(() => {
  data.released = 4;
  data.graph = graph({ id: "create", name: NAME }, { id: "other", name: "Other" });
});

describe("the allowed card names the step the run goes on with", () => {
  it("carries the step's own name to the panel", async () => {
    // red-first-expect: The allowed card names the running step
    expect(await card(), "The allowed card names the running step").toMatchObject({ state: "approved", runningStepName: NAME });
  });

  it.each([
    ["the step is named like its id", () => graph({ id: "create", name: "create" })],
    ["the step has no name", () => graph({ id: "create" })],
    ["two steps carry the id", () => graph({ id: "create", name: NAME }, { id: "create", name: "Other" })],
    ["the graph cannot be read", () => "{"],
    ["the run has no graph", () => null],
  ])("tells no name when %s", async (_case, value) => {
    data.graph = value();
    const state = await card();
    expect(state).toMatchObject({ state: "approved", deciderName: "Ana" });
    expect(state).not.toHaveProperty("runningStepName");
  });

  it("tells no running step once the run ended", async () => {
    const state = await card("completed");
    expect(state).toMatchObject({ state: "approved", deciderName: "Ana" });
    expect(state).not.toHaveProperty("runningStepName");
  });

  // 6: the next pause, stopped there and resumed, which raises nothing; 7: that pause answered.
  it.each([6, 7])("tells no name once the run paused again and went on (pause generation %i)", async (generation) => {
    const state = await card("running", generation);
    expect(state).toMatchObject({ state: "approved", deciderName: "Ana" });
    expect(state).not.toHaveProperty("runningStepName");
  });

  it("tells no name for a release that recorded no pause", async () => {
    data.released = null;
    const state = await card();
    expect(state).toMatchObject({ state: "approved", deciderName: "Ana" });
    expect(state).not.toHaveProperty("runningStepName");
  });
});
