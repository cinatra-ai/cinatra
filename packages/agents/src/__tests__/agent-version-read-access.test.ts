import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server/request-context";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  facts: vi.fn(), page: vi.fn(), audit: vi.fn(), session: vi.fn(), storedAdmin: vi.fn(),
  membership: vi.fn(), role: vi.fn(), teams: vi.fn(), projects: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/authz", async original => ({
  ...await original<typeof import("@/lib/authz")>(), logAuditEvent: mocks.audit,
}));
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: mocks.session,
  isPlatformAdmin: () => true,
  resolveActorGrantsForUserInOrg: async (id: string, org: string, on: object) => ({
    orgRole: await mocks.role(id, org, on),
    teamIds: await mocks.teams(id, org, on),
    projectGrants: await mocks.projects(id, org, on),
  }),
}));
vi.mock("@/lib/better-auth-db", async original => ({
  ...await original<typeof import("@/lib/better-auth-db")>(),
  readUserIsPlatformAdminStrict: mocks.storedAdmin,
  listAccessibleOrgIdsForUser: mocks.membership,
}));
/** The one transaction. Every lookup has to get it. */
const tx = vi.hoisted(() => ({}));
vi.mock("../store-template-versions", async original => ({
  ...await original<typeof import("../store-template-versions")>(),
  readVersionsInOneState: (read: (on: object) => unknown) => read(tx),
  readVersionAccessFacts: mocks.facts,
  readVersionPage: mocks.page,
}));
vi.mock("../store", async original => ({
  ...await original<typeof import("../store")>(),
  readAgentTemplateVersions: async () => ({ items: versions, total: 2 }),
  readAgentTemplateVersionById: async (id: string) => versions.find(v => v.id === id),
}));

const versions = ["first", "second"].map((id, index) => ({
  id, templateId: "agent", versionNumber: index + 1, createdAt: new Date(0), snapshot: { name: id },
}));
const visibility = ["team:readers"];
const policy = {
  runListVisibility: visibility, runDataVisibility: visibility,
  runExecuteVisibility: visibility, allowRunSharing: false,
};
const facts = {
  agent: {
    id: "agent", orgId: "org", ownerLevel: "team", ownerId: "readers", creatorId: "creator",
    agentAuthPolicy: null,
  },
  extension: { policy, installed_by_user_id: "installer" },
  coOwners: ["co-owner", "former"],
};
const page = {
  items: versions.map(v => ({ ...v, snapshot: JSON.stringify(v.snapshot) })),
  total: 2, hasMore: false, nextCursor: null,
};
const inputs = {
  agent_version_list: { templateId: "agent" },
  agent_version_get: { versionId: "first" },
  agent_version_diff: { templateId: "agent", fromVersionId: "first", toVersionId: "second" },
};
const found = {
  agent_version_list: { total: 2 },
  agent_version_get: { snapshot: { name: "first" } },
  agent_version_diff: { from: { id: "first" }, to: { id: "second" } },
};
type Tool = keyof typeof inputs;
let handlers: ReturnType<typeof import("../mcp/handlers").createAgentBuilderPrimitiveHandlers>;

beforeEach(async () => {
  vi.clearAllMocks();
  handlers = (await import("../mcp/handlers")).createAgentBuilderPrimitiveHandlers();
  mocks.session.mockResolvedValue({ user: { id: "other" }, session: { activeOrganizationId: "org" } });
  mocks.storedAdmin.mockImplementation(async (id: string) => id === "platform");
  mocks.membership.mockImplementation((id: string) => id === "former" ? [] : ["org"]);
  mocks.role.mockImplementation((id: string) => id === "admin" ? "org_admin" : "member");
  mocks.teams.mockImplementation((id: string) => id === "reader" ? ["readers"] : []);
  mocks.projects.mockResolvedValue([]);
  mocks.facts.mockResolvedValue(facts);
  mocks.page.mockResolvedValue(page);
});

function call(tool: Tool, userId?: string, extra = {}) {
  const actor = { actorType: "model", source: "agent", userId, orgId: "org", ...extra };
  return handlers[tool]({ primitiveName: tool, input: inputs[tool], mode: "deterministic", actor });
}

