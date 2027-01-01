import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, promises as fsp } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { GenerateInput, LlmResponse, LlmTool } from "../types";
import { makeInjectedSkillSet } from "../../tests/__helpers__/injected-skills";
// cinatra#6456, the container way (a provider that takes skills through its own container, which brings code
// execution, and that refuses a skill reader shell). Skills always reach the step; its tool list governs actions,
// and `container_skills` is an action. Through the real orchestration (runSkillAwareDeterministicLlmTask, the real
// container delivery, the real inline expansion, the real offer filter): a step whose list does not name
// container_skills (an empty list, a list of data tools) receives every skill as instruction text and is handed no
// container skills tool, so the provider adds no code execution tool, no container field and no beta header (it
// derives all three from that tool); a step whose list names container_skills keeps the container delivery; the
// agent's own mounted skill always arrives as text, never as a skill shell; an action tool not on the list is withheld.

const { installedGetMock, runSkillEntryMock } = vi.hoisted(() => ({
  installedGetMock: vi.fn(),
  runSkillEntryMock: vi.fn(async (_skill: { id: string }): Promise<{ sourcePath: string } | null> => null),
}));
let captured: GenerateInput | undefined;
const generate = vi.fn(async (input: GenerateInput): Promise<LlmResponse> => {
  captured = input;
  return { text: "ok", status: null, incompleteReason: null, rawBody: "", usage: undefined, model: "m" };
});

vi.mock("../mcp-access", () => ({
  withoutReservedFirstPartyLabelTools: vi.fn((tools: unknown[]) => tools),
  buildLlmMcpServerTool: vi.fn(async () => null),
  buildExternalMcpServerTools: vi.fn(async () => []),
}));
vi.mock("@/lib/external-mcp-registry", () => ({
  buildRegisteredExternalMcpServerTools: vi.fn(async () => []),
  buildSingleExternalMcpTool: vi.fn(async () => null),
}));
vi.mock("@/lib/llm-provider-surfaces", () => ({
  getLlmProviderAdapterSurface: vi.fn((providerId: string) =>
    providerId === "anthropic"
      ? { abiVersion: 1 as const, providerId, createAdapter: async () => ({ provider: "anthropic" as const, defaultModel: "m", generate, stream: vi.fn() }) }
      : null,
  ),
  getLlmSkillDeliveryAdapterSurface: vi.fn(() => null),
  getLlmProviderSurface: vi.fn(() => null),
  requireLlmProviderSurface: vi.fn(() => {
    throw new Error("no provider surface in this test");
  }),
  listLlmProviderSurfaces: vi.fn(() => []),
  declaredSkillDeliveryTransport: vi.fn(() => ({ kind: "declared", transport: "provider_container" })),
}));
vi.mock("@/lib/database", () => ({
  readDefaultLlmProviderFromDatabase: vi.fn(() => "anthropic"),
  readDefaultImageProviderFromDatabase: vi.fn(() => null),
}));
vi.mock("@cinatra-ai/metric-usage-api", () => ({ emitUsageEvent: vi.fn() }));
vi.mock("@/lib/postgres-config", () => ({ postgresSchema: "example", getPostgresConnectionString: () => "" }));
vi.mock("@/lib/postgres-async", () => ({}));
vi.mock("@/lib/postgres-schema-init", () => ({}));
vi.mock("@/lib/postgres-sync", () => ({}));
vi.mock("@cinatra-ai/skills", () => ({
  assertSkillFilePathInsideRoot: vi.fn(),
  parseFrontmatter: (body: string) => ({ body }),
  readSkillFileContent: (p: string) => fsp.readFile(p, "utf8"),
}));
vi.mock("@cinatra-ai/skills/run-skill", () => ({ runSkillEntry: runSkillEntryMock }));
vi.mock("@cinatra-ai/skills/mcp-client", () => ({
  createDeterministicSkillsClient: () => ({ installed: { get: installedGetMock } }),
}));

import { runSkillAwareDeterministicLlmTask } from "../index";
import { emitUsageEvent } from "@cinatra-ai/metric-usage-api";
import { createLocalSkillShellTool } from "../tools/skills";
import { setAnthropicSkillSyncMap, resetAnthropicSkillSyncMap } from "../tools/anthropic-skill-sync-map";
import { withActorContext } from "../actor-context";
import { bundleDigestForFiles } from "@/lib/skill-bundle-store";
import type { ActorContext } from "@/lib/authz/actor-context";

