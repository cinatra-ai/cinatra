// cinatra#5203: Allow never releases a publish decision whose items the card could not show.
//
// The card draws an artifacts row only when the island proves it (the subject read, then every revision made by this
// run). The release action (approvePublishDecision) asks the SAME answer (publishDecisionItemsShown) in its run-row
// transaction, before the parked -> released write. One row whose items are not shown refuses the Allow: the claim is
// given back, the decision stays parked, the run does not go on, and Do not allow still answers it. A decision with no
// artifacts row, and one whose rows are all drawn, release as before.
//
// Red first: on main the release action asks nothing about the items, so every refusal case below releases the
// decision and resumes the run (the assertions fail), and the table over the island and the release action disagrees
// for every row the island does not draw.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const storeMock = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  readAgentTemplateById: vi.fn(),
  readRunCoOwners: vi.fn(async () => [] as Array<{ userId: string }>),
  transitionRunStatus: vi.fn(async () => undefined),
}));
vi.mock("../store", () => storeMock);

// The revision rows the representation read answers, keyed as the real read is (organization and creating run), and
// which reader ran it: the pool (the island's subject read) or the run-row lock's transaction (the release action).
const revs = vi.hoisted(() => ({ rows: [] as unknown[], current: [] as unknown[], throws: false, readers: [] as string[] }));
const reader = vi.hoisted(() => (name: string) => ({
  execute: vi.fn(),
  select: (columns: Record<string, unknown>) => ({
    from: () => ({
      where: async () => {
        revs.readers.push(name);
        if (revs.throws) throw new Error("db down");
        return columns.currentId ? revs.current : revs.rows;
      },
    }),
  }),
}));
vi.mock("../db", () => ({ db: reader("pool") }));

const decisions = vi.hoisted(() => ({
  insertParkedDecision: vi.fn(),
  withRunRowLock: vi.fn(),
  decide: vi.fn(),
  readDecisionForRunNode: vi.fn(),
  readLatestDecisionForRun: vi.fn(),
  readOpenDecisionForRun: vi.fn(),
  listDueParked: vi.fn(async () => [] as unknown[]),
  listSettledWithWaitingRun: vi.fn(async () => [] as unknown[]),
  readRunBoundGraph: vi.fn(async (): Promise<string | null> => null),
}));
// The items answer and the revision read are the store's own (real); the decision reads and writes are doubles.
vi.mock("../publish-decision-store", async (importOriginal) => ({ ...(await importOriginal<object>()), ...decisions }));

// A publish gate in front of a publishing step whose calls all go to checked host routes (cinatra#4762's route check).
const CHECKED_GRAPH = JSON.stringify({
  component_type: "Flow", id: "pack", name: "pack", start_node: { $component_ref: "start" },
  nodes: ["start", "cinatra_publish_gate__publish", "publish", "end"].map((id) => ({ $component_ref: id })),
  control_flow_connections: [], data_flow_connections: [],
  $referenced_components: {
    start: { component_type: "StartNode", id: "start", name: "start" },
    cinatra_publish_gate__publish: { component_type: "InputMessageNode", id: "cinatra_publish_gate__publish", name: "gate" },
    publish: { component_type: "ParallelFlowNode", id: "publish", name: "publish", metadata: { cinatra: { publishes: true } },
      subflows: [{ component_type: "Flow", id: "b0", name: "b0", start_node: { $component_ref: "s" },
        nodes: [{ $component_ref: "s" }, { $component_ref: "call_0" }],
        $referenced_components: { s: { component_type: "StartNode", id: "s", name: "s" },
          call_0: { component_type: "ApiNode", id: "call_0", name: "call_0", url: "{{CINATRA_BASE_URL}}/api/agents/passthrough", http_method: "POST", data: {} } } }] },
    end: { component_type: "EndNode", id: "end", name: "end" },
  },
});

const enforceRunAccess = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../auth-policy", () => ({ enforceRunAccess, resolveEffectivePolicy: () => "owner-only" }));
vi.mock("@/lib/auth-session", () => ({ resolveOrgRoleForUser: async () => "member" }));

