// Main gives these results as well:
// red-first-pin: openai: with one owner the committed provider is ready
// red-first-pin: anthropic: with one owner the committed provider is ready
// red-first-pin: openai: with one owner the older receipt becomes a commitment
// red-first-pin: anthropic: with one owner the older receipt becomes a commitment
// red-first-pin: openai: with one owner the checks before the commitment ask its surface
// red-first-pin: anthropic: with one owner the checks before the commitment ask its surface
// red-first-pin: with one owner the skills probe asks its surface
// The setup step is ready only when one package owns the provider (cinatra#5115).
// Real registry, declarations, credential fingerprint, receipt check, state of the step and ports.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LLM_PROVIDER_ABI_VERSION,
  clearActivatedLlmProviderDeclarationForPackage,
  recordActivatedLlmProviderDeclaration,
} from "@cinatra-ai/agents/llm-provider-policy";
import { LLM_PROVIDER_SURFACE_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";
import { __resetCapabilityRegistry, registerCapabilityProvider } from "@/lib/extension-capabilities-registry";
import { deriveKeyedCredentialFingerprint } from "@/lib/llm-credential-fingerprint";
import { SETUP_PROVIDER_COMMIT_METADATA_KEY, deriveSetupAiStepState } from "@/lib/setup-provider-commit";
import { createSetupReadinessPorts } from "@/lib/setup-readiness-ports";
import {
  computeReadinessFingerprint,
  readSetupReadinessState,
  writeSetupReadinessReceipt,
} from "@/lib/setup-readiness-saga";

const rows = vi.hoisted(() => new Map<string, string>());
const config = vi.hoisted(() => new Map<string, unknown>());
const stored = vi.hoisted(() => ({ provider: "openai" }));
vi.mock("@/lib/database", () => ({
  readRawMetadataStringFromDatabase: (key: string) => rows.get(key) ?? null,
  writeMetadataValueIfAbsentToDatabase: (key: string, value: unknown) => {
    if (!rows.has(key)) rows.set(key, JSON.stringify(value));
  },
  readConnectorConfigFromDatabase: (key: string, fallback: unknown) => config.get(key) ?? fallback,
  writeConnectorConfigToDatabase: (key: string, value: unknown) => void config.set(key, value),
  readDefaultLlmProviderFromDatabase: () => stored.provider,
  readSkillCatalogFromDatabase: () => ({ skills: [] }),
  readAnthropicConnectionFromDatabase: () => null,
}));

const OWNER = "@example/first-model-connector";
const OTHER = "@example/second-model-connector";
const KEY = "a made-up key";
const HOST_SECRET = "a made-up host secret of enough length";
const surface = {
  getConfiguredAPIKey: vi.fn(async () => KEY),
  getConfiguredConnection: vi.fn(async () => ({ apiKey: KEY })),
  isConnectionReady: vi.fn(() => true),
  probeNativeSkills: vi.fn(async () => ({ ok: true })),
};
type Provider = "openai" | "anthropic";

function registers(packageName: string, providerId: Provider) {
  registerCapabilityProvider(LLM_PROVIDER_SURFACE_CAPABILITY, { packageName, impl: { providerId, ...surface } });
}

function declares(provider: Provider) {
  recordActivatedLlmProviderDeclaration(OWNER, {
    abiVersion: LLM_PROVIDER_ABI_VERSION,
    provider,
    capabilities: { function_tools: true, media_input: false, native_mcp: { status: "unsupported" } },
    models: { default: "vellith-model", allowed: ["vellith-model"] },
    defaultCapable: true,
    wizardEligible: true,
  });
}

function commits(provider: Provider) {
  rows.set(
    SETUP_PROVIDER_COMMIT_METADATA_KEY,
    JSON.stringify({
      recordVersion: 1,
      state: "committed",
      commitId: "a commitment",
      provider,
      credentialFingerprint: deriveKeyedCredentialFingerprint(provider, KEY, HOST_SECRET),
      committedAt: new Date(0).toISOString(),
      provenance: "setup",
      actorId: null,
    }),
  );
}

/** An older receipt that the real check still accepts. */
async function holdsReceipt(provider: Provider) {
  stored.provider = provider;
  writeSetupReadinessReceipt({
    receiptVersion: 1,
    provider,
    fingerprint: await computeReadinessFingerprint(provider),
  } as Parameters<typeof writeSetupReadinessReceipt>[0]);
  expect(await readSetupReadinessState()).toMatchObject({ ready: true });
  vi.clearAllMocks();
}

const untouched = () => Object.values(surface).forEach((read) => expect(read).not.toHaveBeenCalled());
const probe = { skillId: "a skill", version: "1" } as Parameters<
  ReturnType<typeof createSetupReadinessPorts>["probeNativeSkills"]
>[0];

beforeEach(() => {
  vi.stubEnv("CINATRA_ENCRYPTION_KEY", HOST_SECRET);
  __resetCapabilityRegistry();
  clearActivatedLlmProviderDeclarationForPackage(OWNER);
  rows.clear();
  config.clear();
  config.set("anthropic", { mcpMode: "native" });
  config.set("anthropic_skill_sync_enabled", true);
  vi.clearAllMocks();
});
afterEach(() => vi.unstubAllEnvs());

describe.each<Provider>(["openai", "anthropic"])("%s:", (provider) => {
  describe.each<[string, () => void]>([
    ["a second package registers the surface", () => { declares(provider); registers(OWNER, provider); registers(OTHER, provider); }],
    ["only another package registers the surface", () => { declares(provider); registers(OTHER, provider); }],
    ["no active package declares the provider", () => registers(OWNER, provider)],
  ])("%s", (_name, arrange) => {
    it("the committed provider is not ready and nobody is asked for the credential", async () => {
      arrange();
      commits(provider);
      expect(await deriveSetupAiStepState()).toMatchObject({ locked: true, credentialFresh: false, ready: false });
      untouched();
    });

    it("the older receipt becomes no commitment", async () => {
      arrange();
      await holdsReceipt(provider);
      expect(await deriveSetupAiStepState()).toMatchObject({ locked: false, ready: false });
      expect(rows.size).toBe(0);
      untouched();
    });

    it("the checks before the commitment refuse", async () => {
      arrange();
      const ports = createSetupReadinessPorts();
      expect(await ports.validateCredential(provider)).toMatchObject({ ok: false });
      expect(await ports.isSurfaceReady(provider)).toBe(false);
      untouched();
    });
  });

  it("with one owner the committed provider is ready", async () => {
    declares(provider);
    registers(OWNER, provider);
    commits(provider);
    expect(await deriveSetupAiStepState()).toMatchObject({ locked: true, credentialFresh: true, ready: true });
  });

  it("with one owner the older receipt becomes a commitment", async () => {
    declares(provider);
    registers(OWNER, provider);
    await holdsReceipt(provider);
    expect(await deriveSetupAiStepState()).toMatchObject({ locked: true, ready: true });
  });

  it("with one owner the checks before the commitment ask its surface", async () => {
    declares(provider);
    registers(OWNER, provider);
    const ports = createSetupReadinessPorts();
    expect(await ports.validateCredential(provider)).toEqual({ ok: true });
    expect(await ports.isSurfaceReady(provider)).toBe(true);
  });
});

it("without one owner the skills probe asks nobody", async () => {
  declares("anthropic");
  registers(OWNER, "anthropic");
  registers(OTHER, "anthropic");
  const end = await createSetupReadinessPorts().probeNativeSkills(probe).then(() => "asked", () => "refused");
  expect(end).toBe("refused");
  untouched();
});

it("with one owner the skills probe asks its surface", async () => {
  declares("anthropic");
  registers(OWNER, "anthropic");
  await createSetupReadinessPorts().probeNativeSkills(probe);
  expect(surface.probeNativeSkills).toHaveBeenCalledOnce();
});
