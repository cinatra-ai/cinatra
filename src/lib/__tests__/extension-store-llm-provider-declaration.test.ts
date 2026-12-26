// cinatra#5115 — the run-time install road: an LLM provider connector installed
// into the runtime package store (no rebuild) has its own manifest's
// `cinatra.llmProvider` block read at discovery, handed by the loader to the host
// context, and recorded when the connector registers its adapter. The connector
// is made up; it is added to the compiled-in manifest (the adapter capability is
// reserved to first-party packages) with a DIFFERENT bundled block, so the
// recorded declaration provably comes from the store manifest. The SDK driver is
// a fake that drives makeContext and the settle hook like the real one; the host
// ctx factory and the loader are real.
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PackageStoreRecord, ActivationResult, ExtensionHostContext } from "@cinatra-ai/sdk-extensions";
import { LLM_PROVIDER_ADAPTER_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";

type DriverDeps = {
  records?: readonly PackageStoreRecord[];
  makeContext: (pkg: string, ports: readonly string[], rec: PackageStoreRecord) => ExtensionHostContext;
  onRegisterSettled?: (rec: PackageStoreRecord, registered: boolean) => void;
};
const runRuntimePackageActivation = vi.fn<(root: string, deps: DriverDeps) => Promise<ActivationResult[]>>();

vi.mock(import("@cinatra-ai/sdk-extensions"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    runRuntimePackageActivation: (...args: unknown[]) =>
      runRuntimePackageActivation(...(args as [string, DriverDeps])),
    recordDeclaresHostMigrations: () => false,
  };
});
vi.mock("@/lib/extension-package-store", () => ({
  verifyMaterializedPackageIntegrity: async () => true,
}));
vi.mock("@/lib/extension-signature", () => ({
  resolveSignatureVerdict: () => undefined,
  signaturesRequired: () => false,
}));
vi.mock("@/lib/extension-trust", () => ({
  classifyExtensionTrust: () => ({ trusted: true, tier: "trusted-bootstrap", reason: "ok" }),
  untrustedActivationMode: () => "refuse",
}));
vi.mock("@/lib/extension-migration-host", () => ({
  applyMigrationsForTrustedRecords: async () => ({ applied: [], refused: [] }),
  applyMigrationUnionForTrustedRecords: async () => ({ applied: [], refused: [] }),
}));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  listInstalledExtensions: async () => [],
}));
// The reserved adapter capability is open to image code only, so no store copy registers
// an adapter today (cinatra#6790). It is opened here: what this suite reads is the block
// the loader hands over.
vi.mock("@/lib/extension-host-context", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/extension-host-context")>();
  type Args = Parameters<typeof actual.createExtensionHostContext>;
  type SiblingArgs = Parameters<typeof actual.createNonDefaultVersionHostContext>;
  return {
    ...actual,
    createExtensionHostContext: (...[name, ports, input, identity]: Args) =>
      actual.createExtensionHostContext(name, ports, input, { ...identity, imageCode: true }),
    createNonDefaultVersionHostContext: (...[name, ports, input, sink, identity]: SiblingArgs) =>
      actual.createNonDefaultVersionHostContext(name, ports, input, sink, { ...identity, imageCode: true }),
  };
});
vi.mock("@/lib/generated/extensions.server", async (importOriginal) => {
  const actual = await importOriginal<Record<string, Record<string, unknown>>>();
  return {
    ...actual,
    STATIC_EXTENSION_MANIFEST: {
      ...actual.STATIC_EXTENSION_MANIFEST,
      "@example-org/foxtrot-llm-connector": { packageName: "@example-org/foxtrot-llm-connector", kind: "connector" },
    },
    GENERATED_EXTENSION_LLM_PROVIDER_DECLARATIONS: {
      ...actual.GENERATED_EXTENSION_LLM_PROVIDER_DECLARATIONS,
      "@example-org/foxtrot-llm-connector": {
        abiVersion: 2,
        provider: "gemini",
        capabilities: { function_tools: true, media_input: true, native_mcp: { status: "unsupported" } },
        models: { default: "foxtrot-bundled", allowed: ["foxtrot-bundled"] },
        defaultCapable: false,
        wizardEligible: false,
      },
    },
  };
});

import { discoverStoreRecordsV2 } from "@/lib/extension-store-io";
import { loadRuntimePackageExtensions } from "@/lib/runtime-package-loader";
import { teardownExtensionCapabilities } from "@/lib/extension-capability-teardown";
import { __resetCapabilityRegistry } from "@/lib/extension-capabilities-registry";
import { __resetVersionKeyedServingForTests } from "@/lib/extension-version-keyed-serving";

const PKG = "@example-org/foxtrot-llm-connector";
const QUIET = "@example-org/quiet-store-connector";
const DIGEST_A = "a".repeat(128);
const DIGEST_B = "b".repeat(128);
const DIGEST_C = "c".repeat(128);

