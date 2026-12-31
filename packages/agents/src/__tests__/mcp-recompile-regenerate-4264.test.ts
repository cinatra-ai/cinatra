/**
 * cinatra#4264 slice A1b: the MCP recompile (`agent_source_compile`) keeps the
 * stored `regenerate` list honest.
 *
 *   - It reads the stored row BEFORE the compile and hands the stored list to
 *     the compile as `retainedRegenerate`, so with no readable sibling manifest
 *     (`none`) the compile checks that list against the NEW flow and a stale
 *     list refuses the whole recompile before the source file is written.
 *   - It asks the compile to report its own sibling read and passes that
 *     reading to `syncCompiledTemplateToDb`, which writes the lifecycle column
 *     per the tri-state projection (write / clear / none).
 *   - A row read that fails refuses the recompile (the list cannot be checked).
 *
 * Harness: `agent-source-compile-gate.test.ts` (the same mocked chain), with
 * the compile, the row read and the DB sync observed.
 *
 * Run: cd packages/agents && pnpm exec vitest run src/__tests__/mcp-recompile-regenerate-4264.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as path from "node:path";
import * as fs from "node:fs/promises";
import * as os from "node:os";

const { mockCompile, mockSync, mockReadTemplate, mockRegisterSkill } = vi.hoisted(() => ({
  mockRegisterSkill: vi.fn(async (input: { skillId: string }) => ({ id: input.skillId, sourcePath: "/store/SKILL.md" })),
  mockCompile: vi.fn(async (..._a: unknown[]): Promise<unknown> => ({ ok: false, error: "unset" })),
  mockSync: vi.fn(async (..._a: unknown[]) => undefined),
  mockReadTemplate: vi.fn(async (..._a: unknown[]): Promise<unknown> => null),
}));

vi.mock("../verdaccio/client", () => ({
  deleteAgentPackageVersion: vi.fn(),
  deprecateAgentPackageVersion: vi.fn(),
  publishAgentPackage: vi.fn(),
  publishAgentPackageFromGitDir: vi.fn(),
}));

// Mock the instance-identity store so the on-disk path resolvers'
// vendor-segment derivation (cinatra#537 — resolveAgentJsonPathForRead /
// safeVendorSegmentsForRead now call readInstanceIdentity) never reaches the
// REAL @/lib/database, which would block on a synchronous Postgres worker
// (Atomics.wait, ~30s/call) with no DB reachable. Returning null = "identity
// unset", so the resolvers fall back to the first-party "cinatra-ai" vendor
// segment — exactly the layout this test's writeOasFixture writes to.
vi.mock("@/lib/instance-identity-store", () => ({
  readInstanceIdentity: vi.fn(() => null),
  markFirstPublishedIfCurrentScope: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Mock the rest of the transitive chain (same surface as the handler test).
// ---------------------------------------------------------------------------
vi.mock("@cinatra-ai/skills", async () => ({
  deriveSkillRegistration: (await vi.importActual<typeof import("../../../skills/src/extension-skill-resolver")>("../../../skills/src/extension-skill-resolver")).deriveSkillRegistration,
  registerPackageAgentSkill: mockRegisterSkill,
  upsertSkill: vi.fn(),
  parseFrontmatter: vi.fn(),
  readLocalPackageSkillContent: vi.fn(),
}));
vi.mock("@cinatra-ai/registries", () => ({ isSafePathSegment: (s: unknown): boolean => typeof s === "string" && s !== "." && s !== ".." && /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9-])?$/.test(s), assertSafePathSegment: (s: unknown, label = "path segment"): void => { const ok = typeof s === "string" && s !== "." && s !== ".." && /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9-])?$/.test(s); if (!ok) throw new Error("unsafe " + label + ": " + JSON.stringify(s)); }, listAgentPackages: vi.fn() }));
vi.mock("@cinatra-ai/objects", () => ({
  createDeterministicObjectsClient: vi.fn(() => ({})),
}));
vi.mock("@cinatra-ai/llm", () => ({
  getActorContext: () => null,
  getActorContextOrThrow: () => {
    throw new Error("not used");
  },
  withActorContext: (_ctx: unknown, fn: () => unknown) => fn(),
  resolveProviderAdapter: () => null,
}));
vi.mock("../compiler", () => ({ compileWorkflow: vi.fn() }));
vi.mock("../wayflow-url", () => ({
  resolveWayflowUrl: vi.fn(),
  WAYFLOW_UNDICI_TIMEOUT_MS: 60_000,
}));
vi.mock("../verdaccio/publish-metadata", () => ({
  derivePublishMetadataFromSnapshot: vi.fn(),
}));
vi.mock("../install-from-package", () => ({
  installAgentFromPackage: vi.fn(),
  syncCompiledTemplateToDb: mockSync,
}));
vi.mock("../review-task-actions", () => ({
  approveReviewTaskInternal: vi.fn(),
}));
vi.mock("../trigger-service", () => ({
  setRunTriggerForActor: vi.fn(),
  getRunTriggerForActor: vi.fn(),
  deleteRunTriggerForActor: vi.fn(),
}));
// Make resolveDevExtensionSourceRoot return process.cwd() so the handler's
// rung-1 path is <tmpRoot>/cinatra/<slug>/cinatra/oas.json — which is where
// our test fixture writes its file (handler at handlers.ts:1911 joins with
// "cinatra" twice, matching our writeOasFixture path).
vi.mock("../agent-runtime-mount", () => ({
  resolveAgentRuntimeMountDir: vi.fn(() => process.cwd()),
  resolveDevExtensionSourceRoot: vi.fn(() => process.cwd()),
}));
vi.mock("../zip-helpers", () => ({ createZipBuffer: vi.fn() }));
vi.mock("../oas-compiler", () => ({
  compileOasAgentJson: mockCompile,
  injectCinatraLlmIntoApiNodes: vi.fn(),
  normalizeOasJsonForExport: vi.fn((x: unknown) => x),
  // Review 2 note: the real module graph imports it (validate-agent-json.ts).
  validateOasFlowStructural: vi.fn(() => []),
}));
vi.mock("@/lib/background-jobs", () => ({
  enqueueBackgroundJob: vi.fn(async () => undefined),
  BACKGROUND_JOB_NAMES: { AGENT_BUILDER_EXECUTION: "agent_builder_execution" },
}));
vi.mock("@/lib/primitive-handlers", () => ({
  collectAllPrimitiveHandlers: vi.fn(() => ({})),
}));
vi.mock("@/lib/better-auth-db", () => ({
  readTeamsForUser: vi.fn(async () => []),
  readProjectsForUser: vi.fn(async () => []),
  readUserById: vi.fn(async () => null),
}));
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: vi.fn(async () => null),
  isPlatformAdmin: vi.fn(() => true), // admin so the publish gate passes
  requireAuthSession: vi.fn(),
}));
vi.mock("@/lib/authz", () => ({
  logAuditEvent: vi.fn(async () => undefined),
  POLICY_VERSION: "1.0",
  AuthzError: class extends Error {
    statusCode = 403;
    reason = "denied";
  },
}));
vi.mock("../auth-policy", () => ({
  enforceRunAccess: vi.fn(async () => undefined),
}));
vi.mock("../store", () => ({
  resolveDefaultOrgId: vi.fn(async () => "org-1"),
  readAgentTemplateByPackageName: mockReadTemplate,
}));
vi.mock("@cinatra-ai/mcp-client", () => ({
  invokePrimitive: vi.fn(),
  createInProcessPrimitiveTransport: vi.fn(),
  PrimitiveInvocationError: class extends Error {},
}));
// The source replace passes through to the real helper; it records each call
// and can be made to fail once (exdev-rename gate road, see the last describe).
const { replaceCalls, replaceFailure } = vi.hoisted(() => ({
  replaceCalls: [] as Array<[string, string]>,
  replaceFailure: { error: null as Error | null },
}));
vi.mock("../exdev-safe-move", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../exdev-safe-move")>();
  return {
    ...actual,
    replaceFileInSameDir: async (tempPath: string, targetPath: string) => {
      replaceCalls.push([tempPath, targetPath]);
      const error = replaceFailure.error;
      if (error) {
        replaceFailure.error = null;
        throw error;
      }
      return actual.replaceFileInSameDir(tempPath, targetPath);
    },
  };
});

import { createAgentBuilderPrimitiveHandlers } from "../mcp/handlers";

const SLUG = "regen-recompile-agent";
const PKG = `@cinatra/${SLUG}`;
const STALE = [{ artifactNode: "file_image", step: "image_flow", noteInput: "prompt" }];
let tmpRoot: string;
let originalCwd: string;
let oasPath: string;

const OAS = {
  agentspec_version: "26.1.0",
  component_type: "Flow",
  id: "regen-recompile-flow",
  name: "Regen Recompile",
  description: "Clean fixture",
  metadata: { cinatra: { type: "node", packageName: PKG } },
  nodes: [{ $component_ref: "start" }, { $component_ref: "api_step" }, { $component_ref: "end" }],
  start_node: { $component_ref: "start" },
  control_flow_connections: [],
  $referenced_components: {
    start: { component_type: "StartNode", id: "start" },
    end: { component_type: "EndNode", id: "end" },
    api_step: {
      component_type: "ApiNode",
      id: "api_step",
      url: "{{CINATRA_BASE_URL}}/api/echo",
      method: "POST",
      body: { hello: "world" },
    },
  },
};

async function writeFixture(): Promise<void> {
  // Same layout as agent-source-compile-gate.test.ts: the handler resolves
  // <cwd>/cinatra-ai/<slug>/cinatra/oas.json with the source root mocked to cwd.
  const dir = path.join(tmpRoot, "cinatra-ai", SLUG, "cinatra");
  await fs.mkdir(dir, { recursive: true });
  oasPath = path.join(dir, "oas.json");
  await fs.writeFile(oasPath, JSON.stringify(OAS, null, 2), "utf-8");
  await fs.writeFile(
    path.join(path.dirname(dir), "package.json"),
    // Review 2: the manifest declares the lifecycle block the success readings
    // below report, so the handler's snapshot binding sees the same manifest.
    JSON.stringify({ name: PKG, version: "0.1.0", cinatra: { lifecycle: { repairCapable: true } } }, null, 2),
    "utf-8",
  );
}

function compileRequest() {
  return {
    primitiveName: "agent_source_compile",
    input: { packageSlug: SLUG },
    actor: { actorType: "user", source: "ui", userId: "u-admin", platformRole: "platform_admin" },
    mode: "deterministic",
  };
}
const runCompile = () =>
  createAgentBuilderPrimitiveHandlers()["agent_source_compile"](compileRequest()) as Promise<{
    error?: string;
  }>;

const compiledValue = {
  approvalPolicy: { steps: [] },
  inputSchema: { type: "object", properties: {} },
  outputSchema: null,
  prompt: null,
  packageName: PKG,
  packageVersion: "0.1.0",
  agentDependencies: {},
  type: "node",
  compiledPlan: [],
  hitlScreens: [],
  llmConfig: null,
  toolboxes: [],
  agentSpecVersion: "26.1.0",
  triggerMode: "full",
  gatedSteps: [],
  hasArtifactBindings: false,
  artifactBindings: null,
  publishingSteps: [],
  cinatraConfig: null,
};

describe("cinatra#4264 A1b — agent_source_compile revalidates and projects the regenerate list", () => {
  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "regen-recompile-"));
    originalCwd = process.cwd();
    process.chdir(tmpRoot);
    // mockReset drops the hoisted default too; restore one, so a case that
    // reaches the compile unexpectedly fails on its own assertion rather than
    // on an undefined compile result (review 1 note).
    mockCompile.mockReset();
    mockCompile.mockResolvedValue({ ok: false, error: "unset" });
    mockSync.mockReset();
    mockSync.mockResolvedValue(undefined);
    mockReadTemplate.mockReset();
    mockReadTemplate.mockResolvedValue(null);
    await writeFixture();
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  });

  it("hands the stored list to the compile as retainedRegenerate and asks for the sibling reading", async () => {
    mockReadTemplate.mockResolvedValue({
      id: "tpl-1",
      lifecycleConfig: JSON.stringify({ repairCapable: true, regenerate: STALE }),
    });
    mockCompile.mockResolvedValue({ ok: false, error: "REGENERATE_DECLARATION_INVALID: step image_flow" });
    await runCompile();
    expect(mockReadTemplate).toHaveBeenCalledWith(PKG);
    expect(mockCompile).toHaveBeenCalledTimes(1);
    expect(mockCompile.mock.calls[0][0]).toMatchObject({
      packageName: PKG,
      retainedRegenerate: STALE,
      reportSiblingLifecycle: true,
    });
  });

  it("a compile that refuses the retained list writes neither the source file nor the row", async () => {
    mockReadTemplate.mockResolvedValue({
      id: "tpl-1",
      lifecycleConfig: JSON.stringify({ regenerate: STALE }),
    });
    mockCompile.mockResolvedValue({ ok: false, error: "REGENERATE_DECLARATION_INVALID: step image_flow" });
    const before = await fs.readFile(oasPath, "utf-8");
    const stat = await fs.stat(oasPath);
    const result = await runCompile();
    expect(result.error).toContain("REGENERATE_DECLARATION_INVALID");
    expect(await fs.readFile(oasPath, "utf-8")).toBe(before);
    expect((await fs.stat(oasPath)).mtimeMs).toBe(stat.mtimeMs);
    expect(mockSync).not.toHaveBeenCalled();
  });

  it("passes the compile's own sibling reading to the DB sync", async () => {
    const siblingLifecycle = { readable: true, lifecycle: { repairCapable: true } };
    mockCompile.mockResolvedValue({ ok: true, value: compiledValue, siblingLifecycle });
    const result = await runCompile();
    expect(result.error).toBeUndefined();
    expect(mockSync).toHaveBeenCalledTimes(1);
    expect(mockSync.mock.calls[0][0]).toBe(PKG);
    expect(mockSync.mock.calls[0][3]).toEqual(siblingLifecycle);
  });

  it("registers a skill of the agent under the id of its package and its folder, not of its own name (cinatra#8059)", async () => {
    const agentDir = path.join(tmpRoot, "cinatra-ai", SLUG);
    await fs.mkdir(path.join(agentDir, "skills", "outline"), { recursive: true });
    await fs.mkdir(path.join(agentDir, "skills", "empty"), { recursive: true });
    await fs.writeFile(path.join(agentDir, "skills", "outline", "SKILL.md"), "---\nname: Another name\n---\nText.\n");
    mockCompile.mockResolvedValue({ ok: true, value: compiledValue, siblingLifecycle: { readable: true, lifecycle: { repairCapable: true } } });
    expect(await runCompile()).toMatchObject({ registeredSkillIds: [`${PKG}:outline`] });
    expect(mockRegisterSkill.mock.calls).toEqual([[{
      skillId: `${PKG}:outline`, packageName: PKG, agentId: PKG, skillMdPath: expect.stringMatching(new RegExp(`${SLUG}/skills/outline/SKILL.md$`)),
    }]]);
  });

  it("a failed row read refuses the recompile before the compile runs", async () => {
    mockReadTemplate.mockRejectedValue(new Error("db down"));
    const result = await runCompile();
    expect(result.error).toBeDefined();
    expect(mockCompile).not.toHaveBeenCalled();
    expect(mockSync).not.toHaveBeenCalled();
  });

  it("no stored row: the compile gets no retained list", async () => {
    // The fixture's package.json is readable, so the compile's own reading is
    // readable too (a manifest without a block); review 1 binds the two.
    const siblingLifecycle = { readable: true, lifecycle: { repairCapable: true } };
    mockCompile.mockResolvedValue({ ok: true, value: compiledValue, siblingLifecycle });
    await runCompile();
    expect((mockCompile.mock.calls[0][0] as { retainedRegenerate?: unknown }).retainedRegenerate).toBeUndefined();
    expect(mockSync.mock.calls[0][3]).toEqual(siblingLifecycle);
  });
});

// ---------------------------------------------------------------------------
// cinatra#4264 A1b review 1, findings 3, 4 and 6: the recompile binds the row
// identity, the compiled bytes, the compile's sibling reading and the written
// bytes to ONE snapshot, writes the lifecycle column before the source file
// and refuses when that write fails, and refuses stored text it cannot read.
// ---------------------------------------------------------------------------
describe("cinatra#4264 A1b review 1 — agent_source_compile works on one snapshot and fails closed", () => {
  const okReading = { readable: true, lifecycle: { repairCapable: true } };

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "regen-recompile-"));
    originalCwd = process.cwd();
    process.chdir(tmpRoot);
    mockCompile.mockReset();
    mockCompile.mockResolvedValue({ ok: false, error: "unset" });
    mockSync.mockReset();
    mockSync.mockResolvedValue(undefined);
    mockReadTemplate.mockReset();
    mockReadTemplate.mockResolvedValue(null);
    await writeFixture();
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  });

  const manifestPath = () => path.join(path.dirname(path.dirname(oasPath)), "package.json");

  it("finding 3: a package.json that exists but does not parse REFUSES before the row read and the compile", async () => {
    await fs.writeFile(manifestPath(), "{ not json", "utf-8");
    const before = await fs.readFile(oasPath, "utf-8");
    const result = await runCompile();
    expect(result.error).toMatch(/package\.json/);
    // cinatra#4920: the message names the definition file, cinatra/oas.json.
    expect(result.error).toMatch(/^cinatra\/oas\.json could not be compiled: the package\.json beside /);
    expect(mockReadTemplate).not.toHaveBeenCalled();
    expect(mockCompile).not.toHaveBeenCalled();
    expect(mockSync).not.toHaveBeenCalled();
    expect(await fs.readFile(oasPath, "utf-8")).toBe(before);
  });

  it("finding 3: the compile reads the SAME source file the handler resolved (oasSourcePath)", async () => {
    mockCompile.mockResolvedValue({ ok: true, value: compiledValue, siblingLifecycle: okReading });
    await runCompile();
    // Matched by its tail: the handler resolves the path from the working
    // directory, which may spell the temporary root through a symbolic link.
    expect(mockCompile.mock.calls[0][0]).toMatchObject({
      oasSourcePath: expect.stringMatching(/cinatra-ai[\\/]regen-recompile-agent[\\/]cinatra[\\/]oas\.json$/),
    });
  });

  it("finding 3: a compile that read no sibling manifest where the handler read one REFUSES (no write, no sync)", async () => {
    mockCompile.mockResolvedValue({ ok: true, value: compiledValue, siblingLifecycle: { readable: false } });
    const stat = await fs.stat(oasPath);
    const result = await runCompile();
    expect(result.error).toMatch(/changed while/);
    expect(mockSync).not.toHaveBeenCalled();
    expect((await fs.stat(oasPath)).mtimeMs).toBe(stat.mtimeMs);
  });

  it("finding 3: a compile whose manifest names another package REFUSES (no write, no sync)", async () => {
    mockCompile.mockResolvedValue({
      ok: true,
      value: { ...compiledValue, packageName: "@cinatra/another-agent" },
      siblingLifecycle: okReading,
    });
    const result = await runCompile();
    expect(result.error).toMatch(/changed while/);
    expect(mockSync).not.toHaveBeenCalled();
  });

  it("finding 3: a source file written by someone else during the compile REFUSES and is not overwritten", async () => {
    const concurrent = JSON.stringify({ ...OAS, description: "written during the compile" }, null, 2);
    mockCompile.mockImplementation(async () => {
      await fs.writeFile(oasPath, concurrent, "utf-8");
      return { ok: true, value: compiledValue, siblingLifecycle: okReading };
    });
    const result = await runCompile();
    expect(result.error).toMatch(/changed while/);
    expect(mockSync).not.toHaveBeenCalled();
    expect(await fs.readFile(oasPath, "utf-8")).toBe(concurrent);
  });

  it("finding 4: the lifecycle sync runs BEFORE the source write; a sync failure REFUSES with the file untouched", async () => {
    mockCompile.mockResolvedValue({ ok: true, value: compiledValue, siblingLifecycle: okReading });
    mockSync.mockRejectedValue(new Error("update failed"));
    const stat = await fs.stat(oasPath);
    const result = await runCompile();
    expect(result.error).toMatch(/update failed/);
    expect((await fs.stat(oasPath)).mtimeMs).toBe(stat.mtimeMs);
  });

  it("review 2 finding 3: an ABSENT package.json reads the row the OAS names, never the bare slug", async () => {
    await fs.rm(manifestPath());
    mockCompile.mockResolvedValue({ ok: true, value: { ...compiledValue, packageName: null }, siblingLifecycle: { readable: false } });
    await runCompile();
    expect(mockReadTemplate).toHaveBeenCalledWith(PKG);
    expect(mockReadTemplate).not.toHaveBeenCalledWith(SLUG);
  });

  it("review 2 finding 3: a package.json WITHOUT a name reads the row the OAS names, never the bare slug", async () => {
    await fs.writeFile(manifestPath(), JSON.stringify({ version: "0.1.0" }), "utf-8");
    mockCompile.mockResolvedValue({
      ok: true,
      value: { ...compiledValue, packageName: null },
      siblingLifecycle: { readable: true, lifecycle: undefined },
    });
    await runCompile();
    expect(mockReadTemplate).toHaveBeenCalledWith(PKG);
    expect(mockReadTemplate).not.toHaveBeenCalledWith(SLUG);
  });

  it("review 2 finding 3: a package.json rewritten during the compile (same name, new version) REFUSES (no sync, no write)", async () => {
    mockCompile.mockImplementation(async () => {
      await fs.writeFile(
        manifestPath(),
        JSON.stringify({ name: PKG, version: "2.0.0", cinatra: { lifecycle: { repairCapable: true } } }, null, 2),
        "utf-8",
      );
      return { ok: true, value: compiledValue, siblingLifecycle: okReading };
    });
    const stat = await fs.stat(oasPath);
    const result = await runCompile();
    expect(result.error).toMatch(/changed while/);
    expect(mockSync).not.toHaveBeenCalled();
    expect((await fs.stat(oasPath)).mtimeMs).toBe(stat.mtimeMs);
  });

  it("review 2 finding 3: a compile reading whose lifecycle block differs from the handler's manifest REFUSES", async () => {
    mockCompile.mockResolvedValue({
      ok: true,
      value: compiledValue,
      siblingLifecycle: { readable: true, lifecycle: { repairCapable: true, regenerate: [] } },
    });
    const result = await runCompile();
    expect(result.error).toMatch(/changed while/);
    expect(mockSync).not.toHaveBeenCalled();
  });

  it("review 2 finding 4: the source is replaced atomically (temp file + rename), so a read-only file is still replaced whole", async () => {
    // An in-place write opens and truncates the file itself (here refused by
    // its mode, elsewhere torn by ENOSPC/EIO after the row committed). A
    // rename in the same directory swaps the whole file or nothing. (Run as an
    // ordinary user: a superuser ignores the mode.)
    mockCompile.mockResolvedValue({ ok: true, value: compiledValue, siblingLifecycle: okReading });
    await fs.chmod(oasPath, 0o444);
    const result = await runCompile();
    expect(result.error).toBeUndefined();
    expect(mockSync).toHaveBeenCalledTimes(1);
    expect(JSON.parse(await fs.readFile(oasPath, "utf-8"))).toEqual(OAS);
    expect((await fs.readdir(path.dirname(oasPath))).sort()).toEqual(["oas.json"]);
  });

  it("finding 6: stored lifecycle text that cannot be read REFUSES before the compile", async () => {
    mockReadTemplate.mockResolvedValue({
      id: "tpl-1",
      lifecycleConfig: '{"regenerate":[{"artifactNode":"file_ima',
    });
    const result = await runCompile();
    expect(result.error).toMatch(/stored lifecycle declaration/);
    expect(mockCompile).not.toHaveBeenCalled();
    expect(mockSync).not.toHaveBeenCalled();
  });
});

describe("cinatra#4264 A1b: the atomic source write goes through the same-directory replace", () => {
  const okReading = { readable: true, lifecycle: { repairCapable: true } };

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "regen-recompile-"));
    originalCwd = process.cwd();
    process.chdir(tmpRoot);
    mockCompile.mockReset();
    mockCompile.mockResolvedValue({ ok: true, value: compiledValue, siblingLifecycle: okReading });
    mockSync.mockReset();
    mockSync.mockResolvedValue(undefined);
    mockReadTemplate.mockReset();
    mockReadTemplate.mockResolvedValue(null);
    replaceCalls.length = 0;
    replaceFailure.error = null;
    await writeFixture();
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  });

  it("writes a temp sibling, then replaces the source with ONE same-directory replace", async () => {
    const result = await runCompile();
    expect(result.error).toBeUndefined();
    expect(replaceCalls).toHaveLength(1);
    const [tempPath, targetPath] = replaceCalls[0];
    const dir = await fs.realpath(path.dirname(oasPath));
    expect(await fs.realpath(path.dirname(path.resolve(tempPath)))).toBe(dir);
    expect(await fs.realpath(path.resolve(targetPath))).toBe(await fs.realpath(oasPath));
    expect(path.basename(tempPath)).toMatch(/^\.oas\.json\..+\.tmp$/);
    expect(JSON.parse(await fs.readFile(oasPath, "utf-8"))).toEqual(OAS);
    expect((await fs.readdir(path.dirname(oasPath))).sort()).toEqual(["oas.json"]);
  });

  it("a failed replace leaves the previous source whole and no temp file behind", async () => {
    const before = await fs.readFile(oasPath, "utf-8");
    replaceFailure.error = Object.assign(new Error("EIO: i/o error, rename"), { code: "EIO" });
    const result = await runCompile();
    expect(result.error).toMatch(/^Failed to write updated cinatra\/oas\.json: EIO/);
    expect(replaceCalls).toHaveLength(1);
    expect(await fs.readFile(oasPath, "utf-8")).toBe(before);
    expect((await fs.readdir(path.dirname(oasPath))).sort()).toEqual(["oas.json"]);
  });
});
