/**
 * cinatra#4893: an item the run did not make, approved by a person in a review of THIS run's current attempt.
 *
 * An agent reviews a post together with a picture that was made in an earlier run, and then publishes both. The card,
 * Allow and the outward call ask one function (`cardItemsAdmittedByEarlierReviews`) whether such an item may go out.
 * The review store, the run rows and the guarded transaction are stand-ins; the function, the items answer, Allow and
 * the consumption of the decision are the real ones. Made-up fixtures only: no extension is read.
 */
// red-first-expect: missing mixed items
import { createHash } from "node:crypto";
import { getTableName } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;
type Target = { artifactId: string; representationRevisionId: string };

const h = vi.hoisted(() => ({
  tables: new Map<string, Record<string, unknown>[]>(),
  /** The revisions this run made. */
  made: [] as Array<{ id: string; artifactId: string }>,
}));
/** The in-memory reader and writer of both roads: Allow's locked reads and the call's guarded transaction. */
const makeTx = vi.hoisted(() => (nameOf: (table: unknown) => string) => ({
  select: (columns?: Record<string, unknown>) => ({
    from: (table: unknown) => {
      const chain: Record<string, unknown> = {
        then: (resolve: (v: unknown) => unknown) => {
          if (nameOf(table) === "representation") return resolve(h.made.map((r) => ({ ...r })));
          const rows = (h.tables.get(nameOf(table)) ?? []).map((r) => ({ ...r }));
          return resolve(columns ? rows.map((r) => Object.fromEntries(Object.keys(columns).map((k) => [k, r[k]]))) : rows);
        },
      };
      for (const step of ["where", "orderBy", "limit", "for"]) chain[step] = () => chain;
      return chain;
    },
  }),
  insert: (table: unknown) => ({ values: (value: Record<string, unknown>) => ({ onConflictDoNothing: () => ({ returning: async () => {
    const rows = h.tables.get(nameOf(table)) ?? [];
    h.tables.set(nameOf(table), [...rows, value]);
    return [{ gateId: value.gateId }];
  } }) }) }),
}));
const nameOf = (table: unknown) => getTableName(table as Parameters<typeof getTableName>[0]);
vi.mock("../db", async () => {
  const { getTableName: name } = await import("drizzle-orm");
  return { db: makeTx((t) => name(t as Parameters<typeof name>[0])) };
});
vi.mock("../org-write-run-seam", () => ({
  guardedRunWrite: async (_a: unknown, _o: unknown, body: (tx: object) => Promise<unknown>) => body(makeTx(nameOf)),
}));
const storeMock = vi.hoisted(() => ({ readAgentRunById: vi.fn(), readAgentTemplateById: vi.fn(),
  readRunCoOwners: vi.fn(async () => []), transitionRunStatus: vi.fn(async () => undefined) }));
vi.mock("../store", () => storeMock);
const decisions = vi.hoisted(() => ({ withRunRowLock: vi.fn(), decide: vi.fn(), readDecisionForRunNode: vi.fn(),
  readLatestDecisionForRun: vi.fn(), readOpenDecisionForRun: vi.fn(), readRunBoundGraph: vi.fn() }));
vi.mock("../publish-decision-store", async (importOriginal) => ({ ...(await importOriginal<object>()), ...decisions }));
vi.mock("../auth-policy", () => ({ enforceRunAccess: async () => undefined, resolveEffectivePolicy: () => "owner-only" }));
vi.mock("@/lib/auth-session", () => ({ resolveOrgRoleForUser: async () => "member" }));
vi.mock("../review-task-actions", () => ({
  prepareWayflowResume: async () => ({ client: "c", metadata: {}, messageId: "m-1" }),
  sendWayflowResume: async () => ({ id: "task-2", contextId: "ctx", status: { state: "completed" } }),
}));
vi.mock("../run-pause-claim", () => ({
  claimPause: async () => ({ kind: "claimed", token: "tok-1", generation: 4, expiresAt: new Date("2026-12-26T00:01:00Z") }),
  releasePauseClaim: async () => "released", settlePauseSend: async () => "settled",
  keepSenderAlive: () => ({ stop: () => undefined }),
}));
vi.mock("../agent-run-serde", async (importOriginal) => ({ ...(await importOriginal<object>()),
  assertAgentRunDispatchAuthorized: async () => undefined }));
vi.mock("../wayflow-url", () => ({ resolveWayflowUrl: () => "http://wayflow.test/x" }));
vi.mock("@cinatra-ai/a2a", () => ({ resolveLatestWayflowGateTaskId: async () => "task-1" }));

import { CARD_NOT_ANSWERED, cardItemsAdmittedByEarlierReviews, type CardItems } from "../declared-review-pause";
import { approvePublishDecision, PUBLISH_DECISION_ITEMS_NOT_SHOWN, reviewFenceBasis } from "../publish-decision-actions";
import { readPublishDecisionIslandSubject } from "../publish-decision-island-subject";
import { publishRowItemsShown } from "../publish-decision-store";
import { consumeRunActionDecision, readBoundRunActionValues, readReviewedStepArguments } from "../run-action-decision-consumption";

const PERSON = "e".repeat(64);
const PICTURE: Target = { artifactId: "picture", representationRevisionId: "picture-2" };
const POST: Target = { artifactId: "post", representationRevisionId: "post-1" };
const ROWS = [{ label: "Title", input: "title" }, { kind: "artifacts" as const, label: "Picture", input: "picture" }];

