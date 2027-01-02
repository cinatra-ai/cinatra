import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { PgDialect } from "drizzle-orm/pg-core";
import { agentRuns } from "../schema";
import { deserializeRun } from "../agent-run-serde";

// Only external persistence, queue and identity-reading ports are replaced.
// The real dispatcher, coordinator, system authority mint, ActorContext
// builder and the declared findings projection (cinatra#4424) execute. The
// CMS snapshot read-back left with slice S3 of cinatra#3862 leg 7. No run or
// queue job exists.
const ports = vi.hoisted(() => ({
  reads: [] as unknown[][],
  producer: {} as Record<string, unknown>,
  updateResults: [] as unknown[][],
  writes: [] as { values: Record<string, unknown>; condition?: unknown }[],
  created: [] as { input: Record<string, unknown>; authority: unknown }[],
  role: "member" as "member" | undefined,
  createFailure: null as Error | null,
  // cinatra#7756: the items chosen at the start, as the producing run stores them.
  storedChoice: null as string | null,
  queued: vi.fn(),
  // cinatra#4264 B1b: the drain delivers a Regenerate repair under ONE claim of
  // its repair row (a pooled client's advisory lock): the keys another drain
  // holds, what the claim fake did, and the pooled clients it released.
  claims: new Set<string>(),
  claimEvents: [] as string[],
  clientsReleased: 0,
  // cinatra#6007: the lineages whose declared review decision an escalation carried.
  carried: [] as string[],
}));
vi.mock("server-only", () => ({}));
// cinatra#4312 — an escalation CASes the repair and, in ONE transaction, carries a
// declared review's latest decision; the transaction runs on this same fake, and the
// carrier (proven against a real database in
// lifecycle-c-w11-picture-regenerate-parks-run-3035.integration.test.ts) is inert.
vi.mock("../lifecycle-repair-store", async (orig) => ({
  ...(await orig<typeof import("../lifecycle-repair-store")>()),
  carryDeclaredReviewDecision: async (_tx: unknown, lineageId: string) => { ports.carried.push(lineageId); return null; },
}));
vi.mock("../db", () => ({
  // The claim of a Regenerate repair: a pooled client's advisory lock. A key in
  // `ports.claims` is held by another drain.
  agentBuilderPool: {
    connect: async () => ({
      query: async (text: string, params: unknown[]) => {
        const key = String(params[0]);
        if (text === "SELECT pg_try_advisory_lock(hashtext($1)) AS locked") {
          const locked = !ports.claims.has(key);
          if (locked) ports.claims.add(key);
          ports.claimEvents.push(locked ? `claim ${key}` : `held elsewhere ${key}`);
          return { rows: [{ locked }] };
        }
        if (text === "SELECT pg_advisory_unlock(hashtext($1))") {
          ports.claims.delete(key);
          ports.claimEvents.push(`release ${key}`);
          return { rows: [{}] };
        }
        throw new Error(`Unexpected pooled query: ${text}`);
      },
      release: () => { ports.clientsReleased += 1; },
    }),
  },
  db: {
    async transaction(this: unknown, fn: (tx: unknown) => Promise<unknown>) { return fn(this); },
    select: (fields?: Record<string, unknown>) => {
      if (fields?.anchor) {
        expect(fields).toEqual({ anchor: agentRuns.launchScopeAnchor });
        return { from: (table: unknown) => {
          expect(table).toBe(agentRuns);
          return { where: (condition: Parameters<PgDialect["sqlToQuery"]>[0]) => {
            const { params } = new PgDialect().sqlToQuery(condition);
            const id = params[0];
            if (id !== "producer-original") throw new Error("Unexpected run read-back");
            expect(params).toEqual([id, "repair-org"]);
            const anchor = { v: 1, kind: "team", id: "repair-team" };
            return { limit: async () => [{ anchor }] };
          } };
        } };
      }
      // cinatra#7756: the items chosen at the start of the run it repairs, by that run.
      if (fields?.contextPicks) {
        expect(fields).toEqual({ contextPicks: agentRuns.contextPicks });
        return { from: (table: unknown) => {
          expect(table).toBe(agentRuns);
          return { where: (condition: Parameters<PgDialect["sqlToQuery"]>[0]) => {
            const { params } = new PgDialect().sqlToQuery(condition);
            const id = params[0];
            if (id !== "producer-original") throw new Error("Unexpected run read-back");
            expect(params).toEqual([id, "repair-org"]);
            return { limit: async () => [{ contextPicks: ports.storedChoice }] };
          } };
        } };
      }
      const result = ports.reads.shift();
      if (!result) throw new Error("Unexpected database read");
      const query = {
        from: () => query, where: () => query, orderBy: () => query,
        limit: async () => result,
      };
      return query;
    },
    update: () => {
      const query = {
        set: (values: Record<string, unknown>) => {
          ports.writes.push({ values });
          return query;
        },
        where: (condition: unknown) => {
          ports.writes.at(-1)!.condition = condition;
          return query;
        },
        returning: async () => {
          const result = ports.updateResults.shift();
          if (!result) throw new Error("Unexpected database write");
          return result;
        },
      };
      return query;
    },
  },
}));
vi.mock("../store", (orig) => ({
  readAgentRunLaunchScopeAnchor: async (id: string, orgId: string) => {
    const store = await orig<typeof import("../store")>();
    return store.readAgentRunLaunchScopeAnchor(id, orgId);
  },
  createAgentRun: async (input: Record<string, unknown>, authority: unknown) => {
    if (ports.createFailure) {
      const failure = ports.createFailure;
      ports.createFailure = null;
      throw failure;
    }
    ports.created.push({ input, authority });
    return { id: input.id, orgId: input.orgId, runBy: input.runBy, status: input.initialStatus };
  },
  createAgentRunPendingInput: () => { throw new Error("Unexpected pending-input creation"); },
  readAgentRunById: async (id: string) => {
    if (id !== "producer-original") throw new Error("Unexpected run read-back");
    return deserializeRun({ ...ports.producer, id, orgId: "repair-org", launchScopeAnchor: { v: 1, kind: "team", id: "repair-team" } } as typeof agentRuns.$inferSelect);
  },
  recordRunLifecycleMoment: () => { throw new Error("Unexpected moment write"); },
  transitionRunStatus: () => { throw new Error("Unexpected transition"); },
  RunTransitionError: class extends Error {},
}));
vi.mock("@/lib/auth-session", () => ({
  resolveOrgRoleForUser: vi.fn(async () => ports.role),
}));
vi.mock("@/lib/better-auth-db", () => ({
  readOrgsWithTeamsForUser: async () => [{ id: "repair-org", teams: [] }],
  readProjectGrantsForUser: async () => [],
  readUserIsPlatformAdmin: async () => false,
}));
vi.mock("@/lib/agent-run-enqueue", () => ({
  enqueueAgentRun: ports.queued,
}));

