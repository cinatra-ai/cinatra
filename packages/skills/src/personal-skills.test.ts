/**
 * Contract tests for personal skill generation and based_on frontmatter.
 *
 * The createOrUpdatePersonalSkillForAgent system prompt must instruct
 * delta-only output AND explicitly forbid reproducing base skill content.
 * The prompt must not ask to merge base skills into one coherent personal
 * skill because that permits copying instead of producing targeted changes.
 *
 * After createOrUpdatePersonalSkillForAgent persists the skill, the saved
 * content must include a `based_on:` block with double-quoted base skill IDs.
 *
 * The prompt assertions go beyond just /delta/i — also assert
 * "do not reproduce / never reproduce", "additions", "amendments".
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

// ---------------------------------------------------------------------------
// Mocks — registered BEFORE the module-under-test is imported
// ---------------------------------------------------------------------------

const {
  runResolvedDeterministicLlmTaskMock,
  resolveConfiguredLlmRuntimeMock,
  parseStructuredJsonMock,
  upsertCustomSkillMock,
  listCustomSkillsForAgentMock,
  readSkillsCatalogSnapshotMock,
  readSkillCoOwnersMock,
  listInstalledSkillsMock,
  getInstalledSkillByIdMock,
  readAgentsForSkillMatchingMock,
  getAssignedSkillIdsForAgentMock,
  listPersonalSkillsForCurrentUserAndAgentMock,
} = vi.hoisted(() => {
  const defaultSkillContent = JSON.stringify({
    name: "X",
    description: "y",
    content: "---\ndisplay_name: X\n---\nbody",
  });
  return {
    runResolvedDeterministicLlmTaskMock: vi.fn(async () => ({
      text: defaultSkillContent,
      rawBody: null,
    })),
    // Return type widened to the full resolver contract (openai | anthropic |
    // gemini | null) so cinatra#1850 tests can drive the Anthropic-only and
    // no-provider branches via mockResolvedValue/mockImplementation.
    resolveConfiguredLlmRuntimeMock: vi.fn(
      async (
        _input?: { preferredProviders?: string[] },
      ): Promise<
        | { provider: "openai"; connection: { apiKey: string } }
        | { provider: "anthropic" }
        | { provider: "gemini" }
        | null
      > => ({
        provider: "openai" as const,
        connection: { apiKey: "sk-test" },
      }),
    ),
    parseStructuredJsonMock: vi.fn(<T>(value: string) => JSON.parse(value) as T),
    readSkillCoOwnersMock: vi.fn(async (_id: string): Promise<{ userId: string }[]> => []),
    readSkillsCatalogSnapshotMock: vi.fn(async (): Promise<{ skills: unknown[]; skillPackages: unknown[] }> =>
      ({ skills: [], skillPackages: [] }),
    ),
    listCustomSkillsForAgentMock: vi.fn(
      async (_input: { ownerUserId: string; agentId: string }): Promise<unknown[]> => [],
    ),
    upsertCustomSkillMock: vi.fn(async (args: { content: string; [k: string]: unknown }) => ({
      id: "persisted-1",
      name: args.name ?? "Test",
      slug: "test",
      description: args.description ?? "desc",
      content: args.content ?? "",
      packageId: "pkg-1",
      packageName: "Custom Skills",
      packageSlug: "custom",
      usedBy: [],
      isCustomSkill: true,
      level: "personal" as const,
    })),
    listInstalledSkillsMock: vi.fn(async () => [
      {
        id: "@cinatra-ai/asset-blog:generate-blog-ideas",
        name: "Generate",
        description: "x",
        content: "base content",
        packageId: "pkg-1",
        packageName: "Blog",
        packageSlug: "blog",
        slug: "generate-blog-ideas",
        usedBy: [],
      },
    ]),
    getInstalledSkillByIdMock: vi.fn(async () => null),
    readAgentsForSkillMatchingMock: vi.fn(async () => [
      {
        id: "agent-x",
        identifier: "agent-x",
        humanReadableName: "Agent X",
        description: "An agent",
        content: "# Agent X",
        frontmatterRaw: undefined,
      },
    ]),
    getAssignedSkillIdsForAgentMock: vi.fn(async () => [
      "@cinatra-ai/asset-blog:generate-blog-ideas",
    ]),
    listPersonalSkillsForCurrentUserAndAgentMock: vi.fn(async () => []),
  };
});

vi.mock("server-only", () => ({}));

vi.mock("@cinatra-ai/llm", () => ({
  runResolvedDeterministicLlmTask: runResolvedDeterministicLlmTaskMock,
  resolveConfiguredLlmRuntime: resolveConfiguredLlmRuntimeMock,
  parseStructuredJson: parseStructuredJsonMock,
}));

vi.mock("@/lib/agents-store", () => ({
  readAgentsForSkillMatching: readAgentsForSkillMatchingMock,
  getAssignedSkillIdsForAgent: getAssignedSkillIdsForAgentMock,
}));

vi.mock("./skills-registry", () => ({
  listInstalledSkills: listInstalledSkillsMock,
  getInstalledSkillById: getInstalledSkillByIdMock,
}));

vi.mock("./skills-store", () => ({
  upsertCustomSkill: upsertCustomSkillMock,
  listCustomSkills: vi.fn(async () => []),
  getAgentOwnership: vi.fn(),
  resolveCustomSkillOwner: vi.fn(() => ({ ownerType: "user", ownerId: "user-1" })),
  resolveEffectiveSkillAccessPolicy: () => undefined,
  listCustomSkillsForAgent: listCustomSkillsForAgentMock,
}));

vi.mock("./skill-packages", () => ({
  PRIVATE_SKILL_CHANGED: "cinatra.private_skill_changed",
  readSkillsCatalogSnapshot: readSkillsCatalogSnapshotMock,
  resolveEffectiveSkillAccessPolicy: () => undefined,
  readSkillCoOwners: readSkillCoOwnersMock,
}));

vi.mock("./constants", () => ({
  LOCAL_USER_ID: "local-test-user",
}));

import { createOrUpdatePersonalSkillForAgent, createOrUpdateCustomSkillForAgent, getCustomSkillForCurrentUserAndAgent } from "./personal-skills";

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("createOrUpdatePersonalSkillForAgent — prompt delta semantics", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listCustomSkillsForAgentMock.mockReset();
    readSkillsCatalogSnapshotMock.mockReset();
    readSkillCoOwnersMock.mockReset();
    // Restore defaults after clearAllMocks resets implementations
    runResolvedDeterministicLlmTaskMock.mockResolvedValue({
      text: JSON.stringify({
        name: "X",
        description: "y",
        content: "---\ndisplay_name: X\n---\nbody",
      }),
      rawBody: null,
    });
    resolveConfiguredLlmRuntimeMock.mockResolvedValue({
      provider: "openai" as const,
      connection: { apiKey: "sk-test" },
    });
    parseStructuredJsonMock.mockImplementation(<T>(value: string) => JSON.parse(value) as T);
    upsertCustomSkillMock.mockResolvedValue({
      id: "persisted-1",
      name: "Test",
      slug: "test",
      description: "desc",
      content: "---\ndisplay_name: Test\n---\nbody",
      packageId: "pkg-1",
      packageName: "Custom Skills",
      packageSlug: "custom",
      usedBy: [],
      isCustomSkill: true,
      level: "personal" as const,
    });
    readAgentsForSkillMatchingMock.mockResolvedValue([
      {
        id: "agent-x",
        identifier: "agent-x",
        humanReadableName: "Agent X",
        description: "An agent",
        content: "# Agent X",
        frontmatterRaw: undefined,
      },
    ]);
    getAssignedSkillIdsForAgentMock.mockResolvedValue([
      "@cinatra-ai/asset-blog:generate-blog-ideas",
    ]);
    listInstalledSkillsMock.mockResolvedValue([
      {
        id: "@cinatra-ai/asset-blog:generate-blog-ideas",
        name: "Generate",
        description: "x",
        content: "base content",
        packageId: "pkg-1",
        packageName: "Blog",
        packageSlug: "blog",
        slug: "generate-blog-ideas",
        usedBy: [],
      },
    ]);
    listPersonalSkillsForCurrentUserAndAgentMock.mockResolvedValue([]);
  });

  const agentId = "agent-x";
  const packageId = "@test/agent-x";
  const saved = (id: string, day: string, key = agentId, ownerUserId = "user-1") => ({
    id, ownerUserId, agentId: key, isCustomSkill: true, level: "personal", updatedAt: `2026-01-${day}T00:00:00Z`,
  });

  it.each([
    ["shared and newer private", [saved("A", "01"), saved("B", "02")], ["A"], "B"],
    ["shared only", [saved("A", "01")], ["A"], "A"],
    ["private only", [saved("A", "01")], [], "A"],
    ["two private", [saved("A", "01"), saved("B", "02")], [], "B"],
    ["another owner", [saved("A", "01", agentId, "user-2")], [], null],
    ["shared slug and newer private package", [saved("A", "01"), saved("B", "02", packageId)], ["A"], "B"],
    ["newer shared beside private", [saved("A", "02"), saved("B", "01")], ["A"], "B"],
    ["newer private slug", [saved("A", "02"), saved("B", "01", packageId)], [], "A"],
    ["private tie", [saved("B", "01"), saved("A", "01")], [], "A"],
    ["shared by lowest id", [saved("B", "02"), saved("A", "01")], ["A", "B"], "A"],
    ["shared slug first", [saved("A", "02", packageId), saved("B", "01")], ["A", "B"], "B"],
  ] as const)("run reads %s", async (_case, skills, coOwned, expected) => {
    const agent = {
      id: agentId, packageId, identifier: agentId, humanReadableName: "Agent X",
      description: "An agent", content: "# Agent X", frontmatterRaw: undefined,
    };
    readAgentsForSkillMatchingMock.mockResolvedValue([agent]);
    readSkillsCatalogSnapshotMock.mockResolvedValue({ skills: [...skills], skillPackages: [] });
    readSkillCoOwnersMock.mockImplementation(async (id) =>
      coOwned.some((key) => key === id) ? [{ userId: "user-2" }] : [],
    );
    const skill = await getCustomSkillForCurrentUserAndAgent(agentId, "user-1");
    expect(skill?.id ?? null).toBe(expected);
  });

  const missing = "This skill was deleted while it was being written, so nothing was saved.";
  const shared = "This skill can be read by other people, so it was not changed. Leave out existingSkillId to save a new skill.";

  it.each([
    ["automatic", "none", false, "new"],
    ["automatic", "none", true, "B"],
    ["automatic", "changed twice", true, "new"],
    ["automatic with private page", "private", true, "page"],
    ["automatic with shared page", "private", true, "B"],
    ["automatic", "private", false, "A"],
    ["automatic", "private", true, "B"],
    ["automatic", "shared", false, "new"],
    ["automatic", "shared", true, "B"],
    ["automatic", "deleted before", false, "new"],
    ["automatic", "deleted before", true, "B"],
    ["automatic", "deleted during", false, "new"],
    ["automatic", "deleted during", true, "B"],
    ["explicit", "none", true, "new"],
    ["explicit", "private", true, "A"],
    ["explicit", "shared", true, shared],
    ["explicit", "deleted before", true, missing],
    ["explicit", "another owner", true, missing],
    ["explicit", "deleted during", true, missing],
  ] as const)("%s save, named skill %s, B present %s", async (mode, named, hasB, expected) => {
    const updatePageSkill = mode === "automatic with private page" || mode === "automatic with shared page";
    const agentId = updatePageSkill ? "@test/agent-x" : "agent-x";
    const skill = (id: string, day: string, ownerUserId = "user-1") => ({
      id, ownerUserId, agentId, level: "personal",
      name: id, description: "Original", content: "Existing rule",
      updatedAt: `2026-01-${day}T00:00:00Z`,
    });
    const skills: ReturnType<typeof skill>[] = [];
    if (named !== "none" && named !== "deleted before") {
      skills.push(skill("A", "02", named === "another owner" ? "user-2" : "user-1"));
    }
    if (hasB) skills.push(skill("B", named === "private" ? "03" : "01"));
    if (updatePageSkill) {
      const agent = {
        id: "agent-x", packageId: agentId, identifier: "agent-x", humanReadableName: "Agent X",
        description: "An agent", content: "# Agent X", frontmatterRaw: undefined,
      };
      readAgentsForSkillMatchingMock.mockResolvedValue([agent]);
      skills.push({ ...skill("page", "01"), agentId: agent.id });
    }
    listCustomSkillsForAgentMock.mockImplementation(async ({ ownerUserId, agentId }) =>
      skills.filter((entry) => entry.ownerUserId === ownerUserId && entry.agentId === agentId),
    );
    readSkillCoOwnersMock.mockImplementation(async (id) =>
      (named === "shared" && id === "A") || (mode === "automatic with shared page" && id === "page")
        ? [{ userId: "user-2" }] : [],
    );

    const deletedDuring = named === "deleted during";
    const refusals = named === "changed twice" ? 2 : deletedDuring ? 1 : 0;
    for (let i = 0; i < refusals; i++) {
      runResolvedDeterministicLlmTaskMock.mockImplementationOnce(async () => {
        if (deletedDuring) skills.shift();
        else skills[0] = skill("A", i === 0 ? "03" : "04");
        return { text: JSON.stringify({ content: "---\ndisplay_name: Test\n---\nUpdated rule" }), rawBody: null };
      });
      upsertCustomSkillMock.mockRejectedValueOnce(new Error("cinatra.private_skill_changed"));
    }

    const save = createOrUpdateCustomSkillForAgent({
      agentId,
      userId: "user-1",
      existingSkillId: named === "none" ? undefined : "A",
      automaticSave: mode !== "explicit",
      updatePageSkill,
      skillName: "Test",
      promptEntries: [{ id: "p1", kind: "initial", prompt: "be more concise", savedAt: new Date().toISOString() }],
    });
    if (expected === missing || expected === shared) {
      await expect(save).rejects.toHaveProperty("message", expected);
      expect(runResolvedDeterministicLlmTaskMock).toHaveBeenCalledTimes(refusals);
      expect(upsertCustomSkillMock).toHaveBeenCalledTimes(refusals);
      expect(upsertCustomSkillMock.mock.settledResults.some((result) => result.type === "fulfilled")).toBe(false);
    } else {
      await save;
      expect(upsertCustomSkillMock).toHaveBeenCalledTimes(refusals + 1);
      const [write] = upsertCustomSkillMock.mock.calls[refusals];
      expect(write.skillId).toBe(expected === "new" ? undefined : expected);
      if (expected === "new" && mode !== "explicit") expect(write.ownerOnly).toBe(true);
      expect(write.agentId).toBe(expected === "page" ? "agent-x" : agentId);
    }
    if (updatePageSkill) {
      expect(listCustomSkillsForAgentMock).toHaveBeenCalledWith({ ownerUserId: "user-1", agentId: "agent-x" });
    }
    if (refusals === 2) {
      expect(listCustomSkillsForAgentMock).toHaveBeenCalledTimes(2);
      expect(runResolvedDeterministicLlmTaskMock).toHaveBeenCalledTimes(3);
    }
    for (const [write] of upsertCustomSkillMock.mock.calls.slice(0, refusals)) {
      expect(write.skillId).toBe("A");
    }
  });

  it("emits a system prompt that instructs delta-only output and forbids reproducing base content", async () => {
    // The prompt must require targeted changes, not copied or merged base content.

    await createOrUpdatePersonalSkillForAgent({
      agentId: "agent-x",
      promptEntries: [{ id: "p1", kind: "initial", prompt: "be more concise", savedAt: new Date().toISOString() }],
      skillName: "Test",
    });

    expect(runResolvedDeterministicLlmTaskMock.mock.calls.length).toBeGreaterThanOrEqual(1);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const call: any = (runResolvedDeterministicLlmTaskMock.mock.calls as any[][])[0]?.[0];

    // Core assertion — prompt must use delta terminology
    expect(call.system).toMatch(/delta/i);

    // Prompt must forbid reproducing base content
    expect(call.system).toMatch(/do not reproduce|never reproduce|not reproduce/i);

    // Prompt must use "additions" for new instructions
    expect(call.system).toMatch(/additions/i);

    // Prompt must use "amendments" for changes
    expect(call.system).toMatch(/amendments/i);

    // The old copy-prone phrase must be gone
    expect(call.system).not.toMatch(/merge.*coherent/i);
  });

  // cinatra#3745: the run-completion autosave calls this generation with a
  // run's prompts and no run request frame, so the llm package's run-frame
  // default does not reach it. The generation itself brings the empty ceiling.
  it("offers the model no tool: the generation call carries the explicit empty ceiling", async () => {
    await createOrUpdatePersonalSkillForAgent({
      agentId: "agent-x",
      promptEntries: [{ id: "p1", kind: "initial", prompt: "be more concise", savedAt: new Date().toISOString() }],
      skillName: "Test",
    });

    expect(runResolvedDeterministicLlmTaskMock.mock.calls.length).toBeGreaterThanOrEqual(1);
    for (const args of runResolvedDeterministicLlmTaskMock.mock.calls as unknown as Array<[Record<string, unknown>]>) {
      expect(args[0].stepToolPolicy).toEqual({ kind: "declared", tools: [] });
    }
  });
});

describe("createOrUpdatePersonalSkillForAgent — based_on frontmatter injection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Restore defaults
    runResolvedDeterministicLlmTaskMock.mockResolvedValue({
      text: JSON.stringify({
        name: "X",
        description: "y",
        content: "---\ndisplay_name: X\n---\nbody",
      }),
      rawBody: null,
    });
    resolveConfiguredLlmRuntimeMock.mockResolvedValue({
      provider: "openai" as const,
      connection: { apiKey: "sk-test" },
    });
    parseStructuredJsonMock.mockImplementation(<T>(value: string) => JSON.parse(value) as T);
    upsertCustomSkillMock.mockResolvedValue({
      id: "persisted-1",
      name: "X",
      slug: "x",
      description: "y",
      content: "---\ndisplay_name: X\n---\nbody",
      packageId: "pkg-1",
      packageName: "Custom Skills",
      packageSlug: "custom",
      usedBy: [],
      isCustomSkill: true,
      level: "personal" as const,
    });
    readAgentsForSkillMatchingMock.mockResolvedValue([
      {
        id: "agent-x",
        identifier: "agent-x",
        humanReadableName: "Agent X",
        description: "An agent",
        content: "# Agent X",
        frontmatterRaw: undefined,
      },
    ]);
    getAssignedSkillIdsForAgentMock.mockResolvedValue([
      "@cinatra-ai/asset-blog:generate-blog-ideas",
      "@cinatra-ai/email-outreach-agent:campaign-email-outreach",
    ]);
    listInstalledSkillsMock.mockResolvedValue([
      {
        id: "@cinatra-ai/asset-blog:generate-blog-ideas",
        name: "Blog Ideas",
        description: "x",
        content: "base content",
        packageId: "pkg-1",
        packageName: "Blog",
        packageSlug: "blog",
        slug: "generate-blog-ideas",
        usedBy: [],
      },
      {
        id: "@cinatra-ai/email-outreach-agent:campaign-email-outreach",
        name: "Email Outreach",
        description: "y",
        content: "email content",
        packageId: "pkg-2",
        packageName: "Email",
        packageSlug: "email",
        slug: "campaign-email-outreach",
        usedBy: [],
      },
    ]);
    listPersonalSkillsForCurrentUserAndAgentMock.mockResolvedValue([]);
  });

  it("injects based_on: with quoted base skill IDs into the persisted content", async () => {
    // Persisted personal skills must record the base skills they derive from.

    await createOrUpdatePersonalSkillForAgent({
      agentId: "agent-x",
      promptEntries: [{ id: "p1", kind: "initial", prompt: "be more concise", savedAt: new Date().toISOString() }],
      skillName: "Test",
    });

    expect(upsertCustomSkillMock.mock.calls.length).toBeGreaterThanOrEqual(1);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const upsertArgs = (upsertCustomSkillMock.mock.calls as any[][])[0]?.[0] as { content: string };

    // based_on: block with first skill ID (matches the installed-skill fixtures above)
    expect(upsertArgs.content).toMatch(
      /based_on:\n\s+-\s+"@cinatra-ai\/asset-blog:generate-blog-ideas"/,
    );

    // based_on: block with second skill ID
    expect(upsertArgs.content).toMatch(
      /based_on:\n[\s\S]+-\s+"@cinatra-ai\/email-outreach-agent:campaign-email-outreach"/,
    );
  });
});

// ---------------------------------------------------------------------------
// cinatra#1850 — the auditor skill-persist path must resolve a runtime that can
// include Anthropic on an Anthropic-only install. createOrUpdateCustomSkillForAgent
// is the shared chokepoint (auditor drawer action, background skill-autosave job,
// MCP skills_personal_skill_create_or_update primitive). It MUST opt into the
// Anthropic last-resort fallback so the persist succeeds instead of silently
// throwing "No LLM provider configured for personal skill generation."
// ---------------------------------------------------------------------------
// cinatra#2093 (epic #2086 S6) RETIRED the `allowAnthropicFallback` opt-in this
// block was written for. It existed ONLY because Anthropic was architecturally
// barred from the global default, so an Anthropic-only install needed a
// per-purpose escape hatch to reach it. With Anthropic `defaultCapable`, an
// Anthropic-only install resolves Anthropic because it IS the stored default —
// so the OUTCOME these tests protect (a personal skill persists on an
// Anthropic-only install) is asserted through the plain, unflagged call.
describe("createOrUpdateCustomSkillForAgent — Anthropic-only persist (cinatra#1850, un-flagged by #2093)", () => {
  const promptEntries = [
    { id: "p1", kind: "initial" as const, prompt: "be more concise", savedAt: new Date().toISOString() },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    runResolvedDeterministicLlmTaskMock.mockResolvedValue({
      text: JSON.stringify({
        name: "X",
        description: "y",
        content: "---\ndisplay_name: X\n---\nbody",
      }),
      rawBody: null,
    });
    parseStructuredJsonMock.mockImplementation(<T>(value: string) => JSON.parse(value) as T);
    upsertCustomSkillMock.mockResolvedValue({
      id: "persisted-1",
      name: "Test",
      slug: "test",
      description: "desc",
      content: "---\ndisplay_name: Test\n---\nbody",
      packageId: "pkg-1",
      packageName: "Custom Skills",
      packageSlug: "custom",
      usedBy: [],
      isCustomSkill: true,
      level: "personal" as const,
    });
    readAgentsForSkillMatchingMock.mockResolvedValue([
      {
        id: "agent-x",
        identifier: "agent-x",
        humanReadableName: "Agent X",
        description: "An agent",
        content: "# Agent X",
        frontmatterRaw: undefined,
      },
    ]);
    getAssignedSkillIdsForAgentMock.mockResolvedValue([
      "@cinatra-ai/asset-blog:generate-blog-ideas",
    ]);
    listInstalledSkillsMock.mockResolvedValue([
      {
        id: "@cinatra-ai/asset-blog:generate-blog-ideas",
        name: "Generate",
        description: "x",
        content: "base content",
        packageId: "pkg-1",
        packageName: "Blog",
        packageSlug: "blog",
        slug: "generate-blog-ideas",
        usedBy: [],
      },
    ]);
    listPersonalSkillsForCurrentUserAndAgentMock.mockResolvedValue([]);
  });

  it("resolves the runtime with NO per-purpose flag (exact-default purpose policy)", async () => {
    resolveConfiguredLlmRuntimeMock.mockResolvedValue({
      provider: "openai" as const,
      connection: { apiKey: "sk-test" },
    });

    await createOrUpdateCustomSkillForAgent({
      agentId: "agent-x",
      promptEntries,
      skillName: "Test",
      userId: "u-1",
    });

    // The decisive assertion: NO argument at all. A flag here would mean this
    // purpose could silently run on a provider the operator did not choose.
    expect(resolveConfiguredLlmRuntimeMock).toHaveBeenCalledWith();
  });

  it("persists a personal skill on an Anthropic-only install (Anthropic IS the stored default)", async () => {
    // Mirror the POST-S6 resolver: on an Anthropic-only stack the plain
    // implicit-global call returns the Anthropic runtime, because Anthropic is
    // the stored `llm_default_provider` and is `defaultCapable`. No flag, no
    // special case — and the upsert still succeeds (drawer preview non-null).
    resolveConfiguredLlmRuntimeMock.mockResolvedValue({ provider: "anthropic" as const });

    const persisted = await createOrUpdateCustomSkillForAgent({
      agentId: "agent-x",
      promptEntries,
      skillName: "Test",
      userId: "u-1",
    });

    expect(persisted.id).toBe("persisted-1");
    expect(runResolvedDeterministicLlmTaskMock).toHaveBeenCalled();
    // The Anthropic runtime is what gets threaded into the deterministic task.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const taskArg: any = (runResolvedDeterministicLlmTaskMock.mock.calls as any[][])[0]?.[0];
    expect(taskArg.runtime).toEqual({ provider: "anthropic" });
  });

  it("still throws the explicit no-provider error when NOTHING is configured", async () => {
    resolveConfiguredLlmRuntimeMock.mockResolvedValue(null);

    await expect(
      createOrUpdateCustomSkillForAgent({
        agentId: "agent-x",
        promptEntries,
        skillName: "Test",
        userId: "u-1",
      }),
    ).rejects.toThrow(/No LLM provider configured for personal skill generation/);
  });
});
