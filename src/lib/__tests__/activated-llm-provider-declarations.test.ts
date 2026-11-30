// cinatra#5115 — the host records the `cinatra.llmProvider` declaration of each
// LLM provider connector when it ACTIVATES (registers its LLM provider adapter on
// the live `ctx.capabilities` port), and forgets it at teardown. The connector
// packages below are made up; they are added to the compiled-in manifest (so the
// reserved adapter capability is open to them) and to the generated declaration
// map, next to the real entries the generator wrote for the pinned connectors.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { LLM_PROVIDER_ADAPTER_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";
import {
  createExtensionHostContext,
  createExtensionProbeHostContext,
  createNonDefaultVersionHostContext,
} from "@/lib/extension-host-context";
import { __resetCapabilityRegistry } from "@/lib/extension-capabilities-registry";
import { teardownExtensionCapabilities } from "@/lib/extension-capability-teardown";
import { beginVersionKeyedRegistration, __resetVersionKeyedServingForTests } from "@/lib/extension-version-keyed-serving";

const MATCHING = "@example-org/alpha-llm-connector";
const NO_BLOCK = "@example-org/bravo-llm-connector";
const MISMATCH = "@example-org/charlie-llm-connector";
const MALFORMED = "@example-org/delta-llm-connector";
const TWIN = "@example-org/echo-llm-connector";

const OPENAI = "@cinatra-ai/openai-connector";
const ANTHROPIC = "@cinatra-ai/anthropic-connector";
const GEMINI = "@cinatra-ai/gemini-connector";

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
  const madeUp = (packageName: string) => ({ packageName, kind: "connector" });
  return {
    ...actual,
    STATIC_EXTENSION_MANIFEST: {
      ...actual.STATIC_EXTENSION_MANIFEST,
      "@example-org/alpha-llm-connector": madeUp("@example-org/alpha-llm-connector"),
      "@example-org/bravo-llm-connector": madeUp("@example-org/bravo-llm-connector"),
      "@example-org/charlie-llm-connector": madeUp("@example-org/charlie-llm-connector"),
      "@example-org/delta-llm-connector": madeUp("@example-org/delta-llm-connector"),
      "@example-org/echo-llm-connector": madeUp("@example-org/echo-llm-connector"),
    },
    GENERATED_EXTENSION_LLM_PROVIDER_DECLARATIONS: {
      ...actual.GENERATED_EXTENSION_LLM_PROVIDER_DECLARATIONS,
      "@example-org/alpha-llm-connector": block("openai", "alpha-model"),
      "@example-org/charlie-llm-connector": block("anthropic", "charlie-model"),
      "@example-org/delta-llm-connector": { abiVersion: 2, provider: "openai", models: "not-a-catalog" },
      "@example-org/echo-llm-connector": block("openai", "echo-model"),
    },
  };
});

const ALL = [MATCHING, NO_BLOCK, MISMATCH, MALFORMED, TWIN, OPENAI, ANTHROPIC, GEMINI];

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
  const ctx = createExtensionHostContext(packageName, ["capabilities"], {}, identity);
  ctx.capabilities.registerProvider(LLM_PROVIDER_ADAPTER_CAPABILITY, { packageName, impl: adapter(providerId) });
}

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  for (const name of ALL) teardownExtensionCapabilities(name);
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
    const { ctx } = createExtensionProbeHostContext(MATCHING, ["capabilities"]);
    ctx.capabilities.registerProvider(LLM_PROVIDER_ADAPTER_CAPABILITY, { packageName: MATCHING, impl: adapter("openai") });
    expect(s.findActivatedLlmProviderDeclaration("openai")).toBeUndefined();
  });

  it("a non-default side-by-side version records nothing", async () => {
    const s = await store();
    const sink = beginVersionKeyedRegistration(MATCHING, "9.9.9");
    const ctx = createNonDefaultVersionHostContext(MATCHING, ["capabilities"], {}, sink, {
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

// red-first-pin: a valid store block replaces the bundled record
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

describe("the installation shapes of the pinned provider connectors (blocks read from the generated map)", () => {
  async function generatedBlock(packageName: string): Promise<unknown> {
    const { GENERATED_EXTENSION_LLM_PROVIDER_DECLARATIONS } = (await vi.importActual(
      "@/lib/generated/extensions.server",
    )) as { GENERATED_EXTENSION_LLM_PROVIDER_DECLARATIONS: Record<string, unknown> };
    expect(GENERATED_EXTENSION_LLM_PROVIDER_DECLARATIONS?.[packageName]).toBeDefined();
    return GENERATED_EXTENSION_LLM_PROVIDER_DECLARATIONS[packageName];
  }

  it("all three connectors activated: each provider's declaration is recorded", async () => {
    const s = await store();
    activate(OPENAI, "openai");
    activate(ANTHROPIC, "anthropic");
    activate(GEMINI, "gemini");
    expect(s.findActivatedLlmProviderDeclaration("openai")).toEqual(await generatedBlock(OPENAI));
    expect(s.findActivatedLlmProviderDeclaration("anthropic")).toEqual(await generatedBlock(ANTHROPIC));
    expect(s.findActivatedLlmProviderDeclaration("gemini")).toEqual(await generatedBlock(GEMINI));
  });

  it("only the two required connectors activated: the optional provider has no declaration", async () => {
    const s = await store();
    activate(OPENAI, "openai");
    activate(ANTHROPIC, "anthropic");
    expect(s.findActivatedLlmProviderDeclaration("openai")).toEqual(await generatedBlock(OPENAI));
    expect(s.findActivatedLlmProviderDeclaration("anthropic")).toEqual(await generatedBlock(ANTHROPIC));
    expect(s.findActivatedLlmProviderDeclaration("gemini")).toBeUndefined();
  });
});
