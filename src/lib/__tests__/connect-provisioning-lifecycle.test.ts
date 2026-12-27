// Lifecycle coverage for cinatra#221 Connect provisioning: code issuance,
// authorization_code + install_code exchange, single-use, PKCE/client/redirect
// mismatch → generic failure, rotate-vs-create. The store + instance-identity
// are mocked so this is pure logic (no DB).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";

const store = vi.hoisted(() => ({
  insertAuthorizationCode: vi.fn(),
  consumeAuthorizationCode: vi.fn(),
  upsertConnectSiteCredential: vi.fn(),
  sweepExpiredAuthorizationCodes: vi.fn(),
  listActiveConnectSites: vi.fn(),
  revokeConnectSiteRow: vi.fn(),
}));

vi.mock("@/lib/better-auth-db", () => ({ readUserIsPlatformAdmin: async () => true }));
vi.mock("@/lib/connect-sites-store", () => store);
vi.mock("@/lib/instance-identity-store", () => ({
  ensureInstanceId: vi.fn(async () => ({ instanceId: "inst-uuid-123" })),
}));

// cinatra#343: the WordPress grant mints a per-site legacy-bridge webhook binding
// via the host secret service; cinatra#974: the Drupal grant mints a per-site
// STANDARD (Standard-Webhooks) binding. Mock it (the real impl needs a DB +
// secretsCodec).
const webhookSecretServiceMock = vi.hoisted(() => ({
  upsertLegacy: vi.fn(),
  upsertStandard: vi.fn(),
  mint: vi.fn(),
  resolveByBindingId: vi.fn(),
  rotate: vi.fn(),
  revoke: vi.fn(),
}));
vi.mock("@/lib/webhook-secret-service", () => ({
  webhookSecretService: webhookSecretServiceMock,
}));

import {
  issueAuthorizationCode,
  exchangeAuthorizationCode,
  exchangeInstallCode,
  mintInstallCode,
  sha256Base64Url,
  sha256Hex,
  validateAuthorizeParams,
  CONNECT_SCOPE,
} from "@/lib/connect-provisioning";

const WP_CALLBACK =
  "https://shop.example.com/wp-admin/admin-post.php?action=cinatra_connect_callback";

beforeEach(() => {
  vi.stubEnv("NODE_ENV", "production");
  process.env.NEXT_PUBLIC_APP_URL = "https://cinatra.example.com";
  for (const fn of Object.values(store)) fn.mockReset();
  store.insertAuthorizationCode.mockReturnValue(true);
  for (const fn of Object.values(webhookSecretServiceMock)) fn.mockReset();
  webhookSecretServiceMock.upsertLegacy.mockResolvedValue({
    bindingId: "wh-binding-1",
    secret: "hex32",
  });
  webhookSecretServiceMock.upsertStandard.mockImplementation(
    async (input: { secret: string }) => ({
      bindingId: "wh-binding-drupal-1",
      secret: input.secret,
    }),
  );
});
afterEach(() => {
  vi.restoreAllMocks();
});

function makeValidParams() {
  const r = validateAuthorizeParams({
    client: "wordpress",
    redirect_uri: WP_CALLBACK,
    widget_origin: "https://shop.example.com",
    state: "state",
    scope: CONNECT_SCOPE,
    code_challenge: "c".repeat(43),
    code_challenge_method: "S256",
  });
  if (!r.ok) throw new Error("expected valid params");
  return r.params;
}

describe("issueAuthorizationCode", () => {
  it("persists only the sha256 hash and returns the plaintext code once", async () => {
    const params = makeValidParams();
    const issued = await issueAuthorizationCode({
      params,
      adminUserId: "u1",
    });
    expect(issued.ok).toBe(true);
    if (!issued.ok) return;
    const { code, codeHash } = issued;
    expect(code).toBeTruthy();
    expect(codeHash).toBe(sha256Base64Url(code));
    const writeArg = store.insertAuthorizationCode.mock.calls[0][0];
    expect(writeArg.codeHash).toBe(codeHash);
    expect(writeArg.grantType).toBe("auth_code");
    // The plaintext code is NEVER passed to the store.
    expect(JSON.stringify(writeArg)).not.toContain(code);
  });
});

