/**
 * A SKILL SET ON AN ASSISTANT'S SETTINGS PAGE REACHES THAT ASSISTANT'S TURNS
 * (cinatra#7008).
 *
 * The settings page stores an assignment under the assistant's own package. A
 * turn used to ask under the shared chat skill namespace instead, so what a
 * person set there reached no turn, and the chat's tool manifest reported the
 * same loss. This suite holds the two ends together: the REAL write function
 * of the page writes a made-up skill into one table, and the REAL turn and the
 * REAL manifest route read that table.
 *
 * REAL here: the write (`assignScopeSkill`) with its target resolution and
 * authority, the config resolution for both kinds of assistant, the assigned
 * skill tier with its scope chain, the delivery seam, the injection contract,
 * the tool assembly, `runAssistantTurn`, the manifest route, the thread store
 * with its scope freeze, the chat road's thread authorization and streaming
 * harness, and `assistant_send`.
 * FAKE: the assignment table (in memory, one for both ends), the thread table
 * (in memory, behind the store's own statements), the event log,
 * the assistants' template records, the skill catalog's verdict, the provider
 * call and the session. The built-in assistant's record is a draft without an
 * install row, so the installed-agent read below does not list it, exactly as
 * the real read does not.
 */
import type { LlmTool } from "@cinatra-ai/llm";
import { beforeEach, describe, expect, it, vi } from "vitest";

const ME = "user_me";
const OTHER = "user_other";
const ORG = "org_acme";
const TEAM = "team_me";
const OTHER_TEAM = "team_other";
const JSON_NULL = Symbol("JSON null");
const THREAD = "thread-7008";
const BUILT_IN = "@cinatra-ai/cinatra-assistant";
const HELPER = "@acme-made-up/helper-assistant";
const HELPER_PRINCIPAL = "principal-helper";
const BUILT_IN_SKILL = "@acme-made-up/skills:for-the-built-in";
const HELPER_SKILL = "@acme-made-up/skills:for-the-helper";
const TEAM_SKILL = "@acme-made-up/skills:for-my-team";
const OTHERS_SKILL = "@acme-made-up/skills:for-another-person";
const OTHER_TEAM_SKILL = "@acme-made-up/skills:for-another-team";
const PROJECT_SKILL = "@acme-made-up/skills:for-the-project";
const CHAT_CORE_SKILL = "@cinatra-ai/chat:chat-assistant-core";

type Row = {
  agentPackageName: string;
  skillId: string;
  scopeKind: string;
  scopeId: string;
  source: string;
  originRunId: null;
  position: number;
  createdBy: string;
  createdAt: string;
};

const state = vi.hoisted(() => ({
  rows: [] as unknown[],
  // assistant_threads, by id.
  threads: new Map<string, Record<string, unknown>>(),
  delivered: [] as string[][],
  // The status each answer on the chat road is stored with when it ends.
  ended: [] as unknown[],
  // The projects user_me can read.
  readable: [] as string[] | null,
}));

// --- the one assignment table, written by the page and read by the turn ------
vi.mock("@/lib/agent-assigned-skills-store", () => ({
  insertAssignedSkill: async (input: {
    agentPackageName: string;
    skillId: string;
    createdBy: string;
    scope: { scopeKind: string; scopeId: string };
  }) => {
    const row: Row = {
      agentPackageName: input.agentPackageName,
      skillId: input.skillId,
      scopeKind: input.scope.scopeKind,
      scopeId: input.scope.scopeId,
      source: "manual",
      originRunId: null,
      position: state.rows.length + 1,
      createdBy: input.createdBy,
      createdAt: "2026-12-25T00:00:00.000Z",
    };
    state.rows.push(row);
    return { outcome: "assigned", row };
  },
  deleteAssignedSkill: async () => ({ deleted: true }),
  readAssignedSkillsForAgentPackage: async (agentPackageName: string) =>
    (state.rows as Row[]).filter((row) => row.agentPackageName === agentPackageName),
}));

