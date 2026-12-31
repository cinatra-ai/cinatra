import { isValidElement, type ReactNode } from "react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActorContext } from "@/lib/authz/actor-context";

const ports = vi.hoisted(() => ({
  catalog: vi.fn(), policy: vi.fn(), card: vi.fn(), redirect: vi.fn(), actor: vi.fn(),
  render: vi.fn(), activeInstall: vi.fn(), uiRecord: vi.fn(),
}));
vi.mock("@/lib/auth-session", () => ({ getActorContext: ports.actor }));
vi.mock("@/lib/connectors-registry.server", () => ({
  getConnectorRegistryEntryBySlug: ports.catalog,
  resolveConnectorBadgeState: async () => ({ status: "not_connected", count: 0 }),
  hasConnectorReadinessProbe: () => false,
}));
vi.mock("@/lib/connector-policy", () => ({ enforceConnectorPolicy: ports.policy }));
vi.mock("@/lib/extension-install-resolution", () => ({
  resolveRuntimeConnectorCardRecord: ports.card,
  resolveRuntimeConnectorUiRecord: ports.uiRecord,
  resolveActiveInstallForActor: ports.activeInstall,
  resolveActiveInstallIdForActor: async (packageName: string, actor: unknown) =>
    (await ports.activeInstall(packageName, actor))?.id ?? null,
}));
vi.mock("@/lib/connector-setup-redirect", () => ({ resolveConnectorSetupRedirect: ports.redirect }));
vi.mock("@/lib/connector-readiness.server", () => ({}));
vi.mock("@/lib/connector-setup-action-references.server", () => ({}));
vi.mock("@/lib/extensions", () => ({}));
vi.mock("@/lib/extension-ui-registry", () => ({ resolveExtensionUiAction: vi.fn() }));
vi.mock("@/lib/extension-config-hydration", () => ({ resolveSchemaConfigInitialValues: vi.fn() }));
vi.mock("@/lib/extension-host-context", () => ({ createExtensionHostContext: vi.fn() }));
vi.mock("@/lib/generated/extensions.server", () => ({ STATIC_EXTENSION_MANIFEST: {} }));
vi.mock("@/lib/extension-load-guard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/extension-load-guard")>()),
  isDegradedExtensionLoad: () => false,
}));
vi.mock("@/lib/extension-version-keyed-serving", () => ({ resolveVersionKeyedUiAction: vi.fn() }));
vi.mock("@/lib/extension-schema-config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/extension-schema-config")>()),
  requiresRebuildState: () => ({ message: "Rebuild" }),
}));
// Keep page identity, policy decisions, metadata and crumb publication real;
// use its existing error surface so rendering unrelated setup forms is unnecessary.
vi.mock("@/lib/connector-ui-render", () => ({ chooseConnectorUiRender: ports.render }));
vi.mock("@/lib/connector-readiness-action", () => ({ recheckConnectorReadiness: vi.fn() }));
vi.mock("@/components/extensions/schema-config-connector-setup", () => ({ SchemaConfigConnectorSetup: () => null }));
vi.mock("@/components/extensions/connector-status-probe-card", () => ({ ConnectorStatusProbeCard: () => null }));
vi.mock("@/components/extensions/connection-sharing-section", () => ({ ConnectionSharingSection: () => null }));
vi.mock("@/components/page-header", () => ({ PageHeader: () => null }));
vi.mock("@/components/page-content", () => ({ PageContent: () => null }));
vi.mock("@/components/layout/main", () => ({ Main: () => null }));
vi.mock("@cinatra-ai/sdk-ui/connector-setup-columns", () => ({ ConnectorSetupColumns: () => null }));
vi.mock("next/navigation", () => ({
  notFound: () => { throw new Error("NOT_FOUND"); },
  redirect: (target: string) => { throw new Error(`REDIRECT:${target}`); },
}));

import Page, { generateMetadata } from "../page";
import { CrumbContributions } from "@/components/crumb-contributions";
import { ConnectionSharingSection } from "@/components/extensions/connection-sharing-section";
import { SchemaConfigConnectorSetup } from "@/components/extensions/schema-config-connector-setup";
import { CONNECTOR_DESCRIPTORS, listConnectorDescriptors } from "@cinatra-ai/connectors-catalog/descriptors.mjs";
import { GENERATED_CONNECTOR_SETUP_PAGES } from "@/lib/generated/connector-setup-pages";