const sendWayflowResume = vi.hoisted(() => vi.fn());
const prepareWayflowResume = vi.hoisted(() => vi.fn());
vi.mock("../review-task-actions", () => ({ sendWayflowResume, prepareWayflowResume }));

const claims = vi.hoisted(() => ({ claimPause: vi.fn(), releasePauseClaim: vi.fn(), settlePauseSend: vi.fn(),
  keepSenderAlive: () => ({ stop: () => undefined }) }));
vi.mock("../run-pause-claim", () => claims);
vi.mock("../agent-run-serde", () => ({ assertAgentRunDispatchAuthorized: async () => undefined }));
vi.mock("../wayflow-url", () => ({ resolveWayflowUrl: (pkg: string) => `http://wayflow.test/${pkg}` }));
vi.mock("@cinatra-ai/a2a", () => ({ resolveLatestWayflowGateTaskId: async () => "task-1" }));

import { approvePublishDecision, declinePublishDecision } from "../publish-decision-actions";
import { readPublishDecisionIslandSubject, readRevisionsMadeByRun } from "../publish-decision-island-subject";

const ITEMS_NOT_SHOWN = {
  ok: false,
  code: "publish_decision_items_not_shown",
  message: "The items of this change could not be shown, so it cannot be allowed. You can still choose Do not allow.",
};

const reviewSeam = { listReviewsOfRevisions: async () => [], releaserMayReadArtifacts: vi.fn(async () => true), listReviews: vi.fn(), hasPendingProducedReview: vi.fn() };
const seamSlot = globalThis as { __cinatraArtifactReviewGateSeam?: unknown };
const previousSeam = seamSlot.__cinatraArtifactReviewGateSeam;
beforeAll(() => { seamSlot.__cinatraArtifactReviewGateSeam = reviewSeam; });
afterAll(() => { seamSlot.__cinatraArtifactReviewGateSeam = previousSeam; });

const ACTOR = { actorType: "human" as const, source: "ui" as const, userId: "user-a" };
const WHO = { actor: ACTOR, roleHints: {} };
const RUN = {
  id: "run-1", templateId: "tmpl-1", orgId: "org-1", runBy: "user-a", authPolicy: null,
  status: "pending_approval", a2aContextId: "ctx-1", a2aTaskId: "task-1", pauseGeneration: 3,
};
const TARGETS = [
  { artifactId: "art-1", representationRevisionId: "rev-1" },
  { artifactId: "art-2", representationRevisionId: "rev-2" },
];
const MADE = TARGETS.map((t) => ({ id: t.representationRevisionId, artifactId: t.artifactId }));
const ARTIFACTS_ROW = { kind: "artifacts", label: "Proposed page", input: "reviewTargets" };
const TEXT_ROW = { label: "Page", input: "pageTitle" };
const TEMPLATE = { id: "tmpl-1", packageName: "@acme/poster", sourceType: "internal", agentAuthPolicy: null, publishRows: null as unknown };

function decision(overrides: Record<string, unknown> = {}) {
  return {
    id: "d1", orgId: "org-1", runId: "run-1", nodeId: "publish", gateTaskId: "task-1", a2aContextId: "ctx-1",
    status: "parked", runGeneration: 0, surfacedValues: { reviewTargets: TARGETS, pageTitle: "About us" }, declaredRows: [TEXT_ROW, ARTIFACTS_ROW],
    decidedBy: null, decidedAt: null, decisionNote: null,
    createdAt: new Date("2026-11-01T00:00:00Z"), expiresAt: new Date("2026-11-02T00:00:00Z"), ...overrides,
  };
}
const useDecision = (d: ReturnType<typeof decision>) => {
  decisions.readOpenDecisionForRun.mockResolvedValue(d);
  decisions.readLatestDecisionForRun.mockResolvedValue(d);
};
const released = () => decisions.decide.mock.calls.filter((c) => (c as unknown[])[1] && ((c as unknown[])[1] as { to: string }).to === "released");

