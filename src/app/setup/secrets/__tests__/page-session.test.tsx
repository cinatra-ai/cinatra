/**
 * The Secrets page asks for an administrator before it reads a setting itself,
 * and its key field is always blank. The layout's step list is not part of it.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";

const requireAuthSession = vi.fn();
const getNangoStatus = vi.fn();
const getNangoSettings = vi.fn();
const getNangoSettingsEnvManaged = vi.fn();

vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  },
}));
vi.mock("@/lib/auth-session", () => ({
  requireAuthSession: () => requireAuthSession(),
  isPlatformAdmin: (session: { user: { role?: string } }) => session.user.role === "admin",
}));
vi.mock("@/app/campaigns/actions", () => ({
  saveNangoConnectionAction: vi.fn(),
}));
vi.mock("@/lib/setup-wizard", () => ({
  getSetupWizardSteps: vi.fn().mockResolvedValue([]),
  getFirstIncompleteStep: vi.fn().mockReturnValue(null),
}));
vi.mock("@/lib/nango-system", () => ({
  getNangoStatus: () => getNangoStatus(),
  getNangoSettings: () => getNangoSettings(),
  getNangoSettingsEnvManaged: () => getNangoSettingsEnvManaged(),
}));

const stay = { searchParams: Promise.resolve({ stay: "1" }) };

beforeEach(() => {
  vi.clearAllMocks();
  requireAuthSession.mockResolvedValue({ user: { id: "operator", role: "admin" } });
  getNangoStatus.mockReturnValue({ status: "connected", detail: "" });
  getNangoSettingsEnvManaged.mockReturnValue({ secretKey: false, serverUrl: false });
  getNangoSettings.mockReturnValue({ secretKey: "value-on-file", serverUrl: "https://example.test" });
});

describe("SetupSecretsPage — administrator and key field", () => {
  const pageReadsNoSetting = () => {
    expect(getNangoStatus).not.toHaveBeenCalled();
    expect(getNangoSettings).not.toHaveBeenCalled();
    expect(getNangoSettingsEnvManaged).not.toHaveBeenCalled();
  };

  it("sends a caller without a session to sign in, and the page reads no setting", async () => {
    requireAuthSession.mockRejectedValue(new Error("NEXT_REDIRECT:/sign-in"));
    const { default: SetupSecretsPage } = await import("../page");
    const outcome = await SetupSecretsPage(stay).then(
      () => "rendered",
      (error: Error) => error.message,
    );
    expect(outcome).toBe("NEXT_REDIRECT:/sign-in");
    pageReadsNoSetting();
  });

  it("tells a member who is no administrator so in place: no redirect, no form, nothing read", async () => {
    requireAuthSession.mockResolvedValue({ user: { id: "member", role: "user" } });
    const { default: SetupSecretsPage } = await import("../page");
    const html = renderToStaticMarkup((await SetupSecretsPage(stay)) as ReactElement);
    expect(html).toContain("An administrator completes this step");
    expect(html).not.toContain("<form");
    expect(html).not.toContain("https://example.test");
    pageReadsNoSetting();
  });

  it("renders the key field blank when a key is on file, and says that blank keeps it", async () => {
    const { default: SetupSecretsPage } = await import("../page");
    const html = renderToStaticMarkup((await SetupSecretsPage(stay)) as ReactElement);
    expect(html).not.toContain("value-on-file");
    const field = html.match(/<input[^>]*name="secretKey"[^>]*>/)?.[0];
    expect(field).toBeDefined();
    expect(field?.match(/\svalue="([^"]*)"/)?.[1] ?? "").toBe("");
    expect(html).toContain("Leave blank to keep the current saved key.");
  });
});
