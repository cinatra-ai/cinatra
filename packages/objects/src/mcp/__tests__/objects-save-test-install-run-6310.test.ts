/**
 * cinatra#6310 — a run of the private test install of a proposal saves only its
 * own objects (maintainer decision of 2026-12-18). `objects_save` is one of the
 * run's own writes such a run keeps, so its steps and result can be seen; a save
 * whose identity resolves onto an existing object of another run (or of none)
 * is refused there with a plain sentence, before anything is written. An
 * `ifAbsent` save writes nothing onto such a record and is answered. A fresh
 * object, and the run's own object, are saved as before; any other run is
 * unchanged; a run that cannot be read refuses such a save.
 *
 * The store, the frame, the classifier, the identity and the authorization
 * probes are the stand-ins of handlers-project-binding.test.ts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { PrimitiveInvocationError } from "@cinatra-ai/mcp-client";

vi.mock("server-only", () => ({}));

// cinatra#6310 — whether the frame's run is the private test install of a proposal.
const testInstall = vi.hoisted(() => ({ runIsProposalTestInstall: vi.fn(async (_runId: string) => true) }));
vi.mock("@/lib/extension-trust-config", () => testInstall);

// --- store seam -------------------------------------------------------------

type UpsertCall = {
  ownerLevel: string;
  ownerId: string;
  visibility: string;
  explicitProjectBinding: string | null | undefined;
  hasExplicitKey: boolean;
  collisionGuard: { expectedVersion: number | null; expectedProjectId: string | null } | undefined;
};
const upsertCalls: UpsertCall[] = [];
/** When set, the writer mock throws it — used to drive the guard-refusal path. */
let upsertThrows: Error | null = null;
/** Rows the collision probe finds, keyed by object id. */
const existingRows = new Map<string, Record<string, unknown>>();
const getObjectByIdCalls: Array<{
  id: string;
  scope: { orgId: string | null };
  options: { allowDeleted?: boolean } | undefined;
}> = [];

vi.mock("@/lib/objects-store", () => ({
  upsertObjectAndEnqueue: vi.fn(
    (input: {
      upsertInput: Record<string, unknown>;
      explicitProjectBinding?: string | null;
      collisionGuard?: { expectedVersion: number | null; expectedProjectId: string | null };
    }) => {
      if (upsertThrows) throw upsertThrows;
      upsertCalls.push({
        ownerLevel: input.upsertInput.ownerLevel as string,
        ownerId: input.upsertInput.ownerId as string,
        visibility: input.upsertInput.visibility as string,
        explicitProjectBinding: input.explicitProjectBinding,
        hasExplicitKey: "explicitProjectBinding" in input,
        collisionGuard: input.collisionGuard,
      });
      return { ...input.upsertInput, id: "new-id", version: 1, changeSetId: "cs-1" };
    },
  ),
  getObjectById: vi.fn(
    (
      id: string,
      scope: { orgId: string | null },
      _actor: unknown,
      options?: { allowDeleted?: boolean },
    ) => {
      getObjectByIdCalls.push({ id, scope, options });
      return existingRows.get(id) ?? null;
    },
  ),
  listObjectsByFilter: vi.fn(() => []),
  softDeleteObject: vi.fn(),
}));

// --- ambient frame ----------------------------------------------------------
//
// `frameStore` stands in for the AsyncLocalStorage request frame. AC4 turns on
// being able to EMPTY it: `getStore()` returns undefined when `frameEmpty` is
// set, which is exactly the external-caller shape (no run, no frame at all).

let frameEmpty = true;
const frameStore: { projectContext?: { projectId: string | null } } = {};
/** A frame pushed by `mcpRequestContextStorage.run(...)` — the shape the real
 *  MCP transport hands the registry. Wins over `frameStore` while it is set. */
let runFrame: Record<string, unknown> | undefined;
vi.mock("@cinatra-ai/mcp-server", () => ({
  mcpRequestContextStorage: {
    getStore: () => runFrame ?? (frameEmpty ? undefined : frameStore),
    run: async (store: Record<string, unknown>, fn: () => Promise<unknown>) => {
      const previous = runFrame;
      runFrame = store;
      try {
        return await fn();
      } finally {
        runFrame = previous;
      }
    },
  },
}));

// --- the canonical grant assembly the registry resolves the actor's axis from -
//
// Captured so the identity-coherence assertion can check WHICH pair the
// registry asked about; the returned grants stand in for the caller's real
// project axis.

const grantResolverCalls: Array<{ userId: string; orgId: string }> = [];
let resolvedGrants: Array<{ projectId: string; effectiveRole: string; accessSource: string }> = [];
vi.mock("@/lib/auth-session", () => ({
  resolveActorGrantsForUserInOrg: async (userId: string, orgId: string) => {
    grantResolverCalls.push({ userId, orgId });
    return { projectGrants: resolvedGrants, teamIds: [] };
  },
}));

// --- classifier / identity --------------------------------------------------

