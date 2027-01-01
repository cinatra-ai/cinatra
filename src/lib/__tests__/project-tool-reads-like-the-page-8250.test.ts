import { AsyncLocalStorage } from "node:async_hooks";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { McpRequestContext, McpRuntimeToolServer } from "@cinatra-ai/mcp-server";

// `projects_get` asks for the grant that the project page asks for. Reads are in
// memory, both decisions are the real ones. The project is cy's, in studio.
const world = vi.hoisted(() => ({ grants: vi.fn(), teams: vi.fn(), project: null as object | null }));
vi.mock("@/lib/auth-session", async (original) => ({
  ...(await original<object>()),
  getAuthSession: async () => null,
  // A personal call takes its role and its teams from this reader, a run its teams from the one below.
  resolveActorGrantsForUserInOrg: async (user: string, org: string) => ({
    teamIds: ((await world.teams(user, org)) as { id: string }[]).map((team) => team.id),
    orgRole: user === "eve" ? "org_admin" : "member",
  }),
}));
vi.mock("@/lib/projects-store-dao", async (original) => ({ ...(await original<object>()), readProjectById: async () => world.project }));
vi.mock("@/lib/project-co-owners-store", async (original) => ({ ...(await original<object>()), readProjectCoOwners: async () => [] }));
vi.mock("@/lib/authz/role-grant-store", async (original) => ({ ...(await original<object>()), resolveEffectiveRoleNamesForUser: async () => [] }));
vi.mock("@/lib/better-auth-db", async (original) => ({
  ...(await original<object>()),
  readUserIsPlatformAdmin: async (user: string) => user === "ada",
  readTeamsForUser: world.teams,
  readProjectGrantsForUserInOrg: world.grants,
}));

type Frame = Partial<McpRequestContext>;
type Ceiling = NonNullable<McpRequestContext["oboCeiling"]>;
const studio: Ceiling = [{ tier: "organization", id: "studio" }];
async function read(userId: string, frame: Frame = {}) {
  const tools: Record<string, (input: unknown) => Promise<{ structuredContent: { project: { id: string } } }>> = {};
  const { registerProjectsPrimitives } = await import("../../../packages/projects/src/mcp/registry");
  registerProjectsPrimitives({ registerTool: (id: string, _meta: unknown, run: never) => void (tools[id] = run) } as unknown as McpRuntimeToolServer);
  const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server/request-context");
  return mcpRequestContextStorage.run({ userId, orgId: "studio", orgRole: "member", ...frame } as McpRequestContext, async () =>
    (await tools.projects_get!({ projectId: "project" })).structuredContent.project.id);
}
const chat = (userId: string): Frame => ({ delegatedActor: { userId, orgId: "studio", platformRole: "member", delegation: "chat" } });
const run = (userId: string, oboCeiling: Ceiling, platformRole: "member" | "platform_admin" = "member"): Frame => ({
  runId: "run", platformRole, oboCeiling,
  delegatedActor: { userId, orgId: "studio", platformRole, delegation: "agent_run", runId: "run", oboCeiling },
});
const hidden = { name: "AuthzError", statusCode: 404 };

beforeEach(() => {
  world.project = { id: "project", name: "P", description: null, ownerLevel: "user", ownerId: "cy", visibility: "private", organizationId: "studio" };
  world.teams.mockReset().mockResolvedValue([{ id: "art" }]);
  world.grants.mockReset().mockResolvedValue([]);
});

const callers: [string, string, Frame][] = [
  ["a member", "bea", {}],
  ["a member in a chat", "bea", chat("bea")],
  ["an administrator of the organization", "eve", { orgRole: "org_admin" }],
  ["an administrator of the platform", "ada", { platformRole: "platform_admin" }],
  ["a run of a member", "bea", run("bea", studio)],
  ["a run of an administrator of the platform", "ada", run("ada", studio, "platform_admin")],
];
describe.each(callers)("%s", (_name, userId, frame) => {
  it("reads a project with a grant on it, asked for in the organization of the call", async () => {
    world.grants.mockResolvedValue([{ projectId: "project", effectiveRole: "read", accessSource: "user" }]);
    expect(await read(userId, frame)).toBe("project");
    expect(world.teams).toHaveBeenCalledWith(userId, "studio");
    expect(world.grants).toHaveBeenLastCalledWith(userId, "studio", expect.objectContaining({ teamIds: ["art"] }));
  });

  it.each(["private", "discoverable"])("does not find a %s project without a grant on it", async (visibility) => {
    world.project = { ...world.project, visibility };
    world.grants.mockResolvedValue([{ projectId: "another", effectiveRole: "owner", accessSource: "owner" }]);
    await expect(read(userId, frame)).rejects.toMatchObject(hidden);
  });
});

