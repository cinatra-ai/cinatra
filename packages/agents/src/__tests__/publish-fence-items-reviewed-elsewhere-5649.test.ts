import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";

// cinatra#5649 (owner decision of 2026-12-10): a review of the same items in an earlier run counts. A run with NO review
// of its own in the attempt passes the publish fence only when EVERY artifact revision on its card's artifacts rows has
// a review a person approved, in another run of the run's organization, and none open or settled otherwise; once someone
// answers the card, that person must be able to read every one of the artifacts. A run that has a review of its own
// keeps the rule it had. Made-up fixtures only: no extension is read.
// red-first-expect: expected true to be false

type Gate = {
  runId: string; orgId: string; status: string; pinnedTargets: Array<{ artifactId: string; representationRevisionId: string }>;
  disposition: string | null; fingerprint: string | null; resolvedBy: string | null;
};

const fake = vi.hoisted(() => {
  const gates: Gate[] = [];
  const queries: string[] = [];
  /** `<user>/<artifactId>` pairs a person may read. */
  const readable = new Set<string>();
  const db = {
    select() {
      return {
        from() {
          return {
            async where(cond: SQL) {
              queries.push(new PgDialect().sqlToQuery(cond).sql);
              return gates.map((g) => ({ ...g }));
            },
          };
        },
      };
    },
  };
  return { gates, queries, readable, db };
});

vi.mock("../db", () => ({ db: fake.db }));
const storeMock = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  readAgentTemplateById: vi.fn(),
  readRunCoOwners: vi.fn(async () => []),
  transitionRunStatus: vi.fn(async (..._args: unknown[]) => undefined),
}));
vi.mock("../store", () => storeMock);
vi.mock("../auth-policy", () => ({ enforceRunAccess: vi.fn(), resolveEffectivePolicy: vi.fn() }));
vi.mock("../run-wait-notifier", () => ({ dispatchAutoGateResolved: vi.fn() }));
vi.mock("../run-produced-review-hold", () => ({ isParkedOnProducedReview: vi.fn(() => false) }));
vi.mock("../lifecycle-declared-review-store", () => ({ decideDeclaredReviewForGate: vi.fn() }));
const decisions = vi.hoisted(() => ({
  readDispatchedPublishRows: vi.fn(async (_runId: string, _nodeId: string) => null as unknown),
  insertParkedDecision: vi.fn(),
  decide: vi.fn(async () => ({ outcome: "won" })),
  readRunBoundGraph: vi.fn(async () => null),
  readDecisionForRunNode: vi.fn(),
  readLatestDecisionForRun: vi.fn(async () => null),
  withRunRowLock: vi.fn(async (_runId: string, fn: (tx: unknown, run: unknown) => Promise<unknown>) =>
    fn(fake.db, { orgId: "org-a", resetGeneration: 0, status: "running" })),
  claimPublishCall: vi.fn(async () => true),
  endPublishCall: vi.fn(async () => undefined),
  publishCardRowsOf: (decision: { declaredRows: unknown }) => decision.declaredRows ?? [],
}));
vi.mock("../publish-decision-store", () => decisions);
vi.mock("@/lib/authz/build-actor-context-from-run", () => ({
  buildActorContextFromRun: vi.fn(async (run: { runBy: string; orgId: string }) => ({ principalId: run.runBy, organizationId: run.orgId })),
}));
vi.mock("@/lib/artifacts/artifact-read", () => ({
  readArtifactRowForActor: vi.fn((input: { artifactId: string; orgId: string; actor: { principalId: string; organizationId: string } }) =>
    input.actor.organizationId === input.orgId && fake.readable.has(`${input.actor.principalId}/${input.artifactId}`)
      ? { id: input.artifactId } : null),
}));

import * as actions from "../publish-decision-actions";
import { holdRunAtPublishGate, publishCallAllowed, reviewFenceHolds } from "../publish-decision-actions";
import { bindArtifactReviewGateSeam, releaserMayReadArtifacts } from "../artifact-review-gate-seam";
import { listReviewsOfRevisionsInOrg } from "../artifact-review-gate-store";
import type { AgentRunRecord } from "../store";

const PERSON = "d".repeat(64);
const ORG = "org-a";
const RUN = "run-test-send";
const REASON = "No approved review came before this change outside Cinatra.";
const A1 = { artifactId: "art-1", representationRevisionId: "rev-1a" };
const A2 = { artifactId: "art-2", representationRevisionId: "rev-2a" };
const ROWS = [{ kind: "artifacts", label: "Emails", input: "bodies" }];

type OwnReview = { id: string; status: string; disposition: string | null; runGeneration: number | null; fingerprint?: string | null; resolvedBy?: string | null };
const own = { reviews: [] as OwnReview[] };

