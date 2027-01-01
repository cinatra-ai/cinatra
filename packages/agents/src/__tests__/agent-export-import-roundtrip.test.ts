import { identityClaimMockFrom } from "./helpers/identity-claim-mock";
/**
 * agent_export -> agent_import round-trip contract (issue #130).
 *
 * Locks the live MCP export/import surface:
 *   - Canonical-path export: the ZIP carries cinatra/oas.json (the on-disk OAS Flow,
 *     byte-for-byte), manifest.json {version:1}, and the package's REAL
 *     on-disk sidecars (package.json + LICENSE) — exactly the files
 *     importAgentTemplateCore stages for the SPDX license gate and the
 *     upsert-by-packageName path. Without the sidecars the importer's
 *     detectSpdxLicense returns reject/"missing" and every archive is dead on
 *     arrival.
 *   - Round trip: the exported ZIP imports cleanly through the real
 *     agent_import handler (real oas-compiler, real zip-helpers, real
 *     license-detection): first import CREATES a template with
 *     compiler-derived columns (taskSpec from Agent.system_prompt,
 *     inputSchema from StartNode inputs, packageName/packageVersion from
 *     package.json); a second import UPSERTS the same template.
 *   - Fail-explicit fallback: templates without a canonical on-disk OAS
 *     source (no packageName / package missing on disk / unreadable file)
 *     get an explicit { error } — never a ZIP. The old DB-derived shell
 *     (empty nodes / $referenced_components) was silently non-importable.
 *   - Schema doc gate: the agent_export description names cinatra/oas.json
 *     (the entry the importer requires), not agent.json (cinatra#4920).
 *
 * Hermetic: tmp-dir install root; store and host-app seams mocked; the
 * compile/zip/license modules under contract are real.
 *
 * Run: cd packages/agents && pnpm exec vitest run src/__tests__/agent-export-import-roundtrip.test.ts
 */
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, promises, renameSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";

// ---------------------------------------------------------------------------
// Hoisted state shared between vi.mock factories and the tests.
// ---------------------------------------------------------------------------

const state = vi.hoisted(() => ({
  installDir: "",
  templatesById: new Map<string, Record<string, unknown>>(),
  templatesByPackageName: new Map<string, Record<string, unknown>>(),
  createCalls: [] as Array<Record<string, unknown>>,
  updateCalls: [] as Array<{ id: string; patch: Record<string, unknown> }>,
  versionCalls: [] as Array<Record<string, unknown>>,
  installedRows: [] as Array<Record<string, unknown>>,
  afterRead: undefined as ((file: string) => void) | undefined,
}));

// ---------------------------------------------------------------------------
// Controlled seams. The store is an in-memory map; the install dir points at
// a per-test tmp root. Everything the round trip actually exercises
// (oas-compiler, zip-helpers, license-detection, import-agent-core,
// import-export-actions) stays REAL.
// ---------------------------------------------------------------------------

// A test can act right after a file was read, as another writer would.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const readFile = (async (...args: Parameters<typeof actual.readFile>) => {
    const read = await actual.readFile(...args);
    state.afterRead?.(String(args[0]));
    return read;
  }) as typeof actual.readFile;
  return { ...actual, default: { ...actual, readFile }, readFile };
});

vi.mock("../agent-runtime-mount", () => ({
  resolveAgentRuntimeMountDir: () => state.installDir,
  resolveDevExtensionSourceRoot: () => state.installDir,
  readAgentInstallPath: () => state.installDir,
  writeAgentInstallPath: () => {},
}));

// cinatra#3493 — the import half of this round trip is a SUPPLIED INSTALL, so
// it now materializes into the mount above and asks the runtime to mount it.
// There is no runtime in this suite (and an unstubbed client would POST at
// whatever `WAYFLOW_BASE_URL` the environment happens to carry), so the reload
// is a seam here: it answers "mounted", and the round trip keeps asserting what
// it is about — the export/compile/upsert path.
vi.mock("../wayflow-reload-client", () => ({
  triggerWayflowReload: async () => ({
    ok: true,
    report: {
      added: [],
      changed: [],
      removed: [],
      failed: [],
      agents: 1,
      last_reload_at: null,
    },
  }),
}));

vi.mock("../store", () => ({
  readAgentTemplateById: vi.fn(async (id: string) => state.templatesById.get(id) ?? null),
  readAgentTemplateByPackageName: vi.fn(
    async (name: string) => state.templatesByPackageName.get(name) ?? null,
  ),
  createAgentTemplate: vi.fn(async (input: Record<string, unknown>) => {
    state.createCalls.push(input);
    const row = { ...input };
    state.templatesById.set(input.id as string, row);
    if (typeof input.packageName === "string") {
      state.templatesByPackageName.set(input.packageName, row);
    }
    return row;
  }),
  updateAgentTemplate: vi.fn(async (id: string, patch: Record<string, unknown>) => {
    state.updateCalls.push({ id, patch });
    const row = state.templatesById.get(id);
    if (row) Object.assign(row, patch);
    return row ?? null;
  }),
  createAgentVersion: vi.fn(async (version: Record<string, unknown>) => {
    state.versionCalls.push(version);
    return version;
  }),
  updateAgentTemplateOrigin: vi.fn(async () => undefined),
  resolveDefaultOrgId: vi.fn(async () => "org-1"),
}));
vi.mock("../agent-template-identity", async () => ({
  ...(await identityClaimMockFrom((n: string) => (state.templatesByPackageName.get(n) ?? null) as never)),
  // The claim preflight reads the database; publishing here is about the license.
  preflightAgentPublishClaim: vi.fn(async () => null),
}));

// Auth seams: handlers.ts (session reads) + import-export-actions
// (requireAdminSession before importAgentTemplateCore).
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: vi.fn(async () => null),
  isPlatformAdmin: vi.fn(() => false),
  requireAuthSession: vi.fn(),
  requireAdminSession: vi.fn(async () => ({ user: { id: "admin-1" } })),
}));

// The install records the import check looks dependencies up in (cinatra#7018).
// agent_import asks whether the package is installed (cinatra#7738); none is.
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionsByPackageName: vi.fn(async () => []),
  readInstalledExtensionsByPackageNames: vi.fn(async (names: string[]) =>
    new Map(names.map((name) => [name, state.installedRows.filter((row) => row.packageName === name)]))),
}));

// Post-import permission seeding (dynamically imported, best-effort).
vi.mock("@cinatra-ai/extensions/permissions-actions", () => ({
  setExtensionInstaller: vi.fn(async () => ({ ok: true })),
  saveExtensionAccessPolicy: vi.fn(async () => ({ ok: true })),
  addExtensionCoOwner: vi.fn(async () => ({ ok: true })),
}));

