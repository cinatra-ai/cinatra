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

const eventRuns = vi.hoisted(() => [] as unknown[]);
vi.mock("@/lib/objects-store", async () => {
  // The rule of the read's row filter, on the row as it was stored.
  const { evaluateOwnershipVisibility, vantageFromActor } = await import("@/lib/derived-store-ownership");
  return {
  upsertObjectAndEnqueue: ({ upsertInput, eventRunId }: { upsertInput: Record<string, unknown> & { id: string }; eventRunId?: string | null }) => {
    eventRuns.push(eventRunId);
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
  classifyObject: async (rawData: Record<string, unknown>, typeHint?: string, options?: unknown) => {
    held.push(options);
    return {
      type: typeHint ?? "@example/records:none", confidence: 0.9, isNewType: false, normalizedData: { ...rawData },
      inferredTypeName: null, inferredCategory: null, canonicalKeys: null,
    };
  },
}));
vi.mock("../../../packages/objects/src/graphiti-client", () => ({
  searchNodes: async () => ({ nodes: [] }),
  identityHashToUuid: (hash: string, group: string) => "obj-" + group + "-" + hash,
}));
/** Whether the type carries a dedicated claim, which the payload gate asks for. */
let dedicated = true;
vi.mock("@/lib/objects/claim-activation-gate", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  typeHasActiveDedicatedClaim: () => dedicated,
}));
vi.mock("@/lib/objects/draftable-lock-gate", () => ({ assertDraftableWriteAllowed: async () => {} }));
let orgRole = "member";
/** Runs once, during the membership lookup. */
let duringLookup: null | (() => void) = null;
vi.mock("@/lib/better-auth-db", () => ({ betterAuthDb: {} }));
vi.mock("@/lib/auth-session", () => ({
  resolveOrgRoleForUser: async () => "member",
  resolveActorGrantsForUserInOrg: async (userId: string, orgId: string) => {
    duringLookup?.();
    duringLookup = null;
    const member = orgId === "org-1" && ["user-1", "user-2"].includes(userId);
    return { orgRole: member ? orgRole : undefined, projectGrants: [], teamIds: [] };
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
  readArtifactTypeClaimsForOrg: (org: string) => org !== "org-1" ? [] : [
    { objectTypeId: "@example/records:draft", extensionPackage: "@example/records", organizationId: null, claimKind: "dedicated" },
    {
      objectTypeId: "@example/records:sent",
      extensionPackage: "@example/records",
      organizationId: null,
      claimKind: "dedicated",
    },
  ],
}));
vi.mock("@cinatra-ai/objects/claims", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveClaimWinner: (claims: Array<{ objectTypeId: string }>, asked: { objectTypeId: string }) =>
    claims.find((claim) => claim.objectTypeId === asked.objectTypeId) ?? null,
}));

import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server/request-context";

import { createObjectsPrimitiveHandlers, withAdmittedDefinition } from "../../../packages/objects/src/mcp/handlers";
import { actorContextToObjectsEnvelope } from "../../../packages/objects/src/objects-actor-envelope";

import { objectTypeRegistry } from "../../../packages/objects/src/registry";

import { registerParsedArtifactManifest } from "../../../packages/objects/src/integration/register-artifact-extensions";

import { extensionMcpRegistry, registerExtensionMcpTool } from "@/lib/extension-mcp-registry";

const TYPE = "@example/records:sent";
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
  await mcpRequestContextStorage.run({ orgId: "org-frame", userId: "frame-user", personOfCall: person(userId) } as never, () => handler({}));
}
const rows = () => [...store.values()].map((row) => [row.type, row.createdBy, row.ownerLevel, row.ownerId, row.visibility, (row.data as { note: string }).note]);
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

/** The type as an artifact pack declares it: its manifest, read by the artifact bridge. */
const declare = () =>
  registerParsedArtifactManifest(
    {
      accepts: { file: { mimeTypes: ["text/markdown"] } },
      objectTypes: [{
        type: TYPE,
        claim: "dedicated",
        schema: {
          type: "object",
          properties: { key: { type: "string" }, note: { type: "string" } },
          required: ["note"],
          "x-cinatra-identity": ["key"],
        },
      }],
    },
    "@example/records",
  );

beforeEach(() => {
  store.clear();
  note = "first";
  orgRole = "member";
  duringLookup = null;
  dedicated = true;
  installed = [{
    id: "iext-1", packageName: "@example/connector", organizationId: null, version: "1.0.0", status: "active",
    dependencies: [{ packageName: "@example/records", kind: "artifact" }], source: { type: "verdaccio", version: "1.0.0" },
  }];
  objectTypeRegistry.removeByPackage("@example/records");
  declare();
  vi.spyOn(console, "warn").mockImplementation(() => {}).mockClear();
});

