/**
 * The page Extensions is an overview of two cards (cinatra#8894).
 * The session is a double; the page, its cards and the kind list are the real ones.
 */
import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { buildBreadcrumbTrail } from "@/lib/breadcrumb-trail";

const requireAdminSession = vi.fn(async () => ({}));
vi.mock("@/lib/auth-session", () => ({ requireAdminSession: () => requireAdminSession() }));
vi.mock("@/components/page-header-title-sync", () => ({ PageHeaderTitleSync: () => null }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: ComponentProps<"a">) => createElement("a", { href, ...rest }, children),
}));

const SUBMISSIONS = "/configuration/extensions/submissions";
const INSTALLATIONS = "/configuration/extensions/installations";

// The page before the overview read its search parameters, which this one does not take.
// red-first-expect: Cannot destructure property 'searchParams'
async function open() {
  const { default: ExtensionsPage } = await import("../page");
  return renderToStaticMarkup(await ExtensionsPage());
}
/** The links of one card, in order: the button first, then the list below it. */
function links(html: string, card: string): [string, string][] {
  const part = html.split(`data-conformance-id="extensions-overview-${card}"`)[1].split('data-slot="card"')[0];
  return [...part.matchAll(/<a [^>]*href="([^"]+)"[^>]*>(.*?)<\/a>/g)].map((m) => [m[2].replace(/<[^>]+>/g, ""), m[1]]);
}

afterEach(() => {
  vi.doUnmock("@/lib/submission-kinds");
  vi.resetModules();
});

describe("the page Extensions", () => {
  it("shows the cards Installations and Submissions with their links", async () => {
    const html = await open();
    expect(html).toMatch(/<h1[^>]*>Extensions<\/h1>/);
    expect(html).toContain("Manage and approve extensions.");
    expect(links(html, "installations")).toEqual([
      ["Manage", INSTALLATIONS],
      ["Installed", INSTALLATIONS],
      ["Archived", `${INSTALLATIONS}?tab=archived`],
      ["Upload", "/configuration/extensions/upload"],
    ]);
    expect(links(html, "submissions")).toEqual([
      ["Manage", SUBMISSIONS],
      ["Agents", `${SUBMISSIONS}?kind=agent`],
      ["Skills", `${SUBMISSIONS}?kind=skill`],
      ["Artifacts", `${SUBMISSIONS}?kind=artifact`],
    ]);
  });

  it("a kind that is added to the list has its link in the card Submissions", async () => {
    vi.resetModules();
    vi.doMock("@/lib/submission-kinds", async (original) => {
      const real = await original<typeof import("@/lib/submission-kinds")>();
      return {
        ...real,
        SUBMISSION_KINDS: [...real.SUBMISSION_KINDS, { kind: "gadget", label: "Gadget", plural: "Gadgets", screenPath: null }],
      };
    });
    expect(links(await open(), "submissions").at(-1)).toEqual(["Gadgets", `${SUBMISSIONS}?kind=gadget`]);
  });

  it("draws nothing before the admin gate has passed", async () => {
    requireAdminSession.mockRejectedValueOnce(new Error("not an admin"));
    await expect(open()).rejects.toThrow("not an admin");
  });

  it("is named in the breadcrumb of both pages below it", () => {
    for (const [href, label] of [[INSTALLATIONS, "Installations"], [SUBMISSIONS, "Submissions"]]) {
      const trail = buildBreadcrumbTrail(href);
      expect(trail.map((crumb) => crumb.label)).toEqual(["Configuration", "Extensions", label]);
      expect(trail[1]).toMatchObject({ href: "/configuration/extensions" });
      expect(trail[1].nonNavigable).toBeFalsy();
    }
  });
});
