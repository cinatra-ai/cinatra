// Write-path handler tests assert Postgres-primary behaviour: the three
// write-path handlers must not call addEpisode/deleteEpisode/shadowUpsertObject
// directly. These flows use atomic upsertObjectAndEnqueue / softDeleteObject
// calls, with Graphiti projection handled async by graphiti-projector.ts.

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));

vi.mock("@/lib/objects-store", () => ({
  upsertObjectAndEnqueue: vi.fn(),
  getObjectById: vi.fn(),
  listObjectsByFilter: vi.fn(),
  softDeleteObject: vi.fn(),
}));

vi.mock("@/lib/objects-dual-write", () => ({
  // Write-path handlers should not call this directly.
  shadowUpsertObject: vi.fn(),
}));

vi.mock("../classifier", () => ({
  classifyObject: vi.fn(async () => ({
    type: "@cinatra-ai/entity-contacts:contact",
    normalizedData: { name: "Test" },
    confidence: 0.9,
    isNewType: false,
    inferredTypeName: null,
    inferredCategory: null,
    canonicalKeys: null,
  })),
}));

vi.mock("../graphiti-client", () => ({
  addEpisode: vi.fn(async () => ({ uuid: "ep-1", episode_id: "ep-1" })),
  deleteEpisode: vi.fn(async () => ({ ok: true })),
  searchNodes: vi.fn(async () => ({ nodes: [] })),
  getEpisodes: vi.fn(async () => ({ episodes: [] })),
  identityHashToUuid: (h: string, _g: string) => `uuid-${h}`,
}));

import { createObjectsPrimitiveHandlers } from "../mcp/handlers";
import {
  upsertObjectAndEnqueue,
  getObjectById,
  softDeleteObject,
} from "@/lib/objects-store";
import { shadowUpsertObject } from "@/lib/objects-dual-write";
import { addEpisode, deleteEpisode } from "../graphiti-client";
import { objectTypeRegistry } from "../registry";

// Fail-closed writes (owner ruling 2026-07-18; epic cinatra#1785): objects_save persists ONLY under a type
// an installed extension registered. These write-path tests classify to
// `@cinatra-ai/entity-contacts:contact`, so register it as an installed type.
objectTypeRegistry.register(
  { type: "@cinatra-ai/entity-contacts:contact", category: "record", description: "Contact" } as never,
  "@cinatra-ai/entity-contacts",
);

const mockUpsert = upsertObjectAndEnqueue as unknown as ReturnType<typeof vi.fn>;
const mockGet = getObjectById as unknown as ReturnType<typeof vi.fn>;
const mockSoftDelete = softDeleteObject as unknown as ReturnType<typeof vi.fn>;
const mockShadow = shadowUpsertObject as unknown as ReturnType<typeof vi.fn>;
const mockAdd = addEpisode as unknown as ReturnType<typeof vi.fn>;
const mockDel = deleteEpisode as unknown as ReturnType<typeof vi.fn>;

const ACTOR = {
  actorType: "model",
  source: "agent",
  // orgId is not on the base PrimitiveActorContext type — handlers cast through
  // getActorExt(); spread an extension to satisfy that path while keeping the
  // base shape valid.
  ...({ orgId: "org-1", agentId: "a1", runId: "r1" } as unknown as Record<string, unknown>),
} as never;

function makeRecord(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: "obj-1",
    type: "@cinatra-ai/entity-contacts:contact",
    parentId: null,
    parentType: null,
    data: { name: "Test" },
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    createdBy: null,
    orgId: "org-1",
    source: "agent",
    runId: "r1",
    agentId: "a1",
    packageVersion: null,
    agentSpecVersion: null,
    version: 1,
    deletedAt: null,
    ...overrides,
  } as const;
}

describe("objects_save handler — Postgres-primary", () => {
  beforeEach(() => {
    mockUpsert.mockReset();
    mockGet.mockReset();
    mockSoftDelete.mockReset();
    mockShadow.mockReset();
    mockAdd.mockReset();
    mockDel.mockReset();
    mockUpsert.mockReturnValue(makeRecord());
  });

  it("Test 1: calls upsertObjectAndEnqueue once with operation='upsert' and never calls Graphiti", async () => {
    const handlers = createObjectsPrimitiveHandlers();
    await handlers.objects_save({
      primitiveName: "objects_save",
      input: {
        rawData: { name: "Test" },
        typeHint: "@cinatra-ai/entity-contacts:contact",
      },
      actor: ACTOR,
      mode: "agentic",
    });
    expect(mockUpsert).toHaveBeenCalledOnce();
    expect(mockUpsert.mock.calls[0][0].operation).toBe("upsert");
    expect(mockAdd).not.toHaveBeenCalled();
    expect(mockDel).not.toHaveBeenCalled();
    expect(mockShadow).not.toHaveBeenCalled();
  });

  it("Test 4: response includes objectId returned by upsertObjectAndEnqueue", async () => {
    mockUpsert.mockReturnValueOnce(makeRecord({ id: "obj-from-upsert" }));
    const handlers = createObjectsPrimitiveHandlers();
    const res = await handlers.objects_save({
      primitiveName: "objects_save",
      input: {
        rawData: { name: "Test" },
        typeHint: "@cinatra-ai/entity-contacts:contact",
      },
      actor: ACTOR,
      mode: "agentic",
    });
    expect((res as { objectId: string }).objectId).toBe("obj-from-upsert");
  });
});

