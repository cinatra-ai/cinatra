// cinatra#6316 — a private package under the instance's OWN scope installs from
// the instance's own registry when no separate private destination is
// configured (the registry the private publish fell back to). Any other private
// package keeps the hard refusal outside development, and so does the own scope
// when the instance's registry config cannot be read.
// Before the change the own scope was refused like any other:
// red-first-expect: instead of resolving
import { describe, it, expect, vi, afterEach } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/deployment-registry-config", () => ({
  loadDeploymentRegistryConfig: () => ({
    publicRegistryUrl: "https://registry.cinatra.ai",
    publicReadToken: "fixture-public-read",
    publicPublishToken: null,
    privateRegistryUrl: null,
    privateReadToken: null,
    privatePublishToken: null,
    privateDestinationConfigured: false,
    privateDestinationId: null,
    routingMode: "shared-acl" as const,
  }),
  DeploymentRegistryConfigNotAvailableError: class extends Error {},
}));
vi.mock("@/lib/extension-destinations-store", () => ({
  readDestinationCredential: vi.fn(async () => null),
  writeDestinationCredential: vi.fn(async () => {}),
}));
vi.mock("@/lib/instance-identity-store", () => ({
  readInstanceIdentity: vi.fn(() => ({ instanceNamespace: "acme-instance" })),
}));
vi.mock("@/lib/instance-secrets", () => ({ encryptSecret: vi.fn(), decryptSecret: vi.fn(() => "tok") }));
vi.mock("@cinatra-ai/agents/store", () => ({
  readAgentTemplateOrigin: vi.fn(async () => ({ visibility: "private" })),
}));
const registry = vi.hoisted(() => ({ readable: true }));
vi.mock("@/lib/verdaccio-config", () => ({
  loadVerdaccioConfigForServer: vi.fn(async () => {
    if (!registry.readable) throw new Error("the stored registry credential cannot be decrypted");
    return { registryUrl: "http://verdaccio.local:4873", token: "instance-token", packageScope: "@acme-instance" };
  }),
}));

afterEach(() => {
  registry.readable = true;
  vi.resetModules();
});

describe("resolveInstallEnvironment — the instance's own registry (cinatra#6316)", () => {
  it("serves the instance's own scope from its own registry outside development, and only that scope", async () => {
    const { resolveInstallEnvironment, PublishDestinationNotConfiguredError } = await import(
      "@cinatra-ai/extensions/destination-resolver"
    );
    await expect(resolveInstallEnvironment("@acme-instance/writer")).resolves.toMatchObject({
      registryUrl: "http://verdaccio.local:4873",
    });
    await expect(resolveInstallEnvironment("@someone-else/writer")).rejects.toBeInstanceOf(
      PublishDestinationNotConfiguredError,
    );
    // An instance registry that cannot be read keeps the hard refusal.
    registry.readable = false;
    await expect(resolveInstallEnvironment("@acme-instance/writer")).rejects.toBeInstanceOf(
      PublishDestinationNotConfiguredError,
    );
  });
});
