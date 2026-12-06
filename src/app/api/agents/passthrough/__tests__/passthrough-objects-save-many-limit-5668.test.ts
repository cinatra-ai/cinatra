/**
 * THE SAVE-MANY STEP'S LIMITS HOLD AT THE PRODUCTION SEAM (cinatra#5668).
 *
 * Every run tool call on the passthrough first passes the host's argument
 * preparation, which refuses a whole argument object larger than
 * `ACTION_JSON_MAX_BYTES` with `action_json_limit`. `objects_save_many` states
 * the same bound for its records, so what the step admits is what the route
 * admits: a batch just under the bound is saved, one just over is refused by
 * the preparation, before the step runs. The item maximum stays reachable
 * through the seam: a list of 101 small records passes the preparation and is
 * refused by the step's own sentence.
 *
 * Drives the real route, the real run binding, the real argument preparation,
 * the real scoped dispatch and the real objects port. Test doubles: the run
 * store reads, the bridge auth, the actor builder, the run-authority mint, the
 * run's resolved package, the type claims, the registry's type answer, the
 * host's objects save handler and the audit sink. Every package and type is a
 * made-up one under the scope `example-org`.
 *
 *   pnpm exec vitest run src/app/api/agents/passthrough/__tests__/passthrough-objects-save-many-limit-5668.test.ts
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";

const AGENT = "@example-org/example-agent";
const ARTIFACTS = "@example-org/example-artifacts";
const TYPE = `${ARTIFACTS}:entry`;

const h = vi.hoisted(() => {
  class RunStepToolPolicyRefusal extends Error {
    constructor(readonly code: string) { super(code); this.name = "RunStepToolPolicyRefusal"; }
  }
  return {
    RunStepToolPolicyRefusal,
    readAgentRunById: vi.fn(),
    readAgentRunByContextId: vi.fn(),
    verifyRunExecutedSource: vi.fn(),
    objectsSave: vi.fn(),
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
  resolveRunOwnerMembershipOrgRole: vi.fn(async () => undefined),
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
  readArtifactTypeClaimsForOrg: () => [{
    id: `claim-${TYPE}`,
    scope: "platform",
    objectTypeId: TYPE,
    claimKind: "dedicated",
    status: "active",
    extensionPackage: ARTIFACTS,
    extensionVersion: "1.0.0",
    generation: 1,
  }],
}));
vi.mock("@cinatra-ai/objects/registry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@cinatra-ai/objects/registry")>();
  const held: Record<string, unknown> = {
    [TYPE]: { identityKey: (d: Record<string, unknown>) => (typeof d.key === "string" ? d.key : null) },
  };
  return {
    ...actual,
    objectTypeRegistry: new Proxy(actual.objectTypeRegistry, {
      get: (target, key) =>
        key === "resolve" ? (typeId: string) => held[typeId] ?? null : Reflect.get(target, key),
    }),
  };
});
vi.mock("@/lib/primitive-handlers", () => ({
  collectAllPrimitiveHandlers: async () => ({ objects_save: h.objectsSave }),
}));
vi.mock("@/lib/authz/audit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authz/audit")>()),
  logAuditEvent: async () => {},
}));

const ATTEST_KEY = "step-attest-key-under-test";
const CTX = "ctx-run-1";
const NODE = "flow-step-node-1";
const RUN = {
  id: "run-1",
  orgId: "org-1",
  runBy: "user-1",
  templateId: "tpl-1",
  packageVersion: "1.0.0",
  oboCeiling: null,
};
const SOURCE = {
  sourceSha256: "b".repeat(64),
  executedSourceSha256: "c".repeat(64),
  declarationSourceSha256: "d".repeat(64),
};
const VERIFIED_SOURCE = Object.freeze({ contextId: CTX, stepId: NODE, executionAttemptId: "attempt-1", ...SOURCE });
const ATTEST_BEFORE = process.env.CINATRA_CONTEXT_ATTEST_KEY;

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

function saveManyReq(input: unknown): Request {
  return new Request("http://localhost:3000/api/agents/passthrough", {
    method: "POST",
    headers: { "content-type": "application/json", "x-cinatra-a2a-context-id": CTX, ...sourceHeaders() },
    body: JSON.stringify({ tool: "objects_save_many", input, agent_run_id: RUN.id }),
  });
}

/** Two records whose whole argument object takes exactly `bytes` bytes of JSON. */
function batchOfBytes(bytes: number): { type: string; items: Record<string, unknown>[] } {
  const items = [{ key: "a", text: "" }, { key: "b", text: "" }];
  const base = Buffer.byteLength(JSON.stringify({ items, type: TYPE }));
  const fill = bytes - base;
  items[0]!.text = "x".repeat(Math.floor(fill / 2));
  items[1]!.text = "x".repeat(fill - Math.floor(fill / 2));
  return { type: TYPE, items };
}

