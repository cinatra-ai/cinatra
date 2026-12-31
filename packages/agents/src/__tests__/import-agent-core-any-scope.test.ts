// red-first-expect: instead of rejecting
import { identityClaimMockFrom } from "./helpers/identity-claim-mock";
/**
 * cinatra#5061 — the agent archive import takes a package of ANY vendor scope.
 *
 * The archive's own `package.json` is the one source of the package name, scope
 * included. An archive that declares no name gets no invented scope: the
 * compile and the install-findings scan see a scope-less stand-in, never a
 * first-party `@cinatra-ai/` name.
 *
 * The scope and names below are made up and occur nowhere in core.
 *
 * Harness mirrors `import-agent-core-lifecycle-config.test.ts`: the REAL
 * `importAgentTemplateCore` with its collaborators mocked.
 *
 * Run: cd packages/agents && pnpm exec vitest run src/__tests__/import-agent-core-any-scope.test.ts
 *
 * Two cases pass before the change and with it (an archive that declares its
 * scoped name was already installed under it); they are declared for the
 * red-first check.
 * red-first-pin: an archive of another scope is compiled, scanned and installed under its OWN scoped name
 * red-first-pin: a first-party archive is still installed under its own name
 */
import { describe, expect, it, vi, beforeEach } from "vitest";

const OTHER_SCOPE_PKG = "@quillbrook-labs/ledger-sketch-agent";
const FIRST_PARTY_PKG = "@cinatra-ai/made-up-ledger-agent";

vi.mock("next/navigation", () => ({
  redirect: () => {
    throw new Error("redirect() must not be reached with { redirect: false }");
  },
}));
vi.mock("@cinatra-ai/extensions/destination-resolver", () => ({
  resolvePublishDestination: async () => ({ registryUrl: "https://registry.test" }),
}));
vi.mock("@/lib/instance-identity-store", () => ({
  readInstanceIdentity: () => null,
}));
vi.mock("@cinatra-ai/extensions/license-detection", () => ({
  detectSpdxLicense: async () => ({ tier: "permissive", spdxId: "Apache-2.0" }),
  LicenseDetectionRejectedError: class extends Error {},
  LicenseAcknowledgementRequiredError: class extends Error {},
}));

// The real compiler returns a package identity ONLY from a readable sibling
// manifest; the mock reads the staged package.json the same way and records
// the name it was handed.
const compileCalls: Array<{ packageName: unknown }> = [];
vi.mock("../oas-compiler", () => ({
  compileOasAgentJson: async (opts: { packageName?: unknown; oasSourcePath?: string }) => {
    compileCalls.push({ packageName: opts.packageName });
    return {
      ok: true,
      value: {
        approvalPolicy: { steps: [] },
        inputSchema: { type: "object", properties: {} },
        outputSchema: null,
        prompt: null,
        packageName: await stagedManifestName(opts.oasSourcePath),
        packageVersion: "0.3.1",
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
    };
  },
}));

// The install-findings scan is observed for the identity it is handed.
const scanCalls: Array<{ packageName: unknown }> = [];
vi.mock("../validate-oas-runtime-invariants", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../validate-oas-runtime-invariants");
  return {
    ...actual,
    scanOasForInstallFindings: (parsed: Record<string, unknown>, packageName?: unknown) => {
      scanCalls.push({ packageName });
      return [];
    },
  };
});

async function stagedManifestName(oasSourcePath?: string): Promise<string | null> {
  if (!oasSourcePath) return null;
  const { readFile } = await import("node:fs/promises");
  const { dirname, join } = await import("node:path");
  for (const candidate of [join(dirname(oasSourcePath), "..", "package.json"), join(dirname(oasSourcePath), "package.json")]) {
    try {
      const parsed = JSON.parse(await readFile(candidate, "utf8")) as { name?: unknown };
      return typeof parsed.name === "string" ? parsed.name : null;
    } catch {
      // try the next candidate, as the real sibling read does
    }
  }
  return null;
}

