// Main gives these results as well:
// red-first-pin: a declaration without a surface
// red-first-pin: offers the provider of the one owner and hands the key to that package
// red-first-pin: another package takes its place while the install is read
// red-first-pin: another package takes its place while the access is checked
// One package owns a provider in the setup step: the only one that registers the
// provider's surface and the only active one that declares the provider. The card
// and the hand-over of the key go by that package (cinatra#5115).
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  LLM_PROVIDER_ABI_VERSION,
  clearActivatedLlmProviderDeclarationForPackage,
  recordActivatedLlmProviderDeclaration,
} from "@cinatra-ai/agents/llm-provider-policy";
import { LLM_PROVIDER_SURFACE_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";
import { __resetExtensionUiRegistry, registerExtensionUiAction } from "@/lib/extension-ui-registry";
import { __resetCapabilityRegistry, invalidateProvidersForPackage, registerCapabilityProvider } from "@/lib/extension-capabilities-registry";
import { getLlmProviderSurfacePackageName } from "@/lib/llm-provider-surfaces";
import SetupAiPage from "../page";
import { continueSetupModelStepAction } from "../actions";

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
vi.mock("@/lib/setup-provider-commit", () => ({
  deriveSetupAiStepState: async () => ({ ready: false, credentialFresh: false, commitState: { kind: "absent" } }),
  readSetupProviderCommitState: () => ({ kind: "absent" }),
  beginSetupProviderClaim: () => ({ ok: true, claim: { nonce: "n", priorDefault: "openai" } }),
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
vi.mock("@/lib/database", () => ({
  readConnectorConfigFromDatabase: (_key: string, fallback: unknown) => fallback,
  writeConnectorConfigToDatabase: () => undefined,
}));
vi.mock("@/lib/extensions", () => ({}));
vi.mock("@/lib/extension-host-actor", () => ({ resolveExtensionActorContext: async () => ({}) }));
const whileTheInstallIsRead = vi.fn();
const whileTheAccessIsChecked = vi.fn();
vi.mock("@cinatra-ai/extensions/enforce-extension-access", () => ({
  canExtensionAccess: async () => {
    whileTheAccessIsChecked();
    return { allowed: true };
  },
}));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionsByPackageName: async (packageName: string) => {
    whileTheInstallIsRead();
    return [{ id: `the install of ${packageName}`, packageName, kind: "connector", status: "active", isDefault: true }];
  },
}));
const save = vi.fn();

const A = "@example/first-model-connector";
const B = "@example/second-model-connector";

/** The connector's own save action: the writer reaches it through the real dispatch. */
function savesKeys(packageName: string) {
  registerExtensionUiAction({
    packageName,
    id: "saveConnection",
    handler: async (input) => save(packageName, (input as { apiKey?: string }).apiKey),
  });
}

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
  __resetExtensionUiRegistry();
  for (const name of [A, B]) savesKeys(name);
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
    expect(await continueSetupModelStepAction(null, submission())).toMatchObject({ ok: false, code: "connector-unavailable" });
    expect(save).not.toHaveBeenCalled();
  });
});

it("offers the provider of the one owner and hands the key to that package", async () => {
  registers(A);
  declares(A);
  expect(getLlmProviderSurfacePackageName("openai")).toBe(A);
  expect(await card()).toBe("enabled");
  await continueSetupModelStepAction(null, submission());
  expect(save.mock.calls).toEqual([[A, "a made-up key"]]);
});

it.each([
  ["another package takes its place while the install is read", whileTheInstallIsRead],
  ["another package takes its place while the access is checked", whileTheAccessIsChecked],
])("the key stays with the owner: %s", async (_name, moment) => {
  registers(A);
  declares(A);
  moment.mockImplementationOnce(() => {
    invalidateProvidersForPackage(A);
    registers(B);
    declares(B);
  });
  await continueSetupModelStepAction(null, submission());
  expect(getLlmProviderSurfacePackageName("openai")).toBe(B);
  expect(save.mock.calls).toEqual([[A, "a made-up key"]]);
});
