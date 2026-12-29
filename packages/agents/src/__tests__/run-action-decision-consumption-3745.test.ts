/**
 * The single-use consumption of a person's decision for a run's outward action (cinatra#3745).
 *
 * The store checks the person's recorded, affirmative decision for exactly the run, step and action of a call (the
 * publish decision in front of the step, cinatra#4150) and records its one consumption in the same transaction. The
 * graph is the repository's synthetic agent fixture with two declared steps, read by the host's real declaration
 * reader. The guarded transaction is a stand-in that keeps the rows of each table in memory; the consumption table
 * behaves as its primary key does (an insert of a used key inserts nothing). The decision read is honoured from the
 * query itself: the stand-in renders the read's where and order to SQL and runs only the one shape it knows (run and node
 * from the query's own parameters, the publish-decision store's current-attempt predicate, created_at then id, newest
 * first); any other where or order throws, so the stand-in cannot filter what the query does not say. Creation times
 * are kept at microsecond precision (`createdAtMicros`, which a JavaScript Date cannot hold).
 *
 * The race cases also model the run row's locks: the consumption's FOR UPDATE, and the KEY SHARE lock that a new
 * decision's insert (the real insertParkedDecision) takes only when its rendered SQL asks for it. A new decision becomes
 * visible when its statement commits.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { and, desc, eq, getTableName, sql, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import {
  agentRunOutwardActionPolicies,
  agentRunPublishDecisions,
  agentRuns,
  artifactReviewActionConsumptions,
} from "../schema";
import { CURRENT_ATTEMPT, insertParkedDecision } from "../publish-decision-store";
import { findPublishingAncestor } from "../validate-oas-runtime-invariants";

type Row = Record<string, unknown>;
const h = vi.hoisted(() => ({
  tables: new Map<unknown, Record<string, unknown>[]>(),
  calls: [] as string[],
  fail: null as Error | null,
  // Set by the concurrent case: every consumption read waits until both calls reached it.
  barrier: null as null | { arrive: () => Promise<void> },
  // The arguments of the decision read's where and orderBy calls.
  decisionWhere: [] as unknown[],
  decisionOrder: [] as unknown[][],
  // The race cases: the run row's locks are modelled, and the order in which writes commit is recorded.
  lockRuns: false,
  runLock: { exclusive: false, shared: 0, waiting: [] as Array<() => void> },
  commits: [] as string[],
  // Runs once, right after the consumption's decision read returned its rows.
  afterDecisionRead: null as null | (() => Promise<void>),
  // Holds a new decision's insert after it took its lock, before it commits.
  parkHold: null as null | Promise<void>,
  park: null as null | ((table: unknown, value: Record<string, unknown>) => Promise<Record<string, unknown>[]>),
  // cinatra#4860: the revision rows (`representation`) the run-made proof reads, and the where of each such read.
  revisions: [] as Array<{ id: string; orgId: string; artifactId: string; createdByRunId: string | null }>,
  revisionWhere: [] as unknown[],
}));

async function lockRun(mode: "update" | "key share"): Promise<void> {
  const l = h.runLock;
  for (;;) {
    if (mode === "update" ? !l.exclusive && l.shared === 0 : !l.exclusive) {
      if (mode === "update") l.exclusive = true; else l.shared += 1;
      return;
    }
    await new Promise<void>((resolve) => l.waiting.push(resolve));
  }
}
function unlockRun(mode: "update" | "key share"): void {
  const l = h.runLock;
  if (mode === "update") l.exclusive = false; else l.shared -= 1;
  for (const wake of l.waiting.splice(0)) wake();
}

vi.mock("../db", () => ({ db: {
  transaction: () => { throw Error("must use the guarded seam"); },
  // A new decision's insert (insertParkedDecision): one autocommit statement.
  insert: (table: unknown) => ({ values: (value: Record<string, unknown>) => ({
    onConflictDoNothing: () => ({ returning: () => h.park!(table, value) }) }) }),
} }));
vi.mock("../org-write-run-seam", () => ({
  guardedRunWrite: async (authority: unknown, opts: { orgId: string; runId: string; capability: string },
    body: (tx: object) => Promise<unknown>) => {
    if (!authority || (authority as { orgId?: unknown }).orgId !== opts.orgId) throw Error("org write refused: lease org-7");
    h.calls.push(`guard:${opts.capability}`);
    let holdsRun = false;
    const rowsOf = (table: unknown) => h.tables.get(table) ?? [];
    const tx = {
      execute: vi.fn(),
      select: (columns?: Record<string, unknown>) => ({
        from: (table: unknown) => {
          let where: unknown = null; let order: unknown[] | null = null; let limit = Infinity; let lock: string | null = null;
          const chain = {
            where: (cond: unknown) => { where = cond; if (table === agentRunPublishDecisions) h.decisionWhere.push(cond); return chain; },
            orderBy: (...by: unknown[]) => {
              order = by;
              if (table === agentRunPublishDecisions) h.decisionOrder.push(by);
              return chain;
            },
            limit: (n: number) => { limit = n; return chain; },
            for: (mode: string) => { lock = mode; h.calls.push(`lock:${tableName(table)}:${mode}`); return chain; },
            then: async (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => {
              try {
                if (h.fail) throw h.fail;
                if (table === agentRuns && lock === "update" && h.lockRuns && !holdsRun) { await lockRun("update"); holdsRun = true; }
                if (table === artifactReviewActionConsumptions && h.barrier) await h.barrier.arrive();
                if (isRevisionTable(table) && columns?.currentId) {
                  // As the store's own predicate: only the newest revision of an artifact, here the last one listed, is current.
                  const newest = h.revisions.filter((r, i) => !h.revisions.slice(i + 1).some(n => n.orgId === r.orgId && n.artifactId === r.artifactId));
                  return resolve(newest.map(r => ({ currentId: r.id, artifactId: r.artifactId })));
                }
                if (isRevisionTable(table)) return resolve(revisionRead(where));
                let rows = rowsOf(table).map((r) => ({ ...r }));
                if (table === agentRunPublishDecisions) rows = databaseDecisionRead(rows, where, order).slice(0, limit);
                if (table === agentRunPublishDecisions && h.afterDecisionRead) {
                  const hook = h.afterDecisionRead; h.afterDecisionRead = null; await hook();
                }
                return resolve(columns ? rows.map((r) => Object.fromEntries(Object.keys(columns).map((key) => [key, r[key]]))) : rows);
              } catch (e) { return reject(e); }
            },
          };
          return chain;
        },
      }),
      update: (table: unknown) => ({ set: (patch: Row) => ({ where: (cond: SQL) => ({
        returning: async () => {
          if (h.fail) throw h.fail;
          const query = new PgDialect().sqlToQuery(cond);
          const matches = rowsOf(table).filter((r) => query.params.includes(r.gateId) &&
            query.params.includes(r.runId) && query.params.includes(r.orgId) && r.outcome == null);
          return matches.map((r) => Object.assign(r, patch));
        },
      }) }) }),
      insert: (table: unknown) => ({
        values: (value: Row) => ({
          onConflictDoNothing: () => ({
            returning: async () => {
              const rows = h.tables.get(table) ?? [];
              h.tables.set(table, rows);
              if (rows.some((r) => r.gateId === value.gateId)) return [];
              rows.push({ outcome: null, ...value, consumedAt: new Date() });
              h.calls.push("insert:consumption");
              return [{ gateId: value.gateId }];
            },
          }),
        }),
      }),
    };
    try {
      const out = await body(tx);
      h.commits.push("consumption");
      return out;
    } finally {
      if (holdsRun) unlockRun("update");
    }
  },
}));

/** A new decision's insert, as one autocommit statement: it takes the run row's KEY SHARE lock only when the rendered
 *  SQL of its generation read asks for it, and its row becomes visible when it commits. */
h.park = async (table, value) => {
  if (table !== agentRunPublishDecisions) throw Error("unexpected insert");
  const generation = new PgDialect().sqlToQuery(value.runGeneration as SQL).sql;
  const locks = h.lockRuns && /"cinatra"\."agent_runs" live_run where live_run\.id = \$\d+ for key share\)/.test(generation);
  if (locks) await lockRun("key share");
  try {
    if (h.parkHold) await h.parkHold;
    const run = (h.tables.get(agentRuns) ?? []).find((r) => r.id === value.runId);
    const held = run !== undefined && (run.status === "running" || run.status === "pending_approval");
    const row: Row = { ...value, runGeneration: held ? run!.resetGeneration : -1, decidedBy: null, decidedAt: null,
      decisionNote: null, createdAt: new Date("2026-11-24T12:00:00Z"), createdAtMicros: Date.parse("2026-11-24T12:00:00Z") * 1000,
      expiresAt: new Date("2026-11-25T12:00:00Z") };
    h.tables.get(agentRunPublishDecisions)!.push(row);
    h.commits.push("decision");
    return [{ ...row }];
  } finally {
    if (locks) unlockRun("key share");
  }
};

/** The unordered history read takes the entire node. The ordered admission read must also use the store's
 * current-attempt predicate and order by created_at then id, newest first. */
function databaseDecisionRead(rows: Row[], where: unknown, order: unknown[] | null): Row[] {
  const dialect = new PgDialect();
  const asked = dialect.sqlToQuery(where as SQL);
  const [runId, nodeId] = asked.params;
  if (order === null && asked.sql === dialect.sqlToQuery(and(eq(agentRunPublishDecisions.runId, runId as string),
    eq(agentRunPublishDecisions.nodeId, nodeId as string))!).sql) return rows.filter((r) => r.runId === runId && r.nodeId === nodeId);
  const known = dialect.sqlToQuery(and(eq(agentRunPublishDecisions.runId, runId as string),
    eq(agentRunPublishDecisions.nodeId, nodeId as string), CURRENT_ATTEMPT)!);
  if (asked.sql !== known.sql || JSON.stringify(asked.params) !== JSON.stringify(known.params)) {
    throw Error("the stand-in cannot run this decision read's where");
  }
  const newestFirst = dialect.sqlToQuery(sql.join([desc(agentRunPublishDecisions.createdAt),
    desc(agentRunPublishDecisions.id)], sql`, `)).sql;
  if (order !== null && dialect.sqlToQuery(sql.join(order as SQL[], sql`, `)).sql !== newestFirst) {
    throw Error("the stand-in cannot run this decision read's order");
  }
  const run = (h.tables.get(agentRuns) ?? []).find((r) => r.id === runId);
  const micros = (r: Row) => (r.createdAtMicros as number | undefined) ?? (r.createdAt as Date).getTime() * 1000;
  const kept = rows.filter((r) => r.runId === runId && r.nodeId === nodeId && run !== undefined &&
    (r.runGeneration ?? run.resetGeneration) === run.resetGeneration);
  if (order === null) return kept;
  return kept.sort((a, b) => {
    const ma = micros(a), mb = micros(b);
    if (ma !== mb) return ma > mb ? -1 : 1;
    return String(a.id) > String(b.id) ? -1 : String(a.id) < String(b.id) ? 1 : 0;
  });
}

/** True when the drizzle SQL value holds `needle` itself among its chunks, at any depth. */
function holdsChunk(value: unknown, needle: unknown, seen = new Set<unknown>()): boolean {
  if (value === needle) return true;
  if (!value || typeof value !== "object" || seen.has(value)) return false;
  seen.add(value);
  const chunks = (value as { queryChunks?: unknown[] }).queryChunks;
  return Array.isArray(chunks) && chunks.some((c) => holdsChunk(c, needle, seen));
}

