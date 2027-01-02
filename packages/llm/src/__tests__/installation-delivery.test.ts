import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { makeInjectedSkillSet } from "../../tests/__helpers__/injected-skills";
import { buildSkillTools, deliverInjectedSkillsInline, readSkillContent } from "../tools/skills";
import { HostedShellSkillDelivery, AnthropicContainerSkillDelivery } from "../tools/skill-delivery";

vi.mock("@/lib/postgres-config", () => ({ postgresSchema: "example", getPostgresConnectionString: () => "" }));
vi.mock("@/lib/postgres-async", () => ({
  runPostgresQueriesAsync: async ({ queries }: { queries: { values: string[][] }[] }) => {
    expect(queries[0].values[1]).toEqual([id]);
    return [{ rows: ["A", "B", "no-file"].map(org => ({
      idx: 1, status: "active", organizationId: org, ownerLevel: "organization", ownerId: org, has_entries: true,
      payload: org === "no-file" ? { ...row("A"), sourcePath: undefined } : row(org),
    })) }];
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
// Loaded in a hook so that a tree without the module fails by an assertion.
let loaded: typeof import("@cinatra-ai/skills/run-skill") | null = null;
beforeAll(async () => {
  const specifier = "@cinatra-ai/skills/run-skill";
  loaded = await import(/* @vite-ignore */ specifier).catch(() => null);
});
function runSkill(): typeof import("@cinatra-ai/skills/run-skill") {
  expect(loaded?.withRunSkillOrganization, "the run-skill module").toBeTypeOf("function");
  return loaded!;
}
const hideSummary = vi.hoisted(() => vi.fn(() => false));
vi.mock("@cinatra-ai/skills/mcp-client", () => ({
  createDeterministicSkillsClient: () => ({
    installed: { get: async () => {
      if (hideSummary()) return null;
      const selected = await loaded?.runSkillEntry(row("B"));
      return selected ? { ...selected, installationEntry: true } : row("B");
    } },
  }),
}));

const id = "@test/guide:main";
const body = (org: string) => `Instructions ${org} [guide](references/guide.md)`;
const inA = <T>(fn: () => T) => runSkill().withRunSkillOrganization("A", fn);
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
afterEach(() => { hideSummary.mockReset(); });

// red-first-expect: the run-skill module
it("stops delivery for a missing installation before choosing a provider copy", async () => {
  hideSummary.mockReturnValue(true);
  const deliver = () => new AnthropicContainerSkillDelivery().deliver({ skillIds: [id] });
  await expect(runSkill().withRunSkillOrganization("C", deliver)).rejects.toMatchObject({ code: "SKILL_NOT_INSTALLED" });
});

// red-first-expect: the run-skill module
it("answers an installation without a skill file like a missing installation", async () => {
  const deliver = () => new AnthropicContainerSkillDelivery().deliver({ skillIds: [id] });
  await expect(runSkill().withRunSkillOrganization("no-file", deliver)).rejects.toMatchObject({ code: "SKILL_NOT_INSTALLED" });
});

// red-first-expect: the run-skill module
it("inlines the run's instructions and references", async () => {
  const set = await makeInjectedSkillSet({ recommendedSkillIds: [id] });
  const delivery = await inA(() => deliverInjectedSkillsInline({ set }));
  expect(delivery.systemContext).toContain("Instructions A");
  expect(delivery.systemContext).toContain("guide A");
  expect(await inA(() => readSkillContent(id))).toBe(body("A"));
});

// red-first-expect: the run-skill module
it("reads the run's files through the local shell after resolution", async () => {
  const [tool] = await inA(() => buildSkillTools({ skillIds: [id] }));
  if (tool.type !== "shell") throw new Error("Missing skill shell");
  const results = await tool.execute({ commands: ["cat /skills/main/SKILL.md", "cat /skills/main/references/guide.md"] });
  expect(results.map(r => r.stdout.trim())).toEqual([body("A"), "guide A"]);
});

// red-first-expect: the run-skill module
it("stages the run's files for the hosted shell", async () => {
  const { tools: [tool] } = await inA(() => new HostedShellSkillDelivery("openai").deliver({ skillIds: [id] }));
  if (tool.type !== "shell") throw new Error("Missing skill shell");
  const files = await tool.stagedSkills![0].resolveFiles();
  expect(files.map(f => f.content)).toEqual([body("A"), "guide A"]);
});
