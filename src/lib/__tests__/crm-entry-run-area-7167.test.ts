import { beforeEach, describe, expect, it, vi } from "vitest";
import { requireObjectsProvider } from "@cinatra-ai/sdk-extensions";
import { mcpRequestContextStorage as frames } from "@cinatra-ai/mcp-server/request-context";
import type { OboCeilingChain } from "@cinatra-ai/mcp-server/obo-ceiling";
import { evaluateOwnershipVisibility, type OwnershipEvalRow } from "@/lib/derived-store-ownership";
import { resolveProjectInheritanceForType } from "@/lib/project-inheritance";
import "@/lib/register-objects-provider";
import { AuthzError } from "@/lib/authz/errors";
import { createExtensionHostContext } from "@/lib/extension-host-context";
import { __resetCapabilityRegistry, registerCapabilityProvider } from "@/lib/extension-capabilities-registry";
import { BACKGROUND_JOB_REGISTRY, dispatchRegisteredJob } from "@/lib/background-jobs-registry";

// Use the real request storage without loading the transport.
vi.mock("@cinatra-ai/mcp-server", () => import("@cinatra-ai/mcp-server/request-context"));
vi.mock("../../../packages/objects/src/classifier", () => ({
  classifyObject: async (normalizedData: unknown, type: string) => ({
    type, normalizedData, confidence: 1, isNewType: false,
  }),
}));
vi.mock("@cinatra-ai/objects/graphiti-client", async (original) => ({
  ...(await original<typeof import("@cinatra-ai/objects/graphiti-client")>()),
  searchNodes: vi.fn(async () => ({ nodes: [] })),
  addEpisode: vi.fn(),
}));

// Both claim gates read the store on every save. The fixture has no claims.
vi.mock("@/lib/postgres-schema-init", () => ({ ensurePostgresSchema: () => {} }));
vi.mock("@/lib/postgres-config", () => ({
  postgresSchema: "cinatra",
  getPostgresConnectionString: () => "postgres://stub",
}));
vi.mock("@/lib/postgres-sync", () => ({ runPostgresQueriesSync: () => [{ rows: [] }] }));

type Entry = OwnershipEvalRow & { id: string; type: string; data: unknown; version: number };
const rows = new Map<string, Entry>();
const archivedProjects = new Set<string>();
vi.mock("@/lib/objects-store", () => ({
  getObjectById(id: string, scope: { orgId: string }) {
    const row = rows.get(id);
    return row?.orgId === scope.orgId ? row : null;
  },
  upsertObjectAndEnqueue({ upsertInput: input, explicitProjectBinding }: {
    upsertInput: Omit<Entry, "projectId" | "version">;
    explicitProjectBinding?: string | null;
  }) {
    const prior = rows.get(input.id);
    const binding = explicitProjectBinding === undefined
      ? frames.getStore()?.projectContext?.projectId
      : explicitProjectBinding;
    const bound = resolveProjectInheritanceForType(binding, input.type);
    const projectId = bound ?? prior?.projectId ?? null;
    if (projectId !== null && archivedProjects.has(projectId)) {
      throw new AuthzError({ statusCode: 403, reason: "forbidden", message: "archived" });
    }
    const row = {
      ...(prior ?? input), data: input.data, projectId, version: (prior?.version ?? 0) + 1,
    };
    rows.set(row.id, row);
    return { ...row, changeSetId: "change" };
  },
}));

const contact = "@cinatra-ai/entity-contacts:contact";
const account = "@cinatra-ai/entity-accounts:account";
const record = "@example/records:entry";
const actor = {
  actorType: "model", source: "agent", roles: ["member"],
  userId: "person", orgId: "org", organizationId: "org",
};
const org: OboCeilingChain = [{ tier: "organization", id: "org" }];
const team: OboCeilingChain = [{ tier: "team", id: "team" }, ...org];
const personal: OboCeilingChain = [{ tier: "user", id: actor.userId }, ...org];
const project = { tier: "project", id: "project" } as const;
const entry = {
  external_id: "723", external_source: "@example/source-one", external_workspace: "office", name: "Original",
};
const privateArea = { ownerLevel: "user", ownerId: "person", visibility: "private", projectId: null };
const teamArea = { ownerLevel: "team", ownerId: "team", visibility: "team", projectId: null };

