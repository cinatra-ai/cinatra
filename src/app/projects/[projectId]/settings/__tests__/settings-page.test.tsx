/**
 * `/projects/[projectId]/settings` — the single project-management surface
 * (cinatra#1733, the #1693 teams ruling) — must:
 *   - 404-hide when actor lacks `project.read` (same gate the absorbed
 *     /permissions page ran)
 *   - render ScopeBadge + ProjectSharingPanel + the Project access grants
 *     section when allowed (everything the former Permissions tab showed)
 *   - wrap content in Main / PageHeader / PageContent, with NO ProjectSubnav
 *     (removed in #1733) and the "Settings" crumb leaf pinned
 */
import { describe, it, expect, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";

// guest-actions imports @/lib/auth (top-level-await better-auth boot) — that
// module is always mocked in the vitest sandbox, so mock the actions surface.
vi.mock("../../permissions/guest-actions", () => ({
  inviteGuestByEmailAction: async () => ({ ok: false, error: "unknown" }),
  revokeGuestAction: async () => ({ ok: false }),
  listGuestRows: async () => [],
}));

vi.mock("@/lib/auth-session", () => ({
  requireAuthSession: vi.fn(),
  requireActorContext: vi.fn(),
  getActorContext: vi.fn(),
  isPlatformAdmin: vi.fn(() => false),
}));

// The sealed-room read gate (#1898) consults `requireActorContext().projectGrants`.
// This helper wires BOTH the session (isPlatformAdmin probe) and the resolved
// actor (the grant gate) for a given user + optional grant on proj-1.
async function primeActor(userId: string, opts: { granted: boolean }) {
  const authSession = await import("@/lib/auth-session");
  (authSession.requireAuthSession as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
    user: { id: userId },
    session: { activeOrganizationId: ORG_A },
  });
  (authSession.requireActorContext as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
    principalId: userId,
    organizationId: ORG_A,
    projectGrants: opts.granted
      ? [{ projectId: "proj-1", effectiveRole: "owner", accessSource: "owner" }]
      : [],
  });
}
vi.mock("@/lib/projects-store", () => ({
  readProjectById: vi.fn(),
  readProjectCoOwners: vi.fn().mockResolvedValue([]),
  // The archived-parity read (badge only) — default: not archived.
  projectsDb: { execute: vi.fn().mockResolvedValue({ rows: [] }) },
}));
// Owner-name resolution (#1905) — default: unresolved (level-only badge).
vi.mock("@/lib/owner-display-names", () => ({
  readOwnerDisplayName: vi.fn().mockResolvedValue(null),
}));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  usePathname: () => "/projects/proj-1/settings",
}));

const ORG_A = "org-A";
const OWNER = "user-owner";
const STRANGER = "user-stranger";

const userOwnedProject = {
  id: "proj-1",
  name: "Demo project",
  ownerLevel: "user",
  ownerId: OWNER,
  organizationId: ORG_A,
};

// The Archived pill of an archived project's page header (cinatra#4290): the
// components drawing (specs/app-components.html, the entity page header
// example) gives it the status roster's Archived pill with the archive box.
// The grey cross is the Extensions lifecycle mark and never shows here.
const BOX_GLYPH_A = "M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8";
const BOX_GLYPH_B = '<rect width="20" height="5" x="2" y="3" rx="1">';
const CROSS_GLYPH_A = "M18 6 6 18";

// Returns the markup of the one Archived lifecycle pill, from its opening
// <span> to its closing </span>, after checking that it is the lifecycle badge
// (slot, status and lifecycle attributes), that its archive box and its
// "Archived" label sit inside it, and that it sits in the page header.
function headerArchivedPill(html: string): string {
  const at = html.indexOf('data-lifecycle="archived"');
  expect(at).toBeGreaterThan(-1);
  expect(html.indexOf('data-lifecycle="archived"', at + 1)).toBe(-1);
  const start = html.lastIndexOf("<span", at);
  expect(start).toBeGreaterThan(-1);
  const openEnd = html.indexOf(">", at);
  expect(openEnd).toBeGreaterThan(at);
  const openTag = html.slice(start, openEnd + 1);
  expect(openTag).toContain('data-slot="lifecycle-badge"');
  expect(openTag).toContain('data-status="archived"');
  // The glyph is the first child; the label follows it; then the pill closes.
  expect(html.slice(openEnd + 1, openEnd + 5)).toBe("<svg");
  const svgEnd = html.indexOf("</svg>", openEnd);
  expect(svgEnd).toBeGreaterThan(openEnd);
  const closeTag = "Archived</span>";
  expect(html.slice(svgEnd + 6, svgEnd + 6 + closeTag.length)).toBe(closeTag);
  const end = svgEnd + 6 + closeTag.length;
  const headerStart = html.lastIndexOf("<header", start);
  expect(headerStart).toBeGreaterThan(-1);
  expect(html.slice(headerStart, start)).not.toContain("</header>");
  expect(html.indexOf("</header>", end)).toBeGreaterThan(end - 1);
  return html.slice(start, end);
}

