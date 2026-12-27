import { actorContextFromMcpRequest } from "@cinatra-ai/agents/auth-policy";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mcpRequestContextStorage, type McpRequestContext } from "@cinatra-ai/mcp-server/request-context";
import { registerExtensionsPrimitives } from "../../../packages/extensions/src/mcp/registry";
import { registerProjectsPrimitives } from "../../../packages/projects/src/mcp/registry";
import { registerSkillsPrimitives } from "../../../packages/skills/src/mcp/registry";

const extensionTools = [
  "extensions_install", "extensions_update", "extensions_uninstall",
  "extensions_archive", "extensions_restore", "extensions_force_delete",
  "extensions_registry_unpublish", "extensions_registry_delete",
  "extensions_purge", "extensions_purge_execute",
];

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  admin: vi.fn(async (id: string) => id === "ada"),
  teams: vi.fn(async (user: string, org: string) => [{ id: `${user}/${org}` }]),
  grants: vi.fn(async (user: string, org: string, { teamIds }: { teamIds: string[] }) =>
    [{ projectId: `${user}/${org}/${teamIds[0]}`, effectiveRole: "read", accessSource: "team" }]),
  roleNames: vi.fn(async (user: string, org: string) => [`editor/${user}/${org}`]),
  skillStore: vi.fn(async () => ({ enabled: true })),
  extension: vi.fn(async () => ({ installed: true })),
  access: vi.fn(async (_resource: unknown, _actor: unknown) => {}),
}));

vi.mock("@cinatra-ai/mcp-server", () => import("@cinatra-ai/mcp-server/request-context"));
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: mocks.session,
  isPlatformAdmin: (s: { user: { role: string } }) => s.user.role === "admin",
}));
vi.mock("@/lib/better-auth-db", () => ({
  readUserIsPlatformAdmin: mocks.admin,
  readTeamsForUser: mocks.teams,
  readProjectGrantsForUser: mocks.grants,
}));
vi.mock("@/lib/authz/role-grant-store", () => ({
  resolveEffectiveRoleNamesForUser: mocks.roleNames,
}));
vi.mock("@/lib/authz", () => import("@/lib/authz/errors"));
vi.mock("@/lib/authz/enforce-resource-access", () => ({ enforceResourceAccess: mocks.access }));
vi.mock("@/lib/projects-store", () => ({
  projects: {},
  projectsDb: { insert: () => ({ values: vi.fn() }) },
}));
vi.mock("@/lib/projects-store-dao", () => ({}));
vi.mock("@/lib/project-co-owners-store", () => ({}));
vi.mock("@/lib/project-writable", () => ({}));
vi.mock("../../../packages/extensions/src/mcp/handlers", () => ({
  createExtensionsPrimitiveHandlers: () => Object.fromEntries(extensionTools.map(name => [name, mocks.extension])),
}));
vi.mock("../../../packages/skills/src/skills-registry", () => ({ listInstalledSkillPackages: async () => [] }));
vi.mock("../../../packages/skills/src/llm-matching", () => ({
  readSchedule: mocks.skillStore,
  writeSchedule: mocks.skillStore,
  cancelBatchRun: mocks.skillStore,
}));
vi.mock("@/lib/agents-store", () => ({
  matchAgentsToSkills: mocks.skillStore,
  readAgentsForSkillMatching: mocks.skillStore,
}));
vi.mock("@cinatra-ai/agents/materialize-agent-package", () => ({
  withGlobalExtensionLifecycleLock: mocks.skillStore,
}));
vi.mock("../../../packages/skills/src/github", () => ({ installSkillPackageFromGitHub: mocks.skillStore }));
vi.mock("@/lib/anthropic-skill-config-service", () => ({ snapshotSkillPackageIds: mocks.skillStore }));
vi.mock("@cinatra-ai/agents/auth-policy", async (importOriginal) => {
  const policy = await importOriginal<typeof import("@cinatra-ai/agents/auth-policy")>();
  return { ...policy, actorContextFromMcpRequest: vi.fn(policy.actorContextFromMcpRequest) };
});
vi.mock("../../../packages/skills/src/llm-matching/event-hooks", () => ({}));
vi.mock("../../../packages/skills/src/skills-store", () => ({}));
vi.mock("../../../packages/skills/src/skill-packages", () => ({}));
vi.mock("../../../packages/skills/src/personal-skills", () => ({}));
vi.mock("../../../packages/skills/src/extension-skill-resolver", () => ({}));
vi.mock("../../../packages/skills/src/recommendation/recommend.server", () => ({}));
vi.mock("@/lib/background-jobs", () => ({}));

