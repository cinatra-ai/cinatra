/**
 * cinatra#5649: the outward call under a card released on items a person approved in an earlier run.
 *
 * The release stores the rule of the review fence it passed on (`release_basis`). A decision released on earlier
 * reviews serves only the per-item calls whose text the host reads from the item's pinned revision
 * (`contentFromRevision`), each item once; every other call under it is refused, whatever reviews the run has or gains
 * after the release, whoever made the items and whatever rows the decision kept. A decision released on the run's own
 * review, or before the basis was recorded (null), is served as before. The guarded transaction is an in-memory
 * stand-in that keeps the rows of each table; the graph is the repository's synthetic agent fixture with a made-up
 * bound tool on its publishing step. The review seam is a stand-in too. Made-up fixtures only: no extension is read.
 */
// red-first-expect: expected null to be 'action_bound_item_not_drawn'
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { getTableName } from "drizzle-orm";

import {
  agentRunOutwardActionPolicies,
  agentRunPublishDecisions,
  agentRuns,
  artifactReviewActionConsumptions,
} from "../schema";

type Row = Record<string, unknown>;
const h = vi.hoisted(() => ({
  tables: new Map<unknown, Record<string, unknown>[]>(),
  /** The revision rows (`representation`) the run-made proof reads: the ids of the revisions this run made. */
  made: [] as Array<{ id: string; artifactId: string }>,
  current: [] as Array<{ currentId: string; artifactId: string }>,
  unavailable: false,
}));

/** The in-memory reader and writer: the guarded transaction, and the reader the later-step item list is handed. */
function makeTx() {
  const isRevisionTable = (table: unknown) => {
    try { return getTableName(table as Parameters<typeof getTableName>[0]) === "representation"; } catch { return false; }
  };
  return {
    // The artifact locks of the consumption.
    execute: async () => ({ rows: [] }),
    select: (columns?: Record<string, unknown>) => ({
      from: (table: unknown) => {
        const chain = {
          where: () => chain,
          orderBy: () => chain,
          limit: () => chain,
          for: () => chain,
          then: (resolve: (v: unknown) => unknown) => {
            if (isRevisionTable(table) && columns?.currentId) {
              if (h.unavailable) throw Error("revision read unavailable");
              return resolve(h.current);
            }
            if (isRevisionTable(table)) return resolve(h.made.map((r) => ({ ...r })));
            const rows = (h.tables.get(table) ?? []).map((r) => ({ ...r }));
            return resolve(columns ? rows.map((r) => Object.fromEntries(Object.keys(columns).map((k) => [k, r[k]]))) : rows);
          },
        };
        return chain;
      },
    }),
    insert: (table: unknown) => ({
      values: (value: Row) => ({
        onConflictDoNothing: () => ({
          returning: async () => {
            const rows = h.tables.get(table) ?? [];
            h.tables.set(table, rows);
            if (rows.some((r) => r.gateId === value.gateId)) return [];
            rows.push({ ...value, consumedAt: new Date() });
            return [{ gateId: value.gateId }];
          },
        }),
      }),
    }),
  };
}
vi.mock("../db", () => ({ db: { transaction: () => { throw Error("must use the guarded seam"); } } }));
vi.mock("../org-write-run-seam", () => ({
  guardedRunWrite: async (_authority: unknown, _opts: unknown, body: (tx: object) => Promise<unknown>) => body(makeTx()),
}));

// The run's own reviews and the reviews of the items, as the boot-bound gate seam answers them.
const PERSON = "f".repeat(64);
/** A review of the run's own, in its current attempt, that a person approved. */
const OWN_REVIEW: Row = { id: "own-review", status: "resolved", disposition: "approve", runGeneration: 0, fingerprint: PERSON,
  resolvedBy: "user-reviewer" };
type ItemReview = { runId: string; orgId: string; artifactId: string; representationRevisionId: string; status: string;
  disposition: string | null; fingerprint: string | null; resolvedBy: string | null };
