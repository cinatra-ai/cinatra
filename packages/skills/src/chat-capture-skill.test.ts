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
  guardWrite?: () => Promise<Array<{ values?: unknown[] }>>;
};

const {
  runResolvedDeterministicLlmTaskMock,
  resolveConfiguredLlmRuntimeMock,
  upsertSkillMock,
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
    readSnapshotMock: vi.fn(async () => ({ skills: row ? [{ ...row }] : [], skillPackages: packages })),
  };
});

vi.mock("@/lib/database", () => ({ postgresSchema: "test" }));
vi.mock("@/lib/database-metadata", () => ({ SKILL_CATALOG_MOVED: "cinatra.skill_catalog_moved" }));
vi.mock("./skill-packages", async (orig) => ({
  ...(await orig<typeof import("./skill-packages")>()),
  readSkillsCatalogSnapshot: readSnapshotMock,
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
    const guard = await input.guardWrite?.();
    if (guard) {
      const values = guard.at(-1)?.values ?? [];
      expect(values[0]).toBe(input.skillId);
      const changed = values.length === 1
        ? !!row
        : !row || row.name !== values[3] || row.content !== values[4] || row.description !== values[5] ||
          row.accessPolicy?.runListVisibility.some((grant) => grant !== "owner");
      if (changed) throw new Error("cinatra.private_skill_changed");
    }
    const access = input.ownerOnly ? (await import("./skill-packages")).OWNER_ONLY_SKILL_ACCESS : {};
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

  async function expectSkipped() {
    const before = structuredClone(row);
    expect(await save()).toBeNull();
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

  it("stops if the skill is shared during distillation", async () => {
    row = { ...original };
    const shared = { ...original, accessPolicy: { runListVisibility: ["workspace"] } };
    changeDuringDistillation(shared);
    expect(await save()).toBeNull();
    expect(row).toEqual(shared);
    expect(readSnapshotMock).toHaveBeenCalledTimes(2);
    expect(runResolvedDeterministicLlmTaskMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["content edited", { ...original, content: "Manually edited rule." }],
    ["description edited", { ...original, description: "Manually edited description" }],
    ["created", { ...original, content: "Concurrent creation.", description: "New description" }],
  ] satisfies [string, ChatRow][])("retries from the current skill when %s during distillation", async (change, next) => {
    if (change !== "created") row = { ...original };
    changeDuringDistillation(next);
    const result = await save();
    expect(runResolvedDeterministicLlmTaskMock).toHaveBeenCalledTimes(2);
    expect(runResolvedDeterministicLlmTaskMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ user: expect.stringContaining(next.content) }),
    );
    expect(result?.description).toBe(next.description);
    expect(result?.content).toContain("Always answer in German.");
  });

  const outcome = () => save().catch((error: unknown) => error);

  it.each([true, false])("rechecks the third guard failure (shared: %s)", async (shared) => {
    row = { ...original };
    changeDuringDistillation({ ...original, content: "First edit" });
    changeDuringDistillation({ ...original, content: "Second edit" });
    changeDuringDistillation(shared
      ? { ...original, content: "Second edit", accessPolicy: { runListVisibility: ["workspace"] } }
      : { ...original, content: "Third edit" });

    const result = await outcome();
    if (shared) expect(result).toBeNull();
    else expect(result).toEqual(new Error("cinatra.private_skill_changed"));
    expect(readSnapshotMock).toHaveBeenCalledTimes(4);
    expect(runResolvedDeterministicLlmTaskMock).toHaveBeenCalledTimes(3);
    expect(upsertSkillMock).toHaveBeenCalledTimes(3);
  });

  it.each([true, false])("propagates a model failure (shared: %s)", async (shared) => {
    row = { ...original };
    const failure = new Error("Model unavailable");
    runResolvedDeterministicLlmTaskMock.mockImplementationOnce(async () => {
      if (shared) packages = [sharedPackage];
      throw failure;
    });
    expect(await outcome()).toBe(failure);
    expect(readSnapshotMock).toHaveBeenCalledTimes(1);
    expect(upsertSkillMock).not.toHaveBeenCalled();
  });

  it.each([true, false])("propagates a preparation failure (shared row appeared: %s)", async (shared) => {
    const failure = new Error("Write failed");
    upsertSkillMock.mockImplementationOnce(async () => {
      if (shared) row = { ...original, ownerUserId: "someone-else" };
      throw failure;
    });
    expect(await outcome()).toBe(failure);
    expect(readSnapshotMock).toHaveBeenCalledTimes(1);
    expect(upsertSkillMock).toHaveBeenCalledTimes(1);
  });

  it("does not treat a model error containing the guard marker as a refusal", async () => {
    const failure = new Error("Model unavailable: cinatra.private_skill_changed");
    runResolvedDeterministicLlmTaskMock.mockRejectedValueOnce(failure);
    expect(await outcome()).toBe(failure);
    expect(readSnapshotMock).toHaveBeenCalledTimes(1);
    expect(upsertSkillMock).not.toHaveBeenCalled();
  });

  it("propagates exhausted catalog retries without reading again", async () => {
    const moved = new Error("cinatra.skill_catalog_moved");
    upsertSkillMock.mockRejectedValue(moved);
    const result = await outcome();
    expect(result).toBeInstanceOf(Error);
    expect((result as Error).cause).toBe(moved);
    expect(upsertSkillMock).toHaveBeenCalledTimes(5);
    expect(readSnapshotMock).toHaveBeenCalledTimes(1);
    expect(row).toBeUndefined();
  });

  it("propagates a disk failure after the committed skill is shared", async () => {
    row = { ...original };
    const failure = new Error("Disk full");
    upsertSkillMock.mockImplementationOnce(async ({ content, description }) => {
      row = { ...original, content, description };
      row.accessPolicy = { runListVisibility: ["workspace"] };
      throw failure;
    });
    expect(await outcome()).toBe(failure);
    expect(readSnapshotMock).toHaveBeenCalledTimes(1);
    expect(row.content).toContain("Always answer in German.");
  });

  it.each([true, false])("propagates a read failure (initial read: %s)", async (initial) => {
    const failure = new Error("Catalog unavailable");
    if (!initial) {
      readSnapshotMock.mockResolvedValueOnce({ skills: [original], skillPackages: [] });
      upsertSkillMock.mockRejectedValueOnce(new Error("cinatra.private_skill_changed"));
    }
    readSnapshotMock.mockRejectedValueOnce(failure);
    expect(await outcome()).toBe(failure);
    expect(readSnapshotMock).toHaveBeenCalledTimes(initial ? 1 : 2);
    expect(upsertSkillMock).toHaveBeenCalledTimes(initial ? 0 : 1);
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
