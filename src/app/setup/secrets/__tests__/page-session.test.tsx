/**
 * The Secrets step asks for a session, like the key, name and model steps, and
 * its key field is always blank.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";

const requireAuthSession = vi.fn();
const getNangoSettings = vi.fn();

vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  },
}));
vi.mock("@/lib/auth-session", () => ({
  requireAuthSession: () => requireAuthSession(),
}));
vi.mock("@/app/campaigns/actions", () => ({
  saveNangoConnectionAction: vi.fn(),
}));
vi.mock("@/lib/setup-wizard", () => ({
  getSetupWizardSteps: vi.fn().mockResolvedValue([]),
  getFirstIncompleteStep: vi.fn().mockReturnValue(null),
}));
vi.mock("@/lib/nango-system", () => ({
  getNangoStatus: () => ({ status: "connected", detail: "" }),
  getNangoSettings: () => getNangoSettings(),
  getNangoSettingsEnvManaged: () => ({ secretKey: false, serverUrl: false }),
}));

const stay = { searchParams: Promise.resolve({ stay: "1" }) };

beforeEach(() => {
  vi.clearAllMocks();
  requireAuthSession.mockResolvedValue({ user: { id: "operator" } });
  getNangoSettings.mockReturnValue({ secretKey: "value-on-file", serverUrl: "https://example.test" });
});

describe("SetupSecretsPage — session and key field", () => {
  it("sends a caller without a session to sign in and reads no setting", async () => {
    requireAuthSession.mockRejectedValue(new Error("NEXT_REDIRECT:/sign-in"));
    const { default: SetupSecretsPage } = await import("../page");
    const outcome = await SetupSecretsPage(stay).then(
      () => "rendered",
      (error: Error) => error.message,
    );
    expect(outcome).toBe("NEXT_REDIRECT:/sign-in");
    expect(getNangoSettings).not.toHaveBeenCalled();
  });

  it("renders the key field blank when a key is on file, and says that blank keeps it", async () => {
    const { default: SetupSecretsPage } = await import("../page");
    const html = renderToStaticMarkup((await SetupSecretsPage(stay)) as ReactElement);
    expect(html).not.toContain("value-on-file");
    expect(html).toMatch(/<input[^>]*name="secretKey"[^>]*>/);
    expect(html).toContain("Leave blank to keep the current saved key.");
  });
});