describe("exchangeAuthorizationCode", () => {
  const verifier = "verifier-" + "x".repeat(40);
  const challenge = sha256Base64Url(verifier);

  function storedRow(overrides: Record<string, unknown> = {}) {
    return {
      codeHash: "h",
      grantType: "auth_code",
      client: "wordpress",
      redirectUri: WP_CALLBACK,
      widgetOrigin: "https://shop.example.com",
      callbackOrigin: "https://shop.example.com",
      codeChallenge: challenge,
      adminUserId: "u1",
      scope: CONNECT_SCOPE,
      createdAt: "t0",
      expiresAt: "t1",
      consumedAt: "t2",
      ...overrides,
    };
  }

  it("succeeds and returns the per-site credential + mapped fields (create path)", async () => {
    store.consumeAuthorizationCode.mockReturnValue(storedRow());
    store.upsertConnectSiteCredential.mockReturnValue({
      siteId: "site-uuid-1",
      client: "wordpress",
      widgetOrigin: "https://shop.example.com",
      callbackOrigin: "https://shop.example.com",
      credentialHash: "hash",
      credentialVersion: 1,
      webhookSecretHash: null,
      adminUserId: "u1",
      createdAt: "t0",
      lastExchangedAt: "t0",
      lastUsedAt: null,
      revokedAt: null,
      revokedBy: null,
    });
    const r = await exchangeAuthorizationCode({
      code: "plaintext-code",
      client: "wordpress",
      redirectUri: WP_CALLBACK,
      codeVerifier: verifier,
      webhookSecret: "hex32",
      tokenBrokerAvailable: false,
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.response.url).toBe("https://cinatra.example.com");
      expect(r.response.siteId).toBe("site-uuid-1");
      expect(r.response.cinatraInstanceId).toBe("inst-uuid-123");
      expect(r.response.credential).toMatch(/^cnx_site-uuid-1_/);
      expect(r.response.credentialVersion).toBe(1);
      expect(r.response.contractVersion).toBe("v1");
      expect(r.response.capabilities.tokenBroker).toBe(false);
      // cinatra#2022: a non-negotiated ("legacy") WordPress grant no longer
      // mints a webhook binding — the #343 legacy-bridge mint (and its only
      // delivery target, /api/webhooks/wordpress) was removed.
      expect(r.response.webhookBindingId).toBeUndefined();
    }
    // The store received the WEBHOOK secret HASH, never the plaintext.
    const upsertArg = store.upsertConnectSiteCredential.mock.calls[0][0];
    expect(upsertArg.webhookSecretHash).toBe(sha256Hex("hex32"));
    // No binding is minted for a non-negotiated WordPress tuple.
    expect(webhookSecretServiceMock.upsertLegacy).not.toHaveBeenCalled();
  });

  it("returns site_rotated semantics via credentialVersion>1 on reconnect", async () => {
    store.consumeAuthorizationCode.mockReturnValue(storedRow());
    store.upsertConnectSiteCredential.mockReturnValue({
      siteId: "site-uuid-existing",
      client: "wordpress",
      widgetOrigin: "https://shop.example.com",
      callbackOrigin: "https://shop.example.com",
      credentialHash: "hash2",
      credentialVersion: 2,
      webhookSecretHash: "wsh",
      adminUserId: "u1",
      createdAt: "t0",
      lastExchangedAt: "t1",
      lastUsedAt: null,
      revokedAt: null,
      revokedBy: null,
    });
    const r = await exchangeAuthorizationCode({
      code: "plaintext-code",
      client: "wordpress",
      redirectUri: WP_CALLBACK,
      codeVerifier: verifier,
      webhookSecret: "hex32",
      tokenBrokerAvailable: true,
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.response.credentialVersion).toBe(2);
      expect(r.response.credential).toMatch(/^cnx_site-uuid-existing_/);
      expect(r.response.capabilities.tokenBroker).toBe(true);
    }
  });

  it("fails generically when the code is already consumed/expired/unknown (consume returns null)", async () => {
    store.consumeAuthorizationCode.mockReturnValue(null);
    const r = await exchangeAuthorizationCode({
      code: "plaintext-code",
      client: "wordpress",
      redirectUri: WP_CALLBACK,
      codeVerifier: verifier,
      webhookSecret: "hex32",
      tokenBrokerAvailable: false,
    });
    expect(r.ok).toBe(false);
    expect(store.upsertConnectSiteCredential).not.toHaveBeenCalled();
  });

  it("fails generically on client mismatch, redirect_uri mismatch, and PKCE mismatch", async () => {
    store.consumeAuthorizationCode.mockReturnValue(storedRow());
    // client mismatch
    expect(
      (
        await exchangeAuthorizationCode({
          code: "c",
          client: "drupal",
          redirectUri: WP_CALLBACK,
          codeVerifier: verifier,
          webhookSecret: "w",
          tokenBrokerAvailable: false,
        })
      ).ok,
    ).toBe(false);

    store.consumeAuthorizationCode.mockReturnValue(storedRow());
    // redirect_uri mismatch
    expect(
      (
        await exchangeAuthorizationCode({
          code: "c",
          client: "wordpress",
          redirectUri: "https://shop.example.com/wp-admin/admin-post.php?action=cinatra_connect_callback&x=1",
          codeVerifier: verifier,
          webhookSecret: "w",
          tokenBrokerAvailable: false,
        })
      ).ok,
    ).toBe(false);

    store.consumeAuthorizationCode.mockReturnValue(storedRow());
    // PKCE mismatch
    expect(
      (
        await exchangeAuthorizationCode({
          code: "c",
          client: "wordpress",
          redirectUri: WP_CALLBACK,
          codeVerifier: "wrong-verifier",
          webhookSecret: "w",
          tokenBrokerAvailable: false,
        })
      ).ok,
    ).toBe(false);
    // No provisioning happened on any failure.
    expect(store.upsertConnectSiteCredential).not.toHaveBeenCalled();
  });
});