const actor: ActorContext = { principalType: "HumanUser", principalId: "u", organizationId: "o", authSource: "ui", policyVersion: "v2" };
const DEPENDENCY = "@example/made-up-skill:dependency";
const HOST_SIDE = ["assigned", "admin-configured", "matched", "chosen-at-run-start"].map((s) => `@example/made-up-skill:${s}`);
const CATALOG = [DEPENDENCY, ...HOST_SIDE];
// The agent's own mounted skill: its catalog id differs from its folder slug.
const OWN_ID = "@example/made-up-agent:own-skill";
let root: string;
const slugOf = (id: string) => id.split(":")[1]!;
const dirOf = (slug: string) => path.join(root, slug);
const body = (slug: string) => `BODY-OF-${slug}`;

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), "skills-every-step-container-6456-"));
  for (const slug of ["own-skill", ...CATALOG.map(slugOf)]) {
    mkdirSync(dirOf(slug), { recursive: true });
    writeFileSync(path.join(dirOf(slug), "SKILL.md"), `# ${slug}\n${body(slug)}\n`, "utf8");
  }
  mkdirSync(dirOf("big-skill"), { recursive: true });
  writeFileSync(path.join(dirOf("big-skill"), "SKILL.md"), `# big-skill\nBODY-OF-big-skill\n${"x".repeat(400)}\n`, "utf8");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => {
  captured = undefined;
  installedGetMock.mockImplementation(async (id: string) =>
    CATALOG.includes(id)
      ? { id, name: id, slug: slugOf(id), description: "d", body: `# ${slugOf(id)}\n${body(slugOf(id))}\n`, content: `# ${slugOf(id)}\n${body(slugOf(id))}\n`, sourcePath: path.join(dirOf(slugOf(id)), "SKILL.md") }
      : null,
  );
  setAnthropicSkillSyncMap({
    resolve: async (id: string) => (CATALOG.includes(id) ? { skillId: `skill_${slugOf(id)}`, version: "1", catalogSkillId: id } : null),
  });
});
afterEach(() => {
  resetAnthropicSkillSyncMap();
  delete process.env.CINATRA_INLINE_SKILL_BUDGET_BYTES;
});

const tool = (name: string) => ({ type: "function" as const, name, description: "d", parameters: { type: "object" as const }, execute: async () => null });
const ownMount = () =>
  createLocalSkillShellTool({
    mountedSkills: [{ id: OWN_ID, name: "own-skill", slug: "own-skill", description: "d", sourcePath: path.join(dirOf("own-skill"), "SKILL.md"), directoryPath: dirOf("own-skill") }],
  });
const bigMount = () =>
  createLocalSkillShellTool({
    mountedSkills: [{ id: "@example/made-up-agent:big-skill", name: "big-skill", slug: "big-skill", description: "d", sourcePath: path.join(dirOf("big-skill"), "SKILL.md"), directoryPath: dirOf("big-skill") }],
  });
const kinds = (tools: readonly LlmTool[] | undefined) => (tools ?? []).map((t) => t.type ?? "function");
const toolNames = (tools: readonly LlmTool[] | undefined) =>
  (tools ?? []).flatMap((t) => ("name" in t && typeof t.name === "string" ? [t.name] : []));

async function runStep(policy: { kind: "declared"; tools: string[] } | { kind: "undeclared" }) {
  const injectedSkills = await makeInjectedSkillSet({
    skillIds: [DEPENDENCY],
    recommendedSkillIds: HOST_SIDE,
    delta: { skillId: "personal:delta", content: "PERSONAL-DELTA-BODY" },
  });
  await withActorContext(actor, () =>
    runSkillAwareDeterministicLlmTask({
      provider: "anthropic",
      system: "BASE",
      user: "u",
      injectedSkills,
      extraTools: [ownMount(), tool("example_lookup"), tool("example_send")],
      stepToolPolicy: policy,
    }),
  );
  return captured!;
}

