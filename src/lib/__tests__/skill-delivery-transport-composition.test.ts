// cinatra#5112 — the COMPOSITION of the three parts that decide a provider's
// skill delivery: the host's parse of a connector's `cinatra.llmProvider` block
// on the real registration path (`extension-host-context`), the real reader
// (`declaredSkillDeliveryTransport`) and the real resolver
// (`resolveSkillDeliveryMechanism` / `isInlineSkillMechanism`).
//
// A block that carries `skillDeliveryTransport` and is refused must make
// delivery fail closed, never fall back to core's provider map; a valid
// declared transport decides; a block without the key takes the map exactly as
// before the key existed (also when that block is refused for another reason).
//
// The connector packages are made up; they are added to the compiled-in
// manifest (so the reserved adapter capability is open to them) and to the
// generated declaration map. Provider ids are taken from the provider list by
// position; model ids are made up.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { LLM_PROVIDER_ADAPTER_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";
import { LLM_PROVIDERS } from "@cinatra-ai/sdk-extensions/llm-provider-contract";
import {
  isInlineSkillMechanism,
  resolveSkillDeliveryMechanism,
} from "@cinatra-ai/skills/injection";
import { createExtensionHostContext } from "@/lib/extension-host-context";
import { __resetCapabilityRegistry } from "@/lib/extension-capabilities-registry";
import { teardownExtensionCapabilities } from "@/lib/extension-capability-teardown";
import { __resetVersionKeyedServingForTests } from "@/lib/extension-version-keyed-serving";
import { declaredSkillDeliveryTransport } from "@/lib/llm-provider-surfaces";

const UNKNOWN_TRANSPORT = "@example-org/kilo-llm-connector";
const VALID_TRANSPORT = "@example-org/lima-llm-connector";
const NO_KEY = "@example-org/mike-llm-connector";
const KEY_OTHER_FAULT = "@example-org/november-llm-connector";
const NO_KEY_MALFORMED = "@example-org/oscar-llm-connector";
const KEY_MISMATCH = "@example-org/papa-llm-connector";
const MADE_UP = [UNKNOWN_TRANSPORT, VALID_TRANSPORT, NO_KEY, KEY_OTHER_FAULT, NO_KEY_MALFORMED, KEY_MISMATCH];

const [FIRST, SECOND] = LLM_PROVIDERS;

vi.mock("@/lib/generated/extensions.server", async (importOriginal) => {
  const actual = await importOriginal<Record<string, Record<string, unknown>>>();
  const { LLM_PROVIDERS: providers } = await import("@cinatra-ai/sdk-extensions/llm-provider-contract");
  const block = (provider: string, extra: Record<string, unknown> = {}) => ({
    abiVersion: 2,
    provider,
    capabilities: { function_tools: true, media_input: false, native_mcp: { status: "unsupported" } },
    models: { default: "made-up-model", allowed: ["made-up-model"] },
    defaultCapable: false,
    wizardEligible: false,
    ...extra,
  });
  const madeUp = (packageName: string) => ({ packageName, kind: "connector" });
  return {
    ...actual,
    STATIC_EXTENSION_MANIFEST: {
      ...actual.STATIC_EXTENSION_MANIFEST,
      "@example-org/kilo-llm-connector": madeUp("@example-org/kilo-llm-connector"),
      "@example-org/lima-llm-connector": madeUp("@example-org/lima-llm-connector"),
      "@example-org/mike-llm-connector": madeUp("@example-org/mike-llm-connector"),
      "@example-org/november-llm-connector": madeUp("@example-org/november-llm-connector"),
      "@example-org/oscar-llm-connector": madeUp("@example-org/oscar-llm-connector"),
      "@example-org/papa-llm-connector": madeUp("@example-org/papa-llm-connector"),
    },
    GENERATED_EXTENSION_LLM_PROVIDER_DECLARATIONS: {
      ...actual.GENERATED_EXTENSION_LLM_PROVIDER_DECLARATIONS,
      "@example-org/kilo-llm-connector": block(providers[0], { skillDeliveryTransport: "made_up_transport" }),
      "@example-org/lima-llm-connector": block(providers[0], { skillDeliveryTransport: "system_prompt_inline" }),
      "@example-org/mike-llm-connector": block(providers[0]),
      "@example-org/november-llm-connector": {
        ...block(providers[0], { skillDeliveryTransport: "hosted_shell" }),
        models: "not-a-catalog",
      },
      "@example-org/oscar-llm-connector": { ...block(providers[0]), models: "not-a-catalog" },
      "@example-org/papa-llm-connector": block(providers[1], { skillDeliveryTransport: "hosted_shell" }),
    },
  };
});

