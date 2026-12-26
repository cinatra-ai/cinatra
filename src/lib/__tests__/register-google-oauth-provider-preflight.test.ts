import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SignInClientProvider } from "@cinatra-ai/sdk-extensions";
import { teardownExtensionCapabilities } from "@/lib/extension-capability-teardown";
import {
  __resetCapabilityRegistry,
  registerCapabilityProvider,
  resolveCapabilityProviders,
} from "@/lib/extension-capabilities-registry";

const provider = vi.hoisted(() => ({
  bind: vi.fn(), settings: vi.fn(), status: vi.fn(), save: vi.fn(),
  callback: vi.fn(), presence: vi.fn(),
}));
vi.mock("@cinatra-ai/sdk-extensions", async (importOriginal) => ({
  ...await importOriginal<typeof import("@cinatra-ai/sdk-extensions")>(),
  setGoogleOAuthConnectionProvider: provider.bind,
}));
vi.mock("@cinatra-ai/google-oauth-connection", () => ({
  getGoogleOAuthSettings: provider.settings,
  getGoogleOAuthStatus: provider.status,
  saveGoogleOAuthSettings: provider.save,
  // Not registered by the application any more; a test below asserts that.
  readGoogleOAuthConfigurationPresenceForPreflight: provider.presence,
}));
vi.mock("@/lib/nango-system", () => ({ getNangoOAuthCallbackUrl: provider.callback }));
vi.mock("@cinatra-ai/objects", async () => {
  const registry = await import("@cinatra-ai/objects/registry");
  const { objectTypeIdsForFamily } = await import("../../../packages/objects/src/taxonomy");
  return { ...registry, objectTypeIdsForFamily };
});
vi.mock("@/lib/delegated-chat-admission-store", () => ({
  revokeDelegatedChatAdmissionsForPackage: async () => true,
}));

const storedClient = { clientId: "saved-id", clientSecret: "saved-secret" };
const bind = () => import("@/lib/register-google-oauth-provider");

describe("the host SDK binding", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    __resetCapabilityRegistry();
  });
  afterEach(() => __resetCapabilityRegistry());

  it("binds the SDK facade and registers only the host sign-in client", async () => {
    await bind();
    expect(provider.bind).toHaveBeenCalledExactlyOnceWith({
      getSettings: provider.settings, getStatus: provider.status,
      getOAuthCallbackUrl: provider.callback, saveSettings: provider.save,
    });
    expect(resolveCapabilityProviders("connection-configuration-presence")).toEqual([]);
    expect(resolveCapabilityProviders("sign-in-client")).toEqual([{
      packageName: "@cinatra-ai/host",
      impl: { signInId: "google", readClient: expect.any(Function) },
    }]);
    expect(provider.settings).not.toHaveBeenCalled();
    expect(provider.status).not.toHaveBeenCalled();
    expect(provider.save).not.toHaveBeenCalled();
    expect(provider.callback).not.toHaveBeenCalled();
  });

  it("supplies the saved client for the Google sign-in, read on every call", async () => {
    await bind();
    const [supplied, ...others] = resolveCapabilityProviders("sign-in-client");
    expect(others).toEqual([]);
    const impl = supplied.impl as { signInId: string; readClient(): Promise<unknown> };
    expect(impl.signInId).toBe("google");
    expect(provider.settings).not.toHaveBeenCalled();

    // The stored redirect address is the connection service's: a sign-in that
    // took it over would come back to the wrong place.
    provider.settings.mockResolvedValueOnce({
      clientId: "id-1", clientSecret: "secret-1", redirectUri: "https://service.example.test/oauth/callback",
    });
    expect(await impl.readClient()).toEqual({ clientId: "id-1", clientSecret: "secret-1" });
    provider.settings.mockResolvedValueOnce({ clientId: "id-2", clientSecret: "secret-2" });
    expect(await impl.readClient()).toEqual({ clientId: "id-2", clientSecret: "secret-2" });
    provider.settings.mockResolvedValueOnce({ clientId: "id-3" });
    expect(await impl.readClient()).toBeNull();
  });

  it("offers Google sign-in without the connector when a complete client is stored", async () => {
    provider.settings.mockResolvedValue(storedClient);
    await bind();
    const { listSignInMethods } = await import("@/lib/sign-in-clients");
    await expect(listSignInMethods()).resolves.toEqual(["google"]);
  });

  it("keeps Google sign-in with the stored client after the connector is archived", async () => {
    provider.settings.mockResolvedValue(storedClient);
    await bind();
    const { listSignInMethods } = await import("@/lib/sign-in-clients");
    const packageName = "@example/oauth-connector";
    registerCapabilityProvider("sign-in-client", {
      packageName,
      impl: { signInId: "google", readClient: async () => storedClient },
    });
    expect(resolveCapabilityProviders("sign-in-client")).toHaveLength(2);

    teardownExtensionCapabilities(packageName);

    await expect(listSignInMethods()).resolves.toEqual(["google"]);
    const remaining = resolveCapabilityProviders("sign-in-client");
    expect(remaining.map(({ packageName }) => packageName)).toEqual(["@cinatra-ai/host"]);
    await expect((remaining[0].impl as SignInClientProvider).readClient()).resolves.toEqual(storedClient);
  });
});
