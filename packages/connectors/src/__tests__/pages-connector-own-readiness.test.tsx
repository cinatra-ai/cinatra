/**
 * The card on the Connectors page and the answer a connector gives itself. The
 * real page, the real rule and the real capability registry run; the stored
 * installation rows and the connectors are made up.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactElement, ReactNode } from "react";

const state = vi.hoisted(() => ({
  rows: new Map<string, Array<Record<string, unknown>>>(),
  catalog: [] as Array<{ packageId: string; slug: string; displayName: string }>,
  runtimeOnly: [] as string[],
  bundled: {} as Record<string, unknown>,
  unreadable: new Set<string>(),
  whileRead: null as null | (() => void),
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
    const rows = state.rows.get(name) ?? [];
    state.whileRead?.();
    return rows;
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
  closeBundledExtensionIdentity,
  mintLoadedExtensionIdentity,
  promoteBundledExtensionIdentity,
  registerCapabilityProvider,
  resolveCapabilityProviders,
} from "@/lib/extension-capabilities-registry";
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

type Row = Record<string, unknown>;

/** The row the image's copy of a connector gets when the instance starts. */
const IMAGE_ROW: Row = {
  id: "image-row",
  status: "active",
  organizationId: null,
  ownerLevel: "platform",
  ownerId: null,
  isDefault: true,
  version: "1.0.0",
  source: { type: "bundled" },
};
const OTHER_ROW: Row = {
  ...IMAGE_ROW,
  id: "other-row",
  organizationId: "org-1",
  ownerLevel: "organization",
  ownerId: "org-1",
  version: "2.0.0",
  source: { type: "verdaccio" },
};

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
  state.bundled[packageName] = { packageName };
}

beforeEach(() => {
  __resetCapabilityRegistry();
  state.rows.clear();
  state.catalog.length = 0;
  state.runtimeOnly.length = 0;
  state.unreadable.clear();
  state.whileRead = null;
  for (const key of Object.keys(state.bundled)) delete state.bundled[key];
});
afterEach(() => vi.restoreAllMocks());

function recordStart(packageName: string): void {
  promoteBundledExtensionIdentity(
    mintLoadedExtensionIdentity({ packageName, version: "1.0.0", installId: "image-row", digest: "d1" }),
  );
}

let count = 0;
/** A connector whose own answer is the opposite of its built-in one. Its image's copy started in full. */
function connector(builtIn: boolean, rows: Row[], started = true) {
  const name = `@example-vendor/sample-${++count}-connector`;
  state.catalog.length = 0; // one card on the page
  addCatalog(name, builtIn);
  state.rows.set(name, rows.map((row) => ({ ...row, packageName: name })));
  const own = answers(!builtIn);
  registerAnswer(name, own);
  // What the loader records once the copy registered and started without a failure.
  if (started) recordStart(name);
  return { name, own };
}

/** The card reads the built-in answer, whatever it is, and the connector's own one is never asked. */
async function expectBuiltIn(rows: Row[], before: (name: string) => void = () => {}, started = true): Promise<void> {
  for (const builtIn of [true, false]) {
    const { name, own } = connector(builtIn, rows, started);
    before(name);
    expect(await card(name)).toMatchObject({ connected: builtIn });
    expect(own.read).not.toHaveBeenCalled();
  }
}

describe("the card asks the connector's own answer where the image's copy is its only installation (cinatra#4518)", () => {
  it("shows the connector's own answer, for the person who looks", async () => {
    for (const rows of [
      [IMAGE_ROW],
      [{ ...IMAGE_ROW, status: "locked" }],
      [{ ...OTHER_ROW, status: "archived" }, IMAGE_ROW],
    ]) {
      for (const builtIn of [true, false]) {
        const { name, own } = connector(builtIn, rows);
        expect(await card(name)).toMatchObject({ connected: !builtIn });
        expect(own.read.mock.calls).toEqual([[{ userId: "user-1" }]]);
      }
    }
  });

  it("asks the answer that was registered for the package, also after the name on a provider changed", async () => {
    for (const builtIn of [true, false]) {
      const other = `@example-vendor/other-${++count}-connector`;
      const others = answers(builtIn);
      registerAnswer(other, others);
      const { name, own } = connector(builtIn, [IMAGE_ROW]);
      const providers = resolveCapabilityProviders("connector-readiness");
      const providerOf = (impl: unknown) => providers.find((p) => p.impl === impl)!;
      providerOf(others).packageName = name;
      expect(await card(name)).toMatchObject({ connected: !builtIn });
      providerOf(own).packageName = "@example-vendor/renamed-connector";
      expect(await card(name)).toMatchObject({ connected: !builtIn });
      expect(own.read).toHaveBeenCalledTimes(2);
      expect(others.read).not.toHaveBeenCalled();
    }
  });

  it("shows the label of the connector's own answer", async () => {
    const { name } = connector(false, [IMAGE_ROW]);
    registerAnswer(name, answers(true, "2 sites"));
    expect(await card(name)).toMatchObject({ connected: true, connectedLabel: "2 sites" });
  });

  it("reads not connected when the connector's own answer fails or is malformed, and logs no message", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const failing: Array<[unknown, string]> = [
      [{ read: async () => { throw new RangeError("the-secret-value"); } }, "RangeError"],
      [{ read: async () => { throw "the-secret-value"; } }, "string"],
      [{ read: async () => { throw Object.assign(new Error("x"), { name: "the-secret-value" }); } }, "Error"],
      [{ read: async () => { throw Object.assign(new TypeError("x"), { name: "the-secret-value" }); } }, "TypeError"],
      [{ get read() { throw new Error("the-secret-value"); } }, "Error"],
      [{}, "TypeError"],
      [undefined, "TypeError"],
      [{ read: async () => undefined }, "TypeError"],
      [{ read: async () => ({ connected: "yes" }) }, "TypeError"],
      [{ read: async () => ({ connected: true, connectedLabel: 2 }) }, "TypeError"],
    ];
    for (const [impl, name] of failing) {
      const sample = connector(true, [IMAGE_ROW]);
      registerAnswer(sample.name, impl);
      warn.mockClear();
      expect(await card(sample.name)).toMatchObject({ connected: false });
      expect(warn.mock.calls).toEqual([
        ['[connector-readiness] "%s": %s (%s)', sample.name, "its own answer failed, so it reads not connected", name],
      ]);
    }
  });
});

