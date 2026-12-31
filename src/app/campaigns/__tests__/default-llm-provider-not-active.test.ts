// The settings form of the default provider tells the administrator when the
// connector of the chosen provider is not active (cinatra#5115).
import { expect, it, vi } from "vitest";
import { setDefaultLlmProviderAction } from "../actions";

const written = vi.fn();
vi.mock("@/lib/database", () => ({ writeDefaultLlmProviderToDatabase: (provider: string) => written(provider) }));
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
vi.mock("@/lib/llm-provider-surfaces", () => ({}));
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
