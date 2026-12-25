// cinatra#4107: every pinned agent must be able to start for somebody. Reads the
// real catalog and the real generated manifest of the pinned extensions, and
// runs the real start check and the real card readiness. The rule itself is
// proven on made-up packs; no pack is named.
import { beforeEach, describe, expect, it, vi } from "vitest";

const connected = vi.hoisted(() => new Set<string>());
const access = vi.hoisted(() => ({ status: "found", access: { resourceId: "r", owner: { ownerLevel: "workspace", ownerId: null, organizationId: null }, policy: null, coOwnerUserIds: [], installedByUserId: null, accessDeclaration: null } }));
vi.mock("@/lib/connector-access-resolver", () => ({ resolveConnectorCanonicalAccessSync: () => access }));
vi.mock("@/lib/authz/audit", () => ({ logAuditEvent: vi.fn(async () => undefined) }));
const unreadable = vi.hoisted(() => new Set<string>());
vi.mock("@/lib/connection-use-gate", () => ({
  hasRequiredConnectorConnectionForUse: async ({ packageId }: { packageId: string }) => {
    if (unreadable.has(packageId)) throw new Error("unreadable");
    return connected.has(packageId);
  },
}));
// Every connector is installed for this reader with a card of its own.
vi.mock("@/lib/extension-install-resolution", async (original) => ({
  ...(await original<object>()),
  resolveRuntimeConnectorCardRecord: async (packageName: string) => {
    const [vendor, slug] = packageName.slice(1).split("/");
    return { packageName, vendor, slug, displayName: `Card ${slug}`, logo: null, uiSurface: null };
  },
}));

import { listConnectorDescriptors } from "@cinatra-ai/connectors-catalog/descriptors.mjs";
import { ConnectorNotConfiguredError, runConnectorPreflight } from "@/lib/agent-run-enqueue";
import { resolveAgentConfigurationNeeds } from "@/lib/configuration-needs.server";
import { registerConnectorReadinessProbe } from "@/lib/connectors-registry.server";
import {
  __resetCapabilityRegistry,
  registerCapabilityProvider,
} from "@/lib/extension-capabilities-registry";
import { STATIC_EXTENSION_MANIFEST } from "@/lib/generated/extensions.server";

// Loaded so that this file also runs, and fails on its assertions, where the
// module does not exist yet.
const setupNeedModule = "@/lib/extension-setup-need";
const { clearSetupNeedForPackage, declaresSetup, recordSetupNeed } = (await import(/* @vite-ignore */ setupNeedModule).catch(() => ({
  clearSetupNeedForPackage: () => {},
  declaresSetup: () => false,
  recordSetupNeed: () => {},
}))) as typeof import("@/lib/extension-setup-need");

const ADMIN = { principalType: "HumanUser", principalId: "u", organizationId: "o", orgRole: "org_admin", platformRole: "platform_admin", authSource: "ui", policyVersion: "1" } as never;

// The surface a category registers and the capability its providers register.
const CATEGORY_PAIRS = [
  ["email-system", "email-send"],
  ["crm-list-reader", "crm-provider"],
  ["blog-system", "blog-provider"],
  ["social-media-system", "social-post"],
] as const;
// A connector a person connects directly.
const LISTED = listConnectorDescriptors().find((d) => !d.consumesConnectionFrom && !d.connectionConfigurationOnly)!.packageId;

const manifest = Object.values(STATIC_EXTENSION_MANIFEST);
const agents = manifest.filter((m) => m.kind === "agent");
const connectors = manifest.filter((m) => m.kind === "connector");
const listed = new Set(listConnectorDescriptors().map((d) => d.packageId));
const connectorEdges = (m: (typeof manifest)[number]) => (m.dependencies ?? []).filter((d) => d.kind === "connector");
const unlistedRequired = [...new Set(agents.flatMap(connectorEdges).filter((d) => d.requirement === "required").map((d) => d.packageName))].filter((name) => !listed.has(name));
let ownStatus: () => Promise<{ status: string }>;