const seam = { own: [] as Row[], items: [] as ItemReview[], readable: new Set<string>(), fails: false };
function bindSeam() {
  (globalThis as { __cinatraArtifactReviewGateSeam?: unknown }).__cinatraArtifactReviewGateSeam = {
    listReviews: async () => { if (seam.fails) throw new Error("review store down"); return seam.own; },
    hasPendingProducedReview: async () => false,
    listReviewsOfRevisions: async (q: { orgId: string; targets: Array<{ artifactId: string; representationRevisionId: string }> }) =>
      q.targets.map((t) => ({ ...t, reviews: seam.items.filter((r) => r.orgId === q.orgId &&
        r.artifactId === t.artifactId && r.representationRevisionId === t.representationRevisionId) })),
    releaserMayReadArtifacts: async (q: { orgId: string; userId: string; artifactIds: string[] }) =>
      q.orgId === "org-1" && q.artifactIds.every((id) => seam.readable.has(`${q.userId}/${id}`)),
  };
}

const loadModule = () => import("../run-action-decision-consumption");

const SEND_STEP = "call_llm_bridge";
const BOUND_TOOL = "example_bound_send";
const GRAPH = JSON.parse(readFileSync(new URL("./fixtures/synthetic-gemini-agent.json", import.meta.url), "utf8")) as {
  $referenced_components: Record<string, Record<string, unknown>>;
};
const graph = structuredClone(GRAPH);
graph.$referenced_components[SEND_STEP]!.metadata = { cinatra: { tools: [BOUND_TOOL], publishes: true } };
const source = JSON.stringify(graph);
const sha = createHash("sha256").update(source).digest("hex");
const policy = { version: 1, contextId: "ctx", sourceSha256: sha, executedSourceSha256: sha, declarationSourceSha256: sha, source };
const proof = { contextId: "ctx", stepId: SEND_STEP, executionAttemptId: "attempt-1",
  sourceSha256: sha, executedSourceSha256: sha, declarationSourceSha256: sha };
const action = { toolName: BOUND_TOOL, packageName: "@example/send-connector", version: "1.0.0",
  installId: "install-1", digest: "d".repeat(64) };

const ITEM1 = { artifactId: "item-1", representationRevisionId: "rev-1" };
const ITEM2 = { artifactId: "item-2", representationRevisionId: "rev-2" };
const MADE = [{ id: "rev-1", artifactId: "item-1" }, { id: "rev-2", artifactId: "item-2" }];
const ROWS = [
  { label: "Heading", input: "title" },
  { kind: "list", label: "People", input: "people", columns: [{ label: "Address", field: "address" }] },
  { kind: "artifacts", label: "Items", input: "items" },
];
const SURFACED = { title: "A plain heading", people: [{ address: "first@example.test", item: "item-1" },
  { address: "second@example.test", item: "item-2" }], items: [ITEM1, ITEM2] };
const FROM_ROW = { heading: { input: "title" }, target: { input: "people", field: "address", key: "item" } };
/** A decision released on earlier reviews, as Allow stores it. */
const decision: Row = { id: "decision-1", orgId: "org-1", runId: "run-1", nodeId: SEND_STEP, gateTaskId: "gate-task-1",
  status: "released", decidedBy: "user-7", decidedAt: new Date("2026-12-10T10:00:00Z"),
  createdAt: new Date("2026-12-10T09:00:00Z"), runGeneration: 0, surfacedValues: JSON.stringify(SURFACED),
  declaredRows: JSON.stringify(ROWS), a2aContextId: "ctx", decisionNote: null, expiresAt: new Date("2026-12-11T09:00:00Z"),
  releaseBasis: "earlier_reviews" };
