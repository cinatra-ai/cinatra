/**
 * The card on the Connectors page asks a connector for its own readiness answer
 * when the person uses a version of it that is not the default one, or when the
 * image's copy is its only installation and runs, and shows the built-in answer
 * in every other case. The real page, the real pick of the
 * installation and the real registries run; the stored installations and the
 * connectors are made up. Where the connector answers, its answer is the
 * opposite of the built-in one, so the card tells which one was read.
 *
 * The cases that hold before this change too:
 * red-first-pin: the default version keeps the built-in answer
 * red-first-pin: the built-in answer stays for a person who can use the default version too
 * red-first-pin: a copy is not asked when this person can use a default from any source, in either order
 * red-first-pin: a connector without an installation keeps the built-in answer
 * red-first-pin: a version that only another organization uses is not asked
 * red-first-pin: a version that is not loaded keeps the built-in answer, beside a version that is
 * red-first-pin: a version whose registration did not finish keeps the built-in answer
 * red-first-pin: a version that registered no answer keeps the built-in answer
 * red-first-pin: the installations are not read when no version registered an answer
 * red-first-pin: is not asked when it is removed
 * red-first-pin: is not asked when its replacement is not finished
 * red-first-pin: the image's copy is not asked beside any second installation
 * red-first-pin: the image's copy is not asked where it is no installation in force, or not one of this person
 * red-first-pin: the image's copy is not asked when it did not start in full, and then the installations are not read
 * red-first-pin: the image's copy is not asked when it was started for another stored installation
 * red-first-pin: the image's copy is not asked when it is taken down
 * red-first-pin: the image's copy is not asked when a load of an installation is tried
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactElement, ReactNode } from "react";

const state = vi.hoisted(() => ({
  rows: new Map<string, Array<Record<string, unknown>>>(),
  catalog: [] as Array<{ packageId: string; slug: string; displayName: string; builtIn: boolean }>,
  runtimeOnly: [] as string[],
  unreadable: false,
  duringRead: undefined as (() => void) | undefined,
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/connector-readiness.server", () => ({}));
vi.mock("@/lib/auth-session", () => ({
  requireAuthSession: vi.fn(async () => ({
    user: { id: "user-1" },
    session: { activeOrganizationId: "org-1" },
  })),
  getActorContext: vi.fn(async () => ({ principalId: "user-1", organizationId: "org-1", teamIds: [] })),
  isPlatformAdmin: vi.fn(() => false),
}));
vi.mock("@/lib/better-auth-db", () => ({
  readOrgsWithTeamsForUserActiveOnly: vi.fn(async () => []),
  readProjectsForUser: vi.fn(async () => []),
}));
vi.mock("@/lib/generated/extensions.server", () => ({
  STATIC_EXTENSION_MANIFEST: {},
  GENERATED_CONNECTOR_PAIRED_BRANDS: {},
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
    if (state.unreadable) throw new Error("the-secret-value");
    await Promise.resolve();
    state.duringRead?.();
    return state.rows.get(name) ?? [];
  }),
}));
vi.mock("@/lib/connectors-registry.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/connectors-registry.server")>()),
  listConnectorRegistryEntries: vi.fn(() =>
    state.catalog.map(({ builtIn, ...entry }) => ({
      ...entry,
      setupHref: `/connectors/x/${entry.slug}/setup`,
      readinessProbe: async () => ({ connected: builtIn }),
    })),
  ),
}));
vi.mock("@/lib/installed-connectors.server", () => ({
  resolveInstalledCatalogConnectorIds: vi.fn(async (ids: string[]) => new Set(ids)),
  listRuntimeOnlyConnectorCards: vi.fn(async () =>
    state.runtimeOnly.map((packageName) => ({
      packageName,
      vendor: "example-vendor",
      slug: packageName.split("/")[1],
      displayName: packageName,
      logo: null,
      pairedBrand: null,
    })),
  ),
  readRuntimeInstalledCatalogBrand: vi.fn(async () => null),
}));
vi.mock("@/lib/connector-policy", () => ({ isConnectorVisibleToActor: vi.fn(() => true) }));
vi.mock("@/lib/connector-access-config-host", () => ({
  connectorCatalogDefaultVisibility: vi.fn(() => "workspace"),
}));

import { readInstalledExtensionsByPackageName } from "@cinatra-ai/extensions/canonical-store";
import {
  __resetCapabilityRegistry,
  closeBundledExtensionIdentity,
  invalidateProvidersForPackage,
  mintLoadedExtensionIdentity,
  promoteBundledExtensionIdentity,
  registerCapabilityProvider,
  resolveCapabilityProviders,
} from "@/lib/extension-capabilities-registry";
import {
  __resetVersionKeyedServingForTests,
  beginVersionKeyedRegistration,
  clearVersionKeyedServingForPackage,
} from "@/lib/extension-version-keyed-serving";
import { ConnectorsPage } from "../pages";
import { ConnectorsClient } from "../connectors-client";

const NAME = "@example-vendor/example-connector";
const CAPABILITY = "connector-readiness";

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

async function card(): Promise<Card> {
  const tree = await ConnectorsPage({ searchParams: Promise.resolve({}) });
  const client = findClientElement(tree) as ReactElement<{ cards: Card[] }>;
  expect(client.props.cards).toHaveLength(1);
  return client.props.cards[0]!;
}

function catalogConnector(builtIn: boolean): void {
  const slug = NAME.split("/")[1]!;
  state.catalog.push({ packageId: NAME, slug, displayName: slug, builtIn });
}

function installed(...rows: Array<{ org: string; version: string; isDefault: boolean; source?: string }>): void {
  state.rows.set(
    NAME,
    rows.map(({ org, version, isDefault, source = "verdaccio" }) => ({
      id: `${org}-${version}`,
      packageName: NAME,
      status: "active",
      organizationId: org,
      ownerLevel: "organization",
      ownerId: org,
      source: { type: source },
      version,
      isDefault,
    })),
  );
}

/** An answer that is recorded when it is asked. */
const answers = (value: unknown) => ({ read: vi.fn(async () => value) });

