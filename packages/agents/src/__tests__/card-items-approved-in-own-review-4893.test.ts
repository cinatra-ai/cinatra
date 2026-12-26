/**
 * cinatra#4893: an item the run did not make, approved by a person in a review of THIS run's current attempt.
 *
 * An agent reviews a post together with a picture that was made in an earlier run, and then publishes both. The card,
 * Allow and the outward call ask one function (`cardItemsAdmittedByEarlierReviews`) whether such an item may go out.
 * The review store, the run rows and the guarded transaction are stand-ins; the function, the items answer, Allow and
 * the consumption of the decision are the real ones. Made-up fixtures only: no extension is read.
 */
// red-first-expect: expected null to deeply equal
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
import { approvePublishDecision, PUBLISH_DECISION_ITEMS_NOT_SHOWN } from "../publish-decision-actions";
import { readPublishDecisionIslandSubject } from "../publish-decision-island-subject";
import { publishRowItemsShown } from "../publish-decision-store";
import { consumeRunActionDecision, readReviewedStepArguments } from "../run-action-decision-consumption";

const PERSON = "e".repeat(64);
const PICTURE: Target = { artifactId: "picture", representationRevisionId: "picture-2" };
const POST: Target = { artifactId: "post", representationRevisionId: "post-1" };
const ROWS = [{ label: "Title", input: "title" }, { kind: "artifacts" as const, label: "Picture", input: "picture" }];

/** One review of the store. `at`: when it was raised, in microseconds; it is decided in the same order, `at` microseconds
 *  after one moment. All times of a test lie in one millisecond. */
const decidedAt = (at: number) => String(1_766_000_100_000_000 + at);
type Review = { id: string; runId: string; orgId: string; status: string; disposition: string | null; fingerprint: string | null;
  resolvedBy: string | null; runGeneration: number | null; reproducedGeneration?: number | null; successorGateId?: string | null;
  createdAtMicros?: string; resolvedAtMicros?: string | null; targets?: Target[] };
let nextId = 0;
const review = (target: Target, at: number, over: Partial<Review> = {}): Review => ({ id: `g${(nextId += 1)}`, runId: "run-1",
  orgId: "org-1", status: "resolved", disposition: "approve", fingerprint: PERSON, resolvedBy: "user-reviewer", runGeneration: 0,
  createdAtMicros: String(1_766_000_000_000_000 + at), resolvedAtMicros: decidedAt(at), targets: [target], ...over });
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

