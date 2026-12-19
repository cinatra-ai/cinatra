// cinatra#6407 — "is this agent installed here at a version that passed the
// install's trust check?" The install record is injected; the verdict is the
// REAL `classifyExtensionTrust`, fed the factors the install pipeline passes
// (the deployment's hosts and the instance's own registry are set per test).
import { beforeEach, describe, expect, it, vi } from "vitest";

const trustConfig = vi.hoisted(() => ({
  trustedActivationHosts: vi.fn(() => ["marketplace.example"]),
  allowMarketplaceBootstrapTrust: vi.fn(() => false),
  instanceLocalRegistry: vi.fn(
    async (): Promise<{ host: string; scope: string; publishedByThisInstance: boolean } | null> => null,
  ),
}));
vi.mock("@/lib/extension-trust-config", () => trustConfig);
const signature = vi.hoisted(() => ({ resolveSignatureVerdict: vi.fn((): boolean | undefined => undefined) }));
vi.mock("@/lib/extension-signature", () => signature);

// The module under test is new: it is loaded inside each test, so that before
// it exists each test fails on its missing module, by name.
// red-first-expect: installed-agent-trust
const load = () => import("../installed-agent-trust");
import type { InstallTrustAnchor } from "@/lib/extension-package-store";

const ORG = "org-1";
const LOCAL_AGENT = "@own-scope/helper-agent";
const MARKET_AGENT = "@example-vendor/summary-agent";

function anchor(registryUrl: string, extra: Partial<InstallTrustAnchor> = {}): InstallTrustAnchor {
  return {
    integrity: "sha512-abc",
    contentHash: "h",
    registryUrl,
    trustDecision: true,
    version: "1.2.0",
    kind: "agent",
    ...extra,
  };
}

const liveAgentRow = [{ status: "active", kind: "agent", organizationId: ORG }] as never;
// A made-up agent shipped in the image: the boot seeder's static-bundle anchor.
const SHIPPED_AGENT = "@example-vendor/shipped-helper-agent";
const shippedRow = {
  id: "row-shipped",
  packageName: SHIPPED_AGENT,
  ownerLevel: "platform",
  ownerId: null,
  organizationId: null,
  kind: "agent",
  status: "locked",
  source: { type: "bundled", packageName: SHIPPED_AGENT, version: "2.0.0" },
  version: "2.0.0",
  isDefault: true,
  requiredInProd: true,
  dependencies: [],
  manifestHash: null,
};

