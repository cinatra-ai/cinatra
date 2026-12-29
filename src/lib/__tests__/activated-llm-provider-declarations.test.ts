// cinatra#5115 — the host records the `cinatra.llmProvider` declaration of each
// LLM provider connector when it ACTIVATES (registers its LLM provider adapter on
// the live `ctx.capabilities` port), and forgets it at teardown. The connector
// packages below are made up; their contexts normally state image code (so the reserved
// adapter capability is open to them) and they are added to the generated
// declaration map, next to the real entries the generator wrote. The
// installation-shape tests below take package names and blocks from the REAL
// generated map at run time; no test here names a real pack.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { LLM_PROVIDER_ADAPTER_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";
import {
  createExtensionHostContext,
  createExtensionProbeHostContext,
  createNonDefaultVersionHostContext,
} from "@/lib/extension-host-context";
import {
  buildKnownDefaultCapableProviders,
  buildKnownWizardEligibleProviders,
} from "@cinatra-ai/sdk-extensions/llm-provider-contract";
import { __resetCapabilityRegistry, resolveCapabilityProviders } from "@/lib/extension-capabilities-registry";
import { teardownExtensionCapabilities } from "@/lib/extension-capability-teardown";
import { beginVersionKeyedRegistration, __resetVersionKeyedServingForTests } from "@/lib/extension-version-keyed-serving";

const MATCHING = "@example-org/alpha-llm-connector";
const NO_BLOCK = "@example-org/bravo-llm-connector";
const MISMATCH = "@example-org/charlie-llm-connector";
const MALFORMED = "@example-org/delta-llm-connector";
const NEW_CONNECTOR = "@example-org/made-up-connector";
const TWIN = "@example-org/echo-llm-connector";


function block(provider: string, model: string) {
  return {
    abiVersion: 2,
    provider,
    capabilities: { function_tools: true, media_input: false, native_mcp: { status: "unsupported" } },
    models: { default: model, allowed: [model] },
    defaultCapable: false,
    wizardEligible: false,
  };
}

vi.mock("@/lib/generated/extensions.server", async (importOriginal) => {
  const actual = await importOriginal<Record<string, Record<string, unknown>>>();
  return {
    ...actual,
    GENERATED_EXTENSION_LLM_PROVIDER_DECLARATIONS: {
      ...actual.GENERATED_EXTENSION_LLM_PROVIDER_DECLARATIONS,
      "@example-org/alpha-llm-connector": block("openai", "alpha-model"),
      "@example-org/charlie-llm-connector": block("anthropic", "charlie-model"),
      "@example-org/delta-llm-connector": { abiVersion: 2, provider: "openai", models: "not-a-catalog" },
      "@example-org/echo-llm-connector": block("openai", "echo-model"),
    },
  };
});

const MADE_UP = [MATCHING, NO_BLOCK, MISMATCH, MALFORMED, TWIN, NEW_CONNECTOR];

/** The real generated map's entries (package name, raw block, its provider), sorted by package name. */
async function generatedEntries(): Promise<Array<{ packageName: string; block: unknown; provider: string }>> {
  const { GENERATED_EXTENSION_LLM_PROVIDER_DECLARATIONS } = (await vi.importActual(
    "@/lib/generated/extensions.server",
  )) as { GENERATED_EXTENSION_LLM_PROVIDER_DECLARATIONS?: Record<string, unknown> };
  return Object.entries(GENERATED_EXTENSION_LLM_PROVIDER_DECLARATIONS ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([packageName, block]) => ({
      packageName,
      block,
      provider: String((block as { provider?: unknown } | null)?.provider),
    }));
}

/** The store, loaded at test time (an AssertionError, not a TypeError, before it exists). */
async function store() {
  const m = (await import("@cinatra-ai/agents/llm-provider-policy")) as Record<string, unknown>;
  expect(typeof m.findActivatedLlmProviderDeclaration).toBe("function");
  return m as unknown as {
    findActivatedLlmProviderDeclaration: (provider: string) => Record<string, unknown> | undefined;
  };
}

function adapter(providerId: string) {
  return { abiVersion: 1, providerId, createAdapter: async () => null };
}

/** Activate `packageName` through the real live port: register its adapter. */
function activate(packageName: string, providerId: string, identity?: Parameters<typeof createExtensionHostContext>[3]) {
  const ctx = createExtensionHostContext(packageName, ["capabilities"], {}, { imageCode: true, ...identity });
  ctx.capabilities.registerProvider(LLM_PROVIDER_ADAPTER_CAPABILITY, { packageName, impl: adapter(providerId) });
}

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(async () => {
  for (const { packageName } of await generatedEntries()) teardownExtensionCapabilities(packageName);
  for (const name of MADE_UP) teardownExtensionCapabilities(name);
  __resetCapabilityRegistry();
  __resetVersionKeyedServingForTests();
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  warn.mockRestore();
});