const OTHER = { ...PICTURE, representationRevisionId: "picture-1" };
type Review = { id: string; runId: string; orgId: string; status: string; disposition: string | null; fingerprint: string | null;
  resolvedBy: string | null; runGeneration: number | null; reproducedGeneration?: number | null; successorGateId?: string | null;
  targets?: Target[] };
let nextId = 0;
const review = (target: Target, over: Partial<Review> = {}): Review => ({ id: `g${(nextId += 1)}`, runId: "run-1",
  orgId: "org-1", status: "resolved", disposition: "approve", fingerprint: PERSON, resolvedBy: "user-reviewer", runGeneration: 0,
  targets: [target], ...over });
const store = { reviews: [] as Review[], readable: new Set<string>(), outputWaits: false };
const same = (a: Target, b: Target) => a.artifactId === b.artifactId && a.representationRevisionId === b.representationRevisionId;

const SOURCE = JSON.stringify({
  component_type: "Flow", id: "pack", name: "pack", start_node: { $component_ref: "start" },
  nodes: ["start", "cinatra_publish_gate__publish", "publish", "end"].map((id) => ({ $component_ref: id })),
  control_flow_connections: [], data_flow_connections: [],
  $referenced_components: {
    start: { component_type: "StartNode", id: "start", name: "start" },
    cinatra_publish_gate__publish: { component_type: "InputMessageNode", id: "cinatra_publish_gate__publish", name: "gate" },
    publish: { component_type: "ApiNode", id: "publish", name: "publish", url: "{{CINATRA_BASE_URL}}/api/llm-bridge", http_method: "POST",
      data: {}, metadata: { cinatra: { publishes: true, tools: ["example_write_with_file"] } } },
    end: { component_type: "EndNode", id: "end", name: "end" },
  },
});
const sha = createHash("sha256").update(SOURCE).digest("hex");
const hashes = { contextId: "ctx", sourceSha256: sha, executedSourceSha256: sha, declarationSourceSha256: sha };
const decision = (over: Row = {}): Row => ({ id: "d1", orgId: "org-1", runId: "run-1", nodeId: "publish", gateTaskId: "task-1",
  a2aContextId: "ctx", status: "parked", surfacedValues: { title: "Hello", picture: [PICTURE] }, declaredRows: ROWS, runGeneration: 0,
  decidedBy: null, decidedAt: null, decisionNote: null, releaseBasis: null,
  createdAt: new Date("2026-12-25T00:00:00Z"), expiresAt: new Date("2026-12-26T00:00:00Z"), ...over });
const RUN = { id: "run-1", templateId: "tmpl-1", orgId: "org-1", runBy: "user-a", authPolicy: null, status: "pending_approval",
  a2aContextId: "ctx", a2aTaskId: "task-1", pauseGeneration: 3, resetGeneration: 0 };

const runReviews = vi.fn(async (runId: string) => store.reviews.filter((r) => r.runId === runId));
const revisionReviews = vi.fn(async (q: { orgId: string; targets: Target[] }) => q.targets.map((t) => ({ ...t,
  reviews: store.reviews.filter((r) => r.orgId === q.orgId && (r.targets ?? []).some((p) => same(p, t))) })));
const mayRead = vi.fn(async (q: { orgId: string; userId: string; artifactIds: string[] }) =>
  q.orgId === "org-1" && q.artifactIds.every((id) => store.readable.has(`${q.userId}/${id}`)));

beforeEach(() => {
  vi.clearAllMocks();
  mayRead.mockReset();
  // The run reviewed the post and the picture together; it made neither.
  store.reviews = [review(POST), review(PICTURE)];
  store.readable = new Set(["user-a/picture"]);
  store.outputWaits = false;
  h.made = [];
  h.tables = new Map<string, Row[]>([
    ["agent_runs", [{ id: "run-1", orgId: "org-1", status: "running", executionAttemptId: "attempt-1", a2aContextId: "ctx", resetGeneration: 0 }]],
    ["agent_run_outward_action_policies", [{ runId: "run-1", orgId: "org-1", executionAttemptId: "attempt-1",
      policy: { version: 1, ...hashes, source: SOURCE } }]],
  ]);
  (globalThis as { __cinatraArtifactReviewGateSeam?: unknown }).__cinatraArtifactReviewGateSeam = {
    listReviews: runReviews,
    hasPendingProducedReview: async () => store.outputWaits,
    listReviewsOfRevisions: revisionReviews,
    releaserMayReadArtifacts: mayRead,
  };
  storeMock.readAgentRunById.mockResolvedValue(RUN);
  storeMock.readAgentTemplateById.mockResolvedValue({ id: "tmpl-1", packageName: "@acme/publisher", sourceType: "internal",
    agentAuthPolicy: null, publishRows: null, publishingSteps: ["publish"] });
  decisions.withRunRowLock.mockImplementation(async (_id: string, fn: (tx: unknown, run: unknown) => Promise<unknown>) =>
    fn(makeTx(nameOf), { orgId: "org-1", resetGeneration: 0, status: "running" }));
  decisions.readRunBoundGraph.mockResolvedValue(SOURCE);
  decisions.readOpenDecisionForRun.mockResolvedValue(decision());
  decisions.readLatestDecisionForRun.mockResolvedValue(decision());
  // The releasing write: the released row is what the outward call reads afterwards.
  decisions.decide.mockImplementation(async (_id: string, change: { to: string; actor: string; releaseBasis?: string }) => {
    const settled = { status: change.to, decidedBy: change.actor, decidedAt: new Date("2026-12-25T01:00:00Z"),
      releaseBasis: change.to === "released" ? (change.releaseBasis ?? "own_review") : null };
    if (change.to === "released") storeReleased(settled);
    return { outcome: "won", decision: decision(settled) };
  });
});
const storeReleased = (over: Row = {}, target = PICTURE) => h.tables.set("agent_run_publish_decisions", [{ ...decision({ status: "released",
  decidedBy: "user-a", decidedAt: new Date("2026-12-25T01:00:00Z"), releaseBasis: "own_review", ...over }),
  surfacedValues: JSON.stringify({ title: "Hello", picture: [target] }), declaredRows: JSON.stringify(ROWS) }]);

