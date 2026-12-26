/**
 * `objects_save` with `ifAbsent: true` (cinatra#6285): a record is written only
 * when no record of the type with the same identity exists in the caller's
 * organisation; otherwise nothing is written and the stored record is the
 * answer, unchanged, with `isNew: false`.
 *
 * The store is a stateful fake of the two calls the handler makes: the
 * org-scoped row read and the guarded upsert. The fake upsert does what the
 * real statement does with the guard armed for "no row": the INSERT arm lands
 * on a free id, and a taken id blocks the update arm, which the writer reports
 * as OBJECTS_WRITE_PRECONDITION_FAILED. Every name here is a fixture.
 *
 * Before the change the schema refuses the new field:
 * red-first-expect: Unrecognized key
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));

type Row = Record<string, unknown> & { id: string; orgId: string; version: number; deletedAt: string | null };

/** The stored rows, keyed by object id. */
const store = new Map<string, Row>();
let inserts = 0;
let updates = 0;
/** When set, a row that appears between the handler's probe and its write. */
let rowAppearsBeforeWrite: Row | null = null;

vi.mock("@/lib/objects-store", () => ({
  upsertObjectAndEnqueue: vi.fn(
    (input: {
      upsertInput: Record<string, unknown> & { id: string; orgId: string };
      collisionGuard?: { expectedVersion: number | null; expectedProjectId: string | null };
    }) => {
      if (rowAppearsBeforeWrite) {
        store.set(rowAppearsBeforeWrite.id, rowAppearsBeforeWrite);
        rowAppearsBeforeWrite = null;
      }
      const id = input.upsertInput.id;
      const existing = store.get(id);
      if (existing) {
        const guard = input.collisionGuard;
        if (guard && (guard.expectedVersion === null || guard.expectedVersion !== existing.version)) {
          const err = new Error("precondition did not hold");
          (err as Error & { code: string }).code = "OBJECTS_WRITE_PRECONDITION_FAILED";
          throw err;
        }
        updates += 1;
        const next = { ...existing, data: input.upsertInput.data, version: existing.version + 1 };
        store.set(id, next as Row);
        return { ...next, changeSetId: "cs-u" };
      }
      inserts += 1;
      const row = {
        ...input.upsertInput,
        id,
        version: 1,
        deletedAt: null,
        projectId: null,
      } as unknown as Row;
      store.set(id, row);
      return { ...row, changeSetId: "cs-i" };
    },
  ),
  getObjectById: vi.fn(
    (id: string, scope: { orgId: string | null }, _actor?: unknown, options?: { allowDeleted?: boolean }) => {
      const row = store.get(id);
      if (!row) return null;
      if (scope.orgId !== null && row.orgId !== scope.orgId) return null;
      if (row.deletedAt && !options?.allowDeleted) return null;
      return row;
    },
  ),
  listObjectsByFilter: vi.fn(() => []),
  softDeleteObject: vi.fn(),
}));

vi.mock("@cinatra-ai/mcp-server", () => ({
  mcpRequestContextStorage: { getStore: () => undefined, run: async (_s: unknown, fn: () => unknown) => fn() },
}));
vi.mock("@/lib/auth-session", () => ({
  resolveActorGrantsForUserInOrg: async () => ({ projectGrants: [], teamIds: [] }),
}));

const TYPE = "@fixture-scope/fixture-artifacts:binding";

vi.mock("../../classifier", () => ({
  classifyObject: vi.fn(async (rawData: Record<string, unknown>) => ({
    type: TYPE,
    confidence: 0.9,
    isNewType: false,
    normalizedData: { ...rawData },
    inferredTypeName: null,
    inferredCategory: null,
    canonicalKeys: null,
  })),
}));

vi.mock("../../graphiti-client", () => ({
  searchNodes: vi.fn(async () => ({ nodes: [] })),
  identityHashToUuid: (h: string, group: string) => `obj-${group}-${h}`,
}));

/** The fixture type's identity is its `key` field; no key, no identity. */
vi.mock("../../identity", async (original) => ({
  ...(await original<typeof import("../../identity")>()),
  resolveIdentity: vi.fn((_type: string, data: Record<string, unknown>) =>
    typeof data.key === "string" && data.key !== "" ? `k-${data.key}` : null,
  ),
  hashIdentity: vi.fn(() => "h"),
}));

vi.mock("@/lib/objects/claim-activation-gate", () => ({
  assertActivatedTypePayloadValid: () => {},
  typeHasActiveDedicatedClaim: async () => false,
}));
vi.mock("@/lib/objects/draftable-lock-gate", () => ({
  assertDraftableWriteAllowed: async () => {},
}));

