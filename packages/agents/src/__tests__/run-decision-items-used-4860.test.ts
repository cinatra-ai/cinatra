/**
 * WHICH ITEMS OF THE RUN'S RELEASED DECISION WERE USED (cinatra#4860).
 *
 * A flow step after a publishing step asks the host, for that publishing step of its own run, which items the card of
 * the newest released decision drew and whether an outward call used each one. The read takes the run and its
 * organization from the bound run, finds the decision itself (never from an id the caller names), and answers only
 * the drawn ids, booleans and the time of each use. These cases run the real read over a stand-in reader that answers
 * each query from its own where clause; a query of any other shape throws.
 *
 *   pnpm exec vitest run packages/agents/src/__tests__/run-decision-items-used-4860.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, desc, eq, getTableName, inArray, sql, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import { agentRunPublishDecisions, artifactReviewActionConsumptions } from "../schema";
import { CURRENT_ATTEMPT } from "../publish-decision-store";

vi.mock("../db", () => ({ db: { select: () => { throw Error("the read must use the reader it is given"); } } }));

type Row = Record<string, unknown>;
const dialect = new PgDialect();
const t = {
  runs: [] as Row[],
  decisions: [] as Row[],
  consumptions: [] as Row[],
  revisions: [] as Array<{ id: string; orgId: string; artifactId: string; createdByRunId: string | null }>,
};

const isRevisionTable = (table: unknown) => {
  try { return getTableName(table as Parameters<typeof getTableName>[0]) === "representation"; } catch { return false; }
};

/** The decision read: the run, the node, the released status and the current attempt, newest first, one row. */
function decisionRead(where: unknown, order: unknown[] | null, limit: number): Row[] {
  const asked = dialect.sqlToQuery(where as SQL);
  const [runId, nodeId] = asked.params as string[];
  const known = dialect.sqlToQuery(and(eq(agentRunPublishDecisions.runId, runId!), eq(agentRunPublishDecisions.nodeId,
    nodeId!), eq(agentRunPublishDecisions.status, "released"), CURRENT_ATTEMPT)!);
  if (asked.sql !== known.sql || JSON.stringify(asked.params) !== JSON.stringify(known.params)) {
    throw Error("the stand-in cannot run this decision read's where");
  }
  const newestFirst = dialect.sqlToQuery(sql.join([desc(agentRunPublishDecisions.createdAt),
    desc(agentRunPublishDecisions.id)], sql`, `)).sql;
  if (order === null || dialect.sqlToQuery(sql.join(order as SQL[], sql`, `)).sql !== newestFirst) {
    throw Error("the stand-in cannot run this decision read's order");
  }
  const run = t.runs.find((r) => r.id === runId);
  return t.decisions
    .filter((r) => r.runId === runId && r.nodeId === nodeId && r.status === "released" && run !== undefined &&
      (r.runGeneration ?? run.resetGeneration) === run.resetGeneration)
    .sort((a, b) => (b.createdAt as Date).getTime() - (a.createdAt as Date).getTime())
    .slice(0, limit)
    .map((r) => ({ ...r }));
}

/** The consumption read: the run, the organization and the asked keys. */
function consumptionRead(where: unknown): Row[] {
  const asked = dialect.sqlToQuery(where as SQL);
  const [runId, orgId, ...keys] = asked.params as string[];
  const known = dialect.sqlToQuery(and(eq(artifactReviewActionConsumptions.runId, runId!),
    eq(artifactReviewActionConsumptions.orgId, orgId!), inArray(artifactReviewActionConsumptions.gateId, keys))!);
  if (asked.sql !== known.sql) throw Error("the stand-in cannot run this consumption read's where");
  return t.consumptions.filter((r) => r.runId === runId && r.orgId === orgId && keys.includes(r.gateId as string))
    .map((r) => ({ gateId: r.gateId, consumedAt: r.consumedAt }));
}