describe("the card keeps the built-in answer in every other case (cinatra#4518)", () => {
  // red-first-pin: beside any second installation
  it("beside any second installation", async () => {
    for (const other of [
      OTHER_ROW,
      { ...OTHER_ROW, status: "locked" },
      { ...OTHER_ROW, status: "a-later-status" },
      { ...OTHER_ROW, isDefault: false },
      { ...OTHER_ROW, organizationId: "org-2", ownerId: "org-2" },
      { ...OTHER_ROW, source: { type: "local" } },
      { ...IMAGE_ROW, id: "second-image-row" },
    ]) {
      await expectBuiltIn([IMAGE_ROW, other]);
      await expectBuiltIn([other, IMAGE_ROW]);
    }
  });

  // red-first-pin: where the image's copy is not an installation in force
  it("where the image's copy is not an installation in force", async () => {
    await expectBuiltIn([]);
    await expectBuiltIn([OTHER_ROW]);
    await expectBuiltIn([{ ...IMAGE_ROW, status: "archived" }]);
    await expectBuiltIn([{ ...IMAGE_ROW, status: "a-later-status" }]);
    await expectBuiltIn([{ ...IMAGE_ROW, source: null }]);
  });

  // red-first-pin: when the image's copy registered its answer but did not start in full, and then the installations are not read
  it("when the image's copy registered its answer but did not start in full, and then the installations are not read", async () => {
    vi.mocked(readInstalledExtensionsByPackageName).mockClear();
    await expectBuiltIn([IMAGE_ROW], () => {}, false);
    expect(readInstalledExtensionsByPackageName).not.toHaveBeenCalled();
  });

  // red-first-pin: while a removed installation can still be registered
  it("while a removed installation can still be registered", async () => {
    // Its row is archived or deleted already; what it registered is not taken down yet.
    for (const rows of [[IMAGE_ROW, { ...OTHER_ROW, status: "archived" }], [IMAGE_ROW]]) {
      await expectBuiltIn(rows, (name) => closeBundledExtensionIdentity(name));
    }
  });

  // red-first-pin: when an installation is put into service while the rows are read
  it("when an installation is put into service while the rows are read", async () => {
    await expectBuiltIn([IMAGE_ROW], (name) => {
      state.whileRead = () => closeBundledExtensionIdentity(name);
    });
  });

  it("when the installations cannot be read, and logs no message", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const names: string[] = [];
    await expectBuiltIn([IMAGE_ROW], (name) => {
      names.push(name);
      state.unreadable.add(name);
    });
    expect(warn.mock.calls).toEqual(
      names.map((name) => [
        '[connector-readiness] "%s": %s (%s)', name, "its installations could not be read, so its own answer is not asked", "Error",
      ]),
    );
  });

  // red-first-pin: without an answer of its own, and then the installations are not read
  it("without an answer of its own, and then the installations are not read", async () => {
    const name = "@example-vendor/silent-connector";
    addCatalog(name, true);
    recordStart(name);
    vi.mocked(readInstalledExtensionsByPackageName).mockClear();
    expect(await card(name)).toMatchObject({ connected: true });
    expect(readInstalledExtensionsByPackageName).not.toHaveBeenCalled();
  });

  // red-first-pin: and a connector installed at run time stays not connected
  it("and a connector installed at run time stays not connected", async () => {
    const name = "@example-vendor/run-time-connector";
    state.runtimeOnly.push(name);
    state.rows.set(name, [{ ...OTHER_ROW, packageName: name }]);
    const own = answers(true);
    registerAnswer(name, own);
    expect(await card(name)).toMatchObject({ connected: false });
    expect(own.read).not.toHaveBeenCalled();
  });
});
