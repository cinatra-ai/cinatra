// Main gives this result as well:
// red-first-pin: offers the provider of the one owner and hands the key to that package
// One package owns a provider in the setup step: the only one that registers the
// provider's surface and the only active one that declares the provider. The page,
// the two actions and the writer ask the same function (cinatra#5115).
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  LLM_PROVIDER_ABI_VERSION,
  clearActivatedLlmProviderDeclarationForPackage,
  recordActivatedLlmProviderDeclaration,
} from "@cinatra-ai/agents/llm-provider-policy";
import { LLM_PROVIDER_SURFACE_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";
import { __resetCapabilityRegistry, registerCapabilityProvider } from "@/lib/extension-capabilities-registry";
import { getLlmProviderSurfacePackageName } from "@/lib/llm-provider-surfaces";
import { saveSetupProviderConnection } from "@/lib/setup-provider-connection-writer";
import SetupAiPage from "../page";
import { continueSetupModelStepAction, selectSetupProviderAction } from "../actions";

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
const claim = vi.fn(() => ({ ok: true, claim: { nonce: "n", priorDefault: "openai" } }));
vi.mock("@/lib/setup-provider-commit", () => ({
  deriveSetupAiStepState: async () => ({ ready: false, credentialFresh: false, commitState: { kind: "absent" } }),
  readSetupProviderCommitState: () => ({ kind: "absent" }),
  beginSetupProviderClaim: () => claim(),
  releaseSetupProviderClaim: () => undefined,
}));
vi.mock("../model-step-form", () => ({ SetupModelStepForm: () => null }));
vi.mock("../openai-provider-step", () => ({ isOpenAIConnectionReady: async () => false, SetupOpenAIProviderStep: () => null }));
vi.mock("../anthropic-provider-step", () => ({}));
vi.mock("@/lib/admin/default-llm-provider-mutation", () => ({}));
vi.mock("@/lib/anthropic-setup-consent-store", () => ({}));
vi.mock("@/lib/nango-system", () => ({}));
vi.mock("@/lib/setup-readiness-saga", () => ({ sanitizeReadinessMessage: (text: string) => text }));
vi.mock("@/lib/setup-readiness-ports", () => ({}));
vi.mock("@/lib/llm-credential-fingerprint", () => ({ readLiveCredentialFingerprint: async () => ({ status: "absent" }) }));
const stored = vi.fn();
vi.mock("@/lib/database", () => ({
  readConnectorConfigFromDatabase: (_key: string, fallback: unknown) => fallback,
  writeConnectorConfigToDatabase: (...args: unknown[]) => stored(...args),
}));
vi.mock("@/lib/extensions", () => ({}));
vi.mock("@/lib/extension-host-actor", () => ({ resolveExtensionActorContext: async () => ({}) }));
vi.mock("@cinatra-ai/extensions/enforce-extension-access", () => ({}));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionsByPackageName: async (packageName: string) => [
    { id: `the install of ${packageName}`, packageName, kind: "connector", status: "active", isDefault: true },
  ],
}));
const handOver = vi.fn(async (_input: { installId: string }) => ({ status: 500, body: {} }));
vi.mock("@/lib/extension-action-dispatch", () => ({
  dispatchExtensionUiAction: (input: { installId: string }) => handOver(input),
}));

const A = "@example/first-model-connector";
const B = "@example/second-model-connector";

function registers(packageName: string) {
  registerCapabilityProvider(LLM_PROVIDER_SURFACE_CAPABILITY, { packageName, impl: { providerId: "openai" } });
}

function declares(packageName: string) {
  recordActivatedLlmProviderDeclaration(packageName, {
    abiVersion: LLM_PROVIDER_ABI_VERSION,
    provider: "openai",
    capabilities: { function_tools: true, media_input: false, native_mcp: { status: "unsupported" } },
    models: { default: "vellith-model", allowed: ["vellith-model"] },
    defaultCapable: true,
    wizardEligible: true,
  });
}

function submission() {
  const form = new FormData();
  form.set("provider", "openai");
  form.set("apiKey", "a made-up key");
  return form;
}

async function card(): Promise<"missing" | "disabled" | "enabled"> {
  const button = renderToStaticMarkup(await SetupAiPage({})).match(/<button[^>]*setup-provider-openai[^>]*>/)?.[0];
  if (!button) return "missing";
  return button.includes(' disabled=""') ? "disabled" : "enabled";
}

beforeEach(() => {
  __resetCapabilityRegistry();
  for (const name of [A, B]) clearActivatedLlmProviderDeclarationForPackage(name);
  vi.clearAllMocks();
});

describe("without one owner nothing is offered and no key is handed over", () => {
  it.each<[string, () => void]>([
    ["one package declares and another registers the surface", () => { declares(A); registers(B); }],
    ["the declaring package registers after another one", () => { declares(A); registers(B); registers(A); }],
    ["the declaring package registers before another one", () => { declares(A); registers(A); registers(B); }],
    ["two packages declare", () => { declares(A); declares(B); registers(A); }],
    ["a surface without a declaration", () => registers(A)],
    ["a declaration without a surface", () => declares(A)],
  ])("%s", async (_name, arrange) => {
    arrange();
    expect(getLlmProviderSurfacePackageName("openai")).toBeNull();
    expect(await card()).toBe("disabled");

    await expect(selectSetupProviderAction(submission())).rejects.toThrow("setup-provider-invalid");
    expect(await continueSetupModelStepAction(null, submission())).toMatchObject({ ok: false, code: "connector-unavailable" });
    expect(claim).not.toHaveBeenCalled();
    expect(stored).not.toHaveBeenCalled();

    expect(await saveSetupProviderConnection("openai", { apiKey: "a made-up key" })).toMatchObject({ code: "connector-unavailable" });
    expect(handOver).not.toHaveBeenCalled();
  });
});

it("offers the provider of the one owner and hands the key to that package", async () => {
  registers(A);
  declares(A);
  expect(await card()).toBe("enabled");
  await expect(selectSetupProviderAction(submission())).rejects.toThrow(/^\/setup\/model\?stay=1$/);
  expect(stored).toHaveBeenCalledWith(expect.any(String), "openai");
  await continueSetupModelStepAction(null, submission());
  expect(claim).toHaveBeenCalledOnce();
  expect(handOver).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      installId: `the install of ${A}`,
      actionId: "saveConnection",
      input: expect.objectContaining({ apiKey: "a made-up key" }),
    }),
  );
});
