// @vitest-environment jsdom
/** cinatra#5375: the two email safety texts name no campaign. */
import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("@/lib/auth-session", () => ({ requireAdminSession: vi.fn(async () => ({})) }));
vi.mock("@/lib/email-system", () => ({
  getEmailSystemDevelopmentSettings: () => ({ developmentModeEnabled: false, overrideRecipientEmail: "" }),
}));
vi.mock("@/components/settings-tab-nav", () => ({ SettingsTabNav: () => null }));
vi.mock("../save-development-form", () => ({
  SaveEmailSafetyForm: ({ children }: { children: ReactNode }) => <form>{children}</form>,
}));
vi.mock("../tunnel-tab", () => ({ TunnelTabContent: () => null }));
vi.mock("../extensions-tab", () => ({ ExtensionsTabContent: () => null }));

import SettingsDevelopmentPage from "../page";

// jsdom has none, and the checkbox measures itself.
vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});

const NOTICE =
  "Email safety administration are only used in development mode. In production, outgoing emails are delivered to their stored recipient addresses without any override. The form below is read-only.";
const DESCRIPTION =
  "In development mode, outgoing emails are redirected to one override address instead of the stored recipient addresses.";

it("shows both texts outside development mode", async () => {
  vi.stubEnv("CINATRA_RUNTIME_MODE", "production");
  render(await SettingsDevelopmentPage({}));
  expect(screen.getByText(NOTICE)).toBeTruthy();
  expect(screen.getByText(DESCRIPTION)).toBeTruthy();
});

it("shows only the description in development mode", async () => {
  vi.stubEnv("CINATRA_RUNTIME_MODE", "development");
  render(await SettingsDevelopmentPage({}));
  expect(screen.queryByText(NOTICE)).toBeNull();
  expect(screen.getByText(DESCRIPTION)).toBeTruthy();
});