const approve = (t: { artifactId: string; representationRevisionId: string }, over: Partial<ItemReview> = {}): ItemReview => ({
  runId: "run-0", orgId: "org-1", ...t, status: "resolved", disposition: "approve", fingerprint: PERSON, resolvedBy: "user-reviewer", ...over });

const send = (over: Record<string, unknown> = {}) => ({ orgId: "org-1", runId: "run-1", authority: { orgId: "org-1" },
  proof, action, publishDecisionId: "decision-1", subject: ITEM2, perItem: true, contentFromRevision: true, ...over });
/** A call whose arguments the host did not fill from the pinned revision: the model wrote them. */
const unbound = (over: Record<string, unknown> = {}) => send({ perItem: undefined, contentFromRevision: undefined, ...over });
async function codeOf(input: unknown): Promise<unknown> {
  const { consumeRunActionDecision } = await loadModule();
  return consumeRunActionDecision(input as Parameters<typeof consumeRunActionDecision>[0])
    .then(() => null, (e: unknown) => (e as { code?: unknown }).code);
}
const readInput = () => ({ orgId: "org-1", runId: "run-1", authority: { orgId: "org-1" }, proof, toolName: BOUND_TOOL,
  publishDecisionId: "decision-1", subject: ITEM2, fromRow: FROM_ROW });
async function readBound(options?: { contentFromRevision?: boolean }): Promise<unknown> {
  const { readBoundRunActionValues } = await loadModule();
  return (readBoundRunActionValues as (i: unknown, o?: unknown) => Promise<unknown>)(readInput(), options)
    .then((v) => ({ ...(v as object) }), (e: unknown) => (e as { code?: unknown }).code);
}
const consumptions = () => h.tables.get(artifactReviewActionConsumptions) ?? [];
const storeDecision = (over: Row) => h.tables.set(agentRunPublishDecisions, [{ ...decision, ...over }]);

beforeEach(() => {
  h.tables = new Map<unknown, Row[]>([
    [agentRuns, [{ id: "run-1", orgId: "org-1", status: "running", executionAttemptId: "attempt-1", a2aContextId: "ctx", resetGeneration: 0 }]],
    [agentRunOutwardActionPolicies, [{ runId: "run-1", orgId: "org-1", executionAttemptId: "attempt-1", policy }]],
    [agentRunPublishDecisions, [{ ...decision }]],
    [artifactReviewActionConsumptions, []],
  ]);
  // This run made none of the items; a person approved each in an earlier run of the organization.
  h.made = [];
  h.current = [ITEM1, ITEM2].map(t => ({ currentId: t.representationRevisionId, artifactId: t.artifactId }));
  h.unavailable = false;
  seam.own = [];
  seam.fails = false;
  seam.items = [approve(ITEM1), approve(ITEM2)];
  seam.readable = new Set(["user-7/item-1", "user-7/item-2"]);
  bindSeam();
});