import { dispatchPendingProducerRepairs, repairRunId } from "../lifecycle-repair-dispatch-store";
import { resolveOrgRoleForUser } from "@/lib/auth-session";

// Source-contract fixtures with the root Flow inputs of the two adopted
// content producers, under made-up names. A missing default makes the ROOT
// input required, independently
// of StartNode setup metadata. These are small schema fixtures, not run proof.
const producerContracts = [
  {
    "label": "Drupal",
    "packageName": "@example/content-node-agent",
    "rootInputs": [
      {
        "title": "instanceId",
        "type": "string"
      },
      {
        "title": "nodeId",
        "type": "string"
      },
      {
        "title": "nodeBundle",
        "type": "string"
      },
      {
        "title": "nodeStatus",
        "type": "string"
      },
      {
        "title": "instructions",
        "type": "string"
      },
      {
        "title": "cinatra_run_id",
        "type": "string",
        "default": ""
      }
    ],
    "originalInputs": {
      "instanceId": "cms-site",
      "nodeId": "content-42",
      "nodeBundle": "article",
      "nodeStatus": "draft",
      "instructions": "Old producing instructions"
    },
    "resourceType": "node"
  },
  {
    "label": "WordPress",
    "packageName": "@example/site-editor-agent",
    "rootInputs": [
      {
        "title": "instanceId",
        "type": "string"
      },
      {
        "title": "postId",
        "type": "string"
      },
      {
        "title": "postType",
        "type": "string"
      },
      {
        "title": "postStatus",
        "type": "string"
      },
      {
        "title": "instructions",
        "type": "string"
      },
      {
        "title": "cinatra_run_id",
        "type": "string",
        "default": ""
      }
    ],
    "originalInputs": {
      "instanceId": "cms-site",
      "postId": "content-42",
      "postType": "page",
      "postStatus": "draft",
      "instructions": "Old producing instructions"
    },
    "resourceType": "page"
  }
] as const;