const probes: Array<{ action: string; resourceId: string | null }> = [];
/** Resource ids the caller may not read: the probe refuses them 404-hidden. */
const unreadable = new Set<string>();
vi.mock("@/lib/authz/enforce-resource-access", () => ({
  enforceResourceAccess: vi.fn(
    async (resource: Record<string, unknown> | null, _actor: unknown, action: string) => {
      const resourceId = (resource?.resourceId as string) ?? null;
      probes.push({ action, resourceId });
      if (resource === null || (resourceId !== null && unreadable.has(resourceId))) {
        const err = new Error("Not found");
        (err as Error & { status: number }).status = 404;
        throw err;
      }
    },
  ),
  kernelActorForRead: vi.fn(() => ({})),
}));

/** Projects the caller may read but not write: the write tier refuses them. */
const readOnlyProjects = new Set<string>(["prj-ro"]);
const writeChecks: string[] = [];
vi.mock("@/lib/project-writable", () => ({
  assertProjectWritable: async (_actor: unknown, projectId: string, mode: string) => {
    writeChecks.push(`${projectId}:${mode}`);
    if (mode === "write" && readOnlyProjects.has(projectId)) {
      const err = new Error("Forbidden: read-only on this project");
      (err as Error & { status: number }).status = 403;
      throw err;
    }
  },
  assertProjectWritableSync: () => {},
}));

import { handlers } from "../handlers";
import { objectTypeRegistry } from "../../registry";

objectTypeRegistry.register(
  { type: TYPE, category: "record", description: "If-absent fixture" } as never,
  "@fixture-scope/fixture-artifacts",
);

const ORG = "org-1";
const ACTOR = { actorType: "user", source: "a2a", orgId: ORG, userId: "usr-1", runId: "run-1" } as never;
const OTHER_ORG_ACTOR = { actorType: "user", source: "a2a", orgId: "org-2", userId: "usr-2", runId: "run-9" } as never;

function save(rawData: Record<string, unknown>, extra: Record<string, unknown> = {}, actor: unknown = ACTOR) {
  return handlers["objects_save"]({
    primitiveName: "objects_save",
    input: { rawData, typeHint: TYPE, ...extra },
    actor: actor as never,
    mode: "agentic",
  } as never) as Promise<Record<string, unknown>>;
}

beforeEach(() => {
  store.clear();
  inserts = 0;
  updates = 0;
  rowAppearsBeforeWrite = null;
  probes.length = 0;
  unreadable.clear();
  writeChecks.length = 0;
  delete process.env.A2A_DEV_BYPASS;
});

describe("objects_save ifAbsent (cinatra#6285)", () => {
  it("inserts when no record of the identity exists, and answers isNew: true", async () => {
    const answer = await save({ key: "a", value: "first" }, { ifAbsent: true });
    expect(answer.isNew).toBe(true);
    expect(inserts).toBe(1);
    expect(updates).toBe(0);
  });

  it("writes nothing over an existing record and answers it unchanged with isNew: false", async () => {
    const first = await save({ key: "a", value: "first" }, { ifAbsent: true });
    const second = await save({ key: "a", value: "second" }, { ifAbsent: true });
    expect(second).toMatchObject({ objectId: first.objectId, type: TYPE, isNew: false, version: 1 });
    expect((second.data as Record<string, unknown>).value).toBe("first");
    expect(inserts).toBe(1);
    expect(updates).toBe(0);
    expect((store.get(first.objectId as string)!.data as Record<string, unknown>).value).toBe("first");
    // The found record is authorized as the read its answer is, never as an update.
    expect(probes.some((p) => p.action === "object.update")).toBe(false);
    expect(probes.filter((p) => p.action === "object.read").length).toBeGreaterThan(0);
  });

  it("without ifAbsent the second save still overwrites (the ordinary upsert is unchanged)", async () => {
    const first = await save({ key: "a", value: "first" });
    const second = await save({ key: "a", value: "second" });
    expect(second.isNew).toBe(false);
    expect(updates).toBe(1);
    expect((store.get(first.objectId as string)!.data as Record<string, unknown>).value).toBe("second");
  });

  it("of two concurrent saves of one identity exactly one inserts; both answer the same record", async () => {
    const [a, b] = await Promise.all([
      save({ key: "a", value: "one" }, { ifAbsent: true }),
      save({ key: "a", value: "two" }, { ifAbsent: true }),
    ]);
    expect(inserts).toBe(1);
    expect(updates).toBe(0);
    expect(a.objectId).toBe(b.objectId);
    expect([a.isNew, b.isNew].sort()).toEqual([false, true]);
    const stored = store.get(a.objectId as string)!.data as Record<string, unknown>;
    const loser = a.isNew ? b : a;
    expect((loser.data as Record<string, unknown>).value).toBe(stored.value);
  });

  it("a record inserted between the probe and the write is answered, not overwritten", async () => {
    // The id the save will mint for identity "a" in ORG, as the fake identity gives it.
    const id = `obj-cinatra-org-${ORG}-k-a`;
    rowAppearsBeforeWrite = { id, orgId: ORG, type: TYPE, version: 1, deletedAt: null, projectId: null, data: { key: "a", value: "other" } };
    const answer = await save({ key: "a", value: "mine" }, { ifAbsent: true });
    expect(answer).toMatchObject({ objectId: id, isNew: false });
    expect((answer.data as Record<string, unknown>).value).toBe("other");
    expect(inserts).toBe(0);
    expect(updates).toBe(0);
  });

  it("the record of another organisation is not this one: a save in this organisation inserts its own", async () => {
    const theirs = await save({ key: "a", value: "theirs" }, { ifAbsent: true }, OTHER_ORG_ACTOR);
    const mine = await save({ key: "a", value: "mine" }, { ifAbsent: true });
    expect(mine.isNew).toBe(true);
    expect(mine.objectId).not.toBe(theirs.objectId);
    expect(inserts).toBe(2);
  });

  it("a found record the caller may not read is refused 404-hidden, and nothing is written", async () => {
    const first = await save({ key: "a", value: "first" }, { ifAbsent: true });
    unreadable.add(first.objectId as string);
    await expect(save({ key: "a", value: "second" }, { ifAbsent: true })).rejects.toThrow(/Not found/);
    expect(inserts).toBe(1);
    expect(updates).toBe(0);
  });

  it("a tombstoned record is refused as before; ifAbsent does not undelete", async () => {
    const first = await save({ key: "a", value: "first" }, { ifAbsent: true });
    store.set(first.objectId as string, { ...store.get(first.objectId as string)!, deletedAt: "2026-01-01T00:00:00Z" });
    await expect(save({ key: "a", value: "second" }, { ifAbsent: true })).rejects.toMatchObject({
      code: "OBJECTS_COLLISION_ROW_DELETED",
    });
    expect(updates).toBe(0);
  });

  it("data the type gives no identity is refused, nothing written", async () => {
    await expect(save({ value: "no key" }, { ifAbsent: true })).rejects.toMatchObject({
      code: "OBJECTS_IF_ABSENT_NO_IDENTITY",
    });
    expect(inserts).toBe(0);
  });

  it("ifAbsent must be a boolean", async () => {
    await expect(save({ key: "a" }, { ifAbsent: "yes" })).rejects.toThrow();
    expect(inserts).toBe(0);
  });
});

