// cinatra#6311: no MCP tool writes an `agent_templates` row outside the
// package, review and install road. The old `agent_compile` / `agent_save`
// tools (a text turned into a template row with no package) and
// `agent_template_duplicate` (a copy of a row with no package) are removed:
// they are neither in the handler maps the MCP server registers, nor in the
// tool metadata, nor in the authz inventory.
//
// The property is then proven by behaviour. Every registered agents tool is
// followed through the functions it calls (its handler and the helpers of the
// MCP modules, transitively) to the roads that write a row from content the
// caller supplies: the store's `createAgentTemplate`, the seed writer
// `createLocalAgentTemplateVersion`, the archive import (`importAgent*`) and
// the loader imports (`ensureAgentPackage*`). Each tool found is run with a
// package-less write and must refuse it with nothing written; the same tool
// with a named package must reach the row write (so the refusal is the
// product's, not the harness's).
//
// Stated limit: the registry install roads (`installAgentFromPackage`, the
// install pipeline) are not followed: they take a published package NAME as a
// required input and read the row from that package, which is the package,
// review and install road itself. Tools registered outside the agents package
// are not walked: no module outside it calls these roads except the two boot
// loaders of files on disk, which are not tools. The tools the registry adds
// for each published agent start runs and are not walked either. The walk reads
// the functions of the MCP modules; a helper elsewhere in the package counts
// when its own name is one of the roads.
//
// The package names below are made up and occur nowhere in core.

import { describe, it, expect, vi, beforeEach } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createZipBuffer } from "../zip-helpers";

const PKG = "@quillbrook-labs/tally-sketch-agent";

vi.mock("server-only", () => ({}));
// The registry's other registrations (a run tool per published agent, the
// discovery surfaces) read the database; the tool maps are what is checked.
vi.mock("../mcp/agent-tools-registry", () => ({ registerPublishedAgentTools: vi.fn(async () => {}) }));
vi.mock("../mcp/discovery", () => ({ registerAgentBuilderDiscovery: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: () => {
    throw new Error("redirect() must not be reached with { redirect: false }");
  },
}));

const { createTemplate, updateTemplate, createVersion, readTemplateByName } = vi.hoisted(() => ({
  createTemplate: vi.fn(async (..._a: unknown[]) => {}),
  updateTemplate: vi.fn(async (..._a: unknown[]) => {}),
  createVersion: vi.fn(async (..._a: unknown[]) => {}),
  readTemplateByName: vi.fn(async (..._a: unknown[]) => null as { id: string } | null),
}));

vi.mock("../store", () => ({
  readAgentTemplateById: vi.fn(),
  deleteAgentTemplate: vi.fn(),
  readAgentRuns: vi.fn(),
  readAgentRunsByTemplate: vi.fn(),
  readAgentRunById: vi.fn(),
  readAgentTemplates: vi.fn(),
  readAgentTemplateByPackageName: (...a: unknown[]) => readTemplateByName(...a),
  updateAgentTemplate: async (...a: unknown[]) =>
    (await updateTemplate(...a)) ?? { id: (a as [string])[0] },
  createAgentTemplate: (...a: unknown[]) => createTemplate(...a),
  createAgentVersion: (...a: unknown[]) => createVersion(...a),
  updateAgentTemplateOrigin: vi.fn(async () => {}),
  setAgentTemplatePackageName: vi.fn(),
  readAgentRunMessages: vi.fn(),
  readRunCoOwners: vi.fn().mockResolvedValue([]),
  updateAgentRun: vi.fn(),
  createAgentRun: vi.fn(),
  deleteAgentRun: vi.fn(),
  readAgentTemplatesByOrg: vi.fn(),
}));

vi.mock("../agent-template-identity", async () => {
  const { identityClaimMockFrom } = await import("./helpers/identity-claim-mock");
  return identityClaimMockFrom((n: string) => readTemplateByName(n) as never);
});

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
  requireAdminSession: vi.fn().mockResolvedValue({
    user: { id: "u-admin" },
    session: { activeOrganizationId: "org-1" },
  }),
}));

vi.mock("@/lib/better-auth-db", () => ({
  readTeamsForUser: vi.fn().mockResolvedValue([]),
  readProjectsForUser: vi.fn().mockResolvedValue([]),
}));

