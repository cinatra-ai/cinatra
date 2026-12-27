// @vitest-environment jsdom
//
// cinatra#7154 — what the setup pages of Twenty, of Gmail and of the Google
// sign-in data need from the shared settings form. Every part is rendered
// through the shared setup page from a declared surface.
// red-first-pin: draws the texts, the labels and the card as before for a connector that declares none of the new parts

import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectWindowProvider, type ConnectWindowInput } from "@cinatra-ai/sdk-ui/connect-window";
import { parseSchemaConfig, type SchemaConfigSurface } from "@/lib/extension-schema-config";
import { SchemaConfigConnectorSetup } from "@/components/extensions/schema-config-connector-setup";

const refresh = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));
vi.mock("@/components/search-param-toast", () => ({ SearchParamToast: () => null }));

let container: HTMLDivElement;
let root: Root;
/** What each host action answers; an action that is not listed is refused. */
let answers: Record<string, unknown>;
let posts: Array<{ url: string; body: unknown }>;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  answers = {};
  posts = [];
  refresh.mockClear();
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    posts.push({ url, body: JSON.parse(String(init?.body ?? "{}")) });
    const id = url.split("/").pop()!;
    if (url === "/api/nango/connect/session") return new Response(JSON.stringify({ sessionToken: "session-1" }));
    if (url === "/api/nango/connections/save") return new Response("{}");
    return id in answers
      ? new Response(JSON.stringify({ result: answers[id] }))
      : new Response("{}", { status: 404 });
  });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

type SetupProps = React.ComponentProps<typeof SchemaConfigConnectorSetup>;