describe("install-code flow", () => {
  it("mints with a validated widget_origin and persists only the hash", async () => {
    const r = await mintInstallCode({
      client: "drupal",
      widgetOrigin: "https://news.example.com",
      adminUserId: "u1",
    });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.installCode).toMatch(/^cci_/);
    const writeArg = store.insertAuthorizationCode.mock.calls[0][0];
    expect(writeArg.grantType).toBe("install_code");
    expect(writeArg.codeChallenge).toBeNull();
    if (r.ok) expect(JSON.stringify(writeArg)).not.toContain(r.installCode);
  });

  it("rejects an invalid widget_origin without writing", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const r = await mintInstallCode({
      client: "drupal",
      widgetOrigin: "http://news.example.com", // http in prod
      adminUserId: "u1",
    });
    expect(r.ok).toBe(false);
    expect(store.insertAuthorizationCode).not.toHaveBeenCalled();
  });

  it("redeems an install_code with NO PKCE (the code is the bearer)", async () => {
    store.consumeAuthorizationCode.mockReturnValue({
      codeHash: "h",
      grantType: "install_code",
      client: "drupal",
      redirectUri: null,
      widgetOrigin: "https://news.example.com",
      callbackOrigin: null,
      codeChallenge: null,
      adminUserId: "u1",
      scope: CONNECT_SCOPE,
      createdAt: "t0",
      expiresAt: "t1",
      consumedAt: "t2",
    });
    store.upsertConnectSiteCredential.mockReturnValue({
      siteId: "site-d",
      client: "drupal",
      widgetOrigin: "https://news.example.com",
      callbackOrigin: null,
      credentialHash: "h",
      credentialVersion: 1,
      webhookSecretHash: null,
      adminUserId: "u1",
      createdAt: "t0",
      lastExchangedAt: "t0",
      lastUsedAt: null,
      revokedAt: null,
      revokedBy: null,
    });
    const r = await exchangeInstallCode({
      installCode: "cci_abc",
      client: "drupal",
      webhookSecret: "w",
      tokenBrokerAvailable: false,
    });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.response.credential).toMatch(/^cnx_site-d_/);
    // grant type used for consume was install_code.
    expect(store.consumeAuthorizationCode.mock.calls[0][0].grantType).toBe("install_code");
    // cinatra#974: the Drupal client mints a STANDARD (Standard-Webhooks)
    // binding — never the WP legacy bridge — with a FRESH per-binding whsec_
    // secret (the shared secret passed into the exchange is never handed to
    // drupal), and the response carries the secret+bindingId PAIR.
    expect(webhookSecretServiceMock.upsertLegacy).not.toHaveBeenCalled();
    expect(webhookSecretServiceMock.upsertStandard).toHaveBeenCalledWith({
      vendor: "cinatra-ai",
      slug: "drupal-mcp-connector",
      hook: "node-published",
      siteId: "site-d",
      secret: expect.stringMatching(/^whsec_/),
    });
    if (r.ok) {
      expect(r.response.webhookBindingId).toBe("wh-binding-drupal-1");
      expect(r.response.webhookSecret).toMatch(/^whsec_/);
      expect(r.response.webhookSecret).not.toBe("w");
      // The returned secret is exactly the one stored on the binding.
      expect(r.response.webhookSecret).toBe(
        webhookSecretServiceMock.upsertStandard.mock.calls[0][0].secret,
      );
      // The connect-site row received the HASH of that same secret.
      const upsertArg = store.upsertConnectSiteCredential.mock.calls[0][0];
      expect(upsertArg.webhookSecretHash).toBe(sha256Hex(r.response.webhookSecret!));
    }
  });

  it("install_code single-use: a second redeem fails generically", async () => {
    store.consumeAuthorizationCode.mockReturnValue(null);
    const r = await exchangeInstallCode({
      installCode: "cci_abc",
      client: "drupal",
      webhookSecret: "w",
      tokenBrokerAvailable: false,
    });
    expect(r.ok).toBe(false);
  });
});

