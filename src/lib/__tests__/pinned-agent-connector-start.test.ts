// cinatra#4107: an agent that requires a connector outside the connector catalog
// starts when that connector is installed and active, and is refused by name
// when it is not. Real catalog, real start check, real install-row reader; only
// the store's rows, the audit and the vault are stubbed. No pack is named.
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Row = { id: string; status: string; organizationId: string | null; ownerId: string | null; ownerLevel: string; isDefault: boolean };
const store = vi.hoisted(() => ({ rows: new Map<string, unknown[]>(), down: false }));
vi.mock("@cinatra-ai/extensions/canonical-store", async (original) => ({
  ...(await original<object>()),
  readInstalledExtensionsByPackageName: async (name: string) => {
    if (store.down) throw new Error("store down");
    return store.rows.get(name) ?? [];
  },
}));
const audit = vi.hoisted(() => vi.fn(async (_event: { resourceId?: string; decision?: string }) => undefined));
vi.mock("@/lib/authz/audit", () => ({ logAuditEvent: audit }));
const declared = vi.hoisted(() => ({ access: null as object | null }));
vi.mock("@/lib/connector-access-resolver", () => ({
  resolveConnectorCanonicalAccessSync: () => ({ status: "found", access: { resourceId: "r", owner: { ownerLevel: "workspace", ownerId: null, organizationId: null }, policy: null, coOwnerUserIds: [], installedByUserId: null, accessDeclaration: declared.access } }),
}));
const connected = vi.hoisted(() => vi.fn(async (_input: { packageId: string }) => true));
vi.mock("@/lib/connection-use-gate", () => ({ hasRequiredConnectorConnectionForUse: connected }));

import { listConnectorDescriptors } from "@cinatra-ai/connectors-catalog/descriptors.mjs";
import { asActionablePreflightError } from "../../../packages/agents/src/actionable-preflight-error";
import { ConnectorNotConfiguredError, runConnectorPreflight } from "@/lib/agent-run-enqueue";
import { STATIC_EXTENSION_MANIFEST } from "@/lib/generated/extensions.server";

const person = (more: object = {}) =>
  ({ principalType: "HumanUser", principalId: "u", organizationId: "o", orgRole: "member", platformRole: "member", authSource: "ui", policyVersion: "1", ...more }) as never;
const row = (more: Partial<Row> = {}): Row => ({ id: "i", status: "active", organizationId: null, ownerId: null, ownerLevel: "platform", isDefault: true, ...more });

async function refusalOf(deps: Record<string, unknown>, actor = person()): Promise<ConnectorNotConfiguredError | null> {
  try {
    await runConnectorPreflight(deps as never, actor, "use");
    return null;
  } catch (error) {
    if (!(error instanceof ConnectorNotConfiguredError)) throw error;
    return error;
  }
}

beforeEach(() => {
  store.rows.clear();
  store.down = false;
  declared.access = null;
  audit.mockClear();
  connected.mockReset().mockResolvedValue(true);
});

// The pinned agents, by the two pin files, with what the generated manifest says they require.
const catalog = new Set(listConnectorDescriptors().map((d) => d.packageId));
const pinned = ["required", "dev"].flatMap((lock) => {
  const file = path.resolve(__dirname, `../../../cinatra-${lock}-extensions.lock.json`);
  return (JSON.parse(readFileSync(file, "utf8")) as { packages: { packageName: string }[] }).packages.map((p) => p.packageName);
});
const present = pinned.filter((name) => Object.hasOwn(STATIC_EXTENSION_MANIFEST, name));
const requiredConnectors = (name: string) =>
  (STATIC_EXTENSION_MANIFEST[name]!.dependencies ?? []).filter((d) => d.kind === "connector" && d.requirement === "required").map((d) => d.packageName);
const affected = present.filter((name) => STATIC_EXTENSION_MANIFEST[name]!.kind === "agent" && requiredConnectors(name).some((c) => !catalog.has(c)));
const depsOf = (name: string) => Object.fromEntries(requiredConnectors(name).map((c) => [c, { range: "*", requirement: "required" }]));

describe("pinned agents that require a connector outside the catalog", () => {
  // Skipped, not passed, where the manifest was generated for the required packs only.
  it.skipIf(present.length < pinned.length)("are at least the six this rule was made for", () => {
    expect(affected.length).toBeGreaterThanOrEqual(6);
  });

  it.each(affected)("%s starts when its connectors are installed, and is refused by name when one is not", async (name) => {
    const unlisted = requiredConnectors(name).filter((c) => !catalog.has(c));
    for (const c of unlisted) store.rows.set(c, [row()]);
    expect(await refusalOf(depsOf(name))).toBeNull();
    for (const missing of unlisted) {
      store.rows.delete(missing);
      expect((await refusalOf(depsOf(name)))?.packageId).toBe(missing);
      store.rows.set(missing, [row()]);
    }
  });
});