// The import road's collaborators outside the row write. No package here has an
// install record.
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionsByPackageName: vi.fn(async () => []),
}));
vi.mock("@cinatra-ai/extensions/destination-resolver", () => ({
  resolvePublishDestination: async () => ({ registryUrl: "https://registry.test" }),
}));
vi.mock("@/lib/instance-identity-store", () => ({ readInstanceIdentity: () => null }));
vi.mock("@cinatra-ai/extensions/license-detection", () => ({
  detectSpdxLicense: async () => ({ tier: "permissive", spdxId: "Apache-2.0" }),
  LicenseDetectionRejectedError: class extends Error {},
  LicenseAcknowledgementRequiredError: class extends Error {},
}));
vi.mock("@cinatra-ai/extensions/permissions-actions", () => ({
  setExtensionInstaller: vi.fn(async () => ({ ok: true })),
  saveExtensionAccessPolicy: vi.fn(async () => ({ ok: true })),
  addExtensionCoOwner: vi.fn(async () => ({ ok: true })),
}));
vi.mock("../materialize-agent-package", () => ({
  withGlobalExtensionLifecycleLock: (fn: () => unknown) => fn(),
}));
vi.mock("../publish-template", () => ({ publishAgentTemplateAndBindVersion: vi.fn() }));

// The real compiler returns a package identity only from a readable sibling
// manifest; the stand-in reads the staged package.json the same way.
async function stagedManifestName(oasSourcePath?: string): Promise<string | null> {
  if (!oasSourcePath) return null;
  const { readFile } = await import("node:fs/promises");
  const { dirname, join: joinPath } = await import("node:path");
  for (const candidate of [
    joinPath(dirname(oasSourcePath), "..", "package.json"),
    joinPath(dirname(oasSourcePath), "package.json"),
  ]) {
    try {
      const parsed = JSON.parse(await readFile(candidate, "utf8")) as { name?: unknown };
      return typeof parsed.name === "string" ? parsed.name : null;
    } catch {
      // try the next candidate, as the real sibling read does
    }
  }
  return null;
}
vi.mock("../oas-compiler", () => ({
  isCompiledPublishRows: () => false,
  compileOasAgentJson: async (opts: { oasSourcePath?: string }) => ({
    ok: true,
    value: {
      approvalPolicy: { steps: [] },
      inputSchema: { type: "object", properties: {} },
      outputSchema: null,
      prompt: null,
      packageName: await stagedManifestName(opts.oasSourcePath),
      packageVersion: "0.2.0",
      agentDependencies: {},
      type: "leaf",
      compiledPlan: [],
      hitlScreens: [],
      llmConfig: null,
      toolboxes: [],
      agentSpecVersion: "26.1.0",
      triggerMode: "full",
      gatedSteps: [],
      cinatraConfig: null,
    },
  }),
}));

// Stub the other heavy deps that get pulled in via the handler module.
vi.mock("@/lib/background-jobs", () => ({ enqueueBackgroundJob: vi.fn(), BACKGROUND_JOB_NAMES: {} }));
vi.mock("@/lib/mcp-pagination", () => ({ decodeCursor: vi.fn(() => 0), buildListPage: vi.fn((items: unknown) => items) }));
vi.mock("../trigger-service", () => ({ resolveTriggerConfig: vi.fn(), updateTriggerConfig: vi.fn(), deleteTriggerConfig: vi.fn(), triggerAgentManually: vi.fn() }));
vi.mock("../compiler", () => ({ compileWorkflow: vi.fn() }));
vi.mock("../wayflow-url", () => ({
  resolveWayflowUrl: vi.fn(),
  WAYFLOW_UNDICI_TIMEOUT_MS: 60_000,
  AGENT_RUN_TIMEOUT_MAX_SECONDS: 86_400,
}));
vi.mock("../validate-agent-json", () => ({ validateOasAgentJson: vi.fn() }));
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
const MCP_DIR = join(REPO_ROOT, "packages/agents/src/mcp");

/** The roads that write an `agent_templates` row from content the caller
 *  supplies (see the header). */
const ROW_WRITE_ROAD = /^(?:createAgentTemplate|createLocalAgentTemplateVersion|importAgent\w*|ensureAgentPackage\w*)$/;

/** Each top-level function of the agents MCP modules with the source of its
 *  body (up to the next top-level function). */
