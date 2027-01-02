/**
 * `resolveAgentCreationDispatch` tests.
 *
 * Verifies:
 *   - INACTIVE pin → provider openai + the operator-configured OpenAI default
 *     model; with none stored, the default model the provider's ACTIVE
 *     connector declares (cinatra#5115: core keeps no model id of its own),
 *     never base gpt-5; with neither, no model (the adapter's own default).
 *   - ACTIVE pin → admin-configured provider/model.
 *   - ACTIVE pin on Anthropic ALWAYS uses skill-aware path:
 *     even when caller has no skill ids, the routing-to-skill-aware ensures
 *     the SkillDeliveryAdapter seam is consulted — function-tool fallback
 *     prevention).
 *   - Throws `AgentCreationPinConfigError` on misconfigured pin.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Hoisted mocks for the dynamic-import targets. `readStoredSettings` is the
// connector's answer of its saved settings (cinatra#5114).
const dbMock = vi.hoisted(() => ({
  isAgentCreationPinActive: vi.fn(() => false),
  readAgentCreationLlmProviderFromDatabase: vi.fn(() => null as string | null),
  readAgentCreationModelFromDatabase: vi.fn(() => null as string | null),
}));
vi.mock("@/lib/database", () => dbMock);
const readStoredSettings = vi.hoisted(() =>
  vi.fn(async (): Promise<{ defaultModel?: string }> => ({})),
);
vi.mock("@/lib/llm-provider-surfaces", () => ({
  getLlmProviderSurface: (providerId: string) =>
    providerId === "openai" ? { providerId, readStoredSettings } : null,
}));

import {
  resolveAgentCreationDispatch,
  AgentCreationPinConfigError,
} from "../resolve-agent-creation-dispatch";
import {
  madeUpLlmProviderDeclaration,
  recordLlmProviderDeclarations,
} from "./helpers/activated-llm-provider-declarations";

// A made-up openai connector whose declared default is not a real model id, so
// a pass proves the model came from the declaration and from nowhere else.
const DECLARED_DEFAULT = "made-up-declared-default-model";
const madeUpOpenAiConnector = [
  {
    packageName: "@example-org/made-up-openai-llm-connector",
    declaration: madeUpLlmProviderDeclaration("openai", {
      models: [DECLARED_DEFAULT, "made-up-other-model"],
      defaultCapable: true,
      wizardEligible: true,
    }),
  },
];

describe("resolveAgentCreationDispatch — pin INACTIVE default", () => {
  let clearDeclarations: () => void = () => {};
  beforeEach(() => {
    dbMock.isAgentCreationPinActive.mockReturnValue(false);
    dbMock.readAgentCreationLlmProviderFromDatabase.mockReturnValue(null);
    dbMock.readAgentCreationModelFromDatabase.mockReturnValue(null);
    // Out-of-box: the connector holds no chosen model.
    readStoredSettings.mockReset();
    readStoredSettings.mockResolvedValue({});
    clearDeclarations = recordLlmProviderDeclarations(madeUpOpenAiConnector);
  });
  afterEach(() => clearDeclarations());

  it("with no stored default model, uses the default the active openai connector declares", async () => {
    const result = await resolveAgentCreationDispatch({ hasSkillIds: true });
    expect(result.provider).toBe("openai");
    expect(result.model).toBe(DECLARED_DEFAULT);
    expect(result.useSkillAware).toBe(true);
  });

  it("returns useSkillAware=false when hasSkillIds=false", async () => {
    const result = await resolveAgentCreationDispatch({ hasSkillIds: false });
    expect(result.provider).toBe("openai");
    expect(result.model).toBe(DECLARED_DEFAULT);
    expect(result.useSkillAware).toBe(false);
  });

  it("HONORS the operator-configured OpenAI default model when one is stored", async () => {
    // /setup/model + /configuration/llm persist it in the connector;
    // the inactive-pin dispatch must use it verbatim, never base gpt-5.
    readStoredSettings.mockResolvedValue({ defaultModel: "gpt-5.4" });
    const result = await resolveAgentCreationDispatch({ hasSkillIds: true });
    expect(result.provider).toBe("openai");
    expect(result.model).toBe("gpt-5.4");
  });

  it("FALLS BACK to the declared default (NOT base gpt-5) when the settings read throws (e.g. DB unavailable)", async () => {
    readStoredSettings.mockRejectedValue(new Error("postgres unavailable"));
    const result = await resolveAgentCreationDispatch({ hasSkillIds: true });
    expect(result.provider).toBe("openai");
    expect(result.model).toBe(DECLARED_DEFAULT);
    expect(result.model).not.toBe("gpt-5");
  });

  it("passes no model when nothing is stored and no active connector declares a default (the adapter's own default applies)", async () => {
    clearDeclarations();
    const result = await resolveAgentCreationDispatch({ hasSkillIds: true });
    expect(result.provider).toBe("openai");
    expect(result.model).toBeUndefined();
  });
});

describe("resolveAgentCreationDispatch — pin ACTIVE", () => {
  beforeEach(() => {
    dbMock.isAgentCreationPinActive.mockReturnValue(true);
  });

  it("returns admin-configured provider/model when pinned on anthropic + opus-4-7", async () => {
    dbMock.readAgentCreationLlmProviderFromDatabase.mockReturnValue("anthropic");
    dbMock.readAgentCreationModelFromDatabase.mockReturnValue("claude-opus-4-7");
    const result = await resolveAgentCreationDispatch({ hasSkillIds: true });
    expect(result.provider).toBe("anthropic");
    expect(result.model).toBe("claude-opus-4-7");
    expect(result.useSkillAware).toBe(true);
  });

  it("forces useSkillAware=true for anthropic even when hasSkillIds=false", async () => {
    dbMock.readAgentCreationLlmProviderFromDatabase.mockReturnValue("anthropic");
    dbMock.readAgentCreationModelFromDatabase.mockReturnValue("claude-opus-4-7");
    const result = await resolveAgentCreationDispatch({ hasSkillIds: false });
    // Anthropic ALWAYS uses skill-aware to ensure the SkillDeliveryAdapter
    // seam is consulted — the dispatch-site empty-skill abort guard
    // (`AgentCreationDispatchAbortError`) is the belt-and-suspenders that
    // prevents an actual empty-skillIds call from reaching the orchestration.
    expect(result.useSkillAware).toBe(true);
  });

  it("respects hasSkillIds for openai pin", async () => {
    dbMock.readAgentCreationLlmProviderFromDatabase.mockReturnValue("openai");
    dbMock.readAgentCreationModelFromDatabase.mockReturnValue("gpt-5.5");
    const result1 = await resolveAgentCreationDispatch({ hasSkillIds: true });
    expect(result1.useSkillAware).toBe(true);
    const result2 = await resolveAgentCreationDispatch({ hasSkillIds: false });
    expect(result2.useSkillAware).toBe(false);
  });

  it("throws AgentCreationPinConfigError with code pin_active_but_unset when provider is null", async () => {
    dbMock.readAgentCreationLlmProviderFromDatabase.mockReturnValue(null);
    dbMock.readAgentCreationModelFromDatabase.mockReturnValue("claude-opus-4-7");
    await expect(resolveAgentCreationDispatch({ hasSkillIds: true })).rejects.toThrow(
      AgentCreationPinConfigError,
    );
    try {
      await resolveAgentCreationDispatch({ hasSkillIds: true });
    } catch (err) {
      expect((err as AgentCreationPinConfigError).code).toBe("pin_active_but_unset");
    }
  });

  it("throws AgentCreationPinConfigError with code pin_active_but_unset when model is null", async () => {
    dbMock.readAgentCreationLlmProviderFromDatabase.mockReturnValue("anthropic");
    dbMock.readAgentCreationModelFromDatabase.mockReturnValue(null);
    try {
      await resolveAgentCreationDispatch({ hasSkillIds: true });
    } catch (err) {
      expect((err as AgentCreationPinConfigError).code).toBe("pin_active_but_unset");
    }
  });

  it("throws AgentCreationPinConfigError with code invalid_provider_config when provider is junk", async () => {
    dbMock.readAgentCreationLlmProviderFromDatabase.mockReturnValue("claude-opus-4");
    dbMock.readAgentCreationModelFromDatabase.mockReturnValue("claude-opus-4-7");
    try {
      await resolveAgentCreationDispatch({ hasSkillIds: true });
    } catch (err) {
      expect((err as AgentCreationPinConfigError).code).toBe("invalid_provider_config");
    }
  });
});
