/**
 * A FLOW STEP SAVES MANY RECORDS OF ONE DECLARED TYPE (cinatra#5668), each one
 * exactly as the single save writes one.
 *
 * `objects_save_many` checks every record with the objects port's single save
 * before the first write, then writes each, in order, through the host's own
 * objects save handler, under the actor the route builds for `objects_save`:
 * the run owner's org role and the run's OBO ceiling included. So a run
 * anchored to a scope writes its rows in that scope and cannot overwrite a row
 * outside it, through either tool alike.
 *
 * Drives the real route, the real run binding, the real argument preparation,
 * the real scoped dispatch, the real objects port, the real objects save
 * handler and the real resource kernel. Test doubles: the run store reads, the
 * bridge auth, the actor builder and the membership read, the run-authority
 * mint, the run's resolved package, the type claims, the registry's answer for
 * the one made-up type, the object store's read and write, two app-layer write
 * gates and the audit sink. Every package and type is a made-up one under the
 * scope `example-org`.
 *
 *   pnpm exec vitest run src/app/api/agents/passthrough/__tests__/passthrough-objects-save-many-5668.test.ts
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";

const AGENT = "@example-org/example-agent";
const ARTIFACTS = "@example-org/example-artifacts";
const TYPE = `${ARTIFACTS}:entry`;
const OTHER_TYPE = "@example-org/other-artifacts:entry";

const h = vi.hoisted(() => {
  class RunStepToolPolicyRefusal extends Error {
    constructor(readonly code: string) { super(code); this.name = "RunStepToolPolicyRefusal"; }
  }
  return {
    RunStepToolPolicyRefusal,
    readAgentRunById: vi.fn(),
    readAgentRunByContextId: vi.fn(),
    verifyRunExecutedSource: vi.fn(),
    upsert: vi.fn(),
    getObjectById: vi.fn(),
    handlerActors: [] as Record<string, unknown>[],
  };
});

vi.mock("server-only", () => ({}));
vi.mock("@cinatra-ai/agents", () => ({
  publishCallAllowed: async () => true,
  readAgentRunById: h.readAgentRunById,
  readAgentRunByContextId: h.readAgentRunByContextId,
}));
vi.mock("@cinatra-ai/agents/store", () => ({
  verifyRunExecutedSource: h.verifyRunExecutedSource,
  isRunExecutedSourceCurrent: async () => true,
  readRunStepToolPolicy: async () => ({ source: "bound-source-under-test" }),
  readTrustedOptionalModelStep: () => false,
  readCurrentRunStepToolPolicy: async () => ({ source: "bound-source-under-test" }),
  assertRunStepToolAllowed: () => ({ kind: "undeclared" }),
  RunStepToolPolicyRefusal: h.RunStepToolPolicyRefusal,
}));
vi.mock("@/lib/org-write/run-authority-mint", () => ({
  mintRunWriteAuthorityForMcp: vi.fn(async () => Object.freeze({ authority: "run-authority-under-test" })),
}));
vi.mock("@cinatra-ai/a2a", () => ({ resolveLatestWayflowGateTaskId: vi.fn(async () => null) }));
vi.mock("@cinatra-ai/llm/actor-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@cinatra-ai/llm/actor-context")>()),
  withActorContext: (_ctx: unknown, fn: () => unknown) => fn(),
}));
vi.mock("@/lib/wayflow-bridge-auth", () => ({ isAuthorizedBridgeRequest: () => true }));
vi.mock("@/lib/authz/build-actor-context-from-run", () => ({
  buildActorContextFromRun: vi.fn(async () => ({
    principalType: "HumanUser",
    principalId: "user-1",
    organizationId: "org-1",
    platformRole: "member",
  })),
  resolveRunOwnerMembershipOrgRole: vi.fn(async () => "org_owner"),
}));
vi.mock("@/lib/extension-run-package", () => ({
  resolveRunExtensionContext: async () => ({
    packageName: AGENT,
    packageVersion: "1.0.0",
    cinatra: {
      apiVersion: "cinatra.ai/v1",
      kind: "agent",
      dependencies: [{
        packageName: ARTIFACTS,
        kind: "artifact",
        edgeType: "runtime",
        versionConstraint: { kind: "semver-range", range: "^1.0.0" },
        requirement: "required",
      }],
    },
  }),
}));
vi.mock("@/lib/objects/artifact-claim-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/objects/artifact-claim-store")>()),
  readArtifactTypeClaimsForOrg: () => [TYPE, OTHER_TYPE].map((objectTypeId) => ({
    id: `claim-${objectTypeId}`,
    scope: "platform",
    objectTypeId,
    claimKind: "dedicated",
    status: "active",
    extensionPackage: objectTypeId.split(":")[0],
    extensionVersion: "1.0.0",
    generation: 1,
  })),
}));
vi.mock("@cinatra-ai/objects/registry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@cinatra-ai/objects/registry")>();
  const definition = (type: string) => ({
    type,
    category: "record",
    description: "A made-up record",
    identityKey: (d: Record<string, unknown>) => (typeof d.key === "string" ? d.key : null),
  });
  const held: Record<string, unknown> = { [TYPE]: definition(TYPE), [OTHER_TYPE]: definition(OTHER_TYPE) };
  return {
    ...actual,
    objectTypeRegistry: new Proxy(actual.objectTypeRegistry, {
      get: (target, key) =>
        key === "resolve" ? (typeId: string) => held[typeId] ?? null : Reflect.get(target, key),
    }),
  };
});
vi.mock("@/lib/objects-store", () => ({
  upsertObjectAndEnqueue: h.upsert,
  getObjectById: h.getObjectById,
  listObjectsByFilter: vi.fn(() => []),
  resolveObjectIdsByAnchorNodeUuids: vi.fn(() => []),
  softDeleteObject: vi.fn(),
}));
vi.mock("@/lib/objects/claim-activation-gate", () => ({
  assertActivatedTypePayloadValid: () => {},
  typeHasActiveDedicatedClaim: () => false,
}));
vi.mock("@/lib/objects/draftable-lock-gate", () => ({ assertDraftableWriteAllowed: async () => {} }));
vi.mock("@/lib/primitive-handlers", () => ({
  collectAllPrimitiveHandlers: async () => {
    const { handlers } = await import("@cinatra-ai/objects/mcp-handlers");
    return {
      objects_save: (request: { actor: Record<string, unknown> }) => {
        h.handlerActors.push(request.actor);
        return handlers.objects_save(request as never);
      },
    };
  },
}));
vi.mock("@/lib/authz/audit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authz/audit")>()),
  logAuditEvent: async () => {},
}));

const ATTEST_KEY = "step-attest-key-under-test";
const CTX = "ctx-run-1";
const NODE = "flow-step-node-1";
const TEAM_CEILING = [
  { tier: "team", id: "team-1" },
  { tier: "organization", id: "org-1" },
];
const RUN = {
  id: "run-1",
  orgId: "org-1",
  runBy: "user-1",
  templateId: "tpl-1",
  packageVersion: "1.0.0",
  oboCeiling: TEAM_CEILING as unknown,
};
const SOURCE = {
  sourceSha256: "b".repeat(64),
  executedSourceSha256: "c".repeat(64),
  declarationSourceSha256: "d".repeat(64),
};
const VERIFIED_SOURCE = Object.freeze({ contextId: CTX, stepId: NODE, executionAttemptId: "attempt-1", ...SOURCE });
const ATTEST_BEFORE = process.env.CINATRA_CONTEXT_ATTEST_KEY;

/** A row the run owner owns, outside the team the run is anchored to. */
const USER_OWNED_ROW = {
  id: "row-taken",
  type: TYPE,
  data: { key: "taken" },
  orgId: "org-1",
  ownerLevel: "user",
  ownerId: "user-1",
  visibility: "private",
  projectId: null,
  version: 3,
  deletedAt: null,
};

