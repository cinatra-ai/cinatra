import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import * as policy from "@cinatra-ai/agents/llm-provider-policy";
import SetupAiPage from "../page";
import { continueSetupModelStepAction, selectSetupProviderAction } from "../actions";
import { readSetupProviderSelection, SETUP_PROVIDER_SELECTION_CONFIG_KEY } from "../readiness-state";

vi.mock("next/navigation", () => ({
  redirect: (url: string) => { throw new Error(url); },
}));
vi.mock("@/lib/auth-session", () => ({ requireAdminSession: async () => ({}) }));
vi.mock("@/lib/setup-wizard", () => ({
  getSetupWizardSteps: async () => [],
  getFirstIncompleteStep: () => undefined,
}));
vi.mock("@/lib/setup-provider-commit", () => ({
  deriveSetupAiStepState: async () => ({ ready: false, commitState: { kind: "absent" } }),
  readSetupProviderCommitState: () => ({ kind: "absent" }),
}));
vi.mock("@/lib/llm-provider-surfaces", () => ({
  getLlmProviderSurface: () => null,
  getLlmProviderSurfacePackageName: () => null,
}));
vi.mock("../model-step-form", () => ({}));
vi.mock("../openai-provider-step", () => ({}));
vi.mock("../anthropic-provider-step", () => ({}));
vi.mock("@/lib/admin/default-llm-provider-mutation", () => ({}));
vi.mock("@/lib/anthropic-setup-consent-store", () => ({}));
vi.mock("@/lib/nango-system", () => ({}));
vi.mock("@/lib/setup-provider-connection-writer", () => ({}));
vi.mock("@/lib/setup-readiness-saga", () => ({}));
vi.mock("@/lib/setup-readiness-ports", () => ({}));
vi.mock("@/lib/llm-credential-fingerprint", () => ({}));

const write = vi.fn();
let stored: string | null;
vi.mock("@/lib/database", () => ({
  readConnectorConfigFromDatabase: (key: string) => key === SETUP_PROVIDER_SELECTION_CONFIG_KEY ? stored : null,
  writeConnectorConfigToDatabase: (...args: unknown[]) => write(...args),
}));

const active = vi.spyOn(policy, "findActivatedLlmProviderDeclaration");

function offerOnly(choice: policy.LlmProvider | null) {
  active.mockImplementation((id) => {
    const provider = policy.LLM_PROVIDERS.find((known) => known === id);
    if (!provider) return undefined;
    return {
      abiVersion: policy.LLM_PROVIDER_ABI_VERSION,
      provider,
      capabilities: { function_tools: true, media_input: false, native_mcp: { status: "unsupported" } },
      models: { default: "vellith-model", allowed: ["vellith-model"] },
      defaultCapable: true,
      wizardEligible: provider === choice,
    };
  });
}

beforeEach(() => {
  stored = null;
  write.mockClear();
  active.mockReturnValue(undefined);
});

it("offers the current cards in order from the committed build with nothing active", async () => {
  const { wizardOfferedLlmProviders } = await import("@/lib/offered-llm-providers");
  expect(wizardOfferedLlmProviders()).toEqual(["openai", "anthropic"]);
});

it("renders only the declared choice and disables it without a surface", async () => {
  offerOnly("anthropic");
  const html = renderToStaticMarkup(await SetupAiPage({}));
  expect(html).not.toContain("setup-provider-openai");
  expect(html).toMatch(/<button(?=[^>]*setup-provider-anthropic)[^>]*disabled/);
  expect(html).toContain("connector is not installed or active");
});

it("rechecks the choice on submission and refuses an empty offer", async () => {
  const form = new FormData();
  form.set("provider", "gemini");
  offerOnly("gemini");
  await expect(selectSetupProviderAction(form)).rejects.toThrow(/^\/setup\/model\?stay=1$/);
  expect(write).toHaveBeenCalledWith(SETUP_PROVIDER_SELECTION_CONFIG_KEY, "gemini");

  offerOnly(null);
  await expect(selectSetupProviderAction(form)).rejects.toThrow("setup-provider-invalid");
  expect(await continueSetupModelStepAction(null, form)).toMatchObject({ ok: false, code: "provider-invalid" });
  expect(write).toHaveBeenCalledTimes(1);
});

it("keeps a stored pick only while its declaration allows it", () => {
  stored = "gemini";
  offerOnly("gemini");
  expect(readSetupProviderSelection()).toBe("gemini");
  offerOnly(null);
  expect(readSetupProviderSelection()).toBeNull();
});
