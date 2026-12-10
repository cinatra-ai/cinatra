/**
 * A FLOW STEP SAVES ONE OBJECT PER ENTRY OF A LIST THE RUN HOLDS (cinatra#5278,
 * step three): `list_save`.
 *
 * The step names one object of the run, the path of a list in it, a type, a
 * field map (entry field → object field), constants and, optionally, the object
 * field that receives the run the route bound. The list is read as `list_bind`
 * reads one; the whole list is mapped and every record passes the single
 * save's checks before the first write; the records are then written as
 * `objects_save_many` writes them, under the actor the route builds for
 * `objects_save`.
 *
 * Drives the real route, the real run binding, the real argument preparation,
 * the real scoped dispatch, the real objects port, the real objects save
 * handler and the real resource kernel, with the test doubles of
 * passthrough-objects-save-many-5668.test.ts. Every package, type and field is
 * a made-up one under the scope `example-org`.
 *
 *   pnpm exec vitest run src/app/api/agents/passthrough/__tests__/passthrough-list-save-5278.test.ts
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

/** The object of the run that holds the list, under made-up fields. */
const LIST_ID = "obj-list";
let listRows: unknown;
const listObject = () => ({
  id: LIST_ID,
  type: "@example-org/example-artifacts:bundle",
  data: { bundle: { rows: listRows } },
  runId: RUN.id,
  orgId: RUN.orgId,
});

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

const STEP = {
  list: { objectId: LIST_ID, path: "bundle.rows" },
  type: TYPE,
  fields: { ref: "key", line: "text" },
  constants: { origin: "fixture-step", rank: 1 },
  runField: "boundTo",
  requireNonBlank: ["text"],
};
const saveList = (input: Record<string, unknown> = STEP) => call("list_save", input);
const saveOne = (data: Record<string, unknown>) => call("objects_save", { typeHint: TYPE, rawData: data });

type Upserted = { id: string; data: Record<string, unknown>; ownerLevel: string; ownerId: string };
const upserted = (): Upserted[] => h.upsert.mock.calls.map((c) => (c[0] as { upsertInput: Upserted }).upsertInput);
const errorOf = async (res: Response) => ((await res.json()) as { error: string }).error;

let POST: typeof import("@/app/api/agents/passthrough/route").POST;
beforeAll(async () => {
  ({ POST } = await import("@/app/api/agents/passthrough/route"));
}, 120_000);

