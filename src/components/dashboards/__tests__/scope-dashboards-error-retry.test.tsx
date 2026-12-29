// @vitest-environment jsdom
//
// The error state of the Dashboards tab draws Retry on every page that shows it,
// and Retry asks the page to refresh.
import { createElement, type ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

const refresh = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh, push: () => {} }),
}));
vi.mock("@/lib/dashboards/scope-dashboards-service", () => ({
  getScopeDashboardsTabData: vi.fn(async () => {
    throw new Error("read failed");
  }),
  getPersonalDashboardsTabData: vi.fn(async () => {
    throw new Error("read failed");
  }),
}));
vi.mock("@/components/dashboards/scope-dashboards-actions", () => ({
  scopeListCandidatesAction: vi.fn(),
  scopeAddListingAction: vi.fn(),
  scopeRemoveListingAction: vi.fn(),
  scopeRequestPromotionAction: vi.fn(),
}));
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: vi.fn(async () => {
    throw new Error("read failed");
  }),
  isPlatformAdmin: () => false,
}));

import { PersonalDashboardsSection } from "@/components/dashboards/personal-dashboards-section";
import { ScopeDashboardsSection } from "@/components/dashboards/scope-dashboards-section";
import { ScopeDashboardsTabError } from "@/components/dashboards/scope-dashboards-tab";
import { buildWorkspaceDashboardsTabBody } from "@/components/dashboards/workspace-dashboards-section";

afterEach(() => {
  cleanup();
  refresh.mockReset();
  vi.restoreAllMocks();
});

const PAGES: ReadonlyArray<[string, () => Promise<ReactElement>]> = [
  ["the personal page", async () => (await PersonalDashboardsSection({ orgId: "org-1", userId: "u1" })) as ReactElement],
  [
    "a team, project or organization page",
    async () =>
      (await ScopeDashboardsSection({
        actor: { organizationId: "org-1", principalId: "u1" } as never,
        scope: { kind: "team", scopeId: "team-1", orgId: "org-1" },
        entityLabel: "Team: Growth",
      })) as ReactElement,
  ],
  ["the workspace page", async () => await buildWorkspaceDashboardsTabBody()],
];

describe("Retry on the error state of the Dashboards tab", () => {
  it.each(PAGES)("is drawn on %s whose read failed, and asks the page to refresh", async (_page, body) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    render(await body());
    expect(screen.getByText("Couldn’t load this scope’s dashboards")).toBeTruthy();
    const retry = screen.queryByRole("button", { name: "Retry" });
    // red-first-expect: Retry on the error state
    expect(retry, "Retry on the error state").not.toBeNull();
    fireEvent.click(retry!);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  // The state takes nothing from its page, so no page can leave Retry out.
  it("is drawn by the error state with nothing handed to it", () => {
    render(createElement(ScopeDashboardsTabError));
    // red-first-expect: Retry with nothing handed in
    expect(screen.queryByRole("button", { name: "Retry" }), "Retry with nothing handed in").not.toBeNull();
  });
});