// The installed agents. Neither assistant is in it: a turn must not need this
// list to know its own assistant.
vi.mock("@/lib/agents-store", () => ({
  readAgentsForSkillMatching: async () => [
    {
      packageId: "@acme-made-up/plain-agent",
      id: "plain-agent",
      identifier: "plain-agent",
      packageSlug: "plain-agent",
    },
  ],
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
          ownerPackageName: "@acme-made-up/skills",
          role: "injectable",
          skill: { id: skillId, name: skillId, description: "", level: null },
        },
      ]),
    ),
}));

// The thread table: it answers the statements the real store sends.
vi.mock("@/lib/postgres-schema-init", () => ({ ensurePostgresSchema: () => {} }));
vi.mock("@/lib/postgres-config", () => ({
  getPostgresConnectionString: () => "postgres://unused",
  postgresSchema: "cinatra",
}));
vi.mock("@/lib/postgres-sync", () => ({
  runPostgresQueriesSync: ({ queries }: { queries: Array<{ text: string; values?: unknown[] }> }) =>
    queries.map(({ text, values = [] }) => {
      const id = values[0] as string;
      if (/INSERT INTO [^(]*"assistant_turns"/.test(text)) {
        return { rows: [{ id: "turn-row", role: "assistant", status: "running" }], rowCount: 1 };
      }
      if (/UPDATE [^ ]*"assistant_turns" SET .*status = \$1/.test(text)) {
        state.ended.push(values[0]);
        return { rows: [], rowCount: 1 };
      }
      if (/INSERT INTO [^(]*"assistant_threads"/.test(text)) {
        const row = {
          id,
          assistant_user_id: values[1],
          owner_user_id: values[2],
          org_id: values[3],
          assignment_scope_snapshot: values[10] ? JSON.parse(values[10] as string) : null,
        };
        state.threads.set(id, row);
        return { rows: [row], rowCount: 1 };
      }
      const row = state.threads.get(id);
      if (!row || !/"assistant_threads"\s+(SET [^;]*)?WHERE id = \$1/.test(text)) {
        return { rows: [], rowCount: 0 };
      }
      const sqlNull = row.assignment_scope_snapshot === null;
      if (/AND assignment_scope_snapshot IS NULL/.test(text) && !sqlNull) {
        return { rows: [], rowCount: 0 };
      }
      if (/SET assignment_scope_snapshot/.test(text)) {
        row.assignment_scope_snapshot = JSON.parse(values[1] as string);
      }
      const result = { ...row };
      if (result.assignment_scope_snapshot === JSON_NULL) result.assignment_scope_snapshot = null;
      if (/assignment_scope_snapshot IS NULL AS can_freeze/.test(text)) result.can_freeze = sqlNull;
      return { rows: [result], rowCount: 1 };
    }),
}));

// An answer on the chat road (cinatra#7964): its place is free.
vi.mock("@/lib/assistant-answer-store", () => ({
  ANSWER_RENEW_MS: 3_000,
  claimAnswer: async () => ({ kind: "started", runId: "run-row", turnId: "turn-row" }),
  renewAnswer: async () => true,
  endAnswer: async ({ status }: { status: string }) => state.ended.push(status) > 0,
}));

vi.mock("@cinatra-ai/agents", () => {
  const config = JSON.stringify({
    persona: "You are the Helper assistant.",
    skillBundle: ["helper-core"],
    allowedTools: [],
    allowedAgents: [],
    modelPrefs: {},
  });
  const linked = (id: string) => id === "principal-helper";
  return {
    readAssistantRecordByPrincipalId: async (id: string) =>
      linked(id) ? { assistantConfig: config, packageName: "@acme-made-up/helper-assistant" } : null,
  };
});
vi.mock("@/lib/assistant-users", () => ({
  BUILT_IN_CINATRA_ASSISTANT_USERNAME: "cinatra",
  isBuiltInCinatraAssistantUserId: async (id: string) => id === "principal-cinatra",
}));

// --- the runtime's leaves, stubbed as its own tests stub them ----------------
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
  createDeterministicSkillsClient: () => ({
    installed: {
      get: async (id: string) => ({
        id,
        slug: id.split(":")[1],
        name: id,
        description: id,
        sourcePath: import.meta.filename,
        body: "SYSTEM",
      }),
    },
  }),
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
  const adapter = async () => ({ provider: "openai", defaultModel: "model-test" });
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
      deliver: async (input: { skillIds: string[] }) => {
        const { HostedShellSkillDelivery } = await import(
          "../../../packages/llm/src/tools/skill-delivery"
        );
        return new HostedShellSkillDelivery("openai").deliver(input);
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
    stream: vi.fn(async (input: { tools?: LlmTool[]; onTextDelta?: (delta: string) => void }) => {
      state.delivered.push(
        (input.tools ?? []).flatMap((tool) =>
          tool.type === "shell" ? (tool.stagedSkills ?? []).map((skill) => skill.skillId) : [],
        ),
      );
      input.onTextDelta?.("Hi");
    }),
  };
});

