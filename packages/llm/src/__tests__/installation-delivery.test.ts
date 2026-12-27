import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { withRunSkillOrganization, runSkillEntry } from "@cinatra-ai/skills/run-skill";
import { makeInjectedSkillSet } from "../../tests/__helpers__/injected-skills";
import { buildSkillTools, deliverInjectedSkillsInline, readSkillContent } from "../tools/skills";
import { HostedShellSkillDelivery, AnthropicContainerSkillDelivery } from "../tools/skill-delivery";
import { AnthropicSkillSyncEngine } from "../tools/anthropic-skill-sync-engine";
import { setAnthropicSkillSyncMap, resetAnthropicSkillSyncMap } from "../tools/anthropic-skill-sync-map";

vi.mock("@/lib/postgres-config", () => ({ postgresSchema: "example", getPostgresConnectionString: () => "" }));
vi.mock("@/lib/postgres-async", () => ({
  runPostgresQueriesAsync: async ({ queries }: { queries: { values: string[] }[] }) => {
    const org = queries[0].values[3];
    return [{ rows: [{ idx: 1, own: org === "A" || org === "B" ? row(org) : org === "no-file" ? { ...row("A"), sourcePath: undefined } : null, own_live: true }] }];
  },
}));
vi.mock("@/lib/postgres-schema-init", () => ({}));
vi.mock("@/lib/postgres-sync", () => ({}));
vi.mock("@/lib/database", () => ({}));
vi.mock("@/lib/llm-provider-surfaces", () => ({}));
vi.mock("@cinatra-ai/skills", () => ({
  assertSkillFilePathInsideRoot: vi.fn(),
  parseFrontmatter: (body: string) => ({ body }),
  readSkillFileContent: (file: string) => readFile(file, "utf8"),
}));
const hideSummary = vi.hoisted(() => vi.fn(() => false));
vi.mock("@cinatra-ai/skills/mcp-client", () => ({
  createDeterministicSkillsClient: () => ({
    installed: { get: async () => {
      if (hideSummary()) return null;
      const selected = await runSkillEntry(row("B"));
      return selected ? { ...selected, installationEntry: true } : row("B");
    } },
  }),
}));

const id = "@test/guide:main";
const body = (org: string) => `Instructions ${org} [guide](references/guide.md)`;
const inA = <T>(fn: () => T) => withRunSkillOrganization("A", fn);
let root: string;
function row(org: string) {
  return {
    id, slug: "main", packageId: "verdaccio:@test/guide", name: "Guide", description: org,
    sourcePath: join(root, org, "SKILL.md"), body: body(org), content: body(org),
  };
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "installation-delivery-"));
  for (const org of ["A", "B", "workspace"]) {
    await mkdir(join(root, org, "references"), { recursive: true });
    await writeFile(join(root, org, "SKILL.md"), body(org));
    await writeFile(join(root, org, "references", "guide.md"), `guide ${org}`);
  }
});
afterAll(() => rm(root, { recursive: true, force: true }));
afterEach(() => {
  resetAnthropicSkillSyncMap();
  hideSummary.mockReset();
  vi.unstubAllEnvs();
});

it("stops delivery for a missing installation before choosing a provider copy", async () => {
  hideSummary.mockReturnValue(true);
  const deliver = () => new AnthropicContainerSkillDelivery().deliver({ skillIds: [id] });
  await expect(withRunSkillOrganization("C", deliver)).rejects.toMatchObject({ code: "SKILL_NOT_INSTALLED" });
});

it("answers an installation without a skill file like a missing installation", async () => {
  const deliver = () => new AnthropicContainerSkillDelivery().deliver({ skillIds: [id] });
  await expect(withRunSkillOrganization("no-file", deliver)).rejects.toMatchObject({ code: "SKILL_NOT_INSTALLED" });
});

it("inlines the run's instructions and references", async () => {
  const set = await makeInjectedSkillSet({ recommendedSkillIds: [id] });
  const delivery = await inA(() => deliverInjectedSkillsInline({ set }));
  expect(delivery.systemContext).toContain("Instructions A");
  expect(delivery.systemContext).toContain("guide A");
  expect(await inA(() => readSkillContent(id))).toBe(body("A"));
});