beforeEach(() => {
  vi.clearAllMocks();
  revs.rows = MADE;
  revs.current = MADE.map(r => ({ currentId: r.id, artifactId: r.artifactId }));
  revs.throws = false;
  revs.readers = [];
  reviewSeam.listReviews.mockResolvedValue([{ id: "gate-1", status: "resolved", disposition: "approve",
    createdAt: new Date("2026-11-01T00:00:00Z"), runGeneration: 0, fingerprint: "e".repeat(64), resolvedBy: "user-reviewer", successorGateId: null }]);
  reviewSeam.hasPendingProducedReview.mockResolvedValue(false);
  reviewSeam.releaserMayReadArtifacts.mockResolvedValue(true);
  storeMock.readAgentRunById.mockResolvedValue(RUN);
  storeMock.readAgentTemplateById.mockResolvedValue(TEMPLATE);
  storeMock.transitionRunStatus.mockResolvedValue(undefined);
  decisions.withRunRowLock.mockImplementation(async (_runId: string, fn: (tx: unknown, run: unknown) => Promise<unknown>) =>
    fn(reader("tx"), { orgId: "org-1", resetGeneration: 0 }));
  decisions.readRunBoundGraph.mockResolvedValue(CHECKED_GRAPH);
  decisions.decide.mockImplementation(async (id: string, change: { to: string }) => ({ outcome: "won", decision: decision({ id, status: change.to }) }));
  useDecision(decision());
  prepareWayflowResume.mockResolvedValue({ client: "c", metadata: {}, messageId: "m-1" });
  sendWayflowResume.mockResolvedValue({ id: "task-2", contextId: "ctx-1", status: { state: "completed" } });
  claims.claimPause.mockResolvedValue({ kind: "claimed", token: "tok-1", generation: 4, expiresAt: new Date("2026-11-01T00:01:00Z") });
  claims.releasePauseClaim.mockResolvedValue("released");
  claims.settlePauseSend.mockResolvedValue("settled");
});

/** A declared artifacts row the card does not draw at all (no own surfaced value): no line, no island, nothing to send.
 *  The island asked about it directly still answers nothing (value_missing); the release skips it. */
const NOT_DRAWN: Array<[string, () => void]> = [
  ["the decision surfaced no value for the row", () => { useDecision(decision({ surfacedValues: { pageTitle: "About us" } })); }],
  ["the row's value is inherited, not the decision's own", () => {
    useDecision(decision({ surfacedValues: Object.assign(Object.create({ reviewTargets: TARGETS }), { pageTitle: "About us" }) }));
  }],
];

/** Every artifacts row the card DRAWS whose items are not shown (its "could not be shown" line, or an island that
 *  settles empty), with the data that makes it so. */
const NOT_SHOWN: Array<[string, () => void]> = [
  ["one item's revision was made by another run", () => { revs.rows = MADE.slice(0, 1); }],
  ["one item's revision is missing", () => { revs.rows = []; }],
  ["one item's revision is named with another artifact", () => { revs.rows = [MADE[0], { id: "rev-2", artifactId: "art-9" }]; }],
  ["the revision read fails", () => { revs.throws = true; }],
  ["one item's revision id is over-long", () => {
    useDecision(decision({ surfacedValues: { reviewTargets: [{ artifactId: "art-1", representationRevisionId: "r".repeat(257) }] } }));
  }],
  ["the decision was recorded for another organization", () => { useDecision(decision({ orgId: "org-2" })); }],
  ["one item entry is malformed", () => {
    useDecision(decision({ surfacedValues: { reviewTargets: [...TARGETS, { artifactId: "art-3" }] } }));
  }],
  ["the item list is empty", () => { useDecision(decision({ surfacedValues: { reviewTargets: [] } })); }],
  ["the row's value is not a list", () => { useDecision(decision({ surfacedValues: { reviewTargets: "art-1" } })); }],
  ["the row has more items than the cap (51)", () => {
    useDecision(decision({ surfacedValues: { reviewTargets: Array.from({ length: 51 }, (_, i) => ({ artifactId: `a${i}`, representationRevisionId: `r${i}` })) } }));
  }],
  ["the decision kept no rows and the template's current artifacts row is not made by the run", () => {
    useDecision(decision({ declaredRows: null }));
    storeMock.readAgentTemplateById.mockResolvedValue({ ...TEMPLATE, publishRows: { publish: [ARTIFACTS_ROW] } });
    revs.rows = MADE.slice(0, 1);
  }],
];

