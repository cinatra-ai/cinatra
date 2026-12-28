// cinatra#5649: Allow stores the rule of the review fence the release passed on, and the call-site check of the model
// bridge and the passthrough road reads it. A card of items a person approved in an earlier run (a run with no review
// of its own) is released with basis `earlier_reviews`; the call under it stays on that rule, so a review the run gains
// after the release refuses the call instead of moving it to the run's own rule. A run with its own review is released
// as before (no basis named: `own_review`). Made-up fixtures only: no extension is read.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const storeMock = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  readAgentTemplateById: vi.fn(),
  readRunCoOwners: vi.fn(async () => [] as Array<{ userId: string }>),
  transitionRunStatus: vi.fn(async () => undefined),
}));
vi.mock("../store", () => storeMock);

// The revision rows this run made (none by default: the items were approved in an earlier run).
const made = vi.hoisted(() => ({ rows: [] as Array<{ id: string; artifactId: string }>, earlier: [] as Array<{ id: string; artifactId: string }> }));
// The read of the current revisions names `currentId`; nothing was replaced here.
const reader = vi.hoisted(() => () => ({ execute: vi.fn(), select: (columns?: Record<string, unknown>) => ({ from: () => ({ where: async () =>
  columns && "currentId" in columns
    ? [{ currentId: "rev-1", artifactId: "art-1" }, { currentId: "rev-2", artifactId: "art-2" },
        ...[...made.rows, ...made.earlier].map(({ id, artifactId }) => ({ currentId: id, artifactId }))]
    : made.rows }) }) }));
vi.mock("../db", () => ({ db: reader() }));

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
  claimPublishCall: vi.fn(async () => true),
  endPublishCall: vi.fn(async () => undefined),
}));
vi.mock("../publish-decision-store", async (importOriginal) => ({ ...(await importOriginal<object>()), ...decisions }));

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

import { approvePublishDecision, publishCallAllowed } from "../publish-decision-actions";

const PERSON = "e".repeat(64);
const TARGETS = [
  { artifactId: "art-1", representationRevisionId: "rev-1" },
  { artifactId: "art-2", representationRevisionId: "rev-2" },
];
const OWN = { id: "own-1", status: "resolved", disposition: "approve", runGeneration: 0, fingerprint: PERSON, resolvedBy: "user-reviewer" };
const seam = { own: [] as unknown[], readable: new Set<string>(), pending: false, declined: false, fails: false,
  declinedItem: null as string | null };
const reviewSeam = {
  listReviews: async () => { if (seam.fails) throw new Error("review store down"); return seam.own; },
  hasPendingProducedReview: async () => seam.pending,
  listReviewsOfRevisions: vi.fn(async (q: { orgId: string; targets: typeof TARGETS }) => q.targets.map((t) => ({ ...t,
    reviews: q.orgId !== "org-1" ? [] : [{ runId: "run-0", status: "resolved", disposition: "approve", fingerprint: PERSON, resolvedBy: "user-reviewer" },
      ...((seam.declined && t.artifactId === "art-2") || t.artifactId === seam.declinedItem
        ? [{ status: "resolved", disposition: "reject", fingerprint: PERSON, resolvedBy: "user-reviewer" }] : [])] }))),
  releaserMayReadArtifacts: vi.fn(async (q: { orgId: string; userId: string; artifactIds: string[] }) =>
    q.orgId === "org-1" && q.artifactIds.every((id) => seam.readable.has(`${q.userId}/${id}`))),
};
const seamSlot = globalThis as { __cinatraArtifactReviewGateSeam?: unknown };
const previousSeam = seamSlot.__cinatraArtifactReviewGateSeam;
beforeAll(() => { seamSlot.__cinatraArtifactReviewGateSeam = reviewSeam; });
afterAll(() => { seamSlot.__cinatraArtifactReviewGateSeam = previousSeam; });

const ACTOR = { actorType: "human" as const, source: "ui" as const, userId: "user-a" };
const RUN = { id: "run-1", templateId: "tmpl-1", orgId: "org-1", runBy: "user-a", authPolicy: null,
  status: "pending_approval", a2aContextId: "ctx-1", a2aTaskId: "task-1", pauseGeneration: 3, resetGeneration: 0 };
const ROWS = [{ label: "Page", input: "pageTitle" }, { kind: "artifacts", label: "Messages", input: "messages" }];
const TEMPLATE = { id: "tmpl-1", packageName: "@acme/sender", sourceType: "internal", agentAuthPolicy: null, publishRows: null,
  publishingSteps: ["publish"] };