function versionRegisters(version: string, impl: unknown, packageName = NAME): void {
  const sink = beginVersionKeyedRegistration(packageName, version);
  sink.retainCapabilityProvider(CAPABILITY, { packageName, impl });
  sink.commit();
}

function versionAnswers(version: string, value: unknown) {
  const impl = answers(value);
  versionRegisters(version, impl);
  return impl;
}

type Row = Record<string, unknown>;

/** The stored row of the image's copy. */
const IMAGE_ROW: Row = {
  id: "image-row",
  packageName: NAME,
  status: "active",
  organizationId: null,
  ownerLevel: "platform",
  ownerId: null,
  source: { type: "bundled" },
  version: "1.0.0",
  isDefault: true,
};

/** What the loader records once the image's copy registered and started without a failure. */
function imageCopyStarted(installId = "image-row"): void {
  promoteBundledExtensionIdentity(
    mintLoadedExtensionIdentity({ packageName: NAME, version: "1.0.0", installId, digest: "d1" }),
  );
}

/** The image's copy registers this, and it is the only installation. */
function imageCopyRegisters(impl: unknown): void {
  state.rows.set(NAME, [IMAGE_ROW]);
  registerCapabilityProvider(CAPABILITY, { packageName: NAME, impl });
  imageCopyStarted();
}

function imageCopyAnswers(value: unknown) {
  const impl = answers(value);
  imageCopyRegisters(impl);
  return impl;
}

/** What is registered under the package name alone, by no copy that is known. No case may ask it. */
let byName: ReturnType<typeof answers>;
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  __resetCapabilityRegistry();
  __resetVersionKeyedServingForTests();
  state.rows.clear();
  state.catalog.length = 0;
  state.runtimeOnly.length = 0;
  state.unreadable = false;
  state.duringRead = undefined;
  vi.mocked(readInstalledExtensionsByPackageName).mockClear();
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  byName = answers({ connected: true, connectedLabel: "by name" });
  registerCapabilityProvider(CAPABILITY, { packageName: NAME, impl: byName });
});
afterEach(() => {
  expect(byName.read).not.toHaveBeenCalled();
  warn.mockRestore();
});

