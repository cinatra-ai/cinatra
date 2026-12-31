import { identityClaimMockFrom } from "./helpers/identity-claim-mock";
// cinatra#3828: the registry-extract road of the agent installer places an agent
// without the install pipeline, so it runs the pipeline's role rules on the
// extract, judged as an agent. The REAL installAgentFromPackage and the REAL
// gate run over a REAL on-disk extract; the collaborators are the mocks of the
// project-template gate suite. Every package is made up.
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

const WORKER_PKG = "@cinatra-ai/draft-writer-agent";

const EDGES = [
  {
    packageName: WORKER_PKG,
    kind: "agent",
    edgeType: "runtime",
    versionConstraint: { kind: "exact", version: "1.0.0" },
    requirement: "required",
  },
];

// Mutable fixture dir the extract mock points at (set per test).
const fixture = vi.hoisted(() => ({ dir: "" }));
const cleaned = vi.hoisted(() => [] as string[]);
const extractedKind = vi.hoisted(() => ({ value: undefined as string | undefined }));

vi.mock("@cinatra-ai/extensions/manifest-dependencies", () => ({
  parseManifestDependencyEdges: vi.fn(() => ({ edges: EDGES, source: "canonical" })),
  resolveLiveCanonicalEdgeTargets: vi.fn(async () => []),
  writeDependencyEdgesToCanonicalRows: vi.fn(async () => ({ patchedRowIds: [] })),
  versionConstraintToRange: (vc: { kind: string; range?: string; version?: string; ref?: string }) =>
    vc.kind === "semver-range" ? vc.range! : vc.kind === "exact" ? vc.version! : vc.ref!,
}));
vi.mock("@cinatra-ai/extensions/required-in-prod", () => ({
  checkRequiredExtensionVersionPin: () => ({ ok: true }),
}));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  listInstalledExtensions: vi.fn(async () => []),
}));
vi.mock("@cinatra-ai/registries", () => ({
  ensureConfig: (c: unknown) =>
    c ?? { registryUrl: "https://registry.cinatra.ai", packageScope: "@cinatra-ai", token: "t", uiUrl: null },
  extractAgentPackage: async () => ({
    packageName: "@cinatra-ai/release-announcement-agent",
    packageVersion: "1.0.0",
    tempDir: fixture.dir,
    manifest: {
      name: "@cinatra-ai/release-announcement-agent",
      version: "1.0.0",
      cinatra: { packageType: "agent-package", manifestVersion: "1", type: "leaf", ...(extractedKind.value ? { kind: extractedKind.value } : {}) },
    },
    payload: {
      title: "Pkg",
      description: "d",
      template: { name: "Pkg", description: "d", sourceNl: "src" },
      version: { snapshot: { nodes: [] } },
    },
  }),
  cleanupExtractedAgentPackage: async (dir: string) => { cleaned.push(dir); },
  dependencyScopePrefixesFor: () => ["@cinatra-ai/"],
  installPackageWithDependencies: async () => {
    throw new Error("not used in this test");
  },
}));
vi.mock("../verdaccio/package-contract", () => ({
  agentPackageManifestSchema: { parse: (x: unknown) => x },
  parseAgentPackageManifestForInstall: (x: unknown) => x,
  CINATRA_AGENT_PACKAGE_TYPE: "agent-package",
  CINATRA_AGENT_MANIFEST_VERSION: "1",
}));
vi.mock("../verdaccio/cli-flags", () => ({ buildRegistryAuthArgs: () => [] }));

const createLocal = vi.fn(async () => ({ templateId: "tpl-fresh", versionId: "ver-fresh" }));
vi.mock("../import-export-actions", () => ({
  createLocalAgentTemplateVersion: (...a: unknown[]) => createLocal(...(a as [])),
}));

const readTemplate = vi.fn(async (): Promise<{ id: string; status: string } | null> => null);
vi.mock("../store", () => ({
  readAgentTemplateByPackageName: (...a: unknown[]) => readTemplate(...(a as [])),
  updateAgentTemplate: vi.fn(async (id: string) => ({ id })),
  updateAgentTemplatePackageVersion: vi.fn(async () => {}),
  createAgentVersion: vi.fn(async () => {}),
}));
vi.mock("../agent-template-identity", async () => identityClaimMockFrom((n: string) => (readTemplate as (p?: string) => unknown)(n) as never));