/** The `representation` table the run-made proof reads (the store references it by name; this package owns no schema). */
function isRevisionTable(table: unknown): boolean {
  try { return getTableName(table as Parameters<typeof getTableName>[0]) === "representation"; } catch { return false; }
}
/** The run-made proof's read, run from the query's own where: organization, creating run, and the revision ids. */
function revisionRead(where: unknown): Array<{ id: string; artifactId: string }> {
  h.revisionWhere.push(where);
  const asked = new PgDialect().sqlToQuery(where as SQL);
  if (!/"org_id" = \$1 and .*"created_by_run_id" = \$2 and .*"id" in \(/.test(asked.sql)) {
    throw Error("the stand-in cannot run this revision read's where");
  }
  const [orgId, runId, ...ids] = asked.params as string[];
  return h.revisions.filter((r) => r.orgId === orgId && r.createdByRunId === runId && ids.includes(r.id))
    .map((r) => ({ id: r.id, artifactId: r.artifactId }));
}

function tableName(table: unknown): string {
  if (table === agentRuns) return "run";
  if (table === agentRunOutwardActionPolicies) return "binding";
  if (table === agentRunPublishDecisions) return "decision";
  return "consumption";
}

// The module came with cinatra#3745. It is loaded inside each test, not at the top of the file: on a tree without it
// the file still loads and each test fails on the missing module.
// Keep the store bound to the same table objects as h.tables across module resets.
let storeModule: Promise<typeof import("../run-action-decision-consumption")> | undefined;
const loadModule = () => storeModule ??= import("../run-action-decision-consumption");
async function consume(input: unknown) {
  const { consumeRunActionDecision } = await loadModule();
  return consumeRunActionDecision(input as Parameters<typeof consumeRunActionDecision>[0]);
}

const SEND_STEP = "call_llm_bridge";
const OTHER_STEP = "other_step";
const GRAPH = JSON.parse(readFileSync(new URL("./fixtures/synthetic-gemini-agent.json", import.meta.url), "utf8")) as {
  $referenced_components: Record<string, Record<string, unknown>>;
};
const graph = structuredClone(GRAPH);
// The step is a top-level node that publishes: its own decision covers it.
graph.$referenced_components[SEND_STEP]!.metadata = { cinatra: { tools: ["mail_send"], publishes: true } };
graph.$referenced_components[OTHER_STEP] = { ...structuredClone(GRAPH.$referenced_components[SEND_STEP]!), id: OTHER_STEP,
  name: OTHER_STEP, metadata: { cinatra: { tools: ["post_publish"] } } };
const source = JSON.stringify(graph);
const sha = createHash("sha256").update(source).digest("hex");
const policy = { version: 1, contextId: "ctx", sourceSha256: sha, executedSourceSha256: sha, declarationSourceSha256: sha, source };
const proofFor = (stepId: string) => ({ contextId: "ctx", stepId, executionAttemptId: "attempt-1",
  sourceSha256: sha, executedSourceSha256: sha, declarationSourceSha256: sha });
const action = { toolName: "mail_send", packageName: "@cinatra-ai/email-connector", version: "1.2.3",
  installId: "install-1", digest: "d".repeat(64) };
const input = (over: Record<string, unknown> = {}) => ({ orgId: "org-1", runId: "run-1",
  authority: { orgId: "org-1" }, proof: proofFor(SEND_STEP), action, ...over });
const decision = (over: Row = {}): Row => ({ id: "decision-1", orgId: "org-1", runId: "run-1", nodeId: SEND_STEP,
  gateTaskId: "gate-task-1", status: "released", decidedBy: "user-7", decidedAt: new Date("2026-11-24T10:00:00Z"),
  createdAt: new Date("2026-11-24T09:00:00Z"), runGeneration: 0, surfacedValues: JSON.stringify({ subject: "Hello" }),
  declaredRows: JSON.stringify([{ label: "Subject", input: "subject" }]), a2aContextId: "ctx", decisionNote: null,
  expiresAt: new Date("2026-11-25T09:00:00Z"), ...over });
const consumptions = () => h.tables.get(artifactReviewActionConsumptions) ?? [];

function retryFailedRun() {
  const run = h.tables.get(agentRuns)![0]!;
  const generation = Number(run.resetGeneration) + 1;
  const executionAttemptId = `attempt-${generation + 1}`;
  Object.assign(run, { resetGeneration: generation, executionAttemptId });
  h.tables.get(agentRunOutwardActionPolicies)![0]!.executionAttemptId = executionAttemptId;
  return { generation, executionAttemptId };
}

beforeEach(() => {
  h.calls = []; h.fail = null; h.barrier = null; h.decisionWhere = []; h.decisionOrder = [];
  h.lockRuns = false; h.runLock = { exclusive: false, shared: 0, waiting: [] }; h.commits = [];
  h.afterDecisionRead = null; h.parkHold = null;
  h.tables = new Map<unknown, Row[]>([
    [agentRuns, [{ id: "run-1", orgId: "org-1", status: "running", executionAttemptId: "attempt-1", a2aContextId: "ctx", resetGeneration: 0 }]],
    [agentRunOutwardActionPolicies, [{ runId: "run-1", orgId: "org-1", executionAttemptId: "attempt-1", policy }]],
    [agentRunPublishDecisions, [decision()]],
    [artifactReviewActionConsumptions, []],
  ]);
});

describe("the person's affirmative decision for the run's action, used once", () => {
  it("consumes the released decision of exactly this run, step and action once, in one guarded transaction", async () => {
    await loadModule();
    const result = await consume(input());
    expect(result).toMatchObject({ consumptionKey: "publish_decision:decision-1", decisionId: "decision-1", decidedBy: "user-7",
      stepId: SEND_STEP, decisionNodeId: SEND_STEP, action });
    expect(consumptions()).toEqual([expect.objectContaining({ gateId: "publish_decision:decision-1", runId: "run-1",
      orgId: "org-1", stepId: SEND_STEP, toolIdentity: { ...action, decisionNodeId: SEND_STEP }, executedSourceSha256: sha })]);
    // One transaction under the org-write guard; the rows are locked run, binding, decision, then the one insert.
    expect(h.calls).toEqual(["guard:content.write", "lock:run:update", "lock:binding:update", "lock:decision:update",
      "insert:consumption"]);
  });

  it("refuses a second consumption of the same decision", async () => {
    await loadModule();
    await consume(input());
    await expect(consume(input())).rejects.toMatchObject({ code: "action_person_decision_already_consumed" });
    expect(consumptions()).toHaveLength(1);
  });

  it("of two concurrent consumptions exactly one commits; the primary key refuses the other", async () => {
    await loadModule();
    let waiting = 0; let open!: () => void;
    const both = new Promise<void>((resolve) => { open = resolve; });
    h.barrier = { arrive: async () => { if (++waiting === 2) open(); await both; } };
    const results = await Promise.allSettled([consume(input()), consume(input())]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const refused = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(refused.reason).toMatchObject({ code: "action_person_decision_already_consumed" });
    expect(consumptions()).toHaveLength(1);
  });

  // A new decision of the same run and step, with a distinct gate task, written by the store's real insert.
  const newPark = () => insertParkedDecision({ orgId: "org-1", runId: "run-1", nodeId: SEND_STEP, gateTaskId: "gate-task-2",
    a2aContextId: "ctx", surfacedValues: { subject: "Hello again" } });
  const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 20));

  it("a new decision of the step cannot commit between the consumption's read and its write: it waits for the commit", async () => {
    await loadModule();
    h.lockRuns = true;
    let park: Promise<unknown> | null = null;
    // The new decision arrives right after the consumption chose the released one, and is given time to commit.
    h.afterDecisionRead = async () => { park = newPark(); await pause(); };
    const result = await consume(input());
    await park;
    expect(result).toMatchObject({ decisionId: "decision-1" });
    // Serialized: the consumption committed first, so the released decision was still the newest when it was used.
    expect(h.commits).toEqual(["consumption", "decision"]);
    // The step now has two decisions: a call that names none cannot be told apart, and the used one stays used.
    await expect(consume(input())).rejects.toMatchObject({ code: "action_decision_binding_missing" });
    await expect(consume(input({ publishDecisionId: "decision-1" })))
      .rejects.toMatchObject({ code: "action_person_decision_already_consumed" });
    expect(consumptions()).toHaveLength(1);
  });

  it("a consumption waits for a new decision of the step that is being written, then sees two decisions and refuses", async () => {
    await loadModule();
    h.lockRuns = true;
    let release!: () => void;
    h.parkHold = new Promise<void>((resolve) => { release = resolve; });
    const park = newPark();
    await pause();
    const consumption = consume(input()).catch((e: unknown) => e);
    await pause();
    // The consumption waits at the run row: it has not read the binding yet.
    expect(h.calls).toContain("lock:run:update");
    expect(h.calls).not.toContain("lock:binding:update");
    release();
    await park;
    expect(await consumption).toMatchObject({ code: "action_decision_binding_missing" });
    expect(h.commits).toEqual(["decision"]);
    expect(consumptions()).toEqual([]);
  });

  it("refuses when the step has no decision", async () => {
    await loadModule();
    h.tables.set(agentRunPublishDecisions, []);
    await expect(consume(input())).rejects.toMatchObject({ code: "action_person_decision_missing" });
    expect(consumptions()).toEqual([]);
  });

  it("refuses an open decision", async () => {
    await loadModule();
    h.tables.set(agentRunPublishDecisions, [decision({ status: "parked", decidedBy: null, decidedAt: null })]);
    await expect(consume(input())).rejects.toMatchObject({ code: "action_person_decision_open" });
    expect(consumptions()).toEqual([]);
  });

  it("refuses a declined, expired or ended decision", async () => {
    await loadModule();
    for (const status of ["declined", "expired", "run_ended"]) {
      h.tables.set(agentRunPublishDecisions, [decision({ status, ...(status === "declined" ? {} : { decidedBy: null }) })]);
      await expect(consume(input())).rejects.toMatchObject({ code: "action_person_decision_not_affirmative" });
    }
    expect(consumptions()).toEqual([]);
  });

  it("with no binding, refuses two decisions of the step whatever the newest one's status is", async () => {
    await loadModule();
    const newer = (over: Row) => decision({ id: "decision-2", gateTaskId: "gate-task-2",
      createdAt: new Date("2026-11-24T11:00:00Z"), ...over });
    const cases: Array<[string, Row]> = [
      ["parked", { status: "parked", decidedBy: null, decidedAt: null }],
      ["declined", { status: "declined" }],
      ["expired", { status: "expired", decidedBy: null }],
      ["released", {}],
    ];
    for (const [name, over] of cases) {
      h.tables.set(agentRunPublishDecisions, [decision(), newer(over)]);
      await expect(consume(input()), name).rejects.toMatchObject({ code: "action_decision_binding_missing" });
    }
    // The newest one released and already used: still not told apart, so the same refusal and no new use.
    h.tables.set(agentRunPublishDecisions, [decision(), newer({})]);
    await consume(input({ publishDecisionId: "decision-2" }));
    await expect(consume(input()), "consumed").rejects.toMatchObject({ code: "action_decision_binding_missing" });
    // The older one released and the newest one open: the older one is not served either.
    h.tables.set(agentRunPublishDecisions, [decision(), newer({ status: "parked", decidedBy: null, decidedAt: null })]);
    await expect(consume(input()), "older released").rejects.toMatchObject({ code: "action_decision_binding_missing" });
    expect(consumptions().map((c) => c.gateId)).toEqual(["publish_decision:decision-2"]);
  });

  it("refuses a decision for another step", async () => {
    await loadModule();
    h.tables.set(agentRunPublishDecisions, [decision({ nodeId: OTHER_STEP })]);
    await expect(consume(input())).rejects.toMatchObject({ code: "action_person_decision_missing" });
    expect(consumptions()).toEqual([]);
  });

  it("refuses a decision for another action: the step's declaration does not name the tool", async () => {
    await loadModule();
    await expect(consume(input({ action: { ...action, toolName: "post_publish" } })))
      .rejects.toMatchObject({ code: "step_tool_not_declared" });
    expect(consumptions()).toEqual([]);
  });

  it("refuses a step that declares no tools, since no decision of it names an action", async () => {
    await loadModule();
    const bare = structuredClone(graph);
    delete bare.$referenced_components[SEND_STEP]!.metadata;
    const bareSource = JSON.stringify(bare);
    const bareSha = createHash("sha256").update(bareSource).digest("hex");
    h.tables.set(agentRunOutwardActionPolicies, [{ runId: "run-1", orgId: "org-1", executionAttemptId: "attempt-1",
      policy: { ...policy, source: bareSource, sourceSha256: bareSha, executedSourceSha256: bareSha, declarationSourceSha256: bareSha } }]);
    const proof = { ...proofFor(SEND_STEP), sourceSha256: bareSha, executedSourceSha256: bareSha, declarationSourceSha256: bareSha };
    await expect(consume(input({ proof }))).rejects.toMatchObject({ code: "action_decision_step_undeclared" });
    expect(consumptions()).toEqual([]);
  });

  it("refuses a decision of another run, organization or attempt", async () => {
    await loadModule();
    for (const over of [{ runId: "run-2" }, { runGeneration: 1 }, { runGeneration: -1 }]) {
      h.tables.set(agentRunPublishDecisions, [decision(over)]);
      await expect(consume(input())).rejects.toMatchObject({ code: "action_person_decision_missing" });
    }
    h.tables.set(agentRunPublishDecisions, [decision({ orgId: "org-2" })]);
    await expect(consume(input())).rejects.toMatchObject({ code: "action_person_decision_invalid" });
    expect(consumptions()).toEqual([]);
  });

  it("consumes once a released decision with no generation: a row of an older node is current until a reset", async () => {
    await loadModule();
    h.tables.set(agentRunPublishDecisions, [decision({ runGeneration: null })]);
    const result = await consume(input());
    expect(result).toMatchObject({ consumptionKey: "publish_decision:decision-1", decidedBy: "user-7" });
    await expect(consume(input())).rejects.toMatchObject({ code: "action_person_decision_already_consumed" });
    expect(consumptions()).toHaveLength(1);
    // The read judges the attempt by the publish-decision store's own predicate.
    const { CURRENT_ATTEMPT } = await import("../publish-decision-store");
    expect(h.decisionWhere.length).toBeGreaterThan(0);
    for (const where of h.decisionWhere) expect(holdsChunk(where, CURRENT_ATTEMPT)).toBe(true);
  });

  it("refuses two decisions inside one millisecond with no binding, and reads them in the store's order", async () => {
    await loadModule();
    // The same millisecond for JavaScript; the database holds the open one 400 microseconds later. Its id sorts below the
    // older released one. With no binding neither is picked, whatever their order.
    const ms = new Date("2026-11-24T11:00:00.123Z");
    const base = ms.getTime() * 1000; // microseconds, within the safe integer range
    h.tables.set(agentRunPublishDecisions, [
      decision({ id: "decision-b", createdAt: ms, createdAtMicros: base + 100 }),
      decision({ id: "decision-a", gateTaskId: "gate-task-2", status: "parked", decidedBy: null, decidedAt: null,
        createdAt: ms, createdAtMicros: base + 500 }),
    ]);
    await expect(consume(input())).rejects.toMatchObject({ code: "action_decision_binding_missing" });
    expect(consumptions()).toEqual([]);
    // The read orders as the store does (created_at, then id, newest first).
    const { PgDialect } = await import("drizzle-orm/pg-core");
    const { sql } = await import("drizzle-orm");
    const order = h.decisionOrder.at(-1) ?? [];
    expect(new PgDialect().sqlToQuery(sql.join(order as never[], sql`, `)).sql)
      .toBe('"cinatra"."agent_run_publish_decisions"."created_at" desc, "cinatra"."agent_run_publish_decisions"."id" desc');
  });

  it("refuses a released decision that names no person", async () => {
    await loadModule();
    for (const over of [{ decidedBy: null }, { decidedBy: "" }, { decidedAt: null }]) {
      h.tables.set(agentRunPublishDecisions, [decision(over)]);
      await expect(consume(input())).rejects.toMatchObject({ code: "action_person_decision_invalid" });
    }
    expect(consumptions()).toEqual([]);
  });

  it("refuses a released decision whose stored surfaced values or declared rows the store cannot read", async () => {
    await loadModule();
    const malformed: Row[] = [{ surfacedValues: "{not json" }, { surfacedValues: JSON.stringify(["a"]) },
      { declaredRows: "[{" }, { declaredRows: JSON.stringify([{ label: "Subject" }]) }];
    for (const over of malformed) {
      h.tables.set(agentRunPublishDecisions, [decision(over)]);
      const refused = await consume(input()).catch((e: unknown) => e as Error & { code?: string });
      expect(refused).toMatchObject({ code: "action_person_decision_invalid" });
      expect(String((refused as Error).message)).not.toMatch(/not json|Subject/);
    }
    expect(consumptions()).toEqual([]);
    h.tables.set(agentRunPublishDecisions, [decision({ declaredRows: null })]);
    await expect(consume(input())).rejects.toMatchObject({ code: "action_bound_item_not_drawn" });
    expect(consumptions()).toEqual([]);
    h.tables.set(agentRunPublishDecisions, [decision()]);
    await expect(consume(input())).resolves.toMatchObject({ consumptionKey: "publish_decision:decision-1" });
    await expect(consume(input())).rejects.toMatchObject({ code: "action_person_decision_already_consumed" });
    expect(consumptions()).toHaveLength(1);
  });

  it("refuses a run that no longer runs under the proof's attempt, context and bound source", async () => {
    await loadModule();
    const run = h.tables.get(agentRuns)![0]!;
    for (const over of [{ status: "pending_approval" }, { executionAttemptId: "attempt-2" }, { a2aContextId: "ctx-2" }]) {
      h.tables.set(agentRuns, [{ ...run, ...over }]);
      await expect(consume(input())).rejects.toMatchObject({ code: "action_run_source_stale" });
    }
    h.tables.set(agentRuns, [run]);
    await expect(consume(input({ proof: { ...proofFor(SEND_STEP), executedSourceSha256: "e".repeat(64) } })))
      .rejects.toMatchObject({ code: "action_run_source_stale" });
    h.tables.set(agentRunOutwardActionPolicies, []);
    await expect(consume(input())).rejects.toMatchObject({ code: "action_run_source_stale" });
    expect(consumptions()).toEqual([]);
  });

  it("refuses malformed input before any transaction", async () => {
    await loadModule();
    for (const over of [{ runId: "" }, { orgId: undefined }, { proof: { ...proofFor(SEND_STEP), sourceSha256: "x" } },
      { action: { ...action, digest: "" } }, { action: { ...action, toolName: "mail_send\n" } }, { action: null }]) {
      await expect(consume(input(over))).rejects.toMatchObject({ code: "action_decision_input_invalid" });
    }
    expect(h.calls).toEqual([]);
  });

  it("fails closed with a fixed code on a store or org-write failure, never with its text", async () => {
    await loadModule();
    h.fail = new Error("connection to db-host-3 reset");
    const stored = await consume(input()).catch((e: unknown) => e as Error & { code?: string });
    expect(stored).toMatchObject({ code: "action_person_decision_unavailable" });
    expect(String((stored as Error).message)).not.toContain("db-host-3");
    h.fail = null;
    const org = await consume(input({ authority: { orgId: "org-2" } })).catch((e: unknown) => e as Error & { code?: string });
    expect(org).toMatchObject({ code: "action_person_decision_unavailable" });
    expect(String((org as Error).message)).not.toContain("org-7");
    expect(consumptions()).toEqual([]);
  });
});