describe.each(Object.keys(inputs) as Tool[])("%s", tool => {
  async function refused(result: Promise<unknown>, error?: string) {
    if (tool === "agent_version_get") {
      await expect(result).rejects.toThrow(new Error(error ?? "agent_version_get: version first not found"));
    } else {
      expect(await result).toEqual({ error: error ?? "Template not found: agent" });
    }
  }

  it.each(["reader", "creator", "co-owner", "installer", "admin"])("allows %s", async id => {
    expect(await call(tool, id)).toMatchObject(found[tool]);
    expect(mocks.role.mock.calls).toEqual([[id, "org", tx]]);
    expect(mocks.membership.mock.calls).toEqual([[id, tx]]);
    expect(mocks.storedAdmin.mock.calls).toEqual([[id, tx]]);
    expect(mocks.teams.mock.calls).toEqual([[id, "org", tx]]);
    expect(mocks.projects.mock.calls).toEqual([[id, "org", tx]]);
    expect(mocks.facts.mock.calls).toEqual([[tx, expect.anything()]]);
    expect(mocks.page.mock.calls).toEqual([[tx, expect.anything()]]);
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it.each([
    ["member", {}], ["former", {}], ["stranger", { orgId: "elsewhere" }], [undefined, {}],
    ["reader", { oboCeiling: [{ tier: "team", id: "another" }] }],
    ["reader", { actorType: "a2a", source: "a2a" }],
    ["platform", { actorType: "a2a", source: "a2a", platformRole: "platform_admin" }],
    ["demoted", { platformRole: "platform_admin" }],
    ["demoted", { platformRole: "platform_admin", orgId: "elsewhere" }],
    [undefined, { platformRole: "platform_admin", orgId: "elsewhere" }],
    ["platform", { platformRole: "member" }],
    ["platform", { platformRole: "platform_admin", oboCeiling: [{ tier: "team", id: "another" }] }],
  ] as const)("records refusal for %s", async (id, extra) => {
    await refused(call(tool, id, extra));
    expect(mocks.page).not.toHaveBeenCalled();
    expect(mocks.audit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      resourceType: "agent_template", resourceId: "agent", operation: "read",
      decision: "denied", deniedCooldown: "record_every", actorPrincipalId: id,
    }));
  });

  it("recognizes a current team member without a mapped organization role", async () => {
    mocks.role.mockResolvedValueOnce(undefined);
    expect(await call(tool, "reader")).toMatchObject(found[tool]);
  });

  it("allows a reader within the run ceiling", async () => {
    expect(await call(tool, "reader", {
      oboCeiling: [{ tier: "team", id: "readers" }, { tier: "organization", id: "org" }],
    })).toMatchObject(found[tool]);
  });

  it("allows a platform administrator from another organization", async () => {
    expect(await call(tool, "platform", { platformRole: "platform_admin", orgId: "elsewhere" }))
      .toMatchObject(found[tool]);
  });

  it("takes the platform role from the caller's own record, not from a session", async () => {
    expect(await call(tool, "platform")).toMatchObject(found[tool]);
    expect(mocks.storedAdmin).toHaveBeenCalledWith("platform", tx);
    expect(mocks.session).not.toHaveBeenCalled();
  });

  it.each(["reader", "creator", "admin", "platform"])(
    "gives nothing through a setting to a caller that is recorded under the id of %s", async id => {
      await mcpRequestContextStorage.run({ userId: id, orgId: "org", userIsCaller: false }, async () => {
        await refused(call(tool, id));
        mocks.facts.mockResolvedValue({ ...facts, extension: undefined });
        expect(await call(tool, id)).toMatchObject(found[tool]);
      });
      expect(mocks.page).toHaveBeenCalledOnce();
    },
  );

  it("takes a run that a person delegated as that person", async () => {
    const frame = { userId: "reader", orgId: "org", userIsCaller: true, runId: "run" };
    await mcpRequestContextStorage.run(frame, async () => {
      expect(await call(tool, "reader")).toMatchObject(found[tool]);
    });
  });

  it("uses only the caller's organization", async () => {
    const get = tool === "agent_version_get";
    await refused(call(tool, "reader", { orgId: undefined }), get ? undefined : "Active organization required.");
    expect(mocks.facts).toHaveBeenCalledTimes(get ? 1 : 0);
    expect(mocks.audit).toHaveBeenCalledTimes(get ? 1 : 0);
  });

  it("does not record a missing row", async () => {
    mocks.facts.mockResolvedValueOnce(null);
    await refused(call(tool, "reader"));
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("reports a null extension policy only to members", async () => {
    mocks.facts.mockResolvedValue({
      ...facts, extension: { policy: null },
      agent: { ...facts.agent, agentAuthPolicy: JSON.stringify(policy) },
    });
    await refused(call(tool, "reader"), "The access setting of this agent cannot be read.");
    await refused(call(tool, "former"));
    expect(mocks.audit).toHaveBeenCalledTimes(2);
  });

  it.each(["teams", "projects", "role", "session", "storedAdmin", "membership", "facts", "page"] as const)(
    "reports a failed %s lookup without recording a refusal", async lookup => {
      const error = new Error(`${lookup} unavailable`);
      mocks[lookup].mockRejectedValueOnce(error);
      await expect(call(tool, "reader", lookup === "session" ? { orgId: undefined } : {})).rejects.toBe(error);
      expect(mocks.audit).not.toHaveBeenCalled();
    },
  );
});