// import-agent-core module-level imports that the no-destination path never
// calls but which must be loadable without a host app.
vi.mock("@cinatra-ai/extensions/destination-resolver", () => ({
  resolvePublishDestination: vi.fn(async () => ({ registryUrl: "http://unused" })),
}));
vi.mock("@/lib/instance-identity-store", () => ({
  readInstanceIdentity: () => null,
}));
vi.mock("@cinatra-ai/objects/registry", () => ({
  objectTypeRegistry: { resolve: () => null },
}));
vi.mock("next/navigation", () => ({
  redirect: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Heavy transitive dependencies of mcp/handlers.ts that this test never
// exercises — they only need to be loadable. Mirrors
// agent-source-review-handler.test.ts.
// ---------------------------------------------------------------------------

vi.mock("@cinatra-ai/mcp-client", () => ({
  invokePrimitive: vi.fn(),
  createInProcessPrimitiveTransport: vi.fn(() => ({ invoke: vi.fn() })),
  PrimitiveInvocationError: class PrimitiveInvocationError extends Error {},
}));
vi.mock("@cinatra-ai/llm", () => ({
  getActorContext: () => null,
  getActorContextOrThrow: () => {
    throw new Error("not used");
  },
  withActorContext: (_ctx: unknown, fn: () => unknown) => fn(),
  resolveProviderAdapter: () => null,
  ANTHROPIC_API_LOG_DIRECTORY: "/tmp",
  setAnthropicLoggingEnabled: () => {},
}));
vi.mock("@cinatra-ai/skills", () => ({
  upsertSkill: vi.fn(),
  parseFrontmatter: vi.fn(),
  readLocalPackageSkillContent: vi.fn(),
}));
vi.mock("@cinatra-ai/registries", () => ({ isSafePathSegment: (s: unknown): boolean => typeof s === "string" && s !== "." && s !== ".." && /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9-])?$/.test(s), assertSafePathSegment: (s: unknown, label = "path segment"): void => { const ok = typeof s === "string" && s !== "." && s !== ".." && /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9-])?$/.test(s); if (!ok) throw new Error("unsafe " + label + ": " + JSON.stringify(s)); }, listAgentPackages: vi.fn() }));
vi.mock("@cinatra-ai/objects", () => ({
  createDeterministicObjectsClient: vi.fn(() => ({})),
}));
vi.mock("../compiler", () => ({ compileWorkflow: vi.fn() }));
vi.mock("../wayflow-url", () => ({
  WAYFLOW_UNDICI_TIMEOUT_MS: 60_000,
  resolveWayflowUrl: vi.fn(),
  createWayflowFetch: vi.fn(),
  AGENT_RUN_TIMEOUT_MAX_SECONDS: 86_400,
  WAYFLOW_A2A_TIMEOUT_MS: 60_000,
}));
vi.mock("../verdaccio/client", () => ({
  deleteAgentPackageVersion: vi.fn(),
  deprecateAgentPackageVersion: vi.fn(),
  publishAgentPackage: vi.fn(),
  publishAgentPackageFromGitDir: vi.fn(),
}));
vi.mock("../verdaccio/publish-metadata", () => ({
  derivePublishMetadataFromSnapshot: vi.fn(),
}));
vi.mock("../install-from-package", () => ({ installAgentFromPackage: vi.fn() }));
vi.mock("../review-task-actions", () => ({ approveReviewTaskInternal: vi.fn() }));
vi.mock("../trigger-service", () => ({
  setRunTriggerForActor: vi.fn(),
  getRunTriggerForActor: vi.fn(),
  deleteRunTriggerForActor: vi.fn(),
}));
vi.mock("@/lib/background-jobs", () => ({
  enqueueBackgroundJob: vi.fn(async () => undefined),
  BACKGROUND_JOB_NAMES: { AGENT_BUILDER_EXECUTION: "agent_builder_execution" },
}));
vi.mock("@/lib/primitive-handlers", () => ({
  collectAllPrimitiveHandlers: vi.fn(() => ({})),
}));
vi.mock("@/lib/mcp-pagination", () => ({
  decodeCursor: vi.fn(() => 0),
  buildListPage: vi.fn(() => ({ items: [], nextCursor: null })),
}));
vi.mock("@/lib/better-auth-db", () => ({
  readTeamsForUser: vi.fn(async () => []),
  readProjectsForUser: vi.fn(async () => []),
  readUserById: vi.fn(async () => null),
}));
vi.mock("@/lib/authz", () => ({
  logAuditEvent: vi.fn(async () => undefined),
  POLICY_VERSION: "1.0",
  AuthzError: class extends Error {
    statusCode = 403;
    reason = "denied";
  },
}));
// Who may export is decided elsewhere; here every agent may be read.
vi.mock("../agent-version-access", () => ({
  readAgentAsCaller: async (_actor: unknown, id: string) => {
    const agent = state.templatesById.get(id);
    return agent ? { done: agent } : { error: `Template not found: ${id}` };
  },
}));
vi.mock("../auth-policy", () => ({
  enforceRunAccess: vi.fn(async () => undefined),
}));

// ---------------------------------------------------------------------------
// Modules under test — imported AFTER the vi.mock declarations.
// ---------------------------------------------------------------------------

import { createAgentBuilderPrimitiveHandlers } from "../mcp/handlers";
import { AGENT_BUILDER_TOOL_META } from "../mcp/schemas";
import { createZipBuffer, readZipFiles } from "../zip-helpers";
import { publishAgentPackageFromGitDir } from "../verdaccio/client";
import { __resetRegistryCacheForTests } from "../oas-compiler";
import type { ImportCheck } from "../import-check";
import { checkExtensionFiles, RULES_THAT_REFUSE_ONLY_BEFORE_AN_INSTALLATION } from "../../../extensions/check/src/index.mjs";
import { requireAdminSession } from "@/lib/auth-session";
import { readInstalledExtensionsByPackageNames } from "@cinatra-ai/extensions/canonical-store";
import { SDK_EXTENSIONS_ABI_VERSION } from "@cinatra-ai/sdk-extensions";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const PACKAGE_NAME = "@cinatra-ai/roundtrip-agent";
const PACKAGE_SLUG = "roundtrip-agent";
const SYSTEM_PROMPT = "You are the round-trip test agent.";

