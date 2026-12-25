// cinatra#4107: every pinned agent must be able to start for somebody. Reads the
// real catalog and the real generated manifest of the pinned extensions, and
// runs the real start check and the real card readiness.
import { existsSync } from "node:fs";
import path from "node:path";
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

// The connector's own npm dependency is not installed in this workspace.
vi.mock("resend", () => ({ Resend: class {} }));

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

// What the pinned connectors register in `register(ctx)`; checked against their
// source below wherever the pinned checkouts are present.
const REGISTERED: Record<string, string[]> = {
  "@cinatra-ai/crm-connector": ["crm-list-reader"],
  "@cinatra-ai/email-connector": ["email-system"],
  "@cinatra-ai/blog-connector": ["blog-system"],
  "@cinatra-ai/social-media-connector": ["social-media-system"],
  "@cinatra-ai/twenty-connector": ["crm-provider"],
  "@cinatra-ai/gmail-connector": ["email-send"],
  "@cinatra-ai/resend-connector": ["email-send"],
  "@cinatra-ai/linkedin-connector": ["social-post"],
};
const CRM = "@cinatra-ai/crm-connector";
const EMAIL = "@cinatra-ai/email-connector";
const FEEDS = "@cinatra-ai/media-feeds-connector";
let resendStatus: () => Promise<{ status: string }>;

const manifest = Object.values(STATIC_EXTENSION_MANIFEST);
const agents = manifest.filter((m) => m.kind === "agent");
const connectorEdges = (m: (typeof manifest)[number]) => (m.dependencies ?? []).filter((d) => d.kind === "connector");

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
  resendStatus = async () => ({ status: "not_connected" });
  for (const d of listConnectorDescriptors()) registerConnectorReadinessProbe(d.packageId, async () => {
    if (unreadable.has(d.packageId)) throw new Error("unreadable");
    return { connected: connected.has(d.packageId) };
  });
  for (const m of manifest.filter((x) => x.kind === "connector")) {
    recordSetupNeed(m.packageName, declaresSetup(m));
    for (const capability of REGISTERED[m.packageName] ?? []) {
      registerCapabilityProvider(capability, { packageName: m.packageName, impl: m.packageName === "@cinatra-ai/resend-connector" ? { getStatus: () => resendStatus() } : {} });
    }
  }
});

describe("pinned agents and the connectors they require", () => {
  it.each(agents.map((m) => m.packageName))("%s starts once everything a person can connect is connected", async (name) => {
    for (const d of listConnectorDescriptors()) connected.add(d.packageId);
    expect(await start(name)).toBeNull();
    expect(await cardNeeds(name)).toEqual([]);
  });

  it.each(agents.map((m) => m.packageName))("%s: with nothing connected the card and the start agree", async (name) => {
    expect((await cardNeeds(name)).length > 0).toBe((await start(name)) !== null);
  });

  it("needs no connection for a connector that has nothing to set up", async () => {
    expect(await start("@cinatra-ai/media-feed-lister-agent")).toBeNull();
    clearSetupNeedForPackage(FEEDS);
    expect(await start("@cinatra-ai/media-feed-lister-agent")).toBe(`${FEEDS} unknown_connector /connectors`);
    expect(await cardNeeds("@cinatra-ai/media-feed-lister-agent")).toHaveLength(1);
  });

  it("refuses a category without a usable provider by the category's name, leading to the connectors page", async () => {
    expect(await start("@cinatra-ai/list-curator-agent")).toBe(`${CRM} no_usable_provider /connectors`);
    expect(await cardNeeds("@cinatra-ai/list-curator-agent")).toMatchObject([{ displayName: "CRM", settingsHref: "/connectors" }]);
    connected.add("@cinatra-ai/twenty-connector");
    expect(await start("@cinatra-ai/list-curator-agent")).toBeNull();
  });

  it("accepts any one provider, in the catalog or reporting its own status", async () => {
    const agent = "@cinatra-ai/email-delivery-agent";
    connected.add("@cinatra-ai/gmail-connector");
    expect(await start(agent)).toBeNull();
    connected.clear();
    resendStatus = async () => ({ status: "connected" });
    expect(await start(agent)).toBeNull();
    expect(await cardNeeds(agent)).toEqual([]);
  });

  it("does not call a provider missing when its state could not be read", async () => {
    resendStatus = async () => { throw new Error("unreadable"); };
    await expect(start("@cinatra-ai/email-delivery-agent")).rejects.toThrow("unreadable");
    expect(await cardNeeds("@cinatra-ai/email-delivery-agent")).toHaveLength(1);
    connected.add("@cinatra-ai/gmail-connector");
    expect(await start("@cinatra-ai/email-delivery-agent")).toBeNull();
  });

  it("does not pass a connector that declares a setup but reports no status", async () => {
    recordSetupNeed(FEEDS, true);
    expect(await start("@cinatra-ai/media-feed-lister-agent")).toContain("no_usable_connection");
  });

  const root = path.resolve(__dirname, "../../../extensions");
  const CATEGORY_IDS = new Set(Object.values(REGISTERED).flat());
  for (const name of Object.keys(REGISTERED).concat(FEEDS)) {
    const file = path.join(root, name.slice(1), "src/register.ts");
    // Reported as skipped, never as passed, where the pinned checkouts are absent.
    it.skipIf(!existsSync(file))(`${name} registers exactly the category capabilities this test says`, async () => {
      const seen: string[] = [];
      const service: unknown = new Proxy(() => service, { get: () => service });
      const { register } = (await import(/* @vite-ignore */ file)) as { register: (ctx: unknown) => void };
      register(new Proxy({ capabilities: { registerProvider: (id: string) => void seen.push(id), resolveProviders: () => [{ packageName: "host", impl: service }] } }, { get: (t, k) => Reflect.get(t, k) ?? service }));
      expect(seen.filter((id) => CATEGORY_IDS.has(id))).toEqual(REGISTERED[name] ?? []);
      if (name === FEEDS) expect(seen).toEqual([]);
    });
  }

  it("reads the requirement of email as unmet when only the category itself is in service", async () => {
    __resetCapabilityRegistry();
    registerCapabilityProvider("email-system", { packageName: EMAIL, impl: {} });
    expect(await start("@cinatra-ai/email-test-delivery-agent")).toContain("no_usable_provider");
  });
});