function warnedAbout(packageName: string, text: RegExp): boolean {
  return warn.mock.calls.some(
    (args) => args.some((a) => typeof a === "string" && a.includes(packageName)) && args.some((a) => typeof a === "string" && text.test(a)),
  );
}

describe("recording on the live registerProvider path (made-up connectors)", () => {
  it("records a made-up provider with its models without offering it as a default", async () => {
    const s = await store();
    const provider = "made-up-provider";
    const declaration = { ...block(provider, "made-up-model"), defaultCapable: true, wizardEligible: true };
    activate(NEW_CONNECTOR, provider, { llmProviderDeclaration: declaration });
    expect(s.findActivatedLlmProviderDeclaration(provider)).toEqual(declaration);
    expect(buildKnownWizardEligibleProviders()).not.toContain(provider);
    expect(buildKnownDefaultCapableProviders()).not.toContain(provider);
    // Read by its path: the suite points `@/lib/database` at a stand-in.
    const { isGlobalDefaultLlmProviderEligible } = await import("../database");
    expect(isGlobalDefaultLlmProviderEligible(provider)).toBe(false);
  });

  // red-first-pin: refuses adapter registration without image code and records nothing
  it("refuses adapter registration without image code and records nothing", async () => {
    const s = await store();
    const provider = "made-up-provider";
    const ctx = createExtensionHostContext(NEW_CONNECTOR, ["capabilities"], {}, {
      llmProviderDeclaration: block(provider, "made-up-model"),
    });
    expect(() => ctx.capabilities.registerProvider(LLM_PROVIDER_ADAPTER_CAPABILITY, {
      packageName: NEW_CONNECTOR,
      impl: adapter(provider),
    })).toThrow(
      `[capabilities] "${NEW_CONNECTOR}" (not a first-party host-build extension) may not register ` +
      `the host-internal system capability "${LLM_PROVIDER_ADAPTER_CAPABILITY}" via the extension port — it is a ` +
      `host/first-party credential surface.`,
    );
    expect(s.findActivatedLlmProviderDeclaration(provider)).toBeUndefined();
    expect(resolveCapabilityProviders(LLM_PROVIDER_ADAPTER_CAPABILITY)).toEqual([]);
  });

  it("a connector whose block matches its adapter is recorded and found by provider", async () => {
    const s = await store();
    activate(MATCHING, "openai");
    expect(s.findActivatedLlmProviderDeclaration("openai")).toEqual(block("openai", "alpha-model"));
  });

  it("a connector without a block records nothing", async () => {
    const s = await store();
    activate(NO_BLOCK, "gemini");
    expect(s.findActivatedLlmProviderDeclaration("gemini")).toBeUndefined();
  });

  it("a block whose provider differs from the adapter's id records nothing and logs one diagnostic", async () => {
    const s = await store();
    activate(MISMATCH, "openai");
    expect(s.findActivatedLlmProviderDeclaration("anthropic")).toBeUndefined();
    expect(s.findActivatedLlmProviderDeclaration("openai")).toBeUndefined();
    expect(warnedAbout(MISMATCH, /cinatra\.llmProvider not recorded/)).toBe(true);
  });

  it("a malformed block records nothing and activation continues", async () => {
    const s = await store();
    expect(() => activate(MALFORMED, "openai")).not.toThrow();
    expect(s.findActivatedLlmProviderDeclaration("openai")).toBeUndefined();
    expect(warnedAbout(MALFORMED, /cinatra\.llmProvider not recorded/)).toBe(true);
  });

  it("another capability than the adapter records nothing", async () => {
    const s = await store();
    const ctx = createExtensionHostContext(MATCHING, ["capabilities"]);
    ctx.capabilities.registerProvider("example-other-capability", { packageName: MATCHING, impl: adapter("openai") });
    expect(s.findActivatedLlmProviderDeclaration("openai")).toBeUndefined();
  });

  it("two packages declaring the same provider: the lookup returns nothing (fail closed)", async () => {
    const s = await store();
    activate(MATCHING, "openai");
    activate(TWIN, "openai");
    expect(s.findActivatedLlmProviderDeclaration("openai")).toBeUndefined();
  });

  it("teardown of the package clears its declaration", async () => {
    const s = await store();
    activate(MATCHING, "openai");
    expect(s.findActivatedLlmProviderDeclaration("openai")).toBeDefined();
    teardownExtensionCapabilities(MATCHING);
    expect(s.findActivatedLlmProviderDeclaration("openai")).toBeUndefined();
  });

  it("a register probe records nothing", async () => {
    const s = await store();
    const { ctx } = createExtensionProbeHostContext(MATCHING, ["capabilities"], {}, { imageCode: true });
    ctx.capabilities.registerProvider(LLM_PROVIDER_ADAPTER_CAPABILITY, { packageName: MATCHING, impl: adapter("openai") });
    expect(s.findActivatedLlmProviderDeclaration("openai")).toBeUndefined();
  });

  it("a non-default side-by-side version records nothing", async () => {
    const s = await store();
    const sink = beginVersionKeyedRegistration(MATCHING, "9.9.9");
    const ctx = createNonDefaultVersionHostContext(MATCHING, ["capabilities"], {}, sink, {
      imageCode: true,
      version: "9.9.9",
      isDefault: false,
      llmProviderDeclaration: block("openai", "alpha-model"),
    });
    ctx.capabilities.registerProvider(LLM_PROVIDER_ADAPTER_CAPABILITY, { packageName: MATCHING, impl: adapter("openai") });
    expect(s.findActivatedLlmProviderDeclaration("openai")).toBeUndefined();
  });

  it("a block handed over by the loader wins over the generated map (the store road)", async () => {
    const s = await store();
    activate(MATCHING, "openai", { llmProviderDeclaration: block("openai", "store-model") });
    expect(s.findActivatedLlmProviderDeclaration("openai")).toEqual(block("openai", "store-model"));
  });

  it("a loader that read a manifest without a block (null) records nothing, even with a generated entry", async () => {
    const s = await store();
    activate(MATCHING, "openai", { llmProviderDeclaration: null });
    expect(s.findActivatedLlmProviderDeclaration("openai")).toBeUndefined();
  });
});

