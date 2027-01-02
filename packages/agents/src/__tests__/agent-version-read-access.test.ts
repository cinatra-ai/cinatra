import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server/request-context";
import { getTableName, type SQL, type Table } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  facts: vi.fn(), page: vi.fn(), audit: vi.fn(), request: vi.fn(), storedAdmin: vi.fn(),
  membership: vi.fn(), role: vi.fn(), teams: vi.fn(), projects: vi.fn(),
  transaction: vi.fn(), outside: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/authz", async original => ({
  ...await original<typeof import("@/lib/authz")>(), logAuditEvent: mocks.audit,
}));
vi.mock("@/lib/auth", () => ({
  auth: {}, ensureGoogleAvatarSync: vi.fn(), ensureInitialAdminBootstrap: vi.fn(),
  ensureDefaultOrganizationMembership: vi.fn(), ensureAssistantBootstrap: vi.fn(),
}));
// The calls here come from outside a request: whoever asks for one, or for its
// session, gets the error that Next.js gives there. The tools must not ask.
vi.mock("next/headers", () => ({ headers: mocks.request, cookies: mocks.request }));
vi.mock("@/lib/auth-session", async original => ({
  ...await original<typeof import("@/lib/auth-session")>(),
  getAuthSession: mocks.request, requireAuthSession: mocks.request, getActorContext: mocks.request,
}));
// Every reader below is the real one. Only the transaction is a stand-in, and a
// read on any connection beside it fails.
vi.mock("pg", async original => {
  const pg = await original<typeof import("pg")>();
  class Pool extends pg.Pool {
    connect = mocks.outside as never;
    query = mocks.outside as never;
  }
  return { ...pg, Pool, default: { ...pg, Pool } };
});
vi.mock("../db", async original => ({
  ...await original<typeof import("../db")>(), db: { transaction: mocks.transaction },
}));
vi.mock("../store", async original => ({
  ...await original<typeof import("../store")>(),
  readAgentTemplateVersions: async () => ({ items: versions, total: 2 }),
  readAgentTemplateVersionById: async (id: string) => versions.find(v => v.id === id),
  readAgentTemplateById: async (id: string) => ({ ...facts.agent, id, name: "Agent", inputSchema: {} }),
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

/** The whole row of the agent, as `agent_get` gives it out. */
const agentRow = { ...facts.agent, name: "Agent", compiledPlan: "[]", inputSchema: "{}", approvalPolicy: '{"steps":[]}' };

const dialect = new PgDialect();
const orgs = ["org", "elsewhere"];
/** What was read on the transaction, in order. */
let reads: string[] = [];
let current: typeof facts | null = null;

/** Who a statement asks for, taken from its own parameters. */
function asked(statement?: SQL) {
  const params = statement ? dialect.sqlToQuery(statement).params : [];
  return [params.find(p => !orgs.includes(p as string)), params.find(p => orgs.includes(p as string))] as [string, string];
}

async function rowsOf(table: string, columns: string[], where?: SQL): Promise<unknown[]> {
  const [id, org] = asked(where);
  const read = table === "agent_template_versions" ? columns.join() === "templateId" ? "agent of the version" : "answer"
    : table === "agent_templates" && !columns.length ? "answer" : table;
  reads.push(read);
  switch (read) {
    case "user": return [{ role: await mocks.storedAdmin(id) ? "user,admin" : "user" }];
    case "member": {
      if (columns.includes("orgId")) return (await mocks.membership(id)).map((orgId: string) => ({ orgId }));
      const role = await mocks.role(id, org);
      return role ? [{ role }] : [];
    }
    case "teamMember": return (await mocks.teams(id, org)).map((team: string) => ({ id: team, name: team, role: "member" }));
    case "projects": return [];
    case "agent of the version": return [{ templateId: "agent" }];
    case "agent_templates": current = await mocks.facts(); return current ? [current.agent] : [];
    case "answer": {
      if (columns.includes("n")) return versions;
      const answer = await mocks.page();
      return table === "agent_templates" ? [agentRow] : answer.items;
    }
  }
  throw new Error(`unexpected table ${table}`);
}

async function rowsFor(statement: SQL): Promise<unknown[]> {
  const { sql: text } = dialect.sqlToQuery(statement);
  const [id, org] = asked(statement);
  const table = ["information_schema", "extension_access_policy", "extension_co_owners", "project_access",
    "project_co_owners", '"teamMember"', "public.member"].find(name => text.includes(name));
  reads.push(table ?? text);
  switch (table) {
    case "information_schema": return [{ exists: true }];
    case "extension_access_policy": return current?.extension ? [current.extension] : [];
    case "extension_co_owners": return (current?.coOwners ?? []).map(user_id => ({ user_id }));
    case "project_access": return (await mocks.projects(id, org)).map((project_id: string) =>
      ({ project_id, role: "read", principal_level: "user" }));
    case "project_co_owners": return [];
    case '"teamMember"': return (await mocks.teams(id, org)).map((teamId: string) => ({ teamId }));
    case "public.member": return (await mocks.membership(id)).map((organizationId: string) => ({ organizationId }));
  }
  throw new Error(`unexpected statement ${text}`);
}

const tx = {
  select: (columns: object = {}) => ({
    from(table: Table) {
      let where: SQL | undefined;
      const query = {
        innerJoin: () => query, orderBy: () => query, limit: () => query,
        where: (condition: SQL) => { where = condition; return query; },
        then: (done: (rows: unknown[]) => unknown, failed: (error: unknown) => unknown) =>
          rowsOf(getTableName(table), Object.keys(columns), where).then(done, failed),
      };
      return query;
    },
  }),
  execute: async (statement: SQL) => ({ rows: await rowsFor(statement) }),
};

const inputs = {
  agent_get: { templateId: "agent" },
  agent_version_list: { templateId: "agent" },
  agent_version_get: { versionId: "first" },
  agent_version_diff: { templateId: "agent", fromVersionId: "first", toVersionId: "second" },
};
const found = {
  agent_get: { id: "agent", orgId: "org", name: "Agent", inputSchema: {} },
  agent_version_list: { total: 2 },
  agent_version_get: { snapshot: { name: "first" } },
  agent_version_diff: { from: { id: "first" }, to: { id: "second" } },
};
type Tool = keyof typeof inputs;
let handlers: ReturnType<typeof import("../mcp/handlers").createAgentBuilderPrimitiveHandlers>;

beforeEach(async () => {
  vi.clearAllMocks();
  reads = [];
  current = null;
  mocks.transaction.mockImplementation((read: (on: typeof tx) => unknown) => read(tx));
  mocks.outside.mockRejectedValue(new Error("read outside the transaction"));
  handlers = (await import("../mcp/handlers")).createAgentBuilderPrimitiveHandlers();
  mocks.request.mockRejectedValue(new Error("`headers` was called outside a request scope"));
  mocks.storedAdmin.mockImplementation(async (id: string) => id === "platform");
  mocks.membership.mockImplementation((id: string) => id === "former" ? [] : ["org"]);
  mocks.role.mockImplementation((id: string) => id === "admin" ? "admin" : "member");
  mocks.teams.mockImplementation((id: string) => id === "reader" ? ["readers"] : []);
  mocks.projects.mockResolvedValue([]);
  mocks.facts.mockResolvedValue(facts);
  mocks.page.mockResolvedValue(page);
});

// An error that is caught on the way would hide the question, so it is counted.
afterEach(() => expect(mocks.request).not.toHaveBeenCalled());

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

  it.each(["reader", "creator", "co-owner", "installer", "admin", "owner"])("allows %s", async id => {
    // A person can own the agent and be nothing else to it.
    if (id === "owner") {
      mocks.facts.mockResolvedValue({ ...facts, agent: { ...facts.agent, ownerLevel: "user", ownerId: "owner" } });
      await refused(call(tool, "member"));
      vi.clearAllMocks();
      reads = [];
    }
    expect(await call(tool, id)).toMatchObject(found[tool]);
    // Each of the caller's rights is read for this caller, on the one transaction.
    expect(mocks.storedAdmin.mock.calls).toEqual([[id]]);
    expect(mocks.membership).toHaveBeenCalledWith(id);
    for (const right of [mocks.role, mocks.teams, mocks.projects]) expect(right).toHaveBeenCalledWith(id, "org");
    expect(mocks.transaction.mock.calls).toEqual([
      [expect.any(Function), { isolationLevel: "repeatable read", accessMode: "read only" }],
    ]);
    expect(mocks.outside).not.toHaveBeenCalled();
    // What is given out is read after everything that decides.
    const first = reads.indexOf("answer");
    expect(new Set(reads.slice(first))).toEqual(new Set(["answer"]));
    expect(reads.slice(0, first)).toEqual(expect.arrayContaining([
      "user", "member", "teamMember", "project_access", "project_co_owners", "agent_templates",
      "extension_access_policy", "extension_co_owners",
    ]));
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
    expect(reads).toContain("agent_templates");
    expect(reads).not.toContain("answer");
    expect(mocks.outside).not.toHaveBeenCalled();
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

  it("takes the platform role from the caller's own record", async () => {
    expect(await call(tool, "platform")).toMatchObject(found[tool]);
    expect(mocks.storedAdmin.mock.calls).toEqual([["platform"]]);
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

  it.each([
    ["run", () => ({ runId: "run" })],
    ["chat", (userId: string) => ({ delegatedActor: { delegation: "chat" as const, userId, orgId: "org", platformRole: "member" as const } })],
  ] as const)("takes a %s that a person delegated as that person", async (_, delegated) => {
    for (const userId of ["reader", "member"]) {
      const frame = { userId, orgId: "org", userIsCaller: true, ...delegated(userId) };
      await mcpRequestContextStorage.run(frame, async () => {
        if (userId === "reader") expect(await call(tool, userId)).toMatchObject(found[tool]);
        else await refused(call(tool, userId));
      });
    }
  });

  it.each([
    ["reader", {}], ["creator", {}], ["admin", {}], [undefined, {}],
    ["platform", {}], ["platform", { platformRole: "platform_admin" }],
    ["reader", { actorType: "a2a", source: "a2a" }],
  ] as const)("refuses %s without an organization on the call before any read", async (id, extra) => {
    const refuses = async () => {
      for (const orgId of [undefined, null, ""]) {
        await refused(call(tool, id, { ...extra, orgId }),
          tool === "agent_version_get" ? undefined : "Active organization required.");
      }
    };
    await refuses();
    // The organization of the request around the call is not the call's own.
    await mcpRequestContextStorage.run({ userId: id ?? null, orgId: "org", userIsCaller: true }, refuses);
    for (const read of [mocks.transaction, mocks.outside, mocks.audit]) expect(read).not.toHaveBeenCalled();
  });

  describe("for an agent without a setting", () => {
    beforeEach(() => mocks.facts.mockResolvedValue({ ...facts, extension: undefined }));

    it.each(["former", "outsider"])("refuses a person who is no current member: %s", async id => {
      mocks.membership.mockImplementation((user: string) => user === "outsider" ? ["elsewhere"] : user === "former" ? [] : ["org"]);
      await refused(call(tool, id));
      expect(reads).not.toContain("answer");
      expect(mocks.audit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        resourceId: "agent", operation: "read", decision: "denied", actorPrincipalId: id,
      }));
      expect(await call(tool, "member")).toMatchObject(found[tool]);
    });

    it("asks for no membership where no person calls", async () => {
      expect(await call(tool, undefined)).toMatchObject(found[tool]);
      expect(await call(tool, "former", { actorType: "a2a", source: "a2a" })).toMatchObject(found[tool]);
      await mcpRequestContextStorage.run({ userId: "former", orgId: "org", userIsCaller: false }, async () => {
        expect(await call(tool, "former")).toMatchObject(found[tool]);
      });
      expect(mocks.membership).not.toHaveBeenCalled();
      await refused(call(tool, undefined, { orgId: "elsewhere" }));
    });

    it("allows a platform administrator who is no member", async () => {
      mocks.membership.mockResolvedValue([]);
      const run = { oboCeiling: [{ tier: "organization", id: "org" }] };
      for (const extra of [{}, { platformRole: "platform_admin" }, { platformRole: "platform_admin", ...run }]) {
        expect(await call(tool, "platform", extra)).toMatchObject(found[tool]);
      }
    });

    it("reports a failed membership lookup without recording a refusal", async () => {
      const error = new Error("membership unavailable");
      mocks.membership.mockRejectedValue(error);
      if (tool === "agent_get") expect(await call(tool, "member")).toEqual({ error: `Get failed: ${error.message}` });
      else await expect(call(tool, "member")).rejects.toBe(error);
      expect(mocks.audit).not.toHaveBeenCalled();
    });
  });

  it("allows a person whom the setting names through a project", async () => {
    const named = { ...policy, runListVisibility: ["project:plan"], runDataVisibility: ["project:plan"] };
    mocks.facts.mockResolvedValue({ ...facts, extension: { ...facts.extension, policy: named } });
    await refused(call(tool, "member"));
    mocks.projects.mockResolvedValue(["plan"]);
    expect(await call(tool, "member")).toMatchObject(found[tool]);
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
    expect(await call(tool, "platform")).toMatchObject(found[tool]);
  });

  it.each(["teams", "projects", "role", "storedAdmin", "membership", "facts", "page"] as const)(
    "reports a failed %s lookup without recording a refusal", async lookup => {
      const error = new Error(`${lookup} unavailable`);
      mocks[lookup].mockRejectedValueOnce(error);
      if (tool === "agent_get") expect(await call(tool, "reader")).toEqual({ error: `Get failed: ${error.message}` });
      else await expect(call(tool, "reader")).rejects.toBe(error);
      expect(mocks.audit).not.toHaveBeenCalled();
    },
  );
});

describe("agent_get says which context slots an agent has (cinatra#7756)", () => {
  const SLOT = Symbol.for("cinatra.agents.contextStartPicks.v1");
  const hostSlot = globalThis as unknown as Record<symbol, unknown>;
  const row = agentRow as { packageName?: string };
  afterEach(() => { delete hostSlot[SLOT]; delete row.packageName; });
  const withSlots = (listAgentContextSlots: () => Promise<unknown[]>) => {
    hostSlot[SLOT] = { listAgentContextSlots };
    row.packageName = "@example/writer-agent";
    return call("agent_get", "reader") as Promise<Record<string, unknown>>;
  };

  it("lists them", async () => {
    expect((await withSlots(async () => [{ slotId: "ideas" }])).contextSlots).toEqual([{ slotId: "ideas" }]);
  });

  it("names an error when they cannot be read, and never looks like an agent without slots", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const answer = await withSlots(async () => { throw new Error("wrong list"); });
    expect(answer.contextSlotsError).toMatch(/cannot be read/);
    expect(answer).not.toHaveProperty("contextSlots");
    logged.mockRestore();
  });
});

it("agent_get asks for the id of an agent", async () => {
  for (const templateId of [undefined, "", 1]) {
    expect(await handlers.agent_get({
      primitiveName: "agent_get", input: { templateId }, mode: "deterministic",
      actor: { actorType: "model", source: "agent", userId: "reader", orgId: "org" },
    })).toEqual({ error: "templateId is required." });
  }
  expect(mocks.transaction).not.toHaveBeenCalled();
});
