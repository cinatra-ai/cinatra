// Main's fixed list gave these two results as well:
// red-first-pin: neither offers nor saves a declared provider that the step has no key field for
// red-first-pin: lets the committed provider be verified again after its connector withdrew it from setup
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import * as policy from "@cinatra-ai/agents/llm-provider-policy";
import SetupAiPage from "../page";
import { continueSetupModelStepAction, selectSetupProviderAction } from "../actions";
import { readSetupProviderSelection, SETUP_PROVIDER_SELECTION_CONFIG_KEY } from "../readiness-state";

vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw Object.assign(new Error(url), { digest: `NEXT_REDIRECT;replace;${url};307;` });
  },
}));
vi.mock("@/lib/auth-session", () => ({
  requireAdminSession: async () => ({}),
  getActorContext: async () => ({}),
}));
vi.mock("@/lib/setup-wizard", () => ({
  getSetupWizardSteps: async () => [],
  getFirstIncompleteStep: () => undefined,
}));
const renewFingerprint = vi.fn<(input: unknown) => boolean>(() => true);
vi.mock("@/lib/setup-provider-commit", () => ({
  readSetupProviderCommitSnapshot: () => ({ raw: "the stored commitment", state: commitState }),
  refreshCommittedCredentialFingerprint: (input: unknown) => renewFingerprint(input),
  deriveSetupAiStepState: async () => ({ ready: false, credentialFresh: false, commitState }),
  readSetupProviderCommitState: () => commitState,
}));
vi.mock("@/lib/llm-provider-surfaces", () => ({
  getLlmProviderSurface: () => null,
  getLlmProviderSurfacePackageName: () => null,
}));
vi.mock("../model-step-form", () => ({
  SetupModelStepForm: ({ testId, children }: { testId: string; children: unknown }) => [testId, children],
}));
vi.mock("../openai-provider-step", () => ({
  isOpenAIConnectionReady: async () => false,
  SetupOpenAIProviderStep: () => "key field",
}));
vi.mock("../anthropic-provider-step", () => ({}));
vi.mock("@/lib/admin/default-llm-provider-mutation", () => ({}));
vi.mock("@/lib/anthropic-setup-consent-store", () => ({}));
vi.mock("@/lib/nango-system", () => ({}));
const save = vi.fn();
vi.mock("@/lib/setup-provider-connection-writer", () => ({
  saveSetupProviderConnection: (...args: unknown[]) => save(...args),
}));
const verify = vi.fn<(input: { provider: string }) => Promise<unknown>>(async () => ({ ok: true, receipt: {} }));
vi.mock("@/lib/setup-readiness-saga", () => ({
  runSetupReadinessSaga: (input: { provider: string }) => verify(input),
  sanitizeReadinessMessage: (text: string) => text,
}));
vi.mock("@/lib/setup-readiness-ports", () => ({ createSetupReadinessPorts: () => ({}) }));
vi.mock("@/lib/llm-credential-fingerprint", () => ({
  readLiveCredentialFingerprint: async () => liveKey,
}));

const write = vi.fn();
let stored: string | null;
let liveKey: { status: string; fingerprint?: string };
let commitState: { kind: string; commitment?: { provider: string } };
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
  liveKey = { status: "absent" };
  commitState = { kind: "absent" };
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
  form.set("provider", "anthropic");
  offerOnly("anthropic");
  await expect(selectSetupProviderAction(form)).rejects.toThrow(/^\/setup\/model\?stay=1$/);
  expect(write).toHaveBeenCalledWith(SETUP_PROVIDER_SELECTION_CONFIG_KEY, "anthropic");

  offerOnly(null);
  await expect(selectSetupProviderAction(form)).rejects.toThrow("setup-provider-invalid");
  expect(await continueSetupModelStepAction(null, form)).toMatchObject({ ok: false, code: "provider-invalid" });
  expect(write).toHaveBeenCalledTimes(1);
});

it("keeps a stored pick only while its declaration allows it", () => {
  stored = "anthropic";
  offerOnly("anthropic");
  expect(readSetupProviderSelection()).toBe("anthropic");
  offerOnly(null);
  expect(readSetupProviderSelection()).toBeNull();
});

it("neither offers nor saves a declared provider that the step has no key field for", async () => {
  offerOnly("gemini");
  stored = "gemini";
  expect(renderToStaticMarkup(await SetupAiPage({}))).not.toContain("setup-provider-gemini");
  expect(readSetupProviderSelection()).toBeNull();

  const form = new FormData();
  form.set("provider", "gemini");
  form.set("apiKey", "a made-up key");
  await expect(selectSetupProviderAction(form)).rejects.toThrow("setup-provider-invalid");
  expect(await continueSetupModelStepAction(null, form)).toMatchObject({ ok: false, code: "provider-invalid" });
  expect(save).not.toHaveBeenCalled();
});

it("lets the committed provider be verified again after its connector withdrew it from setup", async () => {
  offerOnly("anthropic");
  commitState = { kind: "committed", commitment: { provider: "openai" } };
  const html = renderToStaticMarkup(await SetupAiPage({}));
  expect(html).toContain("setup-provider-openai");
  expect(html).toContain("setup-openai-connection-form");
  expect(html).toContain("key field");

  const form = new FormData();
  form.set("provider", "openai");
  await expect(selectSetupProviderAction(form)).rejects.toThrow(/^\/setup\/model\?stay=1$/);
  // The step asks for the key. It does not refuse the provider.
  expect(await continueSetupModelStepAction(null, form)).toMatchObject({ ok: false, code: "key-missing" });
  expect(renewFingerprint).not.toHaveBeenCalled();

  // With a readable key the verification runs to its end and renews the fingerprint.
  liveKey = { status: "readable", fingerprint: "a renewed fingerprint" };
  await expect(continueSetupModelStepAction(null, form)).rejects.toThrow(/^\/setup\/model$/);
  expect(verify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ provider: "openai" }));
  expect(renewFingerprint).toHaveBeenCalledExactlyOnceWith({
    expectedRaw: "the stored commitment",
    commitment: { provider: "openai" },
    credentialFingerprint: "a renewed fingerprint",
  });

  form.set("provider", "anthropic");
  await expect(continueSetupModelStepAction(null, form)).rejects.toThrow("setup-provider-locked");
});
