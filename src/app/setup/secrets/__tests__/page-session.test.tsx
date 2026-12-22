/**
 * The Secrets page asks for an administrator, by the save action's own rule,
 * before it reads a setting itself, and its key field is always blank. The layout's step list is not part of it.
 *
 * cinatra#5500: the settings are read through the connection-service setup
 * provider, so "reads no setting" means the provider is neither resolved nor
 * asked to describe the step.
 */
// Before the fix the page reads the old host reader, which no test wires:
// red-first-expect: The nango-system capability surface is not registered
import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";

const requireActorContext = vi.fn();
const getConnectionServiceSetupProvider = vi.fn();
const describeSetup = vi.fn();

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
vi.mock("../actions", () => ({
  saveConnectionServiceSetupAction: vi.fn(),
}));
vi.mock("@/lib/setup-wizard", () => ({
  getSetupWizardSteps: vi.fn().mockResolvedValue([]),
  getFirstIncompleteStep: vi.fn().mockReturnValue(null),
}));
vi.mock("@/lib/connection-service-setup", () => ({
  getConnectionServiceSetupProvider: () => getConnectionServiceSetupProvider(),
}));

const stay = { searchParams: Promise.resolve({ stay: "1" }) };

beforeEach(() => {
  vi.clearAllMocks();
  requireActorContext.mockResolvedValue({ platformRole: "platform_admin" });
  describeSetup.mockResolvedValue({
    connected: true,
    description: "Point this instance at the connection service it should use.",
    fields: [
      {
        name: "secretKey",
        label: "Secret key",
        kind: "secret",
        required: false,
        help: "Leave blank to keep the current saved key.",
      },
      { name: "serverUrl", label: "Server URL", kind: "url", required: false, value: "https://example.test" },
    ],
  });
  getConnectionServiceSetupProvider.mockReturnValue({ describe: describeSetup, save: vi.fn() });
});

describe("SetupSecretsPage — administrator and key field", () => {
  const pageReadsNoSetting = () => {
    expect(getConnectionServiceSetupProvider).not.toHaveBeenCalled();
    expect(describeSetup).not.toHaveBeenCalled();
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
    const field = html.match(/<input[^>]*name="secretKey"[^>]*>/)?.[0];
    expect(field).toBeDefined();
    expect(field?.match(/\svalue="([^"]*)"/)?.[1] ?? "").toBe("");
    expect(html).toContain("Leave blank to keep the current saved key.");
  });
});