function adapter(providerId: string) {
  return { abiVersion: 1, providerId, createAdapter: async () => null };
}

/** Activate `packageName` through the real live port: register its adapter (the host parses its block). */
function activate(packageName: string, providerId: string) {
  const ctx = createExtensionHostContext(packageName, ["capabilities"], {}, undefined);
  ctx.capabilities.registerProvider(LLM_PROVIDER_ADAPTER_CAPABILITY, { packageName, impl: adapter(providerId) });
}

/** The two product callers' composition: the real reader feeds the real resolver. */
const mechanismOf = (provider: string) => resolveSkillDeliveryMechanism(provider, declaredSkillDeliveryTransport(provider));
const inlineOf = (provider: string) => isInlineSkillMechanism(provider, declaredSkillDeliveryTransport(provider));
// With nothing declared, the first provider (no entry left in core) takes the
// inline transport, and the second keeps core's container entry (cinatra#5117).
const FIRST_UNDECLARED = "inline";
const SECOND_UNDECLARED = "container";

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  for (const name of MADE_UP) teardownExtensionCapabilities(name);
  __resetCapabilityRegistry();
  __resetVersionKeyedServingForTests();
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  for (const name of MADE_UP) teardownExtensionCapabilities(name);
  warn.mockRestore();
});

describe("a declared transport through registration, reader and resolver (cinatra#5112)", () => {
  it("an unknown transport in the block: the host refuses the block and delivery fails closed", () => {
    expect(() => activate(UNKNOWN_TRANSPORT, FIRST)).not.toThrow();
    expect(() => mechanismOf(FIRST)).toThrow(/is refused/);
    expect(() => inlineOf(FIRST)).toThrow(/is refused/);
  });

  it("a valid declared transport decides, over the map", () => {
    activate(VALID_TRANSPORT, FIRST);
    expect(mechanismOf(FIRST)).toBe("inline");
    expect(inlineOf(FIRST)).toBe(true);
  });

  it("a block without the key takes the map exactly as before", () => {
    activate(NO_KEY, FIRST);
    expect(declaredSkillDeliveryTransport(FIRST)).toEqual({ kind: "none" });
    expect(mechanismOf(FIRST)).toBe(FIRST_UNDECLARED);
  });

  it("a block with the key refused for another fault also fails closed", () => {
    activate(KEY_OTHER_FAULT, FIRST);
    expect(() => mechanismOf(FIRST)).toThrow(/is refused/);
  });

  it("a block WITHOUT the key refused for a fault that exists before the key keeps the map (no change)", () => {
    activate(NO_KEY_MALFORMED, FIRST);
    expect(declaredSkillDeliveryTransport(FIRST)).toEqual({ kind: "none" });
    expect(mechanismOf(FIRST)).toBe(FIRST_UNDECLARED);
  });

  it("a block with the key naming another provider than its adapter fails closed for the adapter's provider", () => {
    activate(KEY_MISMATCH, FIRST);
    expect(() => mechanismOf(FIRST)).toThrow(/is refused/);
    expect(mechanismOf(SECOND)).toBe(SECOND_UNDECLARED);
  });

  it("teardown forgets the refusal: the provider takes the map again", () => {
    activate(UNKNOWN_TRANSPORT, FIRST);
    teardownExtensionCapabilities(UNKNOWN_TRANSPORT);
    expect(mechanismOf(FIRST)).toBe(FIRST_UNDECLARED);
  });
});
