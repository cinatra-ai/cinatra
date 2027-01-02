/**
 * cinatra#5563 — the step skill of an agent is found by the agent's FULL
 * package name, also when two vendors ship an agent with the same slug.
 *
 * The step names only the bare slug (`agent_id: "x-agent"`). A request bound to
 * a verified run knows the run's agent package from the run's own template
 * row, and the route probes only that vendor's projection:
 *   - `@example-org/x-agent` and `@example-two/x-agent` each get their own
 *     SKILL.md and their own catalog identity;
 *   - a first-party agent of the same slug does not shadow it;
 *   - another vendor's skill is never delivered in its place (no wider read);
 *   - the declared skill edge is looked up by the full package name;
 *   - one vendor's skill in both the runtime mount and the authoring tree is
 *     one skill, not an ambiguity (the in-product authoring road).
 *
 * Mock topology mirrors skill-auto-discovery-multivendor.test.ts (filesystem,
 * mount, registration) and assigned-skill-actor-wiring.test.ts (the verified
 * run reached through the run token).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import path from "node:path";

const MOUNT = path.join(path.sep, "test-agent-mount");
const skillMd = (root: string, ...segs: string[]) => path.join(root, ...segs, "SKILL.md");

const {
  createLocalSkillShellToolMock,
  registerExtensionSkillMock,
  existsSyncMock,
  readdirSyncMock,
  resolveDeclaredSkillEdgeForExtensionDirMock,
  resolveDeclaredSkillEdgeForExtensionPackageMock,
  readAgentRunByIdMock,
  readAgentRunByTokenHashMock,
  readAgentTemplateByIdMock,
} = vi.hoisted(() => ({
  createLocalSkillShellToolMock: vi.fn(() => ({ type: "function", name: "local_skill_tool" })),
  registerExtensionSkillMock: vi.fn(
    async (input: { skillMdPath: string; packageName: string; skillId: string }) => ({
      id: input.skillId,
      sourcePath: input.skillMdPath,
    }),
  ),
  existsSyncMock: vi.fn((_p: string): boolean => false),
  readdirSyncMock: vi.fn(
    (_dir: string): Array<{ name: string; isDirectory: () => boolean }> => [],
  ),
  resolveDeclaredSkillEdgeForExtensionDirMock: vi.fn(
    async (_dir: string): Promise<Record<string, string> | null> => null,
  ),
  resolveDeclaredSkillEdgeForExtensionPackageMock: vi.fn(
    async (_name: string): Promise<Record<string, string> | null> => null,
  ),
  readAgentRunByIdMock: vi.fn(async (): Promise<Record<string, unknown> | null> => null),
  readAgentRunByTokenHashMock: vi.fn(
    async (): Promise<{ id: string; orgId: string; runBy: string | null } | null> => null,
  ),
  readAgentTemplateByIdMock: vi.fn(
    async (_id: string): Promise<Record<string, unknown> | null> => null,
  ),
}));

vi.mock("@/lib/run-selected-skill-revisions", () => ({ readRunSkillChoice: () => ({ kind: "unanswered" }) }));
vi.mock("@/lib/postgres-async", () => ({ runPostgresQueriesAsync: async () => [{ rows: [] }] }));
vi.mock("server-only", () => ({}));

vi.mock("@cinatra-ai/llm", () => ({
  runResolvedSkillAwareDeterministicLlmTask: vi.fn(async () => ({ text: "ok", artifacts: [] })),
  createLocalSkillShellTool: createLocalSkillShellToolMock,
  openAiModelSupportsShell: () => true,
  resolveConfiguredLlmRuntime: vi.fn(async () => ({
    runtime: { provider: "openai" },
    agentId: "test",
    deterministic: false,
  })),
  getLlmMcpCredentials: vi.fn(() => null),
  resolveProviderAdapter: vi.fn(async () => ({})),
  PreferredProviderUnavailableError: class extends Error {},
}));

vi.mock("@/lib/a2a-auth", () => ({
  verifyLangGraphBridgeToken: vi.fn(async () => ({ ok: false })),
}));

vi.mock("@cinatra-ai/skills", () => ({
  resolveDeclaredSkillEdgeForExtensionDir: resolveDeclaredSkillEdgeForExtensionDirMock,
  resolveDeclaredSkillEdgeForExtensionPackage: resolveDeclaredSkillEdgeForExtensionPackageMock,
  getCustomSkillForCurrentUserAndAgent: vi.fn(async () => null),
  registerExtensionSkill: registerExtensionSkillMock,
  readSkillsCatalog: vi.fn(async () => ({ skills: [] })),
}));

vi.mock("@/lib/agents-store", () => ({
  getAssignedSkillIdsForAgent: vi.fn(async () => []),
}));

vi.mock("@/lib/agent-run-actor-resolve", () => ({
  resolveAssignedSkillIdsForRun: async () => [],
  resolveAssignedSkillsActorForRun: vi.fn(async () => undefined),
  resolveAgentRunMcpActor: vi.fn(async () => null),
}));

// These runs declare no execution environment: the run binds to L0.
vi.mock("@/lib/execution/resolve-run-execution-binding", () => ({
  resolveRunExecutionBinding: vi.fn(async () => ({ kind: "l0" })),
}));
vi.mock("@/lib/execution/resolve-run-environment-sources", () => ({
  resolveRunEnvironmentSources: vi.fn(async () => ({})),
}));

vi.mock("@cinatra-ai/agents/agent-runtime-mount", () => ({
  resolveAgentRuntimeMountDir: () => MOUNT,
}));

vi.mock("@cinatra-ai/agents", async () => {
  const { z } = await import("zod");
  return {
    publishCallAllowed: async () => true,
    readAgentRunByContextId: vi.fn(async () => null),
    readAgentRunById: readAgentRunByIdMock,
    readAgentRunByTokenHash: readAgentRunByTokenHashMock,
    readAgentRunTokenHashById: vi.fn(async () => null),
    readAgentTemplateById: readAgentTemplateByIdMock,
    canProviderSatisfyCapability: () => true,
    describeCapabilityRequirement: () => "requirement",
    OasCinatraLlmSchema: z
      .object({
        preferredProvider: z.enum(["openai", "anthropic", "gemini"]).optional(),
        preferredModel: z.string().min(1).optional(),
        capabilityRequired: z.enum(["media_input", "function_tools", "native_mcp"]).optional(),
      })
      .strict()
      .optional(),
    LLM_PROVIDERS: ["openai", "anthropic", "gemini"] as const,
    LLM_CAPABILITIES: ["media_input", "function_tools", "native_mcp"] as const,
    ALLOWED_MODEL_IDS: {
      openai: ["gpt-5", "gpt-5-mini", "gpt-4.1", "gpt-4o"],
      anthropic: ["claude-sonnet-4-6"],
      gemini: ["gemini-3.5-flash"],
    },
  };
});

vi.mock("node:fs", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("node:fs");
  return { ...actual, existsSync: existsSyncMock, readdirSync: readdirSyncMock };
});

const TEST_TOKEN = "test-token-32chars-XYZXYZXYZXYZ";
const RUN_TOKEN = "raw-run-token-5563";
const dirent = (name: string) => ({ name, isDirectory: () => true });

let POST: (req: Request) => Promise<Response>;

beforeEach(async () => {
  vi.clearAllMocks();
  process.env.CINATRA_BRIDGE_TOKEN = TEST_TOKEN;
  process.env.BETTER_AUTH_SECRET = "test-better-auth-secret-for-5563";
  existsSyncMock.mockReturnValue(false);
  readdirSyncMock.mockReturnValue([]);
  resolveDeclaredSkillEdgeForExtensionDirMock.mockResolvedValue(null);
  resolveDeclaredSkillEdgeForExtensionPackageMock.mockResolvedValue(null);
  readAgentRunByIdMock.mockResolvedValue(null);
  readAgentRunByTokenHashMock.mockResolvedValue(null);
  readAgentTemplateByIdMock.mockResolvedValue(null);
  const mod = await import("../route");
  POST = mod.POST;
});

function existOnly(paths: string[]) {
  const set = new Set(paths);
  existsSyncMock.mockImplementation((p: string) => set.has(p));
}

/** Vendor dirs listed per root (the mount, the authoring tree under cwd). */
function vendorsIn(byRoot: Record<string, string[]>) {
  readdirSyncMock.mockImplementation((dir: string) => (byRoot[dir] ?? []).map(dirent));
}

