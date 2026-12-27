import { expect, it, vi } from "vitest";
import { activateDefaults } from "../../../../packages/agents/src/__tests__/helpers/active-llm-defaults";
import { setDefaultLlmProviderAction } from "../actions";

const transition = vi.hoisted(() => vi.fn());
// Like the real one, it never returns.
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect ${url}`);
  },
}));
vi.mock("@/lib/auth-session", () => ({
  requireAdminSession: vi.fn(),
  getActorContext: async () => ({ principalId: "admin" }),
}));
vi.mock("@/lib/setup-provider-commit", () => ({
  transitionDefaultProviderViaAdministration: transition,
}));
vi.mock("@/lib/admin/default-llm-provider-mutation", () => ({}));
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

it("checks active defaults on each campaign submission", async () => {
  const form = new FormData();
  form.set("provider", "gemini");
  await expect(setDefaultLlmProviderAction(form)).rejects.toThrow("redirect /configuration/llm?error=provider-not-active");
  expect(transition).not.toHaveBeenCalled();

  const deactivate = activateDefaults(["gemini"]);
  try {
    await expect(setDefaultLlmProviderAction(form)).rejects.toThrow(/^redirect \/configuration\/llm$/);
    expect(transition).toHaveBeenCalledWith(expect.objectContaining({ provider: "gemini" }));
  } finally {
    deactivate();
  }
  await expect(setDefaultLlmProviderAction(form)).rejects.toThrow("redirect /configuration/llm?error=provider-not-active");
  expect(transition).toHaveBeenCalledTimes(1);
});