describe("cinatra#974 — per-site Drupal STANDARD webhook binding at connect time", () => {
  function drupalRow() {
    return {
      codeHash: "h",
      grantType: "install_code",
      client: "drupal",
      redirectUri: null,
      widgetOrigin: "https://news.example.com",
      callbackOrigin: null,
      codeChallenge: null,
      adminUserId: "u1",
      scope: CONNECT_SCOPE,
      createdAt: "t0",
      expiresAt: "t1",
      consumedAt: "t2",
    };
  }

  function drupalSite(siteId: string, credentialVersion: number) {
    return {
      siteId,
      client: "drupal",
      widgetOrigin: "https://news.example.com",
      callbackOrigin: null,
      credentialHash: "hash",
      credentialVersion,
      webhookSecretHash: null,
      adminUserId: "u1",
      createdAt: "t0",
      lastExchangedAt: "t0",
      lastUsedAt: null,
      revokedAt: null,
      revokedBy: null,
    };
  }

  it("reconnect path: upsertStandard preserves the stable bindingId and rotates in a fresh whsec_ secret", async () => {
    store.consumeAuthorizationCode.mockReturnValue(drupalRow());
    store.upsertConnectSiteCredential.mockReturnValue(drupalSite("site-d-stable", 2));
    webhookSecretServiceMock.upsertStandard.mockImplementation(
      async (input: { secret: string }) => ({
        bindingId: "wh-binding-d-stable",
        secret: input.secret,
      }),
    );
    const r = await exchangeInstallCode({
      installCode: "cci_abc",
      client: "drupal",
      webhookSecret: "shared-never-used-for-drupal",
      tokenBrokerAvailable: false,
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.response.credentialVersion).toBe(2);
      expect(r.response.webhookBindingId).toBe("wh-binding-d-stable");
      expect(r.response.webhookSecret).toMatch(/^whsec_/);
      expect(r.response.webhookSecret).not.toBe("shared-never-used-for-drupal");
    }
    expect(webhookSecretServiceMock.upsertStandard).toHaveBeenCalledWith(
      expect.objectContaining({ siteId: "site-d-stable" }),
    );
  });

  it("PAIRED WRITE: a binding-upsert FAILURE omits BOTH webhookSecret and webhookBindingId (codex — a lone fresh secret would poison the module's working pair)", async () => {
    store.consumeAuthorizationCode.mockReturnValue(drupalRow());
    store.upsertConnectSiteCredential.mockReturnValue(drupalSite("site-d-x", 2));
    webhookSecretServiceMock.upsertStandard.mockRejectedValue(new Error("db down"));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await exchangeInstallCode({
      installCode: "cci_abc",
      client: "drupal",
      webhookSecret: "shared-never-used-for-drupal",
      tokenBrokerAvailable: false,
    });
    // The exchange SUCCEEDS (the already-committed credential is never
    // stranded); the module keeps its previously working secret/binding pair
    // and the next reconnect re-mints idempotently.
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.response.credential).toMatch(/^cnx_site-d-x_/);
      expect(r.response.webhookBindingId).toBeUndefined();
      expect(r.response.webhookSecret).toBeUndefined();
    }
    // The failure is logged WITHOUT leaking any secret.
    expect(errSpy).toHaveBeenCalled();
    const logged = errSpy.mock.calls.flat().map(String).join(" ");
    expect(logged).not.toContain("whsec_");
    expect(logged).not.toContain("shared-never-used-for-drupal");
    errSpy.mockRestore();
  });
});

