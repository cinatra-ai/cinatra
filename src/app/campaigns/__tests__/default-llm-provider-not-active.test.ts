// The settings form of the default provider tells the administrator when the
// connector of the chosen provider is not active, and stores an agent-creation
// model only when that connector declares it (cinatra#5115).
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  madeUpLlmProviderCatalog,
  recordLlmProviderDeclarations,
} from "../../../../packages/agents/src/__tests__/helpers/activated-llm-provider-declarations";
import { setDefaultLlmProviderAction, setDefaultProvidersAction } from "../actions";

const written = vi.fn();
const modelWritten = vi.fn();
vi.mock("@/lib/database", () => ({
  writeDefaultLlmProviderToDatabase: (provider: string) => written(provider),
  isAgentCreationPinActive: () => true,
  writeAgentCreationLlmProviderToDatabase: () => {},
  writeAgentCreationModelToDatabase: (model: string) => modelWritten(model),
}));
vi.mock("@/lib/authz/audit", () => ({ logAuditEventStrict: vi.fn() }));
vi.mock("@/lib/setup-provider-commit", () => ({
  SetupProviderCommitConflictError: class extends Error {},
  transitionDefaultProviderViaAdministration: (input: {
    provider: string;
    writeAuditedDefault: (provider: string) => Promise<void>;
  }) => input.writeAuditedDefault(input.provider),
}));
vi.mock("@/lib/auth-session", () => ({
  requireAdminSession: vi.fn(),
  getActorContext: async () => ({ principalId: "admin", platformRole: "platform_admin" }),
}));
// Like the real one, it never returns.
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect ${url}`);
  },
}));
vi.mock("@/lib/llm-provider-surfaces", () => ({ getLlmProviderSurface: () => null }));
vi.mock("@/lib/external-mcp-registry", () => ({}));
vi.mock("@/lib/external-mcp-keyless-identity", () => ({}));
vi.mock("@/lib/connectors-registry.server", () => ({}));
vi.mock("@/lib/email-system", () => ({}));
vi.mock("@/lib/dev-extensions", () => ({}));
vi.mock("@/lib/mcp-logging", () => ({}));
vi.mock("@/lib/notifications", () => ({ createNotification: vi.fn() }));
vi.mock("@/lib/nango-system", () => ({ importNangoConnection: vi.fn(), ensureNangoIntegration: vi.fn() }));
vi.mock("@/lib/connector-client-providers", () => ({}));
vi.mock("@/lib/openai-connection-store", () => ({}));

// red-first-expect: to throw error including 'redirect /configuration/llm?error=pro
it("returns to the page with the code of the notice and writes nothing", async () => {
  const form = new FormData();
  form.set("provider", "gemini");
  await expect(setDefaultLlmProviderAction(form)).rejects.toThrow("redirect /configuration/llm?error=provider-not-active");
  expect(written).not.toHaveBeenCalled();
});

let stop = () => {};
beforeEach(() => modelWritten.mockClear());
afterEach(() => stop());

async function saveAgentCreation(provider: string, model: string) {
  const form = new FormData();
  form.set("agentCreationLlmProvider", provider);
  form.set("agentCreationModel", model);
  await expect(setDefaultProvidersAction(form)).rejects.toThrow("redirect /configuration/llm");
  return modelWritten.mock.calls;
}

/** The made-up providers the action accepts, each with the default model its connector declares. */
const PROVIDERS = madeUpLlmProviderCatalog()
  .filter(({ declaration }) => declaration.defaultCapable)
  .map(({ declaration }) => ({ provider: declaration.provider, model: declaration.models.default }));

/** Every model those connectors declare, once with and once without leave to be the global default. */
const DECLARED = madeUpLlmProviderCatalog()
  .filter(({ declaration }) => declaration.defaultCapable)
  .flatMap(({ declaration }) => declaration.models.allowed.map((model) => ({ provider: declaration.provider, model })))
  .flatMap((entry) => [true, false].map((defaultCapable) => ({ ...entry, defaultCapable })));

it.each(DECLARED)("stores $model, which the connector of $provider declares (default-capable: $defaultCapable)", async ({ provider, model, defaultCapable }) => {
  stop = recordLlmProviderDeclarations(
    madeUpLlmProviderCatalog().map((entry) => ({
      ...entry,
      declaration: { ...entry.declaration, defaultCapable, wizardEligible: false },
    })),
  );
  expect(await saveAgentCreation(provider, model)).toEqual([[model]]);
});

it.each(PROVIDERS)("clears an agent-creation model that is not one of $provider", async ({ provider }) => {
  stop = recordLlmProviderDeclarations(madeUpLlmProviderCatalog());
  const other = PROVIDERS.find((entry) => entry.provider !== provider)!;
  expect(await saveAgentCreation(provider, other.model)).toEqual([[""]]);
});

it.each(PROVIDERS)("clears the agent-creation model when $provider has no active connector", async ({ provider, model }) => {
  expect(await saveAgentCreation(provider, model)).toEqual([[""]]);
});
