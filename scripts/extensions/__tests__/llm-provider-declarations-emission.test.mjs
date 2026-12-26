// cinatra#5115 — the manifest generator emits each compiled-in connector's RAW
// `cinatra.llmProvider` block into GENERATED_EXTENSION_LLM_PROVIDER_DECLARATIONS
// (src/lib/generated/extensions.server.ts), the map the host reads when a
// compiled-in connector registers its LLM provider adapter. Pins the raw
// pass-through and the emitted map for a fixture tree of made-up packs.
import { describe, it, expect } from "vitest";
import * as generator from "../generate-extension-manifest.mjs";

const { llmProviderDeclarationOf, emitLlmProviderDeclarations } = generator;

const ALPHA_BLOCK = {
  abiVersion: 2,
  provider: "openai",
  capabilities: { function_tools: true, media_input: false, native_mcp: { status: "unsupported" } },
  models: { default: "alpha-model", allowed: ["alpha-model"] },
  defaultCapable: false,
  wizardEligible: false,
};

const FIXTURE_TREE = [
  { packageName: "@example-org/alpha-llm-connector", cinatra: { kind: "connector", llmProvider: ALPHA_BLOCK } },
  { packageName: "@example-org/beta-connector", cinatra: { kind: "connector" } },
  { packageName: "@example-org/gamma-llm-connector", cinatra: { kind: "connector", llmProvider: "not-a-block" } },
];

/** The emitted body parsed back into the object the generated module exports. */
function parseEmittedBody(body) {
  return JSON.parse(`{${body.replace(/,\s*$/, "")}}`);
}

function recordsOf(tree) {
  return tree.map((p) => ({
    packageName: p.packageName,
    llmProviderDeclaration: llmProviderDeclarationOf(p.cinatra),
  }));
}

describe("llmProviderDeclarationOf — the raw cinatra.llmProvider pass-through", () => {
  it("carries a present block as-is and nothing when the manifest declares none", () => {
    expect(typeof llmProviderDeclarationOf).toBe("function");
    expect(llmProviderDeclarationOf({ llmProvider: ALPHA_BLOCK })).toEqual(ALPHA_BLOCK);
    expect(llmProviderDeclarationOf({ kind: "connector" })).toBeUndefined();
    expect(llmProviderDeclarationOf(undefined)).toBeUndefined();
  });

  it("carries a malformed value UNVALIDATED (the host parses it and drops it)", () => {
    expect(typeof llmProviderDeclarationOf).toBe("function");
    expect(llmProviderDeclarationOf({ llmProvider: "not-a-block" })).toBe("not-a-block");
  });
});

describe("emitLlmProviderDeclarations — the generated map for a fixture tree", () => {
  it("lists only the packs that declare the block, keyed by package name, with the raw block", () => {
    expect(typeof emitLlmProviderDeclarations).toBe("function");
    const map = parseEmittedBody(emitLlmProviderDeclarations(recordsOf(FIXTURE_TREE)));
    expect(Object.keys(map)).toEqual(["@example-org/alpha-llm-connector", "@example-org/gamma-llm-connector"]);
    expect(map["@example-org/alpha-llm-connector"]).toEqual(ALPHA_BLOCK);
    expect(map["@example-org/gamma-llm-connector"]).toBe("not-a-block");
    expect("@example-org/beta-connector" in map).toBe(false);
  });

  it("is deterministic: the same records emit the same text", () => {
    expect(typeof emitLlmProviderDeclarations).toBe("function");
    const once = emitLlmProviderDeclarations(recordsOf(FIXTURE_TREE));
    const twice = emitLlmProviderDeclarations(recordsOf(structuredClone(FIXTURE_TREE)));
    expect(twice).toBe(once);
  });
});