// --- the manifest route's session and access reads ---------------------------
vi.mock("@/lib/assistant-runtime/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/assistant-runtime/runtime")>()),
  readChatMcpCatalogState: async () => ({
    servable: [],
    isHostApproved: () => true,
    isCapabilityAvailable: () => true,
  }),
}));
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: async () => ({
    user: { id: "user_me", role: "user" },
    session: { activeOrganizationId: "org_acme" },
  }),
  requireActorContext: async () => ({
    principalType: "HumanUser",
    principalId: "user_me",
    teamIds: ["team_me"],
  }),
  resolveUserContextForUserId: async (userId: string) => ({
    actorContext: {
      principalType: "HumanUser",
      principalId: userId,
      teamIds: [userId === "user_me" ? "team_me" : "team_other"],
    },
    platformRole: "member",
    sessionOrgId: "org_acme",
  }),
  isPlatformAdmin: () => false,
  resolveActorGrantsForUserInOrg: async (userId: string, orgId: string) => {
    if (!state.readable) throw new Error("the rights cannot be read");
    const readable = userId === "user_me" && orgId === "org_acme" ? state.readable : [];
    return {
      teamIds: [],
      projectGrants: readable.map((projectId) => ({ projectId, effectiveRole: "read", accessSource: "user" })),
    };
  },
}));
// The event log. The page reads the end at once; the harness then waits for the turn.
vi.mock("@cinatra-ai/a2a", () => ({
  xaddRunEvent: async () => "1-1",
  expireRunStream: async () => undefined,
  readRecentRunEventsReverse: async () => [],
}));
vi.mock("@cinatra-ai/agent-ui-protocol/server", () => ({
  subscribeToAgUiEventsWithId: async function* () {
    yield { id: "1-0", event: { type: "RUN_FINISHED" } };
  },
}));
// The handle registry and the audience behind `assistant_send`.
vi.mock("@/lib/better-auth-db", () => ({
  resolveAssistantHandles: async () => new Map([["cinatra", "principal-cinatra"]]),
  lookupAssistantHandlesByIds: async () => new Map([["principal-cinatra", "cinatra"]]),
}));
vi.mock("@/lib/assistant-audience-closure", () => ({
  isAssistantInCallerAudience: async () => true,
}));
vi.mock("@/lib/lifecycle/run-window-turn", () => ({
  requireRunWindowAccess: async () => ({
    actor: { userId: "user_me", orgId: "org_acme", platformRole: "member" },
  }),
}));
vi.mock("@cinatra-ai/agents/run-window-conversation-store", () => ({
  RUN_WINDOW_SURFACES: ["run-page", "step-by-step", "schedule", "armed-trigger", "review"],
}));

import { mcpRequestContextStorage, type McpRuntimeToolServer } from "@cinatra-ai/mcp-server";
import { GET as getToolManifest } from "@/app/api/assistants/chat/tool-manifest/route";
import { registerAssistantMcpPrimitives } from "@/lib/assistant-mcp";
import {
  authorizeThreadForTurn,
  streamAgUiChatTurn,
} from "@/lib/assistant-runtime/ag-ui-stream-route";
import { getCinatraAssistantRuntimeConfig } from "@/lib/assistant-runtime/cinatra-assistant-config";
import type { AssistantRuntimeConfig } from "@/lib/assistant-runtime/ports";
import { resolveAssistantRuntimeConfigByPrincipal } from "@/lib/assistant-runtime/resolve-runtime-config";
import { runAssistantTurn } from "@/lib/assistant-runtime/runtime";
import type { ActorContext } from "@/lib/authz/actor-context";
import { buildWorkspaceVantage } from "@/lib/scope-surface-vantage";
import {
  assignScopeSkill,
  defaultScopeAssignmentWriteDeps,
  type ScopeAssignmentWriteDeps,
} from "@/lib/scope-assignment/scope-assignment-writes.server";
import { buildAssignmentScopeSnapshot } from "../../../packages/agents/src/assignment-scope-snapshot";