// The display names are ones that no formatting of a slug can give.
const actor: ActorContext = { principalType: "HumanUser", principalId: "reader", authSource: "ui", policyVersion: "v2" };
const catalog = { packageId: "@example/mailbox-connector", vendor: "example", slug: "mailbox-connector", displayName: "Postroom & Co.", setupSubroute: "setup" };
const runtime = { packageName: "@example/booking-slots-connector", vendor: "example", slug: "booking-slots-connector", displayName: "Desk Diary (Northwind)" };
const paramsFor = (entry = catalog, overrides: Partial<{ vendor: string; slug: string; subroute: string }> = {}) => ({ vendor: entry.vendor, slug: entry.slug, subroute: "setup", ...overrides });
const rootLayout = readFileSync(join(process.cwd(), "src/app/layout.tsx"), "utf8");
const rootTemplate = rootLayout.match(/template:\s*"([^"]+)"/)![1];
async function titleFor(params: ReturnType<typeof paramsFor>) {
  const metadata = await generateMetadata({ params: Promise.resolve(params) });
  expect(typeof metadata.title).toBe("string");
  return rootTemplate.replace("%s", metadata.title as string);
}
function publishedEntries(node: ReactNode): Array<{ prefix: string; label: string }> {
  if (Array.isArray(node)) return node.flatMap(publishedEntries);
  if (!isValidElement<{ children?: ReactNode; entries?: Array<{ prefix: string; label: string }> }>(node)) return [];
  if (node.type === CrumbContributions) return node.props.entries ?? [];
  return publishedEntries(node.props.children);
}
beforeEach(() => {
  vi.clearAllMocks();
  ports.actor.mockResolvedValue(actor);
  ports.catalog.mockReturnValue(catalog);
  ports.policy.mockReturnValue({ allowed: true });
  ports.card.mockResolvedValue(null);
  ports.redirect.mockResolvedValue({ kind: "not-found" });
  ports.render.mockReturnValue({ kind: "invalid-schema-config" });
  ports.activeInstall.mockResolvedValue(null);
  ports.uiRecord.mockResolvedValue(null);
});

