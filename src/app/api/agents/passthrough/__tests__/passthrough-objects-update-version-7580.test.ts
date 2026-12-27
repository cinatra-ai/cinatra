// red-first-expect: expected 500 to be 409
// red-first-pin: accepts the version as a number
// red-first-pin: writes unconditionally when expectedVersion is absent
// Conditional writes from a flow step (cinatra#7580).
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
    upsert: vi.fn(),
    getObjectById: vi.fn(),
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
  readTrustedOptionalStepToolLimit: () => ({ kind: "undeclared" }),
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
    },
  }),
}));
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
    return { objects_update: handlers.objects_update };
  },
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
};
const SOURCE = {
  sourceSha256: "b".repeat(64),
  executedSourceSha256: "c".repeat(64),
  declarationSourceSha256: "d".repeat(64),
};
const VERIFIED_SOURCE = Object.freeze({ contextId: CTX, stepId: NODE, executionAttemptId: "attempt-1", ...SOURCE });
const ATTEST_BEFORE = process.env.CINATRA_CONTEXT_ATTEST_KEY;

const initial = {
  id: "obj-1",
  type: TYPE,
  data: { state: "pending" },
  runId: RUN.id,
  orgId: RUN.orgId,
  ownerLevel: "user",
  ownerId: RUN.runBy,
  visibility: "private",
  projectId: null,
  version: 7,
  deletedAt: null,
};
const concurrent = { ...initial, version: 8, data: { state: "changed" } };
let row: typeof initial;
let race: boolean;
let writes: number;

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

function update(fields: Record<string, unknown>) {
  return POST(call("objects_update", { objectId: initial.id, data: '{"state":"approved"}', ...fields }));
}

let POST: typeof import("@/app/api/agents/passthrough/route").POST;
beforeAll(async () => {
  ({ POST } = await import("@/app/api/agents/passthrough/route"));
}, 120_000);

beforeEach(() => {
  h.readAgentRunById.mockReset().mockImplementation(async () => ({ ...RUN }));
  h.readAgentRunByContextId.mockReset().mockImplementation(async (ctx: string) => (ctx === CTX ? { ...RUN } : null));
  h.verifyRunExecutedSource.mockReset().mockResolvedValue(VERIFIED_SOURCE);
  row = structuredClone(initial);
  race = false;
  writes = 0;
  h.getObjectById.mockReset().mockImplementation((id: string) => id === row.id ? row : null);
  h.upsert.mockReset().mockImplementation(({ upsertInput, collisionGuard }) => {
    if (race) row = concurrent;
    if (collisionGuard && collisionGuard.expectedVersion !== row.version) {
      throw Object.assign(new Error("stale write"), { code: "OBJECTS_WRITE_PRECONDITION_FAILED" });
    }
    writes++;
    row = { ...row, data: upsertInput.data, version: row.version + 1 };
    return { ...row, changeSetId: "cs-1" };
  });
  process.env.CINATRA_CONTEXT_ATTEST_KEY = ATTEST_KEY;
});

afterEach(() => {
  if (ATTEST_BEFORE === undefined) delete process.env.CINATRA_CONTEXT_ATTEST_KEY;
  else process.env.CINATRA_CONTEXT_ATTEST_KEY = ATTEST_BEFORE;
});

afterAll(() => {
  vi.resetModules();
});

describe("objects_update from a flow", () => {
  it("writes once with the text of the version objects_read returned", async () => {
    const read = await POST(call("objects_read", { objectId: initial.id }));
    expect(read.status).toBe(200);
    const { version } = await read.json();
    expect(version).toBe(7);
    expect((await update({ expectedVersion: String(version) })).status).toBe(200);
    expect(h.upsert.mock.calls[0][0].collisionGuard.expectedVersion).toBe(7);
    expect(writes).toBe(1);
    expect(row).toEqual({ ...initial, version: 8, data: { state: "approved" } });
  });

  it("accepts the version as a number", async () => {
    expect((await update({ expectedVersion: 7 })).status).toBe(200);
    expect(writes).toBe(1);
  });

  const conflict = { code: "OBJECTS_VERSION_CONFLICT", error: expect.stringMatching(/^version-conflict:/) };

  it("answers a stale version with 409 and writes nothing", async () => {
    const response = await update({ expectedVersion: "6" });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual(conflict);
    expect(h.upsert).not.toHaveBeenCalled();
    expect(row).toEqual(initial);
  });

  it("answers a change between the handler's read and its write with 409 and writes nothing", async () => {
    race = true;
    const response = await update({ expectedVersion: "7" });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual(conflict);
    expect(h.upsert).toHaveBeenCalledOnce();
    expect(writes).toBe(0);
    expect(row).toEqual(concurrent);
  });

  for (const expectedVersion of [
    "", " 7", "7 ", "07", "7.0", "1e2", "-1", "0", "+7", "9007199254740992",
    0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, null, true, [7], {},
  ]) {
    it(`refuses expectedVersion ${JSON.stringify(expectedVersion)} before reading`, async () => {
      const response = await update({ expectedVersion });
      expect(response.status).toBe(400);
      expect((await response.json()).error).toContain("expectedVersion");
      expect(h.getObjectById).not.toHaveBeenCalled();
      expect(h.upsert).not.toHaveBeenCalled();
    });
  }

  it("writes unconditionally when expectedVersion is absent", async () => {
    expect((await update({})).status).toBe(200);
    expect(h.upsert.mock.calls[0][0]).not.toHaveProperty("collisionGuard");
    expect(writes).toBe(1);
  });
});