function save(typeHint = contact, supplied: unknown = actor, rawData = entry) {
  return requireObjectsProvider().saveObject({ typeHint, rawData, actor: supplied, mode: "agentic" });
}

function row() {
  expect(rows.size).toBe(1);
  return [...rows.values()][0]!;
}

function visible(overrides: Partial<Parameters<typeof evaluateOwnershipVisibility>[0]> = {}) {
  return evaluateOwnershipVisibility({
    principalId: "other", organizationId: "org", teamIds: [], projectIds: [],
    isPlatformAdmin: false, ...overrides,
  }, row());
}

beforeEach(() => {
  rows.clear();
  archivedProjects.clear();
  for (const type of [contact, account, record]) {
    requireObjectsProvider().registerObjectType({ type, category: "record", description: "Entry" } as never);
  }
});

describe("entry ownership at the objects provider", () => {
  // red-first-expect: team ownership missing
  it("shares a team run's contact only with the team", async () => {
    await frames.run({ oboCeiling: team }, () => save());
    expect(row(), "team ownership missing").toMatchObject(teamArea);
    expect(visible({ teamIds: ["team"] })).toBe(true);
    expect(visible()).toBe(false);
  });

  // red-first-expect: promise resolved
  it("refuses a second team's attempt to rename the first team's contact", async () => {
    await frames.run({ oboCeiling: team }, () => save());
    const original = structuredClone(row());
    const otherTeam: OboCeilingChain = [{ tier: "team", id: "other-team" }, ...org];
    await expect(frames.run({ oboCeiling: otherTeam }, () => save(contact, actor, { ...entry, name: "Revised" })))
      .rejects.toMatchObject({ name: "AuthzError", statusCode: 403 });
    expect(row()).toEqual(original);
  });

  // red-first-expect: project ownership missing
  it.each([
    { run: "project installation", chain: [project, ...org], type: contact },
    { run: "organization installation launched in a project", chain: [...org, project], type: account },
  ])("shares a $run entry with the project", async ({ chain, type }) => {
    await frames.run({ oboCeiling: chain }, () => save(type));
    expect(row(), "project ownership missing").toMatchObject({
      ownerLevel: "organization", ownerId: "org", visibility: "private", projectId: project.id,
    });
    expect(visible({ projectIds: [project.id] })).toBe(true);
    expect(visible()).toBe(false);
  });

  // red-first-expect: organization ownership missing
  it("shares an organization run's account within the organization", async () => {
    await frames.run({ oboCeiling: org }, () => save(account));
    expect(row(), "organization ownership missing").toMatchObject({ ownerLevel: "organization", ownerId: "org", visibility: "organization" });
    expect(visible()).toBe(true);
    expect(visible({ organizationId: "elsewhere" })).toBe(false);
  });

  // red-first-pin: a personal run shares only with the person
  it("a personal run shares only with the person", async () => {
    await frames.run({ oboCeiling: personal }, () => save());
    expect(row()).toMatchObject(privateArea);
    expect(visible({ principalId: actor.userId })).toBe(true);
    expect(visible()).toBe(false);
  });

  // red-first-pin: a save outside a run stays private
  it("a save outside a run stays private", async () => {
    await save();
    expect(row()).toMatchObject(privateArea);
    expect(visible()).toBe(false);
  });

  // red-first-expect: team ownership missing
  it("uses the frame's area when the supplied actor names another", async () => {
    await frames.run({ oboCeiling: team }, () => save(contact, { ...actor, oboCeiling: org }));
    expect(row(), "team ownership missing").toMatchObject(teamArea);
  });

  // red-first-expect: actor supplied a ceiling
  it("ignores an actor's area outside a run", async () => {
    await save(contact, { ...actor, oboCeiling: team });
    expect(row(), "actor supplied a ceiling").toMatchObject(privateArea);
  });

  // red-first-pin: an organization run can refresh
  it("an organization run can refresh the person's entry without adding an ambient project", async () => {
    await frames.run({ oboCeiling: personal }, () => save());
    await frames.run({ oboCeiling: org, projectContext: { projectId: "ambient" } },
      () => save(contact, actor, { ...entry, name: "Revised" }));
    expect(row()).toMatchObject({ ...privateArea, version: 2, data: { name: "Revised" } });
  });

  // red-first-expect: sourced identity inherited the project
  it("keeps an unbound sourced identity out of a later project for other record types", async () => {
    await save(record);
    await frames.run({ oboCeiling: org, projectContext: { projectId: "ambient" } }, () => save(record));
    expect(row(), "sourced identity inherited the project").toMatchObject({ ...privateArea, version: 2 });
  });

  // red-first-pin: an id without a source still inherits
  it("an id without a source still inherits an ambient project", async () => {
    const data = { ...entry, external_source: " " };
    await save(record, actor, data);
    await frames.run({ projectContext: { projectId: "ambient" } }, () => save(record, actor, data));
    expect(row()).toMatchObject({ projectId: "ambient", version: 2 });
  });

  // red-first-expect: this save resolves to an existing object bound to a different project
  it("a sourced record retains its project when another project is ambient", async () => {
    await frames.run({ projectContext: { projectId: "first" } }, () => save(record));
    await frames.run({ projectContext: { projectId: "second" } }, () => save(record));
    expect(row()).toMatchObject({ projectId: "first", version: 2 });
  });

  // red-first-pin: a record of another source with the same id
  // red-first-pin: a record of another workspace with the same id
  it.each([
    ["source", { external_source: "@example/source-two" }],
    ["workspace", { external_workspace: "branch" }],
  ])("a record of another %s with the same id is refused across projects", async (_part, other) => {
    await frames.run({ projectContext: { projectId: "first" } }, () => save(record));
    const original = structuredClone(row());
    await expect(frames.run({ projectContext: { projectId: "second" } },
      () => save(record, actor, { ...entry, ...other, name: "Another" })))
      .rejects.toThrow(/bound to a different project/);
    expect(row()).toEqual(original);
  });

  // red-first-pin: ambient project undefined
  // red-first-expect: wrong archived project refusal
  it.each([undefined, "second"])("a sourced record of an archived project is not saved again (ambient project %s)", async (ambient) => {
    await frames.run({ projectContext: { projectId: "first" } }, () => save(record));
    const original = structuredClone(row());
    archivedProjects.add("first");
    await expect(frames.run(ambient ? { projectContext: { projectId: ambient } } : {},
      () => save(record, actor, { ...entry, name: "Revised" })), "wrong archived project refusal")
      .rejects.toMatchObject({ name: "AuthzError", statusCode: 403 });
    expect(row()).toEqual(original);
  });

  // red-first-expect: original project missing
  it("a later ambient project leaves the original project in place", async () => {
    await frames.run({ oboCeiling: [...personal, project] }, () => save());
    await frames.run({ oboCeiling: org, projectContext: { projectId: "another" } }, () => save());
    expect(row(), "original project missing").toMatchObject({ ...privateArea, projectId: project.id, version: 2 });
  });

  // red-first-expect: promise resolved
  it("a project run cannot update a private entry outside its project", async () => {
    await save();
    const original = row();
    await expect(frames.run({ oboCeiling: [...org, project] }, () => save()))
      .rejects.toMatchObject({ name: "AuthzError", statusCode: 403 });
    expect(row()).toEqual(original);
  });
});