describe("connector metadata and page share an authorized identity", () => {
  it("uses the root template once for a catalog connector", async () => {
    expect(await titleFor(paramsFor())).toBe("Postroom & Co. | Cinatra");
    expect(ports.policy).toHaveBeenCalledWith(catalog.packageId, actor, "read");
    expect(ports.card).not.toHaveBeenCalled();
  });
  it("names a trusted runtime-only connector and publishes that same full-route label", async () => {
    ports.catalog.mockReturnValue(undefined);
    ports.card.mockResolvedValue(runtime);
    const params = { vendor: runtime.vendor, slug: runtime.slug, subroute: "setup" };
    expect(await titleFor(params)).toBe("Desk Diary (Northwind) | Cinatra");
    const page = await Page({ params: Promise.resolve(params) });
    expect(publishedEntries(page)).toContainEqual({ prefix: `/connectors/${params.vendor}/${params.slug}/setup`, label: runtime.displayName });
    expect(ports.card).toHaveBeenCalledWith(runtime.packageName, actor);
    expect(ports.policy).not.toHaveBeenCalled();
  });
  it("publishes the catalog name for the connector and its own four-segment route", async () => {
    const page = await Page({ params: Promise.resolve(paramsFor()) });
    expect(publishedEntries(page)).toContainEqual({ prefix: "/connectors/example/mailbox-connector", label: "Postroom & Co." });
    expect(publishedEntries(page)).toContainEqual({ prefix: "/connectors/example/mailbox-connector/setup", label: "Postroom & Co." });
  });
  it("opens the setup form of the installed connector of another vendor that has the short name of a catalog connector", async () => {
    const other = { packageName: `@one/${catalog.slug}`, vendor: "one", slug: catalog.slug, displayName: "One" };
    // Both connectors are installed and each has a form of its own; every answer goes by the package that is asked for.
    const form = (key: string) => ({ uiSurface: "schema-config", configSchema: { fields: [{ kind: "secret", key, label: key }] } });
    const answers = (own: unknown, ofCatalog: unknown) => async (packageName: string) =>
      packageName === other.packageName ? own : packageName === catalog.packageId ? ofCatalog : null;
    ports.card.mockImplementation(answers(other, { ...runtime, packageName: catalog.packageId, slug: catalog.slug }));
    ports.uiRecord.mockImplementation(answers(form("keyOfOne"), form("keyOfCatalog")));
    ports.activeInstall.mockImplementation(answers({ id: "install-one", version: "1.0.0", isDefault: true }, { id: "install-catalog", version: "2.0.0", isDefault: true }));
    const { chooseConnectorUiRender } = await vi.importActual<typeof import("@/lib/connector-ui-render")>("@/lib/connector-ui-render");
    ports.render.mockImplementation(chooseConnectorUiRender);
    const params = paramsFor(catalog, { vendor: "one" });
    expect(await titleFor(params)).toBe("One | Cinatra");
    const page = await Page({ params: Promise.resolve(params) });
    expect(page.type).toBe(SchemaConfigConnectorSetup);
    expect(page.props).toMatchObject({
      packageName: other.packageName, installId: "install-one", displayName: "One",
      surface: { fields: [{ key: "keyOfOne" }] },
      sharing: { props: { packageId: other.packageName } },
    });
    expect(publishedEntries((page.props as { crumbTrail: ReactNode }).crumbTrail)).toContainEqual({ prefix: `/connectors/one/${catalog.slug}/setup`, label: "One" });
    expect(ports.policy).not.toHaveBeenCalled();
  });
  it("never loads the setup page of the catalog connector for the connector of another vendor", async () => {
    const loadSetupPage = vi.fn(async () => ({ default: () => null }));
    ports.catalog.mockReturnValue({ ...catalog, loadSetupPage });
    ports.card.mockResolvedValue({ packageName: `@one/${catalog.slug}`, vendor: "one", slug: catalog.slug, displayName: "One" });
    ports.render.mockReturnValue({ kind: "bundled-react" });
    const labels = (node: ReactNode): string[] => {
      if (Array.isArray(node)) return node.flatMap(labels);
      if (!isValidElement<{ children?: ReactNode; errorLabel?: string }>(node)) return [];
      return [...(node.props.errorLabel ? [node.props.errorLabel] : []), ...labels(node.props.children)];
    };
    const page = await Page({ params: Promise.resolve(paramsFor(catalog, { vendor: "one" })) });
    expect(labels(page)).toEqual(["This connector requires a rebuild. Rebuild"]);
    expect(loadSetupPage).not.toHaveBeenCalled();
  });
  it("treats an absent connector of another vendor like any absent one", async () => {
    const params = paramsFor(catalog, { vendor: "someone-else" });
    expect(await titleFor(params)).toBe("Not found | Cinatra");
    await expect(Page({ params: Promise.resolve(params) })).rejects.toThrow("NOT_FOUND");
    expect(ports.redirect).toHaveBeenCalledWith({ packageName: `@someone-else/${catalog.slug}`, subroute: "setup", actor });
    expect(ports.policy).not.toHaveBeenCalled();
  });
  it("refuses a non-canonical subroute in metadata and page", async () => {
    const params = paramsFor(catalog, { subroute: "help" });
    expect(await titleFor(params)).toBe("Not found | Cinatra");
    await expect(Page({ params: Promise.resolve(params) })).rejects.toThrow("NOT_FOUND");
    expect(ports.policy).not.toHaveBeenCalled();
    expect(ports.card).not.toHaveBeenCalled();
    expect(ports.redirect).not.toHaveBeenCalled();
  });
  it("does not expose a catalog label when its read policy denies the actor", async () => {
    ports.policy.mockReturnValue({ allowed: false });
    expect(await titleFor(paramsFor())).toBe("Not found | Cinatra");
    await expect(Page({ params: Promise.resolve(paramsFor()) })).rejects.toThrow("NOT_FOUND");
    expect(ports.card).not.toHaveBeenCalled();
  });
  it("refuses an unknown slug and keeps marketplace redirection only in the page", async () => {
    ports.catalog.mockReturnValue(undefined);
    const params = paramsFor(catalog, { slug: "unknown" });
    expect(await titleFor(params)).toBe("Not found | Cinatra");
    expect(ports.redirect).not.toHaveBeenCalled();
    ports.redirect.mockResolvedValue({ kind: "redirect", target: "/marketplace/example" });
    await expect(Page({ params: Promise.resolve(params) })).rejects.toThrow("REDIRECT:/marketplace/example");
  });
  it.each([{ vendor: "other-vendor" }, { slug: "other-connector" }])("refuses mismatched runtime identity %j", async (overrides) => {
    ports.catalog.mockReturnValue(undefined);
    ports.card.mockResolvedValue({ ...runtime, ...overrides });
    const params = { vendor: runtime.vendor, slug: runtime.slug, subroute: "setup" };
    expect(await titleFor(params)).toBe("Not found | Cinatra");
    await expect(Page({ params: Promise.resolve(params) })).rejects.toThrow("NOT_FOUND");
  });
  it("refuses a runtime-only connector's non-canonical subroute without a marketplace redirect", async () => {
    ports.catalog.mockReturnValue(undefined);
    ports.card.mockResolvedValue(runtime);
    const params = { vendor: runtime.vendor, slug: runtime.slug, subroute: "help" };
    expect(await titleFor(params)).toBe("Not found | Cinatra");
    await expect(Page({ params: Promise.resolve(params) })).rejects.toThrow("NOT_FOUND");
    expect(ports.redirect).not.toHaveBeenCalled();
  });
});

