/**
 * `objects_save` with `definedBy` (cinatra#4859): the save runs only when one of the
 * named packages registered the type, and identity and validation use the
 * definition read at that moment, also when the package is torn down while the
 * save is under way. The store is the stateful fake of the save-if-absent test.
 * Every name here is a fixture.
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

const TYPE = "@fixture-scope/fixture-artifacts:sent";
const OWNER = "@fixture-scope/fixture-artifacts";

/** What the classifier answers. */
let classified = TYPE;
/** Runs while the save is under way, between the first read of the type and its use. */
let meanwhile: (() => void) | null = null;
vi.mock("../../classifier", () => ({
  classifyObject: vi.fn(async (rawData: Record<string, unknown>) => {
    meanwhile?.();
    meanwhile = null;
    return {
      type: classified, confidence: 0.9, isNewType: false, normalizedData: { ...rawData },
      inferredTypeName: null, inferredCategory: null, canonicalKeys: null,
    };
  }),
}));
vi.mock("../../graphiti-client", () => ({
  searchNodes: vi.fn(async () => ({ nodes: [] })),
  identityHashToUuid: (h: string, group: string) => `obj-${group}-${h}`,
}));
vi.mock("@/lib/objects/claim-activation-gate", () => ({
  assertActivatedTypePayloadValid: (input: { data: unknown; hasActiveClaim: boolean; validate: (d: unknown) => boolean }) => {
    if (input.hasActiveClaim && !input.validate(input.data)) throw new Error("payload refused by the type");
  },
  typeHasActiveDedicatedClaim: async () => true,
}));
vi.mock("@/lib/objects/draftable-lock-gate", () => ({ assertDraftableWriteAllowed: async () => {} }));
vi.mock("@/lib/authz/enforce-resource-access", () => ({
  enforceResourceAccess: vi.fn(async () => {}),
  kernelActorForRead: vi.fn(() => ({})),
}));
vi.mock("@/lib/project-writable", () => ({
  assertProjectWritable: async () => {},
  assertProjectWritableSync: () => {},
}));

import { actorContextToObjectsEnvelope } from "../../objects-actor-envelope";
import { handlers } from "../handlers";
import { objectTypeRegistry } from "../../registry";

const definition = {
  type: TYPE,
  category: "record",
  description: "Defined-by fixture",
  schema: { safeParse: (d: unknown) => ({ success: typeof (d as { key?: unknown }).key === "string" }) },
  identityKey: (d: unknown) => (d as { key?: string }).key ?? "keyless",
} as never;

const ACTOR = { actorType: "user", source: "a2a", orgId: "org-1", userId: "usr-1", runId: "run-1" } as never;

function save(rawData: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return handlers["objects_save"]({
    primitiveName: "objects_save",
    input: { rawData, typeHint: TYPE, ...extra },
    actor: ACTOR,
    mode: "agentic",
  } as never) as Promise<Record<string, unknown>>;
}

const register = (packageName: string) => objectTypeRegistry.register(definition, packageName);
/** The package goes and another one takes the type over, with another identity and no rule. */
function takeOver() {
  objectTypeRegistry.removeByPackage(OWNER);
  objectTypeRegistry.register(
    { ...(definition as object), schema: { safeParse: () => ({ success: true }) }, identityKey: () => "other" } as never,
    "@fixture-scope/other",
  );
}

beforeEach(() => {
  store.clear();
  inserts = 0;
  updates = 0;
  meanwhile = null;
  classified = TYPE;
  objectTypeRegistry.removeByPackage(OWNER);
  objectTypeRegistry.removeByPackage("@fixture-scope/other");
});