// Capture the host's queue submission before transport.
const enqueue = vi.hoisted(() => vi.fn(async (_name: string, _data: unknown) => "job-1"));
vi.mock("@/lib/background-jobs", () => ({ enqueueBackgroundJob: enqueue }));

describe("deferred entry repair", () => {
  const capability = "crm-pointer-writer";
  const jobName = Object.entries(BACKGROUND_JOB_REGISTRY)
    .find(([, handler]) => handler.queueableByPackage?.providerOfCapability === capability)![0];
  const payload = {
    type: "contact", externalId: entry.external_id, providerId: entry.external_source,
    workspaceId: entry.external_workspace, name: entry.name, orgId: actor.orgId, userId: actor.userId,
  };
  const writePointer = vi.fn(async (data: typeof payload) => {
    await save(contact, actor, {
      name: data.name, external_id: data.externalId,
      external_source: data.providerId, external_workspace: data.workspaceId,
    });
  });

  function dispatch(data: unknown) {
    return dispatchRegisteredJob({ name: jobName, data, id: "job-1" } as Parameters<typeof dispatchRegisteredJob>[0], "job-1");
  }

  beforeEach(() => {
    enqueue.mockClear();
    writePointer.mockClear();
    __resetCapabilityRegistry();
    registerCapabilityProvider(capability, { packageName: entry.external_source, impl: { writePointer } });
    return () => {
      vi.restoreAllMocks();
      __resetCapabilityRegistry();
    };
  });

  // red-first-expect: team ownership missing
  it("restores the team's area when dispatched outside the original request", async () => {
    const { jobs } = createExtensionHostContext(entry.external_source, ["jobs"]);
    await frames.run({ oboCeiling: team, orgId: actor.orgId, userId: actor.userId },
      () => jobs.enqueue(jobName, payload));
    expect(frames.getStore()).toBeUndefined();
    expect(enqueue.mock.calls[0]![0]).toBe(jobName);
    await dispatch(enqueue.mock.calls[0]![1]);
    expect(writePointer).toHaveBeenCalledWith(payload);
    expect(row(), "team ownership missing").toMatchObject(teamArea);
  });

  // red-first-expect: missing project on repair
  it("restores only the surrounding project without a ceiling", async () => {
    const { jobs } = createExtensionHostContext(entry.external_source, ["jobs"]);
    await frames.run({ projectContext: { projectId: "ambient" }, orgId: actor.orgId, userId: actor.userId },
      () => jobs.enqueue(jobName, payload));
    writePointer.mockImplementationOnce(async () => {
      expect(frames.getStore(), "missing project on repair").toEqual({ projectContext: { projectId: "ambient" } });
    });
    await dispatch(enqueue.mock.calls[0]![1]);
    expect(writePointer).toHaveBeenCalledOnce();
  });

  // red-first-expect: repair inherited the dispatch frame
  it("a repair without a recorded area runs in a fresh frame", async () => {
    const seen = vi.fn();
    writePointer.mockImplementationOnce(async () => { seen(frames.getStore()); });
    await frames.run({ oboCeiling: team }, () => dispatch(payload));
    expect(seen, "repair inherited the dispatch frame").toHaveBeenCalledWith({});
  });

  // red-first-expect: only the entry payload should reach the writer
  it("passes only the entry payload to the writer", async () => {
    const message = "only the entry payload should reach the writer";
    await expect(dispatch({ ...payload, __runArea: { oboCeiling: team, projectId: null } }), message)
      .resolves.toBeUndefined();
    expect(writePointer, message).toHaveBeenCalledWith(payload);
  });

  // red-first-expect: promise resolved
  it("rejects an invalid recorded area before writing", async () => {
    for (const __runArea of [
      null, undefined, [], team, {}, { oboCeiling: null, projectId: null },
      { oboCeiling: [{ tier: "team", id: "" }], projectId: null },
      { oboCeiling: team, projectId: " " },
      { oboCeiling: [project, ...org], projectId: "other" },
      { oboCeiling: team, projectId: null, userId: "extra" },
    ]) {
      await expect(dispatch({ ...payload, __runArea })).rejects.toThrow(/__runArea/);
    }
    expect(writePointer).not.toHaveBeenCalled();
    expect(rows.size).toBe(0);
  });

  // red-first-expect: promise rejected
  it.each([
    new AuthzError({ statusCode: 403, reason: "forbidden", message: JSON.stringify(payload) }),
    new AuthzError({ statusCode: 404, reason: "hidden", message: JSON.stringify(payload) }),
    { name: "AuthzError", statusCode: 403, reason: "forbidden", message: JSON.stringify(payload) },
  ])("completes an access refusal ($statusCode, case %#) with one data-free warning", async (error) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    writePointer.mockRejectedValueOnce(error);
    await expect(dispatch({ ...payload, __runArea: { oboCeiling: team, projectId: null } })).resolves.toBeUndefined();
    expect(warn.mock.calls).toEqual([[`[${jobName}] id=job-1: the area of this write may not change the entry`]]);
  });

  // red-first-pin: propagates other failures for retry
  it("propagates other failures for retry", async () => {
    const error = new Error("store unavailable");
    writePointer.mockRejectedValueOnce(error);
    await expect(dispatch(payload)).rejects.toBe(error);
  });
});
