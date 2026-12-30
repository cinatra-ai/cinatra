// A record an extension writes through its objects port inside an agent run stays
// in the scope of the run: the real objects handlers and the real access check.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

type Row = Record<string, unknown> & { id: string; version: number };
const store = new Map<string, Row>();

vi.mock("@/lib/objects-store", async () => {
  // The rule of the read's row filter, on the row as it was stored.
  const { actorMaySeeRow } = await import("@/lib/derived-store-ownership");
  const { resolveProjectInheritanceForType } = await import("@/lib/project-inheritance");
  return {
    upsertObjectAndEnqueue: ({ upsertInput }: { upsertInput: Record<string, unknown> & { id: string; type: string } }) => {
      const before = store.get(upsertInput.id);
      // As the real writer does: the row takes the project of the frame.
      const projectId = resolveProjectInheritanceForType(
        mcpRequestContextStorage.getStore()?.projectContext?.projectId,
        upsertInput.type,
      );
      const row = { ...upsertInput, projectId, version: (before?.version ?? 0) + 1, deletedAt: null } as Row;
      store.set(upsertInput.id, row);
      return { ...row, changeSetId: "cs-1" };
    },
    getObjectById: (id: string, _scope: unknown, actor?: unknown) => {
      const row = store.get(id);
      if (!row || !actor) return row ?? null;
      return actorMaySeeRow(actor as never, row as never) ? row : null;
    },
    listObjectsByFilter: () => [],
    softDeleteObject: () => {},
  };
});
vi.mock("../../../packages/objects/src/classifier", () => ({
  classifyObject: async (rawData: Record<string, unknown>) => ({
    type: "@example/record:note", confidence: 0.9, isNewType: false, normalizedData: { ...rawData },
    inferredTypeName: null, inferredCategory: null, canonicalKeys: null,
  }),
}));
vi.mock("../../../packages/objects/src/graphiti-client", () => ({
  searchNodes: async () => ({ nodes: [] }),
  identityHashToUuid: (hash: string, group: string) => "obj-" + group + "-" + hash,
}));
vi.mock("@/lib/objects/claim-activation-gate", () => ({
  assertActivatedTypePayloadValid: () => {},
  typeHasActiveDedicatedClaim: async () => false,
}));
vi.mock("@/lib/objects/draftable-lock-gate", () => ({ assertDraftableWriteAllowed: async () => {} }));
const host = vi.hoisted(() => ({ orgRole: "member" as string | undefined, session: undefined as unknown, asked: [] as string[][] }));
vi.mock("@/lib/better-auth-db", () => ({ betterAuthDb: {} }));
vi.mock("@/lib/auth-session", () => ({
  resolveOrgRoleForUser: async () => "member",
  resolveActorGrantsForUserInOrg: async (userId: string, orgId: string) => {
    host.asked.push([userId, orgId]);
    return { orgRole: host.orgRole, projectGrants: [{ projectId: "project-1", effectiveRole: "write", accessSource: "direct" }], teamIds: ["team-1"] };
  },
  getActorContext: async () => host.session,
}));

import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server/request-context";

import { createObjectsPrimitiveHandlers } from "../../../packages/objects/src/mcp/handlers";
import { actorContextToObjectsEnvelope } from "../../../packages/objects/src/objects-actor-envelope";
import { objectTypeRegistry } from "../../../packages/objects/src/registry";

import { createExtensionHostContext } from "@/lib/extension-host-context";

// No run row here: the type is served by its default version.
vi.mock("@/lib/extension-edge-bound-serving", async (original) => ({
  ...((await original()) as object),
  resolveEdgeBoundObjectType: async () => ({ kind: "global" }),
}));

const TYPE = "@example/record:note";
const human = (userId: string) => ({
  principalType: "HumanUser", principalId: userId, organizationId: "org-1", orgRole: "member",
  authSource: "ui", policyVersion: "v1",
});
const transport = { orgId: "org-1", userId: "user-1" };

const write = async (key = "k-1") =>
  createExtensionHostContext("@example/connector", ["objects"]).objects.write(TYPE, { key });