/** The page's own write, signed in as one person with one team; its store call
 *  is the real default one and lands in the table above. */
const writeDepsOf = (userId: string, teamId: string, admin = false): ScopeAssignmentWriteDeps => ({
  ...defaultScopeAssignmentWriteDeps,
  bypass: async () => ({ auditEventId: "audit" }),
  withInstallLock: (async (_pkg: string, fn: () => Promise<unknown>) => fn()) as never,
  target: {
    readSession: async () => ({ userId, activeOrgId: ORG }),
    readBaseActor: async () =>
      ({
        principalType: "HumanUser",
        principalId: userId,
        authSource: "ui",
        policyVersion: "v2",
        organizationId: ORG,
        platformRole: admin ? "platform_admin" : "member",
        orgRole: "member",
        teamIds: [teamId],
        projectGrants: [],
      }) as unknown as ActorContext,
    readGrantsInOrg: async () => ({
      projectGrants: [],
      teamIds: [teamId],
      teamRoles: { [teamId]: "team_admin" },
    }),
    readMembership: async () => ({
      vantage: buildWorkspaceVantage({
        userId,
        memberships: [{ orgId: ORG }],
        teamIdsByOrg: { [ORG]: [teamId] },
        projectIdsByOrg: { [ORG]: [] },
      }),
      scopeNames: {},
    }),
    readAgentRows: async () => [],
    readAssistantRows: async () =>
      [
        { packageName: BUILT_IN, vendor: "cinatra-ai", slug: "cinatra", displayName: "Cinatra" },
        { packageName: HELPER, vendor: "acme-made-up", slug: "helper", displayName: "Helper" },
      ] as never,
    assertWriteTarget: async () => ({ ok: true }),
  },
});

const assign = (vendor: string, name: string, skillId: string) =>
  assignScopeSkill(
    { surface: "assistant", scope: { kind: "personal" }, vendor, name },
    skillId,
    writeDepsOf(ME, TEAM),
  );

/** One personal and one team assignment of each of two people. */
async function assignForTwoPeople(): Promise<void> {
  for (const [userId, teamId, personalSkill, teamSkill] of [
    [ME, TEAM, BUILT_IN_SKILL, TEAM_SKILL],
    [OTHER, OTHER_TEAM, OTHERS_SKILL, OTHER_TEAM_SKILL],
  ]) {
    const target = { surface: "assistant", vendor: "cinatra-ai", name: "cinatra" } as const;
    const deps = writeDepsOf(userId, teamId);
    expect(
      await assignScopeSkill({ ...target, scope: { kind: "personal" } }, personalSkill, deps),
    ).toEqual({ ok: true });
    expect(
      await assignScopeSkill({ ...target, scope: { kind: "team", id: teamId } }, teamSkill, deps),
    ).toEqual({ ok: true });
  }
}

async function helperConfig(): Promise<AssistantRuntimeConfig> {
  const resolved = await resolveAssistantRuntimeConfigByPrincipal({
    assistantUserId: HELPER_PRINCIPAL,
    handle: "helper",
  });
  if (!resolved.ok) throw new Error("the made-up assistant did not resolve");
  return resolved.runtimeConfig;
}

/** The skills ONE turn of this assistant is offered. */
async function offeredInTurn(
  config: AssistantRuntimeConfig,
  sessionId: string = THREAD,
): Promise<string[]> {
  state.delivered = [];
  const send = vi.fn();
  await runAssistantTurn(config, {
    messages: [{ role: "user", content: "hi" }],
    actorContext: { actorType: "user", userId: ME } as never,
    userId: ME,
    platformRole: "member",
    sessionOrgId: ORG,
    sessionId,
    send,
    turnIdentity: { turnId: "turn-7008", runId: "run-7008" },
  });
  expect(send).not.toHaveBeenCalledWith("error", expect.anything());
  expect(state.delivered).toHaveLength(1);
  return state.delivered[0];
}