const admitted = (over: { generation?: number; releaser?: CardItems["releaser"]; orgId?: string } = {}) =>
  cardItemsAdmittedByEarlierReviews({ runId: "run-1", orgId: over.orgId ?? "org-1", generation: over.generation ?? 0,
    items: { releaser: over.releaser ?? "user-a", card: async () => ({ declared: ROWS, surfacedValues: { title: "Hello", picture: [PICTURE] } }) } });
const allow = () => approvePublishDecision({ runId: "run-1",
  actorContext: { actorType: "human" as const, source: "ui" as const, userId: "user-a" } });
/** The outward call of the publishing step, naming its item, as a tool that declares its item asks for it. */
const call = (subject: Target = PICTURE, over: Row = {}) => consumeRunActionDecision({ orgId: "org-1", runId: "run-1", authority: { orgId: "org-1" },
  proof: { ...hashes, stepId: "publish", executionAttemptId: "attempt-1" }, publishDecisionId: "d1", subject,
  action: { toolName: "example_write_with_file", packageName: "@example/connector", version: "1.0.0", installId: "i-1", digest: "d".repeat(64) },
  ...over,
} as unknown as Parameters<typeof consumeRunActionDecision>[0]).then(() => "sent", (e: unknown) => (e as { code?: unknown }).code);

/** Every way the approval of this run does not cover the picture as it would go out. */
const NOT_COVERED: Array<[string, () => void]> = [
  ["no review of this run showed the item", () => { store.reviews = [review(POST)]; }],
  ["only an earlier run approved the item", () => { store.reviews[1] = review(PICTURE, { runId: "run-0" }); }],
  ["this run approved another version of the item", () => {
    store.reviews = [review(POST), review({ ...PICTURE, representationRevisionId: "picture-1" }), review(PICTURE, { runId: "run-0" })];
  }],
  ["the approval belongs to an earlier attempt of the run", () => {
    store.reviews = [review(POST), review(PICTURE, { runGeneration: -1 })];
  }],
  ["the approval of an earlier attempt was restamped to this one", () => {
    store.reviews = [review(POST), review(PICTURE, { runGeneration: -1, reproducedGeneration: 0 })];
  }],
  ["the approval names no attempt", () => { store.reviews[1]!.runGeneration = null; }],
  ["another run has an open review of this version", () => {
    store.reviews.push(review(PICTURE, { runId: "run-9", status: "pending", disposition: null, fingerprint: null, resolvedBy: null }));
  }],
  ["another run declined this version", () => { store.reviews.push(review(PICTURE, { runId: "run-9", disposition: "reject" })); }],
  ["another run sent this version back", () => { store.reviews.push(review(PICTURE, { runId: "run-9", disposition: "changes_requested" })); }],
  ["no person decided the approval", () => { store.reviews[1]!.resolvedBy = "system:expiry"; }],
  ["no person decided the run's approval, beside one a person gave in an earlier run", () => {
    store.reviews[1]!.resolvedBy = "system:expiry";
    store.reviews.push(review(PICTURE, { runId: "run-0" }));
  }],
  ["another item of this attempt was declined", () => { store.reviews[0]!.disposition = "reject"; }],
  ["an output of this attempt still waits for its review", () => { store.outputWaits = true; }],
  ["the approval was recorded for another organization", () => { store.reviews[1]!.orgId = "org-2"; }],
  ["the run's approval was recorded for another organization, beside one of an earlier run in this one", () => {
    store.reviews[1]!.orgId = "org-2";
    store.reviews.push(review(PICTURE, { runId: "run-0" }));
  }],
  ["no person decided this attempt's approval, beside one a person gave in an ended attempt", () => {
    store.reviews[1]!.resolvedBy = "system:expiry";
    store.reviews.push(review(PICTURE, { runGeneration: -1 }));
  }],
  ["this attempt's approval was recorded for another organization, beside one of an ended attempt in this one", () => {
    store.reviews[1]!.orgId = "org-2";
    store.reviews.push(review(PICTURE, { runGeneration: -1 }));
  }],
  ["the person who allows may not read the item", () => { store.readable.clear(); }],
  ["a review omits its targets", () => { delete store.reviews[0]!.targets; }],
  ["a review of this run cannot say what it showed", () => { store.reviews[0]!.targets = []; }],
];