let POST: typeof import("@/app/api/agents/passthrough/route").POST;
let ACTION_JSON_MAX_BYTES: number;
beforeAll(async () => {
  ({ POST } = await import("@/app/api/agents/passthrough/route"));
  ({ ACTION_JSON_MAX_BYTES } = await import("@/lib/run-action-refusal"));
}, 120_000);

beforeEach(() => {
  h.readAgentRunById.mockReset().mockResolvedValue(RUN);
  h.readAgentRunByContextId.mockReset().mockImplementation(async (ctx: string) => (ctx === CTX ? RUN : null));
  h.verifyRunExecutedSource.mockReset().mockResolvedValue(VERIFIED_SOURCE);
  h.objectsSave.mockReset().mockImplementation(async (request: { input: { rawData: Record<string, unknown> } }) => ({
    objectId: `obj-${String(request.input.rawData.key)}`,
    type: TYPE,
    isNew: true,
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

describe("objects_save_many's limits hold through the passthrough's argument preparation", () => {
  it("states its total bound as the bound the preparation enforces", async () => {
    const { EXTENSION_OBJECTS_SAVE_MANY_MAX_TOTAL_BYTES } = await import("@/lib/extension-objects-port");
    expect(EXTENSION_OBJECTS_SAVE_MANY_MAX_TOTAL_BYTES).toBe(ACTION_JSON_MAX_BYTES);
  });

  it("saves a batch whose arguments take exactly the bound", async () => {
    const res = await POST(saveManyReq(batchOfBytes(ACTION_JSON_MAX_BYTES)));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      type: TYPE,
      saved: [{ objectId: "obj-a", isNew: true }, { objectId: "obj-b", isNew: true }],
      skipped: 0,
    });
    expect(h.objectsSave).toHaveBeenCalledTimes(2);
  });

  it("refuses a batch one byte over the bound with the preparation's answer, before the step runs", async () => {
    const res = await POST(saveManyReq(batchOfBytes(ACTION_JSON_MAX_BYTES + 1)));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "The run's tool call was refused.", code: "action_json_limit" });
    expect(h.objectsSave).not.toHaveBeenCalled();
  });

  it("saves a batch given as the JSON text a flow fills in", async () => {
    const res = await POST(saveManyReq({ type: TYPE, items: JSON.stringify([{ key: "a" }, { key: "b", n: 1.5 }]) }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      saved: [{ objectId: "obj-a", isNew: true }, { objectId: "obj-b", isNew: true }],
      skipped: 0,
    });
    expect(h.objectsSave.mock.calls[1]![0].input.rawData.n).toBe(1.5);
  });

  it("refuses a text batch whose number is not finite once parsed, with the preparation's own code", async () => {
    const res = await POST(saveManyReq({ type: TYPE, items: '[{"key":"a"},{"key":"b","n":1e400}]' }));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "The run's tool call was refused.", code: "action_json_invalid" });
    expect(h.objectsSave).not.toHaveBeenCalled();
  });

  it("refuses a text batch deeper than the preparation admits, with its own code", async () => {
    let deep: unknown = { leaf: true };
    for (let i = 0; i < 40; i++) deep = { child: deep };
    const res = await POST(saveManyReq({ type: TYPE, items: JSON.stringify([{ key: "a", deep }]) }));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "The run's tool call was refused.", code: "action_json_limit" });
    expect(h.objectsSave).not.toHaveBeenCalled();
  });

  it("keeps the item maximum reachable: 101 small records pass the preparation and meet the step's sentence", async () => {
    const items = Array.from({ length: 101 }, (_, i) => ({ key: `k${i}` }));
    const res = await POST(saveManyReq({ type: TYPE, items }));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "objects_save_many: `items` must be a list of 1 to 100 records" });
    expect(h.objectsSave).not.toHaveBeenCalled();
  });
});