describe("a version that is not the default one answers itself", () => {
  it("shows the answer of the version this person uses, with its label", async () => {
    catalogConnector(false);
    installed({ org: "org-2", version: "1.0.0", isDefault: true }, { org: "org-1", version: "2.0.0", isDefault: false });
    const other = versionAnswers("3.0.0", { connected: false });
    const own = versionAnswers("2.0.0", { connected: true, connectedLabel: "2" });
    expect(await card()).toMatchObject({ connected: true, connectedLabel: "2" });
    expect(own.read.mock.calls).toEqual([[{ userId: "user-1" }]]);
    expect(other.read).not.toHaveBeenCalled();
  });

  it("shows a label only when it is a whole number of at most six digits, as the count of the built-in answers", async () => {
    catalogConnector(false);
    installed({ org: "org-1", version: "2.0.0", isDefault: false });
    const own = versionAnswers("2.0.0", undefined);
    for (const label of ["1", "20", "999999"]) {
      own.read.mockResolvedValue({ connected: true, connectedLabel: label });
      expect(await card(), label).toMatchObject({ connected: true, connectedLabel: label });
    }
    const others = ["2 calendars", "Ready", "", " 2", "2\n", "-2", "+2", "2.5", "2,000", "0", "02", "1e3", "0x2", "\u0662", "NaN", "Infinity", "1000000", "9".repeat(10_000)];
    for (const label of others) {
      own.read.mockResolvedValue({ connected: true, connectedLabel: label });
      const shown = await card();
      expect(shown, JSON.stringify(label.slice(0, 20))).toMatchObject({ connected: true });
      expect(shown.connectedLabel, JSON.stringify(label.slice(0, 20))).toBeUndefined();
    }
    expect(warn).not.toHaveBeenCalled();
  });

  it("shows it beside a default from any source that this person cannot use, in either order", async () => {
    catalogConnector(false);
    versionAnswers("2.0.0", { connected: true });
    const copy = { org: "org-1", version: "2.0.0", isDefault: false };
    for (const source of ["bundled", "git", "local", "verdaccio"]) {
      const other = { org: "org-2", version: "1.0.0", isDefault: true, source };
      for (const rows of [[other, copy], [copy, other]]) {
        installed(...rows);
        expect(await card(), JSON.stringify(rows)).toMatchObject({ connected: true });
      }
    }
  });

  it("shows it over a built-in answer that says connected", async () => {
    catalogConnector(true);
    installed({ org: "org-1", version: "2.0.0", isDefault: false });
    versionAnswers("2.0.0", { connected: false });
    expect(await card()).toMatchObject({ connected: false });
    expect(warn).not.toHaveBeenCalled();
  });

  it("shows it on the card of a connector that is not in the catalog", async () => {
    state.runtimeOnly.push(NAME);
    installed({ org: "org-1", version: "2.0.0", isDefault: false });
    versionAnswers("2.0.0", { connected: true, connectedLabel: "2" });
    expect(await card()).toMatchObject({ connected: true, connectedLabel: "2" });
  });

  it("reads not connected when the answer fails, and logs the package only", async () => {
    catalogConnector(true);
    installed({ org: "org-1", version: "2.0.0", isDefault: false });
    versionAnswers("2.0.0", {}).read.mockRejectedValue(new Error("the-secret-value"));
    expect(await card()).toMatchObject({ connected: false });
    expect(warn.mock.calls).toEqual([
      ['[connector-readiness] "%s": its own answer failed, so it reads not connected', NAME],
    ]);
  });

  it("reads each field of the answer once", async () => {
    catalogConnector(false);
    installed({ org: "org-1", version: "2.0.0", isDefault: false });
    let reads = 0;
    let labelReads = 0;
    versionAnswers("2.0.0", {
      get connected() {
        reads += 1;
        return reads === 1;
      },
      get connectedLabel() {
        labelReads += 1;
        return labelReads === 1 ? "2" : 2;
      },
    });
    expect(await card()).toMatchObject({ connected: true, connectedLabel: "2" });
    expect({ reads, labelReads }).toEqual({ reads: 1, labelReads: 1 });
  });

  it("reads what is registered once, when it is registered", async () => {
    catalogConnector(false);
    installed({ org: "org-1", version: "2.0.0", isDefault: false });
    let reads = 0;
    versionRegisters("2.0.0", {
      get read() {
        reads += 1;
        return async () => ({ connected: true });
      },
    });
    expect(reads).toBe(1);
    expect(await card()).toMatchObject({ connected: true });
    expect(reads).toBe(1);
  });

  it("reads not connected when the answer is malformed", async () => {
    catalogConnector(true);
    installed({ org: "org-1", version: "2.0.0", isDefault: false });
    const own = versionAnswers("2.0.0", undefined);
    for (const value of [undefined, null, "yes", {}, { connected: "yes" }, { connected: true, connectedLabel: 2 }]) {
      own.read.mockResolvedValue(value);
      expect(await card(), JSON.stringify(value)).toMatchObject({ connected: false });
    }
  });
});

