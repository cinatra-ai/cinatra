/**
 * The card on the Connectors page shows the answer the connector itself gives,
 * for the version installed for the person, and never the answer of an
 * installation the person cannot use. The real page, the real installation
 * pick and the real capability registry run; only the stored installation rows
 * are made up, as are the connectors.
 *
 * The cases that hold before this change too:
 * red-first-pin: a connector without an answer of its own keeps its built-in probe
 * red-first-pin: another organization's installation does not answer
 * red-first-pin: keeps a bundled connector's built-in answer when the installations cannot be read
 * red-first-pin: a bundled connector reads its built-in answer where the person has no installation of their own
 * red-first-pin: the bundled installation reads its built-in answer beside an installation of another organization
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactElement, ReactNode } from "react";

const state = vi.hoisted(() => ({
  rows: new Map<string, Array<Record<string, unknown>>>(),
  catalog: [] as Array<{ packageId: string; slug: string; displayName: string }>,
  runtimeOnly: [] as string[],
  bundled: {} as Record<string, unknown>,
  unreadable: new Set<string>(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/connector-readiness.server", () => ({}));
vi.mock("@/lib/auth-session", () => ({
  requireAuthSession: vi.fn(async () => ({
    user: { id: "user-1" },
    session: { activeOrganizationId: "org-1" },
  })),
  getActorContext: vi.fn(async () => ({
    principalId: "user-1",
    organizationId: "org-1",
    teamIds: [],
  })),
  isPlatformAdmin: vi.fn(() => false),
}));
vi.mock("@/lib/better-auth-db", () => ({
  readOrgsWithTeamsForUserActiveOnly: vi.fn(async () => []),
  readProjectsForUser: vi.fn(async () => []),
}));
vi.mock("@/lib/generated/extensions.server", () => ({
  STATIC_EXTENSION_MANIFEST: state.bundled,
}));
vi.mock("../connectors-client", () => ({ ConnectorsClient: vi.fn(() => null) }));
vi.mock("@cinatra-ai/extensions/connection-identity-store", () => ({
  listNangoConnectionsForScopeFilter: vi.fn(async () => []),
}));
vi.mock("@cinatra-ai/extensions/permissions-store", () => ({
  readExtensionAccessPolicies: vi.fn(async () => new Map()),
}));
vi.mock("@cinatra-ai/extensions/canonical-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@cinatra-ai/extensions/canonical-store")>()),
  readInstalledExtensionsByPackageName: vi.fn(async (name: string) => {
    if (state.unreadable.has(name)) throw new Error("the store is down");
    return state.rows.get(name) ?? [];
  }),
}));
// The made-up catalog entries carry the probe the real registry gives an entry.
vi.mock("@/lib/connectors-registry.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/connectors-registry.server")>();
  return {
    ...actual,
    listConnectorRegistryEntries: vi.fn(() =>
      state.catalog.map((entry) => ({
        ...entry,
        setupHref: `/connectors/x/${entry.slug}/setup`,
        readinessProbe: (ctx: { userId: string | null }) =>
          actual.getConnectorReadinessProbe(entry.packageId)(ctx),
      })),
    ),
  };
});
vi.mock("@/lib/installed-connectors.server", () => ({
  resolveInstalledCatalogConnectorIds: vi.fn(async (ids: string[]) => new Set(ids)),
  listRuntimeOnlyConnectorCards: vi.fn(async () =>
    state.runtimeOnly.map((packageName) => ({
      packageName,
      vendor: "example-vendor",
      slug: packageName.split("/")[1],
      displayName: packageName,
      logo: null,
    })),
  ),
  readRuntimeInstalledCatalogLogo: vi.fn(async () => null),
}));
vi.mock("@/lib/connector-policy", () => ({ isConnectorVisibleToActor: vi.fn(() => true) }));
vi.mock("@/lib/connector-access-config-host", () => ({
  connectorCatalogDefaultVisibility: vi.fn(() => "workspace"),
}));

import {
  __resetCapabilityRegistry,
  registerCapabilityProvider,
} from "@/lib/extension-capabilities-registry";
import {
  __resetVersionKeyedServingForTests,
  beginVersionKeyedRegistration,
} from "@/lib/extension-version-keyed-serving";
import { readInstalledExtensionsByPackageName } from "@cinatra-ai/extensions/canonical-store";
import { registerConnectorReadinessProbe } from "@/lib/connectors-registry.server";
import { ConnectorsPage } from "../pages";
import { ConnectorsClient } from "../connectors-client";

type Card = { slug: string; connected: boolean; connectedLabel?: string };

function findClientElement(node: ReactNode): ReactElement | null {
  if (node === null || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findClientElement(child);
      if (hit) return hit;
    }
    return null;
  }
  const element = node as ReactElement<{ children?: ReactNode }>;
  if (element.type === ConnectorsClient) return element;
  return findClientElement(element.props?.children);
}

async function card(packageName: string): Promise<Card> {
  const tree = await ConnectorsPage({ searchParams: Promise.resolve({}) });
  const client = findClientElement(tree) as ReactElement<{ cards: Card[] }>;
  const found = client.props.cards.find((c) => c.slug === packageName.split("/")[1]);
  if (!found) throw new Error(`no card for ${packageName}`);
  return found;
}

function install(packageName: string, over: Record<string, unknown> = {}): void {
  state.rows.set(packageName, [
    {
      id: `${packageName}-row`,
      packageName,
      status: "active",
      organizationId: "org-1",
      ownerLevel: "organization",
      ownerId: "org-1",
      isDefault: true,
      version: "1.0.0",
      ...over,
    },
  ]);
}

/** The row every bundled connector gets when the instance starts. */
const BUNDLED_ROW = { ownerLevel: "platform", ownerId: null, organizationId: null, source: { type: "bundled" } };
const FROM_MARKETPLACE = { type: "verdaccio" };