const currentFinding = { id: "finding-current", path: "title", message: "Use the current reviewed title", severity: "minor" };
function pendingRepair(overrides: Record<string, unknown> = {}) {
  return {
    id: "repair-current", orgId: "repair-org", gateId: "gate-current", lineageId: "lineage-current",
    attempt: 2, baseArtifactId: "artifact-base", baseRepresentationRevisionId: "revision-base",
    expectedBaseRevisionId: "revision-base", producerRunId: "producer-original",
    route: "producer_repair", status: "requested", continuationMode: "async_effects_gated",
    continuationAddress: null, findings: [currentFinding], ...overrides,
  };
}
function arrangeProducer(input: unknown, overrides: Record<string, unknown> = {}, lifecycleConfig?: string | null) {
  const row = pendingRepair();
  const template: Record<string, unknown> = { id: "template-producing", packageName: "@any-vendor/repair-producer" };
  if (lifecycleConfig !== undefined) template.lifecycleConfig = lifecycleConfig;
  ports.producer = { templateId: "template-producing", runBy: "human-origin", oboCeiling: null,
    inputParams: typeof input === "string" ? input : JSON.stringify(input), ...overrides };
  ports.reads = [[row], [ports.producer], [template], [],
    // cinatra#6007: the end of a repair whose requester lost access reads the
    // repair run (4th read, above), then the lineage root gate and the reviewed
    // run it names. Left unread by every other path.
    [{ runId: "run-reviewed" }], [{ status: "stopped", runBy: "human-origin" }]];
  ports.updateResults = [[{ id: row.id, lineageId: row.lineageId }]];
  return row;
}
/** The compiled lifecycle a CMS producer persists once it declares its findings
 * input (`cinatra.lifecycle.repairFindingsInput`, cinatra#4424). */
const DECLARES_INSTRUCTIONS = JSON.stringify({ repairCapable: true, repairFindingsInput: { input: "instructions" } });
/** The generic findings text (`buildRepairFindingsText`), spelled out so this
 * file pins the wording a CMS producer's prompt reads. */
const FINDINGS_TEXT = "A reviewer requested changes to the work you produced. Apply the following requested changes:"
  + "\n\n1. Use the current reviewed title (field: title)";
function deliveredRequest() {
  return { kind: "lifecycle_repair_request", repairId: "repair-current", gateId: "gate-current", lineageId: "lineage-current",
    attempt: 2, baseTarget: { artifactId: "artifact-base", representationRevisionId: "revision-base" },
    expectedBaseRevisionId: "revision-base", findings: [currentFinding], continuationMode: "async_effects_gated",
    continuationAddress: null, originatingRunBy: "human-origin" };
}
function inputParams() {
  return ports.created[0].input.inputParams as Record<string, unknown>;
}
function schemaForRoot(contract: typeof producerContracts[number]) {
  const properties = Object.fromEntries(contract.rootInputs.map((input) => [input.title, { type: input.type }]));
  const required = contract.rootInputs.filter((input) => !("default" in input)).map((input) => input.title);
  return z.fromJSONSchema({ type: "object", properties, required, additionalProperties: true });
}