vi.mock("../oas-compiler", () => ({
  compileOasAgentJson: async () => ({
    ok: true,
    value: {
      approvalPolicy: { steps: [] },
      inputSchema: { type: "object", properties: {} },
      outputSchema: null,
      prompt: null,
      packageName: "@cinatra-ai/release-announcement-agent",
      packageVersion: "1.0.0",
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
vi.mock("@cinatra-ai/objects/registry", () => ({ objectTypeRegistry: { has: () => false } }));
vi.mock("../agent-runtime-mount", () => ({
  resolveAgentRuntimeMountDir: () => "/tmp/agents-fixture",
  resolveDevExtensionSourceRoot: () => "/tmp/agents-fixture",
}));

const materialize = vi.fn(async () => ({
  materialized: true,
  targetDir: "/tmp/agents-fixture/pkg",
  wasReinstall: false,
}));
vi.mock("../materialize-agent-package", () => ({
  materializeAgentPackageToDisk: (...a: unknown[]) => materialize(...(a as [])),
  commitMaterialize: async () => {},
  rollbackMaterialize: async () => {},
  withInstallLock: async (_pkg: string, fn: () => Promise<unknown>) => fn(),
  withGlobalExtensionLifecycleLock: async (fn: () => Promise<unknown>) => fn(),
}));
vi.mock("../wayflow-reload-client", () => ({ triggerWayflowReload: async () => ({ ok: true }) }));

import { installAgentFromPackage } from "../install-from-package";


beforeEach(async () => {
  vi.clearAllMocks();
  cleaned.length = 0;
  extractedKind.value = undefined;
  readTemplate.mockResolvedValue(null);
  fixture.dir = await mkdtemp(join(tmpdir(), "install-role-gate-"));
  await mkdir(join(fixture.dir, "cinatra"), { recursive: true });
  await writeFile(join(fixture.dir, "cinatra", "oas.json"), JSON.stringify({
    component_type: "Flow", id: "fixture", inputs: [],
    start_node: { $component_ref: "start" },
    $referenced_components: { start: { component_type: "StartNode", id: "start", inputs: [] } },
  }));
});
afterEach(async () => {
  await rm(fixture.dir, { recursive: true, force: true });
});

async function shipManifest(cinatra: Record<string, unknown>): Promise<void> {
  await writeFile(join(fixture.dir, "package.json"), JSON.stringify({ name: "@cinatra-ai/release-announcement-agent", version: "1.0.0", cinatra }), "utf8");
}

describe("installAgentFromPackage — the role rules on the registry-extract road (cinatra#3828)", () => {
  it("refuses an extracted agent that declares a migrations directory, before the materialize, and removes its own extract", async () => {
    await shipManifest({ kind: "agent", migrationsDir: "./migrations" });
    // red-first-expect: promise resolved
    await expect(installAgentFromPackage({ packageName: "@cinatra-ai/release-announcement-agent" })).rejects.toThrow(
      /\[roles\.migrations-dir-declared-in-agent\]/,
    );
    expect(materialize).not.toHaveBeenCalled();
    expect(createLocal).not.toHaveBeenCalled();
    expect(cleaned).toEqual([fixture.dir]);
  });

  it("judges an extract whose manifest names no kind as the agent this road installs", async () => {
    await shipManifest({ serverEntry: "./register" });
    // red-first-expect: promise resolved
    await expect(installAgentFromPackage({ packageName: "@cinatra-ai/release-announcement-agent" })).rejects.toThrow(
      /\[roles\.host-run-code-declared-in-agent\]/,
    );
    expect(materialize).not.toHaveBeenCalled();
  });

  it("refuses an extract whose manifest names another kind than the agent this road installs", async () => {
    await shipManifest({ kind: "skill" });
    extractedKind.value = "skill";
    // red-first-expect: promise resolved
    await expect(installAgentFromPackage({ packageName: "@cinatra-ai/release-announcement-agent" })).rejects.toThrow(/contradicts the agent this road installs/);
    expect(cleaned).toEqual([fixture.dir]);
  });

  it("installs an extracted agent with its definition and no host-run code", async () => {
    await shipManifest({ kind: "agent" });
    const res = await installAgentFromPackage({ packageName: "@cinatra-ai/release-announcement-agent" });
    expect(res.templateId).toBe("tpl-fresh");
    expect(materialize).toHaveBeenCalled();
  });

  // cinatra#7013: what refuses nothing is a warning in the result and in the log.
  it("installs an extracted agent that states no SDK version, and returns and logs the warning", async () => {
    await shipManifest({ kind: "agent" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const res = await installAgentFromPackage({ packageName: "@cinatra-ai/release-announcement-agent" });
      expect(res.templateId).toBe("tpl-fresh");
      // red-first-expect: expected undefined to match object
      expect(res.checkWarnings).toMatchObject({ state: "checked", warnings: expect.arrayContaining([expect.objectContaining({ rule: "manifest.sdk-abi-range-missing", severity: "warning" })]) });
      expect(warn.mock.calls.map(([line]) => line)).toContain("[extension-check] @cinatra-ai/release-announcement-agent@1.0.0: warning [manifest.sdk-abi-range-missing] package.json");
    } finally {
      warn.mockRestore();
    }
  });

  // More text than the look for warnings reads.
  it("installs an extracted agent that is too large to be looked at for warnings", async () => {
    await shipManifest({ kind: "agent" });
    await writeFile(join(fixture.dir, "notes.txt"), "a".repeat(4 * 1024 * 1024 + 1));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const res = await installAgentFromPackage({ packageName: "@cinatra-ai/release-announcement-agent" });
      expect(res.templateId).toBe("tpl-fresh");
      // red-first-expect: expected undefined to deeply equal
      expect(res.checkWarnings).toEqual({ state: "could-not-run" });
      expect(warn.mock.calls.map(([line]) => line)).toContain("[extension-check] @cinatra-ai/release-announcement-agent@1.0.0: could not run; this is no clean result");
    } finally {
      warn.mockRestore();
    }
  });
});
