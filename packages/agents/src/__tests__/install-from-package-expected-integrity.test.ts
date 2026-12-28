import { identityClaimMockFrom } from "./helpers/identity-claim-mock";
// cinatra#6362 — installAgentFromPackage hands the integrity its caller checked
// to the registry extract, so the fetch enforces exactly those bytes; without
// one the extract call is as it was. The REAL installAgentFromPackage runs up to
// the extract, which is stubbed at its seam (it records its arguments and stops
// the install); the other collaborators are the mocks of the role-rules suite.
// red-first-pin: without a checked integrity the extract call is as before
import { describe, expect, it, vi, beforeEach } from "vitest";

const EDGES: unknown[] = [];
const STOP = "the extract seam stops the install here";
const extract = vi.hoisted(() => vi.fn());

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
  // The extract seam: record the call, then stop the install right there.
  extractAgentPackage: (...a: unknown[]) => extract(...(a as [])),
  cleanupExtractedAgentPackage: async () => {},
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

const PKG = "@acme-instance/helper-agent";

beforeEach(() => {
  vi.clearAllMocks();
  readTemplate.mockResolvedValue(null);
  extract.mockImplementation(async () => {
    throw new Error(STOP);
  });
});

describe("installAgentFromPackage forwards the checked integrity to the extract (cinatra#6362)", () => {
  it("hands expectedIntegrity to the registry extract", async () => {
    await expect(
      installAgentFromPackage({ packageName: PKG, packageVersion: "1.0.0", expectedIntegrity: "sha512-checked" }),
    ).rejects.toThrow(STOP);
    expect(extract).toHaveBeenCalledTimes(1);
    expect(extract.mock.calls[0]![0]).toEqual({ packageName: PKG, packageVersion: "1.0.0", expectedIntegrity: "sha512-checked" });
  });

  it("without a checked integrity the extract call is as before", async () => {
    await expect(installAgentFromPackage({ packageName: PKG, packageVersion: "1.0.0" })).rejects.toThrow(STOP);
    expect(extract).toHaveBeenCalledTimes(1);
    expect(extract.mock.calls[0]![0]).toEqual({ packageName: PKG, packageVersion: "1.0.0" });
  });
});