function sourceHeaders(): Record<string, string> {
  const expiry = Math.floor(Date.now() / 1000) + 300;
  const attempt = VERIFIED_SOURCE.executionAttemptId;
  const sig = createHmac("sha256", ATTEST_KEY)
    .update(`s2\n${CTX}\n${NODE}\n${attempt}\n${SOURCE.sourceSha256}\n${SOURCE.executedSourceSha256}\n${SOURCE.declarationSourceSha256}\n${expiry}`)
    .digest("hex");
  return {
    "x-cinatra-step-node": NODE,
    "x-cinatra-execution-attempt": attempt,
    "x-cinatra-step-attestation": `s2:${expiry}:${sig}`,
    "x-cinatra-raw-source": SOURCE.sourceSha256,
    "x-cinatra-executed-source": SOURCE.executedSourceSha256,
    "x-cinatra-declaration-source": SOURCE.declarationSourceSha256,
  };
}

function call(tool: string, input: unknown): Request {
  return new Request("http://localhost:3000/api/agents/passthrough", {
    method: "POST",
    headers: { "content-type": "application/json", "x-cinatra-a2a-context-id": CTX, ...sourceHeaders() },
    body: JSON.stringify({ tool, input, agent_run_id: RUN.id }),
  });
}

const saveOne = (data: Record<string, unknown>) => call("objects_save", { typeHint: TYPE, rawData: data });
const saveMany = (items: unknown, type: string = TYPE) => call("objects_save_many", { type, items });