describe("Allow again after a failed resume", () => {
  const input = { runId: RUN.id, actorContext: ACTOR };

  beforeEach(async () => {
    prepareWayflowResume.mockRejectedValueOnce(new Error("preparation failed"));
    await expect(approvePublishDecision(input)).rejects.toMatchObject({ code: "publish_resume_failed" });
    expect(released()).toHaveLength(1);
    expect(sendWayflowResume).not.toHaveBeenCalled();
    vi.clearAllMocks();
    decisions.readOpenDecisionForRun.mockResolvedValue(null);
    decisions.readLatestDecisionForRun.mockResolvedValue(decision({
      status: "released", decidedBy: "user-a", releasedPauseGeneration: RUN.pauseGeneration,
    }));
  });

  it("gives back the claim without resuming when an item was replaced", async () => {
    revs.current = revs.current.slice(0, 1);
    expect(await approvePublishDecision(input)).toEqual(ITEMS_NOT_SHOWN);
    expect(sendWayflowResume).not.toHaveBeenCalled();
    expect(storeMock.transitionRunStatus).not.toHaveBeenCalled();
    expect(decisions.decide).not.toHaveBeenCalled();
    expect(claims.releasePauseClaim).toHaveBeenCalledWith({ runId: RUN.id, orgId: RUN.orgId, token: "tok-1" }, expect.anything());
  });

  it("refuses Allow again without recorded rows after the template lost the row and an item was replaced", async () => {
    decisions.readLatestDecisionForRun.mockResolvedValue(decision({
      status: "released", decidedBy: "user-a", releasedPauseGeneration: RUN.pauseGeneration, declaredRows: null,
    }));
    storeMock.readAgentTemplateById.mockResolvedValue({ ...TEMPLATE, publishRows: { publish: [] } });
    revs.current = revs.current.slice(0, 1);
    expect(await approvePublishDecision(input)).toEqual(ITEMS_NOT_SHOWN);
    expect(sendWayflowResume).not.toHaveBeenCalled();
    expect(storeMock.transitionRunStatus).not.toHaveBeenCalled();
    expect(decisions.decide).not.toHaveBeenCalled();
    expect(claims.releasePauseClaim).toHaveBeenCalledWith({ runId: RUN.id, orgId: RUN.orgId, token: "tok-1" }, expect.anything());
  });

  it("resumes once without another decision write when the items are unchanged", async () => {
    expect(await approvePublishDecision(input)).toEqual({ ok: true, resumed: true });
    expect(sendWayflowResume).toHaveBeenCalledTimes(1);
    expect(decisions.decide).not.toHaveBeenCalled();
  });
});