describe("what a version registered", () => {
  it.each(["in the catalog", "not in the catalog"])(
    "reads not connected when it has no usable form, and logs the package only, for a connector %s",
    async (place) => {
      if (place === "in the catalog") catalogConnector(true);
      else state.runtimeOnly.push(NAME);
      installed({ org: "org-1", version: "2.0.0", isDefault: false });
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const fails = () => {
        throw new Error("the-secret-value");
      };
      const forms = [undefined, null, {}, { read: "yes" }, { then: fails, read: async () => ({ connected: true }) }, { get read() { return fails(); } }];
      for (const impl of forms) {
        versionRegisters("2.0.0", impl);
        expect(await card()).toMatchObject({ connected: false });
      }
      const line = ['[connector-readiness] "%s": its own answer failed, so it reads not connected', NAME];
      expect(warn.mock.calls).toEqual(forms.map(() => line));
      expect(error).not.toHaveBeenCalled();
      error.mockRestore();
    },
  );
});

describe("a version that changes while the installations are read", () => {
  it("answers with what is registered after the read when it is replaced", async () => {
    catalogConnector(false);
    installed({ org: "org-1", version: "2.0.0", isDefault: false });
    const before = versionAnswers("2.0.0", { connected: false });
    state.duringRead = () => void versionAnswers("2.0.0", { connected: true, connectedLabel: "3" });
    expect(await card()).toMatchObject({ connected: true, connectedLabel: "3" });
    expect(before.read).not.toHaveBeenCalled();
  });

  it.each([
    ["it is removed", () => void clearVersionKeyedServingForPackage(NAME)],
    ["its replacement is not finished", () => void beginVersionKeyedRegistration(NAME, "2.0.0")],
  ])("is not asked when %s", async (_what, change) => {
    catalogConnector(true);
    installed({ org: "org-1", version: "2.0.0", isDefault: false });
    const before = versionAnswers("2.0.0", { connected: false });
    state.duringRead = change;
    expect(await card()).toMatchObject({ connected: true });
    expect(before.read).not.toHaveBeenCalled();
  });
});

/** Answers the errors that nobody handled while `work` ran and shortly after it. */
async function unhandledDuring(work: (pending: Promise<unknown>, fail: () => void) => Promise<void>) {
  const unhandled: unknown[] = [];
  const note = (reason: unknown) => void unhandled.push(reason);
  process.on("unhandledRejection", note);
  try {
    let fail: () => void = () => undefined;
    const pending = new Promise((_resolve, reject) => {
      fail = () => reject(new Error("the-secret-value"));
    });
    await work(pending, fail);
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    process.off("unhandledRejection", note);
  }
  return unhandled;
}

