/**
 * A new chat opened in a project records that project, whichever of its first
 * two requests arrives first, through both routes and on a real database.
 *
 * Runs with `pnpm test:lifecycle-moment` (vitest/integration/2928.config.ts) in a
 * schema of its own on the server that SUPABASE_DB_URL names.
 */
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/assistants/chat/route";
import { handleSaveAssistantThread } from "@/lib/assistant-thread-http";
import { getAssistantThread, listAssistantTurns } from "@/lib/assistant-thread-store";
import { assistantThreadSchemaQueries } from "@/lib/assistant-thread-schema";
import { agentAssignedSkillsSchemaQueries } from "@/lib/skill-lifecycle-schema";
import { insertAssignedSkill } from "@/lib/agent-assigned-skills-store";
import { buildAssistantThreadMirrorQueries } from "@/lib/project-inheritance";
import { runPostgresQueriesSync } from "@/lib/postgres-sync";
import { DEFAULT_ASSISTANT_PACKAGE } from "@cinatra-ai/chat/chat-path-codec";

const schema = vi.hoisted(() => {
  const name = `grove_7070_${process.pid}_${Date.now()}`;
  vi.stubEnv("SUPABASE_SCHEMA", name);
  return name;
});
const connectionString = process.env.SUPABASE_DB_URL ?? "";
const hasDb = !!connectionString && !connectionString.includes("unused");
if (!hasDb && process.env.CINATRA_LIFECYCLE_MOMENT_REALDB === "1" && process.env.X2928_ALLOW_SKIP !== "1") {
  throw new Error("A real database is required for the project chat test");
}

const skill = "@fern/skills:count-leaves";
const organizationSkill = "@fern/skills:count-rings";
const state = vi.hoisted(() => ({
  projectOrg: "wood",
  readable: true,
  admin: false,
  delivered: [] as string[][],
  prompts: [] as string[],
}));
const grants = vi.hoisted(() => () =>
  state.readable ? [{ projectId: "grove", effectiveRole: "read", accessSource: "user" }] : []);
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: async () => ({ user: { id: "ash" }, session: { activeOrganizationId: "wood" } }),
  isPlatformAdmin: () => state.admin,
  requireActorContext: async () => ({ principalType: "HumanUser", principalId: "ash", teamIds: [], projectGrants: grants() }),
  resolveActorGrantsForUserInOrg: async () => ({ teamIds: [], projectGrants: grants() }),
}));
vi.mock("@/lib/projects-store-dao", () => ({
  readProjectById: async (id: string) => ({ id, organizationId: state.projectOrg }),
}));
vi.mock("@/lib/assistant-runtime/resolve-runtime-config", () => ({
  resolveAssistantRuntimeConfigByPrincipal: vi.fn(),
}));
vi.mock("@/lib/chat-route-resolver", () => ({
  resolveChatContainerForCurrentActor: async () => ({
    ok: true, container: { assistantPackage: DEFAULT_ASSISTANT_PACKAGE, instanceId: null },
  }),
}));

// Use the mirror transaction without attachment pins or background jobs.
vi.mock("@/lib/postgres-schema-init", () => ({ ensurePostgresSchema: () => {} }));
vi.mock("@/lib/database", () => ({
  upsertChatThreadInDatabase(
    thread: { id: string } & Record<string, unknown>,
    options: { assistantMirrorOrgId: string; actorUserId: string; creatorTeamIds: string[] },
  ) {
    runPostgresQueriesSync({
      connectionString,
      transaction: true,
      queries: buildAssistantThreadMirrorQueries({
        schemaName: schema,
        thread,
        explicitMirrorOrgId: options.assistantMirrorOrgId,
        actorUserId: options.actorUserId,
        creatorTeamIds: options.creatorTeamIds,
      }),
    });
  },
}));

