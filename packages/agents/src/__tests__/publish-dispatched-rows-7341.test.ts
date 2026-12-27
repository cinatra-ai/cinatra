import { createHmac } from "node:crypto";
import type { AgentRunRecord } from "../store";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

const storeMock = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  readAgentTemplateById: vi.fn(),
  readRunCoOwners: vi.fn(async () => [] as Array<{ userId: string }>),
  transitionRunStatus: vi.fn(),
}));
vi.mock("../store", () => storeMock);

const dispatch = vi.hoisted(() => ({ rows: null as string | null }));
vi.mock("../db", () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => [dispatch] }) }) }) },
}));

const decisions = vi.hoisted(() => ({
  insertParkedDecision: vi.fn(),
  withRunRowLock: vi.fn(),
  decide: vi.fn(),
  readDecisionForRunNode: vi.fn(),
  readLatestDecisionForRun: vi.fn(),
  readOpenDecisionForRun: vi.fn(),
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

import { approvePublishDecision, holdRunAtPublishGate, publishCallAllowed, PUBLISH_REVIEW_MISSING_REASON } from "../publish-decision-actions";

const PERSON = "e".repeat(64);
const TARGETS = [
  { artifactId: "art-1", representationRevisionId: "rev-1" },
  { artifactId: "art-2", representationRevisionId: "rev-2" },
];
const OWN = { id: "own-1", status: "resolved", disposition: "approve", runGeneration: 0, fingerprint: PERSON, resolvedBy: "user-reviewer" };
const seam = { own: [] as unknown[], readable: new Set<string>(), itemsApproved: false };
const reviewSeam = {
  listReviews: async () => seam.own,
  hasPendingProducedReview: async () => false,
  listReviewsOfRevisions: async (q: { targets: typeof TARGETS }) => q.targets.map((t) => ({ ...t,
    reviews: seam.itemsApproved ? [{ runId: "run-0", status: "resolved", disposition: "approve", fingerprint: PERSON, resolvedBy: "user-reviewer" }] : [] })),
  releaserMayReadArtifacts: async (q: { artifactIds: string[] }) => q.artifactIds.every((id) => seam.readable.has(id)),
};
const KEY = "test-context-attest-key-7341";
const seamSlot = globalThis as { __cinatraArtifactReviewGateSeam?: unknown };
const previousSeam = seamSlot.__cinatraArtifactReviewGateSeam;
beforeAll(() => {
  vi.stubEnv("CINATRA_CONTEXT_ATTEST_KEY", KEY);
  seamSlot.__cinatraArtifactReviewGateSeam = reviewSeam;
});
afterAll(() => {
  vi.unstubAllEnvs();
  seamSlot.__cinatraArtifactReviewGateSeam = previousSeam;
});

const ACTOR = { actorType: "human" as const, source: "ui" as const, userId: "user-a" };
const RUN = { id: "run-1", templateId: "tmpl-1", orgId: "org-1", runBy: "user-a", authPolicy: null,
  status: "running", a2aContextId: "ctx-1", a2aTaskId: "task-1", pauseGeneration: 3, resetGeneration: 0 };
const SNAPSHOT = [{ kind: "artifacts", label: "Messages", input: "messages" }];
const LIVE = [{ kind: "artifacts", label: "Letters", input: "messages" }];
const TEMPLATE = { id: "tmpl-1", packageName: "@acme/sender", sourceType: "internal", agentAuthPolicy: null, publishRows: null,
  publishingSteps: ["publish"] };
const allow = () => approvePublishDecision({ runId: "run-1", actorContext: ACTOR });
const callAllowed = () => publishCallAllowed({ id: "run-1", templateId: "tmpl-1" }, "publish", () => undefined);

async function pause() {
  const node = "cinatra_publish_gate__publish";
  const { a2aContextId: contextId, a2aTaskId: id } = RUN;
  const attestation = `g1:${createHmac("sha256", KEY).update(`g1\n${contextId}\n${id}\n${node}`).digest("hex")}`;
  const task = { id, contextId, status: { state: "input-required" },
    history: [{ role: "agent", parts: [{ kind: "text", text: JSON.stringify({ messages: TARGETS }) }] }] };
  return holdRunAtPublishGate({
    run: RUN as AgentRunRecord, fromStatus: "running", task, claim: { node, attestation },
    authority: { orgId: RUN.orgId, can: () => true },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  seam.own = [];
  seam.itemsApproved = false;
  seam.readable = new Set(["art-1", "art-2"]);
  const run = { ...RUN };
  storeMock.readAgentRunById.mockImplementation(async () => ({ ...run }));
  storeMock.transitionRunStatus.mockImplementation(async (_id, _from, to) => { run.status = to; });
  const tx = {
    execute: vi.fn(),
    select: (columns: Record<string, unknown>) => ({ from: () => ({ where: async () =>
      "currentId" in columns ? TARGETS.map((t) => ({ currentId: t.representationRevisionId, artifactId: t.artifactId })) : [] }) }),
  };
  decisions.withRunRowLock.mockImplementation(async (_id, fn) => fn(tx, run));
  decisions.readRunBoundGraph.mockResolvedValue(CHECKED_GRAPH);
  let filed: Record<string, unknown> | null = null;
  decisions.insertParkedDecision.mockImplementation(async (input) => {
    filed = { ...input, id: "d1", status: "parked", runGeneration: input.attemptGeneration };
    return { inserted: true, current: true, decision: filed };
  });
  decisions.readDecisionForRunNode.mockImplementation(async () => filed);
  decisions.readOpenDecisionForRun.mockImplementation(async () => filed?.status === "parked" ? filed : null);
  decisions.readLatestDecisionForRun.mockImplementation(async () => filed);
  decisions.decide.mockImplementation(async (_id, change) => {
    filed = { ...filed, status: change.to, decidedBy: change.actor, releaseBasis: change.releaseBasis };
    return { outcome: "won", decision: filed };
  });
  prepareWayflowResume.mockResolvedValue({ client: "c", metadata: {}, messageId: "m-1" });
  sendWayflowResume.mockResolvedValue({ id: "task-2", contextId: "ctx-1", status: { state: "completed" } });
  claims.claimPause.mockResolvedValue({ kind: "claimed", token: "tok-1", generation: 4, expiresAt: new Date("2026-12-01T00:01:00Z") });
  claims.releasePauseClaim.mockResolvedValue("released");
  claims.settlePauseSend.mockResolvedValue("settled");
});

const cases = [
  { snapshot: "good", rows: JSON.stringify({ publish: SNAPSHOT }) },
  { snapshot: "absent", rows: null },
  { snapshot: "bad JSON", rows: "{" },
  { snapshot: "invalid row", rows: JSON.stringify({ publish: [{ ...SNAPSHOT[0], label: "" }] }) },
].flatMap((entry) => [true, false].map((live) => ({ ...entry, live })));

it.each(cases)("snapshot $snapshot, live artifacts row $live", async ({ snapshot, rows, live }) => {
  seam.itemsApproved = true;
  dispatch.rows = rows;
  storeMock.readAgentTemplateById.mockResolvedValue({ ...TEMPLATE, publishRows: live ? { publish: LIVE } : {} });
  // An empty card needs an approval in this run. Cards with items rely on the earlier approvals of those items.
  if (snapshot !== "good" && !live) seam.own = [OWN];
  expect(await pause()).toBe(true);
  if (snapshot === "bad JSON" || snapshot === "invalid row") {
    expect(storeMock.transitionRunStatus).toHaveBeenCalledTimes(1);
    expect(storeMock.transitionRunStatus).toHaveBeenCalledWith(RUN.id, "running", "failed", expect.objectContaining({
      error: "publish_decision_unrecorded: the publish decision could not be recorded", attemptGeneration: 0, endParkedDecisions: true,
    }), expect.anything());
    expect(decisions.insertParkedDecision).not.toHaveBeenCalled();
    expect(await allow()).toEqual({ ok: false, code: "publish_decision_not_open", currentStatus: null });
    expect(decisions.decide).not.toHaveBeenCalled();
    expect(sendWayflowResume).not.toHaveBeenCalled();
    expect(await callAllowed()).toBe(false);
    expect(decisions.claimPublishCall).not.toHaveBeenCalled();
    return;
  }

  const declaredRows = snapshot === "good" ? SNAPSHOT : live ? LIVE : [];
  expect(decisions.insertParkedDecision).toHaveBeenCalledTimes(1);
  expect(decisions.insertParkedDecision).toHaveBeenCalledWith(expect.objectContaining({ declaredRows, surfacedValues: { messages: TARGETS } }));
  expect(await allow()).toEqual({ ok: true, resumed: true });
  expect(decisions.decide).toHaveBeenCalledWith("d1", expect.objectContaining({ to: "released" }), expect.anything());
  expect(sendWayflowResume).toHaveBeenCalledTimes(1);
  expect(await callAllowed()).toBe(true);
  if (declaredRows.length) {
    seam.readable.delete("art-2");
    expect(await callAllowed()).toBe(false);
  }
  expect(decisions.claimPublishCall).toHaveBeenCalledTimes(1);
});

it("stops without a review when neither the dispatch nor the template supplies rows", async () => {
  dispatch.rows = null;
  storeMock.readAgentTemplateById.mockResolvedValue(TEMPLATE);
  expect(await pause()).toBe(true);
  expect(storeMock.transitionRunStatus).toHaveBeenCalledWith(RUN.id, "running", "stopped", expect.objectContaining({
    error: PUBLISH_REVIEW_MISSING_REASON,
  }), expect.anything());
  expect(decisions.insertParkedDecision).not.toHaveBeenCalled();
});

it("fails with the run's own approval when neither the dispatch nor the template supplies rows", async () => {
  dispatch.rows = null;
  storeMock.readAgentTemplateById.mockResolvedValue(TEMPLATE);
  seam.own = [OWN];
  expect(await pause()).toBe(true);
  expect(storeMock.transitionRunStatus).toHaveBeenCalledWith(RUN.id, "running", "failed", expect.objectContaining({
    error: "publish_decision_unrecorded: the publish decision could not be recorded",
  }), expect.anything());
  expect(decisions.insertParkedDecision).not.toHaveBeenCalled();
});

it("fails even without a review when dispatch rows are absent and the template read rejects", async () => {
  dispatch.rows = null;
  storeMock.readAgentTemplateById.mockRejectedValue(new Error("template unreadable"));
  expect(await pause()).toBe(true);
  expect(storeMock.transitionRunStatus).toHaveBeenCalledWith(RUN.id, "running", "failed", expect.objectContaining({
    error: "publish_decision_unrecorded: the publish decision could not be recorded",
  }), expect.anything());
  expect(decisions.insertParkedDecision).not.toHaveBeenCalled();
});
