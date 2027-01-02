/**
 * A SAVE FROM AN AGENT'S HOST-RUN TOOL MODULE RUNS UNDER THE RUN'S
 * AUTHORISATION CEILING (cinatra#5694).
 *
 * A module called through `extension_tool` saves through the extension
 * objects port. The route hands that port the actor it builds for
 * `objects_save` (the run owner's org role and the run's OBO ceiling
 * included), as it does for `objects_save_many` (cinatra#5668). So a run
 * anchored to a team creates its rows in the team and cannot overwrite a
 * user-owned row with the same identity, through a module as through the
 * single save.
 *
 * Drives the real route, the real run binding, the real scoped dispatch, the
 * real objects port, the real objects save handler and the real resource
 * kernel. Test doubles are those of the #5668 test, plus the origin resolver
 * (the run's own package) and the module dispatch, which stands in for a
 * declared module that saves the record it is handed. Every package and type
 * is a made-up one under the scope `example-org`.
 *
 *   pnpm exec vitest run src/app/api/agents/passthrough/__tests__/passthrough-extension-tool-save-ceiling-5694.test.ts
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
    moduleErrors: [] as unknown[],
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

// The run's own package is the code that runs; no embedded child.
vi.mock("@/lib/extension-tool-origin", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/extension-tool-origin")>()),
  resolveExtensionToolOrigin: async () => ({ kind: "parent" }),
}));
// The declared module, standing in for an agent's host-run tool module: it
// saves the record it is handed through the objects port it is given.
vi.mock("@/lib/extension-tool-dispatch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/extension-tool-dispatch")>()),
  dispatchExtensionTool: async (input: {
    request: { input?: { data?: unknown } };
    ports: { objects: { save: (r: Record<string, unknown>) => Promise<unknown> } };
  }) => {
    try {
      return { ok: true, saved: await input.ports.objects.save({ type: TYPE, data: input.request.input?.data }) };
    } catch (e) {
      h.moduleErrors.push(e);
      throw e;
    }
  },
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
const saveByModule = (data: Record<string, unknown>) =>
  call("extension_tool", { name: "save_entry", input: { data } });

type Upserted = { id: string; data: Record<string, unknown>; ownerLevel: string; ownerId: string };
const upserted = (): Upserted[] => h.upsert.mock.calls.map((c) => (c[0] as { upsertInput: Upserted }).upsertInput);

let POST: typeof import("@/app/api/agents/passthrough/route").POST;
beforeAll(async () => {
  ({ POST } = await import("@/app/api/agents/passthrough/route"));
}, 120_000);

beforeEach(() => {
  RUN.oboCeiling = TEAM_CEILING;
  h.handlerActors.length = 0;
  h.moduleErrors.length = 0;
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
  vi.restoreAllMocks();
  if (ATTEST_BEFORE === undefined) delete process.env.CINATRA_CONTEXT_ATTEST_KEY;
  else process.env.CINATRA_CONTEXT_ATTEST_KEY = ATTEST_BEFORE;
});

afterAll(() => {
  vi.resetModules();
});

describe("a run anchored to a team: a tool module's save writes as objects_save does", () => {
  it("hands the save handler the actor of objects_save, the org role and the run's ceiling included", async () => {
    expect((await POST(saveOne({ key: "a" }))).status).toBe(200);
    expect((await POST(saveByModule({ key: "b" }))).status).toBe(200);
    expect(h.handlerActors).toHaveLength(2);
    const [single, fromModule] = h.handlerActors;
    expect(single).toMatchObject({ orgRole: "org_owner", oboCeiling: TEAM_CEILING });
    expect(fromModule).toEqual({ ...single, runId: RUN.id });
  });

  it("creates a new row in the team, not the user's", async () => {
    expect((await POST(saveByModule({ key: "b" }))).status).toBe(200);
    expect(upserted().map((u) => [u.ownerLevel, u.ownerId])).toEqual([["team", "team-1"]]);
  });

  it("refuses to overwrite a user-owned row with the same identity, as objects_save does", async () => {
    h.getObjectById.mockReturnValue(USER_OWNED_ROW);
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const single = await POST(saveOne({ key: "taken" }));
    expect(single.status).toBe(500);
    const res = await POST(saveByModule({ key: "taken" }));
    expect(res.status).not.toBe(200);
    expect(h.moduleErrors).toHaveLength(1);
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it("saves nothing for a run without a valid stored scope (cinatra#7659)", async () => {
    RUN.oboCeiling = null;
    for (const call of [saveOne({ key: "a" }), saveByModule({ key: "b" })]) {
      const res = await POST(call);
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: "run_scope_missing" });
    }
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it("lets the same run owner overwrite that row through a module when the run is that person's own", async () => {
    RUN.oboCeiling = [{ tier: "user", id: "user-1" }, { tier: "organization", id: "org-1" }];
    h.getObjectById.mockReturnValue(USER_OWNED_ROW);
    expect((await POST(saveByModule({ key: "taken" }))).status).toBe(200);
    expect(upserted().map((u) => [u.ownerLevel, u.ownerId])).toEqual([["user", "user-1"]]);
  });
});