vi.mock("@cinatra-ai/skills/agent-skill-assignability", () => ({
  readCatalogSnapshotSource: async () => [],
  resolveSkillAssignability: async (ids: readonly string[]) =>
    new Map(
      ids.map((skillId) => [
        skillId,
        {
          skillId,
          assignable: true,
          reason: null,
          ownerPackageName: "@fern/skills",
          role: "injectable",
          skill: { id: skillId, name: skillId, description: "", level: null },
        },
      ]),
    ),
}));
vi.mock("@cinatra-ai/a2a", () => ({
  xaddRunEvent: async () => "1-1",
  expireRunStream: async () => undefined,
  readRecentRunEventsReverse: async () => [],
}));
vi.mock("@cinatra-ai/agent-ui-protocol/server", () => ({
  subscribeToAgUiEventsWithId: async function* () {},
}));
vi.mock("@/lib/assistant-registry-reader", () => ({ isBuiltinAssistantByPackage: vi.fn() }));
vi.mock("@/lib/assistant-runtime/pending-confirmation-context", () => ({
  buildPendingConfirmationContext: async () => "",
}));
vi.mock("@/lib/better-auth-db", () => ({
  resolveAssistantHandles: async () => new Map(),
  readUserIsPlatformAdmin: async () => false,
}));
vi.mock("@/lib/llm-provider-surfaces", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/llm-provider-surfaces")>()),
  declaredSkillDeliveryTransport: () => ({ kind: "declared", transport: "hosted_shell" }),
}));
vi.mock("@/lib/register-host-connector-services", () => ({}));
vi.mock("@/app/api/chat/chat-user-context", () => ({
  buildChatUserContextSections: vi.fn(async () => []),
}));
vi.mock("@/app/api/chat/extension-confirmation", () => ({
  buildExtensionImplementationConfirmationPolicy: () => "",
}));
vi.mock("@cinatra-ai/skills/mcp-client", () => ({
  createDeterministicSkillsClient: () => ({ installed: { get: async () => ({ body: "SYSTEM" }) } }),
}));
vi.mock("@cinatra-ai/skills", () => ({
  ensureInstalledSkillsRegistered: vi.fn(async () => undefined),
  areInstalledSkillsRegistered: () => true,
  isSupersededChatSkillRetirementSettled: () => true,
  resolveInstalledSkillSourcePath: vi.fn(async () => null),
  retireSupersededChatSkillsOnce: vi.fn(async () => undefined),
  resolveDeclaredSkillEdgesForPackage: async () => ({
    ok: false,
    reason: "consumer-not-found-or-ambiguous",
  }),
}));
vi.mock("@/lib/wizard-staging-store", () => ({ getAllStagedByType: () => [] }));
vi.mock("@/lib/wizard-manifest-registry", () => ({ getAllManifests: vi.fn(async () => []) }));
vi.mock("@/lib/chat-mcp-actor-token", () => ({ issueChatMcpActorToken: vi.fn() }));
vi.mock("@/lib/lifecycle/bound-card-binding", () => ({
  issueTurnLentActionGrant: vi.fn(async () => ({ grant: null, systemContext: "" })),
}));
vi.mock("@/lib/instance-identity-store", () => ({ readInstanceIdentity: () => null }));
vi.mock("@/lib/artifacts/attachment-resolver-ports", () => ({
  buildAttachmentResolverPorts: vi.fn(() => ({})),
}));
vi.mock("@/lib/agent-run-skills-used", () => ({ recordTurnSkillDelivery: vi.fn() }));
vi.mock("@cinatra-ai/llm", () => {
  const adapter = async () => ({ provider: "fern", defaultModel: "model-test" });
  return {
    hasConfiguredLlmRuntime: vi.fn(async () => true),
    describeLlmRuntimeUnavailability: vi.fn(() => ""),
    checkPublicMcpReachability: vi.fn(async () => ({
      status: "reachable",
      url: "https://mcp.example.test/api/mcp",
    })),
    resolveDefaultAdapter: adapter,
    resolveBoundDefaultAdapter: adapter,
    resolveProviderAdapter: adapter,
    BoundDefaultProviderUnavailableError: class extends Error {},
    selectSkillDeliveryAdapter: () => ({
      provider: "fern",
      deliver: async ({ skillIds }: { skillIds: string[] }) => {
        state.delivered.push([...skillIds]);
        return { tools: [], systemContext: skillIds.join(" "), exposure: [] };
      },
    }),
    deliverInjectedSkillsInline: vi.fn(),
    resolveChatExternalMcpTools: vi.fn(async () => []),
    buildLlmMcpServerToolForWidget: vi.fn(),
    buildLlmMcpServerToolForChat: vi.fn(async () => ({
      type: "mcp",
      serverLabel: "cinatra",
      serverUrl: "https://mcp.example.test/api/mcp",
    })),
    stream: vi.fn(async (input: { system: string; onTextDelta?: (delta: string) => void }) => {
      state.prompts.push(input.system);
      input.onTextDelta?.("Hi");
    }),
  };
});