beforeEach(() => {
  vi.clearAllMocks();
  // The run reviewed the post and the picture together; it made neither.
  store.reviews = [review(POST, 1), review(PICTURE, 2)];
  store.readable = new Set(["user-a/picture"]);
  store.outputWaits = false;
  h.made = [];
  h.tables = new Map<string, Row[]>([
    ["agent_runs", [{ id: "run-1", orgId: "org-1", status: "running", executionAttemptId: "attempt-1", a2aContextId: "ctx", resetGeneration: 0 }]],
    ["agent_run_outward_action_policies", [{ runId: "run-1", orgId: "org-1", executionAttemptId: "attempt-1",
      policy: { version: 1, ...hashes, source: SOURCE } }]],
  ]);
  (globalThis as { __cinatraArtifactReviewGateSeam?: unknown }).__cinatraArtifactReviewGateSeam = {
    listReviews: async (runId: string) => store.reviews.filter((r) => r.runId === runId),
    hasPendingProducedReview: async () => store.outputWaits,
    listReviewsOfRevisions: async (q: { orgId: string; targets: Target[] }) => q.targets.map((t) => ({ ...t,
      reviews: store.reviews.filter((r) => r.orgId === q.orgId && (r.targets ?? []).some((p) => same(p, t))) })),
    releaserMayReadArtifacts: async (q: { orgId: string; userId: string; artifactIds: string[] }) =>
      q.orgId === "org-1" && q.artifactIds.every((id) => store.readable.has(`${q.userId}/${id}`)),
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
const storeReleased = (over: Row = {}) => h.tables.set("agent_run_publish_decisions", [{ ...decision({ status: "released",
  decidedBy: "user-a", decidedAt: new Date("2026-12-25T01:00:00Z"), releaseBasis: "own_review", ...over }),
  surfacedValues: JSON.stringify({ title: "Hello", picture: [PICTURE] }), declaredRows: JSON.stringify(ROWS) }]);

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
  ["no review of this run showed the item", () => { store.reviews = [review(POST, 1)]; }],
  ["only an earlier run approved the item", () => { store.reviews[1] = review(PICTURE, 2, { runId: "run-0" }); }],
  ["this run approved another version of the item", () => {
    store.reviews = [review(POST, 1), review({ ...PICTURE, representationRevisionId: "picture-1" }, 2), review(PICTURE, 0, { runId: "run-0" })];
  }],
  ["the approval belongs to an earlier attempt of the run", () => {
    store.reviews = [review(POST, 1), review(PICTURE, 0, { runGeneration: -1 })];
  }],
  ["the approval of an earlier attempt was restamped to this one", () => {
    store.reviews = [review(POST, 1), review(PICTURE, 0, { runGeneration: -1, reproducedGeneration: 0 })];
  }],
  ["the approval names no attempt", () => { store.reviews[1]!.runGeneration = null; }],
  ["a later version of the item was approved in this run", () => {
    store.reviews.push(review({ ...PICTURE, representationRevisionId: "picture-3" }, 3));
  }],
  ["another version was raised after this one, though it was approved first", () => {
    store.reviews.push(review({ ...PICTURE, representationRevisionId: "picture-3" }, 3, { resolvedAtMicros: decidedAt(1) }));
  }],
  ["a later version of the item was put before a person in this run", () => {
    store.reviews.push(review({ ...PICTURE, representationRevisionId: "picture-3" }, 3, { runGeneration: -1, status: "pending",
      disposition: null, fingerprint: null, resolvedBy: null }));
  }],
  ["another version was reviewed at the same moment, so the order cannot be told", () => {
    store.reviews.push(review({ ...PICTURE, representationRevisionId: "picture-3" }, 2));
  }],
  ["a review of another version has no readable time", () => {
    store.reviews.push(review({ ...PICTURE, representationRevisionId: "picture-1" }, 0, { createdAtMicros: "" }));
  }],
  ["another version was approved after this one, though its review was raised first", () => {
    store.reviews.push(review({ ...PICTURE, representationRevisionId: "picture-1" }, 0, { resolvedAtMicros: decidedAt(9) }));
  }],
  ["another version was approved at the same moment, so the last approval cannot be told", () => {
    store.reviews.push(review({ ...PICTURE, representationRevisionId: "picture-1" }, 0, { resolvedAtMicros: decidedAt(2) }));
  }],
  ["the approval of another version has no readable time", () => {
    store.reviews.push(review({ ...PICTURE, representationRevisionId: "picture-1" }, 0, { resolvedAtMicros: null }));
  }],
  ["the approval of this version has no readable time and another version was approved", () => {
    store.reviews[1]!.resolvedAtMicros = null;
    store.reviews.push(review({ ...PICTURE, representationRevisionId: "picture-1" }, 0));
  }],
  ["a review of the item is open", () => {
    store.reviews.push(review(PICTURE, 3, { runId: "run-9", status: "pending", disposition: null, fingerprint: null, resolvedBy: null }));
  }],
  ["a review of the item was declined", () => { store.reviews.push(review(PICTURE, 3, { runId: "run-9", disposition: "reject" })); }],
  ["the approval was taken back for changes", () => { store.reviews.push(review(PICTURE, 3, { runId: "run-9", disposition: "changes_requested" })); }],
  ["no person decided the approval", () => { store.reviews[1]!.resolvedBy = "system:expiry"; }],
  ["no person decided the run's approval, beside one a person gave in an earlier run", () => {
    store.reviews[1]!.resolvedBy = "system:expiry";
    store.reviews.push(review(PICTURE, 0, { runId: "run-0" }));
  }],
  ["an older version of the item is still open in this run", () => {
    store.reviews.push(review({ ...PICTURE, representationRevisionId: "picture-1" }, 0, { runGeneration: -1, status: "pending",
      disposition: null, fingerprint: null, resolvedBy: null, resolvedAtMicros: null }));
  }],
  ["another item of this attempt was declined", () => { store.reviews[0]!.disposition = "reject"; }],
  ["an output of this attempt still waits for its review", () => { store.outputWaits = true; }],
  ["the approval was recorded for another organization", () => { store.reviews[1]!.orgId = "org-2"; }],
  ["the run's approval was recorded for another organization, beside one of an earlier run in this one", () => {
    store.reviews[1]!.orgId = "org-2";
    store.reviews.push(review(PICTURE, 0, { runId: "run-0" }));
  }],
  ["the person who allows may not read the item", () => { store.readable.clear(); }],
  ["a review of this run cannot say what it showed", () => { store.reviews[0]!.targets = []; }],
];

describe("cinatra#4893: an item approved in the run's own review", () => {
  it("is admitted when a person approved exactly this version in a review of this attempt", async () => {
    expect(await admitted()).toEqual([PICTURE]);
    expect(await admitted({ releaser: CARD_NOT_ANSWERED })).toEqual([PICTURE]);
  });

  it("is admitted after an older version was sent back and this one approved in its place", async () => {
    const old = review({ ...PICTURE, representationRevisionId: "picture-1" }, 1, { disposition: "changes_requested" });
    store.reviews = [review(POST, 1), { ...old, successorGateId: "next" }, review(PICTURE, 2, { id: "next" })];
    expect(await admitted()).toEqual([PICTURE]);
  });

  it("is admitted when an older version was approved too, one microsecond before this one", async () => {
    store.reviews.push(review({ ...PICTURE, representationRevisionId: "picture-1" }, 1));
    expect(await admitted()).toEqual([PICTURE]);
  });

  // A review that approves nothing does not move the last approval, however late it was decided.
  it("is admitted when an older version, raised first, was sent back after this one was approved", async () => {
    const old = review({ ...PICTURE, representationRevisionId: "picture-1" }, 1, { disposition: "changes_requested", resolvedAtMicros: decidedAt(9) });
    store.reviews = [review(POST, 1), { ...old, successorGateId: "next" }, review(PICTURE, 2, { id: "next" })];
    expect(await admitted()).toEqual([PICTURE]);
  });

  it("is admitted when an older version, shown in an earlier attempt, was declined after this one was approved", async () => {
    store.reviews = [review({ ...PICTURE, representationRevisionId: "picture-1" }, 0, { disposition: "reject", resolvedAtMicros: decidedAt(9) }),
      review(POST, 1, { runGeneration: 1 }), review(PICTURE, 2, { runGeneration: 1 })];
    expect(await admitted({ generation: 1 })).toEqual([PICTURE]);
  });

  it.each(NOT_COVERED)("is refused when %s", async (_name, arrange) => {
    arrange();
    expect(await admitted()).toBeNull();
  });

  it("is refused after a restart until this attempt's own review approved it too", async () => {
    // Attempt 1 has a review of its own (the post); the picture was approved in attempt 0 only.
    store.reviews = [review(PICTURE, 1), review(POST, 2, { runGeneration: 1 })];
    expect(await admitted({ generation: 1 })).toBeNull();
    store.reviews.push(review(PICTURE, 3, { runGeneration: 1 }));
    expect(await admitted({ generation: 1 })).toEqual([PICTURE]);
  });

  it("is refused after a restart that has no review yet, and an earlier run's approval still counts there", async () => {
    store.reviews = [review(PICTURE, 1)];
    expect(await admitted({ generation: 1 })).toBeNull();
    store.reviews.push(review(PICTURE, 0, { runId: "run-0" }));
    expect(await admitted({ generation: 1 })).toEqual([PICTURE]);
  });
});

describe("cinatra#4893: the card, Allow and the outward call give the same answer", () => {
  const card = () => readPublishDecisionIslandSubject({ runId: "run-1", decisionId: "d1", input: "picture",
    who: { actor: { actorType: "human" as const, source: "ui" as const, userId: "user-a" } } });

  it("draws the item, releases it on the run's own review and sends it once", async () => {
    expect((await card())?.targets).toEqual([PICTURE]);
    expect(await allow()).toEqual({ ok: true, resumed: true });
    expect(await call()).toBe("sent");
    expect(h.tables.get("artifact_review_action_consumptions")).toHaveLength(1);
    expect(await call()).toBe("action_person_decision_already_consumed");
  });

  it("answers a call per item the same way, and only under a release on the run's own review", async () => {
    storeReleased();
    expect(await call(PICTURE, { perItem: true })).toBe("sent");
    h.tables.delete("artifact_review_action_consumptions");
    // An older release that recorded no basis keeps the answer it had.
    storeReleased({ releaseBasis: null });
    expect(await call(PICTURE, { perItem: true })).toBe("action_bound_item_not_drawn");
    // Also when the host reads the text from the item's revision: that road is for a run with no review of its own.
    expect(await call(PICTURE, { perItem: true, contentFromRevision: true })).toBe("action_bound_item_not_drawn");
    expect(await call()).toBe("action_bound_item_not_drawn");
    store.reviews = [review(PICTURE, 0, { runId: "run-0" })];
    expect(await call(PICTURE, { perItem: true, contentFromRevision: true })).toBe("sent");
    h.tables.delete("artifact_review_action_consumptions");
    storeReleased();
    store.reviews = [review(POST, 1), review(PICTURE, 0, { runId: "run-0" })];
    expect(await call(PICTURE, { perItem: true })).toBe("action_bound_item_not_drawn");
  });

  it("sends no other version and no other item than the card showed", async () => {
    expect(await allow()).toMatchObject({ ok: true });
    expect(await call({ ...PICTURE, representationRevisionId: "picture-1" })).toBe("action_subject_not_released");
    expect(await call(POST)).toBe("action_subject_not_released");
  });

  it("refuses an item no review of this run showed at the card, at Allow and with the present answer", async () => {
    store.reviews = [review(POST, 1)];
    expect(await card()).toBeNull();
    expect(await allow()).toMatchObject({ ok: false, code: PUBLISH_DECISION_ITEMS_NOT_SHOWN });
    expect(h.tables.get("agent_run_publish_decisions")).toBeUndefined();
    expect(await publishRowItemsShown({ run: { id: "run-1", orgId: "org-1" }, declared: ROWS, input: "picture",
      decision: { orgId: "org-1", surfacedValues: { picture: [PICTURE] } }, elsewhere: () => admitted() }))
      .toEqual({ shown: false, reason: "revisions_not_made_by_run" });
  });

  it("lets a step without a model send no text the card did not draw beside an item the run did not make", async () => {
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
    storeReleased();
    const [stored] = h.tables.get("agent_run_publish_decisions")!;
    stored!.surfacedValues = JSON.stringify({ title: "Hello", picture: [PICTURE], body: "not on the card" });
    const read = () => readReviewedStepArguments({ orgId: "org-1", runId: "run-1", authority: { orgId: "org-1" },
      proof: { ...bound, stepId: "publish", executionAttemptId: "attempt-1" }, toolName: "example_write_with_file",
      publishDecisionId: "d1", sent: { body: "not on the card" } } as unknown as Parameters<typeof readReviewedStepArguments>[0])
      .catch((e: unknown) => (e as { code?: unknown }).code);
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

  it("still sends an item the run made, whatever the reviews say", async () => {
    storeReleased();
    store.reviews = [review(POST, 1)];
    h.made = [{ id: PICTURE.representationRevisionId, artifactId: PICTURE.artifactId }];
    expect(await call()).toBe("sent");
  });
});

describe("cinatra#5649 stays: a run with no review of its own", () => {
  it("shows an item approved in an earlier run, and serves no call whose text the host did not read from it", async () => {
    store.reviews = [review(PICTURE, 0, { runId: "run-0" })];
    expect(await admitted()).toEqual([PICTURE]);
    storeReleased({ releaseBasis: "earlier_reviews" });
    expect(await call()).toBe("action_release_on_earlier_reviews");
    store.reviews = [];
    expect(await admitted()).toBeNull();
  });
});
