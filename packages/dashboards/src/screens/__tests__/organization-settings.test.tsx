/**
 * `/organizations/[id]/settings` screen (cinatra#1734) — the single
 * org-management surface:
 *   - fail-closed: non-member → notFound BEFORE any org read
 *   - read-only member: access-model panel ONLY — no manage panel, and the
 *     capability-gated loaders (invitations, delete blockers) are NEVER
 *     called (codex round: negative data-loading branches pinned)
 *   - manager: access model + manage panel (settings / members / danger zone
 *     composition itself is the manage-panel test's job)
 */
import React from "react";
import { describe, expect, test, vi, beforeEach } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";

const h = vi.hoisted(() => {
  const state: { queue: unknown[] } = { queue: [] };
  const builder: Record<string, unknown> = {};
  for (const m of ["from", "where", "limit", "leftJoin"]) {
    builder[m] = () => builder;
  }
  (builder as { then: (resolve: (v: unknown) => void) => void }).then = (resolve) =>
    resolve(state.queue.shift());
  return {
    state,
    select: vi.fn(() => builder),
    execute: vi.fn(),
    isMember: vi.fn(),
    listTeams: vi.fn(),
    resolveCaps: vi.fn(),
    countBlockers: vi.fn(),
    getAuthSession: vi.fn(),
    archiveGateEnabled: vi.fn(),
  };
});

vi.mock("@/lib/auth-session", () => ({ getAuthSession: h.getAuthSession }));
vi.mock("@/lib/better-auth-db", () => ({
  betterAuthDb: { select: h.select, execute: h.execute },
  betterAuthMembers: { id: "m.id", userId: "m.userId", role: "m.role", organizationId: "m.orgId" },
  betterAuthOrganizations: { id: "o.id", name: "o.name", slug: "o.slug", archivedAt: "o.archivedAt" },
  betterAuthUsers: { id: "u.id", name: "u.name", email: "u.email" },
  listTeamsForOrg: h.listTeams,
  readUserIsOrgMember: h.isMember,
}));
vi.mock("drizzle-orm", () => ({
  eq: vi.fn(() => ({})),
  sql: Object.assign(() => ({}), { raw: (s: string) => s }),
}));
vi.mock("../../auth/security-context", () => ({
  buildSecurityContextFromSession: (session: unknown) =>
    session ? { userId: (session as { user: { id: string } }).user.id } : null,
}));
vi.mock("@/lib/authz/organization-manage-gate", () => ({
  resolveOrganizationManageCapabilities: h.resolveCaps,
}));
vi.mock("@/lib/organization-delete", () => ({
  countOrganizationDeleteBlockers: h.countBlockers,
}));
vi.mock("@/lib/organization-archive", () => ({
  isArchiveActivationEnabled: h.archiveGateEnabled,
}));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  redirect: (target: string) => {
    throw new Error(`NEXT_REDIRECT:${target}`);
  },
  usePathname: () => "/organizations/org-1/settings",
}));
// Stub the manage panel's interactive children (authClient / toast / router) —
// composition inside the panel is organization-manage-panel.test.tsx's job.
vi.mock("../../components/organization-settings-form", () => ({
  OrganizationSettingsForm: () => <div data-testid="settings-form" />,
}));
vi.mock("../../components/organization-members-manager", () => ({
  OrganizationMembersManager: () => <div data-testid="members-manager" />,
}));
vi.mock("../../components/organization-delete-danger-form", () => ({
  OrganizationDeleteDangerForm: () => <div data-testid="delete-danger-form" />,
}));
vi.mock("../../components/organization-archive-danger-form", () => ({
  OrganizationArchiveDangerForm: ({ mode }: { mode: string }) => (
    <div data-testid={`archive-danger-form-${mode}`} />
  ),
}));

import { OrganizationSettingsPage } from "../organization-settings";

const ORG_ROW: { name: string; slug: string; archivedAt: Date | null } = {
  name: "Acme Inc",
  slug: "acme",
  archivedAt: null,
};
// cinatra#1942 V4 — a planted archived org (the read-only posture + the
// archived badge).
const ARCHIVED_ORG_ROW: typeof ORG_ROW = {
  name: "Acme Inc",
  slug: "acme",
  archivedAt: new Date("2026-01-01T00:00:00.000Z"),
};
const MEMBER_ROWS = [
  { id: "m1", userId: "u1", role: "owner", name: "Jane", email: "j@x.com" },
  { id: "m2", userId: "u2", role: "member", name: "Bob", email: "b@x.com" },
];
const NO_CAPS = {
  canManageSettings: false,
  canManageMembers: false,
  canDelete: false,
  canArchive: false,
};
const ALL_CAPS = {
  canManageSettings: true,
  canManageMembers: true,
  canDelete: true,
  canArchive: false,
};
const NO_BLOCKERS = { teams: 0, activeProjects: 0, connectors: 0, dashboards: 0, agents: 0 };