// (The replacement already held before the clear-on-every-path fix; this pins it.)
describe("re-activation over an existing record (the store version replaces the bundled one without a teardown)", () => {
  function warnings(packageName: string): number {
    return warn.mock.calls.filter(
      (args) =>
        args.some((a) => typeof a === "string" && a.includes(packageName)) &&
        args.some((a) => typeof a === "string" && /cinatra\.llmProvider not recorded/.test(a)),
    ).length;
  }

  it("a store manifest without a block (null) clears the bundled record", async () => {
    const s = await store();
    activate(MATCHING, "openai");
    expect(s.findActivatedLlmProviderDeclaration("openai")).toEqual(block("openai", "alpha-model"));
    activate(MATCHING, "openai", { llmProviderDeclaration: null });
    expect(s.findActivatedLlmProviderDeclaration("openai")).toBeUndefined();
  });

  it("a malformed store block clears the bundled record with one warning", async () => {
    const s = await store();
    activate(MATCHING, "openai");
    expect(s.findActivatedLlmProviderDeclaration("openai")).toBeDefined();
    activate(MATCHING, "openai", { llmProviderDeclaration: { abiVersion: 2, provider: "openai", models: 7 } });
    expect(s.findActivatedLlmProviderDeclaration("openai")).toBeUndefined();
    expect(warnings(MATCHING)).toBe(1);
  });

  it("a store block whose provider differs from the adapter clears the bundled record with one warning", async () => {
    const s = await store();
    activate(MATCHING, "openai");
    expect(s.findActivatedLlmProviderDeclaration("openai")).toBeDefined();
    activate(MATCHING, "openai", { llmProviderDeclaration: block("anthropic", "store-model") });
    expect(s.findActivatedLlmProviderDeclaration("openai")).toBeUndefined();
    expect(s.findActivatedLlmProviderDeclaration("anthropic")).toBeUndefined();
    expect(warnings(MATCHING)).toBe(1);
  });

  it("a valid store block replaces the bundled record", async () => {
    const s = await store();
    activate(MATCHING, "openai");
    expect(s.findActivatedLlmProviderDeclaration("openai")).toEqual(block("openai", "alpha-model"));
    activate(MATCHING, "openai", { llmProviderDeclaration: block("openai", "store-model") });
    expect(s.findActivatedLlmProviderDeclaration("openai")).toEqual(block("openai", "store-model"));
  });
});

describe("the installation shapes (packages and blocks taken from the real generated map at run time)", () => {
  it("every block the generated map holds is recorded when its package registers a matching adapter", async () => {
    const s = await store();
    const entries = await generatedEntries();
    expect(entries.length).toBeGreaterThan(0);
    for (const { packageName, provider } of entries) activate(packageName, provider);
    for (const { provider, block: declared } of entries) {
      expect(s.findActivatedLlmProviderDeclaration(provider)).toEqual(declared);
    }
  });

  it("a universe with one package fewer: the left-out provider has no record, the others do", async () => {
    const s = await store();
    const entries = await generatedEntries();
    expect(entries.length).toBeGreaterThan(1);
    const leftOut = entries[entries.length - 1];
    const installed = entries.slice(0, -1);
    for (const { packageName, provider } of installed) activate(packageName, provider);
    for (const { provider, block: declared } of installed) {
      expect(s.findActivatedLlmProviderDeclaration(provider)).toEqual(declared);
    }
    expect(s.findActivatedLlmProviderDeclaration(leftOut.provider)).toBeUndefined();
  });
});