type Tool = (input: unknown) => Promise<{ structuredContent?: unknown; isError?: boolean }>;
const tools: Record<string, Tool> = {};
for (const register of [registerExtensionsPrimitives, registerProjectsPrimitives, registerSkillsPrimitives]) {
  register({
    registerTool(name: string, _meta: unknown, handler: Tool) { tools[name] = handler; },
  } as unknown as Parameters<typeof register>[0]);
}

const member = { userId: "bea", orgId: "studio" };
const admin = { userId: "ada", orgId: "office" };
const signIn = (id: string) => mocks.session.mockResolvedValue({
  user: { id, role: id === "ada" ? "admin" : "member" },
  session: { activeOrganizationId: "office" },
});
const call = (name: string, frame: McpRequestContext, input: unknown = {}) =>
  mcpRequestContextStorage.run(frame, () => tools[name]!(input));
const workspace = { name: "Sample", ownerLevel: "workspace", ownerId: "main" };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.session.mockResolvedValue(null);
});

const extensionInput = {
  packageName: "@sample/tools",
  packageVersion: "1.0.0",
  expectedDigest: "digest",
  confirmDestructive: true,
};

// red-first-expect: Admin access required
it.each(extensionTools)("%s refuses a member with an administrator session", async (name) => {
  signIn("ada");
  const reply = await call(name, member, extensionInput);
  expect(reply, "Admin access required").toMatchObject({
    isError: true, content: [{ text: "Admin access required" }],
  });
  expect(mocks.extension).not.toHaveBeenCalled();
});

it.each([
  ["skills_packages_install_from_github", { repoRef: "sample/tools" }],
  ["skills_packages_uninstall", { packageId: "tools" }],
  ["skills_matches_refresh", {}],
  ["skills_match_schedule_get", {}],
  ["skills_match_schedule_set", { enabled: false, cronExpression: null, timezone: "UTC" }],
  ["skills_match_batch_run_now", { dryRun: true }],
  ["skills_match_evaluate_pair", { agentId: "agent", skillId: "skill" }],
  ["skills_match_batch_cancel", { batchId: "batch" }],
] satisfies [string, object][])("%s refuses a member with an administrator session", async (name, input) => {
  signIn("ada");
  await expect(call(name, member, input)).rejects.toMatchObject({ code: "not_admin" });
  expect(mocks.skillStore).not.toHaveBeenCalled();
});

describe.each([
  ["extensions_install", extensionInput, { installed: true }],
  ["projects_create", workspace, { id: expect.any(String) }],
  ["skills_match_schedule_get", {}, { enabled: true }],
] satisfies [string, object, object][])("%s", (name, input, result) => {
  async function refused(frame: McpRequestContext) {
    const reply = call(name, frame, input);
    if (name === "extensions_install") {
      await expect(reply).resolves.toMatchObject({ isError: true, content: [{ text: "Admin access required" }] });
      expect(mocks.extension).not.toHaveBeenCalled();
    } else if (name === "projects_create") {
      await expect(reply).rejects.toMatchObject({ reason: "forbidden" });
      expect(mocks.access.mock.lastCall?.[1]).not.toHaveProperty("roles", expect.arrayContaining(["platform_admin"]));
    } else {
      await expect(reply).rejects.toMatchObject({ code: "not_admin" });
    }
  }

  it("refuses a member with or without a session", async () => {
    await refused(member);
    signIn("ada");
    await refused(member);
  });

  it("refuses a borrowed id", async () => {
    signIn("ada");
    await refused({ ...admin, userIsCaller: false });
    expect(mocks.teams).not.toHaveBeenCalled();
  });

  it.each(["stated", "stored"])("admits a %s admin", async (source) => {
    signIn("bea");
    const frame = source === "stored" ? admin : { ...admin, userId: "cy", platformRole: "platform_admin" as const };
    await expect(call(name, frame, input)).resolves.toMatchObject({ structuredContent: result });
    const actor = { userId: frame.userId, platformRole: "platform_admin" };
    if (name === "extensions_install") {
      expect(mocks.extension).toHaveBeenCalledWith(input, expect.objectContaining(actor));
    }
    if (name === "projects_create") {
      expect(mocks.access.mock.lastCall?.[1]).toMatchObject({ ...actor, roles: expect.arrayContaining(["platform_admin"]) });
    }
  });
});