// One decision per dependency, read by all three: the start, the card, the link
// of the refusal panel. `start`: "ok", the refusal reason, or "error" when a
// required state could not be read. `skip`: what the same dependency records
// when it is optional (it never stops the run). `link`: card and panel.
describe("start, card and link agree on every case", () => {
  const GMAIL = "@cinatra-ai/gmail-connector";
  const RESEND = "@cinatra-ai/resend-connector";
  const FOREIGN = "@acme/gmail-connector";
  const GMAIL_SETUP = "/connectors/cinatra-ai/gmail-connector/setup";
  const status = (value: string) => () => { resendStatus = async () => ({ status: value }); };
  const resendThrows = () => { resendStatus = async () => { throw new Error("unreadable"); }; };
  type Case = { name: string; pkg: string; set?: () => void; start: string; skip: string | null; link: string | null };
  const CASES: Case[] = [
    { name: "catalog, connected", pkg: GMAIL, set: () => connected.add(GMAIL), start: "ok", skip: null, link: null },
    // An optional catalog connector is only checked for access at the start.
    { name: "catalog, not connected", pkg: GMAIL, start: "no_usable_connection", skip: null, link: GMAIL_SETUP },
    { name: "catalog, unreadable", pkg: GMAIL, set: () => unreadable.add(GMAIL), start: "error", skip: null, link: GMAIL_SETUP },
    { name: "category, a provider usable", pkg: EMAIL, set: () => connected.add(GMAIL), start: "ok", skip: null, link: null },
    { name: "category, one unreadable and one usable", pkg: EMAIL, set: () => { resendThrows(); connected.add(GMAIL); }, start: "ok", skip: null, link: null },
    { name: "category, no provider usable", pkg: EMAIL, start: "no_usable_provider", skip: "no_usable_provider", link: "/connectors" },
    { name: "category, one unreadable and none usable", pkg: EMAIL, set: resendThrows, start: "error", skip: "status_unreadable", link: "/connectors" },
    { name: "nothing to set up, active", pkg: FEEDS, start: "ok", skip: null, link: null },
    { name: "nothing to set up, not active", pkg: FEEDS, set: () => clearSetupNeedForPackage(FEEDS), start: "unknown_connector", skip: "unknown_connector", link: "/connectors" },
    { name: "own status, connected", pkg: RESEND, set: status("connected"), start: "ok", skip: null, link: null },
    { name: "own status, not connected", pkg: RESEND, start: "no_usable_connection", skip: "no_usable_connection", link: "/connectors" },
    { name: "own status, unreadable", pkg: RESEND, set: resendThrows, start: "error", skip: "status_unreadable", link: "/connectors" },
    { name: "another vendor's connector with a catalog short name", pkg: FOREIGN, set: () => connected.add(GMAIL), start: "unknown_connector", skip: "unknown_connector", link: "/connectors" },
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