// The Archived pill of an archived organization's page header (cinatra#4290):
// the components drawing (specs/app-components.html, the entity page header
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

function primeSession(userId = "u1") {
  h.getAuthSession.mockResolvedValue({ user: { id: userId } });
}

async function renderScreen(): Promise<string> {
  const ui = (await OrganizationSettingsPage({
    params: Promise.resolve({ id: "org-1" }),
  })) as ReactElement;
  return renderToStaticMarkup(ui);
}

beforeEach(() => {
  h.select.mockClear();
  h.execute.mockReset();
  h.isMember.mockReset();
  h.listTeams.mockReset();
  h.resolveCaps.mockReset();
  h.countBlockers.mockReset();
  h.getAuthSession.mockReset();
  h.archiveGateEnabled.mockReset();
  h.archiveGateEnabled.mockResolvedValue(false);
  h.state.queue = [];
});

describe("organization settings screen (#1734)", () => {
  test("non-member 404s BEFORE any org read (fail closed)", async () => {
    primeSession();
    h.isMember.mockResolvedValue(false);
    await expect(renderScreen()).rejects.toThrow(/NEXT_NOT_FOUND/);
    expect(h.select).not.toHaveBeenCalled();
    expect(h.resolveCaps).not.toHaveBeenCalled();
  });

  test("read-only member: access model only, and the privileged loaders never run", async () => {
    primeSession();
    h.isMember.mockResolvedValue(true);
    h.state.queue = [[ORG_ROW], MEMBER_ROWS];
    h.listTeams.mockResolvedValue([{ id: "t1", name: "Team A" }]);
    h.resolveCaps.mockResolvedValue(NO_CAPS);

    const html = await renderScreen();
    // The entity page h1 is the org name + kind label (spec §IX); "settings"
    // is communicated by the active Settings tab, not the heading.
    expect(html).toContain("Acme Inc");
    expect(html).toContain('data-cinatra-org-permissions="true"');
    expect(html).not.toContain("data-cinatra-org-manage");
    expect(html).not.toContain("settings-form");
    expect(html).not.toContain("delete-danger-form");
    // viewerCanManageMembers=false threading (cinatra#1510): the access-model
    // copy names the owning role — no pointer to a card this viewer can't see,
    // and no dead-end /configuration/workspace link.
    expect(html).toContain("managed by this organization");
    expect(html).not.toContain("card below");
    expect(html).not.toContain("/configuration/workspace");
    // Negative data-loading pins: no invitations read, no blocker count.
    expect(h.execute).not.toHaveBeenCalled();
    expect(h.countBlockers).not.toHaveBeenCalled();
  });

  test("manager: access model + manage panel, capability-gated loads run", async () => {
    primeSession();
    h.isMember.mockResolvedValue(true);
    h.state.queue = [[ORG_ROW], MEMBER_ROWS];
    h.listTeams.mockResolvedValue([]);
    h.resolveCaps.mockResolvedValue(ALL_CAPS);
    h.execute.mockResolvedValue({ rows: [] });
    h.countBlockers.mockResolvedValue(NO_BLOCKERS);

    const html = await renderScreen();
    expect(html).toContain('data-cinatra-org-permissions="true"');
    expect(html).toContain('data-cinatra-org-manage="true"');
    expect(html).toContain("settings-form");
    expect(html).toContain("members-manager");
    expect(html).toContain("delete-danger-form");
    // viewerCanManageMembers=true threading (cinatra#1510): the access-model
    // copy points at the Members & invitations card rendered below.
    expect(html).toContain("card below");
    expect(html).not.toContain("managed by this organization");
    expect(html).not.toContain("/configuration/workspace");
    expect(h.execute).toHaveBeenCalledTimes(1);
    expect(h.countBlockers).toHaveBeenCalledTimes(1);
  });

  test("deleted org (membership row without an org row) 404s", async () => {
    primeSession();
    h.isMember.mockResolvedValue(true);
    h.state.queue = [[], MEMBER_ROWS];
    h.listTeams.mockResolvedValue([]);
    await expect(renderScreen()).rejects.toThrow(/NEXT_NOT_FOUND/);
  });
});

