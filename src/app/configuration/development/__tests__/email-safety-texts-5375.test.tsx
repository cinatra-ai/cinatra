// @vitest-environment jsdom
/**
 * cinatra#5375: the two email safety texts name no campaign, and they say what the
 * saved checkbox does. What it does stands in `src/lib/register-email-providers.ts`
 * (`applyDevModeOverride`).
 */
import { cleanup, render } from "@testing-library/react";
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
  "The form below is read-only outside development mode. Its saved setting still applies to outgoing emails.";
const DESCRIPTION =
  'When "Override recipient email" is checked and saved, every outgoing email goes only to the override address, with no copy to anyone else. If no address is saved, the email is not sent. When it is not checked, every email goes to its own recipients.';

async function pageText(mode: string) {
  vi.stubEnv("CINATRA_RUNTIME_MODE", mode);
  return render(await SettingsDevelopmentPage({})).container.textContent;
}

it("shows both texts outside development mode", async () => {
  const text = await pageText("production");
  expect(text).toContain(NOTICE);
  expect(text).toContain(DESCRIPTION);
  expect(text).not.toMatch(/campaign/i);
});

it("shows only the description in development mode", async () => {
  const text = await pageText("development");
  expect(text).not.toContain(NOTICE);
  expect(text).toContain(DESCRIPTION);
});