beforeEach(() => {
  RUN.oboCeiling = TEAM_CEILING;
  h.handlerActors.length = 0;
  listRows = [
    { ref: "k-1", line: "first", note: "not saved" },
    { ref: "k-2", line: "second" },
  ];
  h.readAgentRunById.mockReset().mockImplementation(async () => ({ ...RUN }));
  h.readAgentRunByContextId.mockReset().mockImplementation(async (ctx: string) => (ctx === CTX ? { ...RUN } : null));
  h.verifyRunExecutedSource.mockReset().mockResolvedValue(VERIFIED_SOURCE);
  h.getObjectById.mockReset().mockImplementation((id: string) => (id === LIST_ID ? structuredClone(listObject()) : null));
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

describe("list_save: what one call saves (cinatra#5278)", () => {
  it("saves one object per entry, in order, with the mapped fields, the constants and the bound run only", async () => {
    const res = await POST(saveList());
    // red-first-expect: expected 403 to be 200
    expect(res.status).toBe(200);
    const body = (await res.json()) as { type: string; saved: { objectId: string; isNew: boolean }[] };
    expect(body.type).toBe(TYPE);
    expect(upserted().map((u) => u.data)).toEqual([
      { key: "k-1", text: "first", origin: "fixture-step", rank: 1, boundTo: RUN.id, cinatraAgentRunId: RUN.id },
      { key: "k-2", text: "second", origin: "fixture-step", rank: 1, boundTo: RUN.id, cinatraAgentRunId: RUN.id },
    ]);
    expect(body.saved.map((s) => s.objectId)).toEqual(upserted().map((u) => u.id));
    // The list was read in the run's own organisation, under the run's actor.
    expect(h.getObjectById).toHaveBeenCalledWith(LIST_ID, { orgId: RUN.orgId }, expect.objectContaining({ principalId: "user-1" }));
  });

  it("writes under the actor objects_save gets, in the run's anchored scope", async () => {
    expect((await POST(saveOne({ key: "a" }))).status).toBe(200);
    // red-first-expect: expected 403 to be 200
    expect((await POST(saveList())).status).toBe(200);
    const [single, ...fromList] = h.handlerActors;
    expect(fromList).toHaveLength(2);
    for (const actor of fromList) expect(actor).toEqual({ ...single, runId: RUN.id });
    expect(upserted().map((u) => [u.ownerLevel, u.ownerId])).toEqual([
      ["team", "team-1"],
      ["team", "team-1"],
      ["team", "team-1"],
    ]);
  });

  it("takes the run from the route, never from the step: a constant naming the run field is refused", async () => {
    const res = await POST(saveList({ ...STEP, runField: undefined, constants: { cinatraAgentRunId: "run-other" } }));
    // red-first-expect: Tool "list_save"
    expect(await errorOf(res)).toBe(
      "list_save: item 0: extension_tool: objects.save: `cinatraAgentRunId` is set by the host and may not stand anywhere in `data`",
    );
    expect(res.status).toBe(403);
    expect(h.upsert).not.toHaveBeenCalled();
  });
});

describe("list_save: every refusal comes before the first write (cinatra#5278)", () => {
  const refused: Array<[string, () => Record<string, unknown>, string | RegExp]> = [
    [
      "a list object outside the run's lineage",
      () => ({ ...STEP, list: { objectId: "obj-elsewhere", path: "bundle.rows" } }),
      "extension_tool: objects.read: obj-elsewhere is not an object of this run or of a run it descends from",
    ],
    [
      "no list at the path",
      () => ({ ...STEP, list: { objectId: LIST_ID, path: "bundle.missing" } }),
      `list_save: the object ${LIST_ID} holds no list at bundle.missing`,
    ],
    [
      "a mapped object field written twice",
      () => ({ ...STEP, fields: { ref: "key", line: "text", note: "key" } }),
      // The route's argument preparation may reorder the keys, so either entry field is named first.
      /^list_save: input\.fields\.(note|ref) writes the object field "key", which fields\.(ref|note) writes already$/,
    ],
    [
      "a constant on a mapped object field",
      () => ({ ...STEP, constants: { text: "x" } }),
      'list_save: input.constants.text writes the object field "text", which fields.line writes already',
    ],
    [
      "a reserved object field name",
      () => ({ ...STEP, fields: { ref: "key", line: "constructor" } }),
      /^list_save: input\.fields\.line must map a literal field name/,
    ],
    [
      "an option the step does not know",
      () => ({ ...STEP, runId: "run-other" }),
      "list_save: input.runId is not an option of this step",
    ],
    [
      "a type the package declares no dependency for",
      () => ({ ...STEP, type: OTHER_TYPE }),
      `list_save: item 0: extension_tool: objects.save: ${AGENT} declares no artifact dependency that owns "${OTHER_TYPE}"`,
    ],
  ];
  for (const [name, input, error] of refused) {
    it(`refuses ${name}`, async () => {
      const res = await POST(saveList(input()));
      // red-first-expect: Tool "list_save"
      if (typeof error === "string") expect(await errorOf(res)).toBe(error);
      else expect(await errorOf(res)).toMatch(error);
      expect(res.status).toBe(403);
      expect(h.upsert).not.toHaveBeenCalled();
    });
  }

  const badLists: Array<[string, unknown, string]> = [
    ["a list that is not a list", { ref: "k-1" }, `list_save: the object ${LIST_ID} holds no list at bundle.rows`],
    ["an empty list", [], "list_save: the list holds no entries; this step saves 1 to 50"],
    [
      "51 entries",
      Array.from({ length: 51 }, (_, i) => ({ ref: `k-${i}`, line: "x" })),
      "list_save: the list has 51 entries; this step saves at most 50",
    ],
    ["an entry that is not an object", [{ ref: "k-1", line: "a" }, "k-2"], "list_save: item 1 is not an object"],
    ["an entry without a mapped field", [{ ref: "k-1", line: "a" }, { ref: "k-2" }], 'list_save: item 1 has no field "line"'],
    ["a blank required value", [{ ref: "k-1", line: "a" }, { ref: "k-2", line: "  " }], 'list_save: item 1 has a blank field "text"'],
    [
      "an entry value carrying a host-set key",
      [{ ref: "k-1", line: "a" }, { ref: "k-2", line: { externalId: "x" } }],
      "list_save: item 1: extension_tool: objects.save: `externalId` is set by the host and may not stand anywhere in `data`",
    ],
  ];
  for (const [name, rows, error] of badLists) {
    it(`refuses ${name}, and saves no entry before it`, async () => {
      listRows = rows;
      const res = await POST(saveList());
      // red-first-expect: Tool "list_save"
      expect(await errorOf(res)).toBe(error);
      expect(res.status).toBe(403);
      expect(h.upsert).not.toHaveBeenCalled();
    });
  }
});

describe("list_save: a write that fails after the checks (cinatra#5278)", () => {
  it("keeps the records before it written, and names the item and how many were", async () => {
    listRows = [
      { ref: "k-1", line: "a" },
      { ref: "k-2", line: "b" },
      { ref: "k-3", line: "c" },
    ];
    h.upsert.mockImplementationOnce((input: { upsertInput: Record<string, unknown> }) => ({
      ...input.upsertInput,
      version: 1,
      changeSetId: "cs-1",
    })).mockImplementationOnce(() => {
      throw new Error("store down");
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await POST(saveList());
    // red-first-expect: expected 403 to be 500
    expect(res.status).toBe(500);
    const error = await errorOf(res);
    expect(error.startsWith("list_save: item 1 was not saved, the 1 before it were: ")).toBe(true);
    expect(error).not.toContain("store down");
    expect(h.upsert).toHaveBeenCalledTimes(2);
  });
});
