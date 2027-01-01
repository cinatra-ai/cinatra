import { beforeEach, describe, expect, it, vi } from "vitest";
import { mcpRequestContextStorage, type McpRequestContext } from "@cinatra-ai/mcp-server/request-context";
import { registerExtensionsPrimitives } from "../../../packages/extensions/src/mcp/registry";
import { registerProjectsPrimitives } from "../../../packages/projects/src/mcp/registry";

const extensionTools = [
  "extensions_install", "extensions_update", "extensions_uninstall",
  "extensions_archive", "extensions_restore", "extensions_force_delete",
  "extensions_registry_unpublish", "extensions_registry_delete",
  "extensions_purge", "extensions_purge_execute",
];

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  // The one reader of teams, team roles and the organization role (cinatra#7765).
  teams: vi.fn(async (user: string, org: string): Promise<{
    teamIds: string[]; teamRoles?: Record<string, string>; orgRole?: string;
  }> => ({ teamIds: [`${user}/${org}`] })),
  install: vi.fn(async (_run: { actor: { userId?: string } }) => ({ checks: [] })),
  audit: vi.fn(async (_row: { actorId: string; operation: string }) => { throw new Error("stop after the record"); }),
  access: vi.fn(async (_resource: unknown, _actor: unknown) => {}),
}));

