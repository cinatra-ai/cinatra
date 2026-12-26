/**
 * A runtime-only connector card (no catalog descriptor) reads its readiness
 * through the SAME probe the setup page reads: the connector's own
 * `connector-readiness` provider. Before, every runtime-only card was drawn
 * "not connected" while its setup page read the provider, so the two could
 * disagree. The connectors here are made up.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactElement, ReactNode } from "react";

const ACTOR = "user-actor";
const ORG = "o1";
const RT_READY_PKG = "@example-vendor/rt-ready-connector";
const RT_SILENT_PKG = "@example-vendor/rt-silent-connector";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/connector-readiness.server", () => ({}));
vi.mock("@/lib/auth-session", () => ({
  requireAuthSession: vi.fn(async () => ({
    user: { id: ACTOR },
    session: { activeOrganizationId: ORG },
  })),
  getActorContext: vi.fn(async () => ({ principalId: ACTOR, organizationId: ORG })),
  isPlatformAdmin: vi.fn(() => false),
}));
vi.mock("@/lib/better-auth-db", () => ({
  readOrgsWithTeamsForUserActiveOnly: vi.fn(async () => []),
  readProjectsForUser: vi.fn(async () => []),
}));
vi.mock("@/lib/generated/extensions.server", () => ({
  STATIC_EXTENSION_MANIFEST: {},
}));
vi.mock("../connectors-client", () => ({
  ConnectorsClient: vi.fn(() => null),
}));
vi.mock("@cinatra-ai/extensions/connection-identity-store", () => ({
  listNangoConnectionsForScopeFilter: vi.fn(async () => []),
}));
vi.mock("@cinatra-ai/extensions/permissions-store", () => ({
  readExtensionAccessPolicies: vi.fn(async () => new Map()),
}));
// The REAL readiness probe; only the catalog list is emptied, so the page
// draws the runtime-only cards alone.
vi.mock("@/lib/connectors-registry.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/connectors-registry.server")>()),
  listConnectorRegistryEntries: vi.fn(() => []),
}));
// The actor's install of each connector is its default version.
vi.mock("@/lib/extension-install-resolution", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/extension-install-resolution")>()),
  resolveActiveInstallForActor: vi.fn(async () => ({
    id: "install-1",
    isDefault: true,
    version: "1.0.0",
  })),
}));
vi.mock("@/lib/installed-connectors.server", () => ({
  resolveInstalledCatalogConnectorIds: vi.fn(async (ids: string[]) => new Set(ids)),
  listRuntimeOnlyConnectorCards: vi.fn(async () => [
    { packageName: RT_READY_PKG, vendor: "example-vendor", slug: "rt-ready-connector", displayName: "RT Ready", logo: null },
    { packageName: RT_SILENT_PKG, vendor: "example-vendor", slug: "rt-silent-connector", displayName: "RT Silent", logo: null },
  ]),
}));
vi.mock("@/lib/connector-policy", () => ({
  isConnectorVisibleToActor: vi.fn(() => true),
}));
vi.mock("@/lib/connector-access-config-host", () => ({
  connectorCatalogDefaultVisibility: vi.fn(() => "admin"),
}));

import {
  __resetCapabilityRegistry,
  registerCapabilityProvider,
} from "@/lib/extension-capabilities-registry";
import { ConnectorsPage } from "../pages";
import { ConnectorsClient } from "../connectors-client";

function findClientElement(node: ReactNode): ReactElement | null {
  if (node === null || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findClientElement(child);
      if (found) return found;
    }
    return null;
  }
  const element = node as ReactElement;
  if (element.type === ConnectorsClient) return element;
  const props = element.props as { children?: ReactNode } | undefined;
  return props?.children !== undefined ? findClientElement(props.children) : null;
}

async function cardsBySlug(): Promise<Record<string, { connected: boolean }>> {
  const page = await ConnectorsPage({ searchParams: Promise.resolve({}) });
  const client = findClientElement(page);
  expect(client).not.toBeNull();
  const cards = (client!.props as { cards: Array<{ slug: string; connected: boolean }> }).cards;
  return Object.fromEntries(cards.map((card) => [card.slug, card]));
}

describe("ConnectorsPage runtime-only card readiness", () => {
  afterEach(() => {
    __resetCapabilityRegistry();
  });

  it("a runtime-only card reads connected from the provider its connector registered", async () => {
    const read = vi.fn(async () => ({ connected: true }));
    registerCapabilityProvider("connector-readiness", { packageName: RT_READY_PKG, impl: { read } });

    const cards = await cardsBySlug();

    expect(cards["rt-ready-connector"]?.connected).toBe(true);
    expect(cards["rt-silent-connector"]?.connected).toBe(false);
    expect(read).toHaveBeenCalledWith({ userId: ACTOR });
  });
});