beforeEach(() => {
  ports.producer = { inputParams: "{}" };
  ports.reads = []; ports.updateResults = []; ports.writes = []; ports.created = [];
  ports.role = "member"; ports.createFailure = null; ports.storedChoice = null;
  ports.claims = new Set(); ports.claimEvents = []; ports.clientsReleased = 0; ports.carried = [];
  vi.clearAllMocks();
});

describe("repair start inputs satisfy the actual producing root contracts", () => {
  for (const contract of producerContracts) {
    it(`${contract.label}: retains every required start input and passes standard root-schema validation`, async () => {
      const original = { ...contract.originalInputs, customProducerOption: { untouched: ["value"] } };
      arrangeProducer(original, {}, DECLARES_INSTRUCTIONS);
      const result = await dispatchPendingProducerRepairs();
      expect(result).toMatchObject({ dispatched: 1, failed: 0, escalated: 0 });
      const parsed = schemaForRoot(contract).safeParse(inputParams());
      expect(parsed.success).toBe(true);
      expect(inputParams()).toMatchObject({ ...original, instructions: expect.any(String) });
      expect(inputParams().customProducerOption).toEqual(original.customProducerOption);
    });

    it(`${contract.label}: the consumed instructions use fresh findings instead of inherited old instructions`, async () => {
      arrangeProducer({ ...contract.originalInputs, lifecycleRepairRequest: { repairId: "previous-repair", findings: [{ message: "Stale previous finding" }] } },
        {}, DECLARES_INSTRUCTIONS);
      await dispatchPendingProducerRepairs();
      const delivered = inputParams();
      expect(delivered.instructions).toBe(FINDINGS_TEXT);
      expect(delivered.instructions).not.toContain("Old producing instructions");
      expect(delivered.instructions).not.toContain("Stale previous finding");
      expect(delivered).not.toHaveProperty("task");
      expect(delivered.lifecycleRepairRequest).toMatchObject({ repairId: "repair-current", attempt: 2, findings: [currentFinding] });
    });

    it(`${contract.label}: fresh CMS instructions also satisfy the root when the producer recorded none, on the declared projection`, async () => {
      const original = { ...contract.originalInputs } as Record<string, unknown>;
      delete original.instructions;
      arrangeProducer(original, {}, DECLARES_INSTRUCTIONS);
      await dispatchPendingProducerRepairs();
      expect(schemaForRoot(contract).safeParse(inputParams()).success).toBe(true);
      expect(inputParams().instructions).toBe(FINDINGS_TEXT);
      expect(inputParams().instructions).toContain(currentFinding.message);
      expect(inputParams()).not.toHaveProperty("task");
    });

    it(`${contract.label}: a producer that declares its findings input gets the findings there`, async () => {
      const original = { ...contract.originalInputs, customProducerOption: { untouched: ["value"] } };
      arrangeProducer(original, {}, DECLARES_INSTRUCTIONS);
      const result = await dispatchPendingProducerRepairs();
      expect(result).toMatchObject({ dispatched: 1, failed: 0, escalated: 0 });
      const expected = { ...original, instructions: FINDINGS_TEXT, lifecycleRepairRequest: deliveredRequest() };
      expect(JSON.stringify(inputParams())).toBe(JSON.stringify(expected));
      expect(inputParams().instructions).not.toContain("Old producing instructions");
      expect(schemaForRoot(contract).safeParse(inputParams()).success).toBe(true);
    });

    it(`${contract.label}: root requirements reject a missing field or wrong type and allow the defaulted run id to be omitted`, () => {
      const schema = schemaForRoot(contract);
      expect(schema.safeParse(contract.originalInputs).success).toBe(true);
      const missing = { ...contract.originalInputs } as Record<string, unknown>;
      delete missing.instanceId;
      expect(schema.safeParse(missing).success).toBe(false);
      expect(schema.safeParse({ ...contract.originalInputs, instructions: 123 }).success).toBe(false);
    });
  }

  it("keeps a non-CMS producer's custom input contract unchanged, with the newest typed request", async () => {
    const original = { bespokeValue: { nested: true }, instructions: "Non-CMS producer instructions", task: "Own task", lifecycleRepairRequest: { repairId: "old" } };
    arrangeProducer(original);
    await dispatchPendingProducerRepairs();
    expect(inputParams()).toMatchObject({ bespokeValue: original.bespokeValue, instructions: original.instructions, task: original.task,
      lifecycleRepairRequest: { repairId: "repair-current", findings: [currentFinding] } });
  });

  it("a producer that declares nothing gets a byte-identical dispatch: its own inputs plus the typed request", async () => {
    const original = { bespokeValue: { nested: true }, instructions: "Non-CMS producer instructions", task: "Own task" };
    for (const lifecycleConfig of [undefined, null, JSON.stringify({ repairCapable: true }), "{not json",
      JSON.stringify({ repairCapable: true, repairFindingsInput: { input: "lifecycleRepairRequest" } }),
      JSON.stringify({ repairCapable: true, repairFindingsInput: "instructions" })]) {
      ports.created = [];
      arrangeProducer(original, {}, lifecycleConfig);
      await dispatchPendingProducerRepairs();
      expect(JSON.stringify(inputParams())).toBe(JSON.stringify({ ...original, lifecycleRepairRequest: deliveredRequest() }));
    }
  });

  it("a declared input named like a run field reaches only inputParams, never the run's authority", async () => {
    for (const name of ["orgId", "runBy", "templateId", "parentRunId", "parentOboCeiling", "idempotencyKey"]) {
      ports.created = [];
      arrangeProducer({ custom: "retained" }, {}, JSON.stringify({ repairFindingsInput: { input: name } }));
      await dispatchPendingProducerRepairs();
      const created = ports.created[0].input;
      expect(created).toMatchObject({ orgId: "repair-org", runBy: "human-origin", templateId: "template-producing",
        parentRunId: "producer-original", parentOboCeiling: null, idempotencyKey: "lifecycle-repair:repair-current" });
      expect(inputParams()[name]).toBe(FINDINGS_TEXT);
      expect(inputParams().lifecycleRepairRequest).toEqual(deliveredRequest());
    }
  });

  it("a producer of CMS inputs that declares nothing gets, byte for byte, its own inputs plus the typed request", async () => {
    const original = { instanceId: "cms-site", instructions: "Old producing instructions", custom: { kept: true } };
    for (const lifecycleConfig of [undefined, null, JSON.stringify({ repairCapable: true })]) {
      ports.created = [];
      arrangeProducer(original, {}, lifecycleConfig);
      expect(await dispatchPendingProducerRepairs()).toMatchObject({ dispatched: 1, failed: 0, escalated: 0 });
      expect(JSON.stringify(inputParams())).toBe(JSON.stringify({ ...original, lifecycleRepairRequest: deliveredRequest() }));
      expect(inputParams()).not.toHaveProperty("task");
    }
  });

  it("a declared input replaces whatever value of any type the producing run recorded under that name", async () => {
    for (const recorded of [123, { nested: "old" }, ["old"], null, true]) {
      ports.created = [];
      arrangeProducer({ instructions: recorded, custom: "retained" }, {}, DECLARES_INSTRUCTIONS);
      await dispatchPendingProducerRepairs();
      expect(JSON.stringify(inputParams())).toBe(JSON.stringify({ instructions: FINDINGS_TEXT, custom: "retained",
        lifecycleRepairRequest: deliveredRequest() }));
    }
  });
});

