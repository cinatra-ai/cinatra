// cinatra#5649: the release (Allow) and the call-site check of the model bridge and the passthrough road
// (publishCallAllowed) for a run with NO review of its own whose card names items this run did not make, each approved
// by a person in an earlier run of its organization. Both read the items afresh with the person who answers: the
// decider at Allow, the recorded decider at the call. A person who may not read an item refuses either.
// Made-up fixtures only: no extension is read.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const storeMock = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  readAgentTemplateById: vi.fn(),
  readRunCoOwners: vi.fn(async () => [] as Array<{ userId: string }>),
  transitionRunStatus: vi.fn(async () => undefined),
}));
vi.mock("../store", () => storeMock);

// This run made none of the items: the representation read finds no row of it.
const reader = vi.hoisted(() => () => ({ select: () => ({ from: () => ({ where: async () => [] }) }) }));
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
const claims = vi.hoisted(() => ({ claimPause: vi.fn(), releasePauseClaim: vi.fn(), settlePauseSend: vi.fn() }));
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
const seam = { readable: new Set<string>() };
const reviewSeam = {
  listReviews: async () => [],
  hasPendingProducedReview: async () => false,
  listReviewsOfRevisions: async (q: { orgId: string; targets: typeof TARGETS }) => q.targets.map((t) => ({ ...t,
    reviews: q.orgId === "org-1" ? [{ status: "resolved", disposition: "approve", fingerprint: PERSON, resolvedBy: "user-reviewer" }] : [] })),
  releaserMayReadArtifacts: async (q: { orgId: string; userId: string; artifactIds: string[] }) =>
    q.orgId === "org-1" && q.artifactIds.every((id) => seam.readable.has(`${q.userId}/${id}`)),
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
const released = () => decisions.decide.mock.calls.filter((c) => ((c as unknown[])[1] as { to?: string } | undefined)?.to === "released");

beforeEach(() => {
  vi.clearAllMocks();
  seam.readable = new Set(["user-a/art-1", "user-a/art-2"]);
  storeMock.readAgentRunById.mockResolvedValue(RUN);
  storeMock.readAgentTemplateById.mockResolvedValue(TEMPLATE);
  decisions.withRunRowLock.mockImplementation(async (_runId: string, fn: (tx: unknown, run: unknown) => Promise<unknown>) =>
    fn(reader(), { orgId: "org-1", resetGeneration: 0 }));
  decisions.readRunBoundGraph.mockResolvedValue(CHECKED_GRAPH);
  decisions.decide.mockImplementation(async (id: string, change: { to: string }) => ({ outcome: "won", decision: decision({ id, status: change.to }) }));
  decisions.readOpenDecisionForRun.mockResolvedValue(decision());
  decisions.readLatestDecisionForRun.mockResolvedValue(decision());
  decisions.readDecisionForRunNode.mockResolvedValue(decision({ status: "released", decidedBy: "user-a" }));
  decisions.claimPublishCall.mockResolvedValue(true);
  prepareWayflowResume.mockResolvedValue({ client: "c", metadata: {}, messageId: "m-1" });
  sendWayflowResume.mockResolvedValue({ id: "task-2", contextId: "ctx-1", status: { state: "completed" } });
  claims.claimPause.mockResolvedValue({ kind: "claimed", token: "tok-1", generation: 4, expiresAt: new Date("2026-12-01T00:01:00Z") });
  claims.releasePauseClaim.mockResolvedValue("released");
  claims.settlePauseSend.mockResolvedValue("settled");
});

describe("cinatra#5649 — Allow and the call on a card of items a person approved in an earlier run", () => {
  // red-first-pin: Allow releases the card when the decider may read every item
  it("Allow releases the card when the decider may read every item", async () => {
    expect(await approvePublishDecision({ runId: "run-1", actorContext: ACTOR })).toEqual({ ok: true, resumed: true });
    expect(released()).toHaveLength(1);
  });

  // red-first-pin: Allow is refused when the decider may not read an item, and nothing is released
  it("Allow is refused when the decider may not read an item, and nothing is released", async () => {
    seam.readable.delete("user-a/art-2");
    expect(await approvePublishDecision({ runId: "run-1", actorContext: ACTOR })).toEqual({ ok: false, code: "publish_review_not_approved" });
    expect(released()).toEqual([]);
    expect(sendWayflowResume).not.toHaveBeenCalled();
  });

  // red-first-pin: the call is let through under the released card only while its releaser may read every item
  it("the call is let through under the released card only while its releaser may read every item", async () => {
    expect(await publishCallAllowed({ id: "run-1", templateId: "tmpl-1" }, "publish", () => undefined)).toBe(true);
    seam.readable.delete("user-a/art-1");
    expect(await publishCallAllowed({ id: "run-1", templateId: "tmpl-1" }, "publish", () => undefined)).toBe(false);
  });
});