const SUBSTRATE_TYPE = "@cinatra-ai/entity-contacts:contact";
const PROJECTABLE_TYPE = "@cinatra-ai/memory:concept-binding-fixture";
let classifiedType = PROJECTABLE_TYPE;

vi.mock("../../classifier", () => ({
  classifyObject: vi.fn(async () => ({
    type: classifiedType,
    confidence: 0.9,
    isNewType: false,
    normalizedData: { name: "x" },
    inferredTypeName: null,
    inferredCategory: null,
    canonicalKeys: null,
  })),
}));

vi.mock("../../graphiti-client", () => ({
  searchNodes: vi.fn(async () => ({ nodes: [] })),
  identityHashToUuid: (h: string) => `obj-${h}`,
}));

/** null → a fresh random id (no collision possible); a string → a stable id. */
let identityHash: string | null = null;
vi.mock("../../identity", () => ({
  resolveIdentity: vi.fn(() => identityHash),
  hashIdentity: vi.fn(() => "h"),
}));

// Lazy-imported app-layer gates (no-ops for this handler-focused suite).
vi.mock("@/lib/objects/claim-activation-gate", () => ({
  assertActivatedTypePayloadValid: () => {},
  typeHasActiveDedicatedClaim: async () => false,
}));
vi.mock("@/lib/objects/draftable-lock-gate", () => ({
  assertDraftableWriteAllowed: async () => {},
}));

// --- authorization probes ---------------------------------------------------
//
// Captured, always allowed: the kernel decision is not what this suite is
// about — the project gates below are. The `object.update` collision probe is
// asserted on by ACTION and by the resource it carries.

type Probe = {
  action: string;
  resourceId: string | null;
  ownerLevel: string | null;
  ownerId: string | null;
  visibility: string | null;
  projectId: string | null | undefined;
};
const probes: Probe[] = [];
vi.mock("@/lib/authz/enforce-resource-access", () => ({
  enforceResourceAccess: vi.fn(
    async (resource: Record<string, unknown> | null, _actor: unknown, action: string) => {
      probes.push({
        action,
        resourceId: (resource?.resourceId as string) ?? null,
        ownerLevel: (resource?.ownerLevel as string) ?? null,
        ownerId: (resource?.ownerId as string) ?? null,
        visibility: (resource?.visibility as string) ?? null,
        projectId: resource?.projectId as string | null | undefined,
      });
    },
  ),
  kernelActorForRead: vi.fn(() => ({})),
}));

// --- the REAL project write gate, with only its row reader injected ---------

const PROJECT_ROWS = new Map<string, { id: string; archivedAt: Date | null }>([
  ["prj-open", { id: "prj-open", archivedAt: null }],
  ["prj-readonly", { id: "prj-readonly", archivedAt: null }],
  ["prj-archived", { id: "prj-archived", archivedAt: new Date("2026-01-01") }],
  // Exists, but the caller below holds no grant on it: the gate must still
  // 404-hide, never confirm existence.
  ["prj-foreign", { id: "prj-foreign", archivedAt: null }],
]);

vi.mock("@/lib/project-writable", async () => {
  const real = (await vi.importActual(
    "../../../../../src/lib/project-writable",
  )) as typeof import("../../../../../src/lib/project-writable");
  return {
    ...real,
    assertProjectWritable: (
      actor: Parameters<typeof real.assertProjectWritable>[0],
      projectId: string,
      mode: "read" | "write" | "admin",
    ) =>
      real.assertProjectWritable(actor, projectId, mode, {
        readProjectRow: async (id: string) => PROJECT_ROWS.get(id) ?? null,
      }),
    assertProjectWritableSync: () => {},
  };
});

import { handlers } from "../handlers";
import { registerObjectsPrimitives } from "../registry";
import { objectTypeRegistry } from "../../registry";
import { upsertObjectAndEnqueue } from "@/lib/objects-store";
import { createDeterministicObjectsClient } from "../client/deterministic-client";

objectTypeRegistry.register(
  { type: PROJECTABLE_TYPE, category: "record", description: "Binding fixture" } as never,
  "@cinatra-ai/memory",
);
objectTypeRegistry.register(
  { type: SUBSTRATE_TYPE, category: "record", description: "Contact" } as never,
  "@cinatra-ai/entity-contacts",
);

const ORG = "org-1";

/** The external CLI caller: a real user, write on prj-open, read on prj-readonly
 *  and prj-archived, and NO grant at all on prj-foreign. */
const CLI_ACTOR = {
  actorType: "user",
  source: "cli",
  ...({
    orgId: ORG,
    userId: "usr-1",
    projectGrants: [
      { projectId: "prj-open", effectiveRole: "write" },
      { projectId: "prj-readonly", effectiveRole: "read" },
      { projectId: "prj-archived", effectiveRole: "write" },
    ],
  } as unknown as Record<string, unknown>),
} as never;