describe("cinatra#974 — WordPress standard-contract negotiation (webhook_contract)", () => {
  const verifier = "verifier-" + "z".repeat(40);
  const challenge = sha256Base64Url(verifier);

  function wpRow() {
    return {
      codeHash: "h",
      grantType: "auth_code",
      client: "wordpress",
      redirectUri: WP_CALLBACK,
      widgetOrigin: "https://shop.example.com",
      callbackOrigin: "https://shop.example.com",
      codeChallenge: challenge,
      adminUserId: "u1",
      scope: CONNECT_SCOPE,
      createdAt: "t0",
      expiresAt: "t1",
      consumedAt: "t2",
    };
  }

  function wpInstallRow() {
    return { ...wpRow(), grantType: "install_code", codeChallenge: null, redirectUri: null };
  }

  function wpSite(siteId: string, credentialVersion: number) {
    return {
      siteId,
      client: "wordpress",
      widgetOrigin: "https://shop.example.com",
      callbackOrigin: "https://shop.example.com",
      credentialHash: "hash",
      credentialVersion,
      webhookSecretHash: null,
      adminUserId: "u1",
      createdAt: "t0",
      lastExchangedAt: "t0",
      lastUsedAt: null,
      revokedAt: null,
      revokedBy: null,
    };
  }

  it('webhook_contract:"standard-webhooks" mints a STANDARD binding with a fresh whsec_ secret and echoes the contract', async () => {
    store.consumeAuthorizationCode.mockReturnValue(wpRow());
    store.upsertConnectSiteCredential.mockReturnValue(wpSite("site-std-1", 2));
    webhookSecretServiceMock.upsertStandard.mockImplementation(
      async (input: { secret: string }) => ({
        bindingId: "wh-binding-wp-std-1",
        secret: input.secret,
      }),
    );
    const r = await exchangeAuthorizationCode({
      code: "plaintext-code",
      client: "wordpress",
      redirectUri: WP_CALLBACK,
      codeVerifier: verifier,
      webhookSecret: "shared-legacy-secret",
      tokenBrokerAvailable: false,
      webhookContract: "standard-webhooks",
    });
    expect(r.ok).toBe(true);
    // The STANDARD upsert ran on the WordPress connector tuple; the legacy
    // bridge was NOT touched.
    expect(webhookSecretServiceMock.upsertLegacy).not.toHaveBeenCalled();
    expect(webhookSecretServiceMock.upsertStandard).toHaveBeenCalledWith({
      vendor: "cinatra-ai",
      slug: "wordpress-mcp-connector",
      hook: "post-published",
      siteId: "site-std-1",
      secret: expect.stringMatching(/^whsec_/),
    });
    if (r.ok) {
      // Paired write + echo: fresh whsec_ (never the shared secret), the
      // bindingId, and the contract echo the plugin keys its persistence on.
      expect(r.response.webhookBindingId).toBe("wh-binding-wp-std-1");
      expect(r.response.webhookSecret).toMatch(/^whsec_/);
      expect(r.response.webhookSecret).not.toBe("shared-legacy-secret");
      expect(r.response.webhookContract).toBe("standard-webhooks");
      // The connect-site row received the HASH of the minted secret.
      const upsertArg = store.upsertConnectSiteCredential.mock.calls[0][0];
      expect(upsertArg.webhookSecretHash).toBe(sha256Hex(r.response.webhookSecret!));
    }
  });

  it("the signal rides the install_code fallback path identically", async () => {
    store.consumeAuthorizationCode.mockReturnValue(wpInstallRow());
    store.upsertConnectSiteCredential.mockReturnValue(wpSite("site-std-ic", 1));
    webhookSecretServiceMock.upsertStandard.mockImplementation(
      async (input: { secret: string }) => ({
        bindingId: "wh-binding-wp-std-ic",
        secret: input.secret,
      }),
    );
    const r = await exchangeInstallCode({
      installCode: "cci_abc",
      client: "wordpress",
      webhookSecret: "shared-legacy-secret",
      tokenBrokerAvailable: false,
      webhookContract: "standard-webhooks",
    });
    expect(r.ok).toBe(true);
    expect(webhookSecretServiceMock.upsertLegacy).not.toHaveBeenCalled();
    if (r.ok) {
      expect(r.response.webhookBindingId).toBe("wh-binding-wp-std-ic");
      expect(r.response.webhookSecret).toMatch(/^whsec_/);
      expect(r.response.webhookContract).toBe("standard-webhooks");
    }
  });

  it("PAIRED WRITE + ECHO-ON-FAILURE: a standard upsert failure omits BOTH secret and bindingId but STILL echoes the contract (codex — the echo tells the plugin to keep its pair)", async () => {
    store.consumeAuthorizationCode.mockReturnValue(wpRow());
    store.upsertConnectSiteCredential.mockReturnValue(wpSite("site-std-x", 3));
    webhookSecretServiceMock.upsertStandard.mockRejectedValue(new Error("db down"));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await exchangeAuthorizationCode({
      code: "plaintext-code",
      client: "wordpress",
      redirectUri: WP_CALLBACK,
      codeVerifier: verifier,
      webhookSecret: "shared-legacy-secret",
      tokenBrokerAvailable: false,
      webhookContract: "standard-webhooks",
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.response.credential).toMatch(/^cnx_site-std-x_/);
      expect(r.response.webhookBindingId).toBeUndefined();
      expect(r.response.webhookSecret).toBeUndefined();
      // The echo survives the failure arm: without it the plugin would read
      // this response as "host does not speak the contract" and discard a
      // still-working pair.
      expect(r.response.webhookContract).toBe("standard-webhooks");
    }
    // The failure is logged WITHOUT leaking any secret.
    expect(errSpy).toHaveBeenCalled();
    const logged = errSpy.mock.calls.flat().map(String).join(" ");
    expect(logged).not.toContain("whsec_");
    expect(logged).not.toContain("shared-legacy-secret");
    errSpy.mockRestore();
  });

  it("no webhook_contract → shared secret still returned, but NO binding minted (cinatra#2022: the #343 legacy-bridge mint was removed)", async () => {
    store.consumeAuthorizationCode.mockReturnValue(wpRow());
    store.upsertConnectSiteCredential.mockReturnValue(wpSite("site-legacy-1", 2));
    const r = await exchangeAuthorizationCode({
      code: "plaintext-code",
      client: "wordpress",
      redirectUri: WP_CALLBACK,
      codeVerifier: verifier,
      webhookSecret: "shared-legacy-secret",
      tokenBrokerAvailable: false,
    });
    expect(r.ok).toBe(true);
    expect(webhookSecretServiceMock.upsertStandard).not.toHaveBeenCalled();
    expect(webhookSecretServiceMock.upsertLegacy).not.toHaveBeenCalled();
    if (r.ok) {
      expect(r.response.webhookSecret).toBe("shared-legacy-secret");
      expect(r.response.webhookContract).toBeUndefined();
      expect(r.response.webhookBindingId).toBeUndefined();
    }
  });

  it("an UNKNOWN webhook_contract value degrades the same way: shared secret, no binding, no echo, no error", async () => {
    store.consumeAuthorizationCode.mockReturnValue(wpRow());
    store.upsertConnectSiteCredential.mockReturnValue(wpSite("site-legacy-2", 1));
    const r = await exchangeAuthorizationCode({
      code: "plaintext-code",
      client: "wordpress",
      redirectUri: WP_CALLBACK,
      codeVerifier: verifier,
      webhookSecret: "shared-legacy-secret",
      tokenBrokerAvailable: false,
      webhookContract: "some-future-contract",
    });
    expect(r.ok).toBe(true);
    expect(webhookSecretServiceMock.upsertStandard).not.toHaveBeenCalled();
    expect(webhookSecretServiceMock.upsertLegacy).not.toHaveBeenCalled();
    if (r.ok) {
      expect(r.response.webhookSecret).toBe("shared-legacy-secret");
      expect(r.response.webhookContract).toBeUndefined();
      expect(r.response.webhookBindingId).toBeUndefined();
    }
  });

  it("drupal responses are unchanged: standard pair, no webhookContract echo", async () => {
    store.consumeAuthorizationCode.mockReturnValue({
      ...wpRow(),
      client: "drupal",
      grantType: "install_code",
      codeChallenge: null,
      redirectUri: null,
    });
    store.upsertConnectSiteCredential.mockReturnValue({
      ...wpSite("site-d-echo", 1),
      client: "drupal",
    });
    const r = await exchangeInstallCode({
      installCode: "cci_abc",
      client: "drupal",
      webhookSecret: "shared-legacy-secret",
      tokenBrokerAvailable: false,
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.response.webhookBindingId).toBe("wh-binding-drupal-1");
      expect(r.response.webhookSecret).toMatch(/^whsec_/);
      expect(r.response.webhookContract).toBeUndefined();
    }
  });
});

