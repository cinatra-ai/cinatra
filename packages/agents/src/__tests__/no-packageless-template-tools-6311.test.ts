// cinatra#6311: no MCP tool writes an `agent_templates` row outside the
// package, review and install road. The old `agent_compile` / `agent_save`
// tools (a text turned into a template row with no package) and
// `agent_template_duplicate` (a copy of a row with no package) are removed:
// they are neither in the handler maps the MCP server registers, nor in the
// tool metadata, nor in the authz inventory. The MCP handler modules call
// `createAgentTemplate` nowhere; a new agent row comes only through the
// package import road (`importAgentTemplateCore`).

import { describe, it, expect, vi } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

vi.mock("server-only", () => ({}));

vi.mock("../store", () => ({
  readAgentTemplateById: vi.fn(),
  deleteAgentTemplate: vi.fn(),
  readAgentRuns: vi.fn(),
  readAgentRunsByTemplate: vi.fn(),
  readAgentRunById: vi.fn(),
  readAgentTemplates: vi.fn(),
  updateAgentTemplate: vi.fn(),
  createAgentTemplate: vi.fn(),
  readAgentRunMessages: vi.fn(),
  readRunCoOwners: vi.fn().mockResolvedValue([]),
  updateAgentRun: vi.fn(),
  createAgentRun: vi.fn(),
  deleteAgentRun: vi.fn(),
  readAgentTemplatesByOrg: vi.fn(),
}));

vi.mock("../auth-policy", () => ({
  enforceRunAccess: vi.fn(),
  actorContextFromMcpRequest: vi.fn(),
}));

vi.mock("@/lib/authz", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/authz")>();
  return {
    ...original,
    can: vi.fn(),
    logAuditEvent: vi.fn(),
  };
});

vi.mock("@/lib/auth-session", () => ({
  getAuthSession: vi.fn().mockResolvedValue(null),
  isPlatformAdmin: vi.fn().mockReturnValue(false),
}));

vi.mock("@/lib/better-auth-db", () => ({
  readTeamsForUser: vi.fn().mockResolvedValue([]),
  readProjectsForUser: vi.fn().mockResolvedValue([]),
}));

// Stub all other heavy deps that get pulled in via the handler module
vi.mock("@/lib/background-jobs", () => ({ enqueueBackgroundJob: vi.fn(), BACKGROUND_JOB_NAMES: {} }));
vi.mock("@/lib/mcp-pagination", () => ({ decodeCursor: vi.fn(() => 0), buildListPage: vi.fn((items: unknown) => items) }));
vi.mock("../trigger-service", () => ({ resolveTriggerConfig: vi.fn(), updateTriggerConfig: vi.fn(), deleteTriggerConfig: vi.fn(), triggerAgentManually: vi.fn() }));
vi.mock("../compiler", () => ({ compileWorkflow: vi.fn() }));
vi.mock("../wayflow-url", () => ({
  resolveWayflowUrl: vi.fn(),
  WAYFLOW_UNDICI_TIMEOUT_MS: 60_000,
  AGENT_RUN_TIMEOUT_MAX_SECONDS: 86_400,
}));
vi.mock("../zip-helpers", () => ({ createZipBuffer: vi.fn() }));
vi.mock("../validate-agent-json", () => ({ validateOasAgentJson: vi.fn() }));
vi.mock("../oas-compiler", () => ({ compileOasAgentJson: vi.fn() }));
vi.mock("../verdaccio/client", () => ({ deleteAgentPackageVersion: vi.fn(), deprecateAgentPackageVersion: vi.fn(), publishAgentPackage: vi.fn(), publishAgentPackageFromGitDir: vi.fn() }));
vi.mock("../install-from-package", () => ({ installAgentFromPackage: vi.fn() }));
vi.mock("@cinatra-ai/registries", () => ({ isSafePathSegment: (s: unknown): boolean => typeof s === "string" && s !== "." && s !== ".." && /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9-])?$/.test(s), assertSafePathSegment: (s: unknown, label = "path segment"): void => { const ok = typeof s === "string" && s !== "." && s !== ".." && /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9-])?$/.test(s); if (!ok) throw new Error("unsafe " + label + ": " + JSON.stringify(s)); }, listAgentPackages: vi.fn() }));
vi.mock("../verdaccio/publish-metadata", () => ({ derivePublishMetadataFromSnapshot: vi.fn() }));
vi.mock("@cinatra-ai/skills", () => ({ upsertSkill: vi.fn(), parseFrontmatter: vi.fn(() => ({ frontmatter: {}, body: "" })) }));
vi.mock("@cinatra-ai/objects", () => ({ createDeterministicObjectsClient: vi.fn() }));
vi.mock("../review-task-actions", () => ({ approveReviewTaskInternal: vi.fn() }));
vi.mock("@/lib/primitive-handlers", () => ({ collectAllPrimitiveHandlers: vi.fn(() => ({})) }));
vi.mock("../agent-runtime-mount", () => ({ resolveAgentRuntimeMountDir: vi.fn(), resolveDevExtensionSourceRoot: vi.fn() }));

const REMOVED = ["agent_compile", "agent_save", "agent_template_duplicate"] as const;
const REPO_ROOT = resolve(__dirname, "../../../..");

describe("cinatra#6311: no MCP tool writes an agent row without a package", () => {
  it("the agents handler maps do not register the removed tools", async () => {
    const mod = await import("../mcp/handlers");
    const names = [
      ...Object.keys(mod.createAgentBuilderPrimitiveHandlers()),
      ...Object.keys(mod.createAgentsPrimitiveHandlers()),
    ];
    expect(names).toContain("agent_run");
    for (const name of REMOVED) expect(names, name).not.toContain(name);
  });

  it("the tool metadata does not describe the removed tools", async () => {
    const { AGENT_BUILDER_TOOL_META, AGENTS_TOOL_META } = await import("../mcp/schemas");
    for (const name of REMOVED) {
      expect(Object.keys(AGENT_BUILDER_TOOL_META), name).not.toContain(name);
      expect(Object.keys(AGENTS_TOOL_META), name).not.toContain(name);
    }
  });

  it("the authz inventory does not list the removed tools", () => {
    const inventory = readFileSync(join(REPO_ROOT, "src/lib/authz/__generated__/inventory.json"), "utf8");
    const augment = readFileSync(join(REPO_ROOT, "src/lib/authz/inventory-augment.ts"), "utf8");
    for (const name of REMOVED) {
      expect(inventory, name).not.toContain(`"${name}"`);
      expect(augment, name).not.toMatch(new RegExp(`^\\s*${name}:`, "m"));
    }
  });

  it("no MCP handler module of the agents package calls createAgentTemplate", () => {
    const dir = join(REPO_ROOT, "packages/agents/src/mcp");
    const files = readdirSync(dir).filter((f) => f.endsWith(".ts"));
    expect(files).toContain("handlers.ts");
    for (const f of files) {
      const src = readFileSync(join(dir, f), "utf8");
      expect(src, f).not.toMatch(/\bcreateAgentTemplate\s*\(/);
    }
  });
});