const decision = (over: Record<string, unknown> = {}) => ({
  id: "d1", orgId: "org-1", runId: "run-1", nodeId: "publish", gateTaskId: "task-1", a2aContextId: "ctx-1",
  status: "parked", surfacedValues: { messages: TARGETS, pageTitle: "Hello" }, declaredRows: ROWS, runGeneration: 0,
  decidedBy: null, decidedAt: null, decisionNote: null,
  createdAt: new Date("2026-12-01T00:00:00Z"), expiresAt: new Date("2026-12-02T00:00:00Z"), ...over,
});
const releases = () => decisions.decide.mock.calls.filter((c) => ((c as unknown[])[1] as { to?: string } | undefined)?.to === "released")
  .map((c) => (c as unknown[])[1] as Record<string, unknown>);
const allow = () => approvePublishDecision({ runId: "run-1", actorContext: ACTOR });
const callAllowed = () => publishCallAllowed({ id: "run-1", templateId: "tmpl-1" }, "publish", () => undefined);
const releasedOn = (releaseBasis: unknown) =>
  decisions.readDecisionForRunNode.mockResolvedValue(decision({ status: "released", decidedBy: "user-a", releaseBasis }));

beforeEach(() => {
  vi.clearAllMocks();
  made.rows = [];
  made.earlier = [];
  Object.assign(seam, { declinedItem: null, own: [], readable: new Set(["user-a/art-1", "user-a/art-2"]), pending: false, declined: false, fails: false });
  storeMock.readAgentRunById.mockResolvedValue(RUN);
  storeMock.readAgentTemplateById.mockResolvedValue(TEMPLATE);
  decisions.withRunRowLock.mockImplementation(async (_runId: string, fn: (tx: unknown, run: unknown) => Promise<unknown>) =>
    fn(reader(), { orgId: "org-1", resetGeneration: 0, status: "running" }));
  decisions.readRunBoundGraph.mockResolvedValue(CHECKED_GRAPH);
  decisions.decide.mockImplementation(async (id: string, change: { to: string }) => ({ outcome: "won", decision: decision({ id, status: change.to }) }));
  decisions.readOpenDecisionForRun.mockResolvedValue(decision());
  decisions.readLatestDecisionForRun.mockResolvedValue(decision());
  releasedOn("earlier_reviews");
  decisions.claimPublishCall.mockResolvedValue(true);
  prepareWayflowResume.mockResolvedValue({ client: "c", metadata: {}, messageId: "m-1" });
  sendWayflowResume.mockResolvedValue({ id: "task-2", contextId: "ctx-1", status: { state: "completed" } });
  claims.claimPause.mockResolvedValue({ kind: "claimed", token: "tok-1", generation: 4, expiresAt: new Date("2026-12-01T00:01:00Z") });
  claims.releasePauseClaim.mockResolvedValue("released");
  claims.settlePauseSend.mockResolvedValue("settled");
});

describe("cinatra#5649 — Allow stores the basis its release passed on", () => {
  it("a card of items approved in an earlier run is released with basis earlier_reviews, in the releasing write", async () => {
    expect(await allow()).toEqual({ ok: true, resumed: true });
    // red-first-expect: Allow checks read access once
    expect(reviewSeam.releaserMayReadArtifacts, "Allow checks read access once").toHaveBeenCalledTimes(1);
    expect(releases()).toEqual([expect.objectContaining({ to: "released", actor: "user-a", releaseBasis: "earlier_reviews" })]);
  });

  it("a run with its own approved review is released as before, naming no basis (own_review)", async () => {
    seam.own = [OWN];
    made.rows = TARGETS.map((t) => ({ id: t.representationRevisionId, artifactId: t.artifactId }));
    expect(await allow()).toEqual({ ok: true, resumed: true });
    expect(releases()).toEqual([{ from: "parked", to: "released", actor: "user-a", pauseGeneration: 4 }]);
  });

  it("refuses the release when the decider may not read an item, a review was declined, an output waits, or the reviews cannot be read", async () => {
    seam.readable.delete("user-a/art-2");
    // red-first-expect: Unreadable items refuse Allow as items not shown
    expect(await allow(), "Unreadable items refuse Allow as items not shown").toMatchObject({ ok: false, code: "publish_decision_items_not_shown" });
    for (const arrange of [() => { seam.declined = true; },
      () => { seam.pending = true; }]) {
      Object.assign(seam, { readable: new Set(["user-a/art-1", "user-a/art-2"]), pending: false, declined: false, fails: false });
      arrange();
      expect(await allow()).toEqual({ ok: false, code: "publish_review_not_approved" });
    }
    // A review store that cannot be read refuses the release with the action's one fixed fault.
    Object.assign(seam, { readable: new Set(["user-a/art-1", "user-a/art-2"]), pending: false, declined: false, fails: true });
    await expect(allow()).rejects.toMatchObject({ code: "publish_decision_unavailable" });
    expect(releases()).toEqual([]);
  });
});