describe("objects_update handler — Postgres-primary", () => {
  beforeEach(() => {
    mockUpsert.mockReset();
    mockGet.mockReset();
    mockShadow.mockReset();
    mockAdd.mockReset();
    mockDel.mockReset();
    mockGet.mockReturnValue(makeRecord({ data: { name: "old" } }));
    mockUpsert.mockReturnValue(makeRecord({ data: { name: "new" }, version: 2 }));
  });

  it("Test 2: reads via getObjectById, calls upsertObjectAndEnqueue with merged data, no Graphiti", async () => {
    const handlers = createObjectsPrimitiveHandlers();
    await handlers.objects_update({
      primitiveName: "objects_update",
      input: { objectId: "obj-1", data: { name: "new" } },
      actor: ACTOR,
      mode: "agentic",
    });
    expect(mockGet).toHaveBeenCalledWith("obj-1", { orgId: "org-1" });
    expect(mockUpsert).toHaveBeenCalledOnce();
    // The merged data must include the new value.
    const call = mockUpsert.mock.calls[0][0];
    expect(call.upsertInput.data).toMatchObject({ name: "new" });
    expect(call.operation).toBe("upsert");
    expect(mockAdd).not.toHaveBeenCalled();
    expect(mockDel).not.toHaveBeenCalled();
    expect(mockShadow).not.toHaveBeenCalled();
  });

  // An empty patch changes nothing, so it writes nothing: the store upsert is
  // what bumps the version and appends the history and outbox rows, and it is
  // never reached. The answer is the no-write answer, with no change-set.
  it("an empty patch writes no revision and answers that nothing changed", async () => {
    const handlers = createObjectsPrimitiveHandlers();
    const res = await handlers.objects_update({
      primitiveName: "objects_update",
      input: { objectId: "obj-1", data: {} },
      actor: ACTOR,
      mode: "agentic",
    });
    expect(mockUpsert).not.toHaveBeenCalled();
    expect(res).toEqual({ ok: true });
  });

  it("a patch with a member still writes its revision", async () => {
    const handlers = createObjectsPrimitiveHandlers();
    const res = await handlers.objects_update({
      primitiveName: "objects_update",
      input: { objectId: "obj-1", data: { name: "" } },
      actor: ACTOR,
      mode: "agentic",
    });
    expect(mockUpsert).toHaveBeenCalledOnce();
    expect(mockUpsert.mock.calls[0][0].upsertInput.data).toEqual({ name: "" });
    expect(res).toHaveProperty("changeSetId");
  });
});