describe("skills reach every model step on the container way, without code execution (cinatra#6456)", () => {
  it("a step with an empty list receives every skill as text, no container skills tool, no skill shell, no action tool", async () => {
    const call = await runStep({ kind: "declared", tools: [] });
    for (const slug of ["own-skill", ...CATALOG.map(slugOf)]) expect(call.system).toContain(body(slug));
    expect(call.system).toContain("PERSONAL-DELTA-BODY");
    expect(kinds(call.tools)).toEqual([]);
  });

  it("a step with a list of data tools receives every skill as text and only its data tools", async () => {
    const call = await runStep({ kind: "declared", tools: ["example_lookup"] });
    for (const slug of ["own-skill", ...CATALOG.map(slugOf)]) expect(call.system).toContain(body(slug));
    expect(call.system).toContain("PERSONAL-DELTA-BODY");
    expect(kinds(call.tools)).not.toContain("container_skills");
    expect(kinds(call.tools)).not.toContain("shell");
    expect(toolNames(call.tools)).toEqual(["example_lookup"]);
  });

  it("a step whose list names container_skills keeps the container delivery; its own mounted skill arrives as text", async () => {
    const call = await runStep({ kind: "declared", tools: ["container_skills"] });
    const container = (call.tools ?? []).find((t) => t.type === "container_skills") as { skills: Array<{ catalogSkillId?: string }> } | undefined;
    expect(container?.skills.map((s) => s.catalogSkillId)).toEqual(CATALOG);
    expect(kinds(call.tools)).not.toContain("shell");
    expect(call.system).toContain(body("own-skill"));
  });

  // An installed copy that no upload holds goes to the step as text (cinatra#7281).
  const installedWithoutUpload = () => {
    const dir = dirOf("installed-copy");
    mkdirSync(dir, { recursive: true });
    const sourcePath = path.join(dir, "SKILL.md");
    writeFileSync(sourcePath, `BODY-OF-installed-copy\n${"y".repeat(300)}\n`, "utf8");
    runSkillEntryMock.mockImplementationOnce(async () => ({ sourcePath }));
    setAnthropicSkillSyncMap({ resolve: async () => null });
  };
  async function runInstalled(extraTools: LlmTool[], budget: string) {
    process.env.CINATRA_INLINE_SKILL_BUDGET_BYTES = budget;
    installedWithoutUpload();
    const injectedSkills = await makeInjectedSkillSet({ skillIds: [DEPENDENCY] });
    const drops: string[] = [];
    const response = await withActorContext(actor, () =>
      runSkillAwareDeterministicLlmTask({
        provider: "anthropic", system: "BASE", user: "u", injectedSkills, extraTools,
        stepToolPolicy: { kind: "declared", tools: ["container_skills"] },
        onInjectionDrops: (d) => drops.push(...d.map((x) => x.skillId)),
      }),
    );
    return { response, drops };
  }

  // Without one budget for both, the large mounted skill is asked to be synced.
  // red-first-expect: requires pre-synced Custom Skills
  it("an installed copy sent as text spends the same inline budget as the mounted skill", async () => {
    const { drops } = await runInstalled([bigMount()], "600");
    expect(captured!.system).toContain("BODY-OF-installed-copy");
    expect(captured!.system).not.toContain("BODY-OF-big-skill");
    expect(drops).toEqual(["@example/made-up-agent:big-skill"]);
  });

  it("an installed copy that does not fit the budget is reported as a drop", async () => {
    const { response, drops } = await runInstalled([], "200");
    expect(captured!.system).not.toContain("BODY-OF-installed-copy");
    expect(drops).toEqual([DEPENDENCY]);
    expect(response.skillSelection?.droppedSkillIds).toEqual([DEPENDENCY]);
  });

  // The upload serves the step only when it holds exactly the files of the installed copy.
  // red-first-expect: to contain 'BODY-OF-installed-copy'
  it.each([
    ["the installed files", "", "", true],
    ["other instructions", "changed", "", false],
    ["another reference", "", "changed", false],
  ])("an upload of %s", async (_name, skillMd, reference, used) => {
    const dir = dirOf("uploaded-copy");
    const instructions = "BODY-OF-installed-copy\n";
    mkdirSync(path.join(dir, "references"), { recursive: true });
    writeFileSync(path.join(dir, "SKILL.md"), instructions, "utf8");
    writeFileSync(path.join(dir, "references", "guide.md"), "guide", "utf8");
    runSkillEntryMock.mockImplementationOnce(async () => ({ sourcePath: path.join(dir, "SKILL.md") }));
    const bundleDigest = bundleDigestForFiles([
      { path: "SKILL.md", bytes: Buffer.from(instructions + skillMd), isRouter: true },
      { path: "references/guide.md", bytes: Buffer.from(`guide${reference}`), isRouter: false },
    ]);
    setAnthropicSkillSyncMap({ resolve: async (id) => ({ skillId: "skill_uploaded", version: "1", catalogSkillId: id, bundleDigest }) });
    const injectedSkills = await makeInjectedSkillSet({ skillIds: [DEPENDENCY] });
    await withActorContext(actor, () =>
      runSkillAwareDeterministicLlmTask({
        provider: "anthropic", system: "BASE", user: "u", injectedSkills,
        stepToolPolicy: { kind: "declared", tools: ["container_skills"] },
      }),
    );
    if (used) {
      expect(kinds(captured!.tools)).toEqual(["container_skills"]);
      expect(captured!.system).not.toContain("BODY-OF-installed-copy");
    } else {
      expect(captured!.system).toContain("BODY-OF-installed-copy");
      expect(kinds(captured!.tools)).toEqual([]);
    }
  });

  it("the agent's own mounted skill is exposed under its catalog id, not its folder slug", async () => {
    const injectedSkills = await makeInjectedSkillSet({});
    const response = await withActorContext(actor, () =>
      runSkillAwareDeterministicLlmTask({ provider: "anthropic", system: "BASE", user: "u", injectedSkills, extraTools: [ownMount()], stepToolPolicy: { kind: "declared", tools: [] } }),
    );
    expect(response.skillExposure).toEqual([{ skillId: OWN_ID, deliveryMode: "system_prompt_inline", invocationAttributable: false }]);
  });

  it("an own mounted skill that does not fit the budget is reported as a drop, never silently lost", async () => {
    process.env.CINATRA_INLINE_SKILL_BUDGET_BYTES = "200";
    const drops: Array<{ skillId: string; reason: string }> = [];
    const injectedSkills = await makeInjectedSkillSet({});
    const response = await withActorContext(actor, () =>
      runSkillAwareDeterministicLlmTask({
        provider: "anthropic", system: "BASE", user: "u", injectedSkills,
        extraTools: [bigMount()], stepToolPolicy: { kind: "declared", tools: [] },
        onInjectionDrops: (d) => drops.push(...d.map((x) => ({ skillId: x.skillId, reason: x.reason }))),
      }),
    );
    expect(captured!.system).not.toContain("BODY-OF-big-skill");
    expect(drops.map((d) => d.skillId)).toEqual(["@example/made-up-agent:big-skill"]);
    expect(response.skillSelection?.droppedSkillIds).toEqual(["@example/made-up-agent:big-skill"]);
  });

  it("the spending names the first injected skill that was delivered, not one the budget dropped (cinatra#6800)", async () => {
    process.env.CINATRA_INLINE_SKILL_BUDGET_BYTES = "200";
    vi.mocked(emitUsageEvent).mockClear();
    generate.mockImplementationOnce(async (input) => {
      captured = input;
      return { text: "ok", status: null, incompleteReason: null, rawBody: "", usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, reasoningOutputTokens: 0 }, model: "m" };
    });
    const injectedSkills = await makeInjectedSkillSet({
      skillIds: [DEPENDENCY],
      delta: { skillId: "personal:delta", content: "x".repeat(400) },
    });
    await withActorContext(actor, () =>
      runSkillAwareDeterministicLlmTask({ provider: "anthropic", system: "BASE", user: "u", injectedSkills, stepToolPolicy: { kind: "declared", tools: [] } }),
    );
    expect(captured!.system).toContain(body(slugOf(DEPENDENCY)));
    expect(vi.mocked(emitUsageEvent).mock.calls.map(([e]) => (e as { skillLabel?: string | null }).skillLabel)).toEqual([DEPENDENCY]);
  });

  it("the injected skills and the mounted skill share ONE inline budget: their text together stays within it", async () => {
    const skillBytes = async (withInjected: boolean, withMount: boolean) => {
      const injectedSkills = await makeInjectedSkillSet(withInjected ? { skillIds: [DEPENDENCY], recommendedSkillIds: HOST_SIDE } : {});
      await withActorContext(actor, () =>
        runSkillAwareDeterministicLlmTask({ provider: "anthropic", system: "BASE", user: "u", injectedSkills, extraTools: withMount ? [ownMount()] : [], stepToolPolicy: { kind: "declared", tools: [] } }),
      );
      return Buffer.byteLength(captured!.system.slice("BASE".length), "utf8");
    };
    const injectedAlone = await skillBytes(true, false);
    const mountAlone = await skillBytes(false, true);
    // Each fits the budget alone; both together do not.
    const budget = injectedAlone + Math.floor(mountAlone / 2);
    process.env.CINATRA_INLINE_SKILL_BUDGET_BYTES = String(budget);
    expect(await skillBytes(true, true)).toBeLessThanOrEqual(budget);
  });
});
