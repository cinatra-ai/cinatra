// A connector that core has never heard of: the build answers for it, and core has
// no readiness probe for it (cinatra#5317). Real catalog, real reading, real start
// check; the stored rows and connections are made up.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Saved = { connectionId: string; scope?: "app" | "user"; userId?: string };
const stored = vi.hoisted(() => ({
  records: undefined as Record<string, unknown> | undefined,
  recordsDown: false,
  /** `undefined`: no install record. */
  installedKeys: undefined as unknown,
  /** The install record holds no declaration at all. */
  installedNull: false,
  /** What else the install record states. */
  installedMore: {} as object,
  installDown: false,
  rows: [] as unknown[],
}));
vi.mock("@/lib/connection-use-gate", () => ({
  readStoredConnectionRecords: async () => {
    if (stored.recordsDown) throw new Error("store down");
    return stored.records;
  },
  hasRequiredConnectorConnectionForUse: async () => false,
}));
vi.mock("@/lib/static-bundle-lifecycle", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  readInstalledConnector: async () => {
    if (stored.installDown) throw new Error("store down");
    if (stored.installedNull) return [{ connectionDeclaration: null }];
    return stored.installedKeys === undefined ? [] : [{ connectionDeclaration: { connectionKeys: stored.installedKeys, ...stored.installedMore } }];
  },
}));
vi.mock("@cinatra-ai/extensions/canonical-store", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  readInstalledExtensionsByPackageName: async () => stored.rows,
}));
vi.mock("@/lib/authz/audit", () => ({ logAuditEvent: async () => undefined }));
vi.mock("@/lib/connector-access-resolver", () => ({
  resolveConnectorCanonicalAccessSync: () => ({ status: "found", access: { resourceId: "r", owner: { ownerLevel: "workspace", ownerId: null, organizationId: null }, policy: null, coOwnerUserIds: [], installedByUserId: null, accessDeclaration: { formatVersion: 1, mode: "default", scope: "workspace", source: "declared" } } }),
}));

import { ConnectorNotConfiguredError, runConnectorPreflight } from "@/lib/agent-run-enqueue";
import { evaluateAgentRunReadiness } from "@/lib/agent-run-readiness";
import { resolveConfigurationNeedsForAgents } from "@/lib/configuration-needs.server";
import { registerConnectorReadinessProbe, resolveConnectorBadgeState } from "@/lib/connectors-registry.server";
import { GENERATED_CONNECTOR_CONNECTION_DECLARATIONS as built, STATIC_EXTENSION_MANIFEST as image } from "@/lib/generated/extensions.server";

const PKG = "@one/mail";
const host = globalThis as Record<symbol, unknown>;
const key = Symbol.for("cinatra.built-in-connector-descriptors");
const published = host[key] as unknown[] | undefined;
const descriptor = (packageId: string) => ({ packageId, slug: packageId.split("/")[1], displayName: "Mail", setupSubroute: "setup", mcpPrimitivePrefixes: [] });

beforeEach(() => {
  Object.assign(stored, { records: undefined, recordsDown: false, installedKeys: ["mail"], installedMore: {}, installedNull: false, installDown: false, rows: [] });
  host[key] = [
    ...(published ?? []),
    descriptor(PKG),
    descriptor("@one/checked"),
  ];
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  host[key] = published;
  delete built[PKG];
  delete (image as Record<string, unknown>)[PKG];
  vi.restoreAllMocks();
});

const dependency = { packageName: PKG, kind: "connector" as const, edgeType: "runtime" as const, requirement: "required" as const, versionConstraint: { kind: "semver-range" as const, range: "*" } };

/** What the person meets: the state, what the agent asks for, and whether its start is refused. */
async function met(userId: string | null = "ada") {
  const state = await resolveConnectorBadgeState(PKG, { userId });
  const byAgent = await resolveConfigurationNeedsForAgents([{ kind: "agent", packageName: "@one/agent", dependencies: [dependency] }], { userId });
  const summary = byAgent["@one/agent"] ?? { needs: [], hasConnectors: true, allConfigured: true };
  return {
    connected: state.connected,
    asksFor: summary.needs.map((need) => need.packageName),
    refused: evaluateAgentRunReadiness({ agentIdentifier: "@one/agent", summary }) !== null,
  };
}
const CONNECTED = { connected: true, asksFor: [], refused: false };
const MISSING = { connected: false, asksFor: [PKG], refused: true };
const UNDECIDED = { connected: false, asksFor: [], refused: false };

const mine: Saved = { connectionId: "a", scope: "user", userId: "ada" };
const app: Saved = { connectionId: "b", scope: "app" };
const others: Saved = { connectionId: "c", scope: "user", userId: "ben" };

