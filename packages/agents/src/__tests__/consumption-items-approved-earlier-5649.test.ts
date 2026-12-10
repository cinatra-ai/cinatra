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
// red-first-expect: expected 'action_bound_item_not_drawn' to be null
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
}));

vi.mock("../db", () => ({ db: { transaction: () => { throw Error("must use the guarded seam"); } } }));
vi.mock("../org-write-run-seam", () => ({
  guardedRunWrite: async (_authority: unknown, _opts: unknown, body: (tx: object) => Promise<unknown>) => {
    const isRevisionTable = (table: unknown) => {
      try { return getTableName(table as Parameters<typeof getTableName>[0]) === "representation"; } catch { return false; }
    };
    const tx = {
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
              return resolve(columns ? rows.map((r) => ({ gateId: r.gateId })) : rows);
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
    return body(tx);
  },
}));

// The run's own reviews and the reviews of the items, as the boot-bound gate seam answers them.
const PERSON = "f".repeat(64);
type ItemReview = { orgId: string; artifactId: string; representationRevisionId: string; status: string;
  disposition: string | null; fingerprint: string | null; resolvedBy: string | null };
const seam = { own: [] as Row[], items: [] as ItemReview[], readable: new Set<string>() };
function bindSeam() {
  (globalThis as { __cinatraArtifactReviewGateSeam?: unknown }).__cinatraArtifactReviewGateSeam = {
    listReviews: async () => seam.own,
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
    [agentRuns, [{ id: "run-1", orgId: "org-1", status: "running", executionAttemptId: "attempt-1", a2aContextId: "ctx", resetGeneration: 0 }]],
    [agentRunOutwardActionPolicies, [{ runId: "run-1", orgId: "org-1", executionAttemptId: "attempt-1", policy }]],
    [agentRunPublishDecisions, [{ ...decision }]],
    [artifactReviewActionConsumptions, []],
  ]);
  // This run made none of the items; a person approved each in an earlier run of the organization.
  h.made = [];
  seam.own = [];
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
    expect(await codeOf(send({ perItem: undefined, contentFromRevision: undefined }))).toBe("action_items_not_made_by_run");
    expect(await codeOf(send({ perItem: undefined, contentFromRevision: undefined, subject: undefined })))
      .toBe("action_items_not_made_by_run");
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

  it("never counts items reviewed elsewhere for a run with a review of its own: it behaves as before", async () => {
    seam.own = [{ id: "own-review", status: "resolved", disposition: "approve", runGeneration: 0, fingerprint: PERSON,
      resolvedBy: "user-reviewer" }];
    expect(await codeOf(send())).toBe("action_bound_item_not_drawn");
    expect(await codeOf(send({ perItem: undefined, contentFromRevision: undefined }))).toBeNull();
  });
});