/** The run's own reviews and its pending outputs are stubbed; the items read and the read check stay the bound ones. */
function bindSeam() {
  bindArtifactReviewGateSeam();
  const g = globalThis as { __cinatraArtifactReviewGateSeam?: Record<string, unknown> };
  g.__cinatraArtifactReviewGateSeam = {
    ...g.__cinatraArtifactReviewGateSeam,
    listReviews: async () => own.reviews,
    hasPendingProducedReview: async () => false,
  };
}

const approved = (target: { artifactId: string; representationRevisionId: string }, over: Partial<Gate> = {}): Gate => ({
  runId: "run-earlier", orgId: ORG, status: "resolved", pinnedTargets: [target], disposition: "approve", fingerprint: PERSON, resolvedBy: "user-reviewer", ...over,
});
const card = (targets: unknown, declared: unknown[] = ROWS) => async () =>
  ({ declared: declared as never, surfacedValues: { bodies: targets } });
const notAnswered = () => (actions as { CARD_NOT_ANSWERED?: symbol }).CARD_NOT_ANSWERED as never;
const fence = (items: { card: ReturnType<typeof card>; releaser: unknown }) =>
  reviewFenceHolds({ runId: RUN, orgId: ORG, generation: 0, items: items as never } as never);

beforeEach(() => {
  fake.gates.length = 0;
  fake.queries.length = 0;
  fake.readable.clear();
  own.reviews = [];
  vi.clearAllMocks();
  bindSeam();
});
afterAll(() => {
  delete (globalThis as { __cinatraArtifactReviewGateSeam?: unknown }).__cinatraArtifactReviewGateSeam;
});

describe("cinatra#5649 — the fence of a run with no review of its own reads the items of its card", () => {
  it("passes when every item was approved by a person in an earlier run of the same organization", async () => {
    fake.gates.push(approved(A1), approved(A2));
    expect(await fence({ card: card([A1, A2]), releaser: notAnswered() })).toBe(true);
  });

  it("passes at an answer when the releasing person may read every item", async () => {
    fake.gates.push(approved(A1), approved(A2));
    fake.readable.add("user-releaser/art-1").add("user-releaser/art-2");
    expect(await fence({ card: card([A1, A2]), releaser: "user-releaser" })).toBe(true);
  });

  it("refuses when one item has no review", async () => {
    fake.gates.push(approved(A1));
    expect(await fence({ card: card([A1, A2]), releaser: notAnswered() })).toBe(false);
  });

  it("refuses an item edited after its review (another revision of the same artifact)", async () => {
    fake.gates.push(approved(A1), approved({ artifactId: "art-2", representationRevisionId: "rev-2-before-edit" }));
    expect(await fence({ card: card([A1, A2]), releaser: notAnswered() })).toBe(false);
  });

  it("refuses an item whose only approval is in another organization", async () => {
    fake.gates.push(approved(A1), approved(A2, { orgId: "org-b" }));
    expect(await fence({ card: card([A1, A2]), releaser: notAnswered() })).toBe(false);
  });

  it("refuses an item that only an earlier attempt of this run approved, and passes when an earlier run did too", async () => {
    fake.gates.push(approved(A1), approved(A2, { runId: RUN }));
    expect(await fence({ card: card([A1, A2]), releaser: notAnswered() })).toBe(false);
    fake.gates.push(approved(A2));
    expect(await fence({ card: card([A1, A2]), releaser: notAnswered() })).toBe(true);
  });

  it("refuses an item whose approval was not a person's", async () => {
    fake.gates.push(approved(A1), approved(A2, { resolvedBy: null }));
    expect(await fence({ card: card([A1, A2]), releaser: notAnswered() })).toBe(false);
    fake.gates.length = 0;
    fake.gates.push(approved(A1), approved(A2, { resolvedBy: "system:expiry", fingerprint: "expiry:gate-2" }));
    expect(await fence({ card: card([A1, A2]), releaser: notAnswered() })).toBe(false);
  });

  it("refuses an item with a review still open or declined beside the approval", async () => {
    fake.gates.push(approved(A1), approved(A2), approved(A2, { status: "pending", disposition: null, fingerprint: null, resolvedBy: null }));
    expect(await fence({ card: card([A1, A2]), releaser: notAnswered() })).toBe(false);
    fake.gates.length = 0;
    fake.gates.push(approved(A1), approved(A2), approved(A2, { disposition: "reject" }));
    expect(await fence({ card: card([A1, A2]), releaser: notAnswered() })).toBe(false);
  });

  it("refuses when the releasing person may not read an item, or no person answered", async () => {
    fake.gates.push(approved(A1), approved(A2));
    fake.readable.add("user-releaser/art-1");
    expect(await fence({ card: card([A1, A2]), releaser: "user-releaser" })).toBe(false);
    expect(await fence({ card: card([A1, A2]), releaser: null })).toBe(false);
    expect(await fence({ card: card([A1, A2]), releaser: "system:worker" })).toBe(false);
  });

  it("refuses a card with no artifacts row, an unreadable value or a card that cannot be read", async () => {
    fake.gates.push(approved(A1));
    expect(await fence({ card: card([A1], [{ label: "Title", input: "bodies" }]), releaser: notAnswered() })).toBe(false);
    expect(await fence({ card: card([{ artifactId: "art-1" }]), releaser: notAnswered() })).toBe(false);
    expect(await fence({ card: async () => { throw new Error("unreadable"); }, releaser: notAnswered() })).toBe(false);
  });

  it("keeps today's rule for a run with a review of its own: its own approval passes, a decline is not cured by items", async () => {
    own.reviews = [{ id: "g1", status: "resolved", disposition: "approve", runGeneration: 0, fingerprint: PERSON, resolvedBy: "user-a" }];
    expect(await fence({ card: card([A1]), releaser: notAnswered() })).toBe(true);
    own.reviews = [{ id: "g1", status: "resolved", disposition: "reject", runGeneration: 0, fingerprint: PERSON, resolvedBy: "user-a" }];
    fake.gates.push(approved(A1));
    expect(await fence({ card: card([A1]), releaser: notAnswered() })).toBe(false);
    expect(fake.queries).toHaveLength(0);
  });
});

