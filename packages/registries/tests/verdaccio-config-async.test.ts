// Tests for async Verdaccio config loading.
//
// `loadVerdaccioConfigAsync(readIdentity, decryptToken)` derives:
//   - packageScope = "@" + identity.instanceNamespace
//   - registryUrl in priority: env > identity.registryUrl > default
//   - throws InstanceNamespaceNotConfiguredError when readIdentity()→null AND no env override

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  loadVerdaccioConfigAsync,
  InstanceNamespaceNotConfiguredError,
  extractAgentPackage,
  getAgentPackage,
  listAgentPackages,
} from "@cinatra-ai/registries";
import type { InstanceIdentitySnapshot, VerdaccioConfig } from "@cinatra-ai/registries";

const ORIGINAL_ENV = {
  url: process.env.CINATRA_AGENT_REGISTRY_URL,
  token: process.env.CINATRA_AGENT_REGISTRY_TOKEN,
  scope: process.env.CINATRA_AGENT_REGISTRY_SCOPE,
};

function clearRegistryEnv(): void {
  delete process.env.CINATRA_AGENT_REGISTRY_URL;
  delete process.env.CINATRA_AGENT_REGISTRY_TOKEN;
  delete process.env.CINATRA_AGENT_REGISTRY_SCOPE;
}

function restoreEnv(): void {
  if (ORIGINAL_ENV.url === undefined) delete process.env.CINATRA_AGENT_REGISTRY_URL;
  else process.env.CINATRA_AGENT_REGISTRY_URL = ORIGINAL_ENV.url;
  if (ORIGINAL_ENV.token === undefined) delete process.env.CINATRA_AGENT_REGISTRY_TOKEN;
  else process.env.CINATRA_AGENT_REGISTRY_TOKEN = ORIGINAL_ENV.token;
  if (ORIGINAL_ENV.scope === undefined) delete process.env.CINATRA_AGENT_REGISTRY_SCOPE;
  else process.env.CINATRA_AGENT_REGISTRY_SCOPE = ORIGINAL_ENV.scope;
}

const SAMPLE_IDENTITY: InstanceIdentitySnapshot = {
  instanceNamespace: "example-namespace",
  tokenCiphertext: "ct-base64",
  tokenIv: "iv-base64",
};

const decryptTokenStub = (_input: { ciphertext: string; iv: string }) => "decrypted-token";

beforeEach(() => {
  clearRegistryEnv();
});

afterEach(() => {
  restoreEnv();
});

describe("loadVerdaccioConfigAsync instance identity resolution", () => {
  it("derives packageScope = '@' + instanceNamespace from injected reader", async () => {
    const readIdentity = () => SAMPLE_IDENTITY;
    const config = await loadVerdaccioConfigAsync(readIdentity, decryptTokenStub);
    expect(config.packageScope).toBe("@example-namespace");
  });

  it("populates token from decryptToken(identity.token{Ciphertext,Iv})", async () => {
    const readIdentity = () => SAMPLE_IDENTITY;
    const config = await loadVerdaccioConfigAsync(readIdentity, decryptTokenStub);
    expect(config.token).toBe("decrypted-token");
  });

  it("throws InstanceNamespaceNotConfiguredError when readIdentity() returns null and no env URL/token", async () => {
    const readIdentity = () => null;
    await expect(loadVerdaccioConfigAsync(readIdentity, decryptTokenStub)).rejects.toThrow(
      InstanceNamespaceNotConfiguredError,
    );
  });

  it("the thrown InstanceNamespaceNotConfiguredError carries code 'INSTANCE_NAMESPACE_NOT_CONFIGURED'", async () => {
    const readIdentity = () => null;
    let captured: unknown;
    try {
      await loadVerdaccioConfigAsync(readIdentity, decryptTokenStub);
    } catch (err) {
      captured = err;
    }
    expect(captured).toBeInstanceOf(InstanceNamespaceNotConfiguredError);
    const errCode = (captured as { code?: string }).code;
    expect(errCode).toBe("INSTANCE_NAMESPACE_NOT_CONFIGURED");
  });
});