/** Minimal VALID OAS Flow: Start -> AgentNode (Agent w/ system_prompt) -> End. */
function buildOasFlow(): Record<string, unknown> {
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id: "roundtrip-flow",
    name: "Roundtrip Agent",
    metadata: { cinatra: { type: "leaf" } },
    inputs: [{ title: "topic", type: "string" }],
    outputs: [],
    start_node: { $component_ref: "startNode" },
    nodes: [
      { $component_ref: "startNode" },
      { $component_ref: "agentStep" },
      { $component_ref: "endNode" },
    ],
    control_flow_connections: [
      {
        component_type: "ControlFlowEdge",
        name: "start-to-agent",
        from_node: { $component_ref: "startNode" },
        to_node: { $component_ref: "agentStep" },
      },
      {
        component_type: "ControlFlowEdge",
        name: "agent-to-end",
        from_node: { $component_ref: "agentStep" },
        to_node: { $component_ref: "endNode" },
      },
    ],
    $referenced_components: {
      startNode: {
        component_type: "StartNode",
        id: "startNode",
        name: "Start",
        inputs: [{ title: "topic", type: "string" }],
        metadata: { cinatra: { required: ["topic"] } },
      },
      agentStep: {
        component_type: "AgentNode",
        id: "agentStep",
        name: "Agent Step",
        agent: { $component_ref: "coreAgent" },
      },
      coreAgent: {
        component_type: "Agent",
        id: "coreAgent",
        name: "Core Agent",
        system_prompt: SYSTEM_PROMPT,
      },
      endNode: {
        component_type: "EndNode",
        id: "endNode",
        name: "End",
        outputs: [{ title: "result", type: "string" }],
      },
    },
  };
}

/** Stage the canonical on-disk source package under the tmp install root. */
function stageCanonicalPackage(): void {
  const rootDir = path.join(state.installDir, "cinatra-ai", PACKAGE_SLUG);
  mkdirSync(path.join(rootDir, "cinatra"), { recursive: true });
  writeFileSync(
    path.join(rootDir, "cinatra", "oas.json"),
    JSON.stringify(buildOasFlow(), null, 2),
  );
  writeFileSync(
    path.join(rootDir, "package.json"),
    JSON.stringify(
      { name: PACKAGE_NAME, version: "1.2.3", license: "MIT" },
      null,
      2,
    ),
  );
  writeFileSync(path.join(rootDir, "LICENSE"), "MIT License\n");
}

function seedTemplate(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const row = {
    id: "tpl-1",
    name: "Roundtrip Agent",
    description: "round-trip fixture",
    sourceNl: "",
    status: "published",
    type: "leaf",
    hitlScreens: [],
    compiledPlan: [],
    inputSchema: { type: "object", properties: {} },
    packageName: PACKAGE_NAME,
    ...overrides,
  };
  state.templatesById.set(row.id as string, row);
  if (typeof row.packageName === "string") {
    state.templatesByPackageName.set(row.packageName, row);
  }
  return row;
}

function buildRequest(primitiveName: string, input: Record<string, unknown>) {
  return {
    primitiveName,
    input,
    actor: { actorType: "user", source: "ui", userId: "u-test" },
    mode: "default",
  };
}

const handlers = createAgentBuilderPrimitiveHandlers();

async function runExport(templateId: string): Promise<Record<string, unknown>> {
  return (await handlers["agent_export"](
    buildRequest("agent_export", { templateId }),
  )) as Record<string, unknown>;
}