describe("Allow on a decision whose items could not be shown (cinatra#5203)", () => {
  it.each([1, 2])("withholds a row of %i items when its last revision was replaced", async (count) => {
    useDecision(decision({ surfacedValues: { reviewTargets: TARGETS.slice(0, count) } }));
    const ask = { runId: "run-1", decisionId: "d1", input: "reviewTargets", who: WHO };
    expect(await readPublishDecisionIslandSubject(ask)).toMatchObject({ targets: TARGETS.slice(0, count) });
    revs.current = revs.current.slice(0, count - 1);
    expect(await readPublishDecisionIslandSubject(ask)).toBeNull();
    expect(await approvePublishDecision({ runId: "run-1", actorContext: ACTOR })).toEqual(ITEMS_NOT_SHOWN);
    expect(released()).toEqual([]);
  });

  it.each(NOT_SHOWN)("release is refused when %s, and the decision stays parked", async (_name, arrange) => {
    arrange();
    expect(await approvePublishDecision({ runId: "run-1", actorContext: ACTOR })).toEqual(ITEMS_NOT_SHOWN);
    expect(released()).toEqual([]);
    // The run does not go on: no move, no preparation, no send; the claim is given back.
    expect(storeMock.transitionRunStatus).not.toHaveBeenCalled();
    expect(prepareWayflowResume).not.toHaveBeenCalled();
    expect(sendWayflowResume).not.toHaveBeenCalled();
    expect(claims.releasePauseClaim).toHaveBeenCalledWith({ runId: "run-1", orgId: "org-1", token: "tok-1" }, expect.anything());
  });

  // red-first-pin: a declared artifacts row the card does not draw releases as before when the decision surfaced no value for the row
  // red-first-pin: a declared artifacts row the card does not draw releases as before when the row's value is inherited, not the decision's own
  it.each(NOT_DRAWN)("a declared artifacts row the card does not draw releases as before when %s", async (_name, arrange) => {
    arrange();
    // The island asked about the row directly still draws nothing (value_missing).
    expect(await readPublishDecisionIslandSubject({ runId: "run-1", decisionId: "d1", input: "reviewTargets", who: WHO })).toBeNull();
    expect(await approvePublishDecision({ runId: "run-1", actorContext: ACTOR })).toEqual({ ok: true, resumed: true });
    expect(released()).toHaveLength(1);
    expect(sendWayflowResume).toHaveBeenCalledTimes(1);
  });

  it("a decision with one drawn row whose items are shown and one valueless artifacts row releases as before", async () => {
    useDecision(decision({
      declaredRows: [ARTIFACTS_ROW, { kind: "artifacts", label: "Other", input: "otherTargets" }],
      surfacedValues: { reviewTargets: TARGETS },
    }));
    expect(await approvePublishDecision({ runId: "run-1", actorContext: ACTOR })).toEqual({ ok: true, resumed: true });
    expect(released()).toHaveLength(1);
    expect(revs.readers).toEqual(["tx", "tx"]);
  });

  it("a second artifacts row whose items are not shown refuses the whole decision", async () => {
    useDecision(decision({
      declaredRows: [ARTIFACTS_ROW, { kind: "artifacts", label: "Other", input: "otherTargets" }],
      surfacedValues: { reviewTargets: TARGETS, otherTargets: [{ artifactId: "art-x", representationRevisionId: "rev-x" }] },
    }));
    expect(await approvePublishDecision({ runId: "run-1", actorContext: ACTOR })).toEqual(ITEMS_NOT_SHOWN);
    expect(released()).toEqual([]);
  });

  it("the items are read in the release transaction, before the release write", async () => {
    revs.rows = MADE.slice(0, 1);
    await approvePublishDecision({ runId: "run-1", actorContext: ACTOR });
    expect(revs.readers).toEqual(["tx"]);
  });

  it("Do not allow still works when the person cannot read a run-made item", async () => {
    // Every read is refused, also one that Do not allow would make.
    reviewSeam.releaserMayReadArtifacts.mockResolvedValue(false);
    const answer = await approvePublishDecision({ runId: "run-1", actorContext: ACTOR });
    // red-first-expect: An unreadable item keeps the decision parked
    expect(answer, "An unreadable item keeps the decision parked").toEqual(ITEMS_NOT_SHOWN);
    expect(decisions.decide).not.toHaveBeenCalled();
    expect(await declinePublishDecision({ runId: "run-1", actorContext: ACTOR, note: "not what I expected" })).toEqual({ ok: true, runStopped: true });
    expect(decisions.decide).toHaveBeenCalledWith("d1", { from: "parked", to: "declined", actor: "user-a", note: "not what I expected" });
    expect(storeMock.transitionRunStatus.mock.calls.map((c) => (c as unknown[]).slice(0, 3))).toEqual([["run-1", "pending_approval", "stopped"]]);
    expect(sendWayflowResume).not.toHaveBeenCalled();
  });

  // red-first-pin: a decision whose artifacts rows are all drawn releases as before
  it("a decision whose artifacts rows are all drawn releases as before", async () => {
    expect(await approvePublishDecision({ runId: "run-1", actorContext: ACTOR })).toEqual({ ok: true, resumed: true });
    expect(decisions.decide).toHaveBeenCalledWith("d1", { from: "parked", to: "released", actor: "user-a", pauseGeneration: 4 }, expect.anything());
    expect(sendWayflowResume).toHaveBeenCalledTimes(1);
  });

  // red-first-pin: a decision with no artifacts row releases as before, with no revision read
  it("a decision with no artifacts row releases as before, with no revision read", async () => {
    useDecision(decision({ declaredRows: [TEXT_ROW], surfacedValues: { pageTitle: "About us" } }));
    revs.rows = [];
    expect(await approvePublishDecision({ runId: "run-1", actorContext: ACTOR })).toEqual({ ok: true, resumed: true });
    expect(released()).toHaveLength(1);
    expect(revs.readers).toEqual([]);
  });

  it("refuses the first Allow without recorded rows even when the template lists valid items", async () => {
    useDecision(decision({ declaredRows: null }));
    storeMock.readAgentTemplateById.mockResolvedValue({ ...TEMPLATE, publishRows: { publish: [ARTIFACTS_ROW] } });
    expect(await approvePublishDecision({ runId: RUN.id, actorContext: ACTOR })).toEqual(ITEMS_NOT_SHOWN);
    expect(decisions.decide).not.toHaveBeenCalled();
    expect(storeMock.transitionRunStatus).not.toHaveBeenCalled();
    expect(sendWayflowResume).not.toHaveBeenCalled();
    expect(claims.releasePauseClaim).toHaveBeenCalledWith({ runId: RUN.id, orgId: RUN.orgId, token: "tok-1" }, expect.anything());
  });

  it("refuses a decision without recorded rows even when the template has none", async () => {
    useDecision(decision({ declaredRows: null, surfacedValues: {} }));
    expect(await approvePublishDecision({ runId: RUN.id, actorContext: ACTOR })).toEqual(ITEMS_NOT_SHOWN);
  });
});

