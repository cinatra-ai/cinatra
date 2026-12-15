/**
 * cinatra#5112: core reads what a provider's ACTIVE connectors declare as its
 * skill delivery transport, three ways: declared, none, or refused. Made-up
 * package names and model ids only. A transport is "declared" only when
 * exactly one active package declares the provider; a refused block that
 * carries the key, or several declaring packages where one declares a
 * transport, is "refused" and never reads as "none".
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  LLM_PROVIDERS,
  clearActivatedLlmProviderDeclarationForPackage,
  recordActivatedLlmProviderDeclaration,
  recordRefusedSkillDeliveryTransport,
  type LlmProviderDeclaration,
  type LlmSkillDeliveryTransport,
} from "@cinatra-ai/agents/llm-provider-policy";
import * as surfaces from "../llm-provider-surfaces";

/** The reader, read at call time (an AssertionError, not a TypeError, where it does not exist). */
function declaredSkillDeliveryTransport(provider: string): unknown {
  const reader = (surfaces as Record<string, unknown>).declaredSkillDeliveryTransport;
  expect(typeof reader).toBe("function");
  return (reader as (p: string) => unknown)(provider);
}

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
  it("answers none when no active connector declares the provider", () => {
    expect(declaredSkillDeliveryTransport(PROVIDER)).toEqual({ kind: "none" });
  });

  it("answers none when the active connector declares no transport", () => {
    recordActivatedLlmProviderDeclaration(PACKAGES[0], declaration());
    expect(declaredSkillDeliveryTransport(PROVIDER)).toEqual({ kind: "none" });
  });

  it("answers the transport the one active connector declares", () => {
    recordActivatedLlmProviderDeclaration(PACKAGES[0], declaration("system_prompt_inline"));
    expect(declaredSkillDeliveryTransport(PROVIDER)).toEqual({
      kind: "declared",
      transport: "system_prompt_inline",
    });
  });

  it("answers refused when two active packages declare the provider and one declares a transport", () => {
    recordActivatedLlmProviderDeclaration(PACKAGES[0], declaration("hosted_shell"));
    recordActivatedLlmProviderDeclaration(PACKAGES[1], declaration());
    expect(declaredSkillDeliveryTransport(PROVIDER)).toMatchObject({ kind: "refused" });
  });

  it("answers none when two active packages declare the provider and neither declares a transport", () => {
    recordActivatedLlmProviderDeclaration(PACKAGES[0], declaration());
    recordActivatedLlmProviderDeclaration(PACKAGES[1], declaration());
    expect(declaredSkillDeliveryTransport(PROVIDER)).toEqual({ kind: "none" });
  });

  it("answers refused for the provider of a package whose block with the key was refused", () => {
    recordRefusedSkillDeliveryTransport(PACKAGES[0], PROVIDER);
    const answer = declaredSkillDeliveryTransport(PROVIDER);
    expect(answer).toMatchObject({ kind: "refused" });
    expect(JSON.stringify(answer)).toContain(PACKAGES[0]);
  });

  it("a later valid record of the same package replaces its refusal, and a clear forgets it", () => {
    recordRefusedSkillDeliveryTransport(PACKAGES[0], PROVIDER);
    recordActivatedLlmProviderDeclaration(PACKAGES[0], declaration("provider_container"));
    expect(declaredSkillDeliveryTransport(PROVIDER)).toEqual({ kind: "declared", transport: "provider_container" });
    recordRefusedSkillDeliveryTransport(PACKAGES[0], PROVIDER);
    clearActivatedLlmProviderDeclarationForPackage(PACKAGES[0]);
    expect(declaredSkillDeliveryTransport(PROVIDER)).toEqual({ kind: "none" });
  });

  it("answers none for another provider", () => {
    recordActivatedLlmProviderDeclaration(PACKAGES[0], declaration("provider_container"));
    recordRefusedSkillDeliveryTransport(PACKAGES[1], PROVIDER);
    expect(declaredSkillDeliveryTransport("made-up-provider")).toEqual({ kind: "none" });
  });
});