async function runImport(zipBase64: string): Promise<Record<string, unknown>> {
  return (await handlers["agent_import"](
    buildRequest("agent_import", { zipBase64 }),
  )) as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

beforeEach(() => {
  __resetRegistryCacheForTests();
  state.installDir = mkdtempSync(path.join(tmpdir(), "agent-export-roundtrip-"));
  state.templatesById.clear();
  state.templatesByPackageName.clear();
  state.createCalls.length = 0;
  state.updateCalls.length = 0;
  state.versionCalls.length = 0;
  state.installedRows.length = 0;
});

afterEach(() => {
  rmSync(state.installDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("agent_export canonical path", () => {
  it.each<[string, string | null]>([
    ["has no package.json", null],
    ["has a package.json without a name", JSON.stringify({ version: "1.2.3", license: "MIT" })],
    ["names another package", JSON.stringify({ name: "@cinatra/another-agent", version: "1.2.3", license: "MIT" })],
  ])("refuses a source package that %s, since its archive would not restore the agent", async (_what, manifest) => {
    stageCanonicalPackage();
    seedTemplate();
    const file = path.join(state.installDir, "cinatra-ai", PACKAGE_SLUG, "package.json");
    if (manifest === null) rmSync(file);
    else writeFileSync(file, manifest);

    const result = await runExport("tpl-1");

    expect(result.error).toContain("has no package.json with that name");
    expect(result.zipBase64).toBeUndefined();
  });

  it("refuses a package name that is not of the form, also when the agent and its package.json agree on it", async () => {
    const name = "@cinatra-ai/Roundtrip-Agent";
    stageCanonicalPackage();
    seedTemplate({ packageName: name });
    const directory = path.join(state.installDir, "cinatra-ai", "Roundtrip-Agent");
    renameSync(path.join(state.installDir, "cinatra-ai", PACKAGE_SLUG), directory);
    writeFileSync(path.join(directory, "package.json"), JSON.stringify({ name, version: "1.2.3", license: "MIT" }));

    const result = await runExport("tpl-1");

    expect(result.error).toContain("has no package.json with that name in the form @vendor/slug");
    expect(result.zipBase64).toBeUndefined();
  });

  it("archives the package.json it checked, also when the file changes during the export", async () => {
    stageCanonicalPackage();
    seedTemplate();
    const file = path.join(state.installDir, "cinatra-ai", PACKAGE_SLUG, "package.json");
    const other = JSON.stringify({ name: "@cinatra/another-agent", version: "1.2.3", license: "MIT" });
    // Another writer replaces package.json right after it was read, through either reader.
    const change = (read: string) => {
      if (read.endsWith(path.join(PACKAGE_SLUG, "package.json"))) writeFileSync(file, other);
    };
    state.afterRead = change;
    const original = promises.readFile;
    const spy = vi.spyOn(promises, "readFile").mockImplementation((async (...args: Parameters<typeof original>) => {
      const read = await original(...args);
      change(String(args[0]));
      return read;
    }) as never);

    const result = await runExport("tpl-1").finally(() => {
      spy.mockRestore();
      state.afterRead = undefined;
    });

    const files = readZipFiles(Buffer.from(result.zipBase64 as string, "base64"));
    expect(JSON.parse(files.get("package.json")!)).toMatchObject({ name: PACKAGE_NAME });
  });

  it("ships cinatra/oas.json byte-for-byte plus manifest + real on-disk sidecars", async () => {
    stageCanonicalPackage();
    seedTemplate();

    const result = await runExport("tpl-1");
    expect(result.error).toBeUndefined();
    expect(typeof result.zipBase64).toBe("string");
    expect(result.fileName).toMatch(/^roundtrip-agent-\d{8}\.zip$/);

    const files = readZipFiles(Buffer.from(result.zipBase64 as string, "base64"));
    expect([...files.keys()].sort()).toEqual([
      "LICENSE",
      "cinatra/oas.json",
      "manifest.json",
      "package.json",
    ]);
    // cinatra/oas.json is the canonical on-disk document, not a DB-derived shell.
    expect(files.has("agent.json")).toBe(false);
    expect(JSON.parse(files.get("cinatra/oas.json")!)).toEqual(buildOasFlow());
    expect(JSON.parse(files.get("manifest.json")!)).toMatchObject({ version: 1 });
    expect(JSON.parse(files.get("package.json")!)).toEqual({
      name: PACKAGE_NAME,
      version: "1.2.3",
      license: "MIT",
    });
  });
});

describe("agent_export -> agent_import round trip", () => {
  it("first import CREATES a template with compiler-derived columns", async () => {
    stageCanonicalPackage();
    seedTemplate();

    const exported = await runExport("tpl-1");
    expect(exported.error).toBeUndefined();

    // Restore on a "fresh instance": no template rows known.
    state.templatesById.clear();
    state.templatesByPackageName.clear();

    const imported = await runImport(exported.zipBase64 as string);
    expect(imported.error).toBeUndefined();
    expect(imported.upserted).toBe(false);
    expect(typeof imported.templateId).toBe("string");

    expect(state.createCalls).toHaveLength(1);
    const created = state.createCalls[0];
    expect(created.packageName).toBe(PACKAGE_NAME);
    expect(created.packageVersion).toBe("1.2.3");
    expect(created.type).toBe("leaf");
    // taskSpec is DERIVED from Agent.system_prompt by the real compiler.
    expect(created.taskSpec).toBe(SYSTEM_PROMPT);
    // inputSchema is DERIVED from the StartNode inputs.
    const inputSchema = created.inputSchema as {
      properties?: Record<string, unknown>;
      required?: string[];
    };
    expect(Object.keys(inputSchema.properties ?? {})).toContain("topic");
    expect(state.versionCalls).toHaveLength(1);
  });

  it("second import UPSERTS the existing template by packageName", async () => {
    stageCanonicalPackage();
    seedTemplate();

    const exported = await runExport("tpl-1");
    expect(exported.error).toBeUndefined();

    state.templatesById.clear();
    state.templatesByPackageName.clear();

    const first = await runImport(exported.zipBase64 as string);
    expect(first.upserted).toBe(false);

    const second = await runImport(exported.zipBase64 as string);
    expect(second.error).toBeUndefined();
    expect(second.upserted).toBe(true);
    expect(second.templateId).toBe(first.templateId);
    // Create ran once; the second pass went through updateAgentTemplate.
    expect(state.createCalls).toHaveLength(1);
    expect(state.updateCalls).toHaveLength(1);
    expect(state.updateCalls[0].id).toBe(first.templateId);
  });

  it("refuses an archive of an installed package and writes no template", async () => {
    stageCanonicalPackage();
    seedTemplate();
    const exported = await runExport("tpl-1");
    const { readInstalledExtensionsByPackageName } = await import(
      "@cinatra-ai/extensions/canonical-store"
    );
    vi.mocked(readInstalledExtensionsByPackageName).mockResolvedValueOnce([{ status: "active" }] as never);

    expect(await runImport(exported.zipBase64 as string)).toEqual({
      error: `Import failed: "${PACKAGE_NAME}" is already installed. Nothing was changed.`,
      check: {
        state: "checked",
        checkedAs: "agent",
        findings: [
          { rule: "manifest.missing", severity: "error", file: "package.json", message: "no cinatra manifest block." },
          {
            rule: "manifest.license-text-not-confirmed",
            severity: "warning",
            file: "LICENSE",
            message:
              "package.json names the license MIT. This file is not the standard text of MIT, so the check cannot confirm the license. It can when a file named LICENSE holds the unchanged text of MIT. This is a hint and refuses nothing.",
          },
          {
            rule: "readme.section-contract",
            severity: "error",
            file: "README.md",
            message:
              'The package has no README.md at its root. Write one by the README contract: one H1, a description paragraph, an optional "## Works with" list and a "## Capabilities" list.',
          },
          // The output "result" of the test package has no source (cinatra#7021).
          {
            rule: "flow.output-without-source",
            severity: "warning",
            file: "cinatra/oas.json",
            message: expect.stringContaining('(OAS-RUNTIME-005): EndNode declares output "result"'),
          },
        ],
        missingDependencies: [],
        sdkVersion: { declared: null, host: SDK_EXTENSIONS_ABI_VERSION, admitsHost: true },
      },
    });
    expect([state.createCalls, state.updateCalls, state.versionCalls]).toEqual([[], [], []]);
  });
});

// ---------------------------------------------------------------------------
// cinatra#2645 — export must repair wayflow-style documents the import
// compiler rejects (absent metadata.cinatra.type + description: null on
// every connection), or the round trip is dead for any such agent.
// ---------------------------------------------------------------------------

const WAYFLOW_PACKAGE_NAME = "@cinatra-ai/wayflow-drafter-agent";
const WAYFLOW_PACKAGE_SLUG = "wayflow-drafter-agent";

/**
 * Structural replica of the real defective export from #2645: a
 * wayflow-style Flow (Start -> LlmNode -> End) whose writer serialized every
 * absent optional description as `null` and omitted `metadata.cinatra.type`.
 */
function buildDefectiveWayflowFlow(): Record<string, unknown> {
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id: "wayflow-drafter",
    name: "Wayflow Drafter",
    description: "Drafts blog posts.",
    metadata: {
      cinatra: {
        label: "Wayflow Drafter",
        summary: "Drafts things.",
        hitlScreens: [],
        packageName: WAYFLOW_PACKAGE_NAME,
        packageSlug: WAYFLOW_PACKAGE_SLUG,
      },
    },
    inputs: [{ type: "string", title: "topic", description: "The topic." }],
    outputs: [{ type: "string", title: "draft", description: "The draft." }],
    start_node: { $component_ref: "start" },
    nodes: [
      { $component_ref: "start" },
      { $component_ref: "draft" },
      { $component_ref: "end" },
    ],
    control_flow_connections: [
      {
        id: "start_to_draft",
        name: "start_to_draft",
        metadata: {},
        description: null,
        from_branch: null,
        component_type: "ControlFlowEdge",
        from_node: { $component_ref: "start" },
        to_node: { $component_ref: "draft" },
      },
      {
        id: "draft_to_end",
        name: "draft_to_end",
        metadata: {},
        description: null,
        from_branch: null,
        component_type: "ControlFlowEdge",
        from_node: { $component_ref: "draft" },
        to_node: { $component_ref: "end" },
      },
    ],
    data_flow_connections: [
      {
        id: "topic_to_draft",
        name: "topic_to_draft",
        metadata: {},
        description: null,
        component_type: "DataFlowEdge",
        source_node: { $component_ref: "start" },
        source_output: "topic",
        destination_node: { $component_ref: "draft" },
        destination_input: "topic",
      },
      {
        id: "draft_to_end_data",
        name: "draft_to_end_data",
        metadata: {},
        description: null,
        component_type: "DataFlowEdge",
        source_node: { $component_ref: "draft" },
        source_output: "output",
        destination_node: { $component_ref: "end" },
        destination_input: "draft",
      },
    ],
    $referenced_components: {
      start: {
        component_type: "StartNode",
        id: "start",
        name: "start",
        description: null,
        inputs: [{ type: "string", title: "topic", description: "The topic." }],
        metadata: { cinatra: { required: ["topic"] } },
      },
      draft: {
        component_type: "LlmNode",
        id: "draft",
        name: "draft",
        description: null,
        prompt_template: "Draft about {{topic}}.",
        inputs: [{ type: "string", title: "topic", description: null }],
        outputs: [{ type: "string", title: "output", description: null }],
      },
      end: {
        component_type: "EndNode",
        id: "end",
        name: "end",
        description: null,
        outputs: [{ type: "string", title: "draft", description: "The draft." }],
      },
    },
  };
}

function stageWayflowStylePackage(): void {
  const rootDir = path.join(state.installDir, "cinatra-ai", WAYFLOW_PACKAGE_SLUG);
  mkdirSync(path.join(rootDir, "cinatra"), { recursive: true });
  writeFileSync(
    path.join(rootDir, "cinatra", "oas.json"),
    JSON.stringify(buildDefectiveWayflowFlow(), null, 2),
  );
  writeFileSync(
    path.join(rootDir, "package.json"),
    JSON.stringify(
      { name: WAYFLOW_PACKAGE_NAME, version: "0.1.0", license: "MIT" },
      null,
      2,
    ),
  );
  writeFileSync(path.join(rootDir, "LICENSE"), "MIT License\n");
}

function collectNullDescriptionPaths(value: unknown, p = ""): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((item, i) => collectNullDescriptionPaths(item, `${p}[${i}]`));
  }
  if (value === null || typeof value !== "object") return [];
  const rec = value as Record<string, unknown>;
  const own = "description" in rec && rec.description === null ? [`${p}.description`] : [];
  return own.concat(
    Object.entries(rec).flatMap(([k, v]) => collectNullDescriptionPaths(v, `${p}.${k}`)),
  );
}

describe("agent_export repairs wayflow-style documents (#2645)", () => {
  it("ships an archive whose cinatra/oas.json carries metadata.cinatra.type and no null descriptions", async () => {
    stageWayflowStylePackage();
    seedTemplate({ id: "tpl-wf", name: "Wayflow Drafter", packageName: WAYFLOW_PACKAGE_NAME });

    const result = await runExport("tpl-wf");
    expect(result.error).toBeUndefined();

    const files = readZipFiles(Buffer.from(result.zipBase64 as string, "base64"));
    const shipped = JSON.parse(files.get("cinatra/oas.json")!) as Record<string, unknown>;
    const cinatra = (shipped.metadata as { cinatra: Record<string, unknown> }).cinatra;
    // Type derived from component_type: Flow -> "flow"; siblings preserved.
    expect(cinatra.type).toBe("flow");
    expect(cinatra.label).toBe("Wayflow Drafter");
    expect(cinatra.packageName).toBe(WAYFLOW_PACKAGE_NAME);
    // No connection (or port/node) ships description: null — the key is ABSENT.
    expect(collectNullDescriptionPaths(shipped)).toEqual([]);
    const edge = (shipped.control_flow_connections as Array<Record<string, unknown>>)[0];
    expect("description" in edge).toBe(false);
    // Minimality: the schema-tolerated from_branch: null is untouched.
    expect(edge.from_branch).toBeNull();
  });

  it("round-trips: the exported archive imports cleanly through the real compile gate", async () => {
    stageWayflowStylePackage();
    seedTemplate({ id: "tpl-wf", name: "Wayflow Drafter", packageName: WAYFLOW_PACKAGE_NAME });

    const exported = await runExport("tpl-wf");
    expect(exported.error).toBeUndefined();

    // Restore on a "fresh instance": no template rows known.
    state.templatesById.clear();
    state.templatesByPackageName.clear();

    const imported = await runImport(exported.zipBase64 as string);
    // Pre-#2645 this failed at importAgentTemplateCore's compile gate with
    // `metadata.cinatra.type: Invalid option` + `description: Invalid input:
    // expected string, received null` on every connection.
    expect(imported.error).toBeUndefined();
    expect(typeof imported.templateId).toBe("string");
    expect(state.createCalls).toHaveLength(1);
    expect(state.createCalls[0].packageName).toBe(WAYFLOW_PACKAGE_NAME);
  });

  it("a document that needs no repair still ships byte-for-byte (#130 contract preserved)", async () => {
    stageCanonicalPackage();
    seedTemplate();

    const result = await runExport("tpl-1");
    expect(result.error).toBeUndefined();
    const files = readZipFiles(Buffer.from(result.zipBase64 as string, "base64"));
    // Exact bytes of the staged on-disk file — no reformat, no key reorder.
    expect(files.get("cinatra/oas.json")).toBe(JSON.stringify(buildOasFlow(), null, 2));
  });
});

describe("agent_export fail-explicit fallback (no DB-derived shell)", () => {
  it("returns an explicit error for templates without a packageName", async () => {
    seedTemplate({ packageName: null });

    const result = await runExport("tpl-1");
    expect(result.zipBase64).toBeUndefined();
    expect(result.error).toMatch(/Export unavailable/);
    expect(result.error).toMatch(/has no packageName/);
    // Actionable: points at the source-authoring pipeline.
    expect(result.error).toMatch(/agent_source_write/);
  });

  it("returns an explicit error when the source package is missing on disk", async () => {
    seedTemplate(); // packageName set, but nothing staged under installDir

    const result = await runExport("tpl-1");
    expect(result.zipBase64).toBeUndefined();
    expect(result.error).toMatch(/Export unavailable/);
    expect(result.error).toMatch(/no on-disk OAS definition found/);
  });

  it("returns an explicit error when the canonical file exists but cannot be read", async () => {
    seedTemplate();
    // Stage oas.json as a DIRECTORY: path resolution succeeds, readFile fails.
    mkdirSync(
      path.join(state.installDir, "cinatra-ai", PACKAGE_SLUG, "cinatra", "oas.json"),
      { recursive: true },
    );

    const result = await runExport("tpl-1");
    expect(result.zipBase64).toBeUndefined();
    expect(result.error).toMatch(/Export unavailable/);
    expect(result.error).toMatch(/could not be read/);
    // Sanitized reason: errno code only — the raw Node fs message (which
    // embeds the absolute host path) must not leak into the MCP error.
    expect(result.error).toContain("(EISDIR)");
    expect(result.error).not.toContain(state.installDir);
  });
});

describe("schema doc drift (#130)", () => {
  it("agent_export description names cinatra/oas.json (the entry agent_import requires), not agent.json", () => {
    const desc = AGENT_BUILDER_TOOL_META["agent_export"].description;
    expect(desc).toContain("cinatra/oas.json");
    expect(desc).not.toContain("agent.json");
  });

  it("agent_import description documents upsert-by-packageName", () => {
    const desc = AGENT_BUILDER_TOOL_META["agent_import"].description;
    expect(desc).toMatch(/upsert/i);
  });
});

// cinatra#6986: no type of license is excluded. Detection runs for real here.
describe("the license entry at import and at publishing", () => {
  type Files = Record<string, string | Buffer>;
  const importWith = (license: unknown, files: Files = {}) =>
    runImport(
      createZipBuffer([
        { name: "cinatra/oas.json", content: JSON.stringify(buildOasFlow()) },
        { name: "manifest.json", content: JSON.stringify({ version: 1 }) },
        { name: "package.json", content: JSON.stringify({ name: PACKAGE_NAME, version: "1.2.3", license }) },
        ...Object.entries(files).map(([name, content]) => ({ name, content })),
      ]).toString("base64"),
    ).then((r) => String(r.error ?? "accepted"), (e: Error) => e.message);

  const publishWith = async (license: unknown, files: Files = {}, before = () => {}) => {
    stageCanonicalPackage();
    const dir = path.join(state.installDir, "cinatra-ai", PACKAGE_SLUG);
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: PACKAGE_NAME, version: "1.2.3", license }));
    rmSync(path.join(dir, "LICENSE"));
    for (const [name, content] of Object.entries(files)) writeFileSync(path.join(dir, name), content);
    before();
    const publish = vi.mocked(publishAgentPackageFromGitDir);
    publish.mockReset();
    publish.mockResolvedValue({ packageName: PACKAGE_NAME, packageVersion: "1.2.3" } as never);
    const result = (await handlers["agent_source_publish"]({
      ...buildRequest("agent_source_publish", { packageSlug: PACKAGE_SLUG, destination: "private" }),
      actor: { actorType: "user", source: "ui", userId: "u-admin", platformRole: "platform_admin" },
    } as never)) as Record<string, unknown>;
    return publish.mock.calls.length > 0 ? "accepted" : String(result.error);
  };

  const ACCEPTED = /^accepted$/;
  it.each<[unknown, RegExp, Files?]>([
    ["BUSL-1.1", ACCEPTED],
    ["MIT OR Apache-2.0", ACCEPTED],
    ["MIT OR GPL-3.0", ACCEPTED],
    ["LicenseRef-Acme-Commercial", ACCEPTED],
    ["SEE LICENSE IN EULA.txt", ACCEPTED, { "EULA.txt": "Terms." }],
    ["SEE LICENSE IN EULA.txt", /"SEE LICENSE IN EULA\.txt".*holds no such file/, { LICENSE: "Terms." }],
    ["SEE LICENSE IN .cinatra-published.json", /cannot hold the license text/, { ".cinatra-published.json": "Terms." }],
    ["UNLICENSED", ACCEPTED, { LICENSE: "Terms." }],
    ["UNLICENSED", /holds no license text/, { LICENSE: " \n" }],
    ["MIT AND GPL-3.0", /MIT AND GPL-3\.0 requires explicit acknowledgement/],
    ["Acme Commercial License", ACCEPTED],
    ["GPL-v3", /GPL-v3 requires explicit acknowledgement/],
    ["MIT OR GPL-v3", ACCEPTED],
    [{ type: "BUSL-1.1", url: "https://example.com" }, ACCEPTED],
    ["MIT OR UNLICENSED", /unclear.*"MIT OR Apache-2\.0"/],
    [["MIT"], /does not name one license.*"MIT OR Apache-2\.0"/],
    ["x".repeat(256), /longer than 255 bytes/],
  ])("decides alike on both roads: %j", async (license, answer, files) => {
    expect(await importWith(license, files)).toMatch(answer);
    expect(await publishWith(license, files)).toMatch(answer);
  });

  it("does not take a symlink for the license text at publishing", async () => {
    stageCanonicalPackage();
    const dir = path.join(state.installDir, "cinatra-ai", PACKAGE_SLUG);
    writeFileSync(path.join(dir, "terms"), "Terms.");
    const link = (name: string) => symlinkSync("terms", path.join(dir, name));
    expect(await publishWith("UNLICENSED", {}, () => link("LICENSE"))).toMatch(/holds no license text/);
    expect(await publishWith("SEE LICENSE IN EULA.txt", {}, () => link("EULA.txt"))).toMatch(/holds no such file/);
  });

  it("exports the license file the entry names, byte for byte", async () => {
    const terms = Buffer.from("\u00a9 M\u00fcller, alle Rechte", "latin1");
    await publishWith("SEE LICENSE IN EULA.txt", { "EULA.txt": terms });
    seedTemplate();
    const zip = Buffer.from((await runExport("tpl-1")).zipBase64 as string, "base64");
    expect(readZipFiles(zip).has("EULA.txt")).toBe(true);
    expect(zip.includes(terms)).toBe(true);
    expect(await runImport(zip.toString("base64")).then((r) => r.error ?? "accepted")).toBe("accepted");
  });

  it("exports nothing when a license file cannot be read", async () => {
    await publishWith("SEE LICENSE IN EULA.txt", { "EULA.txt": "Terms." });
    seedTemplate();
    const read = promises.readFile;
    const denied = vi.spyOn(promises, "readFile").mockImplementation(((file: string, ...rest: []) =>
      path.basename(file) === "EULA.txt" ? Promise.reject(new Error("EACCES")) : read(file, ...rest)) as never);
    const result = await runExport("tpl-1").finally(() => denied.mockRestore());
    expect(result).toEqual({
      error:
        "Export failed: EULA.txt of the package cannot be read, so its license is not known. " +
        "Correct the file or its permissions, then try again.",
    });
  });

  it("does not take a symlink member of the archive for the license text", async () => {
    const zip = createZipBuffer([
      { name: "cinatra/oas.json", content: JSON.stringify(buildOasFlow()) },
      { name: "package.json", content: JSON.stringify({ name: PACKAGE_NAME, version: "1.2.3", license: "UNLICENSED" }) },
      { name: "LICENSE", content: "cinatra/oas.json" },
    ]);
    // The last central directory entry is LICENSE; its external attributes carry the file type.
    zip.writeUInt32LE((0o120777 << 16) >>> 0, zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 38);
    const outcome = await runImport(zip.toString("base64")).then((r) => String(r.error ?? "accepted"), (e: Error) => e.message);
    expect(outcome).toMatch(/entry "LICENSE" is not allowed/);
  });
});

