/**
 * cinatra#5500 — the Secrets step draws exactly what the connection-service
 * setup provider describes (SDK S2), and names no provider itself.
 *
 * The provider owns every text (the description, labels, help, placeholder)
 * and decides which fields are required; the page draws them, keeps a `secret`
 * field blank whatever it is given, and says the step is not available when no
 * provider is registered. The texts of the connection provider that ships the
 * step are tested in that connector.
 *
 * renderToStaticMarkup over the server component with the provider seam
 * stubbed — same convention as ../../key/__tests__/page-card-removal.test.tsx.
 */
// Before the fix the page reads the old host reader, which no test wires:
// red-first-expect: The nango-system capability surface is not registered
import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";

vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  },
}));
vi.mock("@/lib/auth-session", () => ({
  requireActorContext: vi.fn().mockResolvedValue({ platformRole: "platform_admin" }),
}));
vi.mock("@/lib/connector-policy", () => ({ isOrgAdmin: () => true }));
const saveConnectionServiceSetupAction = vi.fn();
vi.mock("../actions", () => ({
  saveConnectionServiceSetupAction: (formData: FormData) => saveConnectionServiceSetupAction(formData),
}));
vi.mock("@/lib/setup-wizard", () => ({
  getSetupWizardSteps: vi.fn().mockResolvedValue([]),
  getFirstIncompleteStep: vi.fn().mockReturnValue(null),
}));

const getConnectionServiceSetupProvider = vi.fn();
vi.mock("@/lib/connection-service-setup", () => ({
  getConnectionServiceSetupProvider: () => getConnectionServiceSetupProvider(),
}));

type Field = {
  name: string;
  label: string;
  kind: "secret" | "url" | "text";
  required: boolean;
  value?: string;
  placeholder?: string;
  help?: string;
};

const DESCRIPTION = "Point this instance at the connection service it should use.";

async function renderWith(fields: Field[], connected = false): Promise<string> {
  getConnectionServiceSetupProvider.mockReturnValue({
    describe: async () => ({ connected, description: DESCRIPTION, fields }),
    save: async () => {},
  });
  const { default: SetupSecretsPage } = await import("../page");
  return renderToStaticMarkup((await SetupSecretsPage({})) as ReactElement);
}

function inputOf(html: string, name: string): string {
  return html.match(new RegExp(`<input[^>]*name="${name}"[^>]*>`))?.[0] ?? "";
}

/** The help text rendered right after the named input, tags stripped. */
function helpAfter(html: string, name: string): string {
  const after = html.split(new RegExp(`<input[^>]*name="${name}"[^>]*>`))[1] ?? "";
  let text = after.match(/<span[^>]*>([\s\S]*?)<\/span>/)?.[1] ?? "";
  for (let prev = ""; prev !== text; ) {
    prev = text;
    text = text.replace(/<[^>]+>/g, "");
  }
  return text;
}

const SECRET: Field = { name: "secretKey", label: "Secret key", kind: "secret", required: true, help: "Where the key comes from." };
const URL_FIELD: Field = {
  name: "serverUrl",
  label: "Server URL",
  kind: "url",
  required: false,
  placeholder: "https://service.example",
  help: "Leave blank to use the default.",
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("SetupSecretsPage draws the provider's step (cinatra#5500)", () => {
  it("draws the provider's description, labels and help texts", async () => {
    const html = await renderWith([SECRET, URL_FIELD]);
    expect(html).toContain(DESCRIPTION);
    expect(html).toContain("Secret key");
    expect(html).toContain("Server URL");
    expect(helpAfter(html, "secretKey")).toBe("Where the key comes from.");
    expect(helpAfter(html, "serverUrl")).toBe("Leave blank to use the default.");
  });

  it("draws a secret field as a blank password input, never with a value, even when the provider sends one", async () => {
    const html = await renderWith([{ ...SECRET, value: "value-on-file" }]);
    const input = inputOf(html, "secretKey");
    expect(input).toMatch(/type="password"/);
    expect(input.match(/\svalue="([^"]*)"/)?.[1] ?? "").toBe("");
    expect(html).not.toContain("value-on-file");
  });

  it("draws a secret field's placeholder, and still no value", async () => {
    const html = await renderWith([{ ...SECRET, placeholder: "Paste the secret key", value: "value-on-file" }]);
    const input = inputOf(html, "secretKey");
    expect(input).toMatch(/placeholder="Paste the secret key"/);
    expect(input.match(/\svalue="([^"]*)"/)?.[1] ?? "").toBe("");
    expect(html).not.toContain("value-on-file");
  });

  it("follows the provider on whether a field is required", async () => {
    expect(inputOf(await renderWith([SECRET]), "secretKey")).toMatch(/required/);
    expect(inputOf(await renderWith([{ ...SECRET, required: false }]), "secretKey")).not.toMatch(/required/);
  });

  it("draws a url field with its stored value and placeholder", async () => {
    const html = await renderWith([{ ...URL_FIELD, value: "https://stored.example" }]);
    const input = inputOf(html, "serverUrl");
    expect(input).toMatch(/type="url"/);
    expect(input).toMatch(/value="https:\/\/stored.example"/);
    expect(input).toMatch(/placeholder="https:\/\/service.example"/);
    expect(input).not.toMatch(/required/);
  });

  it("draws a text field as a text input", async () => {
    const html = await renderWith([{ name: "region", label: "Region", kind: "text", required: true, value: "eu" }]);
    const input = inputOf(html, "region");
    expect(input).toMatch(/type="text"/);
    expect(input).toMatch(/value="eu"/);
    expect(input).toMatch(/required/);
  });

  it("forwards on when the provider says the service is connected", async () => {
    await expect(renderWith([SECRET], true)).rejects.toThrow("NEXT_REDIRECT:/");
  });

  it("says the step is not available, with no form, when no provider is registered", async () => {
    getConnectionServiceSetupProvider.mockReturnValue(null);
    const { default: SetupSecretsPage } = await import("../page");
    const html = renderToStaticMarkup((await SetupSecretsPage({})) as ReactElement);
    expect(html).toContain("This step is not available");
    expect(html).not.toContain("<form");
  });
});
