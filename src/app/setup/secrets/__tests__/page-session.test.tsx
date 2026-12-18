/**
 * The Secrets page asks for an administrator, by the save action's own rule,
 * before it reads a setting itself, and its key field is always blank. The layout's step list is not part of it.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";

const requireActorContext = vi.fn();
const getNangoStatus = vi.fn();
const getNangoSettings = vi.fn();
const getNangoSettingsEnvManaged = vi.fn();

vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  },
}));
vi.mock("@/lib/auth-session", () => ({
  requireActorContext: () => requireActorContext(),
}));
// The rule itself (isOrgAdmin) is the real one; only what its module loads beside it is replaced.
vi.mock("@cinatra-ai/connectors-catalog/descriptors.mjs", () => ({
  getConnectorDescriptorByPackageId: () => undefined,
  CONNECTOR_DESCRIPTORS: [],
  listConnectorDescriptors: () => [],
}));
vi.mock("@/lib/connector-access-resolver", () => ({
  resolveConnectorCanonicalAccessSync: () => ({ status: "absent" }),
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
  requireActorContext.mockResolvedValue({ platformRole: "platform_admin" });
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
    requireActorContext.mockRejectedValue(new Error("NEXT_REDIRECT:/sign-in"));
    const { default: SetupSecretsPage } = await import("../page");
    const outcome = await SetupSecretsPage(stay).then(
      () => "rendered",
      (error: Error) => error.message,
    );
    expect(outcome).toBe("NEXT_REDIRECT:/sign-in");
    pageReadsNoSetting();
  });

  it("tells a member who is no administrator so in place: no redirect, no form, nothing read", async () => {
    requireActorContext.mockResolvedValue({ orgRole: "member", platformRole: "member" });
    const { default: SetupSecretsPage } = await import("../page");
    const html = renderToStaticMarkup((await SetupSecretsPage(stay)) as ReactElement);
    expect(html).toContain("An administrator completes this step");
    expect(html).not.toContain("<form");
    // The notice is the shared Alert; it carries the registered surface marker `alert`.
    expect(html).toMatch(/<div[^>]*data-slot="alert"[^>]*data-conformance-id="alert"[^>]*>/);
    expect(html).not.toContain('data-conformance-id="form"');
    expect(html).not.toContain("https://example.test");
    pageReadsNoSetting();
  });

  it.each([
    ["an owner of the organization", { orgRole: "org_owner" }],
    ["an admin of the organization", { orgRole: "org_admin" }],
    ["a platform admin", { orgRole: "member", platformRole: "platform_admin" }],
  ])("gives the form to %s, who may save it", async (_who, actor) => {
    requireActorContext.mockResolvedValue(actor);
    const { default: SetupSecretsPage } = await import("../page");
    const html = renderToStaticMarkup((await SetupSecretsPage(stay)) as ReactElement);
    expect(html).toContain("<form");
    expect(html).not.toContain("An administrator completes this step");
    // The form carries the registered surface marker `form`.
    expect(html).toMatch(/<form[^>]*data-conformance-id="form"[^>]*>/);
    expect(html).not.toContain('data-conformance-id="alert"');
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