function mcpModuleFunctions(): Map<string, string> {
  const fns = new Map<string, string>();
  const decl = /^(?:export\s+)?(?:async\s+)?function\s*\*?\s*(\w+)\s*[(<]|^(?:export\s+)?const\s+(\w+)\s*=\s*(?:async\s*)?(?:\([^)]*\)|\w+)\s*(?::[^=]+)?=>/gm;
  for (const f of readdirSync(MCP_DIR).filter((n) => n.endsWith(".ts"))) {
    const src = readFileSync(join(MCP_DIR, f), "utf8");
    const starts = [...src.matchAll(decl)].map((m) => ({ name: (m[1] ?? m[2])!, at: m.index! }));
    starts.forEach((s, i) => {
      const body = src.slice(s.at, i + 1 < starts.length ? starts[i + 1]!.at : src.length);
      fns.set(s.name, (fns.get(s.name) ?? "") + body);
    });
  }
  return fns;
}

/** The names a piece of source calls (comments left out). */
function calledNames(src: string): Set<string> {
  const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/.*$/gm, "$1");
  return new Set([...code.matchAll(/\b([A-Za-z_$][\w$]*)\s*(?:<[^<>()]*>)?\s*\(/g)].map((m) => m[1]!));
}

/** The registered tool maps. A call into one dispatches to a registered tool,
 *  and every registered tool is checked on its own, so the walk does not
 *  expand them. */
const TOOL_MAPS = new Set([
  "createAgentBuilderPrimitiveHandlers",
  "createAgentsPrimitiveHandlers",
  "createExtensionCreationRequestHandlers",
]);

/** The row-write roads a registered tool reaches: its handler's source, then
 *  every MCP-module function it calls, transitively. */
function rowWriteRoadsOf(handler: (req: unknown) => unknown, fns: Map<string, string>): string[] {
  const seen = new Set<string>();
  const roads = new Set<string>();
  const queue = [...calledNames(handler.toString())];
  while (queue.length > 0) {
    const name = queue.pop()!;
    if (seen.has(name)) continue;
    seen.add(name);
    if (ROW_WRITE_ROAD.test(name)) roads.add(name);
    const body = TOOL_MAPS.has(name) ? undefined : fns.get(name);
    if (body) queue.push(...calledNames(body));
  }
  return [...roads].sort();
}

/** An archive whose package.json carries `name` as it is (`undefined` leaves
 *  the field out). */
function archiveNamed(name: unknown): string {
  return createZipBuffer([
    {
      name: "cinatra/oas.json",
      content: JSON.stringify({ agentspec_version: "26.1.0", component_type: "Flow", name: "Tally Sketch Agent" }),
    },
    { name: "manifest.json", content: JSON.stringify({ version: 1 }) },
    {
      name: "package.json",
      content: JSON.stringify({ name, version: "0.2.0", license: "Apache-2.0", cinatra: { type: "flow" } }),
    },
  ]).toString("base64");
}

function archive(pkgName: string | null): string {
  const files = [
    {
      name: "cinatra/oas.json",
      content: JSON.stringify({ agentspec_version: "26.1.0", component_type: "Flow", name: "Tally Sketch Agent" }),
    },
    { name: "manifest.json", content: JSON.stringify({ version: 1 }) },
  ];
  if (pkgName !== null) {
    files.push({
      name: "package.json",
      content: JSON.stringify({ name: pkgName, version: "0.2.0", license: "Apache-2.0", cinatra: { type: "flow" } }),
    });
  }
  return createZipBuffer(files).toString("base64");
}

const actor = { actorType: "user" as const, source: "mcp" as const, userId: "u-admin", platformRole: "platform_admin" };
const request = (primitiveName: string, input: Record<string, unknown>) => ({
  primitiveName,
  input,
  actor,
  mode: "deterministic" as const,
});

/** For each tool that reaches a row-write road: a write without a package and
 *  the same write with one. A new tool that reaches such a road fails the list
 *  check below until it gets an entry here and passes the behaviour check. */
const PACKAGELESS_WRITES: Record<string, { packageless: () => Record<string, unknown>; packaged: () => Record<string, unknown> }> = {
  agent_import: {
    packageless: () => ({ zipBase64: archive(null) }),
    packaged: () => ({ zipBase64: archive(PKG) }),
  },
};

/** Every form of a missing package name. Only `@vendor/slug` is a package
 *  identity; each other form must be refused like a missing one. */
const NOT_A_PACKAGE_NAME: Array<[string, unknown]> = [
  ["no name field", undefined],
  ["a number", 7],
  ["an empty name", ""],
  ["a blank name", "   "],
  ["an unscoped name", "tally-sketch-agent"],
  ["a scope with no slug", "@quillbrook-labs"],
  ["an empty slug", "@quillbrook-labs/"],
  ["an empty scope", "@/tally-sketch-agent"],
  ["a second slash", "@quillbrook-labs/tally/sketch"],
  ["upper case letters", "@Quillbrook-Labs/Tally-Sketch-Agent"],
  ["no at sign", "quillbrook-labs/tally-sketch-agent"],
  ["a blank after the slug", "@quillbrook-labs/tally-sketch-agent "],
];

