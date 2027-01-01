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
  // As the real query selects: the organization's own row or the one of the workspace. Any other row is absent.
  resolveConnectorCanonicalAccessSync: (organizationId: string, name: string) => !((store.rows.get(name) ?? []) as Row[]).some((r) =>
    (r.organizationId === organizationId && r.ownerLevel === "organization" && r.ownerId === organizationId)
    || (r.organizationId === null && r.ownerLevel === "workspace" && r.ownerId === "__platform__")) ? { status: "absent" } : ({ status: "found", access: { resourceId: "r", owner: { ownerLevel: "workspace", ownerId: null, organizationId: null }, policy: null, coOwnerUserIds: [], installedByUserId: null, accessDeclaration: declared.access } }),
}));
// No older policy row is stored, so without an install the access file that is shipped decides.
vi.mock("@/lib/connector-policy-store", async (original) => ({ ...(await original<object>()), readConnectorAccessPolicy: () => undefined }));
const connected = vi.hoisted(() => vi.fn(async (_input: { packageId: string }) => true));
vi.mock("@/lib/connection-use-gate", () => ({ hasRequiredConnectorConnectionForUse: connected }));

import { PLATFORM_OWNER_SENTINEL } from "@cinatra-ai/extensions/canonical-types";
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
  audit.mockClear();
  declared.access = null;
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
    for (const c of requiredConnectors(name)) store.rows.set(c, [row()]);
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
  const ACTIONABLE = { code: "CONNECTOR_NOT_CONFIGURED", packageId: PKG, settingsHref: "/connectors" };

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
    store.rows.set(PKG, [row()]);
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

  it("does not take an installation row for a catalog connector's account", async () => {
    const own = [...catalog][0]!;
    store.rows.set(own, [row({ ownerLevel: "workspace", ownerId: PLATFORM_OWNER_SENTINEL })]);
    connected.mockResolvedValue(false);
    expect(await refusalOf({ [own]: "*" }, person({ platformRole: "platform_admin" }))).toMatchObject({ packageId: own, reason: "no_usable_connection" });
  });

  it.each([
    ["not installed", []],
    ["installed", [row()]],
  ])("is skipped and recorded, never refused, when the edge is optional: %s", async (_name, rows) => {
    store.rows.set(PKG, rows);
    const result = await runConnectorPreflight({ [PKG]: { range: "*", requirement: "optional" } }, person(), "use");
    expect(result.skippedOptional).toEqual([{ packageId: PKG, reason: "unknown_connector" }]);
  });
});

// The build adds a connector with a setup form and a connection key to the catalog (cinatra#5317).
describe("a required built-in connector without a hand entry", () => {
  const PKG = "@acme/ledger-connector";
  const required = { [PKG]: { range: "*", requirement: "required" } };
  const host = globalThis as Record<symbol, unknown>;
  const key = Symbol.for("cinatra.built-in-connector-descriptors");
  const published = host[key];
  async function build(connectionKeys?: string[], packageName = PKG) {
    // red-first-expect: Cannot find module '/scripts/extensions/lib/built-in-connectors.mjs'
    const { builtInConnectorDescriptors } = await import("../../../scripts/extensions/lib/built-in-connectors.mjs");
    host[key] = builtInConnectorDescriptors([
      { packageName, kind: "connector", hasSetupPage: false, uiSurface: "schema-config", connectorConnectionDeclaration: connectionKeys && { connectionKeys } },
    ]);
    // Nobody has a saved connection here.
    connected.mockResolvedValue(false);
  }
  afterEach(() => {
    host[key] = published;
  });

  it.each([["says that it has no connection key", []], ["says nothing of a connection key", undefined]])("asks for no connection when it %s: installed is enough", async (_name, keys) => {
    await build(keys);
    expect(await refusalOf(required)).toMatchObject({ packageId: PKG, reason: "unknown_connector" });
    store.rows.set(PKG, [row()]);
    expect(await refusalOf(required)).toBeNull();
    expect(connected).not.toHaveBeenCalled();
    // The refusal and the start are both recorded.
    expect(audit.mock.calls.map(([e]) => [e.resourceId, e.decision])).toEqual([[PKG, "denied"], [PKG, "allowed"]]);
  });

  const OPEN = { mode: "default", scope: "workspace" };
  const ADMINS = { mode: "only", scope: "admin" };
  // The image ships an access file, and an install keeps its own reading of it. Each case has a name of its own, because
  // the shipped file is read once per name.
  it.each([
    ["not installed, open by the shipped file", "ledger-a", OPEN, null, "no_usable_connection"],
    ["not installed, for administrators by the shipped file", "ledger-b", ADMINS, null, "admin_only_connector"],
    ["installed, open by the install", "ledger-c", ADMINS, OPEN, "no_usable_connection"],
    ["installed, for administrators by the install", "ledger-d", OPEN, ADMINS, "admin_only_connector"],
  ])("with a connection key: %s", async (_name, short, shipped, installed, reason) => {
    const name = `@acme/${short}-connector`;
    const manifest = STATIC_EXTENSION_MANIFEST as Record<string, unknown>;
    manifest[name] = { kind: "connector", accessConfig: { formatVersion: 1, access: { scope: { [shipped.mode]: shipped.scope } } } };
    try {
      await build(["ledger"], name);
      if (installed) {
        store.rows.set(name, [row({ ownerLevel: "workspace", ownerId: PLATFORM_OWNER_SENTINEL })]);
        declared.access = { formatVersion: 1, ...installed, source: "declared" };
      }
      const needed = { [name]: { range: "*", requirement: "required" } };
      expect(await refusalOf(needed)).toMatchObject({ packageId: name, reason });
      // A connection is asked for only where the person may use the connector, and then it is enough.
      const permitted = reason === "no_usable_connection";
      expect(connected.mock.calls.map(([input]) => input.packageId)).toEqual(permitted ? [name] : []);
      connected.mockResolvedValue(true);
      expect((await refusalOf(needed))?.reason).toBe(permitted ? undefined : reason);
    } finally {
      delete manifest[name];
    }
  });
});