describe("cinatra#5649 — the call under a card released on earlier reviews", () => {
  // Pins the shared current revision check at fill and consumption, scoped to the called item.
  it("refuses a replaced list item after fill and still sends its sibling", async () => {
    expect(await readBound({ contentFromRevision: true })).toMatchObject({ heading: "A plain heading" });
    h.current = h.current.slice(0, 1);
    expect(await codeOf(send())).toBe("action_bound_item_not_drawn");
    expect(await readBound({ contentFromRevision: true })).toBe("action_bound_item_not_drawn");
    expect(consumptions()).toHaveLength(0);
    expect(await codeOf(send({ subject: ITEM1 }))).toBeNull();
  });

  // Pins the revision read error branch under an earlier approval.
  it("consumes nothing when current revisions cannot be read", async () => {
    h.unavailable = true;
    expect(await codeOf(send())).toBe("action_bound_item_not_drawn");
    expect(consumptions()).toHaveLength(0);
  });

  it("sends each item once when its text is read from the item's pinned revision", async () => {
    expect(await codeOf(send({ subject: ITEM1 }))).toBeNull();
    expect(await codeOf(send())).toBeNull();
    expect(await codeOf(send())).toBe("action_bound_item_already_consumed");
    expect(consumptions()).toHaveLength(2);
  });

  it("fills a call whose text is read from the pinned revision, and no other", async () => {
    expect(await readBound({ contentFromRevision: true })).toEqual({ heading: "A plain heading", target: "second@example.test" });
    expect(await readBound()).toBe("action_bound_item_not_drawn");
  });

  it("refuses every call whose content is not read from the pinned revision", async () => {
    expect(await codeOf(send({ contentFromRevision: undefined }))).toBe("action_bound_item_not_drawn");
    expect(await codeOf(unbound())).toBe("action_release_on_earlier_reviews");
    expect(await codeOf(unbound({ subject: undefined }))).toBe("action_release_on_earlier_reviews");
    expect(consumptions()).toEqual([]);
  });

  it("refuses an item not on the card, another revision, a review declined since, another organization's review and a releaser who cannot read", async () => {
    expect(await codeOf(send({ subject: { artifactId: "item-9", representationRevisionId: "rev-2" } })))
      .toBe("action_subject_not_released");
    expect(await codeOf(send({ subject: { artifactId: "item-2", representationRevisionId: "rev-9" } })))
      .toBe("action_subject_not_released");
    seam.items.push(approve(ITEM2, { disposition: "reject" }));
    expect(await codeOf(send())).toBe("action_bound_item_not_drawn");
    seam.items = [approve(ITEM1), approve(ITEM2, { orgId: "org-2" })];
    expect(await codeOf(send())).toBe("action_bound_item_not_drawn");
    seam.items = [approve(ITEM1), approve(ITEM2)];
    seam.readable.delete("user-7/item-1");
    expect(await codeOf(send())).toBe("action_bound_item_not_drawn");
    expect(consumptions()).toEqual([]);
  });

  it("sequence A: a review the run gains after the release lets no unbound call send text", async () => {
    seam.own = [OWN_REVIEW];
    expect(await codeOf(unbound())).toBe("action_release_on_earlier_reviews");
    expect(await codeOf(unbound({ subject: undefined }))).toBe("action_release_on_earlier_reviews");
    expect(await codeOf(send())).toBe("action_bound_item_not_drawn");
    expect(consumptions()).toEqual([]);
  });

  it("sequences A2 and A3: items this run made (an earlier attempt's, approved there) gain no unbound call, whatever review follows", async () => {
    // Released on earlier reviews; afterwards the attempt gains an approved review of its own, or an earlier attempt's
    // review is restamped to this attempt by writing the same bytes again.
    h.made = MADE;
    for (const own of [[], [OWN_REVIEW], [{ ...OWN_REVIEW, runGeneration: -1, reproducedGeneration: 0 }]]) {
      seam.own = own;
      expect(await codeOf(unbound())).toBe("action_release_on_earlier_reviews");
      expect(await codeOf(unbound({ subject: undefined }))).toBe("action_release_on_earlier_reviews");
    }
    expect(consumptions()).toEqual([]);
    // The call that sends the pinned text of a run-made item is served.
    seam.own = [];
    expect(await codeOf(send({ subject: ITEM1 }))).toBeNull();
  });

  it("refuses an unbound call whatever rows the decision kept", async () => {
    storeDecision({ declaredRows: null });
    expect(await codeOf(unbound({ subject: undefined }))).toBe("action_release_on_earlier_reviews");
    storeDecision({ declaredRows: JSON.stringify([{ label: "Heading", input: "title" }]) });
    expect(await codeOf(unbound({ subject: undefined }))).toBe("action_release_on_earlier_reviews");
  });

  it("refuses a mixed card: an item this run made and did not have reviewed beside an item approved elsewhere", async () => {
    h.made = [{ id: "rev-1", artifactId: "item-1" }];
    seam.items = [approve(ITEM2)];
    expect(await codeOf(send())).toBe("action_bound_item_not_drawn");
    expect(await codeOf(unbound())).toBe("action_release_on_earlier_reviews");
    expect(consumptions()).toEqual([]);
  });

  it("refuses the pinned-text call when the review store cannot be read", async () => {
    seam.fails = true;
    expect(await codeOf(send())).toBe("action_bound_item_not_drawn");
    expect(consumptions()).toEqual([]);
  });
});

