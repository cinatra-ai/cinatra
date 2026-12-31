// A record an extension writes through its objects port inside an agent run stays
// in the scope of the run: the real objects handlers and the real access check.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

type Row = Record<string, unknown> & { id: string; version: number };
const store = new Map<string, Row>();

vi.mock("@/lib/objects-store", async () => {
  // The rule of the read's row filter, on the row as it was stored.
  const { actorMaySeeRow } = await import("@/lib/derived-store-ownership");
  const { resolveProjectInheritanceForType } = await import("@/lib/project-inheritance");
  return {
    upsertObjectAndEnqueue: ({ upsertInput, explicitProjectBinding }: { upsertInput: Record<string, unknown> & { id: string; type: string }; explicitProjectBinding?: string | null }) => {
      const before = store.get(upsertInput.id);
      // As the real writer does: the row takes the stated project, else the one of the frame.
      const projectId = explicitProjectBinding !== undefined ? explicitProjectBinding : resolveProjectInheritanceForType(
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
  // As the real one: a registered name is kept; data with an address is sorted as a contact.
  classifyObject: async (rawData: Record<string, unknown>, typeHint?: string) => {
    const { objectTypeRegistry: registry } = await import("../../../packages/objects/src/registry");
    const type = typeHint && registry.resolve(typeHint)
      ? typeHint
      : rawData.email ? "@cinatra-ai/entity-contacts:contact" : "@example/record:note";
    return {
      type, confidence: 0.9, isNewType: false, normalizedData: { ...rawData },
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
  typeHasActiveDedicatedClaim: async () => false,
}));
vi.mock("@/lib/objects/draftable-lock-gate", () => ({ assertDraftableWriteAllowed: async () => {} }));
const host = vi.hoisted(() => ({ orgRole: "member" as string | undefined, grants: [] as object[], teams: [] as string[], asked: [] as string[][] }));
vi.mock("@/lib/project-writable", async (original) => {
  const real = await original<typeof import("@/lib/project-writable")>();
  return {
    ...real,
    assertProjectWritable: (actor: never, projectId: string, mode: "write") =>
      real.assertProjectWritable(actor, projectId, mode, { readProjectRow: async (id) => ({ id, archivedAt: null }) as never }),
  };
});
vi.mock("@/lib/better-auth-db", () => ({ betterAuthDb: {} }));
vi.mock("@/lib/auth-session", () => ({
  resolveOrgRoleForUser: async () => "member",
  resolveActorGrantsForUserInOrg: async (userId: string, orgId: string) => {
    host.asked.push([userId, orgId]);
    return { orgRole: host.orgRole, projectGrants: host.grants, teamIds: host.teams };
  },
  getActorContext: async () => undefined,
}));

import { withActorContext } from "@cinatra-ai/llm";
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
const grant = (effectiveRole: string) => ({ projectId: "project-1", effectiveRole, accessSource: "direct" });
const human = (userId: string) => ({
  principalType: "HumanUser", principalId: userId, organizationId: "org-1", orgRole: "member",
  authSource: "ui", policyVersion: "v1",
});
const transport = { orgId: "org-1", userId: "user-1" };

const write = async (key = "k-1") =>
  createExtensionHostContext("@example/connector", ["objects"]).objects.write(TYPE, { key });
const inFrame = <T>(frame: object, run: () => Promise<T>) => mcpRequestContextStorage.run(frame as never, run);
const rows = () => [...store.values()].map((row) => [row.ownerLevel, row.ownerId, row.visibility]);
const read = (userId: string, objectId: string, teamIds: string[] = [], projectGrants: object[] = []) =>
  createObjectsPrimitiveHandlers()["objects_get"]({
    primitiveName: "objects_get",
    input: { objectId },
    actor: actorContextToObjectsEnvelope({ ...human(userId), teamIds, projectGrants } as never),
    mode: "agentic",
  } as never) as Promise<{ object: unknown }>;

afterEach(() => {
  vi.unstubAllEnvs();
});

beforeEach(() => {
  store.clear();
  host.orgRole = "member";
  host.grants = [grant("write")];
  host.teams = ["team-1", "team-2"];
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

/** A step of a project run whose actor holds what `grants` says on the project, and nothing more. */
const asStep = <T>(grants: object[], call: () => Promise<T>) =>
  inFrame(run("project", "project-1"), async () =>
    withActorContext({ ...human("user-1"), teamIds: ["team-1"], projectGrants: grants } as never, () => call()));
const stored = () => [...store.values()].map((row) => [row.ownerLevel, row.ownerId, row.visibility, row.projectId]);

describe("a record an extension writes inside an agent run", () => {
  it.each([
    ["team", "team-1", ["team", "team-1", "team"]],
    ["user", "user-1", ["user", "user-1", "private"]],
    ["organization", "org-1", ["organization", "org-1", "organization"]],
  ])("of a %s scope stays in that scope", async (tier, id, stored) => {
    await inFrame(run(tier, id), () => write());
    expect(rows()).toEqual([stored]);
  });

  it("of a project run is bound to that project, where the run's actor may write it", async () => {
    await asStep([grant("write")], () => write());
    expect(stored()).toEqual([["organization", "org-1", "private", "project-1"]]);
  });

  // The person holds write on the project; the run's actor holds less, and the save is the run's.
  it.each([
    ["holds only a read grant", [grant("read")], "Requires write"],
    ["holds no grant", [], "not found"],
  ])("of a project run is refused where the run's actor %s", async (_name, grants, why) => {
    await expect(asStep(grants, () => write())).rejects.toThrow(why);
    expect(stored()).toEqual([]);
  });

  it("of a project run is refused where the call brings no actor of the run", async () => {
    await expect(inFrame(run("project", "project-1"), () => write())).rejects.toThrow("not found");
    expect(stored()).toEqual([]);
  });

  it.each([
    ["team", "team-1"],
    ["user", "user-1"],
  ])("of a %s run is read back through the port", async (tier, id) => {
    const port = () => createExtensionHostContext("@example/connector", ["objects"]).objects;
    const found = await inFrame(run(tier, id), async () => {
      const saved = await port().write(TYPE, { key: "k-1" });
      return port().read(TYPE, saved.id);
    });
    expect(found).toBeTruthy();
  });

  it("of a project run is read back with a read grant, and by no person who has left", async () => {
    const port = () => createExtensionHostContext("@example/connector", ["objects"]).objects;
    const saved = await asStep([grant("write")], () => port().write(TYPE, { key: "k-1" }));
    const reread = () => inFrame(run("project", "project-1"), () => port().read(TYPE, saved.id));
    host.grants = [grant("read")];
    expect(await reread()).toBeTruthy();
    host.orgRole = undefined;
    expect(await reread()).toBeNull();
    expect(host.asked).toContainEqual(["user-1", "org-1"]);
  });

  it("is refused in a project run where its type carries no project", async () => {
    const contact = "@cinatra-ai/entity-contacts:contact";
    objectTypeRegistry.register(
      { type: contact, identityKey: (data: { key?: string }) => data.key ?? null, schema: { safeParse: (data: unknown) => ({ success: true, data }) } } as never,
      "@example/records",
    );
    const port = () => createExtensionHostContext("@example/connector", ["objects"]).objects;
    await expect(asStep([grant("write")], () => port().write(contact, { key: "k-1" }))).rejects.toThrow("cannot be bound to a project");
    expect(rows()).toEqual([]);
    // An unknown name with contact data is sorted as a contact: decided on what would be stored.
    await expect(asStep([grant("write")], () =>
      port().write("@example/record:unknown", { key: "k-2", email: "someone@example.test" })))
      .rejects.toThrow("cannot be bound to a project");
    expect(rows()).toEqual([]);
    await inFrame(run("team", "team-1"), () => port().write(contact, { key: "k-1" }));
    expect([...store.values()].map((row) => row.type)).toEqual([contact]);
    expect(rows()).toEqual([["team", "team-1", "team"]]);
  });

  it("of a team run is not read back by a person who has left that team", async () => {
    const port = () => createExtensionHostContext("@example/connector", ["objects"]).objects;
    const saved = await inFrame(run("team", "team-1"), () => port().write(TYPE, { key: "k-1" }));
    expect(await inFrame(run("team", "team-1"), () => port().read(TYPE, saved.id))).toBeTruthy();
    host.teams = ["team-2"];
    expect(await inFrame(run("team", "team-1"), () => port().read(TYPE, saved.id))).toBeNull();
  });

  // The person reads this row outside a run, on the team membership. The run reads it on its
  // project grant; its scope names no team, so the membership alone opens nothing.
  it("of a project run is not read back on a team membership its scope does not name", async () => {
    const port = () => createExtensionHostContext("@example/connector", ["objects"]).objects;
    const saved = await inFrame(run("team", "team-1"), () => port().write(TYPE, { key: "k-1" }));
    Object.assign(store.get(saved.id)!, { ownerLevel: "team", ownerId: "team-2", visibility: "team", projectId: "project-1" });
    const reread = () => inFrame(run("project", "project-1"), () => port().read(TYPE, saved.id));
    expect(await reread()).toBeTruthy();
    host.grants = [];
    expect((await read("user-1", saved.id, host.teams)).object).toBeTruthy();
    expect(await reread()).toBeNull();
  });

  // Outside a run the person reads every one of these rows, so that only the run's scope can refuse.
  it.each([
    ["an organization", "organization", "org-1", { ownerLevel: "team", ownerId: "team-2", visibility: "team" }],
    ["an organization", "organization", "org-1", { ownerLevel: "user", ownerId: "user-1", visibility: "private" }],
    ["an organization", "organization", "org-1", { ownerLevel: "user", ownerId: "user-1", visibility: "private", projectId: "project-1" }],
    ["a project", "project", "project-1", { ownerLevel: "team", ownerId: "team-2", visibility: "team", projectId: "project-2" }],
    ["a project", "project", "project-1", { ownerLevel: "user", ownerId: "user-1", visibility: "private", projectId: "project-2" }],
  ])("is not read back by %s run beyond its scope (%#)", async (_name, tier, id, scope) => {
    const port = () => createExtensionHostContext("@example/connector", ["objects"]).objects;
    const saved = await inFrame(run("team", "team-1"), () => port().write(TYPE, { key: "k-1" }));
    Object.assign(store.get(saved.id)!, scope);
    host.grants = [grant("write"), { ...grant("write"), projectId: "project-2" }];
    expect((await read("user-1", saved.id, host.teams, host.grants)).object).toBeTruthy();
    expect(await inFrame(run(tier, id), () => port().read(TYPE, saved.id))).toBeNull();
  });

  it.each([
    ["of another team of the same person", { ownerLevel: "team", ownerId: "team-2", visibility: "team" }],
    ["private to the run's person", { ownerLevel: "user", ownerId: "user-1", visibility: "private" }],
  ])("is not read back by a team run when it is %s", async (_name, scope) => {
    const port = () => createExtensionHostContext("@example/connector", ["objects"]).objects;
    const saved = await inFrame(run("team", "team-1"), () => port().write(TYPE, { key: "k-1" }));
    Object.assign(store.get(saved.id)!, scope);
    // The person, outside a run and with both teams, does see the row.
    expect((await read("user-1", saved.id, ["team-1", "team-2"])).object).toBeTruthy();
    expect(await inFrame(run("team", "team-1"), () => port().read(TYPE, saved.id))).toBeNull();
  });

  it.each(["", "true"])("is not written onto a record of the same key in another team (A2A_DEV_BYPASS=%s)", async (bypass) => {
    vi.stubEnv("A2A_DEV_BYPASS", bypass);
    // An admin holds the update right, so that only the scope of the run can refuse.
    const admin = (team: string) => ({ ...run("team", team), orgRole: "org_admin" });
    await inFrame(admin("team-1"), () => write());
    await inFrame(admin("team-1"), () => write());
    const stored = JSON.stringify([...store.values()]);
    expect([...store.values()].map((row) => row.version)).toEqual([2]);
    await expect(inFrame(admin("team-2"), () => write())).rejects.toThrow("Access denied.");
    expect(JSON.stringify([...store.values()])).toBe(stored);
  });

  it("of a step that acts as a person stays in the run's scope", async () => {
    await inFrame(run("team", "team-1"), async () =>
      withActorContext({ ...human("user-1"), teamIds: ["team-1"] } as never, () => write()));
    expect(rows()).toEqual([["team", "team-1", "team"]]);
  });

  // A limit, pinned: the port saves as the service actor of the call, which is not the person a
  // personal record belongs to. A change of who the port writes as changes this test.
  it("does not save the same record of a personal run a second time", async () => {
    for (const [role, refusal] of [["member", "Access denied."], ["org_admin", "only that person's own call writes"]]) {
      store.clear();
      const frame = { ...run("user", "user-1"), orgRole: role };
      await inFrame(frame, () => write());
      await expect(inFrame(frame, () => write())).rejects.toThrow(refusal);
      expect([...store.values()].map((row) => row.version)).toEqual([1]);
    }
  });
});
