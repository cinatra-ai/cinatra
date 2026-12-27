import { globSync, readFileSync } from "node:fs";
import ts from "typescript";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mcpRequestContextStorage, type McpRequestContext } from "@cinatra-ai/mcp-server/request-context";
import { registerExtensionsPrimitives } from "../../../packages/extensions/src/mcp/registry";
import { registerProjectsPrimitives } from "../../../packages/projects/src/mcp/registry";
import { registerSkillsPrimitives } from "../../../packages/skills/src/mcp/registry";

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  teams: vi.fn(async (user: string, org: string) => [{ id: `${user}/${org}` }]),
  install: vi.fn(async () => ({ installed: true })),
  access: vi.fn(async (_resource: unknown, _actor: unknown) => {}),
}));

vi.mock("@cinatra-ai/mcp-server", () => import("@cinatra-ai/mcp-server/request-context"));
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: mocks.session,
  isPlatformAdmin: (s: { user: { role: string } }) => s.user.role === "admin",
}));
vi.mock("@/lib/better-auth-db", () => ({
  readUserIsPlatformAdmin: async (id: string) => id === "ada",
  readTeamsForUser: mocks.teams,
  readProjectGrantsForUser: async (user: string, org: string, { teamIds }: { teamIds: string[] }) =>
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
vi.mock("../../../packages/extensions/src/mcp/handlers", () => ({
  createExtensionsPrimitiveHandlers: () => ({ extensions_install: mocks.install }),
}));
vi.mock("../../../packages/skills/src/skills-registry", () => ({ listInstalledSkillPackages: async () => [] }));
vi.mock("../../../packages/skills/src/llm-matching", () => ({ readSchedule: async () => ({ enabled: true }) }));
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

describe.each([
  ["extensions_install", {}, { installed: true }],
  ["projects_create", workspace, { id: expect.any(String) }],
  ["skills_match_schedule_get", {}, { enabled: true }],
] satisfies [string, object, object][])("%s", (name, input, result) => {
  async function refused(frame: McpRequestContext) {
    const reply = call(name, frame, input);
    if (name === "extensions_install") {
      await expect(reply).resolves.toMatchObject({ isError: true, content: [{ text: "Admin access required" }] });
      expect(mocks.install).not.toHaveBeenCalled();
    } else if (name === "projects_create") {
      await expect(reply).rejects.toMatchObject({ reason: "forbidden" });
      expect(mocks.access.mock.lastCall?.[1]).not.toHaveProperty("roles", expect.arrayContaining(["platform_admin"]));
    } else {
      await expect(reply).rejects.toMatchObject({ code: "not_admin" });
    }
  }

  // red-first-expect: to match object
  it("refuses a member with or without a session", async () => {
    await refused(member);
    signIn("ada");
    await refused(member);
  });

  // red-first-expect: to match object
  it("refuses a borrowed id", async () => {
    signIn("ada");
    await refused({ ...admin, userIsCaller: false });
    expect(mocks.teams).not.toHaveBeenCalled();
  });

  // red-first-expect: to match object
  it.each(["stated", "stored"])("admits a %s admin", async (source) => {
    signIn("bea");
    const frame = source === "stored" ? admin : { ...admin, userId: "cy", platformRole: "platform_admin" as const };
    await expect(call(name, frame, input)).resolves.toMatchObject({ structuredContent: result });
    const actor = { userId: frame.userId, platformRole: "platform_admin" };
    if (name === "extensions_install") {
      expect(mocks.install).toHaveBeenCalledWith(input, expect.objectContaining(actor));
    }
    if (name === "projects_create") {
      expect(mocks.access.mock.lastCall?.[1]).toMatchObject({ ...actor, roles: expect.arrayContaining(["platform_admin"]) });
    }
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

it("drops grants on a failed read", async () => {
  mocks.teams.mockRejectedValueOnce(new Error("offline"));
  const actor = await projectActor(member);
  for (const key of ["roles", "teamIds", "projectIds", "projectGrants"]) expect(actor).not.toHaveProperty(key);
});

const restricted: Record<string, McpRequestContext> = {
  run: { runId: "run" },
  attempt: { runAttempt: { runId: "run", resetGeneration: 1 } },
  ceiling: { oboCeiling: [] },
  delegation: { delegatedActor: { ...member, delegation: "agent_run", platformRole: "member", runId: "run", oboCeiling: [] } },
  widget: { delegatedActor: { ...member, delegation: "public_site_widget", platformRole: "member", kind: "wordpress", instanceId: "site", jti: "ticket" } },
  a2a: { a2aActorContext: { userId: member.userId } },
};
// red-first-expect: not to have property
it.each(Object.entries(restricted))("withholds grants from %s", async (_, frame) => {
  const actor = await projectActor({ ...member, ...frame });
  for (const key of ["roles", "teamIds", "projectIds", "projectGrants"]) expect(actor).not.toHaveProperty(key);
  expect(mocks.teams).not.toHaveBeenCalled();
});

// red-first-expect: not to be called
it("uses only the skill caller's session org", async () => {
  signIn("ada");
  await call("skills_packages_list", {});
  expect(mocks.session).not.toHaveBeenCalled();
  await call("skills_packages_list", { userId: "bea" });
  expect(mocks.teams).not.toHaveBeenCalled();
  await call("skills_packages_list", { userId: "ada" });
  expect(mocks.teams).toHaveBeenCalledWith("ada", "office");
});

// Inspect one function at a time. A session passed to another function isn't followed.
function unsafeSessionRole(source: string, file = "sample.ts") {
  if (!source.includes("@/lib/auth-session")) return false;
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const names = new Map<string, string>();
  const path = (node: ts.Node) => node.getText(tree).replaceAll("?.", ".").replaceAll("!", "");
  const auth = (node?: ts.Node) => node && ts.isStringLiteral(node) && node.text === "@/lib/auth-session";
  const scopes = new Map<ts.Node, ts.Node[]>();
  function visit(node: ts.Node, scope: ts.Node) {
    if (ts.isFunctionLike(node)) scope = node;
    if (!scopes.has(scope)) scopes.set(scope, []);
    scopes.get(scope)!.push(node);
    let bindings: ts.NamedImportBindings | ts.BindingName | undefined;
    if (ts.isImportDeclaration(node) && auth(node.moduleSpecifier)) {
      bindings = node.importClause?.namedBindings;
    }
    if (ts.isVariableDeclaration(node) && node.initializer) {
      const init = ts.isAwaitExpression(node.initializer) ? node.initializer.expression : node.initializer;
      if (ts.isCallExpression(init) && init.expression.kind === ts.SyntaxKind.ImportKeyword && auth(init.arguments[0])) {
        bindings = node.name;
      }
    }
    if (bindings && (ts.isNamedImports(bindings) || ts.isObjectBindingPattern(bindings))) {
      for (const b of bindings.elements) names.set(path(b.name), path(b.propertyName ?? b.name));
    } else if (bindings) {
      const prefix = path(ts.isNamespaceImport(bindings) ? bindings.name : bindings);
      for (const key of ["getAuthSession", "isPlatformAdmin"]) names.set(`${prefix}.${key}`, key);
    }
    ts.forEachChild(node, child => visit(child, scope));
  }
  visit(tree, tree);
  for (const nodes of scopes.values()) {
    const sessions = new Set<string>();
    const used = new Set<string>();
    const roleReads = new Set<string>();
    const checked = new Set<string>();
    for (const node of nodes) {
      if (ts.isCallExpression(node)) {
        const name = names.get(path(node.expression));
        if (name === "isPlatformAdmin" && node.arguments[0]) used.add(path(node.arguments[0]));
        if (name === "getAuthSession") {
          const parent = ts.isAwaitExpression(node.parent) ? node.parent.parent : node.parent;
          if (ts.isVariableDeclaration(parent)) sessions.add(path(parent.name));
          if (ts.isParenthesizedExpression(parent)) sessions.add(path(parent));
        }
      }
      if (ts.isPropertyAccessExpression(node) && node.name.text === "role") {
        const session = path(node).match(/^(.+)\.user\.role$/)?.[1];
        if (session) roleReads.add(session);
      }
      if (ts.isBinaryExpression(node) && /^(===?|!==?)$/.test(node.operatorToken.getText(tree))) {
        for (const [a, b] of [[node.left, node.right], [node.right, node.left]] as const) {
          const session = path(a).match(/^(.+)\.user\.id$/)?.[1];
          if (session && /^(?:\w+\.)*(?:userId|callerId|actorId|callerUserId|actorUserId)$/.test(path(b))) {
            checked.add(session);
          }
        }
      }
    }
    for (const session of roleReads) if (sessions.has(session)) used.add(session);
    if ([...used].some(s => !checked.has(s))) return true;
  }
  return false;
}

it("recognizes renamed session checks", () => {
  const code = `import { isPlatformAdmin as admin } from "@/lib/auth-session";
    function gate(s, actor) { return admin(s); }`;
  expect(unsafeSessionRole(code)).toBe(true);
  expect(unsafeSessionRole(code.replace("return", "return s.user.id === actor.userId &&"))).toBe(false);
  expect(unsafeSessionRole(code + "function other(s, userId) { return s.user.id === userId; }")).toBe(true);
});

it("recognizes dynamic session reads", () => {
  const code = `async function gate(userId) {
    const { getAuthSession: read } = await import("@/lib/auth-session");
    const s = await read();
    return s?.user?.role;
  }`;
  expect(unsafeSessionRole(code)).toBe(true);
  expect(unsafeSessionRole(code.replace("return", "if (s?.user.id !== userId) return; return"))).toBe(false);
  expect(unsafeSessionRole(code.replace("return", "if (other.user.id !== userId) return; return"))).toBe(true);
});

it("reads namespace imports", () => {
  const code = `import * as auth from "@/lib/auth-session";
    async function gate() { return (await auth.getAuthSession())?.user.role; }`;
  expect(unsafeSessionRole(code)).toBe(true);
  expect(unsafeSessionRole(code.replace("auth.getAuthSession()", "readProfile()"))).toBe(false);
});

// red-first-expect: to deeply equal
it("checks session identity in MCP tools", () => {
  const files = globSync("packages/*/src/mcp/**/*.{ts,tsx}")
    .filter(file => !/\/__tests__\/|\.(test|spec)\.tsx?$/.test(file));
  expect(files.length).toBeGreaterThan(0);
  expect(files.filter(file => unsafeSessionRole(readFileSync(file, "utf8"), file))).toEqual([]);
});