describe("objects_save definedBy (cinatra#4859)", () => {
  it("saves when a named package registered the type", async () => {
    register(OWNER);
    const answer = await save({ key: "a" }, { definedBy: ["@fixture-scope/none", OWNER] });
    expect(answer).toMatchObject({ type: TYPE, isNew: true });
    expect(inserts).toBe(1);
  });

  it("writes nothing when another package registered the type", async () => {
    register("@fixture-scope/other");
    await expect(save({ key: "a" }, { definedBy: [OWNER] })).rejects.toThrow();
    expect(store.size).toBe(0);
  });

  it("writes nothing when the type is not registered", async () => {
    await expect(save({ key: "a" }, { definedBy: [OWNER] })).rejects.toThrow();
    expect(store.size).toBe(0);
  });

  it("an empty list of packages is refused", async () => {
    register(OWNER);
    await expect(save({ key: "a" }, { definedBy: [] })).rejects.toThrow();
    expect(store.size).toBe(0);
  });

  it("keeps the identity of the definition it read when the package is torn down meanwhile", async () => {
    register(OWNER);
    const untouched = await save({ key: "a" }, { definedBy: [OWNER] });
    store.clear();
    meanwhile = takeOver;
    const answer = await save({ key: "a" }, { definedBy: [OWNER] });
    expect(objectTypeRegistry.definerOf(TYPE)).toBe("@fixture-scope/other");
    expect(answer.objectId).toBe(untouched.objectId);
  });

  it("validates by the definition it read when the package is torn down meanwhile", async () => {
    register(OWNER);
    meanwhile = takeOver;
    await expect(save({ value: "no key" }, { definedBy: [OWNER] })).rejects.toThrow("payload refused by the type");
    expect(store.size).toBe(0);
  });

  it("writes nothing when the classifier answers another type than the named one", async () => {
    register(OWNER);
    objectTypeRegistry.register({ ...(definition as object), type: `${TYPE}-other` } as never, OWNER);
    classified = `${TYPE}-other`;
    await expect(save({ key: "a" }, { definedBy: [OWNER] })).rejects.toThrow();
    expect(store.size).toBe(0);
  });

  it("writes nothing when no identity comes out, so that a repeat cannot add a record", async () => {
    register(OWNER);
    await expect(save({ key: "  " }, { definedBy: [OWNER] })).rejects.toThrow("gives this record no identity");
    expect(store.size).toBe(0);
  });

  it("stores the save of a person as that person's own and private", async () => {
    register(OWNER);
    const actor = actorContextToObjectsEnvelope({
      principalType: "HumanUser", principalId: "usr-9", organizationId: "org-1", orgRole: "member",
      authSource: "worker", policyVersion: "v1",
    } as never);
    await handlers["objects_save"]({
      primitiveName: "objects_save", input: { rawData: { key: "a" }, typeHint: TYPE, definedBy: [OWNER] }, actor, mode: "agentic",
    } as never);
    expect([...store.values()][0]).toMatchObject({ ownerLevel: "user", ownerId: "usr-9", visibility: "private" });
  });

  it("gives a second person's record with the same key a row of its own", async () => {
    register(OWNER);
    const save = (principalId: string, orgRole: string, note: string) => handlers["objects_save"]({
      primitiveName: "objects_save", input: { rawData: { key: "a", note }, typeHint: TYPE, definedBy: [OWNER] },
      actor: actorContextToObjectsEnvelope({
        principalType: "HumanUser", principalId, organizationId: "org-1", orgRole, authSource: "worker", policyVersion: "v1",
      } as never),
      mode: "agentic",
    } as never);
    await save("usr-9", "member", "first");
    await save("usr-2", "org_admin", "second");
    await save("usr-9", "member", "first again");
    expect([...store.values()].map((row) => [row.ownerId, (row.data as { note: string }).note])).toEqual([
      ["usr-9", "first again"],
      ["usr-2", "second"],
    ]);
  });

  it("gives the record of an agent run the owner the run's scope states", async () => {
    register(OWNER);
    await handlers["objects_save"]({
      primitiveName: "objects_save", input: { rawData: { key: "a" }, typeHint: TYPE, definedBy: [OWNER] },
      actor: actorContextToObjectsEnvelope({
        principalType: "HumanUser", principalId: "usr-9", organizationId: "org-1", orgRole: "member",
        authSource: "worker", policyVersion: "v1", oboCeiling: [{ tier: "team", id: "team-1" }],
      } as never),
      mode: "agentic",
    } as never);
    expect([...store.values()][0]).toMatchObject({ ownerLevel: "team", ownerId: "team-1", visibility: "team" });
  });

  it("lets no second person of the same organization read the record of a call", async () => {
    register(OWNER);
    const person = (principalId: string) => actorContextToObjectsEnvelope({
      principalType: "HumanUser", principalId, organizationId: "org-1", orgRole: "member",
      authSource: "worker", policyVersion: "v1",
    } as never);
    await handlers["objects_save"]({
      primitiveName: "objects_save", input: { rawData: { key: "a" }, typeHint: TYPE, definedBy: [OWNER] },
      actor: person("usr-9"), mode: "agentic",
    } as never);
    const row = [...store.values()][0] as unknown as Record<string, never>;
    // Reads by id and lists are filtered by the caller's ownership vantage; this is that
    // rule, on the row as it was stored.
    const { evaluateOwnershipVisibility, vantageFromActor } = await import("@/lib/derived-store-ownership");
    const sees = (principalId: string) => evaluateOwnershipVisibility(
      vantageFromActor({ principalType: "HumanUser", principalId, organizationId: "org-1", orgRole: "member" } as never),
      row as never,
    );
    expect(sees("usr-9")).toBe(true);
    expect(sees("usr-2")).toBe(false);
  });

  it("without definedBy a save asks no definer", async () => {
    register("@fixture-scope/other");
    expect(await save({ key: "a" })).toMatchObject({ type: TYPE, isNew: true });
  });
});