describe("a connector that states the key it saves its connection under", () => {
  it.each([
    ["the person saved one", { mail: [mine] }, CONNECTED],
    ["one is saved for the whole app", { mail: [app] }, CONNECTED],
    ["the person's stands beside another person's", { mail: [others, mine] }, CONNECTED],
    ["nothing was ever saved", undefined, MISSING],
    ["the last one was taken away", { mail: [] }, MISSING],
    ["only a connection of another key is saved", { letters: [mine, app] }, MISSING],
    ["only another person saved one, which may be shared", { mail: [others] }, UNDECIDED],
    ["the saved ones are no list", { mail: { connectionId: "a" } }, UNDECIDED],
  ])("%s", async (_name, records, expected) => {
    stored.records = records;
    expect(await met()).toEqual(expected);
  });

  it("does not take another person's connection for that of nobody", async () => {
    stored.records = { mail: [{ connectionId: "d", scope: "user" }] };
    expect(await met(null)).toEqual(UNDECIDED);
  });

  it("reads every key that it states", async () => {
    stored.installedKeys = ["mail", "letters"];
    stored.records = { letters: [mine] };
    expect(await met()).toEqual(CONNECTED);
  });

  it.each(["recordsDown", "installDown"] as const)("asks for nothing and refuses nothing when it cannot be read: %s", async (down) => {
    stored[down] = true;
    expect(await met()).toEqual(UNDECIDED);
  });
});

describe("where the key is stated", () => {
  it("in the manifest of the build when there is no install record", async () => {
    stored.installedKeys = undefined;
    built[PKG] = { connectionKeys: ["mail"] };
    expect(await met()).toEqual(MISSING);
    stored.records = { mail: [mine] };
    expect(await met()).toEqual(CONNECTED);
  });

  it("in the manifest of the build when the install record holds nothing", async () => {
    stored.installedNull = true;
    built[PKG] = { connectionKeys: ["mail"] };
    expect(await met()).toEqual(MISSING);
    stored.records = { mail: [mine] };
    expect(await met()).toEqual(CONNECTED);
  });

  it("not known when the install record holds nothing and the image has no such connector", async () => {
    stored.installedNull = true;
    stored.records = { mail: [mine] };
    expect(await met()).toEqual(UNDECIDED);
  });

  it("in the install record, also against the manifest of the build", async () => {
    built[PKG] = { connectionKeys: ["mail"] };
    stored.installedKeys = [];
    expect(await met()).toEqual(UNDECIDED);
  });

  it("nowhere: nothing says whether it is connected", async () => {
    stored.installedKeys = undefined;
    stored.records = { mail: [mine] };
    expect(await met()).toEqual(UNDECIDED);
  });
});

describe("the start of a run that requires it", () => {
  const actor = { principalType: "HumanUser", principalId: "ada", organizationId: "o", orgRole: "member", platformRole: "member", authSource: "ui", policyVersion: "1" } as never;
  const row = { id: "i", status: "active", organizationId: null, ownerId: null, ownerLevel: "platform", isDefault: true };
  const start = (name = PKG, more: object = {}) => runConnectorPreflight({ [name]: "*" }, { ...(actor as object), ...more } as never, "use");

  it("needs no saved connection when it states no key and is installed", async () => {
    stored.installedKeys = [];
    stored.rows = [row];
    await expect(start()).resolves.toEqual({ skippedOptional: [] });
  });

  it.each([
    ["it states a key and nothing usable is saved", ["mail"], [row]],
    ["it states no key and is archived", [], [{ ...row, status: "archived" }]],
    ["it states no key and is installed nowhere", [], []],
  ])("is refused when %s", async (_name, installedKeys, rows) => {
    stored.installedKeys = installedKeys;
    stored.rows = rows;
    await expect(start()).rejects.toBeInstanceOf(ConnectorNotConfiguredError);
  });

  it("needs no saved connection when its record holds nothing and its manifest in the image states nothing", async () => {
    Object.assign(stored, { installedNull: true, rows: [row] });
    (image as Record<string, unknown>)[PKG] = { packageName: PKG, kind: "connector" };
    await expect(start()).resolves.toEqual({ skippedOptional: [] });
  });

  it.each([
    ["its record holds nothing, but its manifest in the image states a key", { installedNull: true }, { connectionKeys: ["mail"] }],
    ["its record holds nothing and the image has no such connector", { installedNull: true }, undefined],
    ["it has no connector record and the image has no such connector", { installedKeys: undefined }, undefined],
  ])("still needs a usable connection when %s", async (_name, record, inBuild) => {
    Object.assign(stored, { rows: [row] }, record);
    if (inBuild) built[PKG] = inBuild;
    await expect(start()).rejects.toMatchObject({ packageId: PKG, reason: "no_usable_connection" });
  });

  it("is refused by name when what it states cannot be read", async () => {
    stored.rows = [row];
    stored.installDown = true;
    await expect(start()).rejects.toBeInstanceOf(ConnectorNotConfiguredError);
  });

  it("is refused to a platform administrator when only another organization has it", async () => {
    stored.installedKeys = [];
    stored.rows = [{ ...row, ownerLevel: "organization", organizationId: "other", ownerId: "other" }];
    await expect(start(PKG, { platformRole: "platform_admin" })).rejects.toBeInstanceOf(ConnectorNotConfiguredError);
  });

  it.each([
    ["core has a check for it", "@one/checked", {}],
    ["it uses another connector's connection", PKG, { consumesConnectionFrom: "@one/other" }],
    ["its setup only configures a client", PKG, { connectionConfigurationOnly: true }],
  ])("still needs a usable connection without a key of its own when %s", async (_name, name, more) => {
    registerConnectorReadinessProbe("@one/checked", async () => ({ connected: true }));
    Object.assign(stored, { installedKeys: [], installedMore: more, rows: [row] });
    await expect(start(name)).rejects.toMatchObject({ packageId: name, reason: "no_usable_connection" });
  });
});
