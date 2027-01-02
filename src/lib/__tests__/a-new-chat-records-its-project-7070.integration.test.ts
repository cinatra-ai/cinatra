/**
 * A new chat opened in a project records that project: the requests of the chat
 * page, sent as the page sends them, through both routes and on a real database.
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
import * as client from "@cinatra-ai/chat/ag-ui-chat-client";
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
  delivered: [] as string[][],
  prompts: [] as string[],
}));
const log = vi.hoisted(() => [] as { runId: string; event: { type: string } }[]);
const grants = vi.hoisted(() => () =>
  state.readable ? [{ projectId: "grove", effectiveRole: "read", accessSource: "user" }] : []);
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: async () => ({ user: { id: "ash" }, session: { activeOrganizationId: "wood" } }),
  isPlatformAdmin: () => false,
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
  xaddRunEvent: async (runId: string, event: { type: string }) => `${log.push({ runId, event })}-0`,
  expireRunStream: async () => undefined,
  readRecentRunEventsReverse: async () => [],
}));
vi.mock("@cinatra-ai/agent-ui-protocol/server", () => ({
  // The events of the turn, up to its end: a stream without an event is an error for the page.
  subscribeToAgUiEventsWithId: async function* (runId: string) {
    for (let next = 0, waits = 0; waits < 1000; waits += 1) {
      for (const own = log.filter((entry) => entry.runId === runId); next < own.length; next += 1) {
        const { event } = own[next];
        yield { id: `${next + 1}-0`, event };
        if (event.type === "RUN_FINISHED" || event.type === "RUN_ERROR") return;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  },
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

const messages = [{ role: "user" as const, content: "Count the leaves" }];

/** The routes behind the page's `fetch`. A save arrives later than a turn sent with it. */
async function toRoutes(url: string, init: RequestInit) {
  const request = new Request("https://fern.test" + url, init);
  if (url === "/api/assistants/chat") return POST(request);
  await new Promise((resolve) => setTimeout(resolve, 50));
  return handleSaveAssistantThread(request);
}

/** One message of a chat: its save and its turn, sent together. */
async function send(threadId: string) {
  state.delivered = [];
  state.prompts = [];
  const answers = () => listAssistantTurns(threadId).filter(({ role }) => role === "assistant");
  const before = answers().map(({ id }) => id);
  const [saved, answer] = await Promise.allSettled([
    client.saveChatThreadInOrder({ id: threadId, messages: [{ id: "leaf", ...messages[0] }] }),
    client.streamAssistantTurn({ threadId, messages, signal: new AbortController().signal, onState: () => {} }),
  ]);
  return {
    saved: saved.status,
    failure: answer.status === "rejected" ? (answer.reason as Error).message : null,
    // An answer that failed later would still have received the skills.
    answers: answers().filter(({ id }) => !before.includes(id)).map(({ status }) => status),
    skills: state.delivered.flat(),
  };
}
const answered = { saved: "fulfilled", failure: null, answers: ["completed"] };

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
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    vi.stubGlobal("fetch", toRoutes);
    state.projectOrg = "wood";
    state.readable = true;
    state.delivered = [];
    state.prompts = [];
  });

  it("a chat opened in a project is offered its skill in the first turn and in every later one", async () => {
    client.openNewChatInProject?.("oak", "grove");
    for (let message = 0; message < 2; message += 1) {
      const result = await send("oak");
      expect(result).toMatchObject(answered);
      expect(result.skills).toContain(skill);
      expect(state.prompts).toEqual([expect.stringContaining(skill)]);
      expect(getAssistantThread("oak")?.projectId).toBe("grove");
    }
  });

  it.each(["no right to read it", "a project of another organization"])("a refused project stores no chat and starts no answer: %s", async (why) => {
    if (why.startsWith("no")) state.readable = false;
    else state.projectOrg = "forest";
    client.openNewChatInProject?.("birch", "grove");
    expect(await send("birch")).toEqual({ saved: "rejected", failure: "Chat request failed.", answers: [], skills: [] });
    expect(state.prompts).toEqual([]);
    expect(getAssistantThread("birch")).toBeNull();
  });

  it("a stored chat goes on without the skill once the person can no longer read the project", async () => {
    client.openNewChatInProject?.("fir", "grove");
    expect((await send("fir")).skills).toContain(skill);
    state.readable = false;
    const result = await send("fir");
    expect(result).toMatchObject(answered);
    expect(result.skills).not.toContain(skill);
    expect(result.skills).toContain(organizationSkill);
  });

  it("a chat opened outside a project is not offered the skill", async () => {
    const result = await send("pine");
    expect(result).toMatchObject(answered);
    expect(result.skills).not.toContain(skill);
    expect(getAssistantThread("pine")?.projectId).toBeNull();
  });
});