describe("cinatra#4893: an item approved in the run's own review", () => {
  it("is admitted when a person approved exactly this version in a review of this attempt", async () => {
    expect(await admitted()).toEqual([PICTURE]);
    expect(await admitted({ releaser: CARD_NOT_ANSWERED })).toEqual([PICTURE]);
  });

  it("admits a single version approved twice", async () => {
    store.reviews.push(review(PICTURE));
    expect(await admitted()).toEqual([PICTURE]);
  });

  it("ignores another run's open review of a different version", async () => {
    store.reviews.push(review(OTHER, { runId: "run-9", status: "pending", disposition: null }));
    expect(await admitted()).toEqual([PICTURE]);
  });

  it("uses only the version raised in this attempt, even if an earlier approval was reproduced", async () => {
    store.reviews = [review(OTHER, { reproducedGeneration: 1 }), review(PICTURE, { runGeneration: 1 })];
    expect(await admitted({ generation: 1 })).toEqual([PICTURE]);
    store.reviews = [review(PICTURE), review(OTHER, { runGeneration: 1 })];
    expect(await admitted({ generation: 1 })).toBeNull();
  });

  it("ignores a declined or open review of another version in an earlier attempt", async () => {
    store.reviews = [review(OTHER, { disposition: "reject" }), review(PICTURE, { runGeneration: 1 })];
    expect(await admitted({ generation: 1 })).toEqual([PICTURE]);
    store.reviews[0]!.status = "pending";
    store.reviews[0]!.disposition = null;
    expect(await admitted({ generation: 1 })).toEqual([PICTURE]);
  });

  it.each(NOT_COVERED)("is refused when %s", async (_name, arrange) => {
    arrange();
    expect(await admitted()).toBeNull();
  });

  it("is refused after a restart until this attempt's own review approved it too", async () => {
    // Attempt 1 has a review of its own (the post); the picture was approved in attempt 0 only.
    store.reviews = [review(PICTURE), review(POST, { runGeneration: 1 })];
    expect(await admitted({ generation: 1 })).toBeNull();
    store.reviews.push(review(PICTURE, { runGeneration: 1 }));
    expect(await admitted({ generation: 1 })).toEqual([PICTURE]);
  });

  it("is refused after a restart that has no review yet, and an earlier run's approval still counts there", async () => {
    store.reviews = [review(PICTURE)];
    expect(await admitted({ generation: 1 })).toBeNull();
    store.reviews.push(review(PICTURE, { runId: "run-0" }));
    expect(await admitted({ generation: 1 })).toEqual([PICTURE]);
  });
});