// cinatra#3745: a released decision is used only for the item and revision it released. A tool that declares a subject
// hands its call's item and revision to the consumption; they are compared, under the decision row's lock and in the
// transaction that marks the decision used, with the `{artifactId, representationRevisionId}` lists under the decision's
// own artifacts rows. A refusal consumes nothing.
describe("the call's item and revision are among the items the released decision surfaced", () => {
  const RELEASED = { artifactId: "post-1", representationRevisionId: "revision-A" };
  const releasedDecision = (over: Row = {}) => decision({
    surfacedValues: JSON.stringify({ subject: "Hello", posts: [RELEASED, { artifactId: "post-2", representationRevisionId: "revision-C" }] }),
    declaredRows: JSON.stringify([{ label: "Subject", input: "subject" }, { kind: "artifacts", label: "Posts", input: "posts" }]),
    ...over,
  });
  beforeEach(() => {
    h.tables.set(agentRunPublishDecisions, [releasedDecision()]);
    // The run made both items, so the card shows them (cinatra#4893 asks that again at the call).
    h.revisions = [{ id: "revision-A", orgId: "org-1", artifactId: "post-1", createdByRunId: "run-1" },
      { id: "revision-C", orgId: "org-1", artifactId: "post-2", createdByRunId: "run-1" }];
  });

  it("refuses a released item the card would not show now, and consumes nothing", async () => {
    await loadModule();
    h.revisions = [h.revisions[0]!, { ...h.revisions[1]!, createdByRunId: "run-other" }];
    await expect(consume(input({ subject: RELEASED }))).rejects.toMatchObject({ code: "action_bound_item_not_drawn" });
    expect(consumptions()).toEqual([]);
  });

  it("consumes the decision once for a released item and revision, and records the subject beside the identity", async () => {
    await loadModule();
    const result = await consume(input({ subject: RELEASED }));
    expect(result).toMatchObject({ consumptionKey: "publish_decision:decision-1" });
    expect(consumptions()).toEqual([expect.objectContaining({
      toolIdentity: { ...action, decisionNodeId: SEND_STEP, subject: RELEASED } })]);
    await expect(consume(input({ subject: { artifactId: "post-2", representationRevisionId: "revision-C" } })))
      .rejects.toMatchObject({ code: "action_person_decision_already_consumed" });
  });

  it("refuses another revision of the released item, and consumes nothing: the released revision still goes through", async () => {
    await loadModule();
    await expect(consume(input({ subject: { ...RELEASED, representationRevisionId: "revision-B" } })))
      .rejects.toMatchObject({ code: "action_subject_not_released" });
    expect(consumptions()).toEqual([]);
    expect(h.calls).not.toContain("insert:consumption");
    await expect(consume(input({ subject: RELEASED }))).resolves.toMatchObject({ decisionId: "decision-1" });
    expect(consumptions()).toHaveLength(1);
  });

  it("refuses an item the decision did not surface, or an item paired with another item's revision", async () => {
    await loadModule();
    for (const subject of [{ artifactId: "post-3", representationRevisionId: "revision-A" },
      { artifactId: "post-1", representationRevisionId: "revision-C" }]) {
      await expect(consume(input({ subject }))).rejects.toMatchObject({ code: "action_subject_not_released" });
    }
    expect(consumptions()).toEqual([]);
  });

  it("refuses a subject when the decision surfaced no item it can prove", async () => {
    await loadModule();
    const cases: Row[] = [
      // Only a text row: the value under an undeclared input is not a released item.
      { declaredRows: JSON.stringify([{ label: "Subject", input: "subject" }]) },
      // An older row that kept no declared rows.
      { declaredRows: null },
      // A target list with one malformed entry refuses the whole row.
      { surfacedValues: JSON.stringify({ posts: [RELEASED, { artifactId: "post-2" }] }) },
      // A text value under the artifacts row's input.
      { surfacedValues: JSON.stringify({ posts: "post-1 revision-A" }) },
    ];
    for (const over of cases) {
      h.tables.set(agentRunPublishDecisions, [releasedDecision(over)]);
      await expect(consume(input({ subject: RELEASED }))).rejects.toMatchObject({ code: "action_subject_not_released" });
    }
    expect(consumptions()).toEqual([]);
  });

  it("refuses a subject whose item or revision is absent or not a string, before any transaction", async () => {
    await loadModule();
    for (const subject of [{ artifactId: "post-1" }, { representationRevisionId: "revision-A" }, {}]) {
      await expect(consume(input({ subject }))).rejects.toMatchObject({ code: "action_subject_missing" });
    }
    for (const subject of [{ artifactId: 7, representationRevisionId: "revision-A" }, { ...RELEASED, artifactId: "" },
      { ...RELEASED, representationRevisionId: ["revision-A"] }, "post-1", ["post-1", "revision-A"]]) {
      await expect(consume(input({ subject }))).rejects.toMatchObject({ code: "action_subject_invalid" });
    }
    expect(h.calls).toEqual([]);
    expect(consumptions()).toEqual([]);
  });

  it("a call of a tool without a subject is bound to the decision only", async () => {
    await loadModule();
    await expect(consume(input({ subject: null }))).resolves.toMatchObject({ decisionId: "decision-1" });
    expect(consumptions()).toEqual([expect.objectContaining({ toolIdentity: { ...action, decisionNodeId: SEND_STEP } })]);
  });
});

// The email-outreach shape: the send step declares the tool and sits in a subflow definition that the top-level node
// `sender_flow` runs. A publish decision is recorded only for a top-level node that publishes, keyed by that node, so
// the decision that covers the send step is the decision of `sender_flow`.
const OUTREACH_STEP = "sender-send";
const OUTREACH_NODE = "sender_flow";
const OUTREACH_TOOL = "email_outreach_send_initial_start";
const bridgeStep = GRAPH.$referenced_components[SEND_STEP]!;
type Doc = { nodes: Array<{ $component_ref: string }>; $referenced_components: Record<string, Record<string, unknown>> };
function outreachGraph(): Doc {
  const ref = (id: string) => ({ $component_ref: id });
  return {
    component_type: "Flow", id: "outreach", name: "outreach", start_node: ref("start"),
    nodes: [ref("start"), ref("drafts_flow"), ref(OUTREACH_NODE), ref("end")],
    $referenced_components: {
      start: structuredClone(GRAPH.$referenced_components.start!),
      end: structuredClone(GRAPH.$referenced_components.end!),
      drafts_flow: { component_type: "FlowNode", id: "drafts_flow", name: "drafts", subflow: ref("drafting-subflow") },
      "drafting-subflow": { component_type: "Flow", id: "drafting-subflow", name: "drafting", nodes: [ref("drafts-write")],
        $referenced_components: { "drafts-write": { ...structuredClone(bridgeStep), id: "drafts-write", name: "drafts-write" } } },
      [OUTREACH_NODE]: { component_type: "FlowNode", id: OUTREACH_NODE, name: "Test & send",
        subflow: ref("email-delivery-subflow"), metadata: { cinatra: { publishes: true } } },
      "email-delivery-subflow": { component_type: "Flow", id: "email-delivery-subflow", name: "delivery",
        start_node: ref("sender-start"), nodes: [ref("sender-start"), ref(OUTREACH_STEP)],
        $referenced_components: {
          "sender-start": { component_type: "StartNode", id: "sender-start", name: "sender-start" },
          [OUTREACH_STEP]: { ...structuredClone(bridgeStep), id: OUTREACH_STEP, name: OUTREACH_STEP,
            metadata: { cinatra: { tools: [OUTREACH_TOOL, "objects_get"] } } },
        } },
    },
  } as unknown as Doc;
}
/** Binds `doc` as the run's graph and returns a consumption input of the send step over it. */
function bindOutreach(doc: Doc) {
  const text = JSON.stringify(doc);
  const digest = createHash("sha256").update(text).digest("hex");
  h.tables.set(agentRunOutwardActionPolicies, [{ runId: "run-1", orgId: "org-1", executionAttemptId: "attempt-1",
    policy: { ...policy, source: text, sourceSha256: digest, executedSourceSha256: digest, declarationSourceSha256: digest } }]);
  return input({ proof: { ...proofFor(OUTREACH_STEP), sourceSha256: digest, executedSourceSha256: digest,
    declarationSourceSha256: digest }, action: { ...action, toolName: OUTREACH_TOOL } });
}

