// Unit test for the host-app convenience wrapper that composes the async
// Verdaccio config loader with the instance identity and secret readers.
//
// Asserts:
//   - The wrapper produces a config whose packageScope is "@" + the injected
//     vendor name, confirming end-to-end wiring at the host-app seam.
//   - The token comes back as the decrypted plaintext (decryptSecret is
//     invoked exactly as required by the loader's signature).

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("server-only", () => ({}));

const { readInstanceIdentityMock } = vi.hoisted(() => ({
  readInstanceIdentityMock: vi.fn(),
}));

vi.mock("@/lib/instance-identity-store", () => ({
  readInstanceIdentity: readInstanceIdentityMock,
}));

vi.mock("@/lib/instance-secrets", () => ({
  decryptSecret: vi.fn(() => "decrypted-token"),
}));

describe("loadVerdaccioConfigForServer", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.CINATRA_AGENT_REGISTRY_URL;
    delete process.env.CINATRA_AGENT_REGISTRY_TOKEN;
    readInstanceIdentityMock.mockReturnValue({
      instanceNamespace: "example-namespace",
      tokenCiphertext: "ct",
      tokenIv: "iv",
      tokenAlgo: "aes-256-gcm" as const,
      passwordCiphertext: "pct",
      passwordIv: "piv",
      registryUrl: "https://registry.cinatra.ai",
      firstPublishedAt: null,
      createdAt: "2026-05-07T00:00:00.000Z",
    });
  });

  it("composes the async loader with the readers and returns a fully-resolved config", async () => {
    const { loadVerdaccioConfigForServer } = await import("@/lib/verdaccio-config");
    const config = await loadVerdaccioConfigForServer();
    expect(config.packageScope).toBe("@example-namespace");
    expect(config.token).toBe("decrypted-token");
    expect(config.registryUrl).toBe("https://registry.cinatra.ai");
  });

  it("treats an identity without publish-token fields as missing registry credentials", async () => {
    readInstanceIdentityMock.mockReturnValue({
      instanceNamespace: "example-namespace",
      registryUrl: "https://registry.cinatra.ai",
      firstPublishedAt: null,
      createdAt: "2026-05-07T00:00:00.000Z",
    });

    const { loadVerdaccioConfigForServer } = await import("@/lib/verdaccio-config");
    const { VendorCredentialsMissingError } = await import("@/lib/marketplace-credentials");

    await expect(loadVerdaccioConfigForServer()).rejects.toBeInstanceOf(
      VendorCredentialsMissingError,
    );
  });

  it("gives a stored credential that does not decrypt a code of its own", async () => {
    const { decryptSecret } = await import("@/lib/instance-secrets");
    vi.mocked(decryptSecret).mockImplementationOnce(() => {
      throw new Error("unable to authenticate data");
    });
    const { loadVerdaccioConfigForServer } = await import("@/lib/verdaccio-config");
    await expect(loadVerdaccioConfigForServer()).rejects.toMatchObject({
      code: "REGISTRY_SETTINGS_UNUSABLE",
      message: expect.stringContaining("unable to authenticate data"),
    });
  });

  // cinatra#6177 — the address is set in the environment, the credential is not.
  describe("with the registry address in the environment", () => {
    const ADDRESS = "https://registry.example.test";
    const setupRow = () => ({
      instanceNamespace: "example-namespace",
      tokenCiphertext: "ct",
      tokenIv: "iv",
      tokenUpdatedAt: null,
      registryUrl: `${ADDRESS}/`,
    });

    beforeEach(() => {
      process.env.CINATRA_AGENT_REGISTRY_URL = ADDRESS;
      readInstanceIdentityMock.mockReturnValue(setupRow());
    });
    afterEach(() => {
      delete process.env.CINATRA_AGENT_REGISTRY_URL;
    });

    // red-first-expect: expected null to be 'decrypted-token'
    it("uses the credential setup stored for that address, bound to its field", async () => {
      const { loadVerdaccioConfigForServer } = await import("@/lib/verdaccio-config");
      const { decryptSecret } = await import("@/lib/instance-secrets");
      const config = await loadVerdaccioConfigForServer({ write: true });
      expect(config.token).toBe("decrypted-token");
      expect(config.packageScope).toBe("@example-namespace");
      expect(decryptSecret).toHaveBeenCalledWith({ ciphertext: "ct", iv: "iv" }, "vendor.token");
    });

    // red-first-expect: expected null to be 'decrypted-token'
    it("never offers a token the marketplace issued for its own registry", async () => {
      const { loadVerdaccioConfigForServer, loadVerdaccioConfigForReads } = await import(
        "@/lib/verdaccio-config"
      );
      const { decryptSecret } = await import("@/lib/instance-secrets");
      expect((await loadVerdaccioConfigForServer({ write: true })).token).toBe("decrypted-token");
      vi.mocked(decryptSecret).mockClear();

      // The marketplace roads replace the token and leave `registryUrl` alone.
      for (const issued of [
        { vendorState: "approved" },
        { tokenUpdatedAt: "2026-12-01T00:00:00.000Z" },
      ]) {
        readInstanceIdentityMock.mockReturnValue({ ...setupRow(), ...issued });
        expect((await loadVerdaccioConfigForServer({ write: true })).token).toBeNull();
      }
      // The consumer read token, with the environment's address in the slot.
      readInstanceIdentityMock.mockReturnValue({
        ...setupRow(),
        registries: { remote: { url: ADDRESS } },
        consumerAttachment: {
          verdaccioReadTokenCiphertext: "rct",
          verdaccioReadTokenIv: "riv",
          verdaccioReadTokenAlgo: "aes-256-gcm",
        },
      });
      expect((await loadVerdaccioConfigForReads()).token).toBeNull();
      expect(decryptSecret).not.toHaveBeenCalled();
    });

    // red-first-expect: promise resolved
    it("keeps every read without a token when the stored one cannot be used, and refuses the write", async () => {
      process.env.CINATRA_AGENT_REGISTRY_SCOPE = "@shipped";
      try {
        const { loadVerdaccioConfigForServer, loadVerdaccioConfigForReads } = await import(
          "@/lib/verdaccio-config"
        );
        const { decryptSecret } = await import("@/lib/instance-secrets");
        vi.mocked(decryptSecret).mockClear();
        vi.mocked(decryptSecret).mockImplementationOnce(() => {
          throw new Error("unable to authenticate data");
        });
        await expect(loadVerdaccioConfigForServer({ write: true })).rejects.toMatchObject({
          code: "REGISTRY_SETTINGS_UNUSABLE",
        });
        expect(decryptSecret).toHaveBeenCalledTimes(1);
        // An install, an update check and the list: as before the stored
        // credential was used at all, under the scope of the environment.
        for (const read of [loadVerdaccioConfigForServer, loadVerdaccioConfigForReads]) {
          expect(await read()).toMatchObject({
            registryUrl: ADDRESS,
            packageScope: "@shipped",
            token: null,
          });
        }
        expect(decryptSecret).toHaveBeenCalledTimes(1);
      } finally {
        delete process.env.CINATRA_AGENT_REGISTRY_SCOPE;
      }
    });

    // red-first-expect: expected null to be 'decrypted-token'
    it("answers without a token, not with an error, when setup stored no credential", async () => {
      const { loadVerdaccioConfigForServer } = await import("@/lib/verdaccio-config");
      expect((await loadVerdaccioConfigForServer({ write: true })).token).toBe("decrypted-token");
      readInstanceIdentityMock.mockReturnValue({
        instanceNamespace: "example-namespace",
        registryUrl: ADDRESS,
      });
      expect((await loadVerdaccioConfigForServer({ write: true })).token).toBeNull();
    });
  });
});