describe("a required connector outside the catalog", () => {
  const PKG = "@acme/letters-connector";
  const required = { [PKG]: { range: "*", requirement: "required" } };
  const ACTIONABLE = { code: "CONNECTOR_NOT_CONFIGURED", packageId: PKG, settingsHref: "/connectors/acme/letters-connector/setup" };

  it.each([
    ["installed for everybody", [row()], person()],
    ["installed for the organization", [row({ ownerLevel: "organization", organizationId: "o", ownerId: "o" })], person()],
    ["installed and locked", [row({ status: "locked" })], person()],
    ["installed by the person", [row({ ownerLevel: "user", organizationId: "o", ownerId: "u" })], person()],
  ])("starts: %s", async (_name, rows, actor) => {
    store.rows.set(PKG, rows);
    expect(await refusalOf(required, actor)).toBeNull();
    expect(await refusalOf({ [PKG]: "*" }, actor)).toBeNull();
    expect(audit.mock.calls.map(([e]) => [e.resourceId, e.decision])).toEqual([[PKG, "allowed"], [PKG, "allowed"]]);
  });

  it.each([
    ["not installed", [], person()],
    ["archived", [row({ status: "archived" })], person()],
    ["installed for another organization", [row({ ownerLevel: "organization", organizationId: "other", ownerId: "other" })], person()],
    ["installed for another organization, platform administrator", [row({ ownerLevel: "organization", organizationId: "other", ownerId: "other" })], person({ platformRole: "platform_admin" })],
  ])("is refused with its name and link: %s", async (_name, rows, actor) => {
    store.rows.set(PKG, rows);
    expect(asActionablePreflightError(await refusalOf(required, actor))).toMatchObject(ACTIONABLE);
    expect(audit.mock.calls.map(([e]) => [e.resourceId, e.decision])).toEqual([[PKG, "denied"]]);
  });

  it("is refused with its name and link when the install cannot be read", async () => {
    store.down = true;
    expect(asActionablePreflightError(await refusalOf(required))).toMatchObject(ACTIONABLE);
  });

  it("does not take a catalog connector's place: another vendor's equal short name needs its own install", async () => {
    const own = [...catalog][0]!;
    const foreign = `@acme/${own.slice(own.indexOf("/") + 1)}`;
    expect((await refusalOf({ [foreign]: "*" }))?.packageId).toBe(foreign);
    store.rows.set(foreign, [row()]);
    expect(await refusalOf({ [foreign]: "*" })).toBeNull();
  });
});

// The build publishes a connector with a setup form and no hand entry (cinatra#5317).
describe("a required connector that the build adds to the catalog", () => {
  const PKG = "@acme/ledger-connector";
  const required = { [PKG]: { range: "*", requirement: "required" } };
  const host = globalThis as Record<symbol, unknown>;
  const key = Symbol.for("cinatra.built-in-connector-descriptors");
  const published = host[key];
  async function publish(connectionKeys?: string[]) {
    // red-first-expect: Cannot find module '/scripts/extensions/lib/built-in-connectors.mjs'
    const { servedConnectorDescriptors } = await import("../../../scripts/extensions/lib/built-in-connectors.mjs");
    host[key] = servedConnectorDescriptors([
      { packageName: PKG, kind: "connector", hasSetupPage: false, uiSurface: "schema-config", connectorConnectionDeclaration: connectionKeys && { connectionKeys } },
    ]);
    expect(listConnectorDescriptors().map((d) => d.packageId)).toContain(PKG);
    // Open to every member, as its access file says. Nobody has a saved connection here.
    declared.access = { formatVersion: 1, mode: "default", scope: "workspace", source: "declared" };
    connected.mockResolvedValue(false);
  }
  afterEach(() => {
    host[key] = published;
  });

  const NO_CONNECTION: [string, string[] | undefined][] = [["declares that it has no connection", []], ["declares no connection key", undefined]];

  it.each(NO_CONNECTION)("starts when it is installed and %s", async (_name, keys) => {
    await publish(keys);
    store.rows.set(PKG, [row()]);
    expect(await refusalOf(required)).toBeNull();
    expect(await refusalOf({ [PKG]: "*" })).toBeNull();
    expect(connected).not.toHaveBeenCalled();
    expect(audit.mock.calls.map(([e]) => [e.resourceId, e.decision])).toEqual([[PKG, "allowed"], [PKG, "allowed"]]);
  });

  it.each(NO_CONNECTION)("is refused by name when it is not installed for the organization and %s", async (_name, keys) => {
    await publish(keys);
    for (const rows of [[], [row({ status: "archived" })], [row({ ownerLevel: "organization", organizationId: "other", ownerId: "other" })]]) {
      store.rows.set(PKG, rows);
      expect(await refusalOf(required)).toMatchObject({ packageId: PKG, reason: "not_installed" });
      // Nor does the platform-wide standing count an install of another organization.
      expect(await refusalOf(required, person({ platformRole: "platform_admin" }))).toMatchObject({ packageId: PKG, reason: "not_installed" });
    }
    store.rows.set(PKG, [row()]);
    store.down = true;
    expect(await refusalOf(required)).toMatchObject({ packageId: PKG, reason: "not_installed" });
  });

  it("keeps to the access that the connector declares", async () => {
    await publish([]);
    store.rows.set(PKG, [row()]);
    declared.access = { formatVersion: 1, mode: "only", scope: "admin", source: "declared" };
    expect(await refusalOf(required)).toMatchObject({ packageId: PKG, reason: "admin_only_connector" });
    expect(await refusalOf(required, person({ platformRole: "platform_admin" }))).toBeNull();
  });

  it("needs a connection when it declares a connection key, installed or not", async () => {
    await publish(["ledger"]);
    expect(await refusalOf(required)).toMatchObject({ packageId: PKG, reason: "no_usable_connection" });
    store.rows.set(PKG, [row()]);
    expect(await refusalOf(required)).toMatchObject({ packageId: PKG, reason: "no_usable_connection" });
    connected.mockResolvedValue(true);
    expect(await refusalOf(required)).toBeNull();
    expect(connected.mock.calls.map(([input]) => input.packageId)).toEqual([PKG, PKG, PKG]);
  });
});