type Upserted = { id: string; data: Record<string, unknown>; ownerLevel: string; ownerId: string; runId?: string };
const upserted = (): Upserted[] => h.upsert.mock.calls.map((c) => (c[0] as { upsertInput: Upserted }).upsertInput);

let POST: typeof import("@/app/api/agents/passthrough/route").POST;
beforeAll(async () => {
  ({ POST } = await import("@/app/api/agents/passthrough/route"));
}, 120_000);

beforeEach(() => {
  RUN.oboCeiling = TEAM_CEILING;
  h.handlerActors.length = 0;
  h.readAgentRunById.mockReset().mockImplementation(async () => ({ ...RUN }));
  h.readAgentRunByContextId.mockReset().mockImplementation(async (ctx: string) => (ctx === CTX ? { ...RUN } : null));
  h.verifyRunExecutedSource.mockReset().mockResolvedValue(VERIFIED_SOURCE);
  h.getObjectById.mockReset().mockReturnValue(null);
  h.upsert.mockReset().mockImplementation((input: { upsertInput: Record<string, unknown> }) => ({
    ...input.upsertInput,
    version: 1,
    changeSetId: "cs-1",
  }));
  process.env.CINATRA_CONTEXT_ATTEST_KEY = ATTEST_KEY;
});

afterEach(() => {
  if (ATTEST_BEFORE === undefined) delete process.env.CINATRA_CONTEXT_ATTEST_KEY;
  else process.env.CINATRA_CONTEXT_ATTEST_KEY = ATTEST_BEFORE;
});

afterAll(() => {
  vi.resetModules();
});

describe("a run anchored to a scope: objects_save and objects_save_many write alike", () => {
  it("hands the save handler the same actor, the run owner's org role and the run's ceiling included", async () => {
    expect((await POST(saveOne({ key: "a" }))).status).toBe(200);
    expect((await POST(saveMany([{ key: "b" }]))).status).toBe(200);
    expect(h.handlerActors).toHaveLength(2);
    const [single, many] = h.handlerActors;
    expect(single).toMatchObject({ orgRole: "org_owner", oboCeiling: TEAM_CEILING });
    // The batch writes under that very actor, with the bound run added.
    expect(many).toEqual({ ...single, runId: RUN.id });
  });

  it("creates a new record in the run's anchored scope, not the user's, through either tool", async () => {
    expect((await POST(saveOne({ key: "a" }))).status).toBe(200);
    const res = await POST(saveMany([{ key: "b" }]));
    expect(res.status).toBe(200);
    expect(upserted().map((u) => [u.ownerLevel, u.ownerId])).toEqual([
      ["team", "team-1"],
      ["team", "team-1"],
    ]);
  });

  it("refuses, through either tool, to overwrite a user-owned row outside that scope", async () => {
    h.getObjectById.mockReturnValue(USER_OWNED_ROW);
    const single = await POST(saveOne({ key: "taken" }));
    const many = await POST(saveMany([{ key: "taken" }]));
    expect(single.status).toBe(500);
    expect(many.status).toBe(500);
    const singleError = ((await single.json()) as { error: string }).error;
    expect(((await many.json()) as { error: string }).error).toBe(
      `objects_save_many: item 0 was not saved, the 0 before it were: ${singleError}`,
    );
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it("saves nothing for a run without a valid stored scope (cinatra#7659)", async () => {
    RUN.oboCeiling = null;
    for (const call of [saveOne({ key: "a" }), saveMany([{ key: "b" }])]) {
      const res = await POST(call);
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: "run_scope_missing" });
    }
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it("lets the same run owner overwrite that row through either tool when the run is that person's own", async () => {
    RUN.oboCeiling = [{ tier: "user", id: "user-1" }, { tier: "organization", id: "org-1" }];
    h.getObjectById.mockReturnValue(USER_OWNED_ROW);
    expect((await POST(saveOne({ key: "taken" }))).status).toBe(200);
    expect((await POST(saveMany([{ key: "taken" }]))).status).toBe(200);
    expect(upserted().map((u) => [u.ownerLevel, u.ownerId])).toEqual([
      ["user", "user-1"],
      ["user", "user-1"],
    ]);
  });
});

describe("the origin a flow step saves under (cinatra#6464)", () => {
  const sources = () => h.upsert.mock.calls.map((c) => (c[0] as { upsertInput: { source: unknown } }).upsertInput.source);

  it("stores the row as written by the agent, through either tool, and leaves the source of the call as it was", async () => {
    expect((await POST(saveOne({ key: "a" }))).status).toBe(200);
    expect((await POST(saveMany([{ key: "b" }]))).status).toBe(200);
    expect(sources()).toEqual(["agent", "agent"]);
    // Authorization and audit read this one: how the call came in.
    expect(h.handlerActors.map((a) => a.source)).toEqual(["a2a", "a2a"]);
  });

  it("takes no origin from the call: not from the input, the record or the body", async () => {
    const forged = { source: "worker", storedSource: "worker" };
    const send = (extraInput: Record<string, unknown>) => POST(new Request("http://localhost:3000/api/agents/passthrough", {
      method: "POST",
      headers: { "content-type": "application/json", "x-cinatra-a2a-context-id": CTX, ...sourceHeaders() },
      body: JSON.stringify({
        tool: "objects_save",
        input: { typeHint: TYPE, rawData: { key: "a", ...forged }, ...extraInput },
        agent_run_id: RUN.id,
        ...forged,
        actor: forged,
      }),
    }));
    // Fields of the record and of the body name no origin.
    expect((await send({})).status).toBe(200);
    expect(sources()).toEqual(["agent"]);
    // The save takes no field of that name: the call is refused, nothing is written.
    for (const extra of [{ source: "worker" }, { storedSource: "worker" }, { actor: forged }]) {
      expect((await send(extra)).status).toBe(500);
    }
    expect(sources()).toEqual(["agent"]);
  });
});

describe("objects_save_many: what one call saves", () => {
  it("saves the records in order, each bound to the run, and names what it saved", async () => {
    const res = await POST(saveMany([{ key: "a" }, { key: "b" }, { key: "c" }]));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { type: string; saved: { objectId: string; isNew: boolean }[] };
    expect(body.type).toBe(TYPE);
    expect(upserted().map((u) => u.data.key)).toEqual(["a", "b", "c"]);
    expect(upserted().map((u) => u.data.cinatraAgentRunId)).toEqual([RUN.id, RUN.id, RUN.id]);
    expect(body.saved.map((s) => s.objectId)).toEqual(upserted().map((u) => u.id));
    expect(body.saved.every((s) => s.isNew === true)).toBe(true);
  });

  it("saves a later record with the identity of an earlier one onto the same object, as two single saves do", async () => {
    const res = await POST(saveMany([{ key: "a", n: 1 }, { key: "a", n: 2 }]));
    expect(res.status).toBe(200);
    const [first, second] = upserted();
    expect(second!.id).toBe(first!.id);
    expect([first!.data.n, second!.data.n]).toEqual([1, 2]);
  });

  it("takes the list as the JSON text a flow fills in", async () => {
    const res = await POST(saveMany(JSON.stringify([{ key: "a" }, { key: "b", n: 1.5 }])));
    expect(res.status).toBe(200);
    expect(upserted().map((u) => u.data.n)).toEqual([undefined, 1.5]);
  });

  it("holds the parsed text to the argument preparation's rules, with its own code", async () => {
    const res = await POST(saveMany('[{"key":"a"},{"key":"b","n":1e400}]'));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "The run's tool call was refused.", code: "action_json_invalid" });
    expect(h.upsert).not.toHaveBeenCalled();
  });
});