function storeBlock(model: string): Record<string, unknown> {
  return {
    abiVersion: 2,
    provider: "gemini",
    capabilities: { function_tools: true, media_input: true, native_mcp: { status: "unsupported" } },
    models: { default: model, allowed: [model] },
    defaultCapable: false,
    wizardEligible: false,
  };
}

function manifest(name: string, version: string, llmProvider?: unknown): string {
  return JSON.stringify({
    name,
    version,
    cinatra: {
      kind: "connector",
      serverEntry: "./register.mjs",
      requestedHostPorts: ["capabilities"],
      ...(llmProvider === undefined ? {} : { llmProvider }),
    },
  });
}

let root: string;
beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "cinatra-store-llm-provider-"));
  const put = async (name: string, digest: string, text: string) => {
    const [scope, slug] = name.split("/");
    const dir = path.join(root, "connector", scope, slug, digest);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "package.json"), text);
  };
  await put(PKG, DIGEST_A, manifest(PKG, "0.9.0", storeBlock("foxtrot-store-default")));
  await put(PKG, DIGEST_B, manifest(PKG, "0.8.0", storeBlock("foxtrot-store-sibling")));
  await put(QUIET, DIGEST_C, manifest(QUIET, "0.1.0"));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true }).catch(() => undefined);
});

beforeEach(() => {
  runRuntimePackageActivation.mockReset();
  teardownExtensionCapabilities(PKG);
  teardownExtensionCapabilities(QUIET);
  __resetCapabilityRegistry();
  __resetVersionKeyedServingForTests();
});

function anchors(packageName: string) {
  const base = {
    contentHash: "ch",
    registryUrl: "https://registry.example.org",
    trustDecision: true,
    approvedPorts: ["capabilities"],
    signature: null,
    kind: "connector",
  };
  if (packageName === PKG) {
    return [
      { ...base, integrity: "sha512-a", version: "0.9.0", isDefault: true, digest: DIGEST_A },
      { ...base, integrity: "sha512-b", version: "0.8.0", isDefault: false, digest: DIGEST_B },
    ];
  }
  return [{ ...base, integrity: "sha512-c", version: "0.1.0", isDefault: true, digest: DIGEST_C }];
}

/** Load the store through the real loader with a fake driver; each record of the connector registers its adapter. */
async function loadAndRegister(): Promise<void> {
  runRuntimePackageActivation.mockImplementation(async (_root, deps) => {
    const results: ActivationResult[] = [];
    for (const record of deps.records ?? []) {
      const ctx = deps.makeContext(record.packageName, record.requestedHostPorts ?? [], record);
      if (record.packageName === PKG) {
        ctx.capabilities.registerProvider(LLM_PROVIDER_ADAPTER_CAPABILITY, {
          packageName: record.packageName,
          impl: { abiVersion: 1, providerId: "gemini", createAdapter: async () => null },
        });
      }
      deps.onRegisterSettled?.(record, true);
      results.push({ packageName: record.packageName, status: "registered" } as ActivationResult);
    }
    return results;
  });
  await loadRuntimePackageExtensions(root, {
    resolveInstallAnchors: async (packageName: string) => anchors(packageName) as never,
    readDependencyEdgesByPackage: async () => new Map(),
  } as never);
}

async function store() {
  const m = (await import("@cinatra-ai/agents/llm-provider-policy")) as Record<string, unknown>;
  expect(typeof m.findActivatedLlmProviderDeclaration).toBe("function");
  return m as unknown as {
    findActivatedLlmProviderDeclaration: (provider: string) => Record<string, unknown> | undefined;
  };
}

describe("discovery reads each store manifest's own cinatra.llmProvider", () => {
  it("a record carries its manifest's raw block, and no field when the manifest declares none", async () => {
    const records = await discoverStoreRecordsV2(root);
    const byKey = new Map(records.map((r) => [`${r.packageName}@${r.declaredDigest}`, r]));
    expect(byKey.get(`${PKG}@${DIGEST_A}`)?.llmProviderDeclaration).toEqual(storeBlock("foxtrot-store-default"));
    expect(byKey.get(`${PKG}@${DIGEST_B}`)?.llmProviderDeclaration).toEqual(storeBlock("foxtrot-store-sibling"));
    const quiet = byKey.get(`${QUIET}@${DIGEST_C}`);
    expect(quiet).toBeDefined();
    expect(quiet && "llmProviderDeclaration" in quiet).toBe(false);
  });
});

describe("the runtime-store loader hands the block to the host context", () => {
  it("a provider connector installed at run time is recorded from its store manifest, not its bundled block", async () => {
    const s = await store();
    await loadAndRegister();
    // The default version's block; the non-default sibling's block is never recorded.
    expect(s.findActivatedLlmProviderDeclaration("gemini")).toEqual(storeBlock("foxtrot-store-default"));
  });
});