describe("a promise that comes in place of a value", () => {
  const read = async () => ({ connected: true });
  /** Where the promise comes from. */
  type Way = [string, (promise: Promise<unknown>) => unknown];
  const throwingConstructor = (promise: Promise<unknown>) =>
    Object.defineProperty(promise, "constructor", { get() { throw new Error("the-secret-value"); }, configurable: true });
  const REGISTERED: Way[] = [
    ["registered", (promise) => promise],
    ["registered with a function of its own", (promise) => Object.assign(promise, { read })],
    ["registered with a function of its own, without its `then`", (promise) => Object.assign(promise, { read, then: undefined })],
    ["as the function", (promise) => ({ read: promise })],
    ["registered with a `constructor` that throws", (promise) => throwingConstructor(promise)],
    ["thrown by the getter of the function", (promise) => ({ get read() { throw promise; } })],
    ["thrown by the getter of `then`", (promise) => ({ read, get then() { throw promise; } })],
  ];
  const ANSWERED: Way[] = [
    ["thrown by the call", (promise) => ({ read: () => { throw promise; } })],
    ["thrown by an async function", (promise) => ({ read: async () => { throw promise; } })],
    ["thrown by the `then` of the answer", (promise) => ({ read: () => ({ get then() { throw promise; } }) })],
    ...["throws", "returns"].map((way): Way => [`as what the \`then\` of an answer ${way} after it answered`, (promise) => {
      // Core never calls this `then`, so it never gets this promise.
      promise.catch(() => undefined);
      const then = (answer: (value: unknown) => void) => {
        answer({ connected: true });
        const late = Promise.reject(new Error("the-secret-value"));
        if (way === "throws") throw late;
        return late;
      };
      return { read: () => ({ then }) };
    }]),
    ["as the answer, without its `then`", (promise) => ({ read: async () => Object.assign(promise, { connected: true, then: undefined }) })],
    ["as whether it is connected", (promise) => ({ read: async () => ({ connected: promise }) })],
    ["thrown by the getter of whether it is connected", (promise) => ({ read: async () => ({ get connected() { throw promise; } }) })],
    ["as the label, with a `constructor` that throws", (promise) => ({ read: async () => ({ connected: true, connectedLabel: throwingConstructor(promise) }) })],
    ["as the label", (promise) => ({ read: async () => ({ connected: true, connectedLabel: promise }) })],
    ["as whether it is connected, in an answer with a `then`", (promise) => ({ read: () => ({ then: true, connected: promise }) })],
    ["as the label, in an answer with a `then`", (promise) => ({ read: async () => ({ then: true, connected: true, connectedLabel: promise }) })],
    ["thrown by the getter of the label", (promise) => ({ read: async () => ({ connected: true, get connectedLabel() { throw promise; } }) })],
    ["as what another promise fails with", (promise) => ({ read: async () => ({ connected: Promise.reject(promise) }) })],
    ["as a promise that fails with itself", (promise) => {
      const own: Promise<unknown> = new Promise((_resolve, reject) => void promise.catch(() => reject(own)));
      return { read: async () => ({ connected: own }) };
    }],
  ];

  /** A promise of an answer that counts what is read of the promise itself. */
  function countingAnswer(closed: boolean) {
    const reads: string[] = [];
    class Own extends Promise<unknown> {}
    const promise = new Own((resolve) => resolve({ connected: true, connectedLabel: "2" }));
    for (const name of ["constructor", "then"]) {
      Object.defineProperty(promise, name, { configurable: !closed, get() { reads.push(name); return Reflect.get(Own.prototype, name); } });
    }
    return { reads, impl: { read: () => promise } };
  }

  it.each([
    ["a version", (impl: unknown) => {
      installed({ org: "org-1", version: "2.0.0", isDefault: false });
      versionRegisters("2.0.0", impl);
    }],
    ["the image's copy", (impl: unknown) => imageCopyRegisters(impl)],
  ])("is waited for without a read of it, as the answer of %s, or not at all", async (_road, registers) => {
    const open = countingAnswer(false);
    const closed = countingAnswer(true);
    catalogConnector(false);
    registers(open.impl);
    expect(await card()).toMatchObject({ connected: true, connectedLabel: "2" });
    registers(closed.impl);
    expect(await card()).toMatchObject({ connected: false });
    expect(warn).toHaveBeenCalledTimes(1);
    expect({ open: open.reads, closed: closed.reads }).toEqual({ open: [], closed: [] });
  });

  it.each(REGISTERED)("may fail before the page is opened: %s", async (_way, impl) => {
    catalogConnector(true);
    installed({ org: "org-1", version: "2.0.0", isDefault: false });
    const unhandled = await unhandledDuring(async (pending, fail) => {
      versionRegisters("2.0.0", impl(pending));
      fail();
    });
    expect(unhandled).toEqual([]);
    expect(await card()).toMatchObject({ connected: false });
  });

  it.each(REGISTERED)("may fail before the page is opened, registered by the image's copy: %s", async (_way, impl) => {
    catalogConnector(true);
    const unhandled = await unhandledDuring(async (pending, fail) => {
      imageCopyRegisters(impl(pending));
      fail();
    });
    expect(unhandled).toEqual([]);
    expect(await card()).toMatchObject({ connected: false });
  });

  it.each([...REGISTERED, ...ANSWERED])("reads not connected and may fail later, from the image's copy: %s", async (_way, impl) => {
    catalogConnector(true);
    const unhandled = await unhandledDuring(async (pending, fail) => {
      imageCopyRegisters(impl(pending));
      expect(await card()).toMatchObject({ connected: false });
      fail();
    });
    expect(unhandled).toEqual([]);
  });

  it.each([...REGISTERED, ...ANSWERED])("reads not connected and may fail later: %s", async (_way, impl) => {
    catalogConnector(true);
    installed({ org: "org-1", version: "2.0.0", isDefault: false });
    const unhandled = await unhandledDuring(async (pending, fail) => {
      versionRegisters("2.0.0", impl(pending));
      expect(await card()).toMatchObject({ connected: false });
      fail();
    });
    expect(unhandled).toEqual([]);
  });
});