async function start(packageName: string): Promise<string | null> {
  const deps = Object.fromEntries(connectorEdges(STATIC_EXTENSION_MANIFEST[packageName]!).map((d) => [d.packageName, { range: "*", requirement: d.requirement }]));
  try {
    await runConnectorPreflight(deps as never, ADMIN, "use");
    return null;
  } catch (error) {
    if (!(error instanceof ConnectorNotConfiguredError)) throw error;
    return `${error.packageId} ${error.reason} ${error.settingsHref}`;
  }
}
async function cardNeeds(packageName: string) {
  const m = STATIC_EXTENSION_MANIFEST[packageName]!;
  return (await resolveAgentConfigurationNeeds({ kind: "agent", packageName, dependencies: m.dependencies as never }, { userId: "u" })).needs;
}

beforeEach(() => {
  __resetCapabilityRegistry();
  connected.clear();
  unreadable.clear();
  ownStatus = async () => ({ status: "not_connected" });
  for (const d of listConnectorDescriptors()) registerConnectorReadinessProbe(d.packageId, async () => {
    if (unreadable.has(d.packageId)) throw new Error("unreadable");
    return { connected: connected.has(d.packageId) };
  });
});

describe("pinned agents and the connectors they require", () => {
  beforeEach(() => {
    for (const m of connectors) recordSetupNeed(m.packageName, declaresSetup(m));
    // Read from the manifest: a connector outside the catalog that other
    // connectors require is a category, and those are its providers.
    let next = 0;
    for (const category of unlistedRequired) {
      const providers = connectors.filter((m) => connectorEdges(m).some((d) => d.packageName === category));
      if (providers.length === 0) continue;
      const [surface, capability] = CATEGORY_PAIRS[next++]!;
      registerCapabilityProvider(surface, { packageName: category, impl: {} });
      for (const p of providers) registerCapabilityProvider(capability, { packageName: p.packageName, impl: { getStatus: () => ownStatus() } });
    }
  });

  it.each(agents.map((m) => m.packageName))("%s starts once everything a person can connect is connected", async (name) => {
    for (const id of listed) connected.add(id);
    ownStatus = async () => ({ status: "connected" });
    expect(await start(name)).toBeNull();
    expect(await cardNeeds(name)).toEqual([]);
  });

  it.each(agents.map((m) => m.packageName))("%s: with nothing connected the card and the start agree", async (name) => {
    const refusal = await start(name);
    const needs = await cardNeeds(name);
    expect(needs.length > 0).toBe(refusal !== null);
    for (const n of needs.filter((x) => !listed.has(x.packageName))) {
      expect(n.displayName).toBe(STATIC_EXTENSION_MANIFEST[n.packageName]!.displayName);
      expect(n.settingsHref).toBe("/connectors");
    }
  });
});