async function render(raw: unknown, props: Partial<SetupProps> = {}, open?: (i: ConnectWindowInput) => never) {
  const parsed = parseSchemaConfig(raw);
  expect(parsed).toMatchObject({ ok: true });
  const { surface } = parsed as { surface: SchemaConfigSurface };
  await act(async () => {
    root.render(
      <ConnectWindowProvider open={open ?? null}>
        <SchemaConfigConnectorSetup
          displayName="Fixture"
          installId="i1"
          packageName="@acme/fixture-connector"
          surface={surface}
          isAdmin
          initialValues={{}}
          connected={false}
          crumbTrail={null}
          {...props}
        />
      </ConnectWindowProvider>,
    );
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const button = (label: string) =>
  [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);
const input = (name: string) => container.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
const card = () => container.querySelector<HTMLElement>('[data-slot="connection-status-card"]')!;

describe("the shared settings form — links inside texts", () => {
  it("draws a link in a field's help text, in an advisory and in Help", async () => {
    answers.ready = { ready: false };
    const text = "Save the [Google OAuth data](/connectors/acme/oauth/setup) from the [Console](https://console.example.com/a?b=c).";
    await render({
      fields: [
        { kind: "text", key: "host", label: "Host", description: text },
        { kind: "advisory", label: "First", tone: "info", probeActionId: "ready", whenReady: "Done.", whenNotReady: text },
      ],
      tabs: [
        {
          id: "help",
          label: "Help",
          fields: [{ kind: "advisory", label: "How to", tone: "info", probeActionId: "ready", whenReady: "Done.", whenNotReady: text }],
        },
      ],
    });
    for (const place of ['[data-slot="field-description"]', '[data-testid="schema-config-advisory"]', '[data-testid="help-section"]']) {
      const at = container.querySelector(place)!;
      const [inside, outside] = [...at.querySelectorAll("a")];
      expect(inside?.textContent, place).toBe("Google OAuth data");
      expect(inside.getAttribute("href")).toBe("/connectors/acme/oauth/setup");
      expect(inside.hasAttribute("target")).toBe(false);
      expect(outside.getAttribute("href")).toBe("https://console.example.com/a?b=c");
      expect(outside.getAttribute("target")).toBe("_blank");
      expect(outside.getAttribute("rel")).toBe("noopener noreferrer");
      expect(at.textContent).toContain("Save the Google OAuth data from the Console.");
    }
  });

  it("makes no link of an address that is not a page of Cinatra or an https page", async () => {
    const refused = [
      "javascript:alert(1)", "data:text/html,x", "http://example.com", "//example.com/x", "/\\example.com",
      "https://name:word@example.com", "mailto:a@example.com", "https:example.com", "setup",
    ];
    await render({
      fields: [
        { kind: "text", key: "host", label: "Host", description: `[good](/ok) ${refused.map((a) => `[bad](${a})`).join(" ")}` },
      ],
    });
    const help = container.querySelector('[data-slot="field-description"]')!;
    expect([...help.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual(["/ok"]);
    for (const address of refused) expect(help.textContent).toContain(`[bad](${address})`);
  });
});

describe("the shared settings form — a Connect button that waits", () => {
  const SURFACE = {
    fields: [
      { kind: "text", key: "instanceUrl", label: "Instance URL", format: "url", placeholder: "https://crm.example.com" },
      {
        kind: "secret", key: "apiKey", label: "API key",
        placeholder: "Paste your API key", connectedPlaceholder: "Enter a new key to replace the stored one",
      },
      { kind: "advisory", label: "Not ready", tone: "warning", probeActionId: "serviceReady", whenNotReady: "Set up the service first." },
      {
        kind: "named-action", role: "connect", actionId: "connect",
        label: "Connect Twenty", connectedLabel: "Update connection", readyActionId: "serviceReady",
      },
      { kind: "named-action", role: "disconnect", actionId: "disconnect", label: "Disconnect" },
    ],
  };
  const advisory = () => container.querySelector('[data-testid="schema-config-advisory"]');

  it("stays off, with the advisory, while the answer is not ready, and when the action fails", async () => {
    answers.serviceReady = { ready: false };
    await render(SURFACE);
    expect(button("Connect Twenty")!.disabled).toBe(true);
    expect(advisory()?.textContent).toContain("Set up the service first.");

    delete answers.serviceReady;
    act(() => root.unmount());
    root = createRoot(container);
    await render(SURFACE);
    expect(button("Connect Twenty")!.disabled).toBe(true);
  });

  it("is on, without the advisory, once the answer is ready", async () => {
    answers.serviceReady = { ready: true };
    await render(SURFACE);
    expect(button("Connect Twenty")!.disabled).toBe(false);
    expect(advisory()).toBeNull();
  });

  it("carries the label and the secret's placeholder of its state, and an address field", async () => {
    answers.serviceReady = { ready: true };
    await render(SURFACE);
    expect(input("instanceUrl").type).toBe("url");
    expect(input("apiKey").placeholder).toBe("Paste your API key");

    await render(SURFACE, { connected: true });
    expect(button("Update connection")).toBeTruthy();
    expect(button("Connect Twenty")).toBeUndefined();
    expect(input("apiKey").placeholder).toBe("Enter a new key to replace the stored one");
    expect(button("Disconnect")!.disabled).toBe(false);
  });
});

describe("the shared settings form — sign-in at a provider", () => {
  const SURFACE = {
    fields: [
      { kind: "value-line", key: "email", label: "Connected as" },
      {
        kind: "nango-connect", label: "Connect", connectedLabel: "Reconnect",
        providerConfigKey: "acme-mail", readyActionId: "clientReady",
      },
      { kind: "named-action", role: "disconnect", actionId: "disconnect", label: "Disconnect" },
    ],
    tabs: [
      {
        id: "senders", label: "Senders",
        fields: [{ kind: "value-line", key: "syncedAt", label: "Last refreshed", format: "datetime" }],
      },
    ],
  };
  const signIn = { connectorKey: "acmeMail", frontendConfig: { apiURL: "https://connect.example.com" } };

  it("opens the connect window, saves the connection for the person and shows the new state", async () => {
    answers.clientReady = { ready: true };
    const seen: { input?: ConnectWindowInput; token?: string; closed?: boolean } = {};
    const open = ((given: ConnectWindowInput) => {
      seen.input = given;
      return { setSessionToken: (t: string) => { seen.token = t; }, close: () => { seen.closed = true; } };
    }) as never;
    await render(SURFACE, { signIn }, open);
    const row = container.querySelector('[data-testid="connection-actions"]')!;
    expect([...row.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Connect", "Disconnect"]);
    expect(button("Disconnect")!.disabled).toBe(true);

    await act(async () => {
      button("Connect")!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(seen.token).toBe("session-1");
    expect(seen.input?.settings).toEqual(signIn.frontendConfig);
    await act(async () => {
      await seen.input!.onConnected({ providerConfigKey: "acme-mail", connectionId: "c1" });
    });
    expect(posts.at(-1)).toEqual({
      url: "/api/nango/connections/save",
      body: { connectorKey: "acmeMail", providerConfigKey: "acme-mail", connectionId: "c1", scope: "user" },
    });
    expect(seen.closed).toBe(true);
    expect(refresh).toHaveBeenCalled();

    // The refreshed page brings the new reading; the form and the card follow it.
    const syncedAt = "2026-12-27T08:30:00.000Z";
    await render(
      SURFACE,
      { signIn: { ...signIn, connectionId: "c1" }, connected: true, initialValues: { email: "ada@example.com", syncedAt } },
      open,
    );
    expect(button("Reconnect")!.disabled).toBe(false);
    expect(button("Disconnect")!.disabled).toBe(false);
    expect(card().textContent).toContain("Connected");
    expect(card().textContent).not.toContain("Disconnected");
    expect(container.querySelector('[data-testid="value-line-email"]')!.textContent).toBe("Connected as ada@example.com");
    expect(container.querySelector('[data-testid="value-line-syncedAt"]')!.textContent).toBe(
      `Last refreshed ${new Date(syncedAt).toLocaleString()}`,
    );
  });

  it("stays off until everything it needs is there, and draws no empty line", async () => {
    const open = (() => ({ setSessionToken() {}, close() {} })) as never;
    answers.clientReady = { ready: false };
    await render(SURFACE, { signIn, initialValues: { syncedAt: "not a time" } }, open);
    expect(button("Connect")!.disabled).toBe(true);
    expect(container.querySelector('[data-testid^="value-line-"]')).toBeNull();

    answers.clientReady = { ready: true };
    act(() => root.unmount());
    root = createRoot(container);
    await render(SURFACE, {}, open);
    expect(button("Connect")!.disabled).toBe(true);
  });
});

describe("the shared settings form — a person who is not an administrator", () => {
  const SURFACE = {
    fields: [
      { kind: "text", key: "instanceUrl", label: "Instance URL" },
      { kind: "named-action", role: "connect", actionId: "connect", label: "Connect" },
    ],
    nonAdminView: {
      connected: "Connected to {instanceUrl}. Only an administrator can change this connection.",
      notConnected: "Ask an administrator to connect a workspace.",
    },
  };
  const view = () => container.querySelector('[data-testid="non-admin-view"]')?.textContent;

  it("sees the declared text instead of the fields, and the status card", async () => {
    await render(SURFACE, { isAdmin: false });
    expect(view()).toBe("Ask an administrator to connect a workspace.");
    expect(input("instanceUrl")).toBeNull();
    expect(button("Connect")).toBeUndefined();
    expect(card()).toBeTruthy();

    await render(SURFACE, { isAdmin: false, connected: true, initialValues: { instanceUrl: "https://crm.example.com" } });
    expect(view()).toBe("Connected to https://crm.example.com. Only an administrator can change this connection.");

    await render(SURFACE, { isAdmin: false, connected: true });
    expect(view()).toBe("Only an administrator can change this connection.");
  });

  it("an administrator sees the fields", async () => {
    await render(SURFACE);
    expect(view()).toBeUndefined();
    expect(input("instanceUrl")).toBeTruthy();
  });
});

describe("the Connection status card — address and note", () => {
  const SURFACE = {
    fields: [
      { kind: "text", key: "instanceUrl", label: "Instance URL" },
      {
        kind: "status-probe", label: "Connection", actionId: "check",
        addressKey: "instanceUrl", privateAddressNote: "This address is private.",
      },
    ],
  };
  const at = (instanceUrl: string, connected = true) =>
    render(SURFACE, { connected, statusProbeActionId: "check", initialValues: { instanceUrl } });

  it("shows the address while connected, and the note only for a private address", async () => {
    await at("https://crm.example.com");
    expect(card().textContent).toContain("https://crm.example.com");
    expect(card().textContent).not.toContain("This address is private.");

    await at("http://localhost:3000");
    expect(card().textContent).toContain("http://localhost:3000");
    expect(card().textContent).toContain("This address is private.");

    // The check is refused: the card reads "Disconnected" and the address goes.
    await act(async () => {
      button("Check")!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(card().textContent).toContain("Disconnected");
    expect(card().textContent).not.toContain("http://localhost:3000");

    await at("http://localhost:3000", false);
    expect(card().textContent).not.toContain("http://localhost:3000");
  });
});

describe("a connector of today", () => {
  it("draws the texts, the labels and the card as before for a connector that declares none of the new parts", async () => {
    const text = "Paste [your] key (see Help).";
    const surface = {
      fields: [
        { kind: "text", key: "host", label: "Host", description: text },
        { kind: "secret", key: "apiKey", label: "API key" },
        { kind: "status-probe", label: "Connection", actionId: "check" },
        { kind: "named-action", role: "connect", actionId: "connect", label: "Connect" },
      ],
    };
    for (const connected of [false, true]) {
      await render(surface, { isAdmin: false, connected, statusProbeActionId: "check", initialValues: { host: "h" } });
      expect(input("host").getAttribute("type")).toBeNull();
      expect(input("apiKey").placeholder).toBe("••••••••");
      expect(button("Connect")!.disabled).toBe(false);
      const [help] = container.querySelectorAll('[data-slot="field-description"]');
      expect(help.innerHTML).toBe(text);
      expect(card().querySelectorAll("p")).toHaveLength(0);
    }
    expect(posts).toEqual([]);
  });
});