describe("objectIdForIdentity (cinatra#6285)", () => {
  it("names exactly the id the save minted for that identity in that organisation", async () => {
    const { objectIdForIdentity } = await import("../handlers");
    const saved = await save({ key: "a", value: "first" }, { ifAbsent: true });
    expect(objectIdForIdentity(TYPE, { key: "a" }, ORG)).toBe(saved.objectId);
    expect(objectIdForIdentity(TYPE, { key: "a" }, "org-2")).not.toBe(saved.objectId);
    expect(objectIdForIdentity(TYPE, { value: "no key" }, ORG)).toBeNull();
  });
});

describe("objects_save ifAbsent authorization (cinatra#6285 review)", () => {
  /** A caller holding READ on prj-ro and nothing more there. */
  const READER = {
    actorType: "user",
    source: "a2a",
    orgId: ORG,
    userId: "usr-1",
    runId: "run-1",
    projectGrants: [{ projectId: "prj-ro", effectiveRole: "read" }],
  } as never;

  it("a sessionless development-bypass caller still meets the read gate on a found record", async () => {
    const first = await save({ key: "a", value: "private" }, { ifAbsent: true });
    unreadable.add(first.objectId as string);
    process.env.A2A_DEV_BYPASS = "true";
    const sessionless = { actorType: "system", source: "a2a", orgId: ORG, runId: "run-2" } as never;
    await expect(save({ key: "a", value: "x" }, { ifAbsent: true }, sessionless)).rejects.toThrow(/Not found/);
    expect(probes.some((p) => p.action === "object.read" && p.resourceId === first.objectId)).toBe(true);
    expect(updates).toBe(0);
  });

  it("a read-only caller of the project gets the readable found record; no write authority is asked", async () => {
    const id = `obj-cinatra-org-${ORG}-k-a`;
    store.set(id, { id, orgId: ORG, type: TYPE, version: 2, deletedAt: null, projectId: "prj-ro", data: { key: "a", value: "stored" } });
    const answer = await save({ key: "a", value: "mine" }, { ifAbsent: true, projectId: "prj-ro" }, READER);
    expect(answer).toMatchObject({ objectId: id, isNew: false, version: 2 });
    expect((answer.data as Record<string, unknown>).value).toBe("stored");
    expect(writeChecks).toEqual([]);
    expect(probes.some((p) => p.action === "object.create")).toBe(false);
    expect(inserts + updates).toBe(0);
  });

  it("a read-only caller of the project is still refused when the save would insert", async () => {
    await expect(save({ key: "b", value: "new" }, { ifAbsent: true, projectId: "prj-ro" }, READER)).rejects.toThrow(
      /read-only/,
    );
    expect(writeChecks).toEqual(["prj-ro:write"]);
    expect(inserts).toBe(0);
  });

  it("an insert still runs the create probe", async () => {
    await save({ key: "c", value: "new" }, { ifAbsent: true });
    expect(probes.some((p) => p.action === "object.create")).toBe(true);
    expect(inserts).toBe(1);
  });
});