describe("a tool step nested in a subflow is covered by its top-level publishing node's decision", () => {
  it("admits the send step once after a released decision on the top-level node that runs its subflow", async () => {
    await loadModule();
    const call = bindOutreach(outreachGraph());
    h.tables.set(agentRunPublishDecisions, [decision({ nodeId: OUTREACH_NODE })]);
    const result = await consume(call);
    expect(result).toMatchObject({ consumptionKey: "publish_decision:decision-1", decisionId: "decision-1",
      stepId: OUTREACH_STEP, decisionNodeId: OUTREACH_NODE });
    expect(consumptions()).toEqual([expect.objectContaining({ gateId: "publish_decision:decision-1",
      stepId: OUTREACH_STEP, toolIdentity: { ...action, toolName: OUTREACH_TOOL, decisionNodeId: OUTREACH_NODE } })]);
    await expect(consume(call)).rejects.toMatchObject({ code: "action_person_decision_already_consumed" });
    expect(consumptions()).toHaveLength(1);
  });

  it("refuses a decision on another node: the step itself, or another top-level node", async () => {
    await loadModule();
    const call = bindOutreach(outreachGraph());
    for (const nodeId of [OUTREACH_STEP, "drafts_flow"]) {
      h.tables.set(agentRunPublishDecisions, [decision({ nodeId })]);
      await expect(consume(call)).rejects.toMatchObject({ code: "action_person_decision_missing" });
    }
    expect(consumptions()).toEqual([]);
  });

  it("refuses a step that no top-level node runs, or that more than one runs", async () => {
    await loadModule();
    h.tables.set(agentRunPublishDecisions, [decision({ nodeId: OUTREACH_NODE })]);
    const orphan = outreachGraph();
    orphan.nodes = orphan.nodes.filter((n) => n.$component_ref !== OUTREACH_NODE);
    await expect(consume(bindOutreach(orphan))).rejects.toMatchObject({ code: "action_decision_node_unresolved" });
    const twice = outreachGraph();
    twice.$referenced_components.drafts_flow!.subflow = { $component_ref: "email-delivery-subflow" };
    await expect(consume(bindOutreach(twice))).rejects.toMatchObject({ code: "action_decision_node_ambiguous" });
    expect(consumptions()).toEqual([]);
  });

  it("refuses when the top-level node that runs the step does not publish", async () => {
    await loadModule();
    h.tables.set(agentRunPublishDecisions, [decision({ nodeId: OUTREACH_NODE })]);
    for (const publishes of [undefined, false, "true"]) {
      const doc = outreachGraph();
      doc.$referenced_components[OUTREACH_NODE]!.metadata = publishes === undefined ? {} : { cinatra: { publishes } };
      await expect(consume(bindOutreach(doc))).rejects.toMatchObject({ code: "action_decision_node_not_publishing" });
    }
    expect(consumptions()).toEqual([]);
  });

  // cinatra#6415: an agent's declaration that a step may fail and the run go on never covers a step that acts outward.
  // The compile refuses such a flow; the call refuses a bound graph that still holds one, with a released decision.
  it("refuses a step that declares optional, or sits in a node that does, though its publishing node released", async () => {
    await loadModule();
    h.tables.set(agentRunPublishDecisions, [decision({ nodeId: OUTREACH_NODE })]);
    const optional = { tolerates: ["could_not_run"], defaults: {} };
    const cases: Array<[string, (doc: Doc) => void]> = [
      ["the step itself", (doc) => {
        const refs = doc.$referenced_components["email-delivery-subflow"]!.$referenced_components as Record<string, Record<string, unknown>>;
        (refs[OUTREACH_STEP]!.metadata as { cinatra: Record<string, unknown> }).cinatra.optional = optional;
      }],
      ["a flow between the publishing node and the step", (doc) => {
        doc.$referenced_components["email-delivery-subflow"]!.metadata = { cinatra: { optional } };
      }],
      ["the publishing node itself", (doc) => {
        doc.$referenced_components[OUTREACH_NODE]!.metadata = { cinatra: { publishes: true, optional } };
      }],
      // The compile and the loader read a subflow and a nodes entry written as a bare id.
      ["a nested node that runs the step's flow by a bare id", (doc) => {
        const delivery = doc.$referenced_components["email-delivery-subflow"]!;
        const refs = delivery.$referenced_components as Record<string, Record<string, unknown>>;
        refs["send-flow"] = { component_type: "Flow", id: "send-flow", name: "send-flow", nodes: [{ $component_ref: OUTREACH_STEP }] };
        refs["optional-send"] = { component_type: "FlowNode", id: "optional-send", name: "optional-send", subflow: "send-flow",
          metadata: { cinatra: { optional } } };
        delivery.nodes = [{ $component_ref: "sender-start" }, "optional-send"];
      }],
    ];
    for (const [where, declare] of cases) {
      const doc = outreachGraph();
      declare(doc);
      await expect(consume(bindOutreach(doc)), where).rejects.toMatchObject({ code: "action_decision_node_not_publishing" });
    }
    expect(consumptions()).toEqual([]);
    // The same graph without the declaration is admitted (the first test of this block).
    await expect(consume(bindOutreach(outreachGraph()))).resolves.toMatchObject({ decisionNodeId: OUTREACH_NODE });
  });
});

describe("the reader of a tool step's top-level publishing node (findPublishingAncestor)", () => {
  it("resolves a nested step to its top-level publishing node, a publishing node to itself, and a step outside any publishing node to none", () => {
    expect(findPublishingAncestor(outreachGraph(), OUTREACH_STEP)).toEqual({ kind: "resolved", nodeId: OUTREACH_NODE });
    const doc = outreachGraph();
    doc.$referenced_components[OUTREACH_NODE] = { ...structuredClone(bridgeStep), id: OUTREACH_NODE, name: OUTREACH_NODE,
      metadata: { cinatra: { publishes: true } } };
    expect(findPublishingAncestor(doc, OUTREACH_NODE)).toEqual({ kind: "resolved", nodeId: OUTREACH_NODE });
    expect(findPublishingAncestor(outreachGraph(), "drafts-write")).toEqual({ kind: "not_publishing", nodeId: "drafts_flow" });
    expect(findPublishingAncestor(outreachGraph(), "no-such-step")).toEqual({ kind: "unresolved" });
  });
});

// A step entered twice in one attempt signs the same source-bound proof on both visits, and each visit has its own
// decision. The call names the decision of its own visit (the binding the runtime signed beside the proof); the
// consumption uses exactly that decision.
describe("the decision of the call's own visit (cinatra#3745)", () => {
  // The second visit: a newer released decision of the same run and step, with its own gate task.
  const secondVisit = (over: Row = {}) => decision({ id: "decision-2", gateTaskId: "gate-task-2",
    decidedAt: new Date("2026-11-24T11:30:00Z"), createdAt: new Date("2026-11-24T11:00:00Z"), ...over });
  const bound = (publishDecisionId: unknown, over: Record<string, unknown> = {}) => input({ publishDecisionId, ...over });

  it("a delayed call of the first visit, after the second release, never uses the second visit's decision", async () => {
    await loadModule();
    await consume(bound("decision-1"));
    h.tables.get(agentRunPublishDecisions)!.push(secondVisit({ surfacedValues: JSON.stringify({ subject: "Goodbye" }) }));
    await expect(consume(bound("decision-1"))).rejects.toMatchObject({ code: "action_person_decision_already_consumed" });
    expect(consumptions().map((c) => c.gateId)).toEqual(["publish_decision:decision-1"]);
    // The second visit's own call is served once.
    expect(await consume(bound("decision-2"))).toMatchObject({ decisionId: "decision-2",
      consumptionKey: "publish_decision:decision-2" });
    await expect(consume(bound("decision-2"))).rejects.toMatchObject({ code: "action_person_decision_already_consumed" });
    expect(consumptions().map((c) => c.gateId)).toEqual(["publish_decision:decision-1", "publish_decision:decision-2"]);
  });

  it("a call bound to its own older visit uses that decision, not the newest one", async () => {
    await loadModule();
    h.tables.get(agentRunPublishDecisions)!.push(secondVisit());
    expect(await consume(bound("decision-1"))).toMatchObject({ decisionId: "decision-1" });
    expect(consumptions().map((c) => c.gateId)).toEqual(["publish_decision:decision-1"]);
  });

  it("refuses a binding that names another run's or another step's decision, or no decision of this step", async () => {
    await loadModule();
    h.tables.get(agentRunPublishDecisions)!.push(
      decision({ id: "decision-other-run", runId: "run-2" }),
      decision({ id: "decision-other-step", nodeId: OTHER_STEP, gateTaskId: "gate-task-9" }));
    for (const id of ["decision-other-run", "decision-other-step", "decision-unknown"]) {
      await expect(consume(bound(id)), id).rejects.toMatchObject({ code: "action_decision_binding_mismatch" });
    }
    expect(consumptions()).toEqual([]);
  });

  it("refuses a binding to a decision that is not released", async () => {
    await loadModule();
    h.tables.set(agentRunPublishDecisions, [decision(),
      secondVisit({ status: "parked", decidedBy: null, decidedAt: null })]);
    await expect(consume(bound("decision-2"))).rejects.toMatchObject({ code: "action_person_decision_open" });
    h.tables.set(agentRunPublishDecisions, [decision(), secondVisit({ status: "declined" })]);
    await expect(consume(bound("decision-2"))).rejects.toMatchObject({ code: "action_person_decision_not_affirmative" });
    expect(consumptions()).toEqual([]);
  });

  it("a bound call answers the status of the decision it names", async () => {
    await loadModule();
    const cases: Array<[string, Row, string]> = [
      ["parked", { status: "parked", decidedBy: null, decidedAt: null }, "action_person_decision_open"],
      ["declined", { status: "declined" }, "action_person_decision_not_affirmative"],
      ["expired", { status: "expired", decidedBy: null }, "action_person_decision_not_affirmative"],
      ["run_ended", { status: "run_ended", decidedBy: null }, "action_person_decision_not_affirmative"],
      ["no person", { decidedBy: null }, "action_person_decision_invalid"],
      ["another organization", { orgId: "org-2" }, "action_person_decision_invalid"],
    ];
    for (const [name, over, code] of cases) {
      // The named decision is the older one; a newer released one of the step is never used in its place.
      h.tables.set(agentRunPublishDecisions, [decision(over), secondVisit()]);
      await expect(consume(bound("decision-1")), name).rejects.toMatchObject({ code });
    }
    expect(consumptions()).toEqual([]);
    h.tables.set(agentRunPublishDecisions, [decision(), secondVisit()]);
    expect(await consume(bound("decision-1"))).toMatchObject({ decisionId: "decision-1" });
    await expect(consume(bound("decision-1")), "consumed")
      .rejects.toMatchObject({ code: "action_person_decision_already_consumed" });
    expect(consumptions().map((c) => c.gateId)).toEqual(["publish_decision:decision-1"]);
  });

  it("refuses a binding to a decision of another attempt, or when the step has no decision, as a mismatch", async () => {
    await loadModule();
    for (const over of [{ runGeneration: 1 }, { runGeneration: -1 }]) {
      h.tables.set(agentRunPublishDecisions, [decision(over), secondVisit()]);
      await expect(consume(bound("decision-1")), JSON.stringify(over))
        .rejects.toMatchObject({ code: "action_decision_binding_mismatch" });
    }
    h.tables.set(agentRunPublishDecisions, [decision({ runGeneration: 1 })]);
    await expect(consume(bound("decision-1")), "only row in another attempt")
      .rejects.toMatchObject({ code: "action_decision_binding_mismatch" });
    h.tables.set(agentRunPublishDecisions, []);
    await expect(consume(bound("decision-1")), "no decision").rejects.toMatchObject({ code: "action_decision_binding_mismatch" });
    expect(consumptions()).toEqual([]);
  });

  it("a call with no binding is served when the step has exactly one decision in the attempt", async () => {
    await loadModule();
    expect(await consume(input())).toMatchObject({ decisionId: "decision-1" });
  });

  it("refuses a call with no binding when the step has more than one decision in the attempt", async () => {
    await loadModule();
    h.tables.get(agentRunPublishDecisions)!.push(secondVisit());
    await expect(consume(input())).rejects.toMatchObject({ code: "action_decision_binding_missing" });
    expect(consumptions()).toEqual([]);
  });

  it("refuses a malformed binding before any transaction", async () => {
    await loadModule();
    for (const id of ["", "d\nx", "d".repeat(513), 7, null]) {
      await expect(consume(bound(id)), String(id)).rejects.toMatchObject({ code: "action_decision_input_invalid" });
    }
    expect(h.calls).toEqual([]);
  });
});