/** The run-made proof's read: organization, creating run and revision ids. */
function revisionRead(where: unknown): Row[] {
  const asked = dialect.sqlToQuery(where as SQL);
  if (!/"org_id" = \$1 and .*"created_by_run_id" = \$2 and .*"id" in \(/.test(asked.sql)) {
    throw Error("the stand-in cannot run this revision read's where");
  }
  const [orgId, runId, ...ids] = asked.params as string[];
  return t.revisions.filter((r) => r.orgId === orgId && r.createdByRunId === runId && ids.includes(r.id))
    .map((r) => ({ id: r.id, artifactId: r.artifactId }));
}

const reader = {
  select: () => ({
    from: (table: unknown) => {
      let where: unknown = null; let order: unknown[] | null = null; let limit = Infinity;
      const chain = {
        where: (cond: unknown) => { where = cond; return chain; },
        orderBy: (...by: unknown[]) => { order = by; return chain; },
        limit: (n: number) => { limit = n; return chain; },
        then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => {
          try {
            if (table === agentRunPublishDecisions) return resolve(decisionRead(where, order, limit));
            if (table === artifactReviewActionConsumptions) return resolve(consumptionRead(where));
            if (isRevisionTable(table)) return resolve(revisionRead(where));
            throw Error("the read asked a table it does not need");
          } catch (e) { return reject(e); }
        },
      };
      return chain;
    },
  }),
};

const ITEMS = [
  { artifactId: "item-1", representationRevisionId: "rev-1" },
  { artifactId: "item-2", representationRevisionId: "rev-2" },
  { artifactId: "item-3", representationRevisionId: "rev-3" },
];
const ROWS = [
  { label: "Heading", input: "title" },
  { kind: "list", label: "People", input: "people", columns: [{ label: "Address", field: "address" }] },
  { kind: "artifacts", label: "Items", input: "items" },
];
const SURFACED = { title: "A heading", people: [{ address: "a" }, { address: "b" }, { address: "c" }], items: ITEMS };

function decisionRow(over: Row = {}): Row {
  return { id: "decision-1", orgId: "org-1", runId: "run-1", nodeId: "send", gateTaskId: "task-1", a2aContextId: null,
    status: "released", surfacedValues: JSON.stringify(SURFACED), declaredRows: JSON.stringify(ROWS), runGeneration: 0,
    releasedPauseGeneration: 1, decidedBy: "user-1", decidedAt: new Date("2026-12-01T08:00:00Z"), decisionNote: null,
    createdAt: new Date("2026-12-01T07:00:00Z"), expiresAt: new Date("2026-12-02T07:00:00Z"), ...over };
}
const itemKey = (decisionId: string, i: { artifactId: string; representationRevisionId: string }) =>
  `publish_decision:${decisionId}/item/${JSON.stringify([i.artifactId, i.representationRevisionId])}`;
const used = (gateId: string, at: string, over: Row = {}): Row =>
  ({ gateId, runId: "run-1", orgId: "org-1", stepId: "send", consumedAt: new Date(at), ...over });

const loadModule = () => import("../run-action-decision-consumption");
async function readUsed(over: Record<string, unknown> = {}) {
  const mod = await loadModule();
  expect(mod).toHaveProperty("readRunDecisionItemsUsed");
  const read = (mod as unknown as { readRunDecisionItemsUsed: (i: unknown, r: unknown) => Promise<unknown> })
    .readRunDecisionItemsUsed;
  return read({ orgId: "org-1", runId: "run-1", stepId: "send", ...over }, reader);
}
const refusal = (over: Record<string, unknown> = {}) =>
  readUsed(over).then(() => null, (e: unknown) => (e as { code?: unknown }).code ?? String(e));

afterEach(() => { vi.unstubAllGlobals(); });

describe("which items of the run's released decision were used (cinatra#4860)", () => {
  function approve(targets: typeof ITEMS, runGeneration = 0) {
    vi.stubGlobal("__cinatraArtifactReviewGateSeam", {
      hasPendingProducedReview: async () => false,
      listReviews: async () => [{ id: "g1", orgId: "org-1", runGeneration, targets,
        status: "resolved", disposition: "approve", fingerprint: "a".repeat(64), resolvedBy: "user-1" }],
    });
  }

  beforeEach(() => {
    approve(ITEMS);
    t.runs = [{ id: "run-1", orgId: "org-1", resetGeneration: 0 }, { id: "run-2", orgId: "org-1", resetGeneration: 0 }];
    t.decisions = [decisionRow()];
    t.consumptions = [];
    t.revisions = ITEMS.map((i) => ({ id: i.representationRevisionId, orgId: "org-1", artifactId: i.artifactId,
      createdByRunId: "run-1" }));
  });

  it("omits a run-made row with only one approval", async () => {
    approve(ITEMS.slice(0, 1));
    // red-first-expect: partially approved items
    expect(await readUsed(), "partially approved items").toEqual({ decisionUsedWhole: false, items: [] });
  });

  // red-first-expect: expected { …(6), [Symbol(Symbol.toStringTag)]: '…' } to have property "readRunDecisionItemsUsed"
  it("answers every drawn item as not used when no call used one", async () => {
    expect(await readUsed()).toEqual({ decisionUsedWhole: false, items: ITEMS.map((i) => ({ ...i, used: false })) });
  });

  // red-first-expect: expected { …(6), [Symbol(Symbol.toStringTag)]: '…' } to have property "readRunDecisionItemsUsed"
  it("answers the items some calls used, in the order the card drew them, with the time of each use", async () => {
    t.consumptions = [used(itemKey("decision-1", ITEMS[2]!), "2026-12-01T09:02:00Z"),
      used(itemKey("decision-1", ITEMS[0]!), "2026-12-01T09:01:00Z")];
    expect(await readUsed()).toEqual({ decisionUsedWhole: false, items: [
      { ...ITEMS[0], used: true, usedAt: "2026-12-01T09:01:00.000Z" },
      { ...ITEMS[1], used: false },
      { ...ITEMS[2], used: true, usedAt: "2026-12-01T09:02:00.000Z" },
    ] });
  });

  // red-first-expect: expected { …(6), [Symbol(Symbol.toStringTag)]: '…' } to have property "readRunDecisionItemsUsed"
  it("answers every item as used when a call used each", async () => {
    t.consumptions = ITEMS.map((i, n) => used(itemKey("decision-1", i), `2026-12-01T09:0${n}:00Z`));
    const answer = await readUsed() as { items: Array<{ used: boolean }> };
    expect(answer.items.map((i) => i.used)).toEqual([true, true, true]);
  });

  // red-first-expect: expected { …(6), [Symbol(Symbol.toStringTag)]: '…' } to have property "readRunDecisionItemsUsed"
  it("answers that the whole decision was used when its whole key exists", async () => {
    t.consumptions = [used("publish_decision:decision-1", "2026-12-01T09:00:00Z")];
    expect(await readUsed()).toEqual({ decisionUsedWhole: true, items: ITEMS.map((i) => ({ ...i, used: false })) });
  });

  // red-first-expect: expected { …(6), [Symbol(Symbol.toStringTag)]: '…' } to have property "readRunDecisionItemsUsed"
  it("counts no use recorded for another run or another organization", async () => {
    t.consumptions = [used(itemKey("decision-1", ITEMS[0]!), "2026-12-01T09:00:00Z", { runId: "run-2" }),
      used(itemKey("decision-1", ITEMS[1]!), "2026-12-01T09:00:00Z", { orgId: "org-2" }),
      used("publish_decision:decision-1", "2026-12-01T09:00:00Z", { runId: "run-2" })];
    expect(await readUsed()).toEqual({ decisionUsedWhole: false, items: ITEMS.map((i) => ({ ...i, used: false })) });
  });

  // red-first-expect: expected 'AssertionError: expected { …(6), [Sym…' to be 'run_decision_not_released' // Object.is equality
  it("does not answer for another run's decision, nor for a decision of another organization", async () => {
    t.decisions = [decisionRow({ runId: "run-2" })];
    expect(await refusal()).toBe("run_decision_not_released");
    t.decisions = [decisionRow({ orgId: "org-2" })];
    expect(await refusal()).toBe("run_decision_not_released");
  });

  // red-first-expect: expected 'AssertionError: expected { …(6), [Sym…' to be 'run_decision_not_released' // Object.is equality
  it("refuses a step that is not a publishing step or has no released decision, and a step id that is no name", async () => {
    expect(await refusal({ stepId: "file_recipients" })).toBe("run_decision_not_released");
    for (const status of ["parked", "declined", "expired", "run_ended"]) {
      t.decisions = [decisionRow({ status })];
      expect(await refusal(), status).toBe("run_decision_not_released");
    }
    for (const stepId of ["", 7, null, undefined, "x".repeat(513)]) {
      expect(await refusal({ stepId }), String(stepId)).toBe("run_decision_step_invalid");
    }
  });

  // red-first-expect: expected { …(6), [Symbol(Symbol.toStringTag)]: '…' } to have property "readRunDecisionItemsUsed"
  it("answers only the newest released decision of the run's current attempt, not one a reset superseded", async () => {
    t.runs = [{ id: "run-1", orgId: "org-1", resetGeneration: 1 }];
    const newer = [{ artifactId: "item-9", representationRevisionId: "rev-9" }];
    approve(newer, 1);
    t.revisions.push({ id: "rev-9", orgId: "org-1", artifactId: "item-9", createdByRunId: "run-1" });
    t.decisions = [decisionRow({ runGeneration: 0 }),
      decisionRow({ id: "decision-2", runGeneration: 1, createdAt: new Date("2026-12-01T10:00:00Z"),
        surfacedValues: JSON.stringify({ ...SURFACED, people: [{ address: "z" }], items: newer }) })];
    t.consumptions = [used(itemKey("decision-1", ITEMS[0]!), "2026-12-01T09:00:00Z"),
      used("publish_decision:decision-1", "2026-12-01T09:00:00Z")];
    expect(await readUsed()).toEqual({ decisionUsedWhole: false, items: [{ ...newer[0], used: false }] });
    // With only the superseded decision left, the current attempt has none.
    t.decisions = [decisionRow({ runGeneration: 0 })];
    expect(await refusal()).toBe("run_decision_not_released");
  });

  // red-first-expect: expected { …(6), [Symbol(Symbol.toStringTag)]: '…' } to have property "readRunDecisionItemsUsed"
  it("answers no field beyond the four named, and no item of a row the card could not show", async () => {
    t.consumptions = [used(itemKey("decision-1", ITEMS[1]!), "2026-12-01T09:00:00Z")];
    const answer = await readUsed() as { items: Array<Record<string, unknown>> };
    expect(Object.keys(answer).sort()).toEqual(["decisionUsedWhole", "items"]);
    for (const item of answer.items) {
      expect(Object.keys(item).every((k) => ["artifactId", "representationRevisionId", "used", "usedAt"].includes(k)))
        .toBe(true);
    }
    expect(JSON.stringify(answer)).not.toMatch(/A heading|"address"|"b"/);
    // A revision another run made: the card shows "could not be shown" for the whole row, so it draws no item.
    t.revisions[0] = { ...t.revisions[0]!, createdByRunId: "run-other" };
    expect(await readUsed()).toEqual({ decisionUsedWhole: false, items: [] });
  });
});