describe("loadVerdaccioConfigAsync registryUrl resolution", () => {
  it("defaults to 'https://registry.cinatra.ai' when identity has no registryUrl and no env override", async () => {
    const readIdentity = () => ({ ...SAMPLE_IDENTITY }); // no registryUrl field
    const config = await loadVerdaccioConfigAsync(readIdentity, decryptTokenStub);
    expect(config.registryUrl).toBe("https://registry.cinatra.ai");
  });

  it("env CINATRA_AGENT_REGISTRY_URL wins over identity.registryUrl", async () => {
    process.env.CINATRA_AGENT_REGISTRY_URL = "http://127.0.0.1:4873";
    const readIdentity = () => ({ ...SAMPLE_IDENTITY, registryUrl: "https://example.invalid" });
    const config = await loadVerdaccioConfigAsync(readIdentity, decryptTokenStub);
    expect(config.registryUrl).toBe("http://127.0.0.1:4873");
  });
});

// cinatra#6177 — the registry address is set in the environment, and setup stored
// a credential together with the address it was made on.
describe("loadVerdaccioConfigAsync with the address in the environment", () => {
  const ADDRESS = "http://127.0.0.1:4873";
  const stored = (registryUrl?: string) => () => ({ ...SAMPLE_IDENTITY, registryUrl });
  const originalHome = process.env.HOME;
  let home: string;

  beforeEach(() => {
    // The loader reads ~/.npmrc; the developer's own file must not decide this.
    home = mkdtempSync(join(tmpdir(), "verdaccio-config-"));
    process.env.HOME = home;
    process.env.CINATRA_AGENT_REGISTRY_URL = ADDRESS;
  });

  afterEach(() => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  // red-first-expect: expected null to be 'decrypted-token'
  it("uses the stored credential when the environment has none, under the instance's namespace", async () => {
    const config = await loadVerdaccioConfigAsync(stored(ADDRESS), decryptTokenStub);
    expect(config.token).toBe("decrypted-token");
    expect(config.registryUrl).toBe(ADDRESS);
    expect(config.packageScope).toBe("@example-namespace");
  });

  // The stored credential belongs to the instance's namespace; a scope in the
  // environment describes the credential in the environment.
  it("takes the scope from where the credential comes from", async () => {
    for (const scope of ["@example-namespace", "@chosen"]) {
      process.env.CINATRA_AGENT_REGISTRY_SCOPE = scope;
      delete process.env.CINATRA_AGENT_REGISTRY_TOKEN;
      expect(await loadVerdaccioConfigAsync(stored(ADDRESS), decryptTokenStub)).toMatchObject({
        token: "decrypted-token",
        packageScope: "@example-namespace",
      });
      process.env.CINATRA_AGENT_REGISTRY_TOKEN = "env-token";
      expect(await loadVerdaccioConfigAsync(stored(ADDRESS), decryptTokenStub)).toMatchObject({
        token: "env-token",
        packageScope: scope,
      });
    }
  });

  it("gives a malformed value in the environment a code of its own", async () => {
    process.env.CINATRA_AGENT_REGISTRY_URL = "not an address";
    await expect(loadVerdaccioConfigAsync(stored(ADDRESS), decryptTokenStub)).rejects.toMatchObject({
      code: "REGISTRY_SETTINGS_UNUSABLE",
      message: expect.stringContaining("CINATRA_AGENT_REGISTRY_URL must be an absolute"),
    });
  });

  // red-first-expect: expected null to be 'decrypted-token'
  it("compares addresses after normalisation and decrypts for no other address", async () => {
    for (const same of [`${ADDRESS}/`, "HTTP://127.0.0.1:4873//", ` ${ADDRESS} `]) {
      const config = await loadVerdaccioConfigAsync(stored(same), decryptTokenStub);
      expect(config.token).toBe("decrypted-token");
    }
    for (const other of [
      "http://127.0.0.1:4874",
      "https://127.0.0.1:4873",
      "http://localhost:4873",
      "http://127.0.0.1:4873/other",
      "https://registry.cinatra.ai",
      "not an address",
      "",
      undefined,
    ]) {
      const decrypt = vi.fn(decryptTokenStub);
      const config = await loadVerdaccioConfigAsync(stored(other), decrypt);
      expect(config).toMatchObject({ token: null, registryUrl: ADDRESS, packageScope: "@cinatra-ai" });
      expect(decrypt).not.toHaveBeenCalled();
    }
  });

  // red-first-expect: expected null to be 'decrypted-token'
  it("prefers the environment token, then ~/.npmrc, then the stored credential", async () => {
    const decrypt = vi.fn(decryptTokenStub);
    expect((await loadVerdaccioConfigAsync(stored(ADDRESS), decrypt)).token).toBe("decrypted-token");
    decrypt.mockClear();

    writeFileSync(join(home, ".npmrc"), "//127.0.0.1:4873/:_authToken=npmrc-token\n");
    const fromNpmrc = await loadVerdaccioConfigAsync(stored(ADDRESS), decrypt);
    expect(fromNpmrc).toMatchObject({ token: "npmrc-token", packageScope: "@cinatra-ai" });

    process.env.CINATRA_AGENT_REGISTRY_TOKEN = "env-token";
    const fromEnv = await loadVerdaccioConfigAsync(stored(ADDRESS), decrypt);
    expect(fromEnv).toMatchObject({ token: "env-token", packageScope: "@cinatra-ai" });
    expect(decrypt).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Explicit-DI fail-fast guard.
//
// Each server-context entry-point function in @cinatra-ai/registries (extract /
// get / list AgentPackage) accepts an optional `config?: VerdaccioConfig`.
// When called WITHOUT config, the body's `ensureConfig(...)` helper throws a
// typed error mentioning the missing DI requirement. This prevents silent
// failures when boot-time registry config has not been provided. The test
// asserts the typed-error path so a regression to implicit lookup fails the
// suite immediately.
// ---------------------------------------------------------------------------

const VALID_CONFIG: VerdaccioConfig = {
  registryUrl: "https://registry.cinatra.ai",
  packageScope: "@x",
  token: "t",
  uiUrl: "https://registry.cinatra.ai",
};

describe("DI fail-fast guard", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("extractAgentPackage without config throws typed error mentioning DI requirement", async () => {
    await expect(
      extractAgentPackage({ packageName: "any-pkg", packageVersion: "1.0.0" }),
    ).rejects.toThrow(/config parameter required/);
    await expect(
      extractAgentPackage({ packageName: "any-pkg", packageVersion: "1.0.0" }),
    ).rejects.toThrow(/extractAgentPackage/);
  });

  it("getAgentPackage without config throws typed error mentioning DI requirement", async () => {
    await expect(
      getAgentPackage({ packageName: "any-pkg", packageVersion: "1.0.0" }),
    ).rejects.toThrow(/config parameter required/);
    await expect(
      getAgentPackage({ packageName: "any-pkg", packageVersion: "1.0.0" }),
    ).rejects.toThrow(/getAgentPackage/);
  });

  it("listAgentPackages without config throws typed error mentioning DI requirement", async () => {
    await expect(listAgentPackages({})).rejects.toThrow(/config parameter required/);
    await expect(listAgentPackages({})).rejects.toThrow(/listAgentPackages/);
  });

  it("extractAgentPackage with valid config does not throw the DI guard", async () => {
    // The DI guard triggers BEFORE pacote.extract is called. Calling with a
    // valid config skips that guard; the underlying network call may then fail
    // (registry unreachable in test env) — we only assert the DI message is
    // not the thrown one.
    let captured: unknown;
    try {
      await extractAgentPackage(
        { packageName: "any-pkg", packageVersion: "1.0.0" },
        VALID_CONFIG,
      );
    } catch (err) {
      captured = err;
    }
    if (captured instanceof Error) {
      expect(captured.message).not.toMatch(/config parameter required/);
    }
  });
});