describe("the records of a tool's result, saved", () => {
  it("stores a record as the own, private record of the person who calls", async () => {
    await call("user-1");
    expect(console.warn).not.toHaveBeenCalled();
    expect(rows()).toEqual([[TYPE, "user-1", "user", "user-1", "private", "first"]]);
    // The handler holds the classification to the named type.
    expect(held.at(-1)).toEqual({ exact: true });
  });

  it("lets its person read it and shows a second person of the organisation nothing", async () => {
    await call("user-1");
    const [objectId] = [...store.keys()];
    expect((await read("user-1", objectId!)).object).toMatchObject({ id: objectId, type: TYPE });
    expect((await read("user-2", objectId!)).object).toBeNull();
  });

  it("stores the record of whoever calls as that person's own", async () => {
    await call("user-2");
    expect(rows()).toEqual([[TYPE, "user-2", "user", "user-2", "private", "first"]]);
  });

  it("updates the one record when the same person's call repeats", async () => {
    await call("user-1");
    note = "second";
    await call("user-1");
    expect(rows()).toEqual([[TYPE, "user-1", "user", "user-1", "private", "second"]]);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("stores nothing for a second person whose record has the same key, and says why", async () => {
    await call("user-1");
    note = "second";
    await call("user-2");
    expect(rows()).toEqual([[TYPE, "user-1", "user", "user-1", "private", "first"]]);
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("stored: code UNKNOWN"));
  });

  it("stores a record whose type is registered again during the lookups", async () => {
    const same = objectTypeRegistry.resolve(TYPE)!;
    duringLookup = () => objectTypeRegistry.register({ ...same }, "@example/records");
    await call("user-1");
    expect(rows()).toEqual([[TYPE, "user-1", "user", "user-1", "private", "first"]]);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it.each([
    ["without an identity", undefined, () => ({ success: true }), "gives this record no identity"],
    ["with a schema that refuses", () => "k", () => ({ success: false }), "stored: code UNKNOWN"],
  ])("writes nothing of a type defined anew %s during the lookups", async (_name, identityKey, safeParse, why) => {
    duringLookup = () =>
      objectTypeRegistry.register({ type: TYPE, identityKey, schema: { safeParse } } as never, "@example/records");
    await call("user-1");
    expect(rows()).toEqual([]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(why));
  });

  it("keeps the parent a record has, which a tool's result does not name", async () => {
    await call("user-1");
    const [stored] = [...store.values()];
    Object.assign(stored!, { parentId: "parent-1", parentType: "@example/record:list" });
    note = "second";
    await call("user-1");
    expect(rows()).toEqual([[TYPE, "user-1", "user", "user-1", "private", "second"]]);
    expect([...store.values()].map((row) => [row.parentId, row.parentType])).toEqual([["parent-1", "@example/record:list"]]);
  });

  it("keeps the run, source, versions and creator of a record that a later call of its person writes again", async () => {
    await call("user-1");
    const came = { runId: "run-a", agentId: "agent-a", source: "source-a", packageVersion: "0.9.0", agentSpecVersion: "3", createdBy: "creator-1" };
    Object.assign([...store.values()][0]!, came);
    note = "changed";
    await call("user-1");
    expect([...store.values()]).toEqual([expect.objectContaining({ ...came, data: expect.objectContaining({ note: "changed" }) })]);
    // The history names who wrote: this call is of no run (cinatra#6310).
    expect(eventRuns.at(-1)).toBeNull();
  });

  it.each([true, false])("stores no record that the type's schema does not accept (dedicated claim: %s)", async (claimed) => {
    dedicated = claimed;
    note = undefined as never;
    await call("user-1");
    expect(rows()).toEqual([]);
    expect(console.warn).toHaveBeenCalledTimes(1);
    const why = claimed ? "stored: code UNKNOWN" : "stored: code OBJECTS_EXACT_TYPE_NOT_HELD";
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(why));
  });

  it("refuses an exact save of data that the type gives no identity", async () => {
    const save = withAdmittedDefinition(objectTypeRegistry.hold(TYPE)!, () => createObjectsPrimitiveHandlers()["objects_save"]({
      primitiveName: "objects_save",
      input: { typeHint: TYPE, rawData: { note: "without a key" } },
      actor: actorContextToObjectsEnvelope({
        principalType: "HumanUser", principalId: "user-1", organizationId: "org-1", orgRole: "member",
        authSource: "worker", policyVersion: "v1",
      } as never),
      mode: "agentic",
    } as never));
    await expect(save).rejects.toMatchObject({ code: "OBJECTS_EXACT_TYPE_NOT_HELD" });
    expect(rows()).toEqual([]);
  });

  const saveAs = (input: Record<string, unknown>) =>
    createObjectsPrimitiveHandlers()["objects_save"]({
      primitiveName: "objects_save",
      input,
      actor: actorContextToObjectsEnvelope({
        principalType: "HumanUser", principalId: "user-1", organizationId: "org-1", orgRole: "member",
        authSource: "worker", policyVersion: "v1",
      } as never),
      mode: "agentic",
    } as never);

  it("takes no exact save from the input of a call", async () => {
    await expect(saveAs({ typeHint: TYPE, exactType: true, rawData: { key: "k-1", note: "n" } })).rejects.toThrow(/exactType/);
    expect(rows()).toEqual([]);
  });

  it("holds a save of another type to nothing that was admitted", async () => {
    const OTHER = "@example/records:other";
    objectTypeRegistry.register({ ...objectTypeRegistry.resolve(TYPE)!, type: OTHER, identityKey: undefined }, "@example/records");
    held.length = 0;
    await withAdmittedDefinition(objectTypeRegistry.hold(TYPE)!, () => saveAs({ typeHint: OTHER, rawData: { note: "n" } }));
    expect(rows()).toEqual([[OTHER, "user-1", "user", "user-1", "private", "n"]]);
    // An ordinary save: the classifier was not told to hold to the named type.
    expect(held).toEqual([undefined]);
  });

  it("does not write a record again after its scope was widened, and says so", async () => {
    await call("user-1");
    // An administrator may update a row of the organisation; this save still may not.
    orgRole = "org_admin";
    const [stored] = [...store.values()];
    Object.assign(stored!, { ownerLevel: "organization", ownerId: "org-1", visibility: "organization" });
    note = "second";
    await call("user-1");
    expect(rows()).toEqual([[TYPE, "user-1", "organization", "org-1", "organization", "first"]]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("stored: code OBJECTS_COLLISION_SCOPE_CHANGE_REJECTED"));
  });
});
