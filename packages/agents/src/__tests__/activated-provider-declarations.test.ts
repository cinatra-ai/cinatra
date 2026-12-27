import { expect, it } from "vitest";
import * as leaf from "../../../llm/src/activated-provider-declarations";
import * as policy from "../llm-provider-policy";
import { madeUpLlmProviderCatalog } from "./helpers/activated-llm-provider-declarations";

it("shares active declarations and keeps eligible providers in vocabulary order", () => {
  const entries = madeUpLlmProviderCatalog();
  const outside = "made-up-outside";
  try {
    expect(leaf.defaultCapableProviders()).toEqual([]);
    for (const { packageName, declaration } of entries) {
      policy.recordActivatedLlmProviderDeclaration(packageName, declaration);
      const stored = leaf.findActivatedLlmProviderDeclaration(declaration.provider);
      expect(stored).toEqual(declaration);
      expect(Object.isFrozen(stored?.models.allowed)).toBe(true);
    }
    leaf.recordActivatedLlmProviderDeclaration(outside, {
      ...entries[0].declaration,
      provider: outside as policy.LlmProvider,
      defaultCapable: true,
    });
    expect(policy.findActivatedLlmProviderDeclaration(outside)?.provider).toBe(outside);
    expect(leaf.defaultCapableProviders()).toEqual(["openai", "anthropic"]);
    leaf.clearActivatedLlmProviderDeclarationForPackage(entries[0].packageName);
    expect(policy.findActivatedLlmProviderDeclaration(entries[0].declaration.provider)).toBeUndefined();
    expect(policy.defaultCapableProviders()).toEqual(["openai"]);
    policy.clearActivatedLlmProviderDeclarationForPackage(outside);
    expect(leaf.findActivatedLlmProviderDeclaration(outside)).toBeUndefined();
  } finally {
    for (const { packageName } of entries) leaf.clearActivatedLlmProviderDeclarationForPackage(packageName);
    leaf.clearActivatedLlmProviderDeclarationForPackage(outside);
  }
});