describe("project settings page RSC (#1733)", () => {
  it("404-hides when actor lacks project.read", async () => {
    const { default: SettingsPage } = await import("../page");

    await primeActor(STRANGER, { granted: false });
    const projectsStore = (await import("@/lib/projects-store")) as unknown as {
      readProjectById: ReturnType<typeof vi.fn>;
    };
    projectsStore.readProjectById.mockResolvedValue(userOwnedProject);

    await expect(
      SettingsPage({ params: Promise.resolve({ projectId: userOwnedProject.id }) } as never),
    ).rejects.toThrow(/NEXT_NOT_FOUND/);
  });

  it("renders ScopeBadge + ProjectSharingPanel + grants section when allowed — no subnav, Settings crumb pinned", async () => {
    const { default: SettingsPage } = await import("../page");

    await primeActor(OWNER, { granted: true });
    const projectsStore = (await import("@/lib/projects-store")) as unknown as {
      readProjectById: ReturnType<typeof vi.fn>;
    };
    projectsStore.readProjectById.mockResolvedValue(userOwnedProject);

    const ui = (await SettingsPage({
      params: Promise.resolve({ projectId: userOwnedProject.id }),
    } as never)) as ReactElement;
    const html = renderToStaticMarkup(ui);

    expect(html).toMatch(/<main/);
    // The entity page h1 is the project name + kind label (spec §IX); "settings"
    // is communicated by the active Settings tab, not the heading.
    expect(html).toMatch(/Demo project/);
    expect(html).toMatch(/data-testid="scope-badge"/);
    expect(html).not.toMatch(/data-testid="access-combobox"/);
    expect(html).toMatch(/data-testid="project-sharing-panel"/);
    expect(html).toMatch(/data-testid="project-access-section"/);
    // Not archived → no lifecycle badge.
    expect(html).not.toMatch(/>Archived</);
    // The route-based subnav died with the standalone permissions page.
    expect(html).not.toMatch(/Permissions<\/a>/);
  });

  it("names the owner in the badge when resolution succeeds (#1905)", async () => {
    const { default: SettingsPage } = await import("../page");

    await primeActor(OWNER, { granted: true });
    const projectsStore = (await import("@/lib/projects-store")) as unknown as {
      readProjectById: ReturnType<typeof vi.fn>;
    };
    projectsStore.readProjectById.mockResolvedValue(userOwnedProject);
    const ownerNames = (await import("@/lib/owner-display-names")) as unknown as {
      readOwnerDisplayName: ReturnType<typeof vi.fn>;
    };
    ownerNames.readOwnerDisplayName.mockResolvedValueOnce("Jane Doe");

    const ui = (await SettingsPage({
      params: Promise.resolve({ projectId: userOwnedProject.id }),
    } as never)) as ReactElement;
    const html = renderToStaticMarkup(ui);

    expect(html).toContain("— Jane Doe");
    expect(html).toMatch(/Ownership: user — Jane Doe/);
  });

  it("shows the Archived badge on an archived project (detail-header parity)", async () => {
    const { default: SettingsPage } = await import("../page");

    await primeActor(OWNER, { granted: true });
    const projectsStore = (await import("@/lib/projects-store")) as unknown as {
      readProjectById: ReturnType<typeof vi.fn>;
      projectsDb: { execute: ReturnType<typeof vi.fn> };
    };
    projectsStore.readProjectById.mockResolvedValue(userOwnedProject);
    projectsStore.projectsDb.execute.mockResolvedValueOnce({
      rows: [{ archived_at: new Date("2026-01-01T00:00:00Z") }],
    });

    const ui = (await SettingsPage({
      params: Promise.resolve({ projectId: userOwnedProject.id }),
    } as never)) as ReactElement;
    const html = renderToStaticMarkup(ui);

    expect(html).toMatch(/>Archived</);
    expect(html).toMatch(/data-testid="project-sharing-panel"/);
  });

  it("draws the roster's Archived pill with the archive box in the header, never the cross (#4290)", async () => {
    const { default: SettingsPage } = await import("../page");

    await primeActor(OWNER, { granted: true });
    const projectsStore = (await import("@/lib/projects-store")) as unknown as {
      readProjectById: ReturnType<typeof vi.fn>;
      projectsDb: { execute: ReturnType<typeof vi.fn> };
    };
    projectsStore.readProjectById.mockResolvedValue(userOwnedProject);
    projectsStore.projectsDb.execute.mockResolvedValueOnce({
      rows: [{ archived_at: new Date("2026-01-01T00:00:00Z") }],
    });

    const ui = (await SettingsPage({
      params: Promise.resolve({ projectId: userOwnedProject.id }),
    } as never)) as ReactElement;
    const pill = headerArchivedPill(renderToStaticMarkup(ui));

    expect(pill).toContain('data-lifecycle="archived"');
    expect(pill).toContain(BOX_GLYPH_A);
    expect(pill).toContain(BOX_GLYPH_B);
    expect(pill).not.toContain(CROSS_GLYPH_A);
  });

  it("an active project draws no lifecycle pill in its header (#4290)", async () => {
    const { default: SettingsPage } = await import("../page");

    await primeActor(OWNER, { granted: true });
    const projectsStore = (await import("@/lib/projects-store")) as unknown as {
      readProjectById: ReturnType<typeof vi.fn>;
    };
    projectsStore.readProjectById.mockResolvedValue(userOwnedProject);

    const ui = (await SettingsPage({
      params: Promise.resolve({ projectId: userOwnedProject.id }),
    } as never)) as ReactElement;
    const html = renderToStaticMarkup(ui);

    expect(html).not.toContain('data-slot="lifecycle-badge"');
  });
});