// cinatra#4150: a flow that loops back through its publishing step (a test send sent again from the same run). The
// flow's graph carries an edge from the publishing step back to itself, so one attempt visits the step twice. Each
// visit stops at its own publish gate, whose task id is new, and the hold parks a decision under that task id
// (insertParkedDecision, the store's real insert): two cards, two decisions. Each decision is released by a person
// and used once by its own visit's call; the first release never serves the second visit.
describe("a publishing step visited twice in one attempt (cinatra#4150)", () => {
  const loop = structuredClone(graph) as typeof graph & { control_flow_connections: unknown[] };
  loop.control_flow_connections.push({ component_type: "ControlFlowEdge", name: "call_llm_bridge_again",
    from_node: { $component_ref: SEND_STEP }, to_node: { $component_ref: SEND_STEP } });
  const loopSource = JSON.stringify(loop);
  const loopSha = createHash("sha256").update(loopSource).digest("hex");
  const loopProof = { ...proofFor(SEND_STEP), sourceSha256: loopSha, executedSourceSha256: loopSha, declarationSourceSha256: loopSha };
  const visitCall = (publishDecisionId: string, executionAttemptId = loopProof.executionAttemptId) =>
    input({ proof: { ...loopProof, executionAttemptId }, publishDecisionId });
  const park = (gateTaskId: string, surfaced: Record<string, unknown>) => insertParkedDecision({
    orgId: "org-1", runId: "run-1", nodeId: SEND_STEP, gateTaskId, a2aContextId: "ctx", surfacedValues: surfaced,
    declaredRows: [{ input: "planJson", label: "Plan" }],
  });
  const release = (id: string) => {
    const row = h.tables.get(agentRunPublishDecisions)!.find((r) => r.id === id)!;
    Object.assign(row, { status: "released", decidedBy: "user-7", decidedAt: new Date("2026-11-24T12:30:00Z") });
  };

  beforeEach(() => {
    h.tables.set(agentRunOutwardActionPolicies, [{ runId: "run-1", orgId: "org-1", executionAttemptId: "attempt-1",
      policy: { ...policy, sourceSha256: loopSha, executedSourceSha256: loopSha, declarationSourceSha256: loopSha, source: loopSource } }]);
    h.tables.set(agentRunPublishDecisions, []);
  });

  it("parks a new decision for each visit's publish gate, and each is used once by its own visit", async () => {
    await loadModule();
    const first = await park("publish-gate-task-1", { planJson: "plan-1" });
    expect(first.inserted).toBe(true);
    await expect(consume(visitCall(first.decision.id))).rejects.toMatchObject({ code: "action_person_decision_open" });
    release(first.decision.id);
    const firstCall = await consume(visitCall(first.decision.id));
    expect(firstCall).toMatchObject({ decisionId: first.decision.id });
    await expect(consume(visitCall(first.decision.id))).rejects.toMatchObject({ code: "action_person_decision_already_consumed" });

    const second = await park("publish-gate-task-2", { planJson: "plan-2" });
    expect(second.inserted).toBe(true);
    expect(second.decision.id).not.toBe(first.decision.id);
    expect(second.decision.status).toBe("parked");
    expect(second.decision.surfacedValues).toEqual({ planJson: "plan-2" });
    // The second card waits for its own person's answer: the first release does not serve it.
    await expect(consume(visitCall(second.decision.id))).rejects.toMatchObject({ code: "action_person_decision_open" });
    release(second.decision.id);
    expect(await consume(visitCall(second.decision.id))).toMatchObject({ decisionId: second.decision.id });
    await expect(consume(visitCall(second.decision.id))).rejects.toMatchObject({ code: "action_person_decision_already_consumed" });

    expect(h.tables.get(agentRunPublishDecisions)!.map((r) => r.gateTaskId)).toEqual(["publish-gate-task-1", "publish-gate-task-2"]);
    expect(consumptions().map((c) => c.gateId)).toEqual([
      `publish_decision:${first.decision.id}`, `publish_decision:${second.decision.id}`]);
  });

  it("admits plan-1 again on a new card in the same loop, once per release", async () => {
    for (const gate of ["gate-1", "gate-2"]) {
      const { decision } = await park(gate, { planJson: "plan-1" });
      release(decision.id);
      expect(await consume(visitCall(decision.id))).toMatchObject({ decisionId: decision.id });
      await expect(consume(visitCall(decision.id))).rejects.toMatchObject({ code: "action_person_decision_already_consumed" });
    }
  });

  it("refuses plan-1 after retrying a failed run and admits plan-2", async () => {
    const first = await park("gate-1", { planJson: "plan-1" });
    release(first.decision.id);
    await consume(visitCall(first.decision.id));
    const { executionAttemptId } = retryFailedRun();
    const repeat = await park("gate-2", { planJson: "plan-1" });
    release(repeat.decision.id);
    await expect(consume(visitCall(repeat.decision.id, executionAttemptId))).rejects.toMatchObject({ code: "action_already_used_in_run" });
    const changed = await park("gate-3", { planJson: "plan-2" });
    release(changed.decision.id);
    expect(await consume(visitCall(changed.decision.id, executionAttemptId))).toMatchObject({ decisionId: changed.decision.id });
  });

  it("a call that names no visit is refused once the step has two decisions", async () => {
    await loadModule();
    const first = await park("publish-gate-task-1", { planJson: "plan-1" });
    release(first.decision.id);
    const second = await park("publish-gate-task-2", { planJson: "plan-2" });
    release(second.decision.id);
    await expect(consume(input({ proof: loopProof }))).rejects.toMatchObject({ code: "action_decision_binding_missing" });
    expect(consumptions()).toEqual([]);
  });
});