const inFrame = <T>(frame: object, run: () => Promise<T>) => mcpRequestContextStorage.run(frame as never, run);
const rows = () => [...store.values()].map((row) => [row.ownerLevel, row.ownerId, row.visibility]);
const read = (userId: string, objectId: string) =>
  createObjectsPrimitiveHandlers()["objects_get"]({
    primitiveName: "objects_get",
    input: { objectId },
    actor: actorContextToObjectsEnvelope(human(userId) as never),
    mode: "agentic",
  } as never) as Promise<{ object: unknown }>;

beforeEach(() => {
  store.clear();
  host.orgRole = "member";
  host.session = undefined;
  host.asked.length = 0;
  objectTypeRegistry.removeByPackage("@example/records");
  objectTypeRegistry.register(
    { type: TYPE, identityKey: (data: { key?: string }) => data.key ?? null, schema: { safeParse: (data: unknown) => ({ success: true, data }) } } as never,
    "@example/records",
  );
});

/** The frame of a tool call of an agent run, as the transport stamps it. */
const run = (tier: string, id: string) => {
  const oboCeiling = tier === "organization" ? [{ tier, id }] : [{ tier, id }, { tier: "organization", id: "org-1" }];
  return {
    ...transport,
    orgRole: "member",
    delegatedActor: { delegation: "agent_run", userId: "user-1", orgId: "org-1", runId: "run-1", platformRole: "member", oboCeiling },
    oboCeiling,
  };
};

describe("a record an extension writes inside an agent run", () => {
  it.each([
    ["team", "team-1", ["team", "team-1", "team"]],
    ["user", "user-1", ["user", "user-1", "private"]],
    ["organization", "org-1", ["organization", "org-1", "organization"]],
  ])("of a %s scope stays in that scope", async (tier, id, stored) => {
    await inFrame(run(tier, id), () => write());
    expect(rows()).toEqual([stored]);
  });

  it("of a project run is bound to that project", async () => {
    await inFrame(run("project", "project-1"), () => write());
    expect([...store.values()].map((row) => row.projectId)).toEqual(["project-1"]);
  });

  it.each([
    ["team", "team-1"],
    ["user", "user-1"],
    ["project", "project-1"],
  ])("of a %s run is read back through the port", async (tier, id) => {
    const port = () => createExtensionHostContext("@example/connector", ["objects"]).objects;
    const found = await inFrame(run(tier, id), async () => {
      const saved = await port().write(TYPE, { key: "k-1" });
      return port().read(TYPE, saved.id);
    });
    expect(found).toBeTruthy();
  });

  it("is refused in a project run where its type carries no project", async () => {
    const contact = "@cinatra-ai/entity-contacts:contact";
    objectTypeRegistry.register(
      { type: contact, identityKey: (data: { key?: string }) => data.key ?? null, schema: { safeParse: (data: unknown) => ({ success: true, data }) } } as never,
      "@example/records",
    );
    const port = () => createExtensionHostContext("@example/connector", ["objects"]).objects;
    await expect(inFrame(run("project", "project-1"), () => port().write(contact, { key: "k-1" }))).rejects.toThrow("carries no project");
    expect(rows()).toEqual([]);
    await inFrame(run("team", "team-1"), () => port().write(contact, { key: "k-1" }));
    expect(rows()).toEqual([["team", "team-1", "team"]]);
  });

  it.each([
    ["of another team of the same person", { ownerLevel: "team", ownerId: "team-2", visibility: "team" }],
    ["private to the run's person", { ownerLevel: "user", ownerId: "user-1", visibility: "private" }],
  ])("is not read back by a team run when it is %s", async (_name, scope) => {
    const port = () => createExtensionHostContext("@example/connector", ["objects"]).objects;
    const saved = await inFrame(run("team", "team-1"), () => port().write(TYPE, { key: "k-1" }));
    Object.assign(store.get(saved.id)!, scope);
    expect(await inFrame(run("team", "team-1"), () => port().read(TYPE, saved.id))).toBeNull();
  });

  it("is not written onto a record of the same key in another team", async () => {
    await inFrame(run("team", "team-1"), () => write());
    await expect(inFrame(run("team", "team-2"), () => write())).rejects.toThrow();
    expect(rows()).toEqual([["team", "team-1", "team"]]);
  });
});
