/**
 * cinatra#5112: core reads the skill delivery transport a provider's ACTIVE
 * connector declares. Made-up package names and model ids only. The reader
 * answers only when exactly one active package declares the provider, like the
 * other activated-declaration readers.
 *
 * Before the reader exists every test fails on the missing export:
 * red-first-expect: declaredSkillDeliveryTransport) is not a function
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  LLM_PROVIDERS,
  clearActivatedLlmProviderDeclarationForPackage,
  recordActivatedLlmProviderDeclaration,
  type LlmProviderDeclaration,
  type LlmSkillDeliveryTransport,
} from "@cinatra-ai/agents/llm-provider-policy";
import { declaredSkillDeliveryTransport } from "../llm-provider-surfaces";

const PROVIDER = LLM_PROVIDERS[0];
const PACKAGES = ["@made-up/first-provider-connector", "@made-up/second-provider-connector"];

function declaration(transport?: LlmSkillDeliveryTransport): LlmProviderDeclaration {
  return {
    abiVersion: 2,
    provider: PROVIDER,
    capabilities: { function_tools: true, media_input: false, native_mcp: { status: "unsupported" } },
    models: { default: "made-up-model", allowed: ["made-up-model"] },
    defaultCapable: true,
    wizardEligible: false,
    ...(transport === undefined ? {} : { skillDeliveryTransport: transport }),
  };
}

afterEach(() => {
  for (const pkg of PACKAGES) clearActivatedLlmProviderDeclarationForPackage(pkg);
});

describe("declaredSkillDeliveryTransport (cinatra#5112)", () => {
  it("answers nothing when no active connector declares the provider", () => {
    expect(declaredSkillDeliveryTransport(PROVIDER)).toBeUndefined();
  });

  it("answers nothing when the active connector declares no transport", () => {
    recordActivatedLlmProviderDeclaration(PACKAGES[0], declaration());
    expect(declaredSkillDeliveryTransport(PROVIDER)).toBeUndefined();
  });

  it("answers the transport the one active connector declares", () => {
    recordActivatedLlmProviderDeclaration(PACKAGES[0], declaration("system_prompt_inline"));
    expect(declaredSkillDeliveryTransport(PROVIDER)).toBe("system_prompt_inline");
  });

  it("answers nothing when two active packages declare the same provider", () => {
    recordActivatedLlmProviderDeclaration(PACKAGES[0], declaration("hosted_shell"));
    recordActivatedLlmProviderDeclaration(PACKAGES[1], declaration("hosted_shell"));
    expect(declaredSkillDeliveryTransport(PROVIDER)).toBeUndefined();
  });

  it("answers nothing for another provider", () => {
    recordActivatedLlmProviderDeclaration(PACKAGES[0], declaration("provider_container"));
    expect(declaredSkillDeliveryTransport("made-up-provider")).toBeUndefined();
  });
});
