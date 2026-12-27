// A supplied Google OAuth client reaches Better Auth's social provider.
//
// The authentication module reads no client itself: a connector supplies it
// through the `sign-in-client` capability, and each lookup asks for it
// (`@/lib/sign-in-clients`). `scripts/__tests__/auth-module-cjs-load.test.mjs`
// drives the arm an install without Google sign-in takes. This file drives the
// other arm on the real module: with a client supplied, a lookup finds Google,
// exactly Google, with that id and secret, so an authorization URL it builds
// names that client.
//
// The module is imported by its own path rather than as `@/lib/auth`: the root
// suite maps that specifier to a small stub (vitest.config.ts) and the real
// module is the subject here. `BETTER_AUTH_SECRET` is set the way the module's
// other load test sets it, because the module refuses to construct without one.
//
// This case passes before and with the change.
// red-first-pin: finds no social provider at all when no client is saved

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  __resetCapabilityRegistry,
  registerCapabilityProvider,
} from "@/lib/extension-capabilities-registry";

const SAVED_CLIENT = {
  clientId: "saved-google-client-id",
  clientSecret: "saved-google-client-secret",
};
const CALLBACK = "https://cinatra.test/api/auth/callback/google";

/** The provider Better Auth registers, as much of it as this file reads. */
type RegisteredProvider = {
  id: string;
  options: { clientId: string | string[]; clientSecret: string };
  createAuthorizationURL: (input: {
    state: string;
    codeVerifier: string;
    redirectURI: string;
  }) => Promise<URL>;
};

/** What a lookup finds: Better Auth calls a function entry on every lookup. */
async function registeredProviders(client: typeof SAVED_CLIENT | null) {
  vi.resetModules();
  const { auth } = await import("../auth");
  const context = await auth.$context;
  // After the context, as a connector registers at boot.
  registerCapabilityProvider("sign-in-client", {
    packageName: "@example/oauth-connector",
    impl: { signInId: "google", readClient: async () => client },
  });
  const entries = context.socialProviders as unknown as (() => Promise<Partial<RegisteredProvider>>)[];
  const found = await Promise.all(entries.map((entry) => entry()));
  return found.filter((provider) => provider.id) as RegisteredProvider[];
}

beforeAll(() => {
  process.env.BETTER_AUTH_SECRET ??= "auth-google-social-provider-test-secret";
});

afterEach(() => __resetCapabilityRegistry());

describe("the social provider Better Auth finds for the supplied client", () => {
  it("finds Google, and only Google, with the saved client id and secret", async () => {
    const providers = await registeredProviders(SAVED_CLIENT);

    expect(providers.map((provider) => provider.id)).toEqual(["google"]);
    expect(providers[0].options.clientId).toBe(SAVED_CLIENT.clientId);
    expect(providers[0].options.clientSecret).toBe(SAVED_CLIENT.clientSecret);
  });

  it("builds an authorization URL that names the saved client", async () => {
    const [google] = await registeredProviders(SAVED_CLIENT);

    const authorizationUrl = await google.createAuthorizationURL({
      state: "state-value",
      codeVerifier: "code-verifier-value",
      redirectURI: CALLBACK,
    });

    const query = new URL(String(authorizationUrl)).searchParams;
    expect(query.get("client_id")).toBe(SAVED_CLIENT.clientId);
    expect(query.get("redirect_uri")).toBe(CALLBACK);
  });

  it("finds no social provider at all when no client is saved", async () => {
    const providers = await registeredProviders(null);

    expect(providers).toEqual([]);
  });
});
