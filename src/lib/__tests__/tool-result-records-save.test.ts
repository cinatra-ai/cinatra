// The records of a tool's result, saved and read by the real objects handlers under
// the real access check; only the rows are kept in memory.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

type Row = Record<string, unknown> & { id: string; version: number };
const store = new Map<string, Row>();
/** What each classification was asked to hold to. */
const held = vi.hoisted(() => [] as unknown[]);
/** The install records the host reads. */
let installed: Array<Record<string, unknown>> = [];

vi.mock("@/lib/objects-store", async () => {
  // The rule of the read's row filter, on the row as it was stored.
  const { evaluateOwnershipVisibility, vantageFromActor } = await import("@/lib/derived-store-ownership");
  return {
  upsertObjectAndEnqueue: async ({ upsertInput }: { upsertInput: Record<string, unknown> & { id: string } }) => {
    const before = store.get(upsertInput.id);
    const row = { ...upsertInput, projectId: null, version: (before?.version ?? 0) + 1, deletedAt: null } as Row;
    store.set(upsertInput.id, row);
    return { ...row, changeSetId: "cs-1" };
  },
  getObjectById: (id: string, _scope: unknown, actor?: unknown) => {
    const row = store.get(id);
    if (!row || !actor) return row ?? null;
    return evaluateOwnershipVisibility(vantageFromActor(actor as never), row as never) ? row : null;
  },
  listObjectsByFilter: () => [],
  softDeleteObject: () => {},
  };
});
vi.mock("../../../packages/objects/src/classifier", () => ({
  classifyObject: async (rawData: Record<string, unknown>, _typeHint?: string, options?: unknown) => {
    held.push(options);
    return {
      type: "@example/record:sent", confidence: 0.9, isNewType: false, normalizedData: { ...rawData },
      inferredTypeName: null, inferredCategory: null, canonicalKeys: null,
    };
  },
}));
vi.mock("../../../packages/objects/src/graphiti-client", () => ({
  searchNodes: async () => ({ nodes: [] }),
  identityHashToUuid: (hash: string, group: string) => "obj-" + group + "-" + hash,
}));
vi.mock("@/lib/objects/claim-activation-gate", () => ({
  assertActivatedTypePayloadValid: () => {},
  typeHasActiveDedicatedClaim: async () => true,
}));
vi.mock("@/lib/objects/draftable-lock-gate", () => ({ assertDraftableWriteAllowed: async () => {
  during.draftLock?.();
  during.draftLock = null;
} }));
let orgRole = "member";
/** Runs once, during the membership lookup. */
let duringLookup: null | (() => void) = null;
/** Runs once, during a later step of the save. */
const during = vi.hoisted(() => ({ draftLock: null as null | (() => void), accessCheck: null as null | (() => void) }));
vi.mock("@/lib/authz/enforce-resource-access", async (original) => {
  const real = await original<typeof import("@/lib/authz/enforce-resource-access")>();
  return {
    ...real,
    enforceResourceAccess: async (...args: Parameters<typeof real.enforceResourceAccess>) => {
      const result = await real.enforceResourceAccess(...args);
      // The check of the write onto the row that stands.
      if (args[2] === "object.update") {
        during.accessCheck?.();
        during.accessCheck = null;
      }
      return result;
    },
  };
});
vi.mock("@/lib/better-auth-db", () => ({ betterAuthDb: {} }));
vi.mock("@/lib/auth-session", () => ({
  resolveOrgRoleForUser: async () => "member",
  resolveActorGrantsForUserInOrg: async () => {
    duringLookup?.();
    duringLookup = null;
    return { orgRole, projectGrants: [], teamIds: [] };
  },
  getActorContext: async () => undefined,
}));

