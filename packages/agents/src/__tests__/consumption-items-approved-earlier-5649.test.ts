/**
 * cinatra#5649: the outward call under a card whose items a person approved in an earlier run.
 *
 * A run with NO review of its own whose released card names items this run did not make, each approved by a person
 * in an earlier run of its organization. Only a per-item call whose text the host reads from the item's pinned
 * revision (`contentFromRevision`) may act on them, each item once; every other call under that card is refused. A
 * run with a review of its own behaves as before. The guarded transaction is an in-memory stand-in that keeps the rows
 * of each table; the graph is the repository's synthetic agent fixture with a made-up bound tool on its publishing
 * step. The review seam is a stand-in too. Made-up fixtures only: no extension is read.
 */
// A call that is not a per-item call whose text the host reads from the pinned revision is served only under the
// card's own-review rule, asked in full at the call: whatever review the run gains after the release, whatever rows the
// decision kept, whoever made the items.
// red-first-expect: expected null to be 'action_release_not_on_own_review'
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { getTableName } from "drizzle-orm";

import {
  agentRunOutwardActionPolicies,
  agentRunPublishDecisions,
  agentRuns,
  agentTemplates,
  artifactReviewActionConsumptions,
} from "../schema";

type Row = Record<string, unknown>;
const h = vi.hoisted(() => ({
  tables: new Map<unknown, Record<string, unknown>[]>(),
  /** The revision rows (`representation`) the run-made proof reads: the ids of the revisions this run made. */
  made: [] as Array<{ id: string; artifactId: string }>,
}));

