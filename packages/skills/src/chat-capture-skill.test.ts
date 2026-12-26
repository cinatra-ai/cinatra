/**
 * Contract tests for the chat-shaped distillation entry (cinatra#1367):
 * createOrUpdateChatCaptureSkill.
 *
 * Unlike the run-autosave entry (createOrUpdateCustomSkillForAgent), this
 * entry must have NO installed-agent requirement and NO matched-skills
 * requirement — it targets a standalone personal skill per
 * user (the graceful-standalone design; the (user, agent)-scoped arm is
 * deferred to the #1037 assistant→agent target mapping).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

type ChatRow = {
  id: string;
  ownerUserId: string;
  name: string;
  content: string;
  description?: string;
  capturedAt?: string;
  updatedAt?: string;
  level: string;
  scope?: string;
  packageId: string;
  accessPolicy?: { runListVisibility: string[] };
};

type ChatWrite = {
  skillId: string;
  ownerUserId: string;
  name: string;
  content: string;
  description: string;
  revisionSource?: string;
  type: string;
  ownerOnly?: boolean;
  guardWrite?: () => Promise<Array<{ values?: unknown[] }>>;
};

const { rows, coOwners, packages } = vi.hoisted(() => ({
  rows: new Map<string, ChatRow>(),
  coOwners: new Set<string>(),
  packages: [] as Array<{ id: string; accessPolicy: { runListVisibility: string[] } }>,
}));

const {
  runResolvedDeterministicLlmTaskMock,
  resolveConfiguredLlmRuntimeMock,
  upsertSkillMock,
  listCustomSkillsMock,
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
    upsertSkillMock: vi.fn(async (input: ChatWrite) => {
      const id = input.skillId;
      const previous = rows.get(id);
      const guard = await input.guardWrite?.();
      if (guard) {
        const values = guard.at(-1)?.values ?? [];
        expect(values[0]).toBe(id);
        const conflict = values.length === 1
          ? previous !== undefined
          : !previous || previous.content !== values[4] || previous.name !== values[3] ||
            (previous.description ?? "") !== (values[5] ?? "") || coOwners.has(id) ||
            previous.accessPolicy?.runListVisibility.some((grant) => grant !== "owner");
        if (conflict) throw new Error("cinatra.private_skill_changed");
      }
      type AccessModule = { OWNER_ONLY_SKILL_ACCESS: Pick<ChatRow, "accessPolicy"> };
      const access = input.ownerOnly
        ? (await vi.importActual<AccessModule>("./skill-packages")).OWNER_ONLY_SKILL_ACCESS
        : undefined;
      const row = {
        ...previous,
        ...access,
        id,
        name: input.name,
        content: input.content,
        description: input.description,
        capturedAt: input.revisionSource === "chat-capture" ? new Date().toISOString() : previous?.capturedAt,
        ownerUserId: input.ownerUserId,
        packageId: "custom:personal-skills",
        level: input.type,
        scope: input.ownerUserId,
      };
      rows.set(id, row);
      return row;
    }),
    listCustomSkillsMock: vi.fn(async (_ownerUserId?: string) => [] as Array<Record<string, unknown>>),
  };
});

vi.mock("@/lib/database", () => ({ postgresSchema: "test" }));
vi.mock("@/lib/database-metadata", () => ({ SKILL_CATALOG_MOVED: "cinatra.skill_catalog_moved" }));
vi.mock("./skill-packages", async (orig) => ({
  ...(await orig<typeof import("./skill-packages")>()),
  readSkillsCatalogSnapshot: async () => ({ skillPackages: packages }),
  readSkillCoOwners: async (id: string) => coOwners.has(id) ? [{ userId: "user-2" }] : [],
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
  listCustomSkills: listCustomSkillsMock,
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
  rows.clear();
  packages.length = 0;
  coOwners.clear();
  listCustomSkillsMock.mockImplementation(async () => structuredClone([...rows.values()]));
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
    const result = await createOrUpdateChatCaptureSkill({
      ownerUserId: "user-1",
      instruction: "Always answer in German.",
      provenance: PROVENANCE,
    });
    expect(result.id).toBe(buildChatCaptureSkillId("user-1"));
    expect(upsertSkillMock).toHaveBeenCalledTimes(1);
    const args = upsertSkillMock.mock.calls[0][0] as Record<string, unknown>;
    expect(args.type).toBe("personal");
    expect(rows.get(result.id)?.accessPolicy?.runListVisibility).toEqual(["owner"]);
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
    const skillId = buildChatCaptureSkillId("user-1");
    rows.set(skillId, {
      id: skillId,
      ownerUserId: "user-1",
      name: "Chat capture — personal instructions",
      packageId: "custom:personal-skills",
      level: "personal",
      capturedAt: "2020-01-01T00:00:00.000Z",
      content: "## Preferences\n- Existing rule.",
    });
    await createOrUpdateChatCaptureSkill({
      ownerUserId: "user-1",
      instruction: "Always answer in German.",
      provenance: PROVENANCE,
    });
    const llmInput = runResolvedDeterministicLlmTaskMock.mock.calls[0][0] as { user: string };
    expect(llmInput.user).toContain("Existing rule.");
    expect(llmInput.user).not.toContain("no existing skill yet");
    const args = upsertSkillMock.mock.calls[0][0] as Record<string, unknown>;
    expect(args.skillId).toBe(skillId);
  });

  const base = buildChatCaptureSkillId("user-1");
  const copy = `${base}-private-2`;
  const save = (instruction = "Always answer in German.") => createOrUpdateChatCaptureSkill({
    ownerUserId: "user-1", instruction, provenance: PROVENANCE,
  });
  function seed(overrides: Partial<ChatRow> = {}) {
    const row = {
      id: base, ownerUserId: "user-1", packageId: "custom:personal-skills",
      capturedAt: "2020-01-01T00:00:00.000Z",
      level: "personal", name: "Chat capture", content: "Original rule.", ...overrides,
    };
    rows.set(row.id, row);
    return row;
  }

  function expectPrivateCopy(original: ChatRow, id = copy) {
    expect(rows.get(base)).toEqual(original);
    expect(rows.get(id)).toMatchObject({
      ownerUserId: "user-1", level: "personal", scope: "user-1",
      accessPolicy: { runListVisibility: ["owner"] },
      content: expect.stringContaining("Always answer in German."),
    });
  }

  it.each(["team:t1", "project:p1", "org:o1", "workspace"])(
    "leaves a skill shared with %s untouched", async (grant) => {
      const original = seed({ accessPolicy: { runListVisibility: ["owner", grant] } });
      await save();
      expectPrivateCopy(original);
    },
  );

  it("overrides package sharing on the new skill", async () => {
    const original = seed();
    packages.push({ id: original.packageId, accessPolicy: { runListVisibility: ["workspace"] } });
    await save();
    expectPrivateCopy(original);
    expect((await save()).id).toBe(copy);
  });

  it("skips a co-owned skill and a shared copy", async () => {
    const original = seed();
    coOwners.add(base);
    const second = seed({ id: copy, scope: "t1" });
    await save();
    expectPrivateCopy(original, `${base}-private-3`);
    expect(rows.get(copy)).toEqual(second);
  });

  it("starts from shared text, then uses only the private copy", async () => {
    const original = seed({ level: "team" });
    const first = await save();
    const prompt = (index: number) =>
      (runResolvedDeterministicLlmTaskMock.mock.calls[index][0] as { user: string }).user;
    expect(prompt(0)).toContain(`Current skill content:
${original.content}`);
    const changed = seed({ ...original, content: "Later public edit." });
    expect((await save()).id).toBe(copy);
    expect(prompt(1)).toContain(`Current skill content:
${first.content}`);
    expect(prompt(1)).not.toContain(changed.content);
    expectPrivateCopy(changed);
  });

  function duringModelCall(change: () => void) {
    runResolvedDeterministicLlmTaskMock.mockImplementationOnce(async () => {
      change();
      return { text: JSON.stringify({ content: "Stale draft.", description: "d" }), rawBody: null };
    });
  }

  it.each(["concurrent share", "unshare", "delete", "manual edit"])(
    "continues the copy after a %s of the original", async (change) => {
      const original = seed();
      const share = () => seed({ ...original, accessPolicy: { runListVisibility: ["workspace"] } });
      if (change === "concurrent share") duringModelCall(share);
      else share();
      const first = await save();
      expect(first.id).toBe(copy);
      expect(rows.get(base)?.content).toBe(original.content);
      if (change === "delete") rows.delete(base);
      if (change === "unshare" || change === "concurrent share") seed(original);
      if (change === "manual edit") {
        seed({ ...original, content: "Manual edit.", updatedAt: "2099-01-01T00:00:00.000Z" });
      }

      runResolvedDeterministicLlmTaskMock.mockImplementationOnce(async (input) => {
        const { user } = input as { user: string };
        expect(user).toContain(`Current skill content:\n${first.content}`);
        return { text: JSON.stringify({ content: first.content + "\n- Be concise." }), rawBody: null };
      });
      expect((await save("Be concise.")).id).toBe(copy);
      expect(rows.get(copy)?.content).toContain("Always answer in German.");
      expect(rows.get(copy)?.content).toContain("Be concise.");
    },
  );

  it("starts empty when the base belongs to an unrelated skill", async () => {
    const original = seed({ capturedAt: undefined });
    await save();
    expectPrivateCopy(original);
    expect(runResolvedDeterministicLlmTaskMock).toHaveBeenCalledWith(
      expect.objectContaining({ user: expect.stringContaining("no existing skill yet") }),
    );
  });

  it("copies the newest shared text even with an older private row", async () => {
    const original = seed();
    seed({ id: copy, level: "team", capturedAt: "2021-01-01T00:00:00.000Z", content: "Newest rule." });
    await save();
    expectPrivateCopy(original, `${base}-private-3`);
    expect(runResolvedDeterministicLlmTaskMock).toHaveBeenCalledWith(
      expect.objectContaining({ user: expect.stringContaining("Newest rule.") }),
    );
  });

  it.each(["edited", "created"])("rereads a private capture %s during distillation", async (change) => {
    if (change === "edited") seed();
    duringModelCall(() => seed({ content: "Concurrent edit." }));
    expect((await save()).id).toBe(base);
    expect(runResolvedDeterministicLlmTaskMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ user: expect.stringContaining("Concurrent edit.") }),
    );
  });

  it.each(["Edited", ""])("keeps a description changed to %j during distillation", async (description) => {
    const original = seed({ description: "Before" });
    duringModelCall(() => seed({ ...original, description }));
    await save();
    expect(rows.get(base)?.description).toBe(description);
    expect(rows.get(base)?.content).not.toContain("Stale draft.");
    expect(runResolvedDeterministicLlmTaskMock).toHaveBeenCalledTimes(2);
  });

  it("rebuilds a moved catalog without repeating distillation", async () => {
    upsertSkillMock.mockRejectedValueOnce(new Error("cinatra.skill_catalog_moved"));
    await expect(save()).resolves.toMatchObject({ id: base });
    expect(upsertSkillMock).toHaveBeenCalledTimes(2);
    expect(runResolvedDeterministicLlmTaskMock).toHaveBeenCalledTimes(1);
  });

  it("stops after three conflicting writes", async () => {
    await upsertSkillMock.withImplementation(
      async () => { throw new Error("cinatra.private_skill_changed"); },
      async () => { await expect(save()).rejects.toThrow("cinatra.private_skill_changed"); },
    );
    expect(upsertSkillMock).toHaveBeenCalledTimes(3);
    expect(rows.size).toBe(0);
  });

  it("refuses to amend a row owned by a different user (defense-in-depth)", async () => {
    const skillId = buildChatCaptureSkillId("user-1");
    listCustomSkillsMock.mockResolvedValue([
      { id: skillId, ownerUserId: "someone-else", name: "x", description: "d", content: "c" },
    ]);
    await expect(
      createOrUpdateChatCaptureSkill({
        ownerUserId: "user-1",
        instruction: "Always answer in German.",
        provenance: PROVENANCE,
      }),
    ).rejects.toThrow(/not owned by/);
    expect(upsertSkillMock).not.toHaveBeenCalled();
  });

  it("fails loudly when no LLM runtime is configured", async () => {
    resolveConfiguredLlmRuntimeMock.mockResolvedValue(null as never);
    await expect(
      createOrUpdateChatCaptureSkill({
        ownerUserId: "user-1",
        instruction: "Always answer in German.",
        provenance: PROVENANCE,
      }),
    ).rejects.toThrow(/No LLM provider configured/);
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
