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

const dispatch = vi.hoisted(() => ({ rows: null as string | null | undefined }));
vi.mock("../db", () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => dispatch.rows === undefined ? [] : [dispatch] }) }) }) },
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
vi.mock("../agent-run-serde", () => ({ assertAgentRunDispatchAuthorized: async () => undefined, parseAuthPolicySafe: () => null }));
vi.mock("../wayflow-url", () => ({ resolveWayflowUrl: (pkg: string) => `http://wayflow.test/${pkg}` }));
vi.mock("@cinatra-ai/a2a", () => ({ resolveLatestWayflowGateTaskId: async () => "task-1" }));

import { approvePublishDecision, holdRunAtPublishGate, publishCallAllowed, PUBLISH_REVIEW_MISSING_REASON } from "../publish-decision-actions";
import { deserializeTemplate } from "../store-template-versions";
import { decodeStoredPublishDecision } from "../publish-decision-store";
import { publishDecisionCardStateForRun } from "../publish-decision-card-core";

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

type StoredDecision = Parameters<typeof decodeStoredPublishDecision>[0];
let filed: StoredDecision | null;

async function pause(fromStatus: "running" | "pending_approval" = "running") {
  const node = "cinatra_publish_gate__publish";
  const { a2aContextId: contextId, a2aTaskId: id } = RUN;
  const attestation = `g1:${createHmac("sha256", KEY).update(`g1\n${contextId}\n${id}\n${node}`).digest("hex")}`;
  const task = { id, contextId, status: { state: "input-required" },
    history: [{ role: "agent", parts: [{ kind: "text", text: JSON.stringify({ messages: TARGETS }) }] }] };
  return holdRunAtPublishGate({
    run: { ...RUN, status: fromStatus } as AgentRunRecord, fromStatus, task, claim: { node, attestation },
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
  filed = null;
  const readFiled = () => filed && decodeStoredPublishDecision(filed);
  decisions.insertParkedDecision.mockImplementation(async (input) => {
    const inserted = !filed;
    filed ??= { ...input, id: "d1", status: "parked", runGeneration: input.attemptGeneration,
      surfacedValues: JSON.stringify(input.surfacedValues), declaredRows: JSON.stringify(input.declaredRows) };
    return { inserted, current: true, decision: readFiled() };
  });
  decisions.readDecisionForRunNode.mockImplementation(async (_runId, nodeId) => filed?.nodeId === nodeId ? readFiled() : null);
  decisions.readOpenDecisionForRun.mockImplementation(async () => filed?.status === "parked" ? readFiled() : null);
  decisions.readLatestDecisionForRun.mockImplementation(async () => readFiled());
  decisions.decide.mockImplementation(async (_id, change) => {
    if (!filed) throw new Error("no filed decision");
    filed = { ...filed, status: change.to, decidedBy: change.actor, releaseBasis: change.releaseBasis ?? null };
    return { outcome: "won", decision: readFiled() };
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

const UNRECORDED = "publish_decision_unrecorded: the publish decision could not be recorded";
const NOT_OPEN = { ok: false, code: "publish_decision_not_open", currentStatus: null };
const liveColumn = JSON.stringify({ publish: LIVE });
const otherColumn = JSON.stringify({ other: LIVE });
const emptyLabel = [{ label: "", input: "title" }];
const repeated = [{ label: "Title", input: "title" }, { label: "Subject", input: "title" }];
const column = (publish: unknown) => JSON.stringify({ publish });

function readTemplate(publishRows: string | null) {
  return deserializeTemplate({
    ...TEMPLATE, name: "Sender", compiledPlan: "[]", inputSchema: "{}", approvalPolicy: '{"steps":[]}',
    publishingSteps: JSON.stringify(TEMPLATE.publishingSteps), publishRows, createdAt: new Date(0), updatedAt: new Date(0),
  } as unknown as Parameters<typeof deserializeTemplate>[0]);
}

function expectFailed(from: "running" | "pending_approval") {
  expect(storeMock.transitionRunStatus).toHaveBeenLastCalledWith(RUN.id, from, "failed", expect.objectContaining({
    error: UNRECORDED, attemptGeneration: 0, endParkedDecisions: true,
  }), expect.anything());
}

async function expectRefused() {
  expect(decisions.decide).not.toHaveBeenCalled();
  expect(sendWayflowResume).not.toHaveBeenCalled();
  expect(await callAllowed()).toBe(false);
  expect(decisions.claimPublishCall).not.toHaveBeenCalled();
}

async function expectReleased() {
  expect(await allow()).toEqual({ ok: true, resumed: true });
  expect(decisions.decide).toHaveBeenCalledWith("d1", expect.objectContaining({ to: "released" }), expect.anything());
  expect(sendWayflowResume).toHaveBeenCalledTimes(1);
  expect(await callAllowed()).toBe(true);
  expect(decisions.claimPublishCall).toHaveBeenCalledTimes(1);
}

async function deliverTwice(expected: typeof LIVE | null, unavailable = false) {
  if (expected?.length) seam.itemsApproved = true;
  else seam.own = [OWN];
  if (expected === null) {
    for (const delivery of [1, 2]) {
      expect(await pause()).toBe(true);
      expect(storeMock.transitionRunStatus).toHaveBeenCalledTimes(delivery);
      expectFailed("running");
      expect(decisions.insertParkedDecision).not.toHaveBeenCalled();
    }
    if (unavailable) await expect(allow()).rejects.toMatchObject({ code: "publish_decision_unavailable" });
    else expect(await allow()).toEqual(NOT_OPEN);
    await expectRefused();
    return;
  }
  expect(await pause()).toBe(true);
  expect(decisions.insertParkedDecision).toHaveBeenCalledWith(expect.objectContaining({ declaredRows: expected }));
  expect(await pause("pending_approval")).toBe(true);
  expect(decisions.insertParkedDecision).toHaveBeenNthCalledWith(2, expect.objectContaining({ declaredRows: expected }));
  expect(storeMock.transitionRunStatus).toHaveBeenCalledTimes(1);
  expect(await storeMock.readAgentRunById(RUN.id)).toMatchObject({ status: "pending_approval" });
  await expectReleased();
}

it.each([
  { name: "no run row", rows: undefined, expected: LIVE },
  { name: "null column", rows: null, expected: LIVE },
  { name: "empty map", rows: "{}", expected: [] },
  { name: "another step only", rows: otherColumn, expected: [] },
  { name: "JSON null", rows: "null", expected: null },
  { name: "empty text", rows: "", expected: null },
  { name: "broken JSON", rows: "{", expected: null },
  { name: "list", rows: "[]", expected: null },
  { name: "number", rows: "1", expected: null },
  { name: "empty node list", rows: column([]), expected: null },
  { name: "null node", rows: column(null), expected: null },
  { name: "object node", rows: column({}), expected: null },
  { name: "string node", rows: column("title"), expected: null },
  { name: "empty label", rows: column(emptyLabel), expected: null },
  { name: "repeated input", rows: column(repeated), expected: null },
  { name: "five rows", rows: column(Array.from({ length: 5 }, (_, i) => ({ label: "Title", input: `title${i}` }))), expected: null },
  { name: "line break", rows: column([{ label: "First\nLast", input: "title" }]), expected: null },
])("dispatch with $name", async ({ rows, expected }) => {
  dispatch.rows = rows;
  storeMock.readAgentTemplateById.mockImplementation(async () => readTemplate(liveColumn));
  await deliverTwice(expected);
});

it.each([
  { name: "not found", read: async () => null, expected: null, unavailable: true },
  { name: "read rejects", read: async () => { throw new Error("unreadable"); }, expected: null, unavailable: true },
  { name: "null column", read: async () => readTemplate(null), expected: null, unavailable: false },
  { name: "broken JSON", read: async () => readTemplate("{"), expected: null, unavailable: true },
  { name: "empty node list", read: async () => readTemplate(column([])), expected: null, unavailable: true },
  { name: "another step only", read: async () => readTemplate(otherColumn), expected: [], unavailable: false },
  { name: "empty map", read: async () => readTemplate("{}"), expected: [], unavailable: false },
  { name: "empty text", read: async () => readTemplate(""), expected: null, unavailable: true },
  { name: "JSON null", read: async () => readTemplate("null"), expected: null, unavailable: true },
  { name: "list", read: async () => readTemplate("[]"), expected: null, unavailable: true },
  { name: "number", read: async () => readTemplate("1"), expected: null, unavailable: true },
  { name: "null node", read: async () => readTemplate(column(null)), expected: null, unavailable: true },
  { name: "object node", read: async () => readTemplate(column({})), expected: null, unavailable: true },
  { name: "empty label", read: async () => readTemplate(column(emptyLabel)), expected: null, unavailable: true },
])("no dispatch record, template $name", async ({ read, expected, unavailable }) => {
  dispatch.rows = null;
  storeMock.readAgentTemplateById.mockImplementation(read);
  await deliverTwice(expected, unavailable);
});

it.each([
  { name: "empty list", rows: "[]" },
  { name: "null column", rows: null },
  { name: "empty text", rows: "" },
  { name: "JSON null", rows: "null" },
  { name: "object", rows: "{}" },
  { name: "broken JSON", rows: "{" },
  { name: "empty label", rows: JSON.stringify(emptyLabel) },
])("filed decision with $name", async ({ rows }) => {
  dispatch.rows = liveColumn;
  seam.own = [OWN];
  storeMock.readAgentTemplateById.mockImplementation(async () => readTemplate(liveColumn));
  expect(await pause()).toBe(true);
  if (!filed) throw new Error("no filed decision");
  filed.declaredRows = rows;
  decisions.insertParkedDecision.mockClear();
  storeMock.transitionRunStatus.mockClear();
  const held = await storeMock.readAgentRunById(RUN.id);
  expect(held.status).toBe("pending_approval");
  const card = () => publishDecisionCardStateForRun(held, {
    actor: ACTOR, roleHints: { orgRole: "member", actorOrganizationId: RUN.orgId },
  });
  if (rows !== null && rows !== "[]") {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expect(await pause("pending_approval")).toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith("[publish-decision] the filed publish decision could not be read: Error");
    } finally {
      warn.mockRestore();
    }
    expectFailed("pending_approval");
    expect(decisions.insertParkedDecision).not.toHaveBeenCalled();
    expect(await card()).toEqual({ state: "none" });
    await expect(allow()).rejects.toMatchObject({ code: "malformed-row" });
    await expectRefused();
    return;
  }
  expect(await pause("pending_approval")).toBe(true);
  expect(storeMock.transitionRunStatus).not.toHaveBeenCalled();
  expect(decisions.decide).not.toHaveBeenCalled();
  expect(sendWayflowResume).not.toHaveBeenCalled();
  expect(await card()).toMatchObject({ state: "pending", rows: [] });
  if (rows === null) {
    expect(await allow()).toMatchObject({ ok: false, code: "publish_decision_not_open" });
    expectFailed("pending_approval");
    await expectRefused();
    return;
  }
  await expectReleased();
});

it("refuses a second publishing step when only the first has a released decision", async () => {
  dispatch.rows = "{}";
  storeMock.readAgentTemplateById.mockResolvedValue({ ...TEMPLATE, publishingSteps: ["publish", "other"] });
  await deliverTwice([]);
  expect(await publishCallAllowed(RUN, "other", () => undefined)).toBe(false);
  expect(decisions.readDecisionForRunNode).toHaveBeenLastCalledWith(RUN.id, "other");
  expect(decisions.claimPublishCall).toHaveBeenCalledTimes(1);
});