describe("cinatra#5649 — the call reads the basis its release stored", () => {
  it("a card released on earlier reviews is served on that rule, and a review the run gains afterwards refuses the call", async () => {
    expect(await callAllowed()).toBe(true);
    seam.own = [OWN];
    expect(await callAllowed()).toBe(false);
  });

  it("a card released on the run's own review, or before the basis was recorded, is served on the run's own rule as before", async () => {
    seam.own = [OWN];
    for (const basis of ["own_review", null, undefined]) {
      releasedOn(basis);
      expect(await callAllowed()).toBe(true);
    }
  });

  it("refuses the call when a review was declined, an output waits, the releaser may not read, or the reviews cannot be read", async () => {
    for (const arrange of [() => { seam.declined = true; }, () => { seam.pending = true; },
      () => { seam.readable.delete("user-a/art-1"); }, () => { seam.fails = true; }]) {
      Object.assign(seam, { readable: new Set(["user-a/art-1", "user-a/art-2"]), pending: false, declined: false, fails: false });
      arrange();
      expect(await callAllowed()).toBe(false);
    }
  });
});

describe("items made by the run", () => {
  const targets = Array.from({ length: 52 }, (_, i) => ({ artifactId: "item-" + i, representationRevisionId: "rev-" + i }));
  beforeEach(() => {
    seam.own = [OWN];
    made.rows = targets.map((t) => ({ id: t.representationRevisionId, artifactId: t.artifactId }));
    seam.readable = new Set(targets.map((t) => "user-a/" + t.artifactId));
    const card = decision({
      declaredRows: [...ROWS, { kind: "artifacts", label: "Other", input: "other" },
        { kind: "artifacts", label: "Absent", input: "absent" }],
      surfacedValues: { messages: targets.slice(0, 26), other: targets.slice(26) },
    });
    decisions.readOpenDecisionForRun.mockResolvedValue(card);
    decisions.readDecisionForRunNode.mockResolvedValue({ ...card, status: "released", decidedBy: "user-a" });
  });

  it.each([13, 39])("refuses Allow and the call when item %i is unreadable", async (index) => {
    seam.readable.delete("user-a/item-" + index);
    // red-first-expect: Every item made by the run must be readable
    expect(await allow(), "Every item made by the run must be readable").toMatchObject({ ok: false, code: "publish_decision_items_not_shown" });
    expect(decisions.decide).not.toHaveBeenCalled();
    expect(sendWayflowResume).not.toHaveBeenCalled();
    expect(await callAllowed()).toBe(false);
    expect(decisions.claimPublishCall).not.toHaveBeenCalled();
  });

  it("allows two readable rows of 26 and checks both again at the call", async () => {
    expect(await allow()).toEqual({ ok: true, resumed: true });
    expect(await callAllowed()).toBe(true);
    expect(reviewSeam.releaserMayReadArtifacts.mock.calls.map(([q]) => q.artifactIds)).toEqual([
      targets.map((t) => t.artifactId), targets.map((t) => t.artifactId),
    ]);
  });
});

describe("items approved in an earlier run", () => {
  const targets = Array.from({ length: 52 }, (_, i) => ({ artifactId: "early-" + i, representationRevisionId: "rev-" + i }));
  beforeEach(() => {
    made.earlier = targets.map((t) => ({ id: t.representationRevisionId, artifactId: t.artifactId }));
    seam.readable = new Set(targets.map((t) => "user-a/" + t.artifactId));
    const card = decision({
      declaredRows: [...ROWS, { kind: "artifacts", label: "Other", input: "other" }],
      surfacedValues: { messages: targets.slice(0, 26), other: targets.slice(26) },
    });
    decisions.readOpenDecisionForRun.mockResolvedValue(card);
    decisions.readDecisionForRunNode.mockResolvedValue({ ...card, status: "released", decidedBy: "user-a", releaseBasis: "earlier_reviews" });
  });

  it("reads the reviews of all 52 items, each once per check, and allows the publication and the call", async () => {
    const batches = [targets.slice(0, 50), targets.slice(50)];
    const asked = () => reviewSeam.listReviewsOfRevisions.mock.calls.splice(0).map(([q]) => q.targets);
    expect(await allow()).toEqual({ ok: true, resumed: true });
    expect(releases()).toEqual([expect.objectContaining({ releaseBasis: "earlier_reviews" })]);
    // Allow asks twice: for the basis of the release, and once for both rows of the card.
    expect(asked()).toEqual([...batches, ...batches]);
    expect(await callAllowed()).toBe(true);
    // The call asks once.
    expect(asked()).toEqual(batches);
  });

  it.each([0, 49, 50, 51])("refuses Allow and the call when item %i was also declined", async (index) => {
    seam.declinedItem = "early-" + index;
    expect(await allow()).toEqual({ ok: false, code: "publish_review_not_approved" });
    expect(releases()).toEqual([]);
    expect(await callAllowed()).toBe(false);
  });
});