describe("objects_save_many: a refused record leaves nothing saved", () => {
  it("refuses a type the package declares no dependency for", async () => {
    const res = await POST(saveMany([{ key: "a" }], OTHER_TYPE));
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe(
      `objects_save_many: item 0: extension_tool: objects.save: ${AGENT} declares no artifact dependency that owns "${OTHER_TYPE}"`,
    );
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it("checks every record before the first write, and names the one refused", async () => {
    const res = await POST(saveMany([{ key: "a" }, { key: "b", externalId: "x" }, { key: "c" }]));
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe(
      "objects_save_many: item 1: extension_tool: objects.save: `externalId` is set by the host and may not stand anywhere in `data`",
    );
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it("refuses 101 records, and an empty list", async () => {
    const many = Array.from({ length: 101 }, (_, i) => ({ key: `k${i}` }));
    for (const items of [many, []]) {
      const res = await POST(saveMany(items));
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "objects_save_many: `items` must be a list of 1 to 100 records" });
    }
    expect(h.upsert).not.toHaveBeenCalled();
  });
});

describe("objects_save_many: a write that fails after the checks", () => {
  it("keeps the records before it written, and names the item and how many were", async () => {
    h.upsert.mockImplementationOnce((input: { upsertInput: Record<string, unknown> }) => ({
      ...input.upsertInput,
      version: 1,
      changeSetId: "cs-1",
    })).mockImplementationOnce(() => {
      throw new Error("store down");
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await POST(saveMany([{ key: "a" }, { key: "b" }, { key: "c" }]));
    expect(res.status).toBe(500);
    const error = ((await res.json()) as { error: string }).error;
    expect(error.startsWith("objects_save_many: item 1 was not saved, the 1 before it were: ")).toBe(true);
    expect(error).not.toContain("store down");
    expect(h.upsert).toHaveBeenCalledTimes(2);
  });
});