async function projectActor(frame: McpRequestContext, sessionUser = "ada") {
  signIn(sessionUser);
  await call("projects_create", frame, { ...workspace, ownerLevel: "user", ownerId: frame.userId });
  return mocks.access.mock.calls[0]![1];
}

// red-first-expect: to match object
it.each(["token", "chat"])("uses the %s caller's grants", async (mode) => {
  const actor = await projectActor({
    ...member,
    delegatedActor: mode === "chat" ? { ...member, delegation: "chat", platformRole: "member" } : null,
  });
  expect(actor).toMatchObject({
    teamIds: ["bea/studio"],
    projectGrants: [{ projectId: "bea/studio/bea/studio" }],
    projectIds: ["bea/studio/bea/studio"],
    roles: ["editor/bea/studio"],
  });
});

async function expectNoMemberships() {
  const actor = await projectActor(member, member.userId);
  for (const key of ["roles", "teamIds", "projectIds", "projectGrants"]) {
    expect(actor, "no partial memberships").not.toHaveProperty(key);
  }
}

// red-first-expect: no partial memberships
it("omits memberships when the platform role is unavailable", async () => {
  mocks.admin.mockRejectedValueOnce(new Error("offline"));
  const actor = await projectActor(member);
  expect(actor, "no partial memberships").not.toHaveProperty("teamIds");
  expect(mocks.teams).not.toHaveBeenCalled();
});

it("omits memberships when teams are unavailable", async () => {
  mocks.teams.mockRejectedValueOnce(new Error("offline"));
  await expectNoMemberships();
  expect(mocks.teams).toHaveBeenCalledOnce();
});

it("omits memberships when project grants are unavailable", async () => {
  mocks.grants.mockRejectedValueOnce(new Error("offline"));
  await expectNoMemberships();
  expect(mocks.grants).toHaveBeenCalledOnce();
});

// red-first-expect: no partial memberships
it("omits memberships when role names are unavailable", async () => {
  mocks.roleNames.mockRejectedValueOnce(new Error("offline"));
  await expectNoMemberships();
  expect(mocks.roleNames).toHaveBeenCalledOnce();
});

const restricted: Record<string, McpRequestContext> = {
  run: { runId: "run" },
  attempt: { runAttempt: { runId: "run", resetGeneration: 1 } },
  ceiling: { oboCeiling: [] },
  delegation: { delegatedActor: { ...member, delegation: "agent_run", platformRole: "member", runId: "run", oboCeiling: [] } },
  widget: { delegatedActor: { ...member, delegation: "public_site_widget", platformRole: "member", kind: "wordpress", instanceId: "site", jti: "ticket" } },
  a2a: { a2aActorContext: { userId: member.userId } },
};
// red-first-expect: no delegated memberships
it.each(Object.entries(restricted))("withholds grants from %s", async (_, frame) => {
  const actor = await projectActor({ ...member, ...frame });
  for (const key of ["roles", "teamIds", "projectIds", "projectGrants"]) expect(actor, "no delegated memberships").not.toHaveProperty(key);
  expect(mocks.teams).not.toHaveBeenCalled();
});

// red-first-expect: no session without a caller
it("uses only the skill caller's session org", async () => {
  signIn("ada");
  await call("skills_packages_list", {});
  expect(mocks.session, "no session without a caller").not.toHaveBeenCalled();
  await call("skills_packages_list", { userId: "bea" });
  expect(mocks.teams).not.toHaveBeenCalled();
  await call("skills_packages_list", { userId: "ada" });
  expect(actorContextFromMcpRequest).toHaveBeenLastCalledWith(expect.objectContaining({ userId: "ada" }), "office");
  expect(mocks.teams).toHaveBeenCalledWith("ada", "office");
});

// red-first-expect: no session organization
it.each([
  ["borrowed id", { userIsCaller: false }],
  ["run", restricted.run],
  ["another agent", restricted.a2a],
  ["non-chat delegation", restricted.delegation],
] satisfies [string, McpRequestContext][])("omits the session organization for %s", async (_, frame) => {
  signIn(member.userId);
  await call("skills_packages_list", { userId: member.userId, ...frame });
  expect(actorContextFromMcpRequest, "no session organization").toHaveBeenCalledWith(
    expect.objectContaining({ userId: member.userId }), undefined,
  );
  expect(mocks.teams).not.toHaveBeenCalled();
});