vi.mock("@/lib/artifacts/ensure-artifact-registry", () => ({
  ensureArtifactTypesRegisteredWithStore: async () => {},
}));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionInOneReading: async (id: string) => installed.find((r) => r.id === id) ?? null,
  readInstalledExtensionsByPackageName: async (name: string) => installed.filter((r) => r.packageName === name),
}));
vi.mock("@/lib/generated/extensions.server", () => ({
  STATIC_EXTENSION_RECORDS: [{ packageName: "@example/connector", version: "1.0.0" }],
  GENERATED_EXTENSION_SERVER_ENTRIES: {},
  GENERATED_CONNECTOR_CONNECTION_DECLARATIONS: {},
}));
vi.mock("@/lib/objects/artifact-claim-store", () => ({
  readArtifactTypeClaimsForOrg: () => [
    {
      objectTypeId: "@example/record:sent",
      extensionPackage: "@example/records",
      organizationId: null,
      claimKind: "dedicated",
    },
  ],
}));
let admitted = true;
vi.mock("@cinatra-ai/objects/claims", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveClaimWinner: () => (admitted ? { extensionPackage: "@example/records" } : null),
}));

import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server/request-context";

import { createObjectsPrimitiveHandlers } from "../../../packages/objects/src/mcp/handlers";
import { actorContextToObjectsEnvelope } from "../../../packages/objects/src/objects-actor-envelope";

import { objectTypeRegistry } from "../../../packages/objects/src/registry";

import { extensionMcpRegistry, registerExtensionMcpTool } from "@/lib/extension-mcp-registry";

const TYPE = "@example/record:sent";
let note = "first";

const person = (userId: string) => ({ userId, organizationId: "org-1" });

async function call(userId: string) {
  extensionMcpRegistry._clearForTests();
  registerExtensionMcpTool("@example/connector", {
    name: "example_send",
    handler: async () => ({ record: { key: "k-1", note } }),
    records: { typeId: TYPE, resultField: "record" },
  } as never, { resolvedVersion: "1.0.0", installId: "iext-1", declaredDependencies: [{ packageName: "@example/records", kind: "artifact" }] });
  const handler = extensionMcpRegistry.listAll()[0]!.handler;
  await mcpRequestContextStorage.run({ orgId: "org-1", userId, personOfCall: person(userId) } as never, () => handler({}));
}
const rows = () => [...store.values()].map((row) => [row.ownerLevel, row.ownerId, row.visibility, (row.data as { note: string }).note]);
/** The read by id, as a member of the organisation asks it. */
const read = (userId: string, objectId: string) =>
  createObjectsPrimitiveHandlers()["objects_get"]({
    primitiveName: "objects_get",
    input: { objectId },
    actor: actorContextToObjectsEnvelope({
      principalType: "HumanUser", principalId: userId, organizationId: "org-1", orgRole: "member",
      authSource: "worker", policyVersion: "v1",
    } as never),
    mode: "agentic",
  } as never) as Promise<{ object: unknown }>;

beforeEach(() => {
  store.clear();
  note = "first";
  orgRole = "member";
  duringLookup = null;
  Object.assign(during, { draftLock: null, accessCheck: null });
  installed = [{
    id: "iext-1", packageName: "@example/connector", organizationId: null, version: "1.0.0", status: "active",
    dependencies: [{ packageName: "@example/records", kind: "artifact" }], source: { type: "verdaccio", version: "1.0.0" },
  }];
  objectTypeRegistry.removeByPackage("@example/records");
  objectTypeRegistry.register(
    { type: TYPE, identityKey: (data: { key?: string }) => data.key ?? null, schema: { safeParse: (data: unknown) => ({ success: true, data }) } } as never,
    "@example/records",
  );
  vi.spyOn(console, "warn").mockImplementation(() => {}).mockClear();
});