vi.mock("@cinatra-ai/mcp-server", () => import("@cinatra-ai/mcp-server/request-context"));
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: mocks.session,
  isPlatformAdmin: (s: { user: { role: string } }) => s.user.role === "admin",
  resolveActorGrantsForUserInOrg: mocks.teams,
}));
vi.mock("@/lib/better-auth-db", () => ({
  readUserIsPlatformAdmin: async (id: string) => id === "ada",
  readProjectGrantsForUserInOrg: async (user: string, org: string, { teamIds }: { teamIds: string[] }) =>
    [{ projectId: `${user}/${org}/${teamIds[0]}`, effectiveRole: "read", accessSource: "team" }],
}));
vi.mock("@/lib/authz/role-grant-store", () => ({
  resolveEffectiveRoleNamesForUser: async (user: string, org: string) => [`editor/${user}/${org}`],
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
// The real handlers run. Stubbed are the installer, the package registry and the
// store: the audit record is caught where it is written, and stops the call there.
vi.mock("@/lib/extension-install-batch", () => ({ installExtensionWithDependencies: mocks.install }));
vi.mock("@/lib/gatekept-install", async (original) => ({
  ...(await original<typeof import("@/lib/gatekept-install")>()),
  isGatekeptInstallEnabled: () => false,
}));
vi.mock("@/lib/database", async (original) => ({
  ...(await original<typeof import("@/lib/database")>()),
  insertExtensionLifecycleAudit: mocks.audit,
}));
vi.mock("@/lib/verdaccio-config", () => ({
  loadVerdaccioConfigForServer: async () => ({ registryUrl: "https://registry.example" }),
}));
vi.mock("../../../packages/extensions/src/utils", async (original) => ({
  ...(await original<typeof import("../../../packages/extensions/src/utils")>()),
  resolveExtensionPackageForLifecycle: async () => ({ typeId: "sample", resolvedVersion: "1.0.0", origin: undefined }),
}));
vi.mock("../../../packages/extensions/src/package-visibility", () => ({ assertPackageVisible: async () => {} }));
vi.mock("../../../packages/extensions/src/quarantine", () => ({
  quarantineExtensionBeforePurge: async () => ({ missingTarballs: [], quarantineDir: "/quarantine" }),
}));
vi.mock("../../../packages/extensions/src/canonical-store", async (original) => ({
  ...(await original<typeof import("../../../packages/extensions/src/canonical-store")>()),
  readInstalledExtensionsByPackageName: async () => [],
  readStoredConnectionDeclarations: async () => new Map(),
}));
vi.mock("@cinatra-ai/agents", () => ({
  readAgentTemplateByPackageName: async () => null,
  readAgentTemplatesDependingOn: async () => [],
  countRunsForTemplate: async () => 0,
  removeReferencingRunRows: async () => ({ runIds: [] }),
  withInstallLock: async (_name: string, run: () => Promise<unknown>) => run(),
}));

type Tool = (input: unknown) => Promise<{ structuredContent?: unknown; isError?: boolean }>;
const tools: Record<string, Tool> = {};
for (const register of [registerExtensionsPrimitives, registerProjectsPrimitives]) {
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

it.each(extensionTools)("%s refuses a member with an administrator session", async (name) => {
  signIn("ada");
  const reply = await call(name, member, extensionInput);
  expect(reply, "Admin access required").toMatchObject({
    isError: true, content: [{ text: "Admin access required" }],
  });
  for (const write of [mocks.install, mocks.audit]) expect(write).not.toHaveBeenCalled();
});

describe.each([
  ["extensions_install", extensionInput, { success: true }],
  ["projects_create", workspace, { id: expect.any(String) }],
] satisfies [string, object, object][])("%s", (name, input, result) => {
  async function refused(frame: McpRequestContext) {
    const reply = call(name, frame, input);
    if (name === "extensions_install") {
      await expect(reply).resolves.toMatchObject({ isError: true, content: [{ text: "Admin access required" }] });
      for (const write of [mocks.install, mocks.audit]) expect(write).not.toHaveBeenCalled();
    } else {
      await expect(reply).rejects.toMatchObject({ reason: "forbidden" });
      expect(mocks.access.mock.lastCall?.[1]).not.toHaveProperty("roles", expect.arrayContaining(["platform_admin"]));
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
      expect(mocks.install).toHaveBeenCalledWith(expect.objectContaining({ actor: expect.objectContaining(actor) }));
    } else {
      expect(mocks.access.mock.lastCall?.[1]).toMatchObject({ ...actor, roles: expect.arrayContaining(["platform_admin"]) });
    }
  });
});

describe.each([
  ["extensions_registry_unpublish", "registry_unpublish"],
  ["extensions_registry_delete", "registry_delete"],
  ["extensions_force_delete", "force_delete"],
])("%s", (name, operation) => {
  it.each([
    ["stated", { userId: "cy", orgId: "office", platformRole: "platform_admin" as const }, "ada"],
    ["stored", admin, "bea"],
  ])("records the %s administrator, not the person signed in", async (_, frame, signedIn) => {
    signIn(signedIn);
    const { extensionRegistry } = await import("../../../packages/extensions/src");
    extensionRegistry._resetForTesting();
    extensionRegistry.register({ typeId: "sample" } as Parameters<typeof extensionRegistry.register>[0]);
    const reply = await call(name, frame, extensionInput).catch((error: Error) => error);
    expect(mocks.audit.mock.calls.map(([row]) => [row.operation, row.actorId]), "recorded person")
      .toEqual([[operation, frame.userId]]);
    expect(reply).toMatchObject({ message: "stop after the record" });
  });
});

async function projectActor(frame: McpRequestContext) {
  signIn("ada");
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

// red-first-pin: who creates a project for a team or an organization a member does not, for the team
describe("who creates a project for a team or an organization", () => {
  const team = { ...workspace, ownerLevel: "team", ownerId: "art" };
  const organization = { ...workspace, ownerLevel: "organization", ownerId: "studio" };
  const holds = (role: string, orgRole: string) =>
    mocks.teams.mockResolvedValueOnce({ teamIds: ["art"], teamRoles: { art: role }, orgRole });

  it.each([
    ["the administrator of the team", "team_admin", "member", team],
    ["the administrator of the organization", "member", "org_admin", organization],
  ])("%s does", async (_who, role, orgRole, input) => {
    holds(role, orgRole);
    await expect(call("projects_create", member, input)).resolves.toMatchObject({ structuredContent: { id: expect.any(String) } });
  });

  it.each([
    ["for the team", team],
    ["for the organization, whatever the request carries", organization],
  ])("a member does not, %s", async (_what, input) => {
    holds("member", "member");
    await expect(call("projects_create", { ...member, orgRole: "org_admin" }, input)).rejects.toMatchObject({ reason: "forbidden" });
  });
});

const restricted: Record<string, McpRequestContext> = {
  run: { runId: "run" },
  attempt: { runAttempt: { runId: "run", resetGeneration: 1 } },
  ceiling: { oboCeiling: [] },
  delegation: { delegatedActor: { ...member, delegation: "agent_run", platformRole: "member", runId: "run", oboCeiling: [] } },
  widget: { delegatedActor: { ...member, delegation: "public_site_widget", platformRole: "member", kind: "wordpress", instanceId: "site", jti: "ticket" } },
  a2a: { a2aActorContext: { userId: member.userId } },
};
it.each(Object.entries(restricted))("withholds grants from %s", async (_, frame) => {
  const actor = await projectActor({ ...member, orgRole: "org_admin", ...frame });
  expect(actor, "the role the request carries").toMatchObject({ orgRole: "org_admin" });
  for (const key of ["roles", "teamIds", "projectIds", "projectGrants"]) expect(actor, "no delegated memberships").not.toHaveProperty(key);
  expect(mocks.teams, "no delegated memberships").not.toHaveBeenCalled();
});