/** A verified run whose template is the named agent package. */
function runOf(packageName: string) {
  const run = {
    id: "run-5563",
    orgId: "org-1",
    runBy: "user-1",
    oboCeiling: [{ tier: "organization", id: "org-1" }],
    sourceType: null,
    templateId: `tpl-${packageName}`,
    projectId: null,
  };
  readAgentRunByTokenHashMock.mockResolvedValue({ id: run.id, orgId: run.orgId, runBy: run.runBy });
  readAgentRunByIdMock.mockResolvedValue(run);
  readAgentTemplateByIdMock.mockImplementation(async (id: string) =>
    id === run.templateId ? { id, packageName } : null,
  );
}

const post = (body: Record<string, unknown>, headers: Record<string, string> = {}) =>
  POST(
    new Request("http://localhost:3000/api/llm-bridge", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-cinatra-bridge-token": TEST_TOKEN,
        ...headers,
      },
      body: JSON.stringify({ user: "u", system: "s", ...body }),
    }),
  );
const postAsRun = (body: Record<string, unknown>) =>
  post(body, { "x-cinatra-run-token": RUN_TOKEN });

const registered = () => registerExtensionSkillMock.mock.calls[0]?.[0];

const ORG = skillMd(MOUNT, "example-org", "x-agent", "skills", "x-agent");
const TWO = skillMd(MOUNT, "example-two", "x-agent", "skills", "x-agent");
const FIRST_PARTY = skillMd(MOUNT, "cinatra-ai", "x-agent", "skills", "x-agent");