/** The skills MY next turn in this thread is offered on the chat road. */
async function offeredInChatTurn(threadId: string): Promise<string[]> {
  state.delivered = [];
  state.ended = [];
  const authz = authorizeThreadForTurn({
    threadId,
    callerId: ME,
    isAdmin: false,
    sessionOrgId: ORG,
  });
  if (!authz.ok) throw new Error("the thread was refused");
  const config = await getCinatraAssistantRuntimeConfig();
  const actorContext = { principalType: "HumanUser", principalId: ME, teamIds: [TEAM] };
  const response = await streamAgUiChatTurn({
    request: new Request("http://localhost/api/assistants/chat", { method: "POST" }),
    threadId,
    scopeActor: actorContext,
    mirrorOrgId: authz.mirrorOrgId,
    needsStructuredRow: authz.needsStructuredRow,
    checked: authz.checked,
    userId: ME,
    isAdmin: false,
    container: { assistantPackage: BUILT_IN, instanceId: null },
    runProducer: (send, signal, turnIdentity) =>
      runAssistantTurn(config, {
        messages: [{ role: "user", content: "hi" }],
        actorContext: actorContext as never,
        userId: ME,
        platformRole: "member",
        sessionOrgId: ORG,
        sessionId: threadId,
        send,
        signal,
        turnIdentity,
      }),
  });
  await response.text();
  expect(state.ended).toEqual(["completed"]);
  expect(state.delivered).toHaveLength(1);
  return state.delivered[0];
}

/** The skills one `assistant_send` turn of this person is offered. */
async function offeredInAssistantSend(userId: string, threadId?: string): Promise<string[]> {
  state.delivered = [];
  let send: ((input: unknown) => Promise<{ structuredContent: Record<string, unknown> }>) | null =
    null;
  registerAssistantMcpPrimitives({
    registerTool: (name: string, _config: unknown, handler: never) => {
      if (name === "assistant_send") send = handler;
    },
  } as unknown as McpRuntimeToolServer);
  const log = vi.spyOn(console, "warn");
  const out = await mcpRequestContextStorage.run(
    { userId, orgId: ORG, platformRole: "member" } as never,
    () => send!({ handle: "cinatra", message: "hi", ...(threadId ? { threadId } : {}) }),
  );
  expect(out.structuredContent.status).toBe("completed");
  // An error after the first text also answers "completed"; only the log names it.
  const errors = log.mock.calls.map((call) => String(call[0]));
  log.mockRestore();
  expect(errors.filter((line) => line.includes("runtime error("))).toEqual([]);
  expect(state.delivered).toHaveLength(1);
  return state.delivered[0];
}

/** The skills the manifest route names for the composer, on its one shell tool. */
async function composerManifest(): Promise<string[]> {
  const res = await getToolManifest(
    new Request(
      `http://localhost/api/assistants/chat/tool-manifest?threadId=${THREAD}&runId=run-1&surface=review`,
    ),
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    composer: { tools: Array<{ ref: { type: string }; skillIds?: string[] }> };
  };
  const shell = body.composer.tools.filter((tool) => tool.ref.type === "shell");
  expect(shell).toHaveLength(1);
  return shell[0].skillIds ?? [];
}

/** My conversation, as an earlier request left it. */
function addThread(snapshot: unknown): void {
  state.threads.set(THREAD, {
    id: THREAD,
    owner_user_id: ME,
    org_id: ORG,
    assignment_scope_snapshot: snapshot,
  });
}

