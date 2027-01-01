// What the settings page hands on can reach the browser: its cards get the
// fields they show, and nothing else of the instance record.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/instance-identity-store", () => ({
  readInstanceIdentity: vi.fn(),
}));
vi.mock("@/lib/auth-session", () => ({
  requireAdminSession: vi.fn().mockResolvedValue({ user: { id: "user-1", isAdmin: true, email: "admin@example.com" } }),
  requireAuthSession: vi.fn().mockResolvedValue({ user: { id: "user-1", isAdmin: true } }),
}));
vi.mock("@/lib/marketplace-credentials", () => ({
  getEffectiveViewerScope: vi.fn(() => "@acme"),
  hasConsumerOrVendorMarketplaceToken: vi.fn(() => true),
}));
vi.mock("@cinatra-ai/registries", () => ({
  listAgentPackages: vi.fn(async () => []),
  listExtensionPackages: vi.fn(async () => []),
}));
vi.mock("@/lib/verdaccio-config", () => ({
  loadVerdaccioConfigForServer: vi.fn(async () => null),
  loadVerdaccioConfigForReads: vi.fn(async () => null),
}));

const secret = (name: string) => `SECRET-${name}`;
const sealedKey = (name: string) => ({
  connectionId: secret(`${name}-id`),
  keyCiphertext: secret(`${name}-ciphertext`),
  keyIv: secret(`${name}-iv`),
  keyAlgo: "aes-256-gcm",
});

/** A record with a marked value in every field the cards do not show. */
const record = (vendorState: string) => ({
  instanceNamespace: "acme",
  instanceDisplayName: "Acme",
  firstPublishedAt: null,
  createdAt: "2027-01-01T00:00:00Z",
  vendorState,
  vendorScope: "@acme",
  vendorApplicationId: "application-1",
  vendorApplicationRepairStuckAt: null,
  vendorApplicationPersistNonce: secret("nonce"),
  instanceId: secret("instance-id"),
  instanceAttachSecretCiphertext: secret("attach"),
  instanceAttachSecretIv: secret("attach-iv"),
  tokenCiphertext: secret("token"),
  tokenIv: secret("token-iv"),
  passwordCiphertext: secret("password"),
  passwordIv: secret("password-iv"),
  consumerAttachment: {
    instanceIdAtAttach: secret("attached-instance"),
    attachedAt: "2027-01-01T00:00:00Z",
    lastRefreshedAt: "2027-01-01T00:00:00Z",
    marketplaceUsername: "acme-consumer",
    verdaccioUsername: secret("registry-user"),
    marketplaceTokenCiphertext: secret("consumer-token"),
    marketplaceTokenIv: secret("consumer-token-iv"),
    verdaccioReadTokenCiphertext: secret("read-token"),
    verdaccioReadTokenIv: secret("read-token-iv"),
  },
  oldInstanceNamespaces: [{ name: "old", frozenAt: "2027-01-01", lastTokenCiphertext: secret("old"), lastTokenIv: secret("old-iv") }],
  registries: { remote: { url: "https://registry.example", tokenCiphertext: secret("registry"), tokenIv: secret("registry-iv") } },
  marketplaceConnection: { active: sealedKey("active"), pending: sealedKey("pending"), replaced: [sealedKey("replaced")] },
  aFieldAddedLater: secret("later"),
});

type Element = { type?: unknown; props?: Record<string, unknown> };

/** Every element of the tree the page returns, with its props. */
function elements(node: unknown): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (typeof node !== "object" || node === null) return [];
  const props = (node as Element).props;
  return props ? [node as Element, ...Object.values(props).flatMap(elements)] : Object.values(node).flatMap(elements);
}

async function handedOver(tab: string, vendorState: string) {
  const { readInstanceIdentity } = await import("@/lib/instance-identity-store");
  vi.mocked(readInstanceIdentity).mockReturnValue(record(vendorState) as never);
  const { default: Page } = await import("@/app/configuration/environment/page");
  const all = elements(await Page({ searchParams: Promise.resolve({ tab }) }));
  const name = (element: Element) => (typeof element.type === "function" ? element.type.name : "");
  return {
    crossed: JSON.stringify(all.map((element) => element.props)),
    card: (card: string) => all.find((element) => name(element) === card)?.props?.identity,
  };
}

describe("what the Environment page hands to its cards", () => {
  it.each(["none", "applied", "approved"])("holds no value a card does not show (vendor state %s)", async (state) => {
    const { crossed } = await handedOver("registries", state);
    expect(crossed).not.toContain("SECRET-");
  });

  it("holds none on the instance tab", async () => {
    const { crossed } = await handedOver("instance", "none");
    expect(crossed).toContain("acme");
    expect(crossed).not.toContain("SECRET-");
  });

  it("gives each card exactly what it shows", async () => {
    const open = await handedOver("registries", "none");
    expect(open.card("BecomeAVendorCard")).toEqual({
      instanceNamespace: "acme",
      instanceDisplayName: "Acme",
      vendorState: "none",
      firstPublishedAt: null,
    });
    expect(open.card("MarketplaceConnectionCard")).toEqual({
      consumerAttachment: {
        marketplaceUsername: "acme-consumer",
        attachedAt: "2027-01-01T00:00:00Z",
        lastRefreshedAt: "2027-01-01T00:00:00Z",
      },
    });
    const applied = await handedOver("registries", "applied");
    expect(applied.card("VendorApplicationStatusCard")).toEqual({
      vendorScope: "@acme",
      vendorApplicationId: "application-1",
      vendorApplicationRepairStuckAt: null,
    });
  });
});