function request(path: string, body: unknown) {
  return new Request("https://fern.test/api/assistants/" + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

const messages = [{ role: "user", content: "Count the leaves" }];
function save(id: string, projectId?: string) {
  return handleSaveAssistantThread(request("threads", { id, projectId, messages: [{ id: "leaf", ...messages[0] }] }));
}

async function turn(threadId: string, projectId?: string) {
  state.delivered = [];
  state.prompts = [];
  const answers = () => listAssistantTurns(threadId).filter(({ role }) => role === "assistant");
  const before = answers().map(({ id }) => id);
  const response = await POST(request("chat", { threadId, projectId, messages }));
  expect(response.status).toBe(200);
  await response.text();
  // A later answer that failed would still have received the skills.
  expect(answers().filter(({ id }) => !before.includes(id)).map(({ status }) => status)).toEqual(["completed"]);
  expect(state.delivered).toHaveLength(1);
  expect(state.prompts).toHaveLength(1);
  expect(state.prompts[0].includes(skill)).toBe(state.delivered[0].includes(skill));
  return state.delivered[0];
}

describe.runIf(hasDb)("a new chat records its project", () => {
  const db = new Client({ connectionString });

  beforeAll(async () => {
    await db.connect();
    await db.query(`CREATE SCHEMA "${schema}"`);
    await db.query(`CREATE TABLE "${schema}".agent_runs (id text PRIMARY KEY)`);
    for (const query of [...assistantThreadSchemaQueries(schema), ...agentAssignedSkillsSchemaQueries(schema)]) {
      await db.query(query.text);
    }
    for (const [skillId, scope] of [
      [skill, { scopeKind: "project", scopeId: "grove" }],
      [organizationSkill, { scopeKind: "organization", scopeId: "wood" }],
    ] as const) {
      const result = await insertAssignedSkill({
        agentPackageName: DEFAULT_ASSISTANT_PACKAGE, skillId, createdBy: "ash", scope,
      });
      expect(result.outcome).toBe("assigned");
    }
  });

  afterAll(async () => {
    await db.query(`DROP SCHEMA "${schema}" CASCADE`);
    await db.end();
    vi.unstubAllEnvs();
  });

  beforeEach(() => {
    state.projectOrg = "wood";
    state.readable = true;
    state.admin = false;
    state.delivered = [];
    state.prompts = [];
  });

  it("offers the skill when the save arrives first, and keeps the project after a save that names none", async () => {
    expect((await save("oak", "grove")).status).toBe(200);
    expect(await turn("oak", "grove")).toContain(skill);
    expect((await save("oak")).status).toBe(200);
    expect(getAssistantThread("oak")?.projectId).toBe("grove");
    expect(await turn("oak")).toContain(skill);
  });

  it("offers the skill when the turn arrives first, and keeps the project after a save that names none", async () => {
    expect(await turn("elm", "grove")).toContain(skill);
    expect(getAssistantThread("elm")?.projectId).toBe("grove");
    expect((await save("elm", "grove")).status).toBe(200);
    expect((await save("elm")).status).toBe(200);
    expect(getAssistantThread("elm")?.projectId).toBe("grove");
    expect(await turn("elm")).toContain(skill);
  });

  it.each(["no right to read it", "a project of another organization"])("both requests refuse: %s", async (why) => {
    if (why.startsWith("no")) state.readable = false;
    else state.projectOrg = "forest";
    for (const response of [
      await POST(request("chat", { threadId: "birch", projectId: "grove", messages })),
      await save("birch", "grove"),
    ]) {
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "Project not found" });
      expect(getAssistantThread("birch")).toBeNull();
    }
    expect(state.delivered).toEqual([]);
    expect(state.prompts).toEqual([]);
  });

  it("a chat opened outside a project is not offered the skill, and a turn does not move it into one", async () => {
    expect(await turn("pine")).not.toContain(skill);
    expect((await save("pine")).status).toBe(200);
    expect(await turn("pine", "grove")).not.toContain(skill);
    expect(getAssistantThread("pine")?.projectId).toBeNull();
  });

  it("a turn of a stored chat goes on when it names a project the person can no longer read", async () => {
    expect((await save("fir", "grove")).status).toBe(200);
    state.readable = false;
    const delivered = await turn("fir", "grove");
    expect(delivered).not.toContain(skill);
    expect(delivered).toContain(organizationSkill);
  });
});