beforeEach(() => {
  state.rows = [];
  state.threads.clear();
  addThread(
    buildAssignmentScopeSnapshot({
      orgId: ORG,
      projectId: null,
      teamIds: [],
      originatingHumanUserId: ME,
    }),
  );
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("a skill set on an assistant's settings page", () => {
  it("reaches the built-in assistant's turn and the chat's tool manifest", async () => {
    expect(await assign("cinatra-ai", "cinatra", BUILT_IN_SKILL)).toEqual({ ok: true });

    expect(await offeredInTurn(await getCinatraAssistantRuntimeConfig())).toContain(BUILT_IN_SKILL);
    expect(await composerManifest()).toContain(BUILT_IN_SKILL);
  });

  it("reaches the turn of a made-up assistant that an extension declares", async () => {
    expect(await assign("acme-made-up", "helper", HELPER_SKILL)).toEqual({ ok: true });

    expect(await offeredInTurn(await helperConfig())).toContain(HELPER_SKILL);
  });

  it("reaches only the assistant it was set on, in both directions", async () => {
    await assign("cinatra-ai", "cinatra", BUILT_IN_SKILL);
    await assign("acme-made-up", "helper", HELPER_SKILL);

    const builtIn = await offeredInTurn(await getCinatraAssistantRuntimeConfig());
    expect(builtIn).toContain(BUILT_IN_SKILL);
    expect(builtIn).not.toContain(HELPER_SKILL);
    const helper = await offeredInTurn(await helperConfig());
    expect(helper).toContain(HELPER_SKILL);
    expect(helper).not.toContain(BUILT_IN_SKILL);
    expect(await composerManifest()).not.toContain(HELPER_SKILL);
  });
});

describe("the scopes of the conversation, on every road that opens or continues one", () => {
  const mine = [BUILT_IN_SKILL, TEAM_SKILL];

  async function assignSharedSkill(scope: { kind: "organization"; id: string } | { kind: "workspace" }) {
    const skillId = `@acme-made-up/skills:for-${scope.kind}`;
    const target = {
      surface: "assistant",
      vendor: "cinatra-ai",
      name: "cinatra",
      scope,
      section: scope,
    } as const;
    expect(await assignScopeSkill(target, skillId, writeDepsOf(ME, TEAM, true))).toEqual({ ok: true });
    return skillId;
  }

  it.each([{ kind: "organization", id: ORG }, { kind: "workspace" }] as const)(
    "delivers the $kind assignment to the turn and manifest",
    async (scope) => {
      const skillId = await assignSharedSkill(scope);
      const config = await getCinatraAssistantRuntimeConfig();
      const expected = [...config.skillIds, skillId];
      expect(await offeredInChatTurn(THREAD)).toEqual(expected);
      expect(await composerManifest()).toEqual(expected);
    },
  );

  it("a conversation that assistant_send creates gets its person's and team's skills, nobody else's", async () => {
    await assignForTwoPeople();
    const { skillIds } = await getCinatraAssistantRuntimeConfig();
    expect(await offeredInAssistantSend(ME)).toEqual([...skillIds, ...mine]);
    expect(await offeredInAssistantSend(OTHER)).toEqual([
      ...skillIds,
      OTHERS_SKILL,
      OTHER_TEAM_SKILL,
    ]);
  });

  it("the manifest of a thread that does not exist yet names the skills of its first turn, and writes nothing", async () => {
    await assignForTwoPeople();
    state.threads.clear();
    const { skillIds } = await getCinatraAssistantRuntimeConfig();

    const before = await composerManifest();
    expect(before).toEqual([...skillIds, ...mine]);
    expect(state.threads.size).toBe(0);

    expect(await offeredInChatTurn(THREAD)).toEqual(before);
    expect(state.threads.size).toBe(1);
    expect(await composerManifest()).toEqual(before);
  });

  it("a thread without frozen scopes: the manifest and the next turn of both roads name the same skills", async () => {
    await assignForTwoPeople();
    const { skillIds } = await getCinatraAssistantRuntimeConfig();
    // Such a row vouches for its owner and for no team.
    const expected = [...skillIds, BUILT_IN_SKILL];

    addThread(null);
    expect(await composerManifest()).toEqual(expected);
    expect(state.threads.get(THREAD)?.assignment_scope_snapshot).toBeNull();
    expect(await offeredInChatTurn(THREAD)).toEqual(expected);

    addThread(null);
    expect(await offeredInAssistantSend(ME, THREAD)).toEqual(expected);
  });

  it.each([false, JSON_NULL, 0, ""])("keeps stored JSON %s unchanged", async (snapshot) => {
    await assignForTwoPeople();
    addThread(snapshot);
    const { skillIds } = await getCinatraAssistantRuntimeConfig();
    const expected = [
      ...skillIds,
      await assignSharedSkill({ kind: "organization", id: ORG }),
      await assignSharedSkill({ kind: "workspace" }),
    ];
    expect(await composerManifest()).toEqual(expected);
    expect(await offeredInChatTurn(THREAD)).toEqual(expected);
    expect(await offeredInAssistantSend(ME, THREAD)).toEqual(expected);
    expect(state.threads.get(THREAD)?.assignment_scope_snapshot).toBe(snapshot);
  });

  it("uses the recorded team after membership changes", async () => {
    await assignForTwoPeople();
    addThread(buildAssignmentScopeSnapshot({
      orgId: ORG,
      projectId: null,
      teamIds: [OTHER_TEAM],
      originatingHumanUserId: ME,
    }));
    const { skillIds } = await getCinatraAssistantRuntimeConfig();
    const expected = [...skillIds, BUILT_IN_SKILL, OTHER_TEAM_SKILL];
    expect(await composerManifest()).toEqual(expected);
    expect(await offeredInChatTurn(THREAD)).toEqual(expected);
    expect(await offeredInAssistantSend(ME, THREAD)).toEqual(expected);
  });
});

describe("the project of the conversation", () => {
  it("its skills are offered in a chat, in assistant_send and in the manifest only while the person can read it, and a failed read of the project rights ends no turn", async () => {
    await assign("cinatra-ai", "cinatra", BUILT_IN_SKILL);
    state.rows.push({
      ...(state.rows[0] as Row),
      skillId: PROJECT_SKILL,
      scopeKind: "project",
      scopeId: "garden",
    });
    addThread(buildAssignmentScopeSnapshot({
      orgId: ORG,
      projectId: "garden",
      teamIds: [],
      originatingHumanUserId: ME,
    }));
    const { skillIds } = await getCinatraAssistantRuntimeConfig();
    // `null`: the read of the rights fails.
    for (const readable of [["garden"], ["pond"], null, ["garden"]]) {
      state.readable = readable;
      const offered = readable?.includes("garden") ? [PROJECT_SKILL] : [];
      const expected = [...skillIds, ...offered, BUILT_IN_SKILL];
      expect(await offeredInChatTurn(THREAD)).toEqual(expected);
      expect(await offeredInAssistantSend(ME, THREAD)).toEqual(expected);
      expect(await composerManifest()).toEqual(expected);
    }
  });
});

describe("the id of the conversation", () => {
  it("is used exactly as it was checked: an id with spaces around it gets no skill of the other thread", async () => {
    await assign("cinatra-ai", "cinatra", BUILT_IN_SKILL);
    const config = await getCinatraAssistantRuntimeConfig();
    expect(await offeredInTurn(config)).toContain(BUILT_IN_SKILL);
    for (const padded of [` ${THREAD}`, `${THREAD} `, `\t${THREAD}\n`]) {
      expect(await offeredInTurn(config, padded)).toEqual(config.skillIds);
    }
  });
});

describe("the assistant's own skills", () => {
  it("keeps the bundled mount when an assignment has the same slug", async () => {
    const duplicate = "@acme-made-up/skills:chat-assistant-core";
    expect(await assign("cinatra-ai", "cinatra", duplicate)).toEqual({ ok: true });
    const config = await getCinatraAssistantRuntimeConfig();
    expect(await offeredInTurn(config)).toEqual(config.skillIds);
    expect(await composerManifest()).toEqual(config.skillIds);
  });

  it("the chat skills stay offered, with and without an assignment", async () => {
    const config = await getCinatraAssistantRuntimeConfig();
    const before = await offeredInTurn(config);
    expect(before).toEqual(config.skillIds);
    expect(before[0]).toBe(CHAT_CORE_SKILL);

    await assign("cinatra-ai", "cinatra", BUILT_IN_SKILL);
    expect((await offeredInTurn(config)).slice(0, before.length)).toEqual(before);
  });

  it("the manifest names the chat skills beside an assigned one", async () => {
    await assign("cinatra-ai", "cinatra", BUILT_IN_SKILL);
    const { skillIds } = await getCinatraAssistantRuntimeConfig();
    expect(await composerManifest()).toEqual([...skillIds, BUILT_IN_SKILL]);
  });
});