describe("cinatra#5649 — the organization's review read and the releaser's read check", () => {
  it("reads by organization and exact pair, and keeps only the exact pair of the organization", async () => {
    fake.gates.push(
      approved(A1),
      approved({ artifactId: "art-1", representationRevisionId: "rev-1-other" }),
      approved(A1, { orgId: "org-b" }),
    );
    const read = await listReviewsOfRevisionsInOrg({ orgId: ORG, targets: [A1, A1] });
    expect(read).toHaveLength(1);
    expect(read[0]!.reviews).toHaveLength(1);
    expect(fake.queries[0]).toContain("\"org_id\" = $1");
    expect(fake.queries[0]).toContain("@>");
    expect(await listReviewsOfRevisionsInOrg({ orgId: ORG, targets: [] })).toEqual([]);
  });

  it("answers the read check as the releasing person in the run's organization", async () => {
    fake.readable.add("user-r/art-1");
    expect(await releaserMayReadArtifacts({ orgId: ORG, runId: RUN, userId: "user-r", artifactIds: ["art-1"] })).toBe(true);
    expect(await releaserMayReadArtifacts({ orgId: ORG, runId: RUN, userId: "user-r", artifactIds: ["art-1", "art-2"] })).toBe(false);
    expect(await releaserMayReadArtifacts({ orgId: ORG, runId: RUN, userId: "user-r", artifactIds: [] })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// The call sites: the card opens (the park), and the call is let through under a released card.
// ---------------------------------------------------------------------------
const KEY = "test-context-attest-key-5649";
const CONTEXT = "ctx-5649";
const TASK = "task-5649";
const NODE = "send";
const GATE = `cinatra_publish_gate__${NODE}`;
const claim = { node: GATE, attestation: `g1:${createHmac("sha256", KEY).update(`g1\n${CONTEXT}\n${TASK}\n${GATE}`).digest("hex")}` };
const template = { id: "tmpl-1", publishingSteps: [NODE], publishRows: { [NODE]: ROWS } };
const runRecord = { id: RUN, templateId: "tmpl-1", orgId: ORG, a2aContextId: CONTEXT, resetGeneration: 0, status: "running" } as unknown as AgentRunRecord;
const gateTask = (values: unknown) => ({
  id: TASK, contextId: CONTEXT, history: [{ role: "agent", parts: [{ kind: "text", text: JSON.stringify(values) }] }],
});
const statusMoves = () => storeMock.transitionRunStatus.mock.calls.map((c) => [c[2], (c[3] as { error?: string } | undefined)?.error ?? null]);

describe("cinatra#5649 — the park and the call read the card", () => {
  beforeEach(() => {
    process.env.CINATRA_CONTEXT_ATTEST_KEY = KEY;
    storeMock.readAgentTemplateById.mockResolvedValue(template);
    decisions.readDispatchedPublishRows.mockResolvedValue(ROWS);
    decisions.insertParkedDecision.mockResolvedValue({ current: true, inserted: true, decision: { id: "dec-1", status: "parked" } });
  });

  it("opens the card of a run with no review of its own when its items were approved in an earlier run", async () => {
    fake.gates.push(approved(A1), approved(A2));
    await holdRunAtPublishGate({ run: runRecord, fromStatus: "running", task: gateTask({ bodies: [A1, A2] }), claim, authority: { orgId: ORG } as never });
    expect(statusMoves()).toEqual([["pending_approval", null]]);
  });

  // red-first-expect: expected true to be false
  it("keeps the filed card waiting on earlier reviews after the template declaration is removed", async () => {
    fake.gates.push(approved(A1));
    decisions.readDispatchedPublishRows.mockResolvedValue(null);
    const args = { run: runRecord, claim, authority: { orgId: ORG } as never };
    await holdRunAtPublishGate({ ...args, fromStatus: "running", task: gateTask({ bodies: [A1] }) });
    expect(statusMoves()).toEqual([["pending_approval", null]]);
    const filed = { ...decisions.insertParkedDecision.mock.calls[0]![0], id: "dec-1", status: "parked" };
    vi.clearAllMocks();
    decisions.readDecisionForRunNode.mockResolvedValueOnce(filed);
    decisions.insertParkedDecision.mockResolvedValueOnce({ current: true, inserted: false, decision: filed });
    storeMock.readAgentTemplateById.mockResolvedValue({ ...template, publishRows: {} });

    await holdRunAtPublishGate({ ...args, fromStatus: "pending_approval", task: gateTask({}) });

    expect(statusMoves().some(([status]) => status === "stopped")).toBe(false);
    expect(storeMock.transitionRunStatus).not.toHaveBeenCalled();
    expect(decisions.decide).not.toHaveBeenCalled();
    expect(decisions.insertParkedDecision).toHaveBeenCalledTimes(1);
    expect(decisions.readDispatchedPublishRows).not.toHaveBeenCalled();
    expect(storeMock.readAgentTemplateById).not.toHaveBeenCalled();
  });

  // red-first-expect: expected [ [ 'failed', …(1) ] ] to deeply equal []
  it("reads nothing of a gate delivered again once its decision is filed", async () => {
    fake.gates.push(approved(A1));
    const args = { run: runRecord, claim, authority: { orgId: ORG } as never };
    await holdRunAtPublishGate({ ...args, fromStatus: "running", task: gateTask({ bodies: [A1] }) });
    const filed = { ...decisions.insertParkedDecision.mock.calls[0]![0], id: "dec-1", status: "parked" };
    vi.clearAllMocks();
    decisions.readDecisionForRunNode.mockResolvedValueOnce(filed);
    decisions.insertParkedDecision.mockResolvedValueOnce({ current: true, inserted: false, decision: filed });

    // Delivered again with more than a decision may hold: the filed decision stands.
    await holdRunAtPublishGate({ ...args, fromStatus: "pending_approval", task: gateTask({ bodies: [A1], extra: "x".repeat(70_000) }) });

    expect(statusMoves()).toEqual([]);
    expect(decisions.insertParkedDecision.mock.calls[0]![0].surfacedValues).toEqual({ bodies: [A1] });
    expect(decisions.readDecisionForRunNode).toHaveBeenCalledWith(RUN, NODE, undefined, TASK);
  });

  it("reads the current declaration for another task at the same step", async () => {
    fake.gates.push(approved(A1));
    decisions.readDecisionForRunNode.mockResolvedValueOnce({ gateTaskId: "previous", declaredRows: ROWS, surfacedValues: { bodies: [A1] } });
    decisions.readDispatchedPublishRows.mockResolvedValue(null);
    storeMock.readAgentTemplateById.mockResolvedValue({ ...template, publishRows: {} });
    await holdRunAtPublishGate({ run: runRecord, fromStatus: "running", task: gateTask({ bodies: [A1] }), claim, authority: { orgId: ORG } as never });
    expect(statusMoves()).toEqual([["stopped", REASON]]);
    expect(storeMock.readAgentTemplateById).toHaveBeenCalledWith(runRecord.templateId);
  });

  it("still stops such a run with the recorded reason when one item was not reviewed", async () => {
    fake.gates.push(approved(A1));
    await holdRunAtPublishGate({ run: runRecord, fromStatus: "running", task: gateTask({ bodies: [A1, A2] }), claim, authority: { orgId: ORG } as never });
    expect(statusMoves()).toEqual([["stopped", REASON]]);
  });

  it("lets the call through under a released card whose releaser may read every item, and not otherwise", async () => {
    fake.gates.push(approved(A1), approved(A2));
    const released = { id: "dec-1", runId: RUN, status: "released", runGeneration: 0, decidedBy: "user-releaser", declaredRows: ROWS, surfacedValues: { bodies: [A1, A2] } };
    decisions.readDecisionForRunNode.mockResolvedValue(released);
    fake.readable.add("user-releaser/art-1").add("user-releaser/art-2");
    expect(await publishCallAllowed({ id: RUN, templateId: "tmpl-1" }, NODE, () => undefined)).toBe(true);
    fake.readable.delete("user-releaser/art-2");
    expect(await publishCallAllowed({ id: RUN, templateId: "tmpl-1" }, NODE, () => undefined)).toBe(false);
  });
});