type ToolHandler = (req: unknown) => Promise<unknown>;

/** The tools the agents MCP registry registers (mcp/registry.ts). */
async function registeredTools(): Promise<Record<string, ToolHandler>> {
  const mod = await import("../mcp/handlers");
  const proposals = await import("../mcp/extension-creation-request-handlers");
  return {
    ...(mod.createAgentsPrimitiveHandlers() as unknown as Record<string, ToolHandler>),
    ...mod.createAgentBuilderPrimitiveHandlers(),
    ...(proposals.createExtensionCreationRequestHandlers() as unknown as Record<string, ToolHandler>),
  };
}

beforeEach(() => {
  createTemplate.mockClear();
  updateTemplate.mockClear();
  createVersion.mockClear();
  readTemplateByName.mockReset();
  readTemplateByName.mockResolvedValue(null);
});

describe("cinatra#6311: no MCP tool writes an agent row without a package", () => {
  it("the agents handler maps do not register the removed tools", async () => {
    const names = Object.keys(await registeredTools());
    expect(names).toContain("agent_run");
    for (const name of REMOVED) expect(names, name).not.toContain(name);
  });

  it("the tools walked here are the tools the agents MCP registry registers", async () => {
    const { registerAgentBuilderPrimitives } = await import("../mcp/registry");
    const registered: string[] = [];
    await registerAgentBuilderPrimitives({
      registerTool: (name: string) => {
        registered.push(name);
      },
    } as never);
    expect(registered.sort()).toEqual(Object.keys(await registeredTools()).sort());
    for (const name of REMOVED) expect(registered, name).not.toContain(name);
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

  it("the tools that reach a row-write road are exactly the ones whose package-less write is checked", async () => {
    const fns = mcpModuleFunctions();
    // The walk follows a tool into the MCP helpers it calls.
    expect(fns.has("handleAgentBuilderImport")).toBe(true);
    const writers = Object.entries(await registeredTools())
      .filter(([, handler]) => rowWriteRoadsOf(handler, fns).length > 0)
      .map(([name]) => name)
      .sort();
    expect(writers).toEqual(Object.keys(PACKAGELESS_WRITES).sort());
  });

  it.each(NOT_A_PACKAGE_NAME)(
    "agent_import refuses a package.json with %s and writes nothing",
    async (_form, name) => {
      const handler = (await registeredTools())["agent_import"]!;
      const result = (await handler(request("agent_import", { zipBase64: archiveNamed(name) }))) as { error?: string };
      expect(result.error ?? "").toMatch(/no package name/);
      expect(createTemplate).not.toHaveBeenCalled();
      expect(updateTemplate).not.toHaveBeenCalled();
      expect(createVersion).not.toHaveBeenCalled();
    },
  );

  for (const [tool, writes] of Object.entries(PACKAGELESS_WRITES)) {
    it(`${tool} refuses a write without a package and writes nothing`, async () => {
      const handler = (await registeredTools())[tool]!;
      const result = (await handler(request(tool, writes.packageless()))) as { error?: string };
      expect(result.error ?? "").toMatch(/no package name/);
      expect(createTemplate).not.toHaveBeenCalled();
      expect(updateTemplate).not.toHaveBeenCalled();
      expect(createVersion).not.toHaveBeenCalled();
    });

    it(`${tool} with a named package reaches the row write under that package`, async () => {
      const handler = (await registeredTools())[tool]!;
      const result = (await handler(request(tool, writes.packaged()))) as { error?: string };
      expect(result.error).toBeUndefined();
      expect(createTemplate).toHaveBeenCalledTimes(1);
      expect((createTemplate.mock.calls[0]![0] as { packageName?: unknown }).packageName).toBe(PKG);
    });
  }
});

describe("the chat prompt follows the removed tools (cinatra#6311)", () => {
  it("the extension implementation policy names none of the removed tools and still names the package-authoring tools", async () => {
    const { buildExtensionImplementationConfirmationPolicy } = await import(
      "@/app/api/chat/extension-confirmation"
    );
    const policy = buildExtensionImplementationConfirmationPolicy();
    for (const name of REMOVED) expect(policy).not.toContain(name);
    expect(policy).toContain("agent_source_write_files");
    expect(policy).toContain("agent_registry_publish");
  });
});