describe("readInstalledAgentTrust (cinatra#6407)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    trustConfig.trustedActivationHosts.mockReturnValue(["marketplace.example"]);
    trustConfig.instanceLocalRegistry.mockResolvedValue(null);
    signature.resolveSignatureVerdict.mockReturnValue(undefined);
  });

  it("an agent installed from the instance's own local registry, whose publish this instance recorded, passes", async () => {
    const { readInstalledAgentTrust, classifyRecordedInstall } = await load();
    trustConfig.instanceLocalRegistry.mockResolvedValue({
      host: "registry.local.example:4873",
      scope: "@own-scope",
      publishedByThisInstance: true,
    });
    const out = await readInstalledAgentTrust(LOCAL_AGENT, ORG, {
      readRows: async () => liveAgentRow,
      resolveAnchor: async () => anchor("http://registry.local.example:4873/"),
      classify: classifyRecordedInstall,
    });
    expect(out).toEqual({ state: "installed-trusted", version: "1.2.0", tier: "trusted-bootstrap" });
  });

  it("an agent installed from the marketplace with a verified signature passes", async () => {
    const { readInstalledAgentTrust, classifyRecordedInstall } = await load();
    signature.resolveSignatureVerdict.mockReturnValue(true);
    const out = await readInstalledAgentTrust(MARKET_AGENT, ORG, {
      readRows: async () => liveAgentRow,
      resolveAnchor: async () => anchor("https://marketplace.example/"),
      classify: classifyRecordedInstall,
    });
    expect(out).toEqual({ state: "installed-trusted", version: "1.2.0", tier: "trusted-signed" });
  });

  it("a local-registry package this instance did not record publishing does not pass", async () => {
    const { readInstalledAgentTrust, classifyRecordedInstall } = await load();
    trustConfig.instanceLocalRegistry.mockResolvedValue({
      host: "registry.local.example:4873",
      scope: "@own-scope",
      publishedByThisInstance: false,
    });
    const out = await readInstalledAgentTrust(LOCAL_AGENT, ORG, {
      readRows: async () => liveAgentRow,
      resolveAnchor: async () => anchor("http://registry.local.example:4873/"),
      classify: classifyRecordedInstall,
    });
    expect(out.state).toBe("installed-untrusted");
  });

  it("no live row: not installed (a marketplace agent that is not installed, an invented name)", async () => {
    const { readInstalledAgentTrust } = await load();
    const out = await readInstalledAgentTrust(MARKET_AGENT, ORG, {
      readRows: async () => [{ status: "archived", kind: "agent", organizationId: ORG }] as never,
      resolveAnchor: async () => null,
    });
    expect(out).toEqual({ state: "not-installed" });
  });

  it("a live row of another organization does not count", async () => {
    const { readInstalledAgentTrust } = await load();
    const out = await readInstalledAgentTrust(MARKET_AGENT, ORG, {
      readRows: async () => [{ status: "active", kind: "agent", organizationId: "org-2" }] as never,
      resolveAnchor: async () => null,
    });
    expect(out).toEqual({ state: "not-installed" });
  });

  it("a live row without an install record that passed the pipeline does not pass", async () => {
    const { readInstalledAgentTrust } = await load();
    const out = await readInstalledAgentTrust(MARKET_AGENT, ORG, {
      readRows: async () => liveAgentRow,
      resolveAnchor: async () => null,
    });
    expect(out).toMatchObject({ state: "installed-untrusted" });
  });

  it("a package installed as another kind is not an installed agent", async () => {
    const { readInstalledAgentTrust } = await load();
    const out = await readInstalledAgentTrust(MARKET_AGENT, ORG, {
      readRows: async () => [{ status: "active", kind: "connector", organizationId: ORG }] as never,
      resolveAnchor: async () => anchor("https://marketplace.example/", { kind: "connector" }),
    });
    expect(out).toEqual({ state: "installed-untrusted", reason: "it is installed, but not as an agent" });
  });

  it("a read that throws is reported as not passed (fail-closed)", async () => {
    const { readInstalledAgentTrust } = await load();
    const out = await readInstalledAgentTrust(MARKET_AGENT, ORG, {
      readRows: async () => {
        throw new Error("store down");
      },
    });
    expect(out).toMatchObject({ state: "installed-untrusted", reason: expect.stringContaining("store down") });
  });
});

describe("an agent that shipped with the instance (cinatra#6407)", () => {
  it("a shipped row the image inventory binds counts as installed and approved", async () => {
    const { readInstalledAgentTrust } = await load();
    const shippedImage = vi.fn(async () => true);
    const out = await readInstalledAgentTrust(SHIPPED_AGENT, ORG, {
      readRows: async () => [shippedRow] as never,
      resolveAnchor: async () => null,
      shippedImage,
    });
    expect(out).toEqual({ state: "installed-trusted", version: "2.0.0", tier: "shipped" });
    expect(shippedImage).toHaveBeenCalledWith(shippedRow);
  });

  it("a shipped row the image inventory does not bind does not count", async () => {
    const { readInstalledAgentTrust } = await load();
    const out = await readInstalledAgentTrust(SHIPPED_AGENT, ORG, {
      readRows: async () => [shippedRow] as never,
      resolveAnchor: async () => null,
      shippedImage: async () => false,
    });
    expect(out).toEqual({
      state: "installed-untrusted",
      reason: "its install record does not show an install that passed the trust check",
    });
  });

  it("without the shipped-row judgement no row counts as shipped (fail-closed default)", async () => {
    const { readInstalledAgentTrust } = await load();
    const out = await readInstalledAgentTrust(SHIPPED_AGENT, ORG, {
      readRows: async () => [shippedRow] as never,
      resolveAnchor: async () => null,
    });
    expect(out.state).toBe("installed-untrusted");
  });

  it("a pipeline install that fails the trust check is still refused when nothing shipped", async () => {
    const { readInstalledAgentTrust, classifyRecordedInstall } = await load();
    const out = await readInstalledAgentTrust(MARKET_AGENT, ORG, {
      readRows: async () => liveAgentRow,
      resolveAnchor: async () => anchor("https://unknown-registry.example/"),
      classify: classifyRecordedInstall,
      shippedImage: async () => false,
    });
    expect(out).toMatchObject({ state: "installed-untrusted", reason: expect.stringContaining("does not pass the trust check") });
  });
});