describe("exchange of a loopback http grant (development runtime mode)", () => {
  // The exchange re-checks no scheme: it compares the redirect_uri the grant
  // stored, as an exact string. A grant the consent took for a loopback http
  // callback on a production build in development mode (the runtime-mode cases
  // in connect-provisioning-validation.test.ts) therefore exchanges there, and a
  // different redirect_uri still fails.
  const LOOPBACK_CALLBACK =
    "http://localhost:8080/wp-admin/admin-post.php?action=cinatra_connect_callback";
  const verifier = "verifier-" + "y".repeat(40);

  beforeEach(() => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("CINATRA_RUNTIME_MODE", "development");
    vi.stubEnv("APP_RUNTIME_MODE", "");
    store.upsertConnectSiteCredential.mockReturnValue({
      siteId: "site-uuid-loopback",
      client: "wordpress",
      widgetOrigin: "http://localhost:8080",
      callbackOrigin: "http://localhost:8080",
      credentialHash: "hash",
      credentialVersion: 1,
      webhookSecretHash: null,
      adminUserId: "u1",
      createdAt: "t0",
      lastExchangedAt: "t0",
      lastUsedAt: null,
      revokedAt: null,
      revokedBy: null,
    });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /** Issue a grant for the loopback callback; the store hands back exactly the
   * row the issuance wrote, once, for that code's hash. */
  async function issueLoopbackGrant(): Promise<string> {
    const issued = await issueAuthorizationCode({
      params: {
        client: "wordpress",
        redirectUri: LOOPBACK_CALLBACK,
        widgetOrigin: "http://localhost:8080",
        callbackOrigin: "http://localhost:8080",
        state: "state",
        scope: CONNECT_SCOPE,
        codeChallenge: sha256Base64Url(verifier),
        requestId: "request-id",
      },
      adminUserId: "u1",
    });
    if (!issued.ok) throw new Error(issued.reason);
    const { code, codeHash } = issued;
    const written = store.insertAuthorizationCode.mock.calls.at(-1)?.[0];
    expect(written.redirectUri).toBe(LOOPBACK_CALLBACK);
    let consumed = false;
    store.consumeAuthorizationCode.mockImplementation(
      (input: { codeHash: string; grantType: string }) => {
        if (consumed || input.codeHash !== codeHash || input.grantType !== "auth_code") return null;
        consumed = true;
        return {
          codeHash: written.codeHash,
          grantType: written.grantType,
          client: written.client,
          redirectUri: written.redirectUri,
          widgetOrigin: written.widgetOrigin,
          callbackOrigin: written.callbackOrigin,
          codeChallenge: written.codeChallenge,
          adminUserId: written.adminUserId,
          scope: written.scope,
          createdAt: "t0",
          expiresAt: written.expiresAtIso,
          consumedAt: "t2",
        };
      },
    );
    return code;
  }

  it("exchanges a code issued for a loopback http redirect_uri when the request names it exactly", async () => {
    const code = await issueLoopbackGrant();
    const r = await exchangeAuthorizationCode({
      code,
      client: "wordpress",
      redirectUri: LOOPBACK_CALLBACK,
      codeVerifier: verifier,
      webhookSecret: "hex32",
      tokenBrokerAvailable: false,
    });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.response.siteId).toBe("site-uuid-loopback");
    const upsertArg = store.upsertConnectSiteCredential.mock.calls[0][0];
    expect(upsertArg.widgetOrigin).toBe("http://localhost:8080");
    expect(upsertArg.callbackOrigin).toBe("http://localhost:8080");
  });

  it("fails generically when the request names another redirect_uri, loopback or https", async () => {
    for (const other of [
      "http://127.0.0.1:8080/wp-admin/admin-post.php?action=cinatra_connect_callback",
      "https://localhost:8080/wp-admin/admin-post.php?action=cinatra_connect_callback",
      "http://localhost:8081/wp-admin/admin-post.php?action=cinatra_connect_callback",
    ]) {
      const code = await issueLoopbackGrant();
      const r = await exchangeAuthorizationCode({
        code,
        client: "wordpress",
        redirectUri: other,
        codeVerifier: verifier,
        webhookSecret: "hex32",
        tokenBrokerAvailable: false,
      });
      expect(r.ok).toBe(false);
    }
    expect(store.upsertConnectSiteCredential).not.toHaveBeenCalled();
  });
});