describe("the image's copy, where it is the only installation and runs (cinatra#4518)", () => {
  it("shows its answer, for the person who looks", async () => {
    const archived = { ...IMAGE_ROW, id: "other-row", status: "archived", source: { type: "verdaccio" } };
    for (const rows of [[IMAGE_ROW], [{ ...IMAGE_ROW, status: "locked" }], [archived, IMAGE_ROW], [IMAGE_ROW, archived]]) {
      for (const builtIn of [true, false]) {
        state.catalog.length = 0;
        catalogConnector(builtIn);
        const own = imageCopyAnswers({ connected: !builtIn });
        state.rows.set(NAME, rows);
        expect(await card(), JSON.stringify(rows)).toMatchObject({ connected: !builtIn });
        expect(own.read.mock.calls).toEqual([[{ userId: "user-1" }]]);
      }
    }
  });

  it("shows a label only when it is a whole number of at most six digits", async () => {
    catalogConnector(false);
    const own = imageCopyAnswers(undefined);
    for (const label of ["1", "42", "999999"]) {
      own.read.mockResolvedValue({ connected: true, connectedLabel: label });
      expect(await card()).toMatchObject({ connected: true, connectedLabel: label });
    }
    for (const label of ["", "0", "-1", "1.5", "1000000", " 1", "1\n", "2 sites", "<b>1</b>", "\u0661", "x".repeat(100_000)]) {
      own.read.mockResolvedValue({ connected: true, connectedLabel: label });
      const shown = await card();
      expect(shown, label.slice(0, 20)).toMatchObject({ connected: true });
      expect(shown.connectedLabel, label.slice(0, 20)).toBeUndefined();
    }
  });

  it.each<[string, (provider: { packageName: string; impl: unknown }, impl: Record<string, unknown>, other: unknown) => void]>([
    ["the name on what it registered", (provider) => void (provider.packageName = "@example-vendor/other-connector")],
    ["the object it registered", (provider, _impl, other) => void (provider.impl = other)],
    ["the function on that object", (_provider, impl, other) => void (impl.read = (other as { read: unknown }).read)],
    ["the function on that object, by removing it", (_provider, impl) => void delete impl.read],
    ["a `then` on that object", (_provider, impl) => void (impl.then = () => undefined)],
    ["the name on what another connector registered", () => {
      const other = { packageName: "@example-vendor/other-connector", impl: answers({ connected: false }) };
      registerCapabilityProvider(CAPABILITY, other);
      other.packageName = NAME;
    }],
  ])("keeps the answer it registered when this is changed afterwards: %s", async (_what, change) => {
    catalogConnector(false);
    state.rows.set(NAME, [IMAGE_ROW]);
    const own = answers({ connected: true, connectedLabel: "4" });
    const { read } = own;
    const other = answers({ connected: false });
    const provider = { packageName: NAME, impl: own as unknown };
    registerCapabilityProvider(CAPABILITY, provider);
    imageCopyStarted();
    change(provider, own, other);
    expect(await card()).toMatchObject({ connected: true, connectedLabel: "4" });
    expect(read).toHaveBeenCalledTimes(1);
    expect(other.read).not.toHaveBeenCalled();
    expect(resolveCapabilityProviders(CAPABILITY)).toEqual([]);
  });

  it("is read once: its function when it is registered, each field of its answer when it is asked", async () => {
    catalogConnector(false);
    const reads = { read: 0, connected: 0, connectedLabel: 0 };
    imageCopyRegisters({
      get read() {
        reads.read += 1;
        return async () => ({
          get connected() {
            reads.connected += 1;
            return reads.connected === 1;
          },
          get connectedLabel() {
            reads.connectedLabel += 1;
            return reads.connectedLabel === 1 ? "2" : "any text";
          },
        });
      },
    });
    expect(reads).toEqual({ read: 1, connected: 0, connectedLabel: 0 });
    expect(await card()).toMatchObject({ connected: true, connectedLabel: "2" });
    expect(reads).toEqual({ read: 1, connected: 1, connectedLabel: 1 });
  });

  it("reads not connected when its answer fails or is malformed, and logs the package only", async () => {
    catalogConnector(true);
    const fails = () => {
      throw new Error("the-secret-value");
    };
    const connected = async () => ({ connected: true });
    const forms: unknown[] = [
      undefined, null, "yes", {}, { read: "yes" }, { then: fails, read: connected }, { then: true, read: connected },
      { get read() { return fails(); } },
      { read: fails },
      { read: async () => fails() },
      ...[undefined, null, "yes", {}, { connected: "yes" }, { connected: 1 }, { connected: true, connectedLabel: 2 },
        { connected: true, connectedLabel: null }, { connected: true, connectedLabel: { toString: () => "2" } },
        { get connected() { return fails(); } }, { connected: true, get connectedLabel() { return fails(); } },
      ].map((value) => ({ read: async () => value })),
    ];
    for (const [index, impl] of forms.entries()) {
      imageCopyRegisters(impl);
      expect(await card(), `form ${index}`).toMatchObject({ connected: false });
    }
    const line = ['[connector-readiness] "%s": its own answer failed, so it reads not connected', NAME];
    expect(warn.mock.calls).toEqual(forms.map(() => line));
  });

  it("answers with what it has registered after the installations were read", async () => {
    catalogConnector(false);
    const before = imageCopyAnswers({ connected: false });
    state.duringRead = () => void imageCopyAnswers({ connected: true, connectedLabel: "3" });
    expect(await card()).toMatchObject({ connected: true, connectedLabel: "3" });
    expect(before.read).not.toHaveBeenCalled();
  });

  it.each([
    ["it is taken down", () => invalidateProvidersForPackage(NAME)],
    ["a load of an installation is tried", () => closeBundledExtensionIdentity(NAME)],
  ])("the image's copy is not asked when %s", async (_what, change) => {
    catalogConnector(true);
    const own = imageCopyAnswers({ connected: false });
    state.duringRead = change;
    expect(await card()).toMatchObject({ connected: true });
    state.duringRead = undefined;
    // Its row may be the only one again; what runs is not known any more.
    expect(await card()).toMatchObject({ connected: true });
    expect(own.read).not.toHaveBeenCalled();
  });

  it("the image's copy is not asked beside any second installation", async () => {
    catalogConnector(true);
    const own = imageCopyAnswers({ connected: false });
    const other = { ...IMAGE_ROW, id: "other-row", organizationId: "org-1", ownerLevel: "organization", ownerId: "org-1", version: "2.0.0", source: { type: "verdaccio" } };
    for (const second of [
      other,
      { ...other, status: "locked" },
      { ...other, status: "a-later-status" },
      { ...other, isDefault: false },
      { ...other, organizationId: "org-2", ownerId: "org-2" },
      { ...other, source: { type: "local" } },
      { ...other, source: { type: "git" } },
      { ...IMAGE_ROW, id: "second-image-row" },
    ]) {
      for (const rows of [[IMAGE_ROW, second], [second, IMAGE_ROW]]) {
        state.rows.set(NAME, rows);
        expect(await card(), JSON.stringify(rows)).toMatchObject({ connected: true });
      }
    }
    expect(own.read).not.toHaveBeenCalled();
  });

  it("the image's copy is not asked where it is no installation in force, or not one of this person", async () => {
    catalogConnector(true);
    const own = imageCopyAnswers({ connected: false });
    for (const rows of [
      [],
      [{ ...IMAGE_ROW, status: "archived" }],
      [{ ...IMAGE_ROW, status: "a-later-status" }],
      [{ ...IMAGE_ROW, source: null }],
      [{ ...IMAGE_ROW, source: { type: "verdaccio" } }],
      [{ ...IMAGE_ROW, isDefault: false }],
      [{ ...IMAGE_ROW, organizationId: "org-2", ownerLevel: "organization", ownerId: "org-2" }],
    ]) {
      state.rows.set(NAME, rows);
      expect(await card(), JSON.stringify(rows)).toMatchObject({ connected: true });
    }
    expect(own.read).not.toHaveBeenCalled();
  });

  it("the image's copy is not asked when it did not start in full, and then the installations are not read", async () => {
    catalogConnector(true);
    state.rows.set(NAME, [IMAGE_ROW]);
    expect(await card()).toMatchObject({ connected: true });
    expect(readInstalledExtensionsByPackageName).not.toHaveBeenCalled();
  });

  it("the image's copy is not asked when it was started for another stored installation", async () => {
    catalogConnector(true);
    state.rows.set(NAME, [IMAGE_ROW]);
    imageCopyStarted("an-earlier-row");
    expect(await card()).toMatchObject({ connected: true });
  });

  it("keeps the built-in answer when its installations cannot be read, and the log names the package only", async () => {
    catalogConnector(true);
    const own = imageCopyAnswers({ connected: false });
    state.unreadable = true;
    expect(await card()).toMatchObject({ connected: true });
    expect(own.read).not.toHaveBeenCalled();
    expect(warn.mock.calls).toEqual([
      ['[connector-readiness] "%s": its installations could not be read, so its own answer is not asked', NAME],
    ]);
  });
});