describe("step skill by the agent's full package name (cinatra#5563)", () => {
  it("two vendors with the same slug each get their own skill", async () => {
    vendorsIn({ [MOUNT]: ["example-org", "example-two"] });
    existOnly([ORG, TWO]);

    runOf("@example-org/x-agent");
    expect((await postAsRun({ agent_id: "x-agent" })).status).toBe(200);
    expect(registered()).toEqual(
      expect.objectContaining({
        packageName: "@example-org/x-agent",
        skillId: "@example-org/x-agent:x-agent",
        skillMdPath: ORG,
      }),
    );

    registerExtensionSkillMock.mockClear();
    runOf("@example-two/x-agent");
    expect((await postAsRun({ agent_id: "x-agent" })).status).toBe(200);
    expect(registered()).toEqual(
      expect.objectContaining({
        packageName: "@example-two/x-agent",
        skillId: "@example-two/x-agent:x-agent",
        skillMdPath: TWO,
      }),
    );
  });

  it("a first-party agent of the same slug does not shadow the run's own agent", async () => {
    vendorsIn({ [MOUNT]: ["cinatra-ai", "example-two"] });
    existOnly([FIRST_PARTY, TWO]);
    runOf("@example-two/x-agent");

    expect((await postAsRun({ agent_id: "x-agent" })).status).toBe(200);
    expect(registered()?.packageName).toBe("@example-two/x-agent");
    expect(registered()?.skillMdPath).toBe(TWO);
  });

  it("never delivers another vendor's skill when the run's own agent ships none", async () => {
    vendorsIn({ [MOUNT]: ["example-two"] });
    existOnly([TWO]);
    runOf("@example-org/x-agent");

    expect((await postAsRun({ agent_id: "x-agent" })).status).toBe(200);
    expect(registerExtensionSkillMock).not.toHaveBeenCalled();
    expect(createLocalSkillShellToolMock).not.toHaveBeenCalled();
  });

  it("looks up the declared skill edge by the full package name", async () => {
    const provided = skillMd(MOUNT, "example-two", "x-skill", "skills", "x-guide");
    existOnly([provided]);
    resolveDeclaredSkillEdgeForExtensionPackageMock.mockImplementation(async (name: string) =>
      name === "@example-two/x-agent"
        ? {
            packageName: "@example-two/x-skill",
            slug: "x-guide",
            skillId: "@example-two/x-skill:x-guide",
            sourcePath: provided,
          }
        : null,
    );
    runOf("@example-two/x-agent");

    expect((await postAsRun({ agent_id: "x-agent" })).status).toBe(200);
    expect(resolveDeclaredSkillEdgeForExtensionDirMock).not.toHaveBeenCalled();
    expect(registered()).toEqual(
      expect.objectContaining({
        packageName: "@example-two/x-skill",
        skillId: "@example-two/x-skill:x-guide",
        skillMdPath: provided,
      }),
    );
  });

  it("one vendor's skill in the mount and in the authoring tree is one skill (mount taken)", async () => {
    const tree = path.join(process.cwd(), "extensions");
    const authored = skillMd(tree, "example-org", "x-agent", "skills", "x-agent");
    vendorsIn({ [MOUNT]: ["example-org"], [tree]: ["example-org"] });
    existOnly([ORG, authored]);

    // Without a run (bare slug only).
    expect((await post({ agent_id: "x-agent" })).status).toBe(200);
    expect(registered()?.packageName).toBe("@example-org/x-agent");
    expect(registered()?.skillMdPath).toBe(ORG);
  });
});