describe("cinatra#4893: the card, Allow and the outward call give the same answer", () => {
  const card = () => readPublishDecisionIslandSubject({ runId: "run-1", decisionId: "d1", input: "picture",
    who: { actor: { actorType: "human" as const, source: "ui" as const, userId: "user-a" } } });

  // Each position is one microsecond. The seam exposes the reviews in opening order.
  const orders: Array<[string, Array<string | number>]> = [
    ["A opens first and is approved last", ["A", "B", 2, 1]],
    ["A and B are approved one microsecond apart", ["A", "B", 1, 2]],
    ["A opens at 1 and 3, approved at 6 and 4, around B at 2 and 5", ["A", "B", "A", 3, 2, 1]],
  ];
  it.each(orders)("refuses both versions at the card, Allow and call when %s", async (_name, events) => {
    store.reviews = [];
    for (const event of events) {
      if (typeof event === "number") {
        Object.assign(store.reviews[event - 1]!, { status: "resolved", disposition: "approve" });
      } else {
        store.reviews.push(review(event === "A" ? OTHER : PICTURE, { status: "pending", disposition: null }));
      }
    }
    for (const target of [OTHER, PICTURE]) {
      const parked = decision({ surfacedValues: { title: "Hello", picture: [target] } });
      decisions.readOpenDecisionForRun.mockResolvedValue(parked);
      decisions.readLatestDecisionForRun.mockResolvedValue(parked);
      expect(await card()).toBeNull();
      expect(await allow()).toMatchObject({ ok: false, code: PUBLISH_DECISION_ITEMS_NOT_SHOWN });
      storeReleased({}, target);
      expect(await call(target)).toBe("action_bound_item_not_drawn");
      expect(h.tables.get("artifact_review_action_consumptions")).toBeUndefined();
    }
  });

  it("refuses an approved successor after another version was sent back in this attempt", async () => {
    store.reviews = [review(OTHER, { disposition: "changes_requested", successorGateId: "next" }),
      review(PICTURE, { id: "next" })];
    expect(await card()).toBeNull();
    expect(await allow()).toMatchObject({ ok: false, code: PUBLISH_DECISION_ITEMS_NOT_SHOWN });
    storeReleased();
    expect(await call()).toBe("action_bound_item_not_drawn");
  });

  it("draws the item and serves a named call once with own_review and the current approval", async () => {
    expect((await card())?.targets).toEqual([PICTURE]);
    expect(await allow()).toEqual({ ok: true, resumed: true });
    expect(await call()).toBe("sent");
    expect(h.tables.get("artifact_review_action_consumptions")).toHaveLength(1);
    expect(await call()).toBe("action_person_decision_already_consumed");
  });

  it.each([true, false])("answers for each item: one this run made and carried over, one approved here (made first %s)", async (first) => {
    const made = { artifactId: "text", representationRevisionId: "text-1" };
    h.made = [{ id: made.representationRevisionId, artifactId: made.artifactId }];
    const items = first ? [made, PICTURE] : [PICTURE, made];
    const release = () => {
      storeReleased();
      h.tables.get("agent_run_publish_decisions")![0]!.surfacedValues = JSON.stringify({ title: "Hello", picture: items });
    };
    const mixed = decision({ surfacedValues: { title: "Hello", picture: items } });
    decisions.readOpenDecisionForRun.mockResolvedValue(mixed);
    decisions.readLatestDecisionForRun.mockResolvedValue(mixed);
    store.reviews = [review(made, { runGeneration: -1, reproducedGeneration: 0 }), review(PICTURE)];
    expect((await card())?.targets, "missing mixed items").toEqual(items);
    expect(await allow(), "unreadable text").toMatchObject({ ok: false, code: PUBLISH_DECISION_ITEMS_NOT_SHOWN });
    expect(decisions.decide).not.toHaveBeenCalled();
    release();
    for (const item of items) expect(await call(item)).toBe("action_bound_item_not_drawn");
    expect(h.tables.get("artifact_review_action_consumptions")).toBeUndefined();
    store.readable.add("user-a/text");
    expect(await allow()).toEqual({ ok: true, resumed: true });
    for (const item of items) {
      release();
      expect(await call(item)).toBe("sent");
      h.tables.delete("artifact_review_action_consumptions");
    }
    // Refused when nobody approved the outside item here, and when nobody reviewed the item this run made.
    for (const reviews of [[store.reviews[0]!, review(POST)], [review(POST), review(PICTURE)]]) {
      store.reviews = reviews;
      expect(await card()).toBeNull();
      expect(await allow()).toMatchObject({ ok: false, code: PUBLISH_DECISION_ITEMS_NOT_SHOWN });
      for (const item of items) expect(await call(item)).toBe("action_bound_item_not_drawn");
    }
  });

  it.each(["own_review", "earlier_reviews"].flatMap((basis) => [true, false].map((first) => ({ basis, first }))))(
    "checks both run-made revisions on $basis, approved first $first", async ({ basis, first }) => {
      const items = first ? [POST, PICTURE] : [PICTURE, POST];
      const surfacedValues = { title: "Hello", picture: items };
      h.made = items.map((t) => ({ id: t.representationRevisionId, artifactId: t.artifactId }));
      store.readable.add("user-a/post");
      decisions.readOpenDecisionForRun.mockResolvedValue(decision({ surfacedValues }));
      decisions.readLatestDecisionForRun.mockResolvedValue(decision({ surfacedValues }));
      const release = () => {
        storeReleased({ releaseBasis: basis });
        h.tables.get("agent_run_publish_decisions")![0]!.surfacedValues = JSON.stringify(surfacedValues);
      };
      const own = basis === "own_review";
      const source = own ? {} : { runId: "run-0" };
      store.reviews = [review(POST, source)];
      const refused = async () => {
        // red-first-expect: incomplete run-made row
        expect(await card(), "incomplete run-made row").toBeNull();
        expect(await allow()).toMatchObject({ ok: false });
        expect(decisions.decide).not.toHaveBeenCalled();
        release();
        for (const item of items) {
          expect(await call(item, { perItem: true, contentFromRevision: true })).toBe("action_bound_item_not_drawn");
        }
        expect(h.tables.get("artifact_review_action_consumptions")).toBeUndefined();
      };
      await refused();
      store.reviews.push(review(PICTURE, source));
      for (const adverse of [{ disposition: "reject" }, { status: "pending", disposition: null }]) {
        store.reviews.push(review(PICTURE, { ...source, ...adverse }));
        await refused();
        store.reviews.pop();
      }
      expect((await card())?.targets).toEqual(items);
      expect(await allow()).toMatchObject({ ok: true });
      release();
      for (const item of items) expect(await call(item, { perItem: true, contentFromRevision: true })).toBe("sent");
    });

  it("counts a carried approval only for the run-made revision it names", async () => {
    h.made = [{ id: PICTURE.representationRevisionId, artifactId: PICTURE.artifactId }];
    storeReleased();
    const carried = { runGeneration: -1, reproducedGeneration: 0 };
    store.reviews = [review(OTHER, carried)];
    // red-first-expect: wrong carried revision
    expect(await call(), "wrong carried revision").toBe("action_bound_item_not_drawn");
    store.reviews = [review(PICTURE, carried)];
    expect(await call()).toBe("sent");
  });

  const outside = [PICTURE, { artifactId: "photo", representationRevisionId: "photo-1" }];
  const unreviewed = [{ artifactId: "text", representationRevisionId: "text-1" }, { artifactId: "note", representationRevisionId: "note-1" }];
  it.each(["own_review", "earlier_reviews"].flatMap((basis) => [1, 2].flatMap((approvedCount) => [1, 2].flatMap((madeCount) =>
    [true, false].map((approvedFirst) => ({ basis, approvedCount, madeCount, approvedFirst }))))))(
    "refuses $approvedCount approved beside $madeCount unreviewed, approved first $approvedFirst, on $basis",
    async ({ basis, approvedCount, madeCount, approvedFirst }) => {
      const good = outside.slice(0, approvedCount), open = unreviewed.slice(0, madeCount);
      const items = approvedFirst ? [...good, ...open] : [...open, ...good];
      h.made = open.map((t) => ({ id: t.representationRevisionId, artifactId: t.artifactId }));
      store.readable = new Set(items.map((t) => `user-a/${t.artifactId}`));
      const own = basis === "own_review";
      store.reviews = good.map((t) => review(t, own ? {} : { runId: "run-0" }));
      const surfacedValues = { title: "Hello", picture: items };
      decisions.readOpenDecisionForRun.mockResolvedValue(decision({ surfacedValues }));
      decisions.readLatestDecisionForRun.mockResolvedValue(decision({ surfacedValues }));
      expect(await card()).toBeNull();
      expect(await allow()).toMatchObject({ ok: false });
      storeReleased({ releaseBasis: basis });
      h.tables.get("agent_run_publish_decisions")![0]!.surfacedValues = JSON.stringify(surfacedValues);
      for (const item of items) {
        expect(await call(item, { perItem: true, contentFromRevision: true })).toBe("action_bound_item_not_drawn");
      }
      // The same card goes out once a person approved the open items too.
      store.reviews.push(...open.map((t) => review(t, own ? {} : { runId: "run-0" })));
      expect((await card())?.targets).toEqual(items);
      for (const item of items) expect(await call(item, { perItem: true, contentFromRevision: true })).toBe("sent");
    });

  const fillPinned = () => readBoundRunActionValues({
    orgId: "org-1", runId: "run-1", authority: { orgId: "org-1" },
    proof: { ...hashes, stepId: "publish", executionAttemptId: "attempt-1" }, publishDecisionId: "d1",
    toolName: "example_write_with_file", subject: PICTURE, fromRow: { heading: { input: "title" } },
  } as unknown as Parameters<typeof readBoundRunActionValues>[0], { contentFromRevision: true });
  const callPinned = () => call(PICTURE, { perItem: true, contentFromRevision: true });

  it("fills a pinned-text call and serves it once under an own_review release", async () => {
    expect((await card())?.targets).toEqual([PICTURE]);
    expect(await allow()).toMatchObject({ ok: true });
    await expect(fillPinned()).resolves.toEqual({ heading: "Hello" });
    expect(await callPinned()).toBe("sent");
    expect(await callPinned()).toBe("action_bound_item_already_consumed");
    expect(h.tables.get("artifact_review_action_consumptions")).toHaveLength(1);
  });

  it("refuses the pinned-text fill and consumption when the run's approval is gone", async () => {
    storeReleased();
    await expect(fillPinned()).resolves.toEqual({ heading: "Hello" });
    store.reviews = [review(PICTURE, { runId: "run-0" })];
    await expect(fillPinned()).rejects.toMatchObject({ code: "action_bound_item_not_drawn" });
    expect(await callPinned()).toBe("action_bound_item_not_drawn");
    expect(h.tables.get("artifact_review_action_consumptions")).toBeUndefined();
  });

  it("keeps the earlier-run rule for pinned text when the release recorded no basis", async () => {
    storeReleased({ releaseBasis: null });
    await expect(fillPinned()).rejects.toMatchObject({ code: "action_bound_item_not_drawn" });
    expect(await callPinned()).toBe("action_bound_item_not_drawn");
    store.reviews = [review(PICTURE, { runId: "run-0" })];
    await expect(fillPinned()).resolves.toEqual({ heading: "Hello" });
    expect(await callPinned()).toBe("sent");
  });

  it("serves a per-item call without pinned text only under a release on the run's own review", async () => {
    storeReleased();
    expect(await call(PICTURE, { perItem: true })).toBe("sent");
    h.tables.delete("artifact_review_action_consumptions");
    // An older release that recorded no basis keeps the answer it had.
    storeReleased({ releaseBasis: null });
    expect(await call(PICTURE, { perItem: true })).toBe("action_bound_item_not_drawn");
    expect(await call()).toBe("action_bound_item_not_drawn");
    storeReleased();
    store.reviews = [review(POST), review(PICTURE, { runId: "run-0" })];
    expect(await call(PICTURE, { perItem: true })).toBe("action_bound_item_not_drawn");
  });

  it("sends no other version and no other item than the card showed", async () => {
    expect(await allow()).toMatchObject({ ok: true });
    expect(await call({ ...PICTURE, representationRevisionId: "picture-1" })).toBe("action_subject_not_released");
    expect(await call(POST)).toBe("action_subject_not_released");
  });

  it("refuses an item no review of this run showed at the card, at Allow and with the present answer", async () => {
    store.reviews = [review(POST)];
    expect(await card()).toBeNull();
    expect(await allow()).toMatchObject({ ok: false, code: PUBLISH_DECISION_ITEMS_NOT_SHOWN });
    expect(h.tables.get("agent_run_publish_decisions")).toBeUndefined();
    expect(await publishRowItemsShown({ run: { id: "run-1", orgId: "org-1" }, declared: ROWS, input: "picture",
      decision: { orgId: "org-1", surfacedValues: { picture: [PICTURE] } }, elsewhere: () => admitted() }))
      .toEqual({ shown: false, reason: "revisions_not_made_by_run" });
  });

  function passthrough() {
    const url = "{{CINATRA_BASE_URL}}/api/agents/passthrough";
    const flow = JSON.parse(SOURCE);
    flow.data_flow_connections = [{ source_node: { $component_ref: "text" }, destination_node: { $component_ref: "publish" }, destination_input: "body" }];
    flow.$referenced_components.text = { component_type: "ApiNode", id: "text", name: "text", url, data: { tool: "example_text" } };
    flow.$referenced_components.publish = { component_type: "ApiNode", id: "publish", name: "publish", url, http_method: "POST",
      data: { tool: "example_write_with_file", input: { body: "{{ body }}" } },
      metadata: { cinatra: { publishes: true, tools: ["example_write_with_file"] } } };
    const source = JSON.stringify(flow);
    const digest = createHash("sha256").update(source).digest("hex");
    const bound = { contextId: "ctx", sourceSha256: digest, executedSourceSha256: digest, declarationSourceSha256: digest };
    h.tables.set("agent_run_outward_action_policies", [{ runId: "run-1", orgId: "org-1", executionAttemptId: "attempt-1",
      policy: { version: 1, ...bound, source } }]);
    return () => readReviewedStepArguments({ orgId: "org-1", runId: "run-1", authority: { orgId: "org-1" },
      proof: { ...bound, stepId: "publish", executionAttemptId: "attempt-1" }, toolName: "example_write_with_file",
      publishDecisionId: "d1", sent: { body: "not on the card" } } as unknown as Parameters<typeof readReviewedStepArguments>[0])
      .catch((e: unknown) => (e as { code?: unknown }).code);
  }

  const origins = [
    { whose: "run-made", made: [POST, PICTURE] },
    { whose: "outside approved here", made: [] },
    { whose: "mixed, run-made post", made: [POST] },
    { whose: "mixed, outside post", made: [PICTURE] },
    { whose: "approved earlier", made: [] },
  ];
  const roads = ["Allow", "bound item", "bound fill", "row", "passthrough"];
  const cases = origins.flatMap((origin) => roads.flatMap((road) =>
    (road === "Allow" ? ["all", "none", "all but one"] : ["all", "none", "all but one", "revoked after Allow"])
      .map((who) => ({ ...origin, who, road }))));

  it.each(cases)("$who / $whose / $road", async ({ who, whose, made, road }) => {
    const earlier = whose === "approved earlier";
    const runMade = made.length === 2;
    const surfacedValues = { title: "Hello", picture: [PICTURE, POST], body: "not on the card" };
    h.made = made.map((t) => ({ id: t.representationRevisionId, artifactId: t.artifactId }));
    store.reviews = surfacedValues.picture.map((t) => review(t, earlier ? { runId: "run-0" } : {}));
    store.readable.add("user-a/post");
    decisions.readOpenDecisionForRun.mockResolvedValue(decision({ surfacedValues }));
    decisions.readLatestDecisionForRun.mockResolvedValue(decision({ surfacedValues }));
    if (who === "revoked after Allow") {
      expect(await allow()).toEqual({ ok: true, resumed: true });
      decisions.decide.mockClear();
      mayRead.mockClear();
    } else if (road !== "Allow") {
      storeReleased({ releaseBasis: earlier ? "earlier_reviews" : "own_review" });
    }
    if (who === "none") store.readable.clear();
    else if (who !== "all") store.readable.delete("user-a/post");

    let result: unknown;
    if (road === "Allow") {
      result = (await allow()).ok;
    } else {
      h.tables.get("agent_run_publish_decisions")![0]!.surfacedValues = JSON.stringify(surfacedValues);
      if (road === "passthrough") result = await passthrough()();
      else if (road === "bound fill") result = await fillPinned().catch((e) => e.code);
      else result = road === "bound item" ? await callPinned() : await call();
    }

    const outcome = { result, writes: decisions.decide.mock.calls.length,
      used: h.tables.get("artifact_review_action_consumptions")?.length ?? 0 };
    const refusal = road === "Allow" ? false : road === "passthrough" ? "passthrough_step_argument_not_shown" : "action_bound_item_not_drawn";
    const refused = { result: refusal, writes: 0, used: 0 };
    // Earlier approvals require pinned text. Passthrough needs exclusively run-made items.
    if (earlier && (road === "row" || road === "passthrough")) {
      expect(outcome).toEqual({ ...refused, result: "action_release_on_earlier_reviews" });
      return;
    }
    if (runMade && who !== "all") {
      // red-first-expect: unreadable run-made item must block the whole card
      expect(outcome, "unreadable run-made item must block the whole card").toEqual(refused);
    } else if (who !== "all" || (road === "passthrough" && !runMade)) {
      expect(outcome).toEqual(refused);
    } else {
      const success = road === "Allow" ? true : road === "bound fill" ? { heading: "Hello" }
        : road === "passthrough" ? { body: "not on the card" } : "sent";
      expect(outcome).toEqual({ result: success, writes: road === "Allow" ? 1 : 0, used: success === "sent" ? 1 : 0 });
    }
    if (road === "passthrough" && !runMade) return;
    const question = { runId: RUN.id, orgId: RUN.orgId, userId: RUN.runBy, artifactIds: ["picture", "post"] };
    // red-first-expect: the access question names every item of the card
    expect(mayRead, "the access question names every item of the card").toHaveBeenCalled();
    for (const [asked] of mayRead.mock.calls) expect(asked).toEqual(question);
  });

  it("checks access before looking up earlier approvals at the fence", async () => {
    store.reviews = [review(PICTURE, { runId: "run-0" })];
    store.readable.clear();
    expect(await reviewFenceBasis({ runId: RUN.id, orgId: RUN.orgId, generation: 0,
      items: { releaser: RUN.runBy, card: async () => ({ declared: ROWS, surfacedValues: { picture: [PICTURE] } }) } })).toBeNull();
    // red-first-expect: denied access skips earlier approvals
    expect(revisionReviews, "denied access skips earlier approvals").not.toHaveBeenCalled();
  });

  it("asks once for every artifact across rows before reading approvals", async () => {
    const declared = [...ROWS, { kind: "artifacts" as const, label: "Post", input: "post" }];
    const readCard = vi.fn(async () => ({ declared, surfacedValues: { picture: [PICTURE], post: [POST] } }));
    expect(await cardItemsAdmittedByEarlierReviews({ runId: RUN.id, orgId: RUN.orgId, generation: 0,
      items: { releaser: RUN.runBy, card: readCard } })).toBeNull();
    expect(mayRead.mock.calls).toEqual([[{ runId: RUN.id, orgId: RUN.orgId, userId: RUN.runBy, artifactIds: ["picture", "post"] }]]);
    // red-first-expect: access denial precedes the review read
    expect(runReviews, "access denial precedes the review read").not.toHaveBeenCalled();
  });

  it("asks about the whole card for a run-made row, and again at the call", async () => {
    const declaredRows = [...ROWS, { kind: "artifacts", label: "Post", input: "post" }];
    const surfacedValues = { picture: [PICTURE], post: [POST] };
    h.made = [PICTURE, POST].map((t) => ({ id: t.representationRevisionId, artifactId: t.artifactId }));
    store.readable.add("user-a/post");
    decisions.readOpenDecisionForRun.mockResolvedValue(decision({ declaredRows, surfacedValues }));
    expect(await allow()).toEqual({ ok: true, resumed: true });
    // red-first-expect: Allow asks about the items of both run-made rows
    expect(mayRead.mock.calls[0]?.[0].artifactIds, "Allow asks about the items of both run-made rows").toEqual(["picture", "post"]);
    Object.assign(h.tables.get("agent_run_publish_decisions")![0]!, {
      declaredRows: JSON.stringify(declaredRows), surfacedValues: JSON.stringify(surfacedValues),
    });
    store.readable.delete("user-a/post");
    expect(await call(), "loss of access to a different row blocks the call").toBe("action_bound_item_not_drawn");
  });

  it("refuses a failed access read for a run-made item", async () => {
    h.made = [{ id: PICTURE.representationRevisionId, artifactId: PICTURE.artifactId }];
    mayRead.mockRejectedValueOnce(new Error("read failed"));
    // red-first-expect: a failed read cannot release the item
    expect((await allow()).ok, "a failed read cannot release the item").toBe(false);
  });

  it("draws and parks without asking for releaser access", async () => {
    expect((await card())?.targets).toEqual([PICTURE]);
    const readCard = vi.fn(async () => null);
    expect(await cardItemsAdmittedByEarlierReviews({ runId: RUN.id, orgId: RUN.orgId, generation: 0, targets: [],
      items: { releaser: CARD_NOT_ANSWERED, card: readCard } })).toContainEqual(PICTURE);
    expect(readCard).not.toHaveBeenCalled();
    expect(mayRead).not.toHaveBeenCalled();
  });

  it("draws, releases and consumes nothing without an attempt", async () => {
    const missing = decision({ runGeneration: null });
    decisions.readLatestDecisionForRun.mockResolvedValue(missing);
    decisions.readOpenDecisionForRun.mockResolvedValue(missing);
    expect(await card()).toBeNull();
    // red-first-expect: no release for an unnumbered card
    expect((await allow()).ok, "no release for an unnumbered card").toBe(false);
    storeReleased({ runGeneration: null });
    expect(await call(), "no call for an unnumbered card").toBe("action_bound_item_not_drawn");
    expect(h.tables.get("artifact_review_action_consumptions"), "no consumption for an unnumbered card").toBeUndefined();
  });

  it("lets a step without a model send no text the card did not draw beside an item the run did not make", async () => {
    const read = passthrough();
    storeReleased();
    const [stored] = h.tables.get("agent_run_publish_decisions")!;
    stored!.surfacedValues = JSON.stringify({ title: "Hello", picture: [PICTURE], body: "not on the card" });
    expect(await admitted()).toEqual([PICTURE]);
    expect(await read()).toBe("passthrough_step_argument_not_shown");
    // The same step beside an item the run made: the road works, so the refusal above is about the item.
    h.made = [{ id: PICTURE.representationRevisionId, artifactId: PICTURE.artifactId }];
    expect(await read()).toEqual({ body: "not on the card" });
  });

  it.each(NOT_COVERED)("sends nothing when, after Allow, %s", async (_name, arrange) => {
    storeReleased();
    arrange();
    expect(await call()).toBe("action_bound_item_not_drawn");
    expect(h.tables.get("artifact_review_action_consumptions")).toBeUndefined();
  });

  it("serves a named call for a run-made item with a null basis only once a person approved it", async () => {
    storeReleased({ releaseBasis: null });
    store.reviews = [review(POST)];
    h.made = [{ id: PICTURE.representationRevisionId, artifactId: PICTURE.artifactId }];
    // red-first-expect: a run-made item nobody approved
    expect(await call(), "a run-made item nobody approved").toBe("action_bound_item_not_drawn");
    store.reviews.push(review(PICTURE));
    expect(await call()).toBe("sent");
  });
});

describe("cinatra#5649 stays: a run with no review of its own", () => {
  it("shows an item approved in an earlier run, and serves no call whose text the host did not read from it", async () => {
    store.reviews = [review(PICTURE, { runId: "run-0" })];
    expect(await admitted()).toEqual([PICTURE]);
    storeReleased({ releaseBasis: "earlier_reviews" });
    expect(await call()).toBe("action_release_on_earlier_reviews");
    store.reviews = [];
    expect(await admitted()).toBeNull();
  });
});
