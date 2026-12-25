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
 * the tool assembly, `runAssistantTurn` and the manifest route.
 * FAKE: the assignment table (in memory, one for both ends), the thread row,
 * the assistants' template records, the skill catalog's verdict, the provider
 * call and the session. The built-in assistant's record is a draft without an
 * install row, so the installed-agent read below does not list it, exactly as
 * the real read does not.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const ME = "user_me";
const ORG = "org_acme";
const THREAD = "thread-7008";
const BUILT_IN = "@cinatra-ai/cinatra-assistant";
const HELPER = "@acme-made-up/helper-assistant";
const HELPER_PRINCIPAL = "principal-helper";
const BUILT_IN_SKILL = "@acme-made-up/skills:for-the-built-in";
const HELPER_SKILL = "@acme-made-up/skills:for-the-helper";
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
  threadSnapshot: null as unknown,
  delivered: [] as string[][],
  streamed: 0,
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

// The thread row: the conversation's frozen scopes.
vi.mock("@/lib/postgres-schema-init", () => ({ ensurePostgresSchema: () => {} }));
vi.mock("@/lib/postgres-config", () => ({
  getPostgresConnectionString: () => "postgres://unused",
  postgresSchema: "cinatra",
}));
vi.mock("@/lib/postgres-sync", () => ({
  runPostgresQueriesSync: ({ queries }: { queries: Array<{ values?: unknown[] }> }) =>
    queries.map((query) => ({
      rows:
        query.values?.[0] === "thread-7008"
          ? [{ assignment_scope_snapshot: state.threadSnapshot, org_id: "org_acme" }]
          : [],
    })),
}));

// The made-up assistant's own template record. Both reader names are served, so
// this suite also runs on the code before the change and fails there on the
// missing skill, not on a missing function.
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
    readAssistantConfigByPrincipalId: async (id: string) => (linked(id) ? config : null),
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
    // The catalog lookup is stated; the tool is the real one: ONE shell tool
    // that carries every offered skill.
    selectSkillDeliveryAdapter: () => ({
      provider: "openai",
      deliver: async ({ skillIds }: { skillIds: string[] }) => {
        state.delivered.push([...skillIds]);
        const { createLocalSkillShellTool } = await vi.importActual<
          typeof import("../../../packages/llm/src/tools/skills")
        >("../../../packages/llm/src/tools/skills");
        const mountedSkills = skillIds.map((id) => ({
          id,
          slug: id.split(":")[1],
          name: id,
          description: "A made-up skill.",
          directoryPath: `/nowhere/${id.split(":")[1]}`,
        }));
        return {
          tools: [createLocalSkillShellTool({ mountedSkills: mountedSkills as never })],
          systemContext: "SKILLS_CUE",
          exposure: [],
        };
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
    stream: vi.fn(async (input: { onTextDelta?: (delta: string) => void }) => {
      state.streamed += 1;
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
  requireActorContext: async () => ({ userId: "user_me" }),
  resolveUserContextForUserId: async () => ({
    actorContext: { userId: "user_me" },
    platformRole: "member",
    sessionOrgId: "org_acme",
  }),
  isPlatformAdmin: () => false,
}));
vi.mock("@/lib/assistant-runtime/ag-ui-stream-route", () => ({
  authorizeThreadForTurn: () => ({ ok: true, mirrorOrgId: "org_acme", needsStructuredRow: true }),
}));
vi.mock("@/lib/lifecycle/run-window-turn", () => ({
  requireRunWindowAccess: async () => ({
    actor: { userId: "user_me", orgId: "org_acme", platformRole: "member" },
  }),
}));
vi.mock("@cinatra-ai/agents/run-window-conversation-store", () => ({
  RUN_WINDOW_SURFACES: ["run-page", "step-by-step", "schedule", "armed-trigger", "review"],
}));

import { GET as getToolManifest } from "@/app/api/assistants/chat/tool-manifest/route";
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

/** The page's own write, signed in as one person; its store call is the real
 *  default one and lands in the table above. */
const writeDeps: ScopeAssignmentWriteDeps = {
  ...defaultScopeAssignmentWriteDeps,
  withInstallLock: (async (_pkg: string, fn: () => Promise<unknown>) => fn()) as never,
  target: {
    readSession: async () => ({ userId: ME, activeOrgId: ORG }),
    readBaseActor: async () =>
      ({
        principalType: "HumanUser",
        principalId: ME,
        authSource: "ui",
        policyVersion: "v2",
        organizationId: ORG,
        platformRole: "member",
        orgRole: "member",
        teamIds: [],
        projectGrants: [],
      }) as unknown as ActorContext,
    readGrantsInOrg: async () => ({ projectGrants: [], teamIds: [] }),
    readMembership: async () => ({
      vantage: buildWorkspaceVantage({
        userId: ME,
        memberships: [{ orgId: ORG }],
        teamIdsByOrg: { [ORG]: [] },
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
};

const assign = (vendor: string, name: string, skillId: string) =>
  assignScopeSkill(
    { surface: "assistant", scope: { kind: "personal" }, vendor, name },
    skillId,
    writeDeps,
  );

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
  state.streamed = 0;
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
  expect(state.streamed).toBe(1);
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

beforeEach(() => {
  state.rows = [];
  state.threadSnapshot = buildAssignmentScopeSnapshot({
    orgId: ORG,
    projectId: null,
    teamIds: [],
    originatingHumanUserId: ME,
  });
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
  // red-first-pin: the chat skills stay offered, with and without an assignment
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