// cinatra#4860: a tool that declares `outward.bind` gets its arguments from the released decision. The host reads the
// decision the call's frame names through the consumption's own checks (run, attempt, bound source, the step's declared
// tool, the decision node, the named decision, its status and organization), finds the one entry of its artifacts rows
// that is the call's item, and takes each fromRow value from a row the card draws: a text row's value, or one column of a
// list row at the item's position in that artifacts row. It uses nothing up. A made-up tool and made-up rows.
describe("the values a bound outward call takes from the released decision (cinatra#4860)", () => {
  const BOUND_TOOL = "example_bound_send";
  const bound = structuredClone(graph);
  bound.$referenced_components[SEND_STEP]!.metadata = { cinatra: { tools: [BOUND_TOOL], publishes: true } };
  const boundSource = JSON.stringify(bound);
  const boundSha = createHash("sha256").update(boundSource).digest("hex");
  const boundProof = (stepId = SEND_STEP) => ({ ...proofFor(stepId), sourceSha256: boundSha, executedSourceSha256: boundSha,
    declarationSourceSha256: boundSha });
  const ITEM = { artifactId: "item-2", representationRevisionId: "rev-2" };
  const ITEMS = [{ artifactId: "item-1", representationRevisionId: "rev-1" }, ITEM];
  const ROWS = [
    { label: "Heading", input: "title" },
    { kind: "list", label: "People", input: "people", columns: [{ label: "Address", field: "address" }] },
    { kind: "artifacts", label: "Items", input: "items" },
  ];
  // Each record of the list row names its item in the field `item`, the key the bound source declares.
  const SURFACED = { title: "A plain heading", people: [{ address: "first@example.test", item: "item-1" },
    { address: "second@example.test", item: "item-2" }], items: ITEMS };
  const FROM_ROW = { heading: { input: "title" }, target: { input: "people", field: "address", key: "item" } };
  const row = (surfaced: unknown = SURFACED, rows: unknown = ROWS, over: Row = {}) =>
    decision({ surfacedValues: JSON.stringify(surfaced), declaredRows: JSON.stringify(rows), ...over });
  const readInput = (over: Record<string, unknown> = {}) => ({ orgId: "org-1", runId: "run-1",
    authority: { orgId: "org-1" }, proof: boundProof(), toolName: BOUND_TOOL, publishDecisionId: "decision-1",
    subject: ITEM, fromRow: FROM_ROW, ...over });
  async function readBound(input: unknown) {
    const mod = await loadModule();
    expect(mod).toHaveProperty("readBoundRunActionValues");
    const read = (mod as unknown as { readBoundRunActionValues: (i: unknown) => Promise<unknown> }).readBoundRunActionValues;
    return read(input);
  }
  const refusal = (input: unknown) => readBound(input).then(() => null, (e: unknown) => (e as { code?: unknown }).code);

  beforeEach(() => {
    h.tables.set(agentRunOutwardActionPolicies, [{ runId: "run-1", orgId: "org-1", executionAttemptId: "attempt-1",
      policy: { ...policy, source: boundSource, sourceSha256: boundSha, executedSourceSha256: boundSha, declarationSourceSha256: boundSha } }]);
    h.tables.set(agentRunPublishDecisions, [row()]);
    // Both items of the artifacts row are revisions this run made, in its organization: the card's island draws the row.
    h.revisions = [{ id: "rev-1", orgId: "org-1", artifactId: "item-1", createdByRunId: "run-1" },
      { id: "rev-2", orgId: "org-1", artifactId: "item-2", createdByRunId: "run-1" }];
    h.revisionWhere = [];
  });

  const belongsTo = { input: "reference" };

  it("reads belongsTo from the stored input without a declared row", async () => {
    h.tables.set(agentRunPublishDecisions, [row({ ...SURFACED, reference: "ref-2" })]);
    const values = await readBound(readInput({ belongsTo })) as Record<string, string>;
    expect(values.belongsTo).toBe("ref-2");
  });

  // red-first-pin: omits belongsTo for an absent, null or blank reference
  it("omits belongsTo for an absent, null or blank reference", async () => {
    for (const reference of [undefined, null, "  \t "]) {
      h.tables.set(agentRunPublishDecisions, [row({ ...SURFACED, reference })]);
      expect(await readBound(readInput({ belongsTo }))).not.toHaveProperty("belongsTo");
    }
  });

  it("refuses a stored reference that is not text", async () => {
    for (const reference of [{ id: "ref-2" }, ["ref-2"], 42, 0, true, false]) {
      h.tables.set(agentRunPublishDecisions, [row({ ...SURFACED, reference })]);
      expect(await refusal(readInput({ belongsTo }))).toBe("action_bound_value_not_text");
    }
  });

  it("refuses malformed reference sources and duplicate belongsTo arguments", async () => {
    for (const source of [null, { input: "" }, { input: "reference", extra: true },
      { get input() { throw new Error("unreadable"); } }]) {
      expect(await refusal(readInput({ belongsTo: source }))).toBe("action_decision_input_invalid");
    }
    expect(await refusal(readInput({ belongsTo, fromRow: { belongsTo: { input: "title" } } })))
      .toBe("action_decision_input_invalid");
  });

  // red-first-pin: refuses a parked or declined decision before reading belongsTo
  it("refuses a parked or declined decision before reading belongsTo", async () => {
    const surfaced = { ...SURFACED, reference: [] };
    h.tables.set(agentRunPublishDecisions, [row(surfaced, ROWS, { status: "parked", decidedBy: null, decidedAt: null })]);
    expect(await refusal(readInput({ belongsTo }))).toBe("action_person_decision_open");
    h.tables.set(agentRunPublishDecisions, [row(surfaced, ROWS, { status: "declined" })]);
    expect(await refusal(readInput({ belongsTo }))).toBe("action_person_decision_not_affirmative");
  });

  // red-first-pin: refuses a fromRow argument over the undrawn reference input
  it("refuses a fromRow argument over the undrawn reference input", async () => {
    h.tables.set(agentRunPublishDecisions, [row({ ...SURFACED, reference: "ref-2" })]);
    expect(await refusal(readInput({ belongsTo, fromRow: { heading: belongsTo } }))).toBe("action_bound_source_missing");
  });

  it("takes a text row's value and a list row's column at the item's position, and uses nothing up", async () => {
    const values = await readBound(readInput());
    expect({ ...(values as object) }).toEqual({ heading: "A plain heading", target: "second@example.test" });
    expect(Object.isFrozen(values)).toBe(true);
    expect(consumptions()).toEqual([]);
    expect(h.calls).toEqual(["guard:content.write", "lock:run:update", "lock:binding:update", "lock:decision:update"]);
  });

  // The island draws an artifacts row only when every revision in it was made by this run, in the run's organization, for
  // that artifact; otherwise it shows "These items could not be shown" for the whole row while Allow stays enabled.
  it("refuses an item whose revision another run made, and reads the proof keyed by organization and run", async () => {
    h.revisions = [h.revisions[0]!, { ...h.revisions[1]!, createdByRunId: "run-other" }];
    expect(await refusal(readInput())).toBe("action_bound_item_not_drawn");
    const asked = new PgDialect().sqlToQuery(h.revisionWhere[0] as SQL);
    expect(asked.params).toEqual(["org-1", "run-1", "rev-1", "rev-2"]);
    // A revision no run recorded as its maker is not drawn either.
    h.revisions = [h.revisions[0]!, { ...h.revisions[1]!, createdByRunId: null }];
    expect(await refusal(readInput())).toBe("action_bound_item_not_drawn");
    expect(consumptions()).toEqual([]);
  });

  it("refuses an item whose revision belongs to another organization, or names another artifact", async () => {
    h.revisions = [h.revisions[0]!, { ...h.revisions[1]!, orgId: "org-2" }];
    expect(await refusal(readInput())).toBe("action_bound_item_not_drawn");
    h.revisions = [h.revisions[0]!, { id: "rev-2", orgId: "org-1", artifactId: "item-9", createdByRunId: "run-1" }];
    expect(await refusal(readInput())).toBe("action_bound_item_not_drawn");
  });

  it("refuses every item of a row in which one entry is not drawable, as the island refuses the whole row", async () => {
    // The first entry of the row was made by another run; the bound item (the second) was made by this run.
    h.revisions = [{ ...h.revisions[0]!, createdByRunId: "run-other" }, h.revisions[1]!];
    expect(await refusal(readInput())).toBe("action_bound_item_not_drawn");
    expect(await refusal(readInput({ subject: ITEMS[0] }))).toBe("action_bound_item_not_drawn");
    // With both made by this run, either item of the row is filled.
    h.revisions[0] = { ...h.revisions[0]!, createdByRunId: "run-1" };
    expect({ ...(await readBound(readInput({ subject: ITEMS[0] })) as object) })
      .toEqual({ heading: "A plain heading", target: "first@example.test" });
  });

  it("refuses an item that is not an entry of the decision's artifacts rows", async () => {
    expect(await refusal(readInput({ subject: { artifactId: "item-2", representationRevisionId: "rev-9" } })))
      .toBe("action_subject_not_released");
    // An item named only in a text row or a list row is no entry of an artifacts row.
    h.tables.set(agentRunPublishDecisions, [row({ ...SURFACED, items: [ITEMS[0]], title: ITEM.artifactId })]);
    expect(await refusal(readInput())).toBe("action_subject_not_released");
  });

  it("refuses an item that is an entry twice, in one artifacts row or in two", async () => {
    h.tables.set(agentRunPublishDecisions, [row({ ...SURFACED, items: [ITEM, ITEMS[0], ITEM],
      people: [{ address: "a" }, { address: "b" }, { address: "c" }] })]);
    expect(await refusal(readInput())).toBe("action_bound_item_duplicate");
    // Two raw entries with the same ids beside the item shift no index silently either.
    h.tables.set(agentRunPublishDecisions, [row({ ...SURFACED, items: [ITEMS[0], ITEMS[0], ITEM],
      people: [{ address: "a" }, { address: "b" }, { address: "c" }] })]);
    expect(await refusal(readInput())).toBe("action_bound_item_duplicate");
    h.tables.set(agentRunPublishDecisions, [row({ ...SURFACED, more: [ITEM] },
      [...ROWS, { kind: "artifacts", label: "More", input: "more" }])]);
    expect(await refusal(readInput())).toBe("action_bound_item_duplicate");
  });

  it("refuses a list row that is shorter or longer than the artifacts row, or holds an entry that is not a record", async () => {
    for (const people of [[{ address: "only@example.test" }], [{ address: "a" }, { address: "b" }, { address: "c" }],
      [{ address: "a" }, "b"], "not a list"]) {
      h.tables.set(agentRunPublishDecisions, [row({ ...SURFACED, people })]);
      expect(await refusal(readInput()), JSON.stringify(people)).toBe("action_bound_list_mismatch");
    }
  });

  // The record at the item's position must name the item: same position AND its key value is the item's artifact id.
  // A list built in another order than the items (equal length) would send one person's text to another person.
  it("refuses a list row whose record at the item's position names another item (a shifted list)", async () => {
    h.tables.set(agentRunPublishDecisions, [row({ ...SURFACED, people: [{ address: "second@example.test", item: "item-2" },
      { address: "first@example.test", item: "item-1" }] })]);
    expect(await refusal(readInput())).toBe("action_bound_record_not_item");
    expect(await refusal(readInput({ subject: ITEMS[0] }))).toBe("action_bound_record_not_item");
    expect(consumptions()).toEqual([]);
  });

  it("refuses a record at the item's position whose key value is missing, blank or not a string", async () => {
    for (const second of [{ address: "second@example.test" }, { address: "second@example.test", item: "" },
      { address: "second@example.test", item: "   " }, { address: "second@example.test", item: 2 },
      { address: "second@example.test", item: ["item-2"] }, { address: "second@example.test", item: { id: "item-2" } }]) {
      h.tables.set(agentRunPublishDecisions, [row({ ...SURFACED, people: [SURFACED.people[0], second] })]);
      expect(await refusal(readInput()), JSON.stringify(second)).toBe("action_bound_record_not_item");
    }
    // An inherited key is no key (the pure read, where a record can carry a prototype).
    const { boundRunActionRowValues } = await loadModule();
    const inherited = Object.assign(Object.create({ item: "item-2" }), { address: "second@example.test" });
    expect(() => boundRunActionRowValues({ declaredRows: ROWS as never,
      surfacedValues: { ...SURFACED, people: [SURFACED.people[0], inherited] } }, ITEM, FROM_ROW))
      .toThrow("action_bound_record_not_item");
  });

  it("refuses a list-row source that names no key, and takes a text row without one", async () => {
    expect(await refusal(readInput({ fromRow: { target: { input: "people", field: "address" } } })))
      .toBe("action_bound_record_not_item");
    expect({ ...(await readBound(readInput({ fromRow: { heading: { input: "title" } } })) as object) })
      .toEqual({ heading: "A plain heading" });
  });

  it("refuses a source that is missing, empty, not drawn by the card or not declared", async () => {
    const cases: Array<[unknown, unknown, Record<string, unknown>, string]> = [
      // The surfaced value of the row is absent, or empty: the card draws nothing for it.
      [{ ...SURFACED, title: undefined }, ROWS, FROM_ROW, "action_bound_source_missing"],
      [{ ...SURFACED, title: "   " }, ROWS, FROM_ROW, "action_bound_source_missing"],
      [{ ...SURFACED, people: [{ address: "a", item: "item-1" }, { other: "b", item: "item-2" }] }, ROWS, FROM_ROW,
        "action_bound_source_missing"],
      // No declared row over the input.
      [SURFACED, ROWS, { heading: { input: "nowhere" } }, "action_bound_source_missing"],
      // An artifacts row, a column the list row does not draw, a text row read as a list and a list row read as text.
      [SURFACED, ROWS, { heading: { input: "items" } }, "action_bound_source_not_drawn"],
      [SURFACED, ROWS, { heading: { input: "items", field: "artifactId" } }, "action_bound_source_not_drawn"],
      [SURFACED, ROWS, { heading: { input: "people", field: "name" } }, "action_bound_source_not_drawn"],
      [SURFACED, ROWS, { heading: { input: "title", field: "address" } }, "action_bound_source_not_drawn"],
      [SURFACED, ROWS, { heading: { input: "people" } }, "action_bound_source_not_drawn"],
      // Two declared rows over one input.
      [SURFACED, [...ROWS, { label: "Again", input: "title" }], FROM_ROW, "action_bound_source_ambiguous"],
    ];
    for (const [surfaced, rows, fromRow, code] of cases) {
      h.tables.set(agentRunPublishDecisions, [row(surfaced, rows)]);
      expect(await refusal(readInput({ fromRow })), JSON.stringify(fromRow)).toBe(code);
    }
  });

  it("passes hostile drawn values on as plain text, and refuses an object where text is expected", async () => {
    const long = "x".repeat(20000);
    const hostile = `"quoted" \\ {"inject":true}\nsecond line\r\n<script>alert(1)</script> \${env} ${long}`;
    h.tables.set(agentRunPublishDecisions, [row({ ...SURFACED, title: hostile,
      people: [{ address: "a", item: "item-1" }, { address: "x\"; DROP TABLE people; --\n", item: "item-2" }] })]);
    const values = await readBound(readInput());
    expect({ ...(values as object) }).toEqual({ heading: hostile, target: "x\"; DROP TABLE people; --\n" });
    for (const surfaced of [{ ...SURFACED, title: { toString: "A heading" } }, { ...SURFACED, title: ["A heading"] },
      { ...SURFACED, people: [{ address: "a", item: "item-1" }, { address: { nested: "b" }, item: "item-2" }] }]) {
      h.tables.set(agentRunPublishDecisions, [row(surfaced)]);
      expect(await refusal(readInput()), JSON.stringify(surfaced)).toBe("action_bound_value_not_text");
    }
  });

  it("refuses with no decision named, and a parked or declined decision, before reading any row", async () => {
    expect(await refusal(readInput({ publishDecisionId: undefined }))).toBe("action_bound_decision_missing");
    h.tables.set(agentRunPublishDecisions, [row(SURFACED, ROWS, { status: "parked", decidedBy: null, decidedAt: null })]);
    expect(await refusal(readInput())).toBe("action_person_decision_open");
    h.tables.set(agentRunPublishDecisions, [row(SURFACED, ROWS, { status: "declined" })]);
    expect(await refusal(readInput())).toBe("action_person_decision_not_affirmative");
  });

  it("refuses a decision of another run, step, attempt or organization", async () => {
    for (const over of [{ runId: "run-2" }, { nodeId: OTHER_STEP }, { runGeneration: 1 }]) {
      h.tables.set(agentRunPublishDecisions, [row(SURFACED, ROWS, over)]);
      expect(await refusal(readInput()), JSON.stringify(over)).toBe("action_decision_binding_mismatch");
    }
    h.tables.set(agentRunPublishDecisions, [row(SURFACED, ROWS, { orgId: "org-2" })]);
    expect(await refusal(readInput())).toBe("action_person_decision_invalid");
    // A call of a step that does not declare the tool.
    h.tables.set(agentRunPublishDecisions, [row()]);
    expect(await refusal(readInput({ toolName: "example_other_send" }))).toBe("step_tool_not_declared");
    expect(consumptions()).toEqual([]);
  });

  // cinatra#4860, per-item single use: a call whose arguments the host filled from the decision (`perItem`) uses up the
  // pair (decision, item). One released decision that drew N items lets exactly one such call per drawn item through.
  describe("one bound call per drawn item (cinatra#4860)", () => {
    const boundAction = { ...action, toolName: BOUND_TOOL, packageName: "@example/dispatch" };
    const itemInput = (over: Record<string, unknown> = {}) => ({ ...input({ proof: boundProof(), action: boundAction }),
      publishDecisionId: "decision-1", subject: ITEM, perItem: true, ...over });
    const wholeInput = (over: Record<string, unknown> = {}) => ({ ...input({ proof: boundProof(), action: boundAction }),
      publishDecisionId: "decision-1", ...over });
    const itemKey = (item: { artifactId: string; representationRevisionId: string }) =>
      `publish_decision:decision-1/item/${JSON.stringify([item.artifactId, item.representationRevisionId])}`;
    const codeOf = (input: unknown) => consume(input).then(() => null, (e: unknown) => (e as { code?: unknown }).code);

    function restart(next = row()) {
      const { generation, executionAttemptId } = retryFailedRun();
      const publishDecisionId = `again-${generation}`;
      h.tables.get(agentRunPublishDecisions)!.push({ ...next, runGeneration: generation, id: publishDecisionId, gateTaskId: `next-${generation}` });
      return { proof: { ...boundProof(), executionAttemptId }, publishDecisionId };
    }

    for (const make of [itemInput, wholeInput]) {
      it(`admits the same revision on a new release in one attempt (${make.name})`, async () => {
        await consume(make());
        h.tables.get(agentRunPublishDecisions)!.push(row(SURFACED, ROWS, { id: "another", gateTaskId: "another-task" }));
        await expect(consume(make({ publishDecisionId: "another" }))).resolves.toMatchObject({ decisionId: "another" });
      });

      it.each(["refused_before_run", "missing", "legacy"] as const)(
        `protects a revision across attempts and only retries a refusal before dispatch (${make.name}, %s)`, async (ending) => {
          const first = await consume(make());
          if (ending === "legacy") delete consumptions()[0]!.outcome;
          else if (ending === "refused_before_run") await first.recordOutcome();
          expect(consumptions()[0]!.outcome ?? null).toBe(ending === "refused_before_run" ? ending : null);
          const refusal = make === itemInput ? "action_bound_item_already_consumed" : "action_person_decision_already_consumed";
          expect(await codeOf(make())).toBe(refusal);
          const again = restart();
          expect(await codeOf(make(again))).toBe(ending === "refused_before_run" ? null : "action_already_used_in_run");
          if (ending !== "refused_before_run") {
            expect(await codeOf(make === itemInput ? wholeInput(again) : itemInput(again))).toBe(
              "action_already_used_in_run");
          }
        });
    }

    it.each([
      { first: null, second: 1 },
      { first: 1, second: null },
    ])("treats a missing generation as current after a restart ($first then $second)", async ({ first, second }) => {
      const { executionAttemptId } = retryFailedRun();
      const proof = { ...boundProof(), executionAttemptId };
      h.tables.set(agentRunPublishDecisions, [row(SURFACED, ROWS, { runGeneration: first })]);
      await consume(itemInput({ proof }));
      h.tables.get(agentRunPublishDecisions)!.push(row(SURFACED, ROWS,
        { id: "another", gateTaskId: "another-task", runGeneration: second }));
      expect(await codeOf(itemInput({ proof, publishDecisionId: "another" }))).toBeNull();
    });

    it("still refuses an item sent before the first restart after a second restart", async () => {
      await consume(itemInput());
      await consume(itemInput({ ...restart(), subject: ITEMS[0] }));
      expect(await codeOf(itemInput(restart()))).toBe("action_already_used_in_run");
    });

    it("two releases racing for one revision in one attempt admit both calls", async () => {
      h.lockRuns = true;
      h.tables.get(agentRunPublishDecisions)!.push(row(SURFACED, ROWS, { id: "another", gateTaskId: "another-task" }));
      const codes = await Promise.all([codeOf(itemInput()), codeOf(itemInput({ publishDecisionId: "another" }))]);
      expect(codes).toEqual([null, null]);
    });

    it("only the item refused before dispatch can be retried in a mixed batch", async () => {
      await consume(itemInput({ subject: ITEMS[0] }));
      const second = await consume(itemInput());
      await second.recordOutcome();
      const again = restart();
      expect(await codeOf(itemInput({ ...again, subject: ITEMS[0] }))).toBe("action_already_used_in_run");
      expect(await codeOf(itemInput(again))).toBeNull();
    });

    it("admits a changed revision but refuses the unchanged neighbour", async () => {
      await consume(wholeInput());
      const changed = { ...ITEM, representationRevisionId: "rev-3" };
      h.revisions.push({ id: "rev-3", orgId: "org-1", artifactId: ITEM.artifactId, createdByRunId: "run-1" });
      const again = restart(row({ ...SURFACED, items: [ITEMS[0], changed] }));
      expect(await codeOf(itemInput({ ...again, subject: changed }))).toBeNull();
      expect(await codeOf(itemInput({ ...again, subject: ITEMS[0] }))).toBe("action_already_used_in_run");
    });

    it("a whole card with an absent row keeps the filled revision used and admits its replacement", async () => {
      const rows = [...ROWS, { kind: "artifacts", label: "Other", input: "other" }];
      h.tables.set(agentRunPublishDecisions, [row({ items: [ITEM] }, rows)]);
      await consume(wholeInput());
      expect(await codeOf(itemInput(restart(row({ items: [ITEM] }, rows))))).toBe("action_already_used_in_run");
      // The item gets a new revision; the release after the next retry shows that one.
      const changed = { ...ITEM, representationRevisionId: "rev-3" };
      h.revisions.push({ id: "rev-3", orgId: "org-1", artifactId: ITEM.artifactId, createdByRunId: "run-1" });
      expect(await codeOf(itemInput({ ...restart(row({ items: [changed] }, rows)), subject: changed }))).toBeNull();
    });

    const values = { title: SURFACED.title, people: SURFACED.people };
    it.each([
      { name: "items then values", first: row(), next: row(values) },
      { name: "values then items", first: row(values), next: row() },
      { name: "only one list entry changed", first: row(values),
        next: row({ ...values, people: [values.people[0], { ...values.people[1], item: "changed" }] }) },
      { name: "no own value for the declared row", first: row({ title: "First" }),
        next: row({ extra: "First" }, [{ label: "Missing", input: "toString" }]), skipHistory: true },
      { name: "nothing comparable on either card", first: row({}, []), next: row({}, []), skipHistory: true },
      { name: "nothing comparable on the earlier card", first: row({}, []), next: row(values) },
    ])("allows a different release with $name", async ({ first, next, skipHistory }) => {
      h.tables.set(agentRunPublishDecisions, [first]);
      await consume(wholeInput());
      const again = restart(next);
      const reads = h.decisionWhere.length;
      expect(await codeOf(wholeInput(again))).toBeNull();
      if (skipHistory) expect(h.decisionWhere).toHaveLength(reads + 1); // Only the call's own decision read.
      expect(await codeOf(wholeInput(again))).toBe("action_person_decision_already_consumed");
    });

    it("ignores a declared row with no own value and undeclared data when comparing the remaining values", async () => {
      h.tables.set(agentRunPublishDecisions, [row({ ...values, extra: "unused" }, ROWS.slice(0, 2))]);
      await consume(wholeInput());
      const again = restart(row(values, [...ROWS, { label: "Absent", input: "toString" }]));
      expect(await codeOf(wholeInput(again))).toBe("action_already_used_in_run");
      h.tables.get(agentRunPublishDecisions)!.push(row({ ...values, title: "Changed" }, ROWS,
        { runGeneration: 1, id: "changed", gateTaskId: "changed" }));
      expect(await codeOf(wholeInput({ ...again, publishDecisionId: "changed" }))).toBeNull();
    });

    it.each([
      { name: "named then unnamed", first: row(), firstSubject: ITEM,
        next: row({ items: [ITEMS[0]] }), nextSubject: null },
      { name: "unnamed then named", first: row({ items: [ITEM] }), firstSubject: null,
        next: row(), nextSubject: ITEMS[0] },
      { name: "both named", first: row(), firstSubject: ITEM, next: row(), nextSubject: ITEMS[0] },
    ])("compares whole calls by the items they cover ($name)", async ({ first, firstSubject, next, nextSubject }) => {
      h.tables.set(agentRunPublishDecisions, [first]);
      await consume(wholeInput({ subject: firstSubject }));
      const again = restart(next);
      h.tables.get(agentRunPublishDecisions)!.push(row(SURFACED, ROWS,
        { runGeneration: 1, id: "repeat", gateTaskId: "repeat" }));
      expect(await codeOf(wholeInput({ ...again, publishDecisionId: "repeat", subject: nextSubject ? ITEM : null })))
        .toBe("action_already_used_in_run");
      expect(await codeOf(wholeInput({ ...again, subject: nextSubject }))).toBeNull();
    });

    it("an earlier whole call naming one item leaves the other item open", async () => {
      await consume(wholeInput({ subject: ITEM }));
      const again = restart();
      expect(await codeOf(itemInput(again))).toBe("action_already_used_in_run");
      expect(await codeOf(itemInput({ ...again, subject: ITEMS[0] }))).toBeNull();
    });

    it("a new whole call naming one item compares only that item", async () => {
      await consume(itemInput());
      const again = restart();
      expect(await codeOf(wholeInput({ ...again, subject: ITEM }))).toBe("action_already_used_in_run");
      expect(await codeOf(wholeInput({ ...again, subject: ITEMS[0] }))).toBeNull();
    });

    it("keeps equal approved values used without closing another publishing step", async () => {
      h.tables.set(agentRunPublishDecisions, [decision()]);
      await consume(wholeInput());
      const again = restart(decision());
      const other = structuredClone(bound) as Doc;
      other.nodes.push({ $component_ref: OTHER_STEP });
      other.$referenced_components[OTHER_STEP]!.metadata = { cinatra: { tools: [BOUND_TOOL], publishes: true } };
      const source = JSON.stringify(other);
      const hash = createHash("sha256").update(source).digest("hex");
      const hashes = { sourceSha256: hash, executedSourceSha256: hash, declarationSourceSha256: hash };
      h.tables.get(agentRunOutwardActionPolicies)![0]!.policy = { ...policy, source, ...hashes };
      h.tables.get(agentRunPublishDecisions)!.push(decision({ nodeId: OTHER_STEP, id: "other", runGeneration: 1 }));
      expect(await codeOf(wholeInput({ publishDecisionId: "other", proof: { ...again.proof, ...hashes, stepId: OTHER_STEP } }))).toBeNull();
      expect(await codeOf(wholeInput({ ...again, proof: { ...again.proof, ...hashes } }))).toBe("action_already_used_in_run");
    });

    it("a failed outcome write leaves the revision closed", async () => {
      const first = await consume(itemInput());
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      h.fail = Error("offline");
      const { recordPreDispatchRefusal } = await import("@/lib/outward-call-outcome");
      try {
        await recordPreDispatchRefusal(first.recordOutcome);
        expect(warn).toHaveBeenCalled();
      } finally {
        warn.mockRestore();
        h.fail = null;
      }
      expect(await codeOf(itemInput(restart()))).toBe("action_already_used_in_run");
    });

    it.each([
      { answer: { structuredContent: { ok: false } } },
      { answer: { isError: true, content: [{ type: "text", text: "failed" }] } },
      { answer: { code: "tool_error" } },
      { answer: { content: [{ type: "text", text: '{"code":"tool_error"}' }] } },
      { answer: { structuredContent: { code: "tool_error" } } },
    ])("keeps the item used after dispatch wraps $answer", async ({ answer }) => {
      // An error told in words goes on as it is; every other answer is wrapped as a value.
      expect(await publish(() => answer)).toEqual("isError" in answer ? answer : {
        content: [{ type: "text", text: JSON.stringify(answer) }],
        structuredContent: answer,
      });
      expect(consumptions()[0]!.outcome).toBeNull();
      expect(await codeOf(itemInput(restart()))).toBe("action_already_used_in_run");
    });

    async function publish(handler: () => unknown) {
      const registry = await import("@/lib/extension-mcp-registry");
      const { dispatchAuthorizedExtensionPrimitive } = await import("@/lib/extension-authorized-dispatch");
      const { observeOutwardCall } = await import("@/lib/outward-call-outcome");
      const first = await consume(itemInput());
      const registration = { name: BOUND_TOOL, packageName: boundAction.packageName, resolvedVersion: "1", handler };
      const live = vi.spyOn(registry, "listExtensionMcpTools").mockReturnValue([registration]);
      try {
        return await observeOutwardCall(first.recordOutcome)(() =>
          dispatchAuthorizedExtensionPrimitive({
            kind: "extension-default", name: registration.name, packageName: registration.packageName,
            version: registration.resolvedVersion, registration,
          }, ITEM));
      } finally {
        live.mockRestore();
      }
    }

    async function reloadOutcomes() {
      await loadModule();
      const first = await import("@/lib/outward-call-outcome");
      vi.resetModules();
      const second = await import("@/lib/outward-call-outcome");
      expect(second).not.toBe(first);
      expect(second.observeOutwardCall).not.toBe(first.observeOutwardCall);
      return { first, second };
    }

    it("reopens the item after a pre-dispatch refusal on the next release only", async () => {
      const { recordPreDispatchRefusal } = await import("@/lib/outward-call-outcome");
      const release = await consume(itemInput());
      await recordPreDispatchRefusal(release.recordOutcome);
      expect(consumptions()[0]!.outcome).toBe("refused_before_run");
      expect(await codeOf(itemInput())).toBe("action_bound_item_already_consumed");
      expect(await codeOf(itemInput(restart()))).toBeNull();
    });

    it.each([false, true])("reopens after a registration refusal (separate module copies: %s)", async (reload) => {
      const { dispatchAuthorizedExtensionPrimitive } = await import("@/lib/extension-authorized-dispatch");
      const { observeOutwardCall } = reload ? (await reloadOutcomes()).second : await import("@/lib/outward-call-outcome");
      const release = await consume(itemInput());
      await expect(observeOutwardCall(release.recordOutcome)(() =>
        dispatchAuthorizedExtensionPrimitive({
          kind: "extension-default", name: BOUND_TOOL, packageName: boundAction.packageName, version: "1",
        }, ITEM))).rejects.toThrow("no authorized registration");
      expect(consumptions()[0]!.outcome).toBe("refused_before_run");
      expect(await codeOf(itemInput(restart()))).toBeNull();
    });

    it.each([true, false])("keeps the sent item used when a nested call refuses (own release: %s)", async (released) => {
      const { dispatchPlannedExtensionMcpTool } = await import("@/lib/extension-edge-bound-serving");
      const { observeOutwardCall } = await import("@/lib/outward-call-outcome");
      const failure = Object.assign(new Error("refused"), { code: "tool_error" });
      const sent: unknown[] = [];
      await expect(publish(async () => {
        sent.push(ITEM);
        const dispatch = () => dispatchPlannedExtensionMcpTool({
          expected: "default",
          tool: { name: BOUND_TOOL, packageName: boundAction.packageName, handler: () => { throw failure; } },
        }, ITEMS[0]);
        if (!released) return dispatch();
        const second = await consume(itemInput({ subject: ITEMS[0] }));
        return observeOutwardCall(second.recordOutcome)(dispatch);
      })).rejects.toBe(failure);
      expect(sent).toEqual([ITEM]);
      expect(consumptions().map((entry) => entry.outcome ?? null)).toEqual(released ? [null, null] : [null]);
      const again = restart();
      expect(await codeOf(itemInput(again))).toBe("action_already_used_in_run");
      if (released) expect(await codeOf(itemInput({ ...again, subject: ITEMS[0] }))).toBe("action_already_used_in_run");
    });

    describe("a cached refusal across handler calls", () => {
      const a = ITEMS[0]!;
      const b = ITEM;
      const c = { artifactId: "item-3", representationRevisionId: "rev-3" };
      const surfaced = { ...SURFACED, items: [a, b, c] };
      let failure: Error;
      const refuse = () => { throw failure; };

      beforeEach(() => {
        failure = Object.assign(new Error("refused"), { code: "tool_error" });
        h.tables.set(agentRunPublishDecisions, [row(surfaced)]);
        h.revisions.push({ id: "rev-3", orgId: "org-1", artifactId: c.artifactId, createdByRunId: "run-1" });
      });

      async function prepare(subject: typeof ITEM) {
        const { dispatchPlannedExtensionMcpTool } = await import("@/lib/extension-edge-bound-serving");
        const { observeOutwardCall } = await import("@/lib/outward-call-outcome");
        const release = await consume(itemInput({ subject }));
        const observe = observeOutwardCall(release.recordOutcome);
        return (handler: () => unknown) => observe(() => dispatchPlannedExtensionMcpTool({
          expected: "default", tool: { name: BOUND_TOOL, packageName: boundAction.packageName, handler },
        }, subject));
      }

      async function checkUsed(count: number) {
        expect(consumptions().map((entry) => entry.outcome ?? null)).toEqual(Array(count).fill(null));
        const again = restart(row(surfaced));
        for (const subject of surfaced.items.slice(0, count)) {
          expect(await codeOf(itemInput({ ...again, subject }))).toBe("action_already_used_in_run");
        }
      }

      it("keeps both independent items used", async () => {
        for (const subject of [a, b]) {
          const call = await prepare(subject);
          await expect(call(refuse)).rejects.toBe(failure);
        }
        await checkUsed(2);
      });

      it("keeps the caller used when it passes on the refusal", async () => {
        const outer = await prepare(a);
        const inner = await prepare(b);
        await expect(outer(() => inner(refuse))).rejects.toBe(failure);
        await checkUsed(2);
      });

      it("keeps both items used when the callers use separate module copies", async () => {
        const outer = await prepare(a);
        await reloadOutcomes();
        const inner = await prepare(b);
        await expect(outer(() => inner(refuse))).rejects.toBe(failure);
        await checkUsed(2);
      });

      it.each(["error", "reason"])("keeps both items used when the outer throws a refusal returned in %s", async (field) => {
        const outer = await prepare(a);
        const inner = await prepare(b);
        await expect(outer(async () => {
          const answer = await inner(() => ({ [field]: failure })) as Record<string, Error>;
          throw answer[field];
        })).rejects.toBe(failure);
        await checkUsed(2);
      });

      it("keeps the caller used when it catches the refusal and throws the same object itself", async () => {
        const outer = await prepare(a);
        const inner = await prepare(b);
        await expect(outer(async () => {
          await expect(inner(refuse)).rejects.toBe(failure);
          refuse();
        })).rejects.toBe(failure);
        await checkUsed(2);
      });

      it("keeps both parallel children and their caller used", async () => {
        const outer = await prepare(a);
        const left = await prepare(b);
        const right = await prepare(c);
        await expect(outer(async () => {
          const [first, second] = await Promise.allSettled([left(refuse), right(refuse)]);
          expect(second.status).toBe("rejected");
          if (first.status === "rejected") throw first.reason;
        })).rejects.toBe(failure);
        await checkUsed(3);
      });

      it("keeps a late throw and a later independent throw used after the caller returns", async () => {
        const outer = await prepare(a);
        const inner = await prepare(b);
        let started!: () => void;
        const running = new Promise<void>((resolve) => { started = resolve; });
        let resume!: () => void;
        const gate = new Promise<void>((resolve) => { resume = resolve; });
        let pending!: Promise<unknown>;
        await outer(async () => {
          pending = inner(async () => { started(); await gate; refuse(); });
          await Promise.race([running, pending]);
          return { ok: true };
        });
        expect(consumptions().map((entry) => entry.outcome ?? null)).toEqual([null, null]);
        resume();
        await expect(pending).rejects.toBe(failure);
        const later = await prepare(c);
        await expect(later(refuse)).rejects.toBe(failure);
        await checkUsed(3);
      });
    });

    it.each(["handler", "serialization", "plain throw"])("keeps the item used after a %s failure", async (stage) => {
      const failure = new Error("failed");
      if (stage !== "plain throw") Object.assign(failure, { code: "tool_error" });
      await expect(publish(() => {
        if (stage === "serialization") return { toJSON() { throw failure; } };
        throw failure;
      })).rejects.toBe(failure);
      expect(consumptions()[0]!.outcome).toBeNull();
      expect(await codeOf(itemInput(restart()))).toBe("action_already_used_in_run");
    });

    it("keeps both thrown tool_error and returned isError items used", async () => {
      const { observeOutwardCall } = await import("@/lib/outward-call-outcome");
      const returned = await consume(itemInput({ subject: ITEMS[0] }));
      const thrown = await consume(itemInput());
      await observeOutwardCall(returned.recordOutcome)(() => ({
        isError: true, structuredContent: { code: "tool_error" },
      }));
      const observe = observeOutwardCall(thrown.recordOutcome);
      const failure = Object.assign(new Error("failed"), { code: "tool_error" });
      await expect(observe(() => { throw failure; })).rejects.toBe(failure);
      const again = restart();
      expect(await codeOf(itemInput(again))).toBe("action_already_used_in_run");
      expect(await codeOf(itemInput({ ...again, subject: ITEMS[0] }))).toBe("action_already_used_in_run");
    });

    it("lets each drawn item through once: N items, N calls, each under its own key", async () => {
      expect(await codeOf(itemInput({ subject: ITEMS[0] }))).toBeNull();
      expect(await codeOf(itemInput({ subject: ITEMS[1] }))).toBeNull();
      expect(consumptions().map((c) => c.gateId)).toEqual([itemKey(ITEMS[0]!), itemKey(ITEMS[1]!)]);
      expect(consumptions()[1]!.toolIdentity).toEqual({ ...boundAction, decisionNodeId: SEND_STEP, subject: ITEMS[1],
        perItem: true });
    });

    it("refuses a second call for the same item with its own code, and records nothing more", async () => {
      await consume(itemInput());
      expect(await codeOf(itemInput())).toBe("action_bound_item_already_consumed");
      expect(consumptions().map((c) => c.gateId)).toEqual([itemKey(ITEM)]);
      // The other drawn item still goes through once.
      await consume(itemInput({ subject: ITEMS[0] }));
      expect(await codeOf(itemInput({ subject: ITEMS[0] }))).toBe("action_bound_item_already_consumed");
      expect(consumptions()).toHaveLength(2);
    });

    it("of two parallel calls for one item exactly one commits; the primary key refuses the other", async () => {
      let waiting = 0; let open!: () => void;
      const both = new Promise<void>((resolve) => { open = resolve; });
      h.barrier = { arrive: async () => { if (++waiting === 2) open(); await both; } };
      const results = await Promise.allSettled([consume(itemInput()), consume(itemInput())]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason)
        .toMatchObject({ code: "action_bound_item_already_consumed" });
      expect(consumptions().map((c) => c.gateId)).toEqual([itemKey(ITEM)]);
    });

    it("of two parallel calls for one item under the run row's lock, the second reads the first's row and is refused", async () => {
      h.lockRuns = true;
      const results = await Promise.allSettled([consume(itemInput()), consume(itemInput())]);
      expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
      expect((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason)
        .toMatchObject({ code: "action_bound_item_already_consumed" });
      expect(consumptions()).toHaveLength(1);
    });

    it("refuses an item the card did not draw, or not of this decision, in the transaction that would use it up", async () => {
      h.revisions = [h.revisions[0]!, { ...h.revisions[1]!, createdByRunId: "run-other" }];
      expect(await codeOf(itemInput())).toBe("action_bound_item_not_drawn");
      h.revisions[1] = { ...h.revisions[1]!, createdByRunId: "run-1" };
      expect(await codeOf(itemInput({ subject: { artifactId: "item-2", representationRevisionId: "rev-9" } })))
        .toBe("action_subject_not_released");
      expect(await codeOf(itemInput({ publishDecisionId: "decision-of-another-run" }))).toBe("action_decision_binding_mismatch");
      h.tables.set(agentRunPublishDecisions, [row(SURFACED, ROWS, { runId: "run-2" })]);
      expect(await codeOf(itemInput())).toBe("action_decision_binding_mismatch");
      expect(consumptions()).toEqual([]);
    });

    it("refuses a per-item call that names no decision or no item, before any transaction", async () => {
      expect(await codeOf(itemInput({ publishDecisionId: undefined }))).toBe("action_bound_decision_missing");
      expect(await codeOf(itemInput({ subject: null }))).toBe("action_subject_missing");
      expect(h.calls).toEqual([]);
    });

    it("a decision used per item refuses a whole-decision call, and a decision used whole refuses every per-item call", async () => {
      await consume(itemInput());
      expect(await codeOf(wholeInput())).toBe("action_person_decision_already_consumed");
      expect(await codeOf(wholeInput({ subject: ITEMS[0] }))).toBe("action_person_decision_already_consumed");
      expect(consumptions().map((c) => c.gateId)).toEqual([itemKey(ITEM)]);
      h.tables.set(artifactReviewActionConsumptions, []);
      await consume(wholeInput());
      expect(await codeOf(itemInput())).toBe("action_person_decision_already_consumed");
      expect(await codeOf(itemInput({ subject: ITEMS[0] }))).toBe("action_person_decision_already_consumed");
      expect(consumptions().map((c) => c.gateId)).toEqual(["publish_decision:decision-1"]);
    });

    it("a used item stays used: nothing gives it back, so a retry after a failed send is refused", async () => {
      await consume(itemInput());
      // The tool's send fails after the consumption committed. Nothing in the store releases the pair; a retry of the
      // same item is refused, and only the items not yet used remain.
      expect(await codeOf(itemInput())).toBe("action_bound_item_already_consumed");
      expect((await consume(itemInput({ subject: ITEMS[0] }))).consumptionKey).toBe(itemKey(ITEMS[0]!));
      const mod = await loadModule();
      expect(Object.keys(mod).filter((name) => /release|unconsume|give/i.test(name))).toEqual([]);
    });
  });
});
