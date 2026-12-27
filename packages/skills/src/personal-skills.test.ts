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
    listPersonalSkillsForCurrentUserAndAgentMock: vi.fn(async (): Promise<unknown[]> => []),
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
  getCustomSkillForAgent: vi.fn(async () => null),
  listCustomSkills: vi.fn(async () => []),
  listCustomSkillsForAgent: listPersonalSkillsForCurrentUserAndAgentMock,
}));

const { snapshot } = vi.hoisted(() => ({ snapshot: vi.fn() }));
const runSkillGuard = vi.hoisted(() => vi.fn());
vi.mock("@/lib/database", () => ({ postgresSchema: "test" }));
vi.mock("./skill-packages", () => ({
  runSkillGuard,
  PRIVATE_SKILL_CHANGED: "cinatra.private_skill_changed",
  readSkillsCatalogSnapshot: snapshot,
  resolveEffectiveSkillAccessPolicy: () => undefined,
  readSkillCoOwners: async () => [],
  buildPrivateSkillUnchangedGuard: (_schema: string, row: { id: string }) => ["private", row.id],
  buildSkillDeliverableGuard: () => "deliverable",
  buildSkillAbsentGuard: (_schema: string, id: string) => ["absent", id],
}));

vi.mock("./constants", () => ({
  LOCAL_USER_ID: "local-test-user",
}));

import { createOrUpdatePersonalSkillForAgent, createOrUpdateCustomSkillForAgent } from "./personal-skills";

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("createOrUpdatePersonalSkillForAgent — prompt delta semantics", () => {
  beforeEach(() => {
    vi.clearAllMocks();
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

  const base = "custom:custom-skills:autosave-4e47767a5cd8";
  const changed = "The skill changed while it was being written, so it was not changed.";
  const shared = "This skill can be read by other people, so it was not changed. Leave out existingSkillId to save a new skill.";
  const missing = "This skill was deleted while it was being written, so nothing was saved.";
  const skill = (id: string, level = "personal", state = "active") => ({
    state,
    id, level, ownerUserId: "user-1", agentId: "agent-x", isCustomSkill: true, content: `delta for ${id}`,
  });
  const original = skill("A");
  const publicSkill = skill("A", "workspace");
  it.each([
    ["tool creates without an id", undefined, [], 0, undefined, "plain"],
    ["tool refuses missing", "A", [], 0, missing, "error"],
    ["tool creates with empty id", "", [], 0, undefined, "plain"],
    ["tool refuses shared", "A", [publicSkill], 0, shared, "error"],
    ["tool refuses changed before writing", "A", [{ ...original, refused: true }], 0, changed, "error"],
    ["tool refuses shared at write time", "A", [{ ...original, sharedDuringWrite: true }], 1, shared, "error"],
    ["tool updates private", "A", [original], 0, "A", "private"],
    ["tool stops on change", "A", [original], 1, changed, "error"],
    ["auto creates without an id", undefined, [original], 0, undefined, "new"],
    ["auto updates private", "A", [original, skill(base)], 0, "A", "private"],
    ["auto skips a private-looking row refused by the guard", "A", [{ ...original, refused: true }], 0, base, "absent"],
    ["auto avoids shared", "A", [publicSkill, skill("unrelated")], 0, base, "absent"],
    ["auto replaces missing", "A", [], 0, base, "absent"],
    ["auto amends fallback", "A", [publicSkill, skill(base)], 0, base, "private"],
    ["auto avoids archived named skill", "A", [skill("A", "personal", "archived")], 0, base, "absent"],
    ["auto skips archived fallback", "A", [skill(base, "personal", "archived")], 0, base + "-2", "absent"],
    ["auto skips draft fallback", "A", [skill(base, "personal", "draft")], 0, base + "-2", "absent"],
    ["auto skips shared fallback", "A", [skill(base, "team")], 0, base + "-2", "absent"],
    ["auto skips other owners and agents", "A", [
      { ...skill(base), ownerUserId: "other" }, { ...skill(base + "-2"), agentId: "other" }, skill(base + "-3"),
    ], 0, base + "-3", "private"],
    ["auto rechecks after refusal", "A", [original], 1, base, "absent"],
    ["auto third attempt creates a new one", "A", [skill(base)], 2, undefined, "new"],
  ] as const)("%s", async (label, existingSkillId, rows, refusals, expected, guard) => {
    runSkillGuard.mockImplementation(async ([kind, id, deliverable]: string[]) => {
      const row = rows.find(entry => entry.id === id);
      if (kind === "private" && row && row.level !== "personal") throw new Error("cinatra.private_skill_changed_shared");
      if (kind === "absent" ? !!row : !row || "refused" in row ||
          (deliverable && row.state !== "active")) {
        throw new Error("cinatra.private_skill_changed");
      }
    });
    snapshot.mockResolvedValue({ skills: rows, skillPackages: [] });
    listPersonalSkillsForCurrentUserAndAgentMock.mockResolvedValue([...rows]);
    if (refusals) {
      listPersonalSkillsForCurrentUserAndAgentMock.mockResolvedValueOnce([...rows]).mockResolvedValue([]);
    }
    for (let i = 0; i < refusals; i++) {
      upsertCustomSkillMock.mockRejectedValueOnce(new Error(
        rows.some(row => "sharedDuringWrite" in row) ? "cinatra.private_skill_changed_shared" : "cinatra.private_skill_changed",
      ));
    }
    const save = createOrUpdateCustomSkillForAgent({
      agentId: "agent-x", userId: "user-1", existingSkillId, skillName: "Test",
      automaticSave: label.startsWith("auto") || undefined,
      promptEntries: [{ id: "p", kind: "initial", prompt: "Write less", savedAt: "today" }],
    });
    if (guard === "error") {
      await expect(save).rejects.toEqual(new Error(expected));
      expect(runResolvedDeterministicLlmTaskMock).toHaveBeenCalledTimes(refusals);
      expect(upsertCustomSkillMock).toHaveBeenCalledTimes(refusals);
      return;
    }
    await save;
    expect(getAssignedSkillIdsForAgentMock).toHaveBeenCalledWith("agent-x", undefined, undefined, { snapshot: true });
    expect(listInstalledSkillsMock).toHaveBeenCalledWith({ snapshot: true });
    expect(upsertCustomSkillMock).toHaveBeenCalledTimes(refusals + 1);
    const write = upsertCustomSkillMock.mock.calls.at(-1)![0];
    expect(write.skillId).toBe(expected);
    if (guard === "plain") {
      expect(write.guardWrite).toBeUndefined();
      return;
    }
    expect(write.ownerOnly).toBe(guard !== "private");
    const guards: unknown[] = guard === "new" ? [] : [guard, expected];
    if (guard === "private" && label.startsWith("auto")) guards.push("deliverable");
    const statements = await (write.guardWrite as () => Promise<unknown>)();
    expect(statements).toEqual(guards);
    if (guard !== "new") expect(statements).toBe(runSkillGuard.mock.calls.at(-1)?.[0]);
    const task = runResolvedDeterministicLlmTaskMock.mock.calls.at(-1) as unknown as [{ user: string }];
    if (guard === "private") expect(task[0].user).toContain(`delta for ${expected}`);
    else expect(task[0].user).not.toContain("delta for ");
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