describe("cinatra#5649 — a decision released on the run's own review, or before the basis was recorded", () => {
  it.each([
    { releaseBasis: null, own: false, reason: "null basis with only an earlier run's approval" },
    { releaseBasis: null, own: true, reason: "null basis despite a current own approval" },
    { releaseBasis: "own_review", own: false, reason: "own_review with only an earlier run's approval left" },
  ])("refuses a named call, per-item call and fill without revision text for $reason", async ({ releaseBasis, own }) => {
    storeDecision({ releaseBasis });
    if (own) {
      seam.own = [{ ...OWN_REVIEW, orgId: "org-1", targets: [ITEM1, ITEM2] }];
      seam.items.push(...[ITEM1, ITEM2].map((item) => approve(item, { runId: "run-1" })));
    }
    expect(await codeOf(unbound())).toBe("action_bound_item_not_drawn");
    expect(await codeOf(send({ contentFromRevision: false }))).toBe("action_bound_item_not_drawn");
    expect(await readBound()).toBe("action_bound_item_not_drawn");
    expect(consumptions()).toEqual([]);
  });

  it("fills and serves a per-item call without revision text on own_review and current approval", async () => {
    storeDecision({ releaseBasis: "own_review" });
    seam.own = [{ ...OWN_REVIEW, orgId: "org-1", targets: [ITEM1, ITEM2] }];
    seam.items = [ITEM1, ITEM2].map((item) => approve(item, { runId: "run-1" }));
    expect(await readBound()).toEqual({ heading: "A plain heading", target: "second@example.test" });
    expect(await codeOf(send({ contentFromRevision: false }))).toBeNull();
  });

  it("serves every call as before when the run made the items", async () => {
    seam.own = [OWN_REVIEW];
    h.made = MADE;
    for (const releaseBasis of ["own_review", null]) {
      storeDecision({ releaseBasis });
      h.tables.set(artifactReviewActionConsumptions, []);
      expect(await codeOf(send({ subject: ITEM1, contentFromRevision: undefined }))).toBeNull();
      expect(await codeOf(unbound({ subject: undefined, perItem: undefined }))).toBe("action_person_decision_already_consumed");
      h.tables.set(artifactReviewActionConsumptions, []);
      expect(await codeOf(unbound())).toBeNull();
    }
  });

  it("refuses a stored basis this code does not know", async () => {
    storeDecision({ releaseBasis: "someone_said_so" });
    expect(await codeOf(unbound())).toBe("action_person_decision_invalid");
  });
});

describe("cinatra#5649 — the items a later flow step reads of a card released on earlier reviews", () => {
  const itemsUsed = async () => {
    const { readRunDecisionItemsUsed } = await loadModule();
    return readRunDecisionItemsUsed({ orgId: "org-1", runId: "run-1", stepId: SEND_STEP },
      makeTx() as unknown as Parameters<typeof readRunDecisionItemsUsed>[1]);
  };

  it("lists the items a person approved in an earlier run, and none that are not approved", async () => {
    expect((await itemsUsed()).items.map((i) => i.artifactId)).toEqual(["item-1", "item-2"]);
    seam.items = [approve(ITEM1)];
    expect((await itemsUsed()).items).toEqual([]);
    seam.items = [approve(ITEM1), approve(ITEM2)];
    seam.own = [OWN_REVIEW];
    expect((await itemsUsed()).items).toEqual([]);
  });
});
