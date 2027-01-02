// What an extension writes through its objects port, saved and read by the real
// objects handlers under the real access check; only the rows are kept in memory.
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

type Row = Record<string, unknown> & { id: string; version: number };
const store = new Map<string, Row>();

vi.mock("@/lib/objects-store", async () => {
  // The rule of the read's row filter, on the row as it was stored.
  const { evaluateOwnershipVisibility, vantageFromActor } = await import("@/lib/derived-store-ownership");
  return {
    upsertObjectAndEnqueue: (input: { upsertInput: Record<string, unknown> & { id: string }; explicitProjectBinding?: string | null }) => {
      const { upsertInput } = input;
      const before = store.get(upsertInput.id);
      // As the real writer binds: the stated project, else the one of the frame.
      const projectId = input.explicitProjectBinding !== undefined
        ? input.explicitProjectBinding
        : (mcpRequestContextStorage.getStore()?.projectContext?.projectId ?? null);
      const row = { ...upsertInput, projectId, version: (before?.version ?? 0) + 1, deletedAt: null } as Row;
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
  classifyObject: async (rawData: Record<string, unknown>, typeHint?: string) => ({
    type: typeHint ?? "@example/record:note", confidence: 0.9, isNewType: false, normalizedData: { ...rawData },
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
    return { orgRole: host.orgRole, projectGrants: [], teamIds: [] };
  },
  getActorContext: async () => host.session,
}));

import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server/request-context";
import { withActorContext } from "@cinatra-ai/llm/actor-context";

import { createObjectsPrimitiveHandlers } from "../../../packages/objects/src/mcp/handlers";
import { actorContextToObjectsEnvelope } from "../../../packages/objects/src/objects-actor-envelope";
import { registerMemoryConceptType } from "../../../packages/objects/src/integration/register-types";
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
const personOfCall = { userId: "user-1", organizationId: "org-1" };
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

describe("a record an extension writes through its objects port", () => {
  it.each([
    ["the person of the call", () => inFrame({ ...transport, personOfCall }, () => write())],
    ["the person of a chat turn", () =>
      inFrame({ ...transport, delegatedActor: { delegation: "chat", userId: "user-1", orgId: "org-1", platformRole: "member" } }, () => write())],
    ["a signed-in person on a page", () => { host.session = human("user-1"); return write(); }],
  ])("is the own, private record of %s", async (_name, act) => {
    const { id } = await act();
    expect([...store.values()].map((row) => row.source)).toEqual(["ui"]);
    expect(rows()).toEqual([["user", "user-1", "private"]]);
    expect(host.asked).toEqual([["user-1", "org-1"]]);
    expect((await read("user-1", id)).object).toBeTruthy();
    expect((await read("user-2", id)).object).toBeNull();
  });

  const chatFrame = (userId: string) => ({
    orgId: "org-1", userId,
    delegatedActor: { delegation: "chat", userId, orgId: "org-1", platformRole: "member" },
  });
  const callFrame = (userId: string) => ({ orgId: "org-1", userId, personOfCall: { userId, organizationId: "org-1" } });
  const port = () => createExtensionHostContext("@example/connector", ["objects"]).objects;

  it.each([
    ["a tool call over MCP", callFrame],
    ["a chat turn", chatFrame],
  ])("is read back through the port in %s, and by no other person", async (_name, frameOf) => {
    const { id } = await inFrame(frameOf("user-1"), () => write());
    expect(await inFrame(frameOf("user-1"), () => port().read(TYPE, id))).toMatchObject({ type: TYPE });
    expect(await inFrame(frameOf("user-2"), () => port().read(TYPE, id))).toBeNull();
  });

  const sources = () => [...store.values()].map((row) => row.source);

  it("keeps where it comes from, for a signed-in person on a page", async () => {
    host.session = human("user-1");
    await write();
    expect(sources()).toEqual(["ui"]);
  });

  // As the dispatcher of package jobs runs a worker: the actor context of the person, and no session.
  it("is the own, private record of the person of a background job, and says that a job stored it", async () => {
    await withActorContext({ ...human("user-1"), authSource: "worker" } as never, () => write());
    // A later run of the job saves onto the same record.
    await withActorContext({ ...human("user-1"), authSource: "worker" } as never, () => write());
    expect(rows()).toEqual([["user", "user-1", "private"]]);
    expect([...store.values()].map((row) => row.version)).toEqual([2]);
    expect(sources()).toEqual(["worker"]);
  });

  describe("for a type whose owner is taken from the caller", () => {
    const MEMORY = "@cinatra-ai/memory:concept";
    const bundleId = "6f1c2b9e-3f4a-4c1d-9a57-2b8d0e6c4a11";
    const concept = (bodyMarkdown: string) => ({
      conceptId: "notes/one", bundleId, okfType: "note", frontmatter: { type: "note" }, bodyMarkdown, links: [],
      externalId: createHash("sha256").update(bundleId + "\0" + "notes/one").digest("hex"),
    });
    const writeConcept = (body: string) => port().write(MEMORY, concept(body));
    const second = { orgId: "org-1", userId: "user-2", personOfCall: { userId: "user-2", organizationId: "org-1" } };
    const stored = () => [...store.values()].map((row) => [row.type, row.ownerId, (row.data as { bodyMarkdown: string }).bodyMarkdown]);

    beforeEach(async () => {
      objectTypeRegistry.removeByPackage("@cinatra-ai/memory");
      registerMemoryConceptType();
      await inFrame({ ...transport, personOfCall }, () => writeConcept("first"));
    });

    it("stores the person's own, private record of that type, and the person writes it again", async () => {
      expect(rows()).toEqual([["user", "user-1", "private"]]);
      await inFrame({ ...transport, personOfCall }, () => writeConcept("again"));
      expect(stored()).toEqual([[MEMORY, "user-1", "again"]]);
    });

    it.each(["member", "org_admin"])("takes nothing onto it from another person with the role %s", async (role) => {
      host.orgRole = role;
      await expect(inFrame(second, () => writeConcept("other"))).rejects.toThrow();
      expect(stored()).toEqual([[MEMORY, "user-1", "first"]]);
    });

    it("takes nothing from an administrator whose save states no ownership at all", async () => {
      const save = createObjectsPrimitiveHandlers()["objects_save"]({
        primitiveName: "objects_save",
        input: { typeHint: MEMORY, rawData: concept("other") },
        actor: actorContextToObjectsEnvelope({ ...human("user-2"), orgRole: "org_admin" } as never),
        mode: "agentic",
      } as never);
      expect(await save.catch((err: unknown) => err)).toMatchObject({ statusCode: 404, reason: "hidden", message: "Not found." });
      expect(stored()).toEqual([[MEMORY, "user-1", "first"]]);
    });
  });

  it("takes no save of an administrator that states no ownership, of an ordinary type", async () => {
    await inFrame({ ...transport, personOfCall }, () => write());
    const save = () =>
      createObjectsPrimitiveHandlers()["objects_save"]({
        primitiveName: "objects_save",
        input: { typeHint: TYPE, rawData: { key: "k-1", note: "other" } },
        actor: actorContextToObjectsEnvelope({ ...human("user-2"), orgRole: "org_admin" } as never),
        mode: "agentic",
      } as never);
    // A personal record is not found for anyone but its owner (cinatra#7766).
    expect(await save().catch((err: unknown) => err)).toMatchObject({ statusCode: 404, reason: "hidden", message: "Not found." });
    // An opened record is not personal: the save's own rule still refuses it.
    for (const row of store.values()) row.visibility = "organization";
    await expect(save()).rejects.toThrow("own call");
    expect([...store.values()].map((row) => [row.ownerId, (row.data as { note?: string }).note])).toEqual([["user-1", undefined]]);
  });

  /** A save that names no owner, by a caller who carries a user id. */
  const saveAs = (userId: string | null) =>
    createObjectsPrimitiveHandlers()["objects_save"]({
      primitiveName: "objects_save",
      input: { typeHint: TYPE, rawData: { key: "k-1", note: "other" } },
      actor: { actorType: "model", source: "agent", orgId: "org-1", ...(userId ? { userId } : {}) },
      mode: "agentic",
    } as never);
  const notes = () => [...store.values()].map((row) => (row.data as { note?: string }).note);

  it.each([
    ["the person's own session or token", { ...transport, personOfCall }],
    ["the person's chat turn", chatFrame("user-1")],
    ["a run of the person, marked by its id", { ...transport, runId: "run-1" }],
    ["a run of the person, marked by its attempt", { ...transport, runAttempt: "attempt-1" }],
    ["a run of the person, marked by its ceiling", { ...transport, oboCeiling: [{ tier: "organization", id: "org-1" }] }],
    ["a run of the person, marked by its token", { ...transport, delegatedActor: { delegation: "agent_run", userId: "user-1", orgId: "org-1", runId: "run-1" } }],
  ])("takes a later save of %s", async (_name, frame) => {
    await inFrame({ ...transport, personOfCall }, () => write());
    await inFrame(frame, () => saveAs("user-1"));
    expect(notes()).toEqual(["other"]);
  });

  it.each([
    ["a call that is not the person's own", transport, "user-1", {}],
    ["a run whose request says the person is not the caller", { ...transport, runId: "run-1", userIsCaller: false }, "user-1", {}],
    ["a call between agents that states the person", { ...transport, personOfCall, a2aActorContext: { userId: "user-1", orgId: "org-1" } }, "user-1", {}],
    ["a call between agents beside a run mark", { ...transport, runId: "run-1", a2aActorContext: { userId: "user-1", orgId: "org-1" } }, "user-1", {}],
    ["a development caller without a session", { orgId: "org-1" }, null, { A2A_DEV_BYPASS: "true" }],
  ])("takes no save of %s", async (_name, frame, userId, env) => {
    await inFrame({ ...transport, personOfCall }, () => write());
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value as string);
    try {
      await expect(inFrame(frame, () => saveAs(userId))).rejects.toThrow("own call");
    } finally {
      vi.unstubAllEnvs();
    }
    expect(notes()).toEqual([undefined]);
  });

  it("takes no save of an identity of another agent, also beside a run mark", async () => {
    await inFrame({ ...transport, personOfCall }, () => write());
    const save = () =>
      createObjectsPrimitiveHandlers()["objects_save"]({
        primitiveName: "objects_save",
        input: { typeHint: TYPE, rawData: { key: "k-1", note: "other" } },
        actor: { actorType: "a2a", source: "a2a", orgId: "org-1", userId: "user-1" },
        mode: "agentic",
      } as never);
    await expect(inFrame({ ...transport, runId: "run-1" }, save)).rejects.toThrow("own call");
    expect(notes()).toEqual([undefined]);
  });

  it("is bound to no project of the request", async () => {
    await inFrame({ ...transport, personOfCall, projectContext: { projectId: "project-1" } }, () => write());
    expect([...store.values()].map((row) => row.projectId)).toEqual([null]);
  });

  it.each([
    ["a service account, whose call carries its creator's id", () => inFrame({ ...transport, userIsCaller: false }, () => write())],
    ["a call between agents", () =>
      inFrame({ ...transport, personOfCall, a2aActorContext: { userId: "user-1", orgId: "org-1" } }, () => write())],
    ["a request that states no person, whatever context runs inside it", () =>
      inFrame(transport, async () => withActorContext(human("user-1") as never, () => write()))],
    ["a background job of the system", () =>
      withActorContext({ ...human("system"), principalType: "InternalWorker" } as never, () => write())],
  ])("is not written for %s", async (_name, act) => {
    await expect(act()).rejects.toThrow("names no person");
    expect(rows()).toEqual([]);
  });

  it("is not written for a person who is no member any more", async () => {
    host.orgRole = undefined;
    await expect(inFrame({ ...transport, personOfCall }, () => write())).rejects.toThrow("no member");
    expect(rows()).toEqual([]);
  });

  it("does not reach another person's record of the same key", async () => {
    await inFrame({ ...transport, personOfCall }, () => write());
    const other = { userId: "user-2", organizationId: "org-1" };
    const refused = await inFrame({ orgId: "org-1", userId: "user-2", personOfCall: other }, () => write()).catch((err: unknown) => err);
    expect(refused).toMatchObject({ message: "Not found." });
    expect(rows()).toEqual([["user", "user-1", "private"]]);
    expect([...store.values()].map((row) => row.version)).toEqual([1]);
  });

  it.each(["member", "org_admin"])("does not write onto a record of another scope with the same key, for a %s", async (role) => {
    host.orgRole = role;
    await inFrame({ ...transport, personOfCall }, () => write());
    Object.assign([...store.values()][0]!, { ownerLevel: "organization", ownerId: "org-1", visibility: "organization", version: 1 });
    await expect(inFrame({ ...transport, orgRole: role, personOfCall }, () => write())).rejects.toThrow();
    expect([...store.values()].map((row) => [row.ownerLevel, row.version])).toEqual([["organization", 1]]);
  });

  it.each([
    ["a run id", { runId: "run-1" }],
    ["a run attempt", { runAttempt: "attempt-1" }],
    ["a run's ceiling", { oboCeiling: [{ tier: "organization", id: "org-1" }] }],
    ["a run's token", { delegatedActor: { delegation: "agent_run", userId: "user-1", orgId: "org-1", runId: "run-1" } }],
  ])("keeps the run's rule for a call with %s", async (_name, mark) => {
    // The person rule would ask about the membership and refuse here.
    host.orgRole = undefined;
    await inFrame({ ...transport, orgRole: "member", ...mark }, () => write());
    // The save went through as the run's: no person's private record.
    expect(rows()).toEqual([["organization", "org-1", "organization"]]);
    expect(host.asked).toEqual([]);
  });
});