describe("archived org read-only posture (cinatra#1942 V4)", () => {
  test("planted archived org: header shows the Archived badge, and the manage panel renders read-only (fieldsets disabled + note)", async () => {
    primeSession();
    h.isMember.mockResolvedValue(true);
    h.state.queue = [[ARCHIVED_ORG_ROW], MEMBER_ROWS];
    h.listTeams.mockResolvedValue([]);
    h.resolveCaps.mockResolvedValue(ALL_CAPS);
    h.execute.mockResolvedValue({ rows: [] });
    h.countBlockers.mockResolvedValue(NO_BLOCKERS);

    const html = await renderScreen();
    expect(html).toContain("Archived");
    expect(html).toContain("Read-only — this organization is archived.");
    expect(html).toMatch(/<fieldset[^>]*disabled/);
    // The inert hardening: the whole subtree is non-interactive, not just
    // native form controls.
    expect(html).toMatch(/<fieldset[^>]*inert/);
  });

  test("active org: no Archived badge, no read-only note, fieldsets NOT disabled/inert", async () => {
    primeSession();
    h.isMember.mockResolvedValue(true);
    h.state.queue = [[ORG_ROW], MEMBER_ROWS];
    h.listTeams.mockResolvedValue([]);
    h.resolveCaps.mockResolvedValue(ALL_CAPS);
    h.execute.mockResolvedValue({ rows: [] });
    h.countBlockers.mockResolvedValue(NO_BLOCKERS);

    const html = await renderScreen();
    expect(html).not.toContain("Read-only — this organization is archived.");
    expect(html).not.toMatch(/<fieldset[^>]*disabled/);
    expect(html).not.toMatch(/<fieldset[^>]*inert/);
  });

  test("the header draws the roster's Archived pill with the archive box, never the cross (cinatra#4290)", async () => {
    primeSession();
    h.isMember.mockResolvedValue(true);
    h.state.queue = [[ARCHIVED_ORG_ROW], MEMBER_ROWS];
    h.listTeams.mockResolvedValue([]);
    h.resolveCaps.mockResolvedValue(NO_CAPS);

    const pill = headerArchivedPill(await renderScreen());
    expect(pill).toContain('data-lifecycle="archived"');
    expect(pill).toContain(BOX_GLYPH_A);
    expect(pill).toContain(BOX_GLYPH_B);
    expect(pill).not.toContain(CROSS_GLYPH_A);
  });

  test("an active organization draws no lifecycle pill in its header (cinatra#4290)", async () => {
    primeSession();
    h.isMember.mockResolvedValue(true);
    h.state.queue = [[ORG_ROW], MEMBER_ROWS];
    h.listTeams.mockResolvedValue([]);
    h.resolveCaps.mockResolvedValue(NO_CAPS);

    const html = await renderScreen();
    expect(html).not.toContain('data-slot="lifecycle-badge"');
  });
});

describe("archive/unarchive control (cinatra#1942 V5)", () => {
  const ARCHIVE_CAPS = { ...ALL_CAPS, canArchive: true };

  function primeManager(orgRowToUse: typeof ORG_ROW) {
    primeSession();
    h.isMember.mockResolvedValue(true);
    h.state.queue = [[orgRowToUse], MEMBER_ROWS];
    h.listTeams.mockResolvedValue([]);
    h.execute.mockResolvedValue({ rows: [] });
    h.countBlockers.mockResolvedValue(NO_BLOCKERS);
  }

  test("active org + canArchive + gate ON → the Archive card renders", async () => {
    primeManager(ORG_ROW);
    h.resolveCaps.mockResolvedValue(ARCHIVE_CAPS);
    h.archiveGateEnabled.mockResolvedValue(true);

    const html = await renderScreen();
    expect(html).toContain("archive-danger-form-archive");
    expect(html).not.toContain("archive-danger-form-unarchive");
  });

  test("active org + canArchive + gate OFF → NO Archive card (no dead button pre-flip)", async () => {
    primeManager(ORG_ROW);
    h.resolveCaps.mockResolvedValue(ARCHIVE_CAPS);
    h.archiveGateEnabled.mockResolvedValue(false);

    const html = await renderScreen();
    expect(html).not.toContain("archive-danger-form-archive");
    expect(html).not.toContain("archive-danger-form-unarchive");
  });

  test("archived org + canArchive → the Unarchive card renders WITHOUT consulting the gate (Decision 2 asymmetry)", async () => {
    primeManager(ARCHIVED_ORG_ROW);
    h.resolveCaps.mockResolvedValue(ARCHIVE_CAPS);

    const html = await renderScreen();
    expect(html).toContain("archive-danger-form-unarchive");
    expect(html).not.toContain("archive-danger-form-archive");
    // Recovery is never gate-checked — the gate read must not even run.
    expect(h.archiveGateEnabled).not.toHaveBeenCalled();
  });

  test("no canArchive → no card, and the gate read never runs (negative loader pin)", async () => {
    primeManager(ORG_ROW);
    h.resolveCaps.mockResolvedValue(ALL_CAPS); // canArchive: false

    const html = await renderScreen();
    expect(html).not.toContain("archive-danger-form");
    expect(h.archiveGateEnabled).not.toHaveBeenCalled();
  });
});