describe("the island and the release action answer the same for the same rows (cinatra#5203)", () => {
  const SHOWN: Array<[string, () => void]> = [
    ["every item made by the run", () => undefined],
    ["duplicate entries, folded as the island folds them", () => {
      useDecision(decision({ surfacedValues: { reviewTargets: [...TARGETS, TARGETS[0]] } }));
    }],
    ["a decision recorded with no organization", () => { useDecision(decision({ orgId: null })); }],
  ];
  const rows = [...SHOWN.map(([n, a]) => [n, a, true] as const), ...NOT_SHOWN.map(([n, a]) => [n, a, false] as const)];

  // red-first-pin: every item made by the run
  // red-first-pin: duplicate entries, folded as the island folds them
  // red-first-pin: a decision recorded with no organization
  it.each(rows)("%s", async (_name, arrange, shown) => {
    arrange();
    // The island: its subject read (the row, its frozen items) and then every revision made by this run, as the island
    // loader runs them (publish-decision-island.ts steps 1 and 3).
    const subject = await readPublishDecisionIslandSubject({ runId: "run-1", decisionId: "d1", input: "reviewTargets", who: WHO });
    const island = subject !== null &&
      (await readRevisionsMadeByRun({ orgId: subject.orgId, runId: subject.runId, targets: subject.targets })) === true;
    const answer = await approvePublishDecision({ runId: "run-1", actorContext: ACTOR });
    const releasedIt = answer.ok === true && released().length === 1;
    expect({ island, release: releasedIt }).toEqual({ island: shown, release: shown });
  });
});
