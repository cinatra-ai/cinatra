/**
 * Contract tests for the chat-shaped distillation entry (cinatra#1367):
 * createOrUpdateChatCaptureSkill.
 *
 * Unlike the run-autosave entry (createOrUpdateCustomSkillForAgent), this
 * entry must have NO installed-agent requirement and NO matched-skills
 * requirement — it targets ONE deterministic standalone personal skill per
 * user (the graceful-standalone design; the (user, agent)-scoped arm is
 * deferred to the #1037 assistant→agent target mapping).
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
  accessPolicy?: { runListVisibility: string[] };
};

type ChatWrite = {
  skillId: string;
  name: string;
  description: string;
  content: string;
  ownerOnly?: boolean;
  guardWrite?: (catalog: unknown) => Promise<Array<{ values?: unknown[] }>>;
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
    readSnapshotMock: vi.fn(async () => ({ skills: row ? [{ ...row }] : [], skillPackages: packages })),
  };
});

vi.mock("@/lib/database", () => ({ postgresSchema: "test" }));
vi.mock("@/lib/database-metadata", () => ({ SKILL_CATALOG_MOVED: "cinatra.skill_catalog_moved" }));
vi.mock("./skill-packages", async (orig) => ({
  ...(await orig<typeof import("./skill-packages")>()),
  readSkillsCatalogSnapshot: readSnapshotMock,
  runSkillGuard: runSkillGuardMock,
  readSkillCatalogUnmovedGuard: async () => [{ text: "the catalog has not moved", values: [] }],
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
  packages = [];
  coOwners = [];
  upsertSkillMock.mockImplementation(async (input) => {
    const guard = await input.guardWrite?.({ skills: row ? [{ ...row }] : [], skillPackages: packages });
    if (guard) {
      const values = guard.at(-1)?.values ?? [];
      expect(values[0]).toBe(input.skillId);
      const changed = values.length === 1
        ? !!row
        // The last value is the guard's own answer to who can read the skill.
        : !row || row.name !== values[3] || row.content !== values[4] || row.description !== values[5] || values[7] !== true;
      if (changed) throw new Error("cinatra.private_skill_changed");
    }
    const access = input.ownerOnly ? { accessPolicy: { runListVisibility: ["owner"] } } : {};
    row = {
      ...original, ...row, ...access,
      id: input.skillId,
      name: input.name,
      description: input.description,
      content: input.content,
    };
    return row;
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

  async function expectSkipped() {
    const before = structuredClone(row);
    expect(await outcome()).toBeNull();
    expect(row).toEqual(before);
    expect(runResolvedDeterministicLlmTaskMock).not.toHaveBeenCalled();
    expect(upsertSkillMock).not.toHaveBeenCalled();
  }

  it.each(["team:t1", "project:p1", "org:o1", "workspace"])(
    "leaves a skill shared with %s untouched", async (grant) => {
      row = { ...original, accessPolicy: { runListVisibility: ["owner", grant] } };
      await expectSkipped();
    },
  );

  it("skips an inherited package grant", async () => {
    row = { ...original };
    packages = [sharedPackage];
    await expectSkipped();
  });

  it("skips a co-owned skill", async () => {
    row = { ...original };
    coOwners = [{ userId: "user-2" }];
    await expectSkipped();
  });

  it.each([{ ownerUserId: "someone-else" }, { level: "team" }, { scope: "t1" }])(
    "skips a row with %o", async (change) => {
      row = { ...original, ...change };
      await expectSkipped();
    },
  );

  function changeDuringDistillation(next: ChatRow) {
    runResolvedDeterministicLlmTaskMock.mockImplementationOnce(async () => {
      row = next;
      return { text: JSON.stringify({ content: "Stale draft", description: "Stale description" }), rawBody: null };
    });
  }

  const shared = { ...original, accessPolicy: { runListVisibility: ["workspace"] } };

  it.each([
    ["shared", shared],
    ["content edited", { ...original, content: "Manually edited rule." }],
    ["description edited", { ...original, description: "Manually edited description" }],
    ["created", { ...original, content: "Concurrent creation." }],
  ] satisfies [string, ChatRow][])("skips the write when %s during distillation", async (change, next) => {
    if (change !== "created") row = { ...original };
    changeDuringDistillation({ ...next });
    expect(await outcome()).toBeNull();
    expect(row).toEqual(next);
    expect(readSnapshotMock).toHaveBeenCalledTimes(1);
    expect(runResolvedDeterministicLlmTaskMock).toHaveBeenCalledTimes(1);
    expect(upsertSkillMock).toHaveBeenCalledTimes(1);
  });

  it("skips the write when its package is shared during distillation", async () => {
    row = { ...original };
    runResolvedDeterministicLlmTaskMock.mockImplementationOnce(async () => {
      packages = [sharedPackage];
      return { text: JSON.stringify({ content: "Stale draft", description: "Stale description" }), rawBody: null };
    });
    expect(await outcome()).toBeNull();
    expect(row).toEqual(original);
    expect(upsertSkillMock).toHaveBeenCalledTimes(1);
  });

  it("reads the skill again before distillation when the catalog moved after the first read", async () => {
    row = { ...original };
    runSkillGuardMock.mockImplementationOnce(async () => {
      packages = [sharedPackage];
      throw new Error("Guard refused: cinatra.skill_catalog_moved");
    });
    expect(await outcome()).toBeNull();
    expect(readSnapshotMock).toHaveBeenCalledTimes(2);
    expect(runResolvedDeterministicLlmTaskMock).not.toHaveBeenCalled();
    expect(upsertSkillMock).not.toHaveBeenCalled();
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
    expect(readSnapshotMock).toHaveBeenCalledTimes(1);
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