describe("the items chosen at the start of the repaired run (cinatra#7756)", () => {
  it("creates the repair run with the items chosen for the run it repairs, and with none when none were chosen", async () => {
    const choice = JSON.stringify({ brandVoice: [{ artifactId: "voice-b" }] });
    for (const stored of [choice, null]) {
      ports.created = [];
      ports.storedChoice = stored;
      arrangeProducer({ custom: "retained" });
      await dispatchPendingProducerRepairs();
      expect(ports.created).toHaveLength(1);
      expect(ports.created[0].input).toMatchObject({ parentRunId: "producer-original", contextPicks: stored });
    }
  });
});

describe("input data cannot become repair authorization", () => {
  it("keeps the server's human, organization, authority, producer and OBO ceiling outside inherited input data", async () => {
    const parentCeiling = { marker: "original-parent-ceiling" };
    arrangeProducer({ instructions: "Old", orgId: "forged-org", runBy: "forged-user", authority: "forged-authority", parentRunId: "forged-parent",
      launchScopeAnchor: { v: 1, kind: "workspace" } },
      { oboCeiling: JSON.stringify(parentCeiling) });
    await dispatchPendingProducerRepairs();
    const created = ports.created[0];
    expect(created.input).toMatchObject({ orgId: "repair-org", runBy: "human-origin", parentRunId: "producer-original",
      parentOboCeiling: parentCeiling, templateId: "template-producing", idempotencyKey: "lifecycle-repair:repair-current", launchProducer: "lifecycle_repair",
      launchScopeAnchor: { v: 1, kind: "team", id: "repair-team" } });
    const authority = created.authority as { orgId: string; can: (capability: string) => boolean };
    expect(authority.orgId).toBe("repair-org");
    expect(authority.can("run.execute")).toBe(true);
    expect(authority.can("content.write")).toBe(false);
    expect(ports.queued).toHaveBeenCalledOnce();
    const [job, options] = ports.queued.mock.calls[0];
    expect(job.runId).toBe(repairRunId("repair-current"));
    expect(options.jobId).not.toContain(":");
    expect(options.actorContext).toMatchObject({ principalType: "HumanUser", principalId: "human-origin", organizationId: "repair-org" });
    expect(resolveOrgRoleForUser).toHaveBeenCalledWith("repair-org", "human-origin");
  });

  it("refuses a revoked originating human before any run or queue effect", async () => {
    arrangeProducer({ runBy: "forged-user" }); ports.role = undefined;
    const result = await dispatchPendingProducerRepairs();
    expect(result).toMatchObject({ escalated: 1, dispatched: 0, failed: 0 });
    expect(ports.created).toHaveLength(0); expect(ports.queued).not.toHaveBeenCalled();
    // cinatra#6007: the repair ends as "its requester lost access", owing no
    // notice, and no review decision is carried for the removed person.
    expect(ports.writes).toHaveLength(1);
    expect(ports.writes[0].values.status).toBe("escalated");
    expect(String(ports.writes[0].values.changeSummary)).toContain("its requester lost access");
    expect(ports.writes[0].values.endedNotice).toBe("none");
    expect(ports.carried).toEqual([]);
    expect(ports.reads).toHaveLength(0);
  });

  it("refuses missing originating human even if inherited input data names one", async () => {
    arrangeProducer({ runBy: "forged-user" }, { runBy: null });
    const result = await dispatchPendingProducerRepairs();
    expect(result.escalated).toBe(1); expect(ports.created).toHaveLength(0); expect(ports.queued).not.toHaveBeenCalled();
  });

  it("keeps checkpointed delivery on its existing escalation road", async () => {
    ports.reads = [[pendingRepair({ continuationMode: "checkpointed" })]];
    ports.updateResults = [[{ id: "repair-current" }]];
    const result = await dispatchPendingProducerRepairs();
    expect(result.escalated).toBe(1); expect(ports.created).toHaveLength(0); expect(ports.queued).not.toHaveBeenCalled();
  });

  it("a Regenerate repair is delivered under its claim through this mock: claimed, read again, escalated, released", async () => {
    const row = pendingRepair({ continuationMode: "checkpointed", regenerateNodeId: "write_draft" });
    // The pending select, then the claimed re-read of the same repair.
    ports.reads = [[row], [row]];
    ports.updateResults = [[{ lineageId: "lineage-current" }]];
    const result = await dispatchPendingProducerRepairs();
    expect(result).toMatchObject({ escalated: 1, dispatched: 0, failed: 0, raced: 0 });
    expect(ports.claimEvents).toEqual([
      "claim lifecycle-repair-dispatch::repair-current",
      "release lifecycle-repair-dispatch::repair-current",
    ]);
    expect(ports.clientsReleased).toBe(1);
    expect(ports.reads).toHaveLength(0);
    expect(ports.writes.map((write) => write.values.status)).toEqual(["escalated"]);
    expect(ports.created).toHaveLength(0); expect(ports.queued).not.toHaveBeenCalled();
  });

  it("does not create a second run when the deterministic repair already exists", async () => {
    arrangeProducer({ custom: "retained" }); ports.reads[3] = [{ id: repairRunId("repair-current") }];
    const result = await dispatchPendingProducerRepairs();
    expect(result.dispatched).toBe(1); expect(ports.created).toHaveLength(0); expect(ports.queued).toHaveBeenCalledOnce();
  });

  it("enqueues an existing deterministic run of a declaring producer as it is: the run start binds its findings input", async () => {
    arrangeProducer({ custom: "retained" }, {}, DECLARES_INSTRUCTIONS); ports.reads[3] = [{ id: repairRunId("repair-current") }];
    const result = await dispatchPendingProducerRepairs();
    expect(result.dispatched).toBe(1); expect(ports.created).toHaveLength(0); expect(ports.queued).toHaveBeenCalledOnce();
    // The only write is the requested-to-dispatched CAS of the repair row.
    expect(ports.writes.map((write) => write.values)).toEqual([expect.objectContaining({ status: "dispatched" })]);
  });

  it("retains the requested-to-dispatched CAS rather than overwriting a concurrent decision", async () => {
    arrangeProducer({ custom: "retained" }); ports.updateResults = [[]];
    const result = await dispatchPendingProducerRepairs();
    expect(result).toMatchObject({ dispatched: 0, raced: 1 });
    const condition = ports.writes[0].condition as Parameters<PgDialect["sqlToQuery"]>[0];
    expect(new PgDialect().sqlToQuery(condition).params).toEqual(["repair-current", "requested"]);
  });

  it("isolates a failed creation so the next pending repair still dispatches", async () => {
    const first = pendingRepair({ id: "repair-first" });
    const second = pendingRepair({ id: "repair-second" });
    const producer = { templateId: "template-producing", runBy: "human-origin", oboCeiling: null, inputParams: JSON.stringify({ custom: "retained" }) };
    const template = { id: "template-producing", packageName: "@any-vendor/repair-producer" };
    ports.reads = [[first, second], [producer], [template], [], [producer], [template], []];
    ports.updateResults = [[{ id: "repair-second" }]];
    ports.createFailure = new Error("Isolated external persistence failure");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await dispatchPendingProducerRepairs()).toMatchObject({ failed: 1, dispatched: 1 });
      expect(ports.created).toHaveLength(1);
      expect(ports.created[0].input.id).toBe(repairRunId("repair-second"));
      expect(ports.queued).toHaveBeenCalledOnce();
      expect(error).toHaveBeenCalledOnce();
    } finally { error.mockRestore(); }
  });

  for (const invalid of ["{malformed", "[]"]) {
    it(`does not inherit authorization or arbitrary fields from unreadable recorded params: ${invalid}`, async () => {
      arrangeProducer(invalid);
      expect(await dispatchPendingProducerRepairs()).toMatchObject({ dispatched: 1, failed: 0 });
      expect(ports.created[0].input.launchScopeAnchor).toEqual({ v: 1, kind: "team", id: "repair-team" });
      expect(Object.keys(inputParams())).toEqual(["lifecycleRepairRequest"]);
      expect(ports.created[0].input.runBy).toBe("human-origin");
    });
  }
});