// cinatra#7068: a compressed member was taken for its own content.
describe("agent_import refuses an archive with a compressed member", () => {
  const archive = () =>
    createZipBuffer([
      { name: "cinatra/oas.json", content: JSON.stringify(buildOasFlow()) },
      { name: "package.json", content: JSON.stringify({ name: PACKAGE_NAME, version: "1.2.3", license: "MIT" }) },
      { name: "skills/notes.md", content: "Notes" },
    ]);
  const outcomeOf = (zip: Buffer) =>
    runImport(zip.toString("base64")).then((r) => String(r.error ?? "accepted"), (e: Error) => e.message);
  // A temporary folder that does not exist yet: the first staged file creates it,
  // and the import's own cleaning up leaves it in place.
  let base: string;
  let staging: string;
  beforeEach(() => {
    base = mkdtempSync(path.join(tmpdir(), "zip-7068-"));
    staging = path.join(base, "staging");
    vi.stubEnv("TMPDIR", staging);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  it.each([
    [8, "method 8, deflate"],
    [93, "method 93"],
  ])("names the member and the method (%i), and writes nothing", async (method, words) => {
    // The last member; the ones before it can be read.
    for (const [signature, offset] of [[[0x50, 0x4b, 0x01, 0x02], 10], [[0x50, 0x4b, 0x03, 0x04], 8]] as const) {
      const zip = archive();
      zip.writeUInt16LE(method, zip.lastIndexOf(Buffer.from(signature)) + offset);
      const outcome = await outcomeOf(zip);
      expect(outcome).toContain('"skills/notes.md"');
      expect(outcome).toContain(words);
      expect(existsSync(staging)).toBe(false);
      expect(state.createCalls).toHaveLength(0);
    }
  });

  it("imports the same archive without compression as before", async () => {
    expect(await outcomeOf(archive())).toBe("accepted");
    expect(existsSync(staging)).toBe(true);
  });
});

// cinatra#7018: the answer says what the common check finds; nothing is refused for it.
describe("agent_import reports what the common check finds", () => {
  type Manifest = Record<string, unknown> | string | null;
  const manifest = (cinatra: Record<string, unknown> = {}) => ({
    name: PACKAGE_NAME,
    version: "1.2.3",
    license: "MIT",
    cinatra: { kind: "agent", apiVersion: "cinatra.ai/v1", sdkAbiRange: `^${SDK_EXTENSIONS_ABI_VERSION}`, dependencies: [], ...cinatra },
  });
  const importArchive = (pkg: Manifest, files: Array<{ name: string; content: string }> = []) =>
    runImport(
      createZipBuffer([
        { name: "cinatra/oas.json", content: JSON.stringify(buildOasFlow()) },
        ...(pkg === null ? [] : [{ name: "package.json", content: typeof pkg === "string" ? pkg : JSON.stringify(pkg) }]),
        // The archive carries each file once: a LICENSE of the test takes the place of this one.
        ...(files.some((file) => file.name === "LICENSE") ? [] : [{ name: "LICENSE", content: "MIT License\n" }]),
        ...files,
      ]).toString("base64"),
    );
  const checkOf = async (...archive: Parameters<typeof importArchive>) => {
    const answer = await importArchive(...archive);
    expect(answer.error).toBeUndefined();
    expect(state.createCalls).toHaveLength(1);
    return answer.check as ImportCheck;
  };
  const dependency = (packageName: string, more: Record<string, unknown> = {}) => ({
    packageName,
    kind: "connector",
    edgeType: "runtime",
    requirement: "required",
    versionConstraint: { kind: "semver-range", range: "^1.0.0" },
    ...more,
  });
  const installed = (packageName: string, more: Record<string, unknown> = {}) =>
    state.installedRows.push({ id: packageName, packageName, status: "active", organizationId: null, ...more });

  it("lists every finding of the check, and the draft is there all the same", async () => {
    const files = [
      { name: "tools/run.py", content: "print(1)\n" },
      { name: "skills/", content: "" },
    ];
    const pkg = manifest({ agentDependencies: ["not a map"] });
    const check = await checkOf(pkg, files);
    const expected = checkExtensionFiles(
      [
        { path: "cinatra/oas.json", bytes: Buffer.from(JSON.stringify(buildOasFlow())) },
        { path: "package.json", bytes: Buffer.from(JSON.stringify(pkg)) },
        { path: "LICENSE", bytes: Buffer.from("MIT License\n") },
        { path: "tools/run.py", bytes: Buffer.from("print(1)\n") },
      ],
    ).findings as Array<{ rule: string; severity?: string; file: string; detail: string }>;
    expect(expected.some((finding) => finding.file === "tools/run.py")).toBe(true);
    expect(check).toMatchObject({ state: "checked", checkedAs: "agent" });
    // The check names a finding that blocks nothing "advisory"; one without a severity is an error. The
    // import refuses nothing by the rules that refuse only before an installation, so it calls them warnings (cinatra#7019).
    const blocksNothing = (rule: string, severity?: string) => severity === "advisory" || RULES_THAT_REFUSE_ONLY_BEFORE_AN_INSTALLATION.includes(rule);
    expect(RULES_THAT_REFUSE_ONLY_BEFORE_AN_INSTALLATION).toBeDefined();
    expect(RULES_THAT_REFUSE_ONLY_BEFORE_AN_INSTALLATION).toContain("flow.output-without-source");
    expect(check.findings).toEqual(
      expected.map(({ rule, severity, file, detail }) => ({ rule, severity: blocksNothing(rule, severity) ? "warning" : "error", file, message: detail })),
    );
    expect(new Set(check.findings?.map((finding) => finding.severity))).toEqual(new Set(["error", "warning"]));
    expect(state.createCalls[0]!.status ?? "draft").toBe("draft");
  });

  // A migrations folder is refused in an agent only, so each kind has one finding that no other kind has.
  it.each([
    ["connector", "connector", ["manifest.connector-missing-access-config"]],
    ["no-such-kind", "no-such-kind", ["manifest.kind-missing-or-unknown"]],
    [["agent"], '["agent"]', ["manifest.kind-missing-or-unknown"]],
    ["agent", "agent", ["roles.migrations-dir-declared-in-agent"]],
    [undefined, "agent", ["roles.migrations-dir-declared-in-agent"]],
  ])("judges a package of the kind %j as %s", async (kind, checkedAs, rules) => {
    const check = await checkOf(manifest({ kind, migrationsDir: "migrations" }));
    const telling = ["manifest.connector-missing-access-config", "manifest.kind-missing-or-unknown", "roles.migrations-dir-declared-in-agent"];
    expect(check.checkedAs).toBe(checkedAs);
    expect(check.findings?.map((finding) => finding.rule).filter((rule) => telling.includes(rule))).toEqual(rules);
  });

  it("lists each required dependency that is not installed", async () => {
    installed("@acme/here-connector");
    installed("@acme/own-connector", { organizationId: "org-a" });
    installed("@acme/other-connector", { organizationId: "org-b" });
    installed("@acme/archived-connector", { status: "archived" });
    vi.mocked(requireAdminSession).mockResolvedValueOnce({ user: { id: "admin-1" }, session: { activeOrganizationId: "org-a" } } as never);
    const check = await checkOf(
      manifest({
        dependencies: [
          ...["here", "own", "other", "archived", "absent"].map((name) => dependency(`@acme/${name}-connector`)),
          dependency("@acme/peer-connector", { edgeType: "peer", versionConstraint: { kind: "exact", version: "2.0.0" } }),
          dependency("@acme/wish-connector", { requirement: "optional" }),
        ],
      }),
    );
    expect(check.missingDependencies).toEqual([
      { packageName: "@acme/other-connector", kind: "connector", version: "^1.0.0" },
      { packageName: "@acme/archived-connector", kind: "connector", version: "^1.0.0" },
      { packageName: "@acme/absent-connector", kind: "connector", version: "^1.0.0" },
      { packageName: "@acme/peer-connector", kind: "connector", version: "2.0.0" },
    ]);
  });

  it("says that the dependencies could not be read, never that none is missing", async () => {
    const broken = await checkOf(manifest({ dependencies: [dependency("@acme/a-connector", { edgeType: "sometimes" })] }));
    expect(broken).not.toHaveProperty("missingDependencies");
    expect(broken.dependenciesNotRead).toContain("@acme/a-connector");

    state.createCalls.length = 0;
    state.templatesByPackageName.clear();
    vi.mocked(readInstalledExtensionsByPackageNames).mockRejectedValueOnce(new Error("no database"));
    const unread = await checkOf(manifest({ dependencies: [dependency("@acme/a-connector")] }));
    expect(unread).not.toHaveProperty("missingDependencies");
    expect(unread.dependenciesNotRead).toBe("no database");
  });

  it.each([
    [`^${SDK_EXTENSIONS_ABI_VERSION}`, true],
    ["^1.0.0", false],
    ["whatever", false],
    [undefined, true],
  ])("says whether the SDK version statement %j admits this host", async (sdkAbiRange, admitsHost) => {
    const check = await checkOf(manifest({ sdkAbiRange }));
    expect(check.sdkVersion).toEqual({ declared: sdkAbiRange ?? null, host: SDK_EXTENSIONS_ABI_VERSION, admitsHost });
  });

  it("says that an archive without a package.json was not checked when only its name is missing", async () => {
    // The license file names its license by identifier, so the import refuses
    // the archive for the missing package name alone (cinatra#6311).
    const answer = await importArchive(null, [{ name: "LICENSE", content: "SPDX-License-Identifier: MIT\n" }]);
    expect(answer.error).toContain("declares no package name");
    expect(state.createCalls).toHaveLength(0);
    expect(answer.check).toEqual({ state: "could-not-run", reason: expect.stringContaining("package.json") });
  });

  it.each<[string, Manifest]>([
    ["has no package.json", null],
    ["has a package.json that is no JSON", "{"],
  ])("says that an archive was not checked when it %s", async (_what, pkg) => {
    // The import refuses these archives, because neither the manifest nor the license file names a license.
    const answer = await importArchive(pkg);
    expect(answer.error).toContain("package.json");
    expect(answer.check).toEqual({ state: "could-not-run", reason: expect.stringContaining("package.json") });
  });

  it("says that the check is not complete when it ended before the rules, and keeps its findings", async () => {
    // The import refuses this name; the check says beside the reason how far it got.
    const answer = await importArchive(manifest({ dependencies: [dependency("@acme/absent-connector")] }), [
      { name: "./README.md", content: "# Notes\n" },
    ]);
    expect(answer.error).toContain("./README.md");
    const check = answer.check as ImportCheck;
    expect(check).toMatchObject({ state: "incomplete", findings: [{ rule: "files.unsafe-path", severity: "error", file: "./README.md" }] });
    expect(check.findings).toHaveLength(1);
    expect(check).not.toHaveProperty("checkedAs");
    expect(check.missingDependencies).toHaveLength(1);
  });

  it("says the same of a package.json in other capitals, which the import refuses", async () => {
    const answer = await importArchive(null, [{ name: "Package.json", content: JSON.stringify(manifest()) }]);
    expect(answer.error).toContain("package.json");
    expect(answer.check).toEqual({
      state: "incomplete",
      findings: [{ rule: "manifest.file-name-case", severity: "error", file: "Package.json", message: expect.stringContaining("package.json") }],
    });
  });

  it("says so when a code file cannot be read, and still answers the rest", async () => {
    const check = await checkOf(manifest({ dependencies: [dependency("@acme/absent-connector")], sdkAbiRange: "^1.0.0" }), [
      { name: "src/page.tsx", content: "const = ;" },
    ]);
    expect(check).toMatchObject({ state: "could-not-run", reason: expect.stringContaining("src/page.tsx"), sdkVersion: { admitsHost: false } });
    expect(check).not.toHaveProperty("findings");
    expect(check.missingDependencies).toHaveLength(1);
  });

  it("answers the check beside the reason when the import itself is refused", async () => {
    const answer = await importArchive({ ...manifest({ sdkAbiRange: "^1.0.0" }), license: "GPL-3.0" });
    expect(answer.error).toMatch(/requires explicit acknowledgement/);
    expect(answer.check).toMatchObject({ state: "checked", sdkVersion: { admitsHost: false } });
  });
});