// One decision per dependency, read by all three: the start, the card, the link
// of the refusal panel. `start`: "ok", the refusal reason, or "error" when a
// required state could not be read. `skip`: what the same dependency records
// when it is optional (it never stops the run). `link`: card and panel.
describe("start, card and link agree on every case", () => {
  const CATEGORY = "@acme/letters-connector";
  const PLAIN = "@acme/reader-connector";
  const OWN = "@acme/mailer-connector";
  const LISTED_SHORT_NAME = LISTED.slice(LISTED.indexOf("/") + 1);
  const FOREIGN = `@acme/${LISTED_SHORT_NAME}`;
  const LISTED_SETUP = `/connectors/${LISTED.slice(1)}/setup`;
  beforeEach(() => {
    recordSetupNeed(CATEGORY, false);
    recordSetupNeed(PLAIN, false);
    recordSetupNeed(OWN, true);
    clearSetupNeedForPackage(FOREIGN);
    registerCapabilityProvider("email-system", { packageName: CATEGORY, impl: {} });
    registerCapabilityProvider("email-send", { packageName: OWN, impl: { getStatus: () => ownStatus() } });
    registerCapabilityProvider("email-send", { packageName: LISTED, impl: {} });
  });
  const status = (value: string) => () => { ownStatus = async () => ({ status: value }); };
  const ownThrows = () => { ownStatus = async () => { throw new Error("unreadable"); }; };
  type Case = { name: string; pkg: string; set?: () => void; start: string; skip: string | null; link: string | null };
  const CASES: Case[] = [
    { name: "catalog, connected", pkg: LISTED, set: () => connected.add(LISTED), start: "ok", skip: null, link: null },
    // An optional catalog connector is only checked for access at the start.
    { name: "catalog, not connected", pkg: LISTED, start: "no_usable_connection", skip: null, link: LISTED_SETUP },
    { name: "catalog, unreadable", pkg: LISTED, set: () => unreadable.add(LISTED), start: "error", skip: null, link: LISTED_SETUP },
    { name: "category, a provider usable", pkg: CATEGORY, set: () => connected.add(LISTED), start: "ok", skip: null, link: null },
    { name: "category, only an own-status provider usable", pkg: CATEGORY, set: status("connected"), start: "ok", skip: null, link: null },
    { name: "category, no provider in service", pkg: CATEGORY, set: () => { __resetCapabilityRegistry(); registerCapabilityProvider("email-system", { packageName: CATEGORY, impl: {} }); }, start: "no_usable_provider", skip: "no_usable_provider", link: "/connectors" },
    { name: "category, one unreadable and one usable", pkg: CATEGORY, set: () => { ownThrows(); connected.add(LISTED); }, start: "ok", skip: null, link: null },
    { name: "category, no provider usable", pkg: CATEGORY, start: "no_usable_provider", skip: "no_usable_provider", link: "/connectors" },
    { name: "category, one unreadable and none usable", pkg: CATEGORY, set: ownThrows, start: "error", skip: "status_unreadable", link: "/connectors" },
    { name: "nothing to set up, active", pkg: PLAIN, start: "ok", skip: null, link: null },
    { name: "nothing to set up, not active", pkg: PLAIN, set: () => clearSetupNeedForPackage(PLAIN), start: "unknown_connector", skip: "unknown_connector", link: "/connectors" },
    { name: "own status, connected", pkg: OWN, set: status("connected"), start: "ok", skip: null, link: null },
    { name: "own status, not connected", pkg: OWN, start: "no_usable_connection", skip: "no_usable_connection", link: "/connectors" },
    { name: "own status, unreadable", pkg: OWN, set: ownThrows, start: "error", skip: "status_unreadable", link: "/connectors" },
    { name: "another vendor's connector with a catalog short name", pkg: FOREIGN, set: () => connected.add(LISTED), start: "unknown_connector", skip: "unknown_connector", link: "/connectors" },
  ];
  it.each(CASES)("$name", async ({ pkg, set, start: wanted, skip, link }) => {
    set?.();
    const preflight = (requirement: string) => runConnectorPreflight({ [pkg]: { range: "*", requirement } } as never, ADMIN, "use");
    const card = async (requirement: string) =>
      (await resolveAgentConfigurationNeeds({ kind: "agent", packageName: "@x/a", dependencies: [{ packageName: pkg, kind: "connector", edgeType: "runtime", requirement }] as never }, { userId: "u" })).needs;

    const refusal = await preflight("required").then(() => null, (error: unknown) => error);
    expect(refusal === null ? "ok" : refusal instanceof ConnectorNotConfiguredError ? refusal.reason : "error").toBe(wanted);
    expect((await card("required")).map((n) => [n.packageName, n.settingsHref])).toEqual(link === null ? [] : [[pkg, link]]);
    if (refusal instanceof ConnectorNotConfiguredError) {
      const { resolveConnectorRefusalTarget } = await import("@/lib/connector-refusal-target.server");
      const [vendor, slug] = pkg.slice(1).split("/");
      const target = await resolveConnectorRefusalTarget({
        packageId: pkg, displayName: pkg, refusalHref: refusal.settingsHref, actor: ADMIN,
        route: { vendor: vendor!, slug: slug!, settingsHref: `/connectors/${vendor}/${slug}/setup` },
      });
      expect(target.settingsHref).toBe(link);
      expect(target.displayName).not.toBe(pkg);
    }

    expect((await preflight("optional")).skippedOptional.map((s) => s.reason)).toEqual(skip === null ? [] : [skip]);
    expect(await card("optional")).toEqual([]);
  });
});