/** Two installations of one package, one after the other. */
function installBoth(packageName: string, first: Record<string, unknown>, second: Record<string, unknown>): void {
  install(packageName, first);
  const [row] = state.rows.get(packageName)!;
  install(packageName, { id: `${packageName}-second-row`, ...second });
  state.rows.get(packageName)!.unshift(row!);
}

const answers = (connected: boolean, connectedLabel?: string) => ({
  read: vi.fn(async () => ({ connected, ...(connectedLabel ? { connectedLabel } : {}) })),
});

function registerAnswer(packageName: string, impl: unknown): void {
  registerCapabilityProvider("connector-readiness", { packageName, impl });
}

function addCatalog(packageName: string, builtIn?: boolean): void {
  const slug = packageName.split("/")[1]!;
  state.catalog.push({ packageId: packageName, slug, displayName: slug });
  if (builtIn !== undefined) {
    registerConnectorReadinessProbe(packageName, async () => ({ connected: builtIn }));
  }
}

beforeEach(() => {
  __resetCapabilityRegistry();
  __resetVersionKeyedServingForTests();
  state.rows.clear();
  state.catalog.length = 0;
  state.runtimeOnly.length = 0;
  state.unreadable.clear();
  for (const key of Object.keys(state.bundled)) delete state.bundled[key];
});
afterEach(() => vi.restoreAllMocks());