vi.mock("../db", () => ({ db: { transaction: () => { throw Error("must use the guarded seam"); } } }));
/** The in-memory reader and writer: the guarded transaction, and the reader the later-step item list is handed. */
function makeTx() {
  const isRevisionTable = (table: unknown) => {
    try { return getTableName(table as Parameters<typeof getTableName>[0]) === "representation"; } catch { return false; }
  };
  return {
      select: (columns?: Record<string, unknown>) => ({
        from: (table: unknown) => {
          const chain = {
            where: () => chain,
            orderBy: () => chain,
            limit: () => chain,
            for: () => chain,
            then: (resolve: (v: unknown) => unknown) => {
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
vi.mock("../org-write-run-seam", () => ({
  guardedRunWrite: async (_authority: unknown, _opts: unknown, body: (tx: object) => Promise<unknown>) => body(makeTx()),
}));

// The run's own reviews and the reviews of the items, as the boot-bound gate seam answers them.
const PERSON = "f".repeat(64);
/** A review of the run's own, in its current attempt, that a person approved before the card was released (10:00). */
const OWN_REVIEW: Row = { id: "own-review", status: "resolved", disposition: "approve", runGeneration: 0, fingerprint: PERSON,
  resolvedBy: "user-reviewer", resolvedAt: new Date("2026-12-10T08:00:00Z") };
/** The same review, approved only after the card was released. */
const LATER_REVIEW: Row = { ...OWN_REVIEW, id: "later-review", resolvedAt: new Date("2026-12-10T11:00:00Z") };
type ItemReview = { orgId: string; artifactId: string; representationRevisionId: string; status: string;
  disposition: string | null; fingerprint: string | null; resolvedBy: string | null };
const seam = { own: [] as Row[], items: [] as ItemReview[], readable: new Set<string>(), pending: false, fails: false };
function bindSeam() {
  (globalThis as { __cinatraArtifactReviewGateSeam?: unknown }).__cinatraArtifactReviewGateSeam = {
    listReviews: async () => { if (seam.fails) throw new Error("review store down"); return seam.own; },
    hasPendingProducedReview: async () => seam.pending,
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
const ROWS = [
  { label: "Heading", input: "title" },
  { kind: "list", label: "People", input: "people", columns: [{ label: "Address", field: "address" }] },
  { kind: "artifacts", label: "Items", input: "items" },
];
const SURFACED = { title: "A plain heading", people: [{ address: "first@example.test", item: "item-1" },
  { address: "second@example.test", item: "item-2" }], items: [ITEM1, ITEM2] };
const FROM_ROW = { heading: { input: "title" }, target: { input: "people", field: "address", key: "item" } };
const decision: Row = { id: "decision-1", orgId: "org-1", runId: "run-1", nodeId: SEND_STEP, gateTaskId: "gate-task-1",
  status: "released", decidedBy: "user-7", decidedAt: new Date("2026-12-10T10:00:00Z"),
  createdAt: new Date("2026-12-10T09:00:00Z"), runGeneration: 0, surfacedValues: JSON.stringify(SURFACED),
  declaredRows: JSON.stringify(ROWS), a2aContextId: "ctx", decisionNote: null, expiresAt: new Date("2026-12-11T09:00:00Z") };
const approve = (t: { artifactId: string; representationRevisionId: string }, over: Partial<ItemReview> = {}): ItemReview => ({
  orgId: "org-1", ...t, status: "resolved", disposition: "approve", fingerprint: PERSON, resolvedBy: "user-reviewer", ...over });

const send = (over: Record<string, unknown> = {}) => ({ orgId: "org-1", runId: "run-1", authority: { orgId: "org-1" },
  proof, action, publishDecisionId: "decision-1", subject: ITEM2, perItem: true, contentFromRevision: true, ...over });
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

beforeEach(() => {
  h.tables = new Map<unknown, Row[]>([
    [agentRuns, [{ id: "run-1", orgId: "org-1", status: "running", executionAttemptId: "attempt-1", a2aContextId: "ctx",
      resetGeneration: 0, templateId: "tmpl-1" }]],
    [agentRunOutwardActionPolicies, [{ runId: "run-1", orgId: "org-1", executionAttemptId: "attempt-1", policy }]],
    [agentRunPublishDecisions, [{ ...decision }]],
    [artifactReviewActionConsumptions, []],
    // The template's current card rows, as a card that kept no rows was drawn.
    [agentTemplates, [{ id: "tmpl-1", publishRows: JSON.stringify({ [SEND_STEP]: ROWS }) }]],
  ]);
  // This run made none of the items; a person approved each in an earlier run of the organization.
  h.made = [];
  seam.own = [];
  seam.pending = false;
  seam.fails = false;
  seam.items = [approve(ITEM1), approve(ITEM2)];
  seam.readable = new Set(["user-7/item-1", "user-7/item-2"]);
  bindSeam();
});

describe("cinatra#5649 — the call under a card whose items a person approved in an earlier run", () => {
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
    expect(await codeOf(send({ perItem: undefined, contentFromRevision: undefined }))).toBe("action_release_not_on_own_review");
    expect(await codeOf(send({ perItem: undefined, contentFromRevision: undefined, subject: undefined })))
      .toBe("action_release_not_on_own_review");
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

  it("never counts items reviewed elsewhere for a run with a review of its own, for any call", async () => {
    seam.own = [OWN_REVIEW];
    expect(await codeOf(send())).toBe("action_bound_item_not_drawn");
    expect(await codeOf(send({ perItem: undefined, contentFromRevision: undefined }))).toBe("action_items_not_made_by_run");
    expect(consumptions()).toEqual([]);
  });

  it("a review the run gains after the release lets no unbound call send text for an item approved elsewhere", async () => {
    // Released on earlier reviews: no review of its own. Then the run makes an artifact and a person approves it.
    expect(await codeOf(send({ perItem: undefined, contentFromRevision: undefined }))).toBe("action_release_not_on_own_review");
    seam.own = [LATER_REVIEW];
    expect(await codeOf(send({ perItem: undefined, contentFromRevision: undefined }))).toBe("action_release_not_on_own_review");
    expect(await codeOf(send({ perItem: undefined, contentFromRevision: undefined, subject: undefined })))
      .toBe("action_release_not_on_own_review");
    expect(await codeOf(send({ contentFromRevision: undefined }))).toBe("action_bound_item_not_drawn");
    expect(consumptions()).toEqual([]);
  });

  it("refuses an unbound call under a decision that kept no rows when it surfaced items approved elsewhere, with or without a later review of its own", async () => {
    h.tables.set(agentRunPublishDecisions, [{ ...decision, declaredRows: null }]);
    const unbound = send({ perItem: undefined, contentFromRevision: undefined, subject: undefined });
    expect(await codeOf(unbound)).toBe("action_release_not_on_own_review");
    seam.own = [OWN_REVIEW];
    expect(await codeOf(unbound)).toBe("action_items_not_made_by_run");
    expect(consumptions()).toEqual([]);
    // A decision that kept no rows and surfaced only items this run made is served as before for a run with its own review.
    h.made = [{ id: "rev-1", artifactId: "item-1" }, { id: "rev-2", artifactId: "item-2" }];
    expect(await codeOf(unbound)).toBeNull();
  });

  it("a card released on an earlier attempt's review of the run's own items serves only calls that send the pinned text", async () => {
    // The run made both items in an earlier attempt, whose reviews a person approved; this attempt has no review.
    h.tables.set(agentRuns, [{ ...h.tables.get(agentRuns)![0]!, resetGeneration: 1 }]);
    h.tables.set(agentRunPublishDecisions, [{ ...decision, runGeneration: 1 }]);
    h.made = [{ id: "rev-1", artifactId: "item-1" }, { id: "rev-2", artifactId: "item-2" }];
    seam.own = [{ ...OWN_REVIEW, runGeneration: 0 }];
    expect(await codeOf(send({ perItem: undefined, contentFromRevision: undefined }))).toBe("action_release_not_on_own_review");
    expect(await codeOf(send({ subject: ITEM1 }))).toBeNull();
    expect(consumptions()).toHaveLength(1);
  });

  // The earlier-attempt card of the run's own items, in both orders of the attempt's own review and the release.
  const earlierAttemptItems = () => {
    h.tables.set(agentRuns, [{ ...h.tables.get(agentRuns)![0]!, resetGeneration: 1 }]);
    h.tables.set(agentRunPublishDecisions, [{ ...decision, runGeneration: 1 }]);
    h.made = [{ id: "rev-1", artifactId: "item-1" }, { id: "rev-2", artifactId: "item-2" }];
  };
  it("refuses an unbound call when the attempt's own review was approved only after the card was released", async () => {
    earlierAttemptItems();
    seam.own = [{ ...LATER_REVIEW, runGeneration: 1 }];
    expect(await codeOf(send({ perItem: undefined, contentFromRevision: undefined }))).toBe("action_release_not_on_own_review");
    expect(await codeOf(send({ perItem: undefined, contentFromRevision: undefined, subject: undefined })))
      .toBe("action_release_not_on_own_review");
    expect(consumptions()).toEqual([]);
  });

  it("serves an unbound call as before when the attempt's own review was approved before the card was released", async () => {
    earlierAttemptItems();
    seam.own = [{ ...OWN_REVIEW, runGeneration: 1 }];
    expect(await codeOf(send({ perItem: undefined, contentFromRevision: undefined }))).toBeNull();
  });

  it("refuses an unbound call when the review was approved at the very time of the release, or names no time", async () => {
    earlierAttemptItems();
    seam.own = [{ ...OWN_REVIEW, runGeneration: 1, resolvedAt: new Date("2026-12-10T10:00:00Z") }];
    expect(await codeOf(send({ perItem: undefined, contentFromRevision: undefined }))).toBe("action_release_not_on_own_review");
    seam.own = [{ ...OWN_REVIEW, runGeneration: 1, resolvedAt: null }];
    expect(await codeOf(send({ perItem: undefined, contentFromRevision: undefined }))).toBe("action_release_not_on_own_review");
  });

  it("serves a run released on its own review whose output still waits, as on main: the call-site check reads that", async () => {
    seam.own = [OWN_REVIEW];
    seam.pending = true;
    h.made = [{ id: "rev-1", artifactId: "item-1" }, { id: "rev-2", artifactId: "item-2" }];
    expect(await codeOf(send({ perItem: undefined, contentFromRevision: undefined }))).toBeNull();
  });

  it("refuses an unbound call when the run's reviews cannot be read", async () => {
    seam.own = [OWN_REVIEW];
    seam.fails = true;
    h.made = [{ id: "rev-1", artifactId: "item-1" }, { id: "rev-2", artifactId: "item-2" }];
    expect(await codeOf(send({ perItem: undefined, contentFromRevision: undefined }))).toBe("action_release_not_on_own_review");
    expect(consumptions()).toEqual([]);
  });

  it("reads a decision that kept no rows through the template's rows: a list under another key is no item of the card", async () => {
    seam.own = [OWN_REVIEW];
    h.made = [{ id: "rev-1", artifactId: "item-1" }, { id: "rev-2", artifactId: "item-2" }];
    h.tables.set(agentRunPublishDecisions, [{ ...decision, declaredRows: null,
      surfacedValues: JSON.stringify({ ...SURFACED, related: [{ artifactId: "other-9", representationRevisionId: "rev-9" }] }) }]);
    const unbound = send({ perItem: undefined, contentFromRevision: undefined, subject: undefined });
    expect(await codeOf(unbound)).toBeNull();
    h.tables.set(artifactReviewActionConsumptions, []);
    h.tables.set(agentTemplates, []);
    expect(await codeOf(unbound)).toBe("action_release_not_on_own_review");
  });

  it("refuses a mixed card: an item this run made and did not have reviewed beside an item approved elsewhere", async () => {
    h.made = [{ id: "rev-1", artifactId: "item-1" }];
    seam.items = [approve(ITEM2)];
    expect(await codeOf(send())).toBe("action_bound_item_not_drawn");
    expect(await codeOf(send({ perItem: undefined, contentFromRevision: undefined }))).toBe("action_release_not_on_own_review");
    expect(consumptions()).toEqual([]);
  });

  it("a run with a review of its own whose items it made all of is served by every call, as before", async () => {
    seam.own = [OWN_REVIEW];
    h.made = [{ id: "rev-1", artifactId: "item-1" }, { id: "rev-2", artifactId: "item-2" }];
    expect(await codeOf(send({ subject: ITEM1, contentFromRevision: undefined }))).toBeNull();
    expect(await codeOf(send({ contentFromRevision: undefined }))).toBeNull();
    expect(consumptions()).toHaveLength(2);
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