it("reads the run's files through the local shell after resolution", async () => {
  const [tool] = await inA(() => buildSkillTools({ skillIds: [id] }));
  if (tool.type !== "shell") throw new Error("Missing skill shell");
  const results = await tool.execute({ commands: ["cat /skills/main/SKILL.md", "cat /skills/main/references/guide.md"] });
  expect(results.map(r => r.stdout.trim())).toEqual([body("A"), "guide A"]);
});

it("stages the run's files for the hosted shell", async () => {
  const { tools: [tool] } = await inA(() => new HostedShellSkillDelivery("openai").deliver({ skillIds: [id] }));
  if (tool.type !== "shell") throw new Error("Missing skill shell");
  const files = await tool.stagedSkills![0].resolveFiles();
  expect(files.map(f => f.content)).toEqual([body("A"), "guide A"]);
});

it.each(["A", "B", "changed reference"])("checks an upload from %s with no model summary", async variant => {
  const org = variant === "B" ? "B" : "A";
  const engine = new AnthropicSkillSyncEngine(
    { createSkill: async () => ({ skillId: "skill_123", version: "123" }), createSkillVersion: vi.fn() },
    {
      readRow: async () => null, markStale: vi.fn(), markStaleForRemovedCatalogSkills: vi.fn(),
      upsertRow: async row => {
        setAnthropicSkillSyncMap({ resolve: async catalogSkillId => ({
          catalogSkillId, contentHash: row.contentHash, skillId: row.anthropicSkillId, version: row.anthropicVersion,
        }) });
      },
    },
    { isUploadAllowed: () => true },
  );
  const sync = await engine.sync([{
    catalogSkillId: id, name: "Guide", revisionId: "rev", bundleDigest: "bundle", allowAnthropicUpload: true,
    skillMd: await readFile(row(org).sourcePath),
    bundledFiles: [{
      relPath: "references/guide.md",
      bytes: await readFile(join(root, variant === "changed reference" ? "B" : org, "references/guide.md")),
    }],
  }], () => true);
  expect(sync.ok).toBe(true);
  const set = await makeInjectedSkillSet({ recommendedSkillIds: [id] });
  const expected = await inA(() => deliverInjectedSkillsInline({ set }));
  hideSummary.mockReturnValue(true);
  const result = await inA(() => new AnthropicContainerSkillDelivery().deliver({ skillIds: [id] }));
  if (variant === "A") {
    expect(result.tools[0]).toMatchObject({ type: "container_skills", skills: [{ skillId: "skill_123" }] });
    expect(result.systemContext).toContain(`- ${id}`);
  } else {
    expect(result.tools).toEqual([]);
    expect(result.systemContext).toBe(expected.systemContext);
    expect(result.systemContext).toContain("guide A");
    expect(result.exposure[0].deliveryMode).toBe("system_prompt_inline");
  }
});

it("drops the whole fallback when the inline budget cannot fit it", async () => {
  vi.stubEnv("CINATRA_INLINE_SKILL_BUDGET_BYTES", "10");
  setAnthropicSkillSyncMap({ resolve: async () => null });
  const result = await inA(() => new AnthropicContainerSkillDelivery().deliver({ skillIds: [id] }));
  expect(result.systemContext).toBe("");
  expect(result.exposure).toEqual([]);
  expect(result.tools).toEqual([]);
});

it("keeps a synced shared skill without a model summary", async () => {
  hideSummary.mockReturnValue(true);
  setAnthropicSkillSyncMap({ resolve: async catalogSkillId => ({ catalogSkillId, skillId: "skill_123", version: "123" }) });
  const result = await new AnthropicContainerSkillDelivery().deliver({ skillIds: ["shared"] });
  expect(result.tools[0]).toMatchObject({ type: "container_skills" });
  expect(result.systemContext).toContain("- shared");
});