describe("the Connectors card shows the connector's own answer", () => {
  it("shows a connector installed at run time as it answers, with its label", async () => {
    const name = "@example-vendor/runtime-answering-connector";
    state.runtimeOnly.push(name);
    install(name);
    const provider = answers(true, "2 calendars");
    registerAnswer(name, provider);
    expect(await card(name)).toMatchObject({ connected: true, connectedLabel: "2 calendars" });
    expect(provider.read).toHaveBeenCalledWith({ userId: "user-1" });
  });

  it("reads the version installed for the person, not the default one", async () => {
    const name = "@example-vendor/versioned-connector";
    addCatalog(name, false);
    install(name, { isDefault: false, version: "2.0.0" });
    registerAnswer(name, answers(false));
    const sink = beginVersionKeyedRegistration(name, "2.0.0");
    sink.retainCapabilityProvider("connector-readiness", { packageName: name, impl: answers(true) });
    sink.commit();
    expect(await card(name)).toMatchObject({ connected: true });
  });

  it("another organization's installation does not answer", async () => {
    const name = "@example-vendor/elsewhere-connector";
    addCatalog(name);
    install(name, { organizationId: "org-2", ownerId: "org-2" });
    const provider = answers(true);
    registerAnswer(name, provider);
    expect(await card(name)).toMatchObject({ connected: false });
    expect(provider.read).not.toHaveBeenCalled();
  });

  it("a bundled connector without an installation row answers", async () => {
    const name = "@example-vendor/bundled-connector";
    addCatalog(name, false);
    state.bundled[name] = { packageName: name };
    registerAnswer(name, answers(true));
    expect(await card(name)).toMatchObject({ connected: true });
  });

  it("a connector without an answer of its own keeps its built-in probe", async () => {
    const name = "@example-vendor/silent-connector";
    addCatalog(name, true);
    install(name);
    expect(await card(name)).toMatchObject({ connected: true });
  });

  it("shows not connected when the answer fails, and keeps its message out of the log", async () => {
    const name = "@example-vendor/failing-connector";
    addCatalog(name, true);
    install(name);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    registerAnswer(name, {
      read: async () => {
        throw new Error("the-secret-value");
      },
    });
    expect(await card(name)).toMatchObject({ connected: false });
    // Exactly these words are logged: the package and the error's name.
    expect(warn.mock.calls).toEqual([
      ['[connector-readiness] "%s": %s (reading not connected)', name, "the check failed", "Error"],
    ]);
  });

  it("does not take the built-in answer of a connector that is not bundled when the installations cannot be read", async () => {
    const name = "@example-vendor/unread-connector";
    addCatalog(name, true);
    state.unreadable.add(name);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await card(name)).toMatchObject({ connected: false });
  });

  it("keeps a bundled connector's built-in answer when the installations cannot be read", async () => {
    const name = "@example-vendor/unread-bundled-connector";
    addCatalog(name, true);
    state.bundled[name] = { packageName: name };
    state.unreadable.add(name);
    expect(await card(name)).toMatchObject({ connected: true });
  });

  it("a bundled connector reads its built-in answer where the person has no installation of their own", async () => {
    for (const builtIn of [true, false]) {
      const name = `@example-vendor/bundled-elsewhere-${builtIn}-connector`;
      addCatalog(name, builtIn);
      state.bundled[name] = { packageName: name };
      install(name, { organizationId: "org-2", ownerId: "org-2" });
      const provider = answers(!builtIn);
      registerAnswer(name, provider);
      expect(await card(name)).toMatchObject({ connected: builtIn });
      expect(provider.read).not.toHaveBeenCalled();
    }
  });

  it("a bundled connector answers itself after the other installation is archived", async () => {
    const name = "@example-vendor/bundled-archived-elsewhere-connector";
    addCatalog(name, false);
    state.bundled[name] = { packageName: name };
    install(name, { organizationId: "org-2", ownerId: "org-2", status: "archived" });
    registerAnswer(name, answers(true));
    expect(await card(name)).toMatchObject({ connected: true });
  });

  it("a bundled connector with an answer of its own reads the built-in one when its installations are not readable", async () => {
    const name = "@example-vendor/unread-answering-connector";
    addCatalog(name, true);
    state.bundled[name] = { packageName: name };
    state.unreadable.add(name);
    const provider = answers(false);
    registerAnswer(name, provider);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await card(name)).toMatchObject({ connected: true });
    expect(provider.read).not.toHaveBeenCalled();
    // Exactly these words are logged: the package and the error's name.
    expect(warn.mock.calls).toEqual([
      ['[connector-readiness] "%s": %s', name, "its installation could not be read", "Error"],
    ]);
  });

  it("reads the installation once per card", async () => {
    const name = "@example-vendor/read-once-connector";
    addCatalog(name, true);
    state.bundled[name] = { packageName: name };
    vi.mocked(readInstalledExtensionsByPackageName).mockClear();
    await card(name);
    expect(readInstalledExtensionsByPackageName).toHaveBeenCalledTimes(1);
  });

  it("a bundled connector with only its own installation answers itself", async () => {
    const name = "@example-vendor/bundled-row-connector";
    addCatalog(name, false);
    state.bundled[name] = { packageName: name };
    install(name, BUNDLED_ROW);
    registerAnswer(name, answers(true));
    expect(await card(name)).toMatchObject({ connected: true });
  });

  it("the bundled installation reads its built-in answer beside an installation of another organization", async () => {
    const name = "@example-vendor/bundled-beside-elsewhere-connector";
    addCatalog(name, true);
    state.bundled[name] = { packageName: name };
    installBoth(name, BUNDLED_ROW, { organizationId: "org-2", ownerId: "org-2", version: "2.0.0", source: FROM_MARKETPLACE });
    const provider = answers(false);
    registerAnswer(name, provider);
    expect(await card(name)).toMatchObject({ connected: true });
    expect(provider.read).not.toHaveBeenCalled();
  });

  it("the organization's own installation answers beside the bundled one", async () => {
    const name = "@example-vendor/own-beside-bundled-connector";
    addCatalog(name, false);
    state.bundled[name] = { packageName: name };
    installBoth(name, BUNDLED_ROW, { version: "2.0.0", source: FROM_MARKETPLACE });
    registerAnswer(name, answers(true));
    expect(await card(name)).toMatchObject({ connected: true });
  });
});
