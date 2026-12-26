/**
 * Contract tests for the chat-shaped distillation entry (cinatra#1367):
 * createOrUpdateChatCaptureSkill.
 *
 * Unlike the run-autosave entry (createOrUpdateCustomSkillForAgent), this
 * entry must have NO installed-agent requirement and NO matched-skills
 * requirement. It saves to the first private or unused chat skill id.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

type ChatRow = {
  id: string;
  ownerUserId: string;
  packageId: string;
  name: string;
  description: string;
  content: string;
  level: string;
  scope?: string;
  updatedAt?: string;
  accessPolicy?: { runListVisibility: string[] };
};

type ChatWrite = {
  skillId: string;
  name: string;
  description: string;
  content: string;
  ownerOnly?: boolean;
  guardWrite?: () => Promise<Array<{ values?: unknown[] }>>;
};

const {
  runResolvedDeterministicLlmTaskMock,
  resolveConfiguredLlmRuntimeMock,
  upsertSkillMock,
  runSkillGuardMock,
  readSnapshotMock,
} = vi.hoisted(() => {
  const defaultResponse = JSON.stringify({
    description: "Durable chat preferences",
    content: "---\ndisplay_name: Chat capture\n---\n## Preferences\n- Always answer in German.",
  });
  return {
    runResolvedDeterministicLlmTaskMock: vi.fn(async (_input?: unknown) => ({
      text: defaultResponse,
      rawBody: null,
    })),
    resolveConfiguredLlmRuntimeMock: vi.fn(async () => ({
      provider: "openai" as const,
      connection: { apiKey: "sk-test" },
    })),
    upsertSkillMock: vi.fn<(input: ChatWrite) => Promise<ChatRow>>(),
    runSkillGuardMock: vi.fn(async () => undefined),
    readSnapshotMock: vi.fn(async () => ({ skills: row ? [{ ...row }, ...additional] : additional, skillPackages: packages })),
  };
});

vi.mock("@/lib/database", () => ({ postgresSchema: "test" }));
vi.mock("@/lib/database-metadata", () => ({ SKILL_CATALOG_MOVED: "cinatra.skill_catalog_moved" }));
vi.mock("./skill-packages", async (orig) => ({
  ...(await orig<typeof import("./skill-packages")>()),
  readSkillsCatalogSnapshot: readSnapshotMock,
  runSkillGuard: runSkillGuardMock,
  readSkillCoOwners: async () => coOwners,
}));
vi.mock("server-only", () => ({}));
vi.mock("@cinatra-ai/llm", () => ({
  runResolvedDeterministicLlmTask: runResolvedDeterministicLlmTaskMock,
  resolveConfiguredLlmRuntime: resolveConfiguredLlmRuntimeMock,
  parseStructuredJson: <T>(value: string) => JSON.parse(value) as T,
}));
vi.mock("@/lib/agents-store", () => ({
  readAgentsForSkillMatching: vi.fn(async () => []),
  getAssignedSkillIdsForAgent: vi.fn(async () => []),
}));
vi.mock("./skills-registry", () => ({
  listInstalledSkills: vi.fn(async () => []),
  getInstalledSkillById: vi.fn(async () => null),
}));
vi.mock("./skills-store", () => ({
  upsertSkill: upsertSkillMock,
  listCustomSkills: async (owner?: string) => row && row.ownerUserId === owner ? [{ ...row }] : [],
  upsertCustomSkill: vi.fn(),
  getCustomSkillForAgent: vi.fn(async () => null),
  listCustomSkillsForAgent: vi.fn(async () => []),
  resolveCustomSkillOwner: vi.fn(),
  getAgentOwnership: vi.fn(),
}));
vi.mock("./constants", () => ({
  LOCAL_USER_ID: "local-test-user",
}));

import { buildChatCaptureSkillId, createOrUpdateChatCaptureSkill } from "./personal-skills";

const PROVENANCE = { threadId: "thread-1", turnId: "legacy:8:thread-1:m3" };

const original: ChatRow = {
  id: buildChatCaptureSkillId("user-1"),
  ownerUserId: "user-1",
  packageId: "custom:personal-skills",
  name: "My chat rules",
  description: "Original description",
  content: "## Preferences\n- Existing rule.",
  level: "personal",
};
const sharedPackage = { id: original.packageId, accessPolicy: { runListVisibility: ["workspace"] } };
let row: ChatRow | undefined;
let additional: ChatRow[];
let packages: typeof sharedPackage[];
let coOwners: Array<{ userId: string }>;

function save() {
  return createOrUpdateChatCaptureSkill({
    ownerUserId: "user-1",
    instruction: "Always answer in German.",
    provenance: PROVENANCE,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  runResolvedDeterministicLlmTaskMock.mockResolvedValue({
    text: JSON.stringify({
      description: "Durable chat preferences",
      content: "---\ndisplay_name: Chat capture\n---\n## Preferences\n- Always answer in German.",
    }),
    rawBody: null,
  });
  resolveConfiguredLlmRuntimeMock.mockResolvedValue({
    provider: "openai" as const,
    connection: { apiKey: "sk-test" },
  });
  row = undefined;
  additional = [];
  packages = [];
  coOwners = [];
  upsertSkillMock.mockImplementation(async (input) => {
    const current = input.skillId === original.id ? row : additional.find((skill) => skill.id === input.skillId);
    const guard = await input.guardWrite?.();
    if (guard) {
      const values = guard.at(-1)?.values ?? [];
      expect(values[0]).toBe(input.skillId);
      const changed = values.length === 1
        ? !!current
        : !current || current.name !== values[3] || current.content !== values[4] || current.description !== values[5] ||
          current.accessPolicy?.runListVisibility.some((grant) => grant !== "owner");
      if (changed) throw new Error("cinatra.private_skill_changed");
    }
    const access = input.ownerOnly ? { accessPolicy: { runListVisibility: ["owner"] } } : {};
    const saved = {
      ...original, ...current, ...access,
      id: input.skillId,
      name: input.name,
      description: input.description,
      content: input.content,
    };
    if (input.skillId === original.id) row = saved;
    else additional = [...additional.filter((skill) => skill.id !== input.skillId), saved];
    return saved;
  });
});

describe("buildChatCaptureSkillId", () => {
  it("is deterministic per user and collision-safe across similar raw ids", () => {
    expect(buildChatCaptureSkillId("user-1")).toBe(buildChatCaptureSkillId("user-1"));
    // slugify-style collisions (case/punctuation) must NOT collide here.
    expect(buildChatCaptureSkillId("user_ABC")).not.toBe(buildChatCaptureSkillId("user-abc"));
    expect(buildChatCaptureSkillId("user-1")).toMatch(
      /^custom:personal-skills:chat-capture-[0-9a-f]{12}$/,
    );
  });
});

describe("createOrUpdateChatCaptureSkill", () => {
  it("creates the standalone skill with NO installed-agent and NO matched-skills requirement", async () => {
    packages = [sharedPackage];
    const result = await save();
    expect(row?.accessPolicy?.runListVisibility).toEqual(["owner"]);
    expect(result?.id).toBe(buildChatCaptureSkillId("user-1"));
    expect(runSkillGuardMock).toHaveBeenCalledBefore(runResolvedDeterministicLlmTaskMock);
    expect(upsertSkillMock).toHaveBeenCalledTimes(1);
    const args = upsertSkillMock.mock.calls[0][0] as Record<string, unknown>;
    expect(args.type).toBe("personal");
    expect(args.ownerUserId).toBe("user-1");
    expect(args.skillId).toBe(buildChatCaptureSkillId("user-1"));
    expect(args.revisionSource).toBe("chat-capture");
    // No agent binding on the standalone slice.
    expect(args.agentId).toBeUndefined();
  });

  it("threads the instruction + provenance into the distiller prompt", async () => {
    await createOrUpdateChatCaptureSkill({
      ownerUserId: "user-1",
      instruction: "Never use emojis.",
      provenance: PROVENANCE,
    });
    const llmInput = runResolvedDeterministicLlmTaskMock.mock.calls[0][0] as {
      system: string;
      user: string;
    };
    expect(llmInput.user).toContain("Never use emojis.");
    expect(llmInput.user).toContain(PROVENANCE.threadId);
    expect(llmInput.user).toContain(PROVENANCE.turnId);
    expect(llmInput.system).toMatch(/\[REDACTED\] placeholders verbatim/);
    expect(llmInput.user).toContain("no existing skill yet");
  });

  it("amends in place: existing content is embedded and the same deterministic id is upserted", async () => {
    row = { ...original };
    const result = await save();
    expect(result?.id).toBe(original.id);
    expect(row.content).toContain("Always answer in German.");
    expect(readSnapshotMock).toHaveBeenCalledTimes(1);
    expect(runResolvedDeterministicLlmTaskMock).toHaveBeenCalledWith(
      expect.objectContaining({ user: expect.stringContaining(original.content) }),
    );
  });

  const outcome = () => save().catch((error: unknown) => error);

  async function expectSavedBeside() {
    const before = structuredClone(row);
    expect(await save()).toMatchObject({
      id: `${original.id}-2`,
      content: expect.stringContaining("Always answer in German."),
      accessPolicy: { runListVisibility: ["owner"] },
    });
    expect(row).toEqual(before);
    expect(runResolvedDeterministicLlmTaskMock).toHaveBeenCalledWith(
      expect.objectContaining({ user: expect.not.stringContaining(original.content) }),
    );
  }

  it.each(["team:t1", "project:p1", "org:o1", "workspace"])(
    "leaves a skill shared with %s untouched", async (grant) => {
      row = { ...original, accessPolicy: { runListVisibility: ["owner", grant] } };
      await expectSavedBeside();
    },
  );

  it("saves beside a skill with an inherited package grant", async () => {
    row = { ...original };
    packages = [sharedPackage];
    await expectSavedBeside();
  });

  it("saves beside a co-owned skill", async () => {
    row = { ...original };
    coOwners = [{ userId: "user-2" }];
    await expectSavedBeside();
  });

  it.each([{ ownerUserId: "someone-else" }, { level: "team" }, { scope: "t1" }])(
    "saves beside a row with %o", async (change) => {
      row = { ...original, ...change };
      await expectSavedBeside();
    },
  );

  function changeDuringDistillation(next: ChatRow) {
    runResolvedDeterministicLlmTaskMock.mockImplementationOnce(async () => {
      row = next;
      return { text: JSON.stringify({ content: "Stale draft", description: "Stale description" }), rawBody: null };
    });
  }

  const shared = { ...original, accessPolicy: { runListVisibility: ["workspace"] } };

  it("leaves a private backup untouched even when it was saved last", async () => {
    row = { ...original, updatedAt: "2026-01-01T00:00:00Z" };
    const backup = { ...original, id: `${original.id}-backup`, updatedAt: "2026-01-02T00:00:00Z" };
    additional = [backup];
    expect((await save())?.id).toBe(original.id);
    expect(additional).toEqual([backup]);
  });

  it("amends the third skill when the first two are shared", async () => {
    row = shared;
    additional = [{ ...shared, id: `${original.id}-2` }];
    const first = await save();
    expect(first?.id).toBe(`${original.id}-3`);
    expect((await save())?.id).toBe(first?.id);
    expect(additional).toHaveLength(2);
  });

  it("saves beside a skill shared before the first guard check", async () => {
    row = original;
    runSkillGuardMock.mockImplementationOnce(async () => {
      row = shared;
      throw new Error("cinatra.private_skill_changed");
    });
    expect(await save()).toMatchObject({
      id: `${original.id}-2`,
      accessPolicy: { runListVisibility: ["owner"] },
      content: expect.stringContaining("Always answer in German."),
    });
    expect(row).toEqual(shared);
    expect(runSkillGuardMock).toHaveBeenCalledTimes(2);
    expect(runResolvedDeterministicLlmTaskMock).toHaveBeenCalledTimes(1);
  });

  it("saves beside a skill shared during distillation", async () => {
    row = original;
    changeDuringDistillation(shared);
    expect(await save()).toMatchObject({
      id: `${original.id}-2`,
      content: expect.stringContaining("Always answer in German."),
    });
    expect(row).toEqual(shared);
    expect(runResolvedDeterministicLlmTaskMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["content edited", { ...original, content: "Manually edited rule." }],
    ["description edited", { ...original, description: "Manually edited description" }],
    ["created", { ...original, content: "Concurrent creation." }],
  ] satisfies [string, ChatRow][])("skips the write when %s during distillation", async (change, next) => {
    if (change !== "created") row = { ...original };
    changeDuringDistillation({ ...next });
    expect(await outcome()).toBeNull();
    expect(row).toEqual(next);
    expect(readSnapshotMock).toHaveBeenCalledTimes(2);
    expect(runResolvedDeterministicLlmTaskMock).toHaveBeenCalledTimes(1);
    expect(upsertSkillMock).toHaveBeenCalledTimes(1);
  });

  it("stops after the second chat skill is shared during distillation", async () => {
    row = original;
    changeDuringDistillation(shared);
    runResolvedDeterministicLlmTaskMock.mockImplementationOnce(async () => {
      additional = [{ ...shared, id: `${original.id}-2` }];
      return { text: JSON.stringify({ content: "Stale draft" }), rawBody: null };
    });
    expect(await save()).toBeNull();
    expect(runResolvedDeterministicLlmTaskMock).toHaveBeenCalledTimes(2);
    expect(upsertSkillMock).toHaveBeenCalledTimes(2);
  });

  it("stops even if the skill becomes private again immediately after refusal", async () => {
    row = { ...original };
    changeDuringDistillation(shared);
    const write = upsertSkillMock.getMockImplementation()!;
    upsertSkillMock.mockImplementationOnce((input) => write(input).catch((error: unknown) => {
      row = { ...original };
      throw error;
    }));
    expect(await outcome()).toBeNull();
    expect(row).toEqual(original);
    expect(readSnapshotMock).toHaveBeenCalledTimes(2);
    expect(runResolvedDeterministicLlmTaskMock).toHaveBeenCalledTimes(1);
    expect(upsertSkillMock).toHaveBeenCalledTimes(1);
  });

  it("skips distillation and writing when the stored row fails the guard", async () => {
    row = { ...original };
    runSkillGuardMock.mockRejectedValueOnce(new Error("Guard refused: cinatra.private_skill_changed"));
    expect(await save()).toBeNull();
    expect(runResolvedDeterministicLlmTaskMock).not.toHaveBeenCalled();
    expect(upsertSkillMock).not.toHaveBeenCalled();
  });

  it("propagates other guard errors before distillation", async () => {
    const failure = new Error("Database unavailable");
    runSkillGuardMock.mockRejectedValueOnce(failure);
    await expect(save()).rejects.toBe(failure);
  });

  it("propagates even a model error containing the guard marker", async () => {
    const failure = new Error("Model unavailable: cinatra.private_skill_changed");
    runResolvedDeterministicLlmTaskMock.mockRejectedValueOnce(failure);
    expect(await outcome()).toBe(failure);
    expect(upsertSkillMock).not.toHaveBeenCalled();
  });

  it("fails after asking the model once more for an empty draft", async () => {
    runResolvedDeterministicLlmTaskMock
      .mockResolvedValueOnce({ text: "{}", rawBody: null })
      .mockResolvedValueOnce({ text: "{}", rawBody: null });
    expect(await outcome()).toEqual(new Error("The LLM provider did not return a chat-capture skill definition."));
    expect(runResolvedDeterministicLlmTaskMock).toHaveBeenCalledTimes(2);
    expect(upsertSkillMock).not.toHaveBeenCalled();
  });

  it("propagates other write errors", async () => {
    const failure = new Error("Write failed");
    upsertSkillMock.mockRejectedValueOnce(failure);
    expect(await outcome()).toBe(failure);
    expect(upsertSkillMock).toHaveBeenCalledTimes(1);
  });

  it("fails loudly when no LLM runtime is configured", async () => {
    resolveConfiguredLlmRuntimeMock.mockResolvedValue(null as never);
    expect(await outcome()).toEqual(new Error("No LLM provider configured for chat-capture distillation."));
    expect(readSnapshotMock).toHaveBeenCalledTimes(1);
    expect(upsertSkillMock).not.toHaveBeenCalled();
  });

  it("requires ownerUserId and instruction", async () => {
    await expect(
      createOrUpdateChatCaptureSkill({
        ownerUserId: "",
        instruction: "x",
        provenance: PROVENANCE,
      }),
    ).rejects.toThrow(/ownerUserId is required/);
    await expect(
      createOrUpdateChatCaptureSkill({
        ownerUserId: "user-1",
        instruction: "   ",
        provenance: PROVENANCE,
      }),
    ).rejects.toThrow(/instruction is required/);
  });
});
