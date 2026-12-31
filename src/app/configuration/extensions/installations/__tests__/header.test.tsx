/**
 * The line below the title of the page Installations takes a second line where it needs one
 * (cinatra#8894). This test reads the classes of the line and of the header around it; it
 * measures no width. The page has one header with the list and one without a configured
 * instance; both are the real ones, the reads behind the list are doubles.
 */
import { isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { PageHeader } from "@/components/page-header";

const instance = vi.hoisted(() => ({ identity: null as null | { instanceNamespace: string } }));
vi.mock("@/lib/instance-identity-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/instance-identity-store")>()),
  readInstanceIdentity: () => instance.identity,
}));
vi.mock("@/lib/auth-session", () => ({
  requireAdminSession: async () => ({ user: { id: "user-admin" }, session: { activeOrganizationId: "org-1" } }),
}));
vi.mock("@/components/page-header-title-sync", () => ({ PageHeaderTitleSync: () => null }));
vi.mock("../../../../../../packages/extensions/src/screens/installed-rows", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  loadInstalledCardRows: async () => ({ active: [], archived: [], scope: { organizationId: "org-1" } }),
}));
vi.mock("@/lib/extension-install-batch-ops", () => ({ listRecentInstallBatches: async () => [] }));
vi.mock("@/lib/extension-update-read-model-store", () => ({ readInstalledUpdateReadouts: async () => [] }));
vi.mock("@/lib/connector-readiness.server", () => ({}));
vi.mock("@/lib/configuration-needs.server", () => ({ resolveConfigurationNeedsForAgents: async () => ({}) }));
vi.mock("@/lib/agent-configuration-needs-notifications", () => ({ syncAgentConfigurationNeedsNotifications: async () => {} }));

/** The page header in what a page answers, as it is drawn. */
function headerOf(node: ReactNode): string | null {
  if (Array.isArray(node)) return node.map(headerOf).find(Boolean) ?? null;
  if (!isValidElement<{ children?: ReactNode }>(node)) return null;
  return node.type === PageHeader ? renderToStaticMarkup(node) : headerOf(node.props.children);
}

// red-first-expect: Cannot find package
describe("the header of the page Installations", () => {
  it.each(["with the list", "before the instance is configured"])("has no class that cuts the line below its title or keeps it on one line: %s", async (state) => {
    instance.identity = state === "with the list" ? { instanceNamespace: "vendora" } : null;
    const { default: InstallationsPage } = await import("@/app/configuration/extensions/installations/page");
    const { RegistryCatalogScreen } = await import("@cinatra-ai/extensions/screens");
    let page: ReactNode = await InstallationsPage({ searchParams: Promise.resolve({}) });
    if (isValidElement(page) && page.type === RegistryCatalogScreen) page = await RegistryCatalogScreen({});
    const header = headerOf(page);
    expect(header).toMatch(/<h1[^>]*>Installations<\/h1>/);
    // The exact element: a class or a style more, or one fewer, is a change to read here.
    expect(header!.match(/<p [^>]*>Manage installed agents[^<]*<\/p>/)?.[0]).toBe(
      '<p class="mt-1 max-w-[64ch] text-sm text-pretty leading-[1.55] text-muted-foreground">' +
        "Manage installed agents, skills, connectors, and artifacts.</p>",
    );
    expect(header).not.toMatch(/line-clamp|truncate|text-ellipsis|text-nowrap|whitespace-|overflow-|\bh-\d|max-h-|style=/);
  });
});