const calls: [string, (userId: string) => Frame][] = [
  ["a person's own call", () => ({})],
  ["a call in a chat", chat],
  ["a run", (userId) => run(userId, studio)],
];
describe.each(calls)("%s whose grants cannot be read", (_call, frame) => {
  it.each([
    ["the owner", "cy", "teams"],
    ["the owner", "cy", "grants"],
    ["a person with a grant", "bea", "teams"],
    ["a person with a grant", "bea", "grants"],
  ] as const)("answers %s (%s, %s) like a call for an unknown project", async (_who, userId, failing) => {
    const answer = () => read(userId, frame(userId)).catch(({ name, statusCode, reason, message }) => ({ name, statusCode, reason, message }));
    const { project } = world;
    world.grants.mockResolvedValue([{ projectId: "project", effectiveRole: "read", accessSource: "user" }]);
    world.project = null;
    const unknown = await answer();
    expect(unknown).toMatchObject(hidden);

    world.project = project;
    world[failing].mockRejectedValueOnce(new Error("the database is away"));
    expect(await answer()).toEqual(unknown);
    expect(await answer(), "the next call").toBe("project");
  });
});

it("a job queued by a run cannot read the caller's own project after one failed grant read", async () => {
  const worker = new AsyncLocalStorage<{ jobName: string; agentRun: { runId: string } }>();
  vi.stubGlobal(Symbol.for("@cinatra-ai/host:package-job-worker-frame") as never, worker);
  try {
    world.grants.mockRejectedValueOnce(new Error("the database is away"))
      .mockResolvedValue([{ projectId: "project", effectiveRole: "owner", accessSource: "owner" }]);
    const result = worker.run({ jobName: "sample", agentRun: { runId: "run-1" } }, () => read("cy"));
    await expect(result).rejects.toMatchObject({ ...hidden, message: "Not found." });
    expect(world.grants).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("a run reads the project that its limit names, and no other", async () => {
  const limit = (id: string): Ceiling => [...studio, { tier: "project", id }];
  expect(await read("bea", run("bea", limit("project")))).toBe("project");
  // With a grant on both, only the limit can refuse.
  world.grants.mockResolvedValue(["project", "another"].map((projectId) => ({ projectId, effectiveRole: "read", accessSource: "user" })));
  expect(await read("bea", run("bea", studio))).toBe("project");
  await expect(read("bea", run("bea", limit("another")))).rejects.toMatchObject(hidden);
});

it("a person reads the own project, in its organization", async () => {
  expect(await read("cy")).toBe("project");
  expect(await read("cy", run("cy", studio))).toBe("project");
  for (const frame of [{}, chat("cy"), run("cy", studio)]) {
    world.project = { ...world.project, organizationId: "office" };
    await expect(read("cy", frame)).rejects.toMatchObject(hidden);
  }
  world.project = { ...world.project, organizationId: null };
  expect(await read("cy")).toBe("project");
});

describe.each<[string, Frame]>([
  ["a caller that is not the person of the call", { userIsCaller: false }],
  ["an agent of another system", { a2aActorContext: { principalType: "ExternalA2AAgent", principalId: "agent", organizationId: "studio", authSource: "a2a", policyVersion: "v2" } } as Frame],
])("%s", (_caller, notThePerson) => {

  it("reads a project of the organization", async () => {
    world.project = { ...world.project, ownerLevel: "organization", ownerId: "studio" };
    expect(await read("cy", notThePerson)).toBe("project");
  });

  it("has neither the projects nor the grants of that person", async () => {
    world.grants.mockResolvedValue([{ projectId: "project", effectiveRole: "read", accessSource: "user" }]);
    await expect(read("cy", notThePerson)).rejects.toMatchObject(hidden);
    await expect(read("bea", notThePerson)).rejects.toMatchObject(hidden);
  });

  it("reads no project of another organization", async () => {
    world.project = { ...world.project, ownerLevel: "organization", ownerId: "office", organizationId: "office" };
    await expect(read("cy", notThePerson)).rejects.toMatchObject(hidden);
  });
});