describe("the records of a tool's result, saved", () => {
  it("stores a record as the own, private record of the person who calls", async () => {
    await call("user-1");
    expect(console.warn).not.toHaveBeenCalled();
    expect(rows()).toEqual([["user", "user-1", "private", "first"]]);
    // The handler holds the classification to the named type.
    expect(held.at(-1)).toEqual({ exact: true });
  });

  it("lets its person read it and shows a second person of the organisation nothing", async () => {
    await call("user-1");
    const [objectId] = [...store.keys()];
    expect((await read("user-1", objectId!)).object).toBeTruthy();
    expect((await read("user-2", objectId!)).object).toBeNull();
  });

  it("updates the one record when the same person's call repeats", async () => {
    await call("user-1");
    note = "second";
    await call("user-1");
    expect(rows()).toEqual([["user", "user-1", "private", "second"]]);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("stores nothing for a second person whose record has the same key, and says why", async () => {
    await call("user-1");
    note = "second";
    await call("user-2");
    expect(rows()).toEqual([["user", "user-1", "private", "first"]]);
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("Access denied"));
  });

  it.each([
    ["without an identity", undefined],
    ["with another identity", (data: { key?: string }) => "other:" + data.key],
  ])("stores nothing when the type is defined anew %s during the lookups", async (_name, identityKey) => {
    duringLookup = () =>
      objectTypeRegistry.register(
        { type: TYPE, identityKey, schema: { safeParse: (data: unknown) => ({ success: true, data }) } } as never,
        "@example/records",
      );
    await call("user-1");
    expect(rows()).toEqual([]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("no longer stands"));
  });

  const definition = () =>
    ({ type: TYPE, identityKey: (data: { key?: string }) => data.key ?? null, schema: { safeParse: (data: unknown) => ({ success: true, data }) } }) as never;
  it.each([
    ["draftLock", () => objectTypeRegistry.register(definition(), "@example/records")],
    ["accessCheck", () => void objectTypeRegistry.removeByPackage("@example/records")],
  ] as const)("writes nothing when the type changes during the save (%s)", async (step, change) => {
    // A record that stands, so that the save asks every step.
    await call("user-1");
    note = "second";
    during[step] = change;
    await call("user-1");
    expect(during[step]).toBeNull();
    expect(rows()).toEqual([["user", "user-1", "private", "first"]]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("no longer stands"));
  });

  it("refuses an exact save of data that the type gives no identity", async () => {
    const save = createObjectsPrimitiveHandlers()["objects_save"]({
      primitiveName: "objects_save",
      input: { typeHint: TYPE, exactType: true, rawData: { note: "without a key" } },
      actor: actorContextToObjectsEnvelope({
        principalType: "HumanUser", principalId: "user-1", organizationId: "org-1", orgRole: "member",
        authSource: "worker", policyVersion: "v1",
      } as never),
      mode: "agentic",
    } as never);
    await expect(save).rejects.toMatchObject({ code: "OBJECTS_EXACT_TYPE_NOT_HELD" });
    expect(rows()).toEqual([]);
  });

  it.each([
    ["removed during the edge-bound lookup", "edge", () => void objectTypeRegistry.removeByPackage("@example/records")],
    ["replaced during the draft lock", "draftLock", () => objectTypeRegistry.register(definition(), "@example/records")],
  ] as const)("refuses a direct exact save of a record with an external id whose type is %s", async (_name, step, change) => {
    const key = Symbol.for("@cinatra-ai/host:extension-object-type-serve/v1");
    const slot = globalThis as unknown as Record<symbol, unknown>;
    const before = slot[key];
    let changed = false;
    const once = () => {
      if (!changed) change();
      changed = true;
    };
    if (step === "edge") slot[key] = { resolveObjectType: async () => (once(), { kind: "none" }) };
    else during.draftLock = once;
    try {
      const save = createObjectsPrimitiveHandlers()["objects_save"]({
        primitiveName: "objects_save",
        input: { typeHint: TYPE, exactType: true, rawData: { external_id: "x-1" } },
        actor: actorContextToObjectsEnvelope({
          principalType: "HumanUser", principalId: "user-1", organizationId: "org-1", orgRole: "member",
          authSource: "worker", policyVersion: "v1",
        } as never),
        mode: "agentic",
      } as never);
      await expect(save).rejects.toMatchObject({ code: "OBJECTS_EXACT_TYPE_NOT_HELD" });
    } finally {
      slot[key] = before;
    }
    expect(changed).toBe(true);
    expect(rows()).toEqual([]);
  });

  it("does not write a record again after its scope was widened, and says so", async () => {
    await call("user-1");
    // An administrator may update a row of the organisation; this save still may not.
    orgRole = "org_admin";
    const [stored] = [...store.values()];
    Object.assign(stored!, { ownerLevel: "organization", ownerId: "org-1", visibility: "organization" });
    note = "second";
    await call("user-1");
    expect(rows()).toEqual([["organization", "org-1", "organization", "first"]]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("never changes an existing row's ownership or visibility"));
  });
});
