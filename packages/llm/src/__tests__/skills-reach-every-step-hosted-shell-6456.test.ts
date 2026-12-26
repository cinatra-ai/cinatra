import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, promises as fsp } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { GenerateInput, LlmResponse, LlmTool } from "../types";
import { makeInjectedSkillSet } from "../../tests/__helpers__/injected-skills";
// cinatra#6456, the hosted shell way (a provider that takes skills as a read-only skill reader). Skills always
// reach the step; its tool list governs actions. Through the real orchestration (runSkillAwareDeterministicLlmTask:
// the real hosted shell delivery, the real offer filter) a step with an empty list and a step with a list of data
// tools both receive every skill: the agent's own mounted skill, a skill dependency, the host-side skills
// (assigned, configured by an admin, matched, chosen at run start) and the personal delta. An action tool the list
// does not name is withheld, and a step whose list omits sandbox_execution is not offered the sandbox.

const { installedGetMock } = vi.hoisted(() => ({ installedGetMock: vi.fn() }));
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
    providerId === "openai"
      ? { abiVersion: 1 as const, providerId, createAdapter: async () => ({ provider: "openai" as const, defaultModel: "m", generate, stream: vi.fn() }) }
      : null,
  ),
  getLlmSkillDeliveryAdapterSurface: vi.fn(() => null),
  getLlmProviderSurface: vi.fn(() => null),
  requireLlmProviderSurface: vi.fn(() => {
    throw new Error("no provider surface in this test");
  }),
  listLlmProviderSurfaces: vi.fn(() => []),
  declaredSkillDeliveryTransport: vi.fn(() => ({ kind: "declared", transport: "hosted_shell" })),
}));
vi.mock("@/lib/database", () => ({
  readDefaultLlmProviderFromDatabase: vi.fn(() => "openai"),
  readDefaultImageProviderFromDatabase: vi.fn(() => null),
}));
vi.mock("@cinatra-ai/metric-usage-api", () => ({ emitUsageEvent: vi.fn() }));
vi.mock("@cinatra-ai/skills", () => ({ readSkillFileContent: (p: string) => fsp.readFile(p, "utf8") }));
vi.mock("@cinatra-ai/skills/mcp-client", () => ({
  createDeterministicSkillsClient: () => ({ installed: { get: installedGetMock } }),
}));

import { runSkillAwareDeterministicLlmTask, restrictStepToolOffers } from "../index";
import { createLocalSkillShellTool } from "../tools/skills";
import { withActorContext } from "../actor-context";
import type { ActorContext } from "@/lib/authz/actor-context";

const actor: ActorContext = { principalType: "HumanUser", principalId: "u", organizationId: "o", authSource: "ui", policyVersion: "v2" };
const DEPENDENCY = "@example/made-up-skill:dependency";
const HOST_SIDE = ["assigned", "admin-configured", "matched", "chosen-at-run-start"].map((s) => `@example/made-up-skill:${s}`);
let root: string;
const slugOf = (id: string) => id.split(":")[1]!;
const dirOf = (slug: string) => path.join(root, slug);

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), "skills-every-step-6456-"));
  for (const slug of ["own-skill", ...[DEPENDENCY, ...HOST_SIDE].map(slugOf)]) {
    mkdirSync(dirOf(slug), { recursive: true });
    writeFileSync(path.join(dirOf(slug), "SKILL.md"), `# ${slug}\nBODY-OF-${slug}\n`, "utf8");
  }
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => {
  captured = undefined;
  installedGetMock.mockImplementation(async (id: string) =>
    [DEPENDENCY, ...HOST_SIDE].includes(id)
      ? { id, name: id, slug: slugOf(id), description: "d", sourcePath: path.join(dirOf(slugOf(id)), "SKILL.md") }
      : null,
  );
});

const tool = (name: string) => ({ type: "function" as const, name, description: "d", parameters: { type: "object" as const }, execute: async () => null });
const ownMount = () =>
  createLocalSkillShellTool({
    mountedSkills: [{ id: "own-skill", name: "own-skill", slug: "own-skill", description: "d", sourcePath: path.join(dirOf("own-skill"), "SKILL.md"), directoryPath: dirOf("own-skill") }],
  });
const skillNames = (tools: readonly LlmTool[] | undefined) =>
  (tools ?? []).flatMap((t) => (t.type === "shell" ? t.skills.map((s) => s.name) : [])).sort();
const toolNames = (tools: readonly LlmTool[] | undefined) =>
  (tools ?? []).flatMap((t) => ("name" in t && typeof t.name === "string" ? [t.name] : []));

async function runStep(tools: string[]) {
  const injectedSkills = await makeInjectedSkillSet({
    skillIds: [DEPENDENCY],
    recommendedSkillIds: HOST_SIDE,
    delta: { skillId: "personal:delta", content: "PERSONAL-DELTA-BODY" },
  });
  await withActorContext(actor, () =>
    runSkillAwareDeterministicLlmTask({
      provider: "openai",
      system: "BASE",
      user: "u",
      injectedSkills,
      extraTools: [ownMount(), tool("example_lookup"), tool("example_send")],
      stepToolPolicy: { kind: "declared", tools },
    }),
  );
  return captured!;
}
const EVERY_SKILL = ["own-skill", ...[DEPENDENCY, ...HOST_SIDE].map(slugOf)].sort();

describe("skills reach every model step on the hosted shell way (cinatra#6456)", () => {
  it("a step with an empty list receives every skill and no action tool", async () => {
    const call = await runStep([]);
    expect(skillNames(call.tools)).toEqual(EVERY_SKILL);
    expect(call.system).toContain("PERSONAL-DELTA-BODY");
    expect(toolNames(call.tools)).toEqual([]);
  });

  it("a step with a list of data tools receives every skill and only its data tools", async () => {
    const call = await runStep(["example_lookup"]);
    expect(skillNames(call.tools)).toEqual(EVERY_SKILL);
    expect(call.system).toContain("PERSONAL-DELTA-BODY");
    expect(toolNames(call.tools)).toEqual(["example_lookup"]);
  });

  it("a declared action named like the skill reader's provider-facing name keeps its name, and every skill still arrives as text", async () => {
    const injectedSkills = await makeInjectedSkillSet({ skillIds: [DEPENDENCY], recommendedSkillIds: HOST_SIDE });
    await withActorContext(actor, () =>
      runSkillAwareDeterministicLlmTask({
        provider: "openai",
        system: "BASE",
        user: "u",
        injectedSkills,
        extraTools: [ownMount(), tool("skill_file_read"), tool("example_send")],
        stepToolPolicy: { kind: "declared", tools: ["skill_file_read"] },
      }),
    );
    expect(toolNames(captured!.tools)).toEqual(["skill_file_read"]);
    expect(skillNames(captured!.tools)).toEqual([]);
    for (const slug of EVERY_SKILL) expect(captured!.system).toContain(`BODY-OF-${slug}`);
  });

  it("a step whose list omits sandbox_execution is offered the skill reader but not the sandbox", () => {
    const sandbox = { type: "sandbox_execution", description: "d", execute: async () => [] };
    const reader = ownMount();
    expect(restrictStepToolOffers([reader, sandbox] as never, { kind: "declared", tools: ["example_lookup"] })).toEqual([reader]);
    expect(restrictStepToolOffers([reader, sandbox] as never, { kind: "declared", tools: ["sandbox_execution"] })).toEqual([reader, sandbox]);
  });
});
