/**
 * Contract tests for `llm-provider-policy.ts`: the default model a provider's
 * connector declares (cinatra#5115: core keeps no default model id of its own)
 * and the capability matrix read from the activated declarations.
 *
 * Run: cd packages/agents && pnpm exec vitest run \
 *      src/__tests__/llm-provider-policy.test.ts
 */
import { readFileSync } from "node:fs";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  ALLOWED_MODEL_IDS,
  defaultModelIdFor,
  canProviderSatisfyCapability,
  providersForCapability,
  describeCapabilityRequirement,
  recordActivatedLlmProviderDeclaration,
} from "../llm-provider-policy";
import {
  madeUpLlmProviderCatalog,
  madeUpLlmProviderDeclaration,
  recordLlmProviderDeclarations,
} from "./helpers/activated-llm-provider-declarations";

// cinatra#5115: the readers answer from the ACTIVATED declarations. This is a
// core test that must pass with only the required extensions present, so it
// records made-up declarations (one per provider id, made-up package and model
// names) with the facts the matrix assertions need: media_input on gemini only,
// native_mcp on openai and anthropic, function_tools on all three.
let clearDeclarations: () => void = () => {};
beforeAll(() => {
  clearDeclarations = recordLlmProviderDeclarations(madeUpLlmProviderCatalog());
});
afterAll(() => clearDeclarations());

describe("the default model a connector declares (cinatra#5115)", () => {
  it("is the models.default of the provider's activated declaration", () => {
    for (const { declaration } of madeUpLlmProviderCatalog()) {
      expect(defaultModelIdFor(declaration.provider)).toBe(declaration.models.default);
    }
  });

  it("is undefined for a provider with no activated declaration", () => {
    expect(defaultModelIdFor("made-up-provider-with-no-connector")).toBeUndefined();
  });

  it("follows the declaration: a different connector default is answered as declared", () => {
    const packageName = "@example-org/made-up-openai-llm-connector";
    const original = madeUpLlmProviderCatalog().find((e) => e.packageName === packageName)!;
    const changed = madeUpLlmProviderDeclaration("openai", {
      native_mcp: "native",
      models: ["made-up-openai-model-mini", "made-up-openai-model"],
      defaultCapable: true,
      wizardEligible: true,
    });
    recordActivatedLlmProviderDeclaration(packageName, changed);
    try {
      expect(defaultModelIdFor("openai")).toBe("made-up-openai-model-mini");
    } finally {
      recordActivatedLlmProviderDeclaration(packageName, original.declaration);
    }
  });

  it("core exports no default model id of its own", async () => {
    const policy = (await import("../llm-provider-policy")) as Record<string, unknown>;
    expect(Object.keys(policy).filter((k) => /^DEFAULT_\w*MODEL/.test(k))).toEqual([]);
    // The package entry re-exports the policy; read its source rather than
    // loading the whole package in this unit test.
    const index = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
    expect(index.match(/\bDEFAULT_\w*MODEL\w*/g) ?? []).toEqual([]);
    expect(index).toMatch(/\bdefaultModelIdFor\b/);
  });
});

// Capability matrix — the single source of truth moved here from
// _llm-dispatch.ts (engineering#417). These lock the matrix so the bridge
// resolver + actionable error wording cannot drift.
describe("capability matrix", () => {
  it("media_input → gemini only", () => {
    expect(canProviderSatisfyCapability("gemini", "media_input")).toBe(true);
    expect(canProviderSatisfyCapability("openai", "media_input")).toBe(false);
    expect(canProviderSatisfyCapability("anthropic", "media_input")).toBe(false);
    expect(providersForCapability("media_input")).toEqual(["gemini"]);
  });

  it("function_tools → all three providers", () => {
    expect(providersForCapability("function_tools")).toEqual([
      "openai",
      "anthropic",
      "gemini",
    ]);
  });

  // red-first-pin: ALLOWED_MODEL_IDS answers the models of the active declarations
  it("ALLOWED_MODEL_IDS answers the models of the active declarations", () => {
    expect(ALLOWED_MODEL_IDS.openai).toEqual(["made-up-openai-model", "made-up-openai-model-mini"]);
    expect(ALLOWED_MODEL_IDS.anthropic).toEqual(["made-up-anthropic-model", "made-up-anthropic-model-lite"]);
    expect(ALLOWED_MODEL_IDS.gemini).toEqual(["made-up-gemini-model"]);
  });

  it("native_mcp → openai | anthropic (gemini excluded)", () => {
    expect(canProviderSatisfyCapability("gemini", "native_mcp")).toBe(false);
    expect(providersForCapability("native_mcp")).toEqual(["openai", "anthropic"]);
  });
});

describe("describeCapabilityRequirement", () => {
  it("default phrasing names the satisfying provider(s), not a connector package", () => {
    const msg = describeCapabilityRequirement("media_input");
    expect(msg).toContain("media_input");
    expect(msg).toContain("gemini");
    expect(msg).toContain("no installed");
    // True-IoC: core must NOT name a specific connector-package instance.
    expect(msg).not.toContain("@cinatra-ai/");
    expect(msg).not.toContain("-connector");
  });

  it("incompatible-provider phrasing names the active provider + alternatives", () => {
    const msg = describeCapabilityRequirement("native_mcp", {
      incompatibleProvider: "gemini",
    });
    expect(msg).toContain("native_mcp");
    expect(msg).toContain('provider "gemini" cannot satisfy');
    expect(msg).toContain("openai");
    expect(msg).toContain("anthropic");
    expect(msg).not.toContain("@cinatra-ai/");
  });
});