function save(input: Record<string, unknown>, actor: unknown = CLI_ACTOR) {
  return handlers["objects_save"]({
    primitiveName: "objects_save",
    input: { rawData: { name: "x" }, typeHint: classifiedType, ...input },
    actor: actor as never,
    mode: "agentic",
  } as never);
}

function makeRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "obj-stable",
    type: PROJECTABLE_TYPE,
    parentId: null,
    parentType: null,
    data: { name: "x" },
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    createdBy: "usr-other",
    orgId: ORG,
    source: null,
    runId: null,
    agentId: null,
    packageVersion: null,
    agentSpecVersion: null,
    version: 3,
    deletedAt: null,
    ownerLevel: "organization",
    ownerId: ORG,
    visibility: "organization",
    projectId: null,
    ...overrides,
  };
}

/** Run `fn` and return the thrown error (fails the test if nothing throws). */
async function captureThrow(fn: () => Promise<unknown>): Promise<Error> {
  try {
    await fn();
  } catch (err) {
    return err as Error;
  }
  return expect.fail("expected the save to be refused, but it resolved");
}

beforeEach(() => {
  upsertCalls.length = 0;
  upsertThrows = null;
  probes.length = 0;
  getObjectByIdCalls.length = 0;
  existingRows.clear();
  delete frameStore.projectContext;
  frameEmpty = true;
  runFrame = undefined;
  grantResolverCalls.length = 0;
  resolvedGrants = [];
  classifiedType = PROJECTABLE_TYPE;
  identityHash = null;
  (upsertObjectAndEnqueue as unknown as ReturnType<typeof vi.fn>).mockClear();
  testInstall.runIsProposalTestInstall.mockReset().mockResolvedValue(true);
});

const RUN_ACTOR = {
  actorType: "agent",
  source: "agent",
  ...({ orgId: ORG, userId: "usr-1", runId: "run-test", projectGrants: [] } as unknown as Record<string, unknown>),
} as never;

describe("objects_save in a run of a private test install (cinatra#6310)", () => {
  it("saves a fresh object of the run", async () => {
    identityHash = null;
    await save({}, RUN_ACTOR);
    expect(upsertCalls).toHaveLength(1);
  });

  it("saves again over the run's own object", async () => {
    identityHash = "stable";
    existingRows.set("obj-stable", makeRow({ runId: "run-test" }));
    await save({}, RUN_ACTOR);
    expect(upsertCalls).toHaveLength(1);
    expect(testInstall.runIsProposalTestInstall).not.toHaveBeenCalled();
  });

  it.each([null, "run-other"])("refuses a save onto an existing object of run %s, writing nothing", async (runId) => {
    identityHash = "stable";
    existingRows.set("obj-stable", makeRow({ runId }));
    const err = await captureThrow(() => save({}, RUN_ACTOR));
    expect(err).toBeInstanceOf(PrimitiveInvocationError);
    expect((err as PrimitiveInvocationError).code).toBe("proposal_test_install_object_not_its_own");
    expect(err.message).toMatch(/installed only for a test/);
    expect(upsertCalls).toHaveLength(0);
    expect(testInstall.runIsProposalTestInstall).toHaveBeenCalledWith("run-test");
  });

  it("refuses when the run cannot be read", async () => {
    identityHash = "stable";
    existingRows.set("obj-stable", makeRow());
    testInstall.runIsProposalTestInstall.mockRejectedValue(new Error("database unavailable"));
    const err = await captureThrow(() => save({}, RUN_ACTOR));
    expect((err as PrimitiveInvocationError).code).toBe("proposal_test_install_object_not_its_own");
    expect(upsertCalls).toHaveLength(0);
  });

  it("keeps the save over another object in a run that is not a test install", async () => {
    identityHash = "stable";
    existingRows.set("obj-stable", makeRow());
    testInstall.runIsProposalTestInstall.mockResolvedValue(false);
    await save({}, RUN_ACTOR);
    expect(upsertCalls).toHaveLength(1);
  });

  // An `ifAbsent` save never writes onto the record it finds: its answer is a
  // read (cinatra#6285), and such a run may read other runs' objects
  // (`objects_get` and `objects_list` are read-only in the inventory).
  it.each([
    ["a test install's run", async () => true],
    ["an ordinary run", async () => false],
    [
      "a run that cannot be read",
      async () => {
        throw new Error("database unavailable");
      },
    ],
  ])("answers an ifAbsent save that finds another run's object, writing nothing: %s", async (_label, reading) => {
    identityHash = "stable";
    existingRows.set("obj-stable", makeRow({ runId: "run-other" }));
    testInstall.runIsProposalTestInstall.mockImplementation(reading);
    const answer = await save({ ifAbsent: true }, RUN_ACTOR);
    expect(answer).toMatchObject({ objectId: "obj-stable", isNew: false, wasMerged: false, version: 3 });
    expect(upsertCalls).toHaveLength(0);
    expect(probes.map((probe) => probe.action)).not.toContain("object.update");
    expect(probes).toContainEqual(expect.objectContaining({ action: "object.read", resourceId: "obj-stable" }));
  });
});