const readTemplate = vi.fn(async (): Promise<{ id: string } | null> => null);
const createTemplate = vi.fn(async (..._a: unknown[]) => {});
const updateTemplate = vi.fn(async (..._a: unknown[]) => {});
const createVersion = vi.fn(async (..._a: unknown[]) => {});
vi.mock("../store", () => ({
  readAgentTemplateByPackageName: (...a: unknown[]) => readTemplate(...(a as [])),
  createAgentTemplate: (...a: unknown[]) => createTemplate(...(a as [])),
  updateAgentTemplate: async (...a: unknown[]) =>
    (await updateTemplate(...(a as []))) ?? { id: (a as [string])[0] },
  createAgentVersion: (...a: unknown[]) => createVersion(...(a as [])),
  updateAgentTemplateOrigin: vi.fn(async () => {}),
}));
vi.mock("../materialize-agent-package", () => ({
  materializeAgentPackageToDisk: async () => ({
    materialized: true,
    targetDir: "/tmp/agents-fixture/pkg",
    wasReinstall: false,
  }),
  commitMaterialize: async () => {},
  rollbackMaterialize: async () => {},
}));
vi.mock("../agent-runtime-mount", () => ({
  resolveAgentRuntimeMountDir: () => "/tmp/agents-fixture",
}));
vi.mock("../wayflow-reload-client", () => ({
  triggerWayflowReload: async () => ({ ok: false, reason: "no_base_url" }),
}));
vi.mock("../agent-template-identity", async () => identityClaimMockFrom((n: string) => (readTemplate as (p?: string) => unknown)(n) as never));

import { importAgentTemplateCore } from "../import-agent-core";
import { createZipBuffer } from "../zip-helpers";

function oas(claimedName?: string): string {
  return JSON.stringify({
    agentspec_version: "26.1.0",
    component_type: "Flow",
    name: "Ledger Sketch Agent",
    ...(claimedName ? { metadata: { cinatra: { packageName: claimedName } } } : {}),
  });
}

function zip(pkgName: string | null, claimedName?: string): string {
  const files = [
    { name: "cinatra/oas.json", content: oas(claimedName) },
    { name: "manifest.json", content: JSON.stringify({ version: 1 }) },
  ];
  if (pkgName !== null) {
    files.push({
      name: "package.json",
      content: JSON.stringify({
        name: pkgName,
        version: "0.3.1",
        license: "Apache-2.0",
        cinatra: { type: "flow" },
      }),
    });
  }
  return createZipBuffer(files).toString("base64");
}

const createInput = () => createTemplate.mock.calls[0]?.[0] as Record<string, unknown> | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  compileCalls.length = 0;
  scanCalls.length = 0;
  readTemplate.mockReset();
  readTemplate.mockResolvedValue(null);
});

describe("cinatra#5061 — importAgentTemplateCore takes a package of any vendor scope", () => {
  it("an archive of another scope is compiled, scanned and installed under its OWN scoped name", async () => {
    await importAgentTemplateCore(zip(OTHER_SCOPE_PKG), undefined, { redirect: false, status: "published" });
    expect(compileCalls.map(c => c.packageName)).toEqual([OTHER_SCOPE_PKG]);
    expect(scanCalls.map(c => c.packageName)).toEqual([OTHER_SCOPE_PKG]);
    expect(createInput()?.packageName).toBe(OTHER_SCOPE_PKG);
  });

  it("a first-party archive is still installed under its own name", async () => {
    await importAgentTemplateCore(zip(FIRST_PARTY_PKG), undefined, { redirect: false, status: "published" });
    expect(compileCalls.map(c => c.packageName)).toEqual([FIRST_PARTY_PKG]);
    expect(createInput()?.packageName).toBe(FIRST_PARTY_PKG);
  });

  it("an archive that declares NO name gets no invented scope and is refused (cinatra#6311)", async () => {
    // The OAS's own claim is not an identity source either.
    await expect(
      importAgentTemplateCore(zip(null, OTHER_SCOPE_PKG), undefined, { redirect: false, status: "published" }),
    ).rejects.toThrow(/declares no package name of the form `@vendor\/slug`, so no agent is written/);
    expect(compileCalls).toHaveLength(1);
    const compiledAs = compileCalls[0]!.packageName;
    expect(typeof compiledAs).toBe("string");
    expect(String(compiledAs).startsWith("@")).toBe(false);
    expect(scanCalls.map(c => c.packageName)).toEqual([compiledAs]);
    // cinatra#6311: no agent row is written without a package, on any caller.
    expect(createTemplate).not.toHaveBeenCalled();
    expect(updateTemplate).not.toHaveBeenCalled();
    expect(createVersion).not.toHaveBeenCalled();
  });
});
