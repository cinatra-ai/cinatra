import { beforeEach, describe, expect, it, vi } from "vitest";
import type { McpRequestContext, McpRuntimeToolServer } from "@cinatra-ai/mcp-server";

// A project asked for by its id, on every road that looks at its co-owners: the
// two tools and the actions of the project pages. Stores are in memory, the
// access decision is the real one.
const world = vi.hoisted(() => ({
  session: null as null | { user: { id: string; role: string }; session: { activeOrganizationId: string | null } },
  organizationId: "studio" as string | null,
  coOwners: [] as string[],
  members: [] as string[],
  writes: [] as string[],
  readCoOwners: vi.fn(),
  readMember: vi.fn(),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth-session", async (original) => ({
  ...(await original<object>()),
  getAuthSession: async () => world.session,
  requireAuthSession: async () => world.session,
}));
vi.mock("@/lib/projects-store-dao", async (original) => ({
  ...(await original<object>()),
  readProjectById: async (id: string) =>
    id === "project"
      ? { id, name: "P", description: null, slug: "p", ownerLevel: "user", ownerId: "cy", visibility: "private", organizationId: world.organizationId }
      : null,
  updateProject: async () => void world.writes.push("project"),
}));
vi.mock("@/lib/project-co-owners-store", async (original) => ({
  ...(await original<object>()),
  readProjectCoOwners: world.readCoOwners,
  removeProjectCoOwner: async () => void world.writes.push("co-owner"),
}));
const noRows = () => {
  const chain = { from: () => chain, innerJoin: () => chain, where: () => chain, orderBy: () => chain, limit: async () => [] };
  return chain;
};
vi.mock("@/lib/authz/role-grant-store", async (original) => ({ ...(await original<object>()), resolveEffectiveRoleNamesForUser: async () => [] }));
vi.mock("@/lib/better-auth-db", async (original) => ({
  ...(await original<object>()),
  betterAuthDb: { select: noRows },
  readUserIsOrgMember: world.readMember,
  readTeamsForUser: async () => [],
  readProjectGrantsForUser: async () => [],
  // Answers for every co-owner, so that the organization is judged by the code under test.
  readProjectGrantsForUserInOrg: async (user: string) =>
    world.coOwners.includes(user) ? [{ projectId: "project", effectiveRole: "admin", accessSource: "user" }] : [],
}));

type Tool = (input: unknown) => Promise<unknown>;
async function tool(name: string, input: unknown, frame: Partial<McpRequestContext> = {}) {
  const tools: Record<string, Tool> = {};
  const { registerProjectsPrimitives } = await import("../../../packages/projects/src/mcp/registry");
  registerProjectsPrimitives({
    registerTool: (id: string, _meta: unknown, run: Tool) => void (tools[id] = run),
  } as unknown as McpRuntimeToolServer);
  const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server/request-context");
  const orgId = world.session!.session.activeOrganizationId ?? undefined;
  // The transport states a role only for a member of the organization.
  const orgRole = world.members.includes(`bea@${orgId}`) ? "member" : undefined;
  return mcpRequestContextStorage.run({ userId: "bea", orgId, orgRole, ...frame } as McpRequestContext, () => tools[name]!(input));
}
function form(fields: Record<string, string>) {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  return data;
}
const pages = () => import("@/app/projects/actions");
const permissions = () => import("@/app/projects/[projectId]/permissions/actions");
const forTheChat = { delegatedActor: { userId: "bea", orgId: "studio", platformRole: "member", delegation: "chat" } } as Partial<McpRequestContext>;

/** Each road with what it stores when it is allowed. */
const roads: [string, () => Promise<unknown>, string[]][] = [
  ["the tool that reads", () => tool("projects_get", { projectId: "project" }), []],
  ["the tool that reads, from a chat", () => tool("projects_get", { projectId: "project" }, forTheChat), []],
  ["the tool that changes", () => tool("projects_update", { projectId: "project", name: "N" }), ["project"]],
  ["the tool that changes, from a chat", () => tool("projects_update", { projectId: "project", name: "N" }, forTheChat), ["project"]],
  ["the project form", async () => (await pages()).updateProjectAction(form({ projectId: "project", name: "N" })), ["project"]],
  ["the new address of a project", async () => (await pages()).renameProjectSlugAction(form({ projectId: "project", newSlug: "new" })), ["project"]],
  ["the removal of a co-owner", async () => (await permissions()).removeProjectCoOwnerAction("project", "dan"), ["co-owner"]],
  ["the search for a co-owner", async () => (await permissions()).searchWorkspaceUsersForProject("project", ""), []],
];
/** Tools and the form throw a refusal, the other actions answer it. */
async function allowed(road: () => Promise<unknown>): Promise<boolean> {
  try {
    const answer = (await road()) as { ok?: boolean; error?: string };
    if (answer.ok !== false) return true;
    expect(["forbidden", "hidden"]).toContain(answer.error);
    return false;
  } catch (error) {
    expect(error).toMatchObject({ name: "AuthzError" });
    return false;
  }
}

beforeEach(() => {
  world.session = { user: { id: "bea", role: "user" }, session: { activeOrganizationId: "studio" } };
  world.organizationId = "studio";
  world.coOwners = ["bea"];
  world.members = ["bea@studio", "bea@office", "cy@studio", "cy@office"];
  world.writes = [];
  world.readCoOwners.mockReset().mockImplementation(async () => world.coOwners.map((userId) => ({ projectId: "project", userId })));
  world.readMember.mockReset().mockImplementation(async (user: string, organization: string) => world.members.includes(`${user}@${organization}`));
});

describe.each(roads)("a project by its id: %s", (_name, road, stored) => {
  it("works for a co-owner in the organization of the project", async () => {
    expect(await allowed(road)).toBe(true);
    expect(world.writes).toEqual(stored);
  });

  it.each([
    ["the project belongs to another organization", () => void (world.organizationId = "office")],
    ["the project names no organization", () => void (world.organizationId = null)],
    ["the caller has no membership in the organization", () => void (world.members = ["bea@office", "cy@studio"])],
  ])("refuses when %s", async (_case, change) => {
    change();
    expect(await allowed(road)).toBe(false);
    expect(world.writes).toEqual([]);
  });

  it.each([["co-owners", "readCoOwners"], ["membership", "readMember"]] as const)("does nothing when the %s cannot be read", async (_what, read) => {
    world[read].mockRejectedValue(new Error("the database is away"));
    await expect(road()).rejects.toThrow("the database is away");
    expect(world.writes).toEqual([]);
  });
});

it.each(roads.filter(([, , stored]) => stored.length > 0))("changes nothing for a person who is not a co-owner: %s", async (_name, road) => {
  world.coOwners = ["dan"];
  expect(await allowed(road)).toBe(false);
  expect(world.writes).toEqual([]);
});
