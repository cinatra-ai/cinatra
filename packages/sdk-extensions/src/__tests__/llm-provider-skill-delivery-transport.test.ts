/**
 * The optional `skillDeliveryTransport` key of the `cinatra.llmProvider` block
 * (cinatra#5112): a provider connector may declare the transport its skills
 * reach the model through. The key is optional, so every block without it
 * parses exactly as before; a value outside the transport names is refused by
 * the host parse and by the publish check alike; and the retiring version-1
 * shape cannot carry it.
 */
import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, it, expect } from "vitest";
import {
  LLM_PROVIDER_ABI_VERSION,
  LLM_PROVIDER_ABI_VERSION_V1_LEGACY,
  LLM_PROVIDER_V1_RETIREMENT_ALLOWLIST,
  LLM_PROVIDERS,
  LLM_SKILL_DELIVERY_TRANSPORTS,
  parseLlmProvider,
  validateLlmProviderForPublish,
} from "../llm-provider-contract";
import * as publicRoot from "../index";

/** A valid current-version block with made-up model ids; `over` patches any field. */
const block = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  abiVersion: LLM_PROVIDER_ABI_VERSION,
  provider: LLM_PROVIDERS[0],
  capabilities: {
    function_tools: true,
    media_input: false,
    native_mcp: { status: "unsupported" },
  },
  models: { default: "made-up-model", allowed: ["made-up-model"] },
  defaultCapable: true,
  wizardEligible: false,
  ...over,
});

describe("cinatra.llmProvider skillDeliveryTransport (cinatra#5112)", () => {
  it("names transports only, the three transport names of SkillDeliveryMode", () => {
    expect([...LLM_SKILL_DELIVERY_TRANSPORTS]).toEqual([
      "hosted_shell",
      "system_prompt_inline",
      "provider_container",
    ]);
    for (const name of LLM_SKILL_DELIVERY_TRANSPORTS) {
      expect(LLM_PROVIDERS as readonly string[]).not.toContain(name);
    }
  });

  // red-first-expect: a delivery mode names its transport
  it("holds only transport names in SkillDeliveryMode, and no name of a provider (cinatra#5111)", () => {
    const file = new URL("../llm-provider-adapter-contract.ts", import.meta.url);
    const source = ts.createSourceFile("contract.ts", readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    const members = source.statements.flatMap((s) =>
      ts.isTypeAliasDeclaration(s) && s.name.text === "SkillDeliveryMode" && ts.isUnionTypeNode(s.type)
        ? s.type.types.map((t) => t.getText(source))
        : []);
    expect(members, "a delivery mode names its transport").toEqual(
      ["hosted_shell", "system_prompt_inline", "provider_container", "personal_inline"].map((m) => JSON.stringify(m)));
  });

  it("is exported on the public root", () => {
    expect(publicRoot.LLM_SKILL_DELIVERY_TRANSPORTS).toBe(LLM_SKILL_DELIVERY_TRANSPORTS);
  });

  it("a block without the key parses unchanged and carries no transport", () => {
    const parsed = parseLlmProvider(block());
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.declaration.skillDeliveryTransport).toBeUndefined();
    expect(validateLlmProviderForPublish(block())).toEqual({ valid: true, errors: [] });
  });

  it("accepts each transport name, at the host and at publish", () => {
    for (const skillDeliveryTransport of LLM_SKILL_DELIVERY_TRANSPORTS) {
      const parsed = parseLlmProvider(block({ skillDeliveryTransport }));
      expect(parsed.ok).toBe(true);
      if (parsed.ok) expect(parsed.declaration.skillDeliveryTransport).toBe(skillDeliveryTransport);
      expect(validateLlmProviderForPublish(block({ skillDeliveryTransport })).valid).toBe(true);
    }
  });

  it("refuses a made-up transport and a non-string, at the host and at publish", () => {
    for (const skillDeliveryTransport of ["made_up_transport", 7, null]) {
      const parsed = parseLlmProvider(block({ skillDeliveryTransport }));
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.diagnostic).toContain("skillDeliveryTransport");
      expect(validateLlmProviderForPublish(block({ skillDeliveryTransport })).valid).toBe(false);
    }
  });

  it("the retiring version-1 shape cannot bring the key in through its migration", () => {
    const legacyProvider = LLM_PROVIDER_V1_RETIREMENT_ALLOWLIST[0];
    const legacy = {
      abiVersion: LLM_PROVIDER_ABI_VERSION_V1_LEGACY,
      provider: legacyProvider,
      capabilities: {
        function_tools: true,
        media_input: false,
        native_mcp: { status: "unsupported" },
      },
      models: { default: "made-up-model", allowed: ["made-up-model"] },
    };
    // Without the key the allowlisted legacy block still migrates.
    expect(parseLlmProvider(legacy).ok).toBe(true);
    // With it, the legacy shape is refused.
    expect(parseLlmProvider({ ...legacy, skillDeliveryTransport: "hosted_shell" }).ok).toBe(false);
  });
});