describe("in every other case the built-in answer is shown", () => {
  it("the default version keeps the built-in answer", async () => {
    catalogConnector(false);
    installed({ org: "org-1", version: "2.0.0", isDefault: true });
    const own = versionAnswers("2.0.0", { connected: true });
    expect(await card()).toMatchObject({ connected: false });
    expect(own.read).not.toHaveBeenCalled();
  });

  it("the built-in answer stays for a person who can use the default version too", async () => {
    catalogConnector(false);
    installed({ org: "org-1", version: "2.0.0", isDefault: false }, { org: "org-1", version: "1.0.0", isDefault: true });
    const own = versionAnswers("2.0.0", { connected: true });
    expect(await card()).toMatchObject({ connected: false });
    expect(own.read).not.toHaveBeenCalled();
  });

  it("a copy is not asked when this person can use a default from any source, in either order", async () => {
    catalogConnector(true);
    const own = versionAnswers("2.0.0", { connected: false });
    const copy = { org: "org-1", version: "2.0.0", isDefault: false };
    for (const source of ["bundled", "git", "local", "verdaccio"]) {
      const usable = { org: "org-1", version: "1.0.0", isDefault: true, source };
      for (const rows of [[usable, copy], [copy, usable], [{ ...copy, source }, usable, { ...usable, source: "verdaccio" }]]) {
        installed(...rows);
        expect(await card(), JSON.stringify(rows)).toMatchObject({ connected: true });
      }
    }
    expect(own.read).not.toHaveBeenCalled();
  });

  it("a connector without an installation keeps the built-in answer", async () => {
    catalogConnector(true);
    const own = versionAnswers("2.0.0", { connected: false });
    expect(await card()).toMatchObject({ connected: true });
    expect(own.read).not.toHaveBeenCalled();
  });

  it("a version that only another organization uses is not asked", async () => {
    catalogConnector(true);
    installed({ org: "org-2", version: "2.0.0", isDefault: false });
    const own = versionAnswers("2.0.0", { connected: false });
    expect(await card()).toMatchObject({ connected: true });
    expect(own.read).not.toHaveBeenCalled();
  });

  it("a version that is not loaded keeps the built-in answer, beside a version that is", async () => {
    catalogConnector(true);
    installed({ org: "org-1", version: "2.0.0", isDefault: false });
    const other = versionAnswers("3.0.0", { connected: false });
    const otherPackage = answers({ connected: false });
    versionRegisters("2.0.0", otherPackage, `${NAME}-two`);
    expect(await card()).toMatchObject({ connected: true });
    expect(other.read).not.toHaveBeenCalled();
    expect(otherPackage.read).not.toHaveBeenCalled();
  });

  it("a version whose registration did not finish keeps the built-in answer", async () => {
    catalogConnector(true);
    installed({ org: "org-1", version: "2.0.0", isDefault: false });
    versionAnswers("3.0.0", { connected: false });
    const own = answers({ connected: false });
    beginVersionKeyedRegistration(NAME, "2.0.0").retainCapabilityProvider(CAPABILITY, { packageName: NAME, impl: own });
    expect(await card()).toMatchObject({ connected: true });
    expect(own.read).not.toHaveBeenCalled();
  });

  it("a version that registered no answer keeps the built-in answer", async () => {
    catalogConnector(true);
    installed({ org: "org-1", version: "2.0.0", isDefault: false });
    versionAnswers("3.0.0", { connected: false });
    beginVersionKeyedRegistration(NAME, "2.0.0").commit();
    expect(await card()).toMatchObject({ connected: true });
  });

  it("installations that cannot be read keep the built-in answer, and the log names the package only", async () => {
    catalogConnector(true);
    state.unreadable = true;
    const own = versionAnswers("2.0.0", { connected: false });
    expect(await card()).toMatchObject({ connected: true });
    expect(own.read).not.toHaveBeenCalled();
    expect(warn.mock.calls).toEqual([
      ['[connector-readiness] "%s": its installations could not be read, so its own answer is not asked', NAME],
    ]);
  });

  it("the installations are not read when no version registered an answer", async () => {
    catalogConnector(true);
    installed({ org: "org-1", version: "2.0.0", isDefault: false });
    beginVersionKeyedRegistration(NAME, "2.0.0").commit();
    expect(await card()).toMatchObject({ connected: true });
    expect(readInstalledExtensionsByPackageName).not.toHaveBeenCalled();
  });
});