describe("a connector draws its own setup page", () => {
  // A connector with a page that the build adds to the catalog, beside the hand entries.
  const GENERATED = { packageId: "@example/drawn-connector", slug: "drawn-connector", displayName: "Drawn", setupSubroute: "setup", mcpPrimitivePrefixes: [] };
  const host = globalThis as Record<symbol, unknown>;
  const key = Symbol.for("cinatra.built-in-connector-descriptors");
  const published = host[key] as unknown[] | undefined;
  beforeEach(() => {
    host[key] = [...(published ?? []), GENERATED];
  });
  afterEach(() => {
    delete GENERATED_CONNECTOR_SETUP_PAGES[GENERATED.slug];
    if (published === undefined) delete host[key];
    else host[key] = published;
  });

  it("adds only the crumbs and Sharing around a connector's own setup page, whichever connector of the catalog it is", async () => {
    // Each name of the real catalog in turn, with one identity throughout: the slug,
    // the package id and the only active install belong to it. The connector brings
    // its own page, here a stand-in; a page made from a config schema is not read.
    // The entry that the build adds comes from the real registry, with its page loader.
    const SetupPage = () => null;
    const names = new Map<unknown, string>([
      [CrumbContributions, "crumbs"], [SetupPage, "the connector's page"], [ConnectionSharingSection, "Sharing"],
    ]);
    ports.render.mockReturnValue({ kind: "bundled-react" });
    const drawn: Record<string, string[]> = {};
    GENERATED_CONNECTOR_SETUP_PAGES[GENERATED.slug] = { resolution: "required", load: async () => ({ default: SetupPage }) };
    const registry = await vi.importActual<typeof import("@/lib/connectors-registry.server")>("@/lib/connectors-registry.server");
    for (const { packageId, slug, displayName } of listConnectorDescriptors()) {
      const installed = { ...catalog, vendor: packageId.slice(1).split("/")[0], packageId, slug, displayName };
      ports.catalog.mockImplementation((asked: string) =>
        asked !== slug ? undefined
          : slug === GENERATED.slug ? registry.getConnectorRegistryEntryBySlug(asked)
            : { ...installed, loadSetupPage: async () => ({ default: SetupPage }) },
      );
      ports.activeInstall.mockImplementation(async (packageName: string) =>
        packageName === packageId ? { id: "install-1", version: "1.0.0", isDefault: true } : null,
      );
      const page = await Page({ params: Promise.resolve(paramsFor(installed)) });
      const children = [(page as { props: { children: ReactNode } }).props.children].flat();
      drawn[slug] = children.map((child) => (isValidElement(child) && names.get(child.type)) || "something else");
      const setupPage = children.find((child) => isValidElement(child) && child.type === SetupPage);
      if (setupPage) expect(setupPage).toMatchObject({ props: { packageId, slug } });
    }
    expect(CONNECTOR_DESCRIPTORS.length).toBeGreaterThan(1);
    const slugs = [...CONNECTOR_DESCRIPTORS, GENERATED].map(({ slug }) => slug);
    expect(Object.keys(drawn)).toEqual(expect.arrayContaining(slugs));
    expect(drawn, "the application draws nothing inside a connector's setup page").toEqual(
      Object.fromEntries(Object.keys(drawn).map((slug) => [slug, ["crumbs", "the connector's page", "Sharing"]])),
    );
  });
});