// cinatra#6392: generic optimistic concurrency. `objects_get` returns the
// row's version; `objects_update` with `expectedVersion` writes only while
// the row is still at that version, as ONE conditional statement (the
// store's collision guard). The store mock below models that statement: it
// checks the guard and bumps the version in one synchronous step, as the
// conditional UPDATE does in Postgres.
describe("objects_update expectedVersion — optimistic concurrency", () => {
  let storedVersion = 3;

  beforeEach(() => {
    storedVersion = 3;
    mockUpsert.mockReset();
    mockGet.mockReset();
    mockGet.mockImplementation(() =>
      makeRecord({ data: { name: "old" }, version: storedVersion }),
    );
    mockUpsert.mockImplementation(
      (arg: {
        upsertInput: { data: Record<string, unknown> };
        collisionGuard?: { expectedVersion: number | null };
      }) => {
        if (
          arg.collisionGuard !== undefined &&
          arg.collisionGuard.expectedVersion !== storedVersion
        ) {
          const err = new Error("precondition") as Error & { code: string };
          err.code = "OBJECTS_WRITE_PRECONDITION_FAILED";
          throw err;
        }
        storedVersion += 1;
        return {
          ...makeRecord({ data: arg.upsertInput.data, version: storedVersion }),
          changeSetId: `cs-${storedVersion}`,
        };
      },
    );
  });

  const update = (input: Record<string, unknown>) =>
    createObjectsPrimitiveHandlers().objects_update({
      primitiveName: "objects_update",
      input: { objectId: "obj-1", ...input },
      actor: ACTOR,
      mode: "agentic",
    });

  it("objects_get returns the row's version", async () => {
    const res = await createObjectsPrimitiveHandlers().objects_get({
      primitiveName: "objects_get",
      input: { objectId: "obj-1" },
      actor: ACTOR,
      mode: "agentic",
    });
    expect((res as { object: { version: number } }).object.version).toBe(3);
  });

  it("refuses a stale expectedVersion with a version conflict and writes nothing", async () => {
    await expect(update({ data: { name: "new" }, expectedVersion: 2 })).rejects.toMatchObject({
      code: "OBJECTS_VERSION_CONFLICT",
      details: { reason: "version-conflict", expectedVersion: 2, currentVersion: 3 },
    });
    expect(mockUpsert).not.toHaveBeenCalled();
    expect(storedVersion).toBe(3);
  });

  it("accepts a matching expectedVersion as a conditional write", async () => {
    const res = await update({ data: { name: "new" }, expectedVersion: 3 });
    expect(res).toMatchObject({ ok: true, changeSetId: "cs-4" });
    expect(storedVersion).toBe(4);
    expect(mockUpsert).toHaveBeenCalledOnce();
    expect(mockUpsert.mock.calls[0][0].collisionGuard).toEqual({
      expectedVersion: 3,
      expectedProjectId: null,
    });
  });

  it("two concurrent updates with the same expectedVersion: exactly one wins", async () => {
    const results = await Promise.allSettled([
      update({ data: { name: "run-a" }, expectedVersion: 3 }),
      update({ data: { name: "run-b" }, expectedVersion: 3 }),
    ]);
    // Both read version 3 and both reached the conditional write: the
    // refusal comes from the write statement itself, not from the earlier read.
    expect(mockUpsert).toHaveBeenCalledTimes(2);
    const won = results.filter((r) => r.status === "fulfilled");
    const lost = results.filter((r) => r.status === "rejected");
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect((lost[0] as PromiseRejectedResult).reason).toMatchObject({
      code: "OBJECTS_VERSION_CONFLICT",
      details: { reason: "version-conflict", expectedVersion: 3 },
    });
    expect(storedVersion).toBe(4);
  });

  it("refuses an empty patch with expectedVersion: it would write nothing yet answer ok to every caller", async () => {
    const results = await Promise.allSettled([
      update({ data: {}, expectedVersion: 3 }),
      update({ data: {}, expectedVersion: 3 }),
    ]);
    expect(results.every((r) => r.status === "rejected")).toBe(true);
    expect((results[0] as PromiseRejectedResult).reason.message).toMatch(
      /expectedVersion needs a non-empty data patch/,
    );
    expect(mockUpsert).not.toHaveBeenCalled();
    expect(storedVersion).toBe(3);
  });

  it("an empty patch without expectedVersion still answers ok and writes nothing", async () => {
    const res = await update({ data: {} });
    expect(res).toEqual({ ok: true });
    expect(mockUpsert).not.toHaveBeenCalled();
  });

  it("without expectedVersion the update is unconditional, as before", async () => {
    await update({ data: { name: "new" } });
    expect(mockUpsert).toHaveBeenCalledOnce();
    expect(mockUpsert.mock.calls[0][0]).not.toHaveProperty("collisionGuard");
  });

  it("refuses expectedVersion combined with a project move before any write", async () => {
    await expect(
      update({ data: { name: "new" }, expectedVersion: 3, projectId: "prj-2" }),
    ).rejects.toThrow(/cannot be combined with a project move/);
    expect(mockUpsert).not.toHaveBeenCalled();
  });
});

describe("objects_delete handler — Postgres-primary", () => {
  beforeEach(() => {
    mockSoftDelete.mockReset();
    // softDeleteObject returns the legacy change_set id the handler surfaces as
    // MutationResult.changeSetId (NULL on a no-op delete). The handler
    // destructures `{ changeSetId }` off the return, so the mock must yield the
    // real `{ changeSetId }` shape rather than the default `undefined`.
    mockSoftDelete.mockReturnValue({ changeSetId: "cs_legacy_test" });
    mockShadow.mockReset();
    mockAdd.mockReset();
    mockDel.mockReset();
  });

  it("Test 3: calls softDeleteObject and never calls deleteEpisode/shadowUpsertObject from the handler", async () => {
    const handlers = createObjectsPrimitiveHandlers();
    await handlers.objects_delete({
      primitiveName: "objects_delete",
      input: { objectId: "obj-1" },
      actor: ACTOR,
      mode: "agentic",
    });
    expect(mockSoftDelete).toHaveBeenCalledWith("obj-1", { orgId: "org-1" });
    expect(mockDel).not.toHaveBeenCalled();
    expect(mockShadow).not.toHaveBeenCalled();
  });
});
