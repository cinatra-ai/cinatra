import { beforeEach, describe, expect, it, vi } from "vitest";
import type { McpRequestContext, McpRuntimeToolServer } from "@cinatra-ai/mcp-server";

// `projects_get` asks for the grant that the project page asks for. Reads are in
// memory, both decisions are the real ones. The project is cy's, in studio.
const world = vi.hoisted(() => ({ grants: vi.fn(), teams: vi.fn(), project: {} as object }));
vi.mock("@/lib/auth-session", async (original) => ({ ...(await original<object>()), getAuthSession: async () => null }));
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
    expect(world.grants).toHaveBeenLastCalledWith(userId, "studio", { teamIds: ["art"] });
  });

  it.each(["private", "discoverable"])("does not find a %s project without a grant on it", async (visibility) => {
    world.project = { ...world.project, visibility };
    world.grants.mockResolvedValue([{ projectId: "another", effectiveRole: "owner", accessSource: "owner" }]);
    await expect(read(userId, frame)).rejects.toMatchObject(hidden);
  });

  it.each(["teams", "grants"] as const)("gets no answer when the %s cannot be read", async (failing) => {
    world.grants.mockResolvedValue([{ projectId: "project", effectiveRole: "read", accessSource: "user" }]);
    world[failing].mockRejectedValue(new Error("the database is away"));
    await expect(read(userId, frame)).rejects.toThrow(/could not be read|the database is away/);
  });

  it.each(["teams", "grants"] as const)("gets no answer when the first read of the %s fails", async (failing) => {
    world.grants.mockResolvedValue([{ projectId: "project", effectiveRole: "read", accessSource: "user" }]);
    world[failing].mockRejectedValueOnce(new Error("the database is away"));
    await expect(read(userId, frame)).rejects.toThrow(/could not be read|the database is away/);
  });
});

describe.each<[string, Frame]>([
  ["directly", {}],
  ["in a chat", chat("cy")],
  ["in a run", run("cy", studio)],
])("the owner of the project, %s", (_call, frame) => {
  it.each(["teams", "grants"] as const)("gets no answer when the first read of the %s fails", async (failing) => {
    world[failing].mockRejectedValueOnce(new Error("the database is away"));
    const thrown = await read("cy", frame).then(() => null, (error: Error) => error);
    expect(thrown?.message ?? "an answer").toMatch(/could not be read|the database is away/);
    expect(await read("cy", frame), "the next call").toBe("project");
  });
});

it("a run reads the project that its limit names, and no other", async () => {
  const limit = (id: string): Ceiling => [...studio, { tier: "project", id }];
  expect(await read("bea", run("bea", limit("project")))).toBe("project");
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
