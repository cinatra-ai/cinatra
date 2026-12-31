// @vitest-environment jsdom
//
// cinatra#658 (PR-4) renderer coverage for the EXTENDED schema-config DSL:
// select (admin-only option gating), record-list (live rows + badges + per-row
// delete), banner (result-driven), advisory (probe-driven). The renderer is pure
// presentation over a FAIL-CLOSED parsed surface — these tests prove the new
// field kinds render + dispatch through the host action endpoint correctly and
// that admin-only options are HOST-gated.

import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseSchemaConfig } from "@/lib/extension-schema-config";
import { SchemaConfigConnectorForm } from "@/components/extensions/schema-config-connector-form";
import { toast } from "@/lib/cinatra-toast";
import { readFileSync } from "node:fs";
import path from "node:path";
import { retroAdditive, retroRemap } from "@/components/ui/__tests__/retro-stylesheet-rules";

// The renderer reads the app router so a successful action can refresh the
// page's SERVER half (the Sharing tab node the host composes from the live
// connection identity rows). jsdom mounts the form outside any app-router
// context, where `useRouter` throws its invariant, so it is stubbed here.
vi.mock("next/navigation", () => ({
  useRouter: () => ({
    refresh: () => {},
    push: () => {},
    replace: () => {},
    prefetch: () => {},
    back: () => {},
    forward: () => {},
  }),
}));


// Action outcomes (the form-level banner variant + per-row Done/error) toast
// via the canonical wrapper (cinatra#1109) rather than rendering an in-form
// Alert; mock it so the tests can assert the toasted static message.
vi.mock("@/lib/cinatra-toast", () => {
  const base = vi.fn();
  const t = Object.assign(base, {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
    message: vi.fn(),
    promise: vi.fn(),
    loading: vi.fn(),
    dismiss: vi.fn(),
  });
  return { toast: t, cinatraToast: t };
});

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

function surfaceOf(raw: unknown) {
  const parsed = parseSchemaConfig(raw);
  if (!parsed.ok) throw new Error(`fixture invalid: ${parsed.errors.join("; ")}`);
  return parsed.surface;
}

async function renderForm(props: React.ComponentProps<typeof SchemaConfigConnectorForm>) {
  await act(async () => {
    root.render(<SchemaConfigConnectorForm {...props} />);
  });
  // allow mount effects (advisory/record-list initial fetch) to flush
  await act(async () => {
    await Promise.resolve();
  });
}

describe("SchemaConfigConnectorForm — extended DSL (#658)", () => {
  it("select: a NON-admin never sees an admin-only option", async () => {
    const surface = surfaceOf({
      fields: [
        {
          kind: "select",
          key: "scope",
          label: "Scope",
          options: [
            { value: "global", label: "Global", adminOnly: true },
            { value: "user", label: "Personal" },
          ],
        },
      ],
    });
    await renderForm({ installId: "i1", packageName: "@x/y", surface, isAdmin: false });
    // The hidden input carries the selected value; a non-admin defaults to the
    // first VISIBLE option (user), never the admin-only "global".
    const hidden = container.querySelector<HTMLInputElement>('input[name="scope"]');
    expect(hidden?.value).toBe("user");
  });

  it("select: an admin defaults to the declared defaultValue", async () => {
    const surface = surfaceOf({
      fields: [
        {
          kind: "select",
          key: "scope",
          label: "Scope",
          defaultValue: "global",
          options: [
            { value: "global", label: "Global", adminOnly: true },
            { value: "user", label: "Personal" },
          ],
        },
      ],
    });
    await renderForm({ installId: "i1", packageName: "@x/y", surface, isAdmin: true });
    const hidden = container.querySelector<HTMLInputElement>('input[name="scope"]');
    expect(hidden?.value).toBe("global");
  });

  it("record-list: renders rows from listAction, shows badges + per-row delete", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes("listServers")) {
        return new Response(
          JSON.stringify({
            result: {
              servers: [
                { id: "s1", label: "Prod", serverUrl: "https://a", privateUrl: false, disabled: false },
                { id: "s2", label: "Local", serverUrl: "http://localhost", privateUrl: true, disabled: true },
              ],
            },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ result: { banner: "deleted" } }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);

    const surface = surfaceOf({
      fields: [
        {
          kind: "record-list",
          label: "Servers",
          listActionId: "listServers",
          deleteActionId: "deleteServer",
          emptyState: "None.",
          itemTitleKey: "label",
          itemSubtitleKey: "serverUrl",
          itemBadges: [
            { key: "privateUrl", label: "Private URL", variant: "destructive" },
            { key: "disabled", label: "Disabled", variant: "secondary" },
          ],
        },
      ],
    });
    await renderForm({ installId: "i9", packageName: "@x/y", surface });
    // flush the list fetch + state update
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const items = container.querySelectorAll('[data-testid="record-list-item"]');
    expect(items.length).toBe(2);
    // The private/disabled row shows BOTH data-driven badges; the public/enabled
    // row shows neither (truthy-gated).
    expect(container.textContent).toContain("Prod");
    expect(container.textContent).toContain("Private URL");
    expect(container.textContent).toContain("Disabled");
    // The list action was dispatched to the host endpoint with the install id.
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes("/api/extensions/i9/actions/listServers"))).toBe(true);
  });

  // cinatra#2368 (AC1: "the calendar badge names the calendar"): a badge that
  // declares showsValue renders the ROW's value at its key, keeping the schema
  // word only as the badge's accessible qualifier.
  it("record-list: a showsValue badge NAMES the row's own value, not the schema word", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes("listAppointmentSchedules")) {
        return new Response(
          JSON.stringify({
            result: {
              items: [{ id: "a1", title: "Intro call", calendarSummary: "Work", disabled: true }],
            },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ result: {} }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);

    const surface = surfaceOf({
      fields: [
        {
          kind: "record-list",
          label: "Appointment schedules",
          listActionId: "listAppointmentSchedules",
          emptyState: "None yet.",
          itemTitleKey: "title",
          itemBadges: [
            { key: "calendarSummary", label: "Calendar", variant: "outline", showsValue: true },
            { key: "disabled", label: "Disabled", variant: "secondary" },
          ],
        },
      ],
    });
    await renderForm({ installId: "i10", packageName: "@x/y", surface });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const values = Array.from(
      container.querySelectorAll('[data-testid="record-list-badge-value"]'),
    ).map((el) => el.textContent);
    // The value badge shows the calendar's own name.
    expect(values).toEqual(["Work"]);
    // The schema word survives only as the accessible qualifier, never as the
    // badge's visible text.
    const qualifiers = Array.from(container.querySelectorAll('[data-slot="badge"] .sr-only')).map(
      (el) => el.textContent,
    );
    expect(qualifiers).toEqual(["Calendar: "]);
    // The flag badge beside it is untouched: still its static schema label.
    const badges = Array.from(container.querySelectorAll('[data-slot="badge"]'));
    expect(badges).toHaveLength(2);
    expect(badges[1].textContent).toBe("Disabled");
    expect(badges[1].querySelector('[data-testid="record-list-badge-value"]')).toBeNull();
  });

  // A showsValue badge is gated on its RENDERED text, so a whitespace-only
  // value draws NO badge rather than an empty pill carrying only its
  // screen-reader qualifier.
  it("record-list: a showsValue badge with a blank value renders no badge at all", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes("listAppointmentSchedules")) {
        return new Response(
          JSON.stringify({
            result: { items: [{ id: "a1", title: "Intro call", calendarSummary: "   ", disabled: true }] },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ result: {} }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);

    const surface = surfaceOf({
      fields: [
        {
          kind: "record-list",
          label: "Appointment schedules",
          listActionId: "listAppointmentSchedules",
          emptyState: "None yet.",
          itemTitleKey: "title",
          itemBadges: [
            { key: "calendarSummary", label: "Calendar", variant: "outline", showsValue: true },
            { key: "disabled", label: "Disabled", variant: "secondary" },
          ],
        },
      ],
    });
    await renderForm({ installId: "i11", packageName: "@x/y", surface });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const badges = Array.from(container.querySelectorAll('[data-slot="badge"]'));
    expect(badges).toHaveLength(1);
    expect(badges[0].textContent).toBe("Disabled");
    expect(container.querySelectorAll('[data-testid="record-list-badge-value"]')).toHaveLength(0);
  });

  it("banner: an action result's variant TOASTs its static message (no in-form banner)", async () => {
    vi.mocked(toast.success).mockClear();
    const surface = surfaceOf({
      fields: [
        {
          kind: "banner",
          label: "Result",
          variants: [{ name: "saved", tone: "success", message: "Saved!" }],
        },
        { kind: "named-action", label: "Save", actionId: "createServer" },
      ],
    });
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ result: { banner: "saved" } }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);

    await renderForm({ installId: "i1", packageName: "@x/y", surface });
    // The banner field renders NOTHING inline — the outcome is a toast.
    expect(container.querySelector('[data-testid="schema-config-banner"]')).toBeNull();

    // Click the named action → result `{ banner: "saved" }` → the variant's
    // STATIC message toasts (success tone), and no inline banner ever appears.
    const btn = [...container.querySelectorAll("button")].find((b) => b.textContent === "Save");
    expect(btn).toBeTruthy();
    await act(async () => {
      btn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(toast.success).toHaveBeenCalledWith("Saved!");
    expect(container.querySelector('[data-testid="schema-config-banner"]')).toBeNull();
  });

  it("advisory: renders whenReady / whenNotReady from the probe verdict", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ result: { ready: true } }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);
    const surface = surfaceOf({
      fields: [
        {
          kind: "advisory",
          label: "API key storage",
          tone: "info",
          probeActionId: "connectionServiceReady",
          whenReady: "Keys stored securely.",
          whenNotReady: "Configure the service.",
        },
      ],
    });
    await renderForm({ installId: "i1", packageName: "@x/y", surface });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const advisory = container.querySelector('[data-testid="schema-config-advisory"]');
    expect(advisory?.textContent).toContain("Keys stored securely.");
  });
});

// cinatra#782 renderer coverage for the field-kind expansion: dynamic-select-options
// (action-sourced options with loading/populate/error/empty), boolean (toggle →
// hidden true/false), number (min/max/step attrs), free-list (add → hidden JSON).
describe("SchemaConfigConnectorForm — field-kind expansion (#782)", () => {
  it("dynamic-select-options: fetches options on mount, populates the select + hidden value", async () => {
    const seenUrls: string[] = [];
    const fetchMock = vi.fn(async (url: string) => {
      seenUrls.push(String(url));
      return new Response(
        JSON.stringify({ result: { options: [{ value: "gpt-5.5", label: "GPT-5.5" }, { value: "gpt-5-mini", label: "GPT-5 mini" }] } }),
        { status: 200 },
      );
    });
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);
    const surface = surfaceOf({
      fields: [{ kind: "dynamic-select-options", key: "model", label: "Model", optionsAction: "listModels", defaultValue: "gpt-5-mini" }],
    });
    await renderForm({ installId: "i7", packageName: "@x/y", surface });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    // The options action was dispatched to the host endpoint with the install id.
    expect(seenUrls.some((u) => u.includes("/api/extensions/i7/actions/listModels"))).toBe(true);
    // The hidden input carries the declared defaultValue (present in fetched options).
    const hidden = container.querySelector<HTMLInputElement>('input[name="model"]');
    expect(hidden?.value).toBe("gpt-5-mini");
    // No loading/error state remains.
    expect(container.querySelector('[data-testid="dynamic-select-loading"]')).toBeNull();
    expect(container.querySelector('[data-testid="dynamic-select-error"]')).toBeNull();
  });

  // cinatra#2762: a failing options action must NOT take the field's declared
  // guidance away, and must NOT print the raw server text into the form. Before
  // this contract the field rendered the dispatch error in place of its own
  // placeholder, so a connector whose actions were unreachable read as broken
  // and lost its next step.
  it("dynamic-select-options: an options failure KEEPS the declared placeholder and never prints the raw error", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            error: 'No registered UI action "listModels" for "@x/y".',
          }),
          { status: 404 },
        ),
    );
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);
    const surface = surfaceOf({
      fields: [
        {
          kind: "dynamic-select-options",
          key: "model",
          label: "Model",
          optionsAction: "listModels",
          placeholder: "No connected models yet.",
        },
      ],
    });
    await renderForm({ installId: "i7", packageName: "@x/y", surface });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    // The declared placeholder still renders.
    expect(container.querySelector('[data-testid="dynamic-select-empty"]')?.textContent).toContain(
      "No connected models yet.",
    );
    // The failure is reported, but only as bounded, non-technical copy.
    const errorNode = container.querySelector('[data-testid="dynamic-select-error"]');
    expect(errorNode).toBeTruthy();
    expect(errorNode?.textContent).not.toContain("No registered UI action");
    expect(errorNode?.textContent).not.toContain("@x/y");
    // The whole field never leaks the raw dispatch text.
    expect(container.textContent).not.toContain("No registered UI action");
    // The hidden input carries no value on error.
    expect(container.querySelector<HTMLInputElement>('input[name="model"]')?.value).toBe("");
  });

  it("dynamic-select-options: normalizes the action result fail-closed (drops non-string + duplicate options)", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            result: {
              options: [
                { value: "gpt-5.5", label: "GPT-5.5" },
                { value: 123, label: "bad-value-type" }, // non-string value → dropped
                { value: "no-label" }, // missing label → dropped
                { value: "gpt-5.5", label: "GPT-5.5 dup" }, // duplicate value → dropped
                { value: "gpt-5-mini", label: "GPT-5 mini" },
              ],
            },
          }),
          { status: 200 },
        ),
    );
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);
    const surface = surfaceOf({
      fields: [{ kind: "dynamic-select-options", key: "model", label: "Model", optionsAction: "listModels" }],
    });
    await renderForm({ installId: "i7", packageName: "@x/y", surface });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    // Only valid, de-duped options survive; the hidden value defaults to the first.
    expect(container.querySelector<HTMLInputElement>('input[name="model"]')?.value).toBe("gpt-5.5");
    // The dropped bad entries never appear as text.
    expect(container.textContent).not.toContain("bad-value-type");
    expect(container.textContent).not.toContain("GPT-5.5 dup");
  });

  it("dynamic-select-options: renders the empty state when the action returns no options", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ result: { options: [] } }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);
    const surface = surfaceOf({
      fields: [{ kind: "dynamic-select-options", key: "model", label: "Model", optionsAction: "listModels", placeholder: "No models" }],
    });
    await renderForm({ installId: "i7", packageName: "@x/y", surface });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="dynamic-select-empty"]')?.textContent).toContain("No models");
  });

  it("boolean: the hidden input reflects the toggle state", async () => {
    const surface = surfaceOf({ fields: [{ kind: "boolean", key: "allowNetwork", label: "Allow network", defaultValue: true }] });
    await renderForm({ installId: "i1", packageName: "@x/y", surface });
    const hidden = container.querySelector<HTMLInputElement>('input[name="allowNetwork"]');
    expect(hidden?.value).toBe("true");
    // Only the hidden input carries a name — the visible checkbox must be nameless.
    const named = container.querySelectorAll('[name="allowNetwork"]');
    expect(named.length).toBe(1);
    expect(named.item(0)?.getAttribute("type")).toBe("hidden");
    // Untick the checkbox → hidden flips to "false".
    const toggle = container.querySelector<HTMLButtonElement>('[role="checkbox"]');
    expect(toggle).toBeTruthy();
    await act(async () => {
      toggle!.click();
      await Promise.resolve();
    });
    expect(container.querySelector<HTMLInputElement>('input[name="allowNetwork"]')?.value).toBe("false");
  });

  it("number: renders a numeric input carrying min/max/step + the default", async () => {
    const surface = surfaceOf({ fields: [{ kind: "number", key: "pids", label: "PID limit", min: 1, max: 4096, step: 1, defaultValue: 512 }] });
    await renderForm({ installId: "i1", packageName: "@x/y", surface });
    const input = container.querySelector<HTMLInputElement>('input[name="pids"]');
    expect(input?.type).toBe("number");
    expect(input?.getAttribute("min")).toBe("1");
    expect(input?.getAttribute("max")).toBe("4096");
    expect(input?.getAttribute("step")).toBe("1");
    expect(input?.value).toBe("512");
  });

  it("free-list: adding an entry serializes the non-empty list as JSON in the hidden input", async () => {
    const surface = surfaceOf({ fields: [{ kind: "free-list", key: "hosts", label: "Egress hosts", itemLabel: "host" }] });
    await renderForm({ installId: "i1", packageName: "@x/y", surface });
    // The single named element is the hidden JSON carrier; visible entry inputs are nameless.
    const named = container.querySelectorAll('[name="hosts"]');
    expect(named.length).toBe(1);
    expect(named.item(0)?.getAttribute("type")).toBe("hidden");
    // Type into the first entry.
    const entry = container.querySelector<HTMLInputElement>('input[aria-label="host 1"]');
    expect(entry).toBeTruthy();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
      setter.call(entry!, "example.com");
      entry!.dispatchEvent(new Event("input", { bubbles: true }));
      await Promise.resolve();
    });
    const hidden = container.querySelector<HTMLInputElement>('input[name="hosts"]');
    expect(JSON.parse(hidden!.value)).toEqual(["example.com"]);
  });

  it("omitFieldKinds: a suppressed kind (Model-A status-probe → status card) is not rendered, others stay", async () => {
    const surface = surfaceOf({
      fields: [
        { kind: "status-probe", label: "Connection", actionId: "connectionStatus" },
        { kind: "secret", key: "apiKey", label: "API key" },
      ],
    });
    await renderForm({
      installId: "i1",
      packageName: "@x/y",
      surface,
      omitFieldKinds: ["status-probe"],
    });
    // The status-probe row (its only affordance is a "Check" button) is gone…
    const buttons = Array.from(container.querySelectorAll("button"));
    expect(buttons.some((b) => b.textContent?.trim() === "Check")).toBe(false);
    // …but the rest of the form still renders.
    expect(container.querySelector('input[name="apiKey"]')).toBeTruthy();
  });

  it("without omitFieldKinds the status-probe still renders inline (back-compat)", async () => {
    const surface = surfaceOf({
      fields: [{ kind: "status-probe", label: "Connection", actionId: "connectionStatus" }],
    });
    await renderForm({ installId: "i1", packageName: "@x/y", surface });
    const buttons = Array.from(container.querySelectorAll("button"));
    expect(buttons.some((b) => b.textContent?.trim() === "Check")).toBe(true);
  });
});

// Owner ruling (epic #1101, 2026-07-10): key-based schema-config connectors get
// the canonical indigo-plug Connect / red-unplug Disconnect pair (design §II
// items 7/8/15/16), driven by the connector's own `role`-tagged named actions.
describe("SchemaConfigConnectorForm — canonical Connect/Disconnect pair (#1101)", () => {
  const CONN_SURFACE = {
    fields: [
      { kind: "secret", key: "apiKey", label: "API key" },
      { kind: "named-action", label: "Connect", actionId: "saveConnection", role: "connect" },
      { kind: "named-action", label: "Disconnect", actionId: "clearConnection", role: "disconnect" },
      {
        kind: "banner",
        label: "Outcome",
        variants: [
          { name: "saved", tone: "success", message: "Saved." },
          { name: "cleared", tone: "warning", message: "Removed." },
          { name: "error", tone: "destructive", message: "It failed." },
        ],
      },
    ],
  } as const;

  const NOT_CONNECTED = [["Connect", "lucide-plug-connected"]];
  const CONNECTED = [["Disconnect", "lucide-unplug"], ["Save", "lucide-save"]];

  const rowOfButtons = () => container.querySelector<HTMLElement>('[data-testid="connection-actions"]')!;
  /** The name and the icon of each button of the row, in the order drawn. */
  const drawn = () =>
    [...rowOfButtons().querySelectorAll("button")].map((button) => [
      button.textContent?.trim(),
      [...button.querySelector("svg")!.classList].find((name) => /^lucide-(plug-connected|unplug|save)$/.test(name)),
    ]);
  const press = (testId: string) =>
    act(async () => {
      document.body.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

  /** The host answers every action like this; returns the called addresses, and adds what was sent to `sent`. */
  function answerWith(body: object | string, status = 200, sent: unknown[] = []) {
    const urls: string[] = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      urls.push(String(url));
      sent.push(JSON.parse(String(init?.body)));
      return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
    });
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);
    return urls;
  }
  const mount = (connected: boolean, surface: object = CONN_SURFACE) =>
    renderForm({ installId: "i9", packageName: "@x/y", surface: surfaceOf(surface), reading: { connected } });

  // Catches: a button that does not work now, another order, a wrong or missing icon, the left end.
  it.each([
    [false, NOT_CONNECTED],
    [true, CONNECTED],
  ])("draws only the buttons that work, at the right end (connected: %s)", async (connected, buttons) => {
    await mount(connected);
    expect(container.querySelectorAll('[data-testid="connection-actions"]')).toHaveLength(1);
    expect(drawn()).toEqual(buttons);
    // As drawn: 8px between the buttons, and the narrower space beside an icon that stands first.
    expect([...rowOfButtons().classList].sort()).toEqual(["flex", "flex-wrap", "gap-2", "justify-end", "pt-2"]);
    const icons = [...rowOfButtons().querySelectorAll("button svg")];
    expect(icons.map((icon) => icon.getAttribute("data-icon"))).toEqual(buttons.map(() => "inline-start"));
    // No other action stands on the page: every button beside the tabs is one of the row.
    const names = [...container.querySelectorAll('button:not([role="tab"])')].map((button) => button.textContent?.trim());
    expect(names).toEqual(buttons.map(([name]) => name));
  });

  // Catches: a row at the place of its first action, above a field that is declared later.
  it.each([
    [false, NOT_CONNECTED],
    [true, CONNECTED],
  ])("draws the row below every field, whatever the declared order (connected: %s)", async (connected, buttons) => {
    const [apiKey, connect, disconnect, banner] = CONN_SURFACE.fields;
    const text = { kind: "text", key: "region", label: "Region" };
    await mount(connected, { fields: [connect, apiKey, disconnect, banner, text] });
    expect(drawn()).toEqual(buttons);
    const inputs = [...container.querySelectorAll("input")];
    expect(inputs.map((field) => field.name)).toEqual(["apiKey", "region"]);
    const follows = (field: Element) => field.compareDocumentPosition(rowOfButtons()) & Node.DOCUMENT_POSITION_FOLLOWING;
    expect(inputs.every(follows)).toBe(true);
    expect(rowOfButtons().parentElement!.lastElementChild).toBe(rowOfButtons());
  });

  // Catches: a state that stays, a Save that runs another action than Connect, or one that sends the earlier values.
  it("after a connect it draws Disconnect and Save, and Save sends the changed values", async () => {
    const sent: unknown[] = [];
    const urls = answerWith({ result: { banner: "saved" } }, 200, sent);
    await mount(false);
    const key = container.querySelector<HTMLInputElement>('input[name="apiKey"]')!;
    key.value = "first";
    await press("connector-connect");
    expect(drawn()).toEqual(CONNECTED);
    key.value = "second";
    await press("connector-connect");
    expect(drawn()).toEqual(CONNECTED);
    expect(urls.filter((url) => url.includes("/api/extensions/i9/actions/saveConnection"))).toHaveLength(2);
    expect(sent).toEqual([expect.objectContaining({ apiKey: "first" }), expect.objectContaining({ apiKey: "second" })]);
  });

  const FAILURES: Array<[string, object | string, number]> = [
    ["names an error", { result: { banner: "error", message: "The key is wrong." } }, 200],
    ["names an outcome the connector does not declare", { result: { banner: "other" } }, 200],
    ["is refused", { error: "No." }, 500],
    ["is the sign-in page of a lost session", "<!DOCTYPE html><title>Sign in</title>", 200],
    ["is empty", "", 200],
    ["comes too late (408)", { error: "Request Timeout" }, 408],
    ["is the give-up of the server (504)", { error: "We stopped waiting for it." }, 504],
  ];

  // Catches: reading "the action ran" as "the action succeeded".
  it.each(FAILURES)("a connect whose answer %s leaves the buttons", async (_what, body, status) => {
    const urls = answerWith(body, status);
    await mount(false);
    await press("connector-connect");
    expect(urls).toHaveLength(1);
    expect(drawn()).toEqual(NOT_CONNECTED);
  });

  it.each(FAILURES)("a disconnect whose answer %s leaves the buttons", async (_what, body, status) => {
    const urls = answerWith(body, status);
    await mount(true);
    await press("connector-disconnect");
    await press("connector-disconnect-confirm");
    expect(urls).toHaveLength(1);
    expect(drawn()).toEqual(CONNECTED);
  });

  // Catches: reading the look of the message as the outcome.
  it.each(["warning", "info"])("an answer that names an error leaves the buttons, also when its message has the tone %s", async (tone) => {
    const banner = { ...CONN_SURFACE.fields[3], variants: [{ name: "error", tone, message: "It failed." }] };
    const surface = { fields: [...CONN_SURFACE.fields.slice(0, 3), banner] };
    answerWith({ result: { banner: "error", message: "The key is wrong." } });
    await mount(false, surface);
    await press("connector-connect");
    expect(drawn()).toEqual(NOT_CONNECTED);
    await act(() => root.unmount());
    root = createRoot(container);
    await mount(true, surface);
    await press("connector-disconnect");
    await press("connector-disconnect-confirm");
    expect(drawn()).toEqual(CONNECTED);
  });

  // Catches: a disconnect without a question.
  it("Disconnect asks first; then only Connect stands there", async () => {
    const urls = answerWith({ result: { banner: "cleared" } });
    await mount(true);
    await press("connector-disconnect");
    expect(document.body.textContent).toContain("Disconnect connector?");
    expect(urls).toEqual([]);
    await press("connector-disconnect-confirm");
    expect(urls.some((url) => url.includes("/api/extensions/i9/actions/clearConnection"))).toBe(true);
    expect(drawn()).toEqual(NOT_CONNECTED);
  });

  /** The host answers only when told: `answers[i]` answers the i-th action. */
  function heldAnswers() {
    const urls: string[] = [];
    const answers: Array<(body: object, status?: number) => Promise<void>> = [];
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      urls.push(String(url).split("/").at(-1)!);
      return new Promise<Response>((resolve) => {
        answers.push((body, status = 200) =>
          act(async () => {
            resolve(new Response(JSON.stringify(body), { status }));
            await new Promise((done) => setTimeout(done, 0));
          }));
      });
    }));
    return { urls, answers };
  }
  const off = () => [...rowOfButtons().querySelectorAll("button")].map((button) => button.disabled);
  const question = () => document.body.querySelector('[role="alertdialog"]');

  // Catches: a disconnect that starts while Save runs, so that the late answer of Save brings its buttons back.
  it.each([
    ["succeeds", { result: { banner: "saved" } }, 200],
    ["fails", { error: "No." }, 500],
  ])("while Save runs, neither button starts anything; both can be pressed once it %s", async (_how, body, status) => {
    const { urls, answers } = heldAnswers();
    await mount(true);
    await press("connector-connect");
    expect(off()).toEqual([true, true]);
    await press("connector-disconnect");
    expect(question()).toBeNull();
    await press("connector-connect");
    expect(urls).toEqual(["saveConnection"]);
    await answers[0](body, status);
    expect(drawn()).toEqual(CONNECTED);
    expect(off()).toEqual([false, false]);
    await press("connector-disconnect");
    await press("connector-disconnect-confirm");
    await answers[1]({ result: { banner: "cleared" } });
    expect(urls).toEqual(["saveConnection", "clearConnection"]);
    expect(drawn()).toEqual(NOT_CONNECTED);
    expect(off()).toEqual([false]);
  });

  // Catches: a Save that starts while the disconnect runs, after Escape has closed the question.
  it.each([
    ["succeeds", { result: { banner: "cleared" } }, 200, NOT_CONNECTED],
    ["fails", { error: "No." }, 500, CONNECTED],
  ])("while a disconnect runs, neither button starts anything; the row can be used once it %s", async (_how, body, status, after) => {
    const { urls, answers } = heldAnswers();
    await mount(true);
    await press("connector-disconnect");
    await press("connector-disconnect-confirm");
    await act(async () => {
      question()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(question()).toBeNull();
    expect(off()).toEqual([true, true]);
    await press("connector-connect");
    await press("connector-disconnect");
    expect(question()).toBeNull();
    expect(urls).toEqual(["clearConnection"]);
    await answers[0](body, status);
    expect(drawn()).toEqual(after);
    expect(off()).toEqual(after.map(() => false));
  });

  // Catches: two actions of two clicks that come before the row is drawn again.
  it("starts one action for two clicks at once", async () => {
    const { urls } = heldAnswers();
    await mount(false);
    const connect = rowOfButtons().querySelector("button")!;
    await act(async () => {
      connect.click();
      connect.click();
    });
    expect(urls).toEqual(["saveConnection"]);
    expect(off()).toEqual([true]);
  });

  // Catches: buttons that change beside a message that the person reads as an error.
  it("an answer whose message is marked as an error leaves the buttons, whatever its name", async () => {
    const banner = { ...CONN_SURFACE.fields[3], variants: [{ name: "refused", tone: "destructive", message: "Refused." }] };
    answerWith({ result: { banner: "refused" } });
    await mount(true, { fields: [...CONN_SURFACE.fields.slice(0, 3), banner] });
    await press("connector-disconnect");
    await press("connector-disconnect-confirm");
    expect(drawn()).toEqual(CONNECTED);
  });

  // Catches: an empty row where no button works.
  it("a connector with a disconnect action alone draws no row until it is connected", async () => {
    const surface = { fields: [CONN_SURFACE.fields[0], CONN_SURFACE.fields[2]] };
    await mount(false, surface);
    expect(rowOfButtons()).toBeNull();
    await act(() => root.unmount());
    root = createRoot(container);
    await mount(true, surface);
    expect(drawn()).toEqual([CONNECTED[0]]);
  });

  // Catches: "Save" where the button adds one more connection.
  // red-first-pin: a connector without a disconnect action keeps its Connect
  it("a connector without a disconnect action keeps its Connect", async () => {
    await mount(true, { fields: [CONN_SURFACE.fields[0], CONN_SURFACE.fields[1]] });
    expect(drawn()).toEqual(NOT_CONNECTED);
  });

  it("a role-less named-action still renders as its own plain button (back-compat)", async () => {
    const surface = surfaceOf({
      fields: [
        { kind: "named-action", label: "Connect", actionId: "saveConnection", role: "connect" },
        { kind: "named-action", label: "Save skills administration", actionId: "saveSkillsSettings" },
      ],
    });
    await renderForm({ installId: "i1", packageName: "@x/y", surface, reading: { connected: false } });
    // The role-less action is NOT inside the connection-actions row.
    const row = container.querySelector('[data-testid="connection-actions"]');
    expect(row?.textContent).not.toContain("Save skills administration");
    const plain = [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Save skills administration");
    expect(plain).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// cinatra#2357 — the three #2382-review closures this component owns.
//
//   1. state forwarding is UNIFIED: it used to be `aside`-gated, so a
//      probe-less connector handed `conformanceState="loading"` rendered its
//      fields as if nothing were pending, while the custom config-tab panel
//      honoured the same prop unconditionally.
//   2. `setupFooter` no longer stays live under the loading / error
//      treatments, which replace the setup body it belongs to.
//   3. `collectFormInputs`' `origin` is REQUIRED — the document-wide fallback
//      (reachable only through an `undefined` argument no caller ever passed)
//      is gone, so the cross-form leak it re-enabled cannot come back.
// ---------------------------------------------------------------------------

describe("SchemaConfigConnectorForm — §II state treatments (cinatra#2357)", () => {
  const STATE_SURFACE = {
    fields: [
      { kind: "text", key: "apiKey", label: "API key" },
      { kind: "named-action", label: "Connect", actionId: "saveConnection", role: "connect" },
    ],
  };

  it("honours a non-ready state WITHOUT an aside — the probe-less shape too", async () => {
    const surface = surfaceOf(STATE_SURFACE);
    await renderForm({
      installId: "i1",
      packageName: "@x/y",
      surface,
      conformanceState: "loading",
      sharingTab: <p data-testid="host-sharing">sharing</p>,
    });
    const root = container.querySelector(
      '[data-conformance-id="connector-setup"][data-state="loading"]',
    );
    // Pre-fix this surface did not render at all without an aside.
    expect(root).toBeTruthy();
    expect(root!.querySelector('[data-slot="connector-setup-loading"]')).toBeTruthy();
    // The body is genuinely REPLACED, not merely annotated.
    expect(container.querySelector('input[name="apiKey"]')).toBeNull();
    expect(container.querySelector('[data-testid="connector-connect"]')).toBeNull();
  });

  it("honours the error state WITHOUT an aside", async () => {
    const surface = surfaceOf(STATE_SURFACE);
    await renderForm({
      installId: "i1",
      packageName: "@x/y",
      surface,
      conformanceState: "error",
    });
    const root = container.querySelector(
      '[data-conformance-id="connector-setup"][data-state="error"]',
    );
    expect(root).toBeTruthy();
    expect(root!.querySelector('[data-slot="connector-setup-error"]')).toBeTruthy();
    expect(container.querySelector('input[name="apiKey"]')).toBeNull();
  });

  it("keeps the single-column shape when READY and asideless (no empty right column)", async () => {
    const surface = surfaceOf(STATE_SURFACE);
    await renderForm({ installId: "i1", packageName: "@x/y", surface });
    // No two-column grid is mounted at all — the surface id belongs to
    // ConnectorSetupColumns, which only the aside/non-ready shapes render.
    expect(container.querySelector('[data-conformance-id="connector-setup"]')).toBeNull();
    expect(container.querySelector('input[name="apiKey"]')).toBeTruthy();
  });

  it("keeps the Sharing panel live under loading and error — it is not part of the setup body", async () => {
    // Sharing is the fixed SECOND TAB (cinatra#3374), a panel of its own: §II's
    // loading / error treatments replace the SETUP body, and the sharing panels
    // are no longer part of it. The Setup body itself is still replaced.
    const surface = surfaceOf(STATE_SURFACE);
    const sharing = <p data-testid="host-sharing">sharing</p>;
    for (const state of ["loading", "error", "ready"] as const) {
      await renderForm({
        installId: "i1",
        packageName: "@x/y",
        surface,
        conformanceState: state,
        sharingTab: sharing,
      });
      expect(container.querySelector('[data-testid="host-sharing"]')).toBeTruthy();
      const setupPanel = container.querySelectorAll('[role="tabpanel"]')[0];
      expect(setupPanel.querySelector('[data-testid="host-sharing"]')).toBeNull();
    }
  });
});

describe("SchemaConfigConnectorForm — action input scoping (cinatra#2357 / #2382)", () => {
  // NOTE on what each half proves. The BEHAVIOURAL test below guards the
  // `closest()` scoping that #2382 introduced — it was already green before
  // this stage, because every caller already passed an origin. What #2357
  // changed is the TYPE: the optional parameter and its document-wide branch
  // are gone, so no future call site can opt back into the leak. Only a source
  // assertion can fail on that, and it lives beside the other source contracts
  // in src/components/__tests__/schema-config-connector-form.test.tsx.
  it("submits ONLY the triggering form's own fields when two forms share a page", async () => {
    const bodies: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        bodies.push(String(init?.body ?? ""));
        return new Response(JSON.stringify({ result: {} }), { status: 200 });
      }) as unknown as typeof fetch,
    );

    const first = surfaceOf({
      fields: [
        { kind: "text", key: "firstOnlyKey", label: "First" },
        { kind: "named-action", label: "Save first", actionId: "saveFirst" },
      ],
    });
    const second = surfaceOf({
      fields: [
        { kind: "text", key: "secondOnlyKey", label: "Second" },
        { kind: "named-action", label: "Save second", actionId: "saveSecond" },
      ],
    });
    await act(async () => {
      root.render(
        <>
          <SchemaConfigConnectorForm installId="i1" packageName="@x/first" surface={first} />
          <SchemaConfigConnectorForm installId="i2" packageName="@x/second" surface={second} />
        </>,
      );
    });
    // Seed a distinguishable value in EACH form.
    const inputs = container.querySelectorAll<HTMLInputElement>("input[name]");
    for (const input of inputs) input.value = `v-${input.name}`;

    const trigger = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Save second",
    );
    expect(trigger).toBeTruthy();
    await act(async () => {
      trigger!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(bodies).toHaveLength(1);
    const payload = JSON.parse(bodies[0]) as Record<string, string>;
    // The SECOND form's own field, and none of the first form's — the
    // document-wide scan this replaced would have submitted `firstOnlyKey`
    // because that form is mounted first.
    expect(payload).toEqual({ secondOnlyKey: "v-secondOnlyKey" });
    expect(Object.keys(payload)).not.toContain("firstOnlyKey");
  });
});

// ---------------------------------------------------------------------------
// cinatra#3231 — the record-list field on the connector setup page: the Empty
// state per the ratified drawing's Empty state component ("Use whenever a list,
// table, or section has zero content. Always include a single primary action
// button — never just empty text."), the per-row delete through an AlertDialog
// (connectors surface §II: "opens an AlertDialog on the --paper ground with a
// strong hairline header rule — a Cancel outline beside the red … confirm —
// never a bare browser prompt"), and a field header that carries the label and
// nothing else (no control the drawing does not give).
// ---------------------------------------------------------------------------

describe("SchemaConfigConnectorForm — record-list empty state, delete confirm, header (cinatra#3231)", () => {
  const RECORD_LIST_WITH_DETAIL = {
    kind: "record-list",
    label: "Appointment schedules",
    listActionId: "listItems",
    deleteActionId: "deleteItem",
    emptyState: "No appointment schedules yet.",
    emptyStateDetail: { helper: "Paste a booking page link below to add one.", actionLabel: "Add a schedule" },
    itemTitleKey: "title",
    itemBadges: [],
  };
  const RECORD_LIST_HEADLINE_ONLY = {
    kind: "record-list",
    label: "Registered servers",
    listActionId: "listItems",
    deleteActionId: "deleteItem",
    emptyState: "No external MCP servers registered yet.",
    itemTitleKey: "title",
    itemBadges: [],
  };
  const ADD_FORM = [
    { kind: "text", key: "bookingPageUrl", label: "Booking page URL", required: true },
    { kind: "named-action", label: "Add schedule", actionId: "addItem" },
  ];

  function listFetch(rows: Array<Record<string, unknown>>, seen: string[] = []) {
    const fetchMock = vi.fn(async (url: string) => {
      seen.push(String(url));
      if (String(url).includes("/actions/listItems")) {
        return new Response(JSON.stringify({ result: { items: rows } }), { status: 200 });
      }
      return new Response(JSON.stringify({ result: {} }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);
    return seen;
  }

  async function flushList() {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  it("(a) zero rows render the Empty primitive's media slot, headline and helper under the record-list-empty hook — not a bare description line", async () => {
    listFetch([]);
    const surface = surfaceOf({ fields: [RECORD_LIST_WITH_DETAIL, ...ADD_FORM] });
    await renderForm({ installId: "i1", packageName: "@x/y", surface });
    await flushList();
    const empty = container.querySelector<HTMLElement>('[data-testid="record-list-empty"]');
    expect(empty).toBeTruthy();
    expect(empty!.closest('[data-slot="empty"]')).toBeTruthy();
    expect(empty!.querySelector('[data-slot="empty-icon"][data-variant="icon"]')).toBeTruthy();
    expect(empty!.querySelector('[data-slot="empty-title"]')?.textContent).toBe("No appointment schedules yet.");
    expect(empty!.querySelector('[data-slot="empty-description"]')?.textContent).toBe(
      "Paste a booking page link below to add one.",
    );
    // 14px headline over a 12px helper. The headline is the stock title:
    // it holds the stock size class, and the retro stylesheet gives that
    // class the 14px size. The helper sets its 12px size at the call site.
    expect(empty!.querySelector('[data-slot="empty-title"]')!.className).toMatch(/(^|\s)text-lg(\s|$)/);
    expect(retroRemap("empty-title", "text-lg")).toContain("font-size: var(--text-sm);");
    expect(empty!.querySelector('[data-slot="empty-description"]')!.className).toMatch(/\btext-xs\b/);
    expect(empty!.closest('[data-slot="empty"]')!.className).toMatch(/\btext-center\b/);
    // Not a FieldDescription line: the hook is no longer a paragraph of text.
    expect(empty!.tagName).not.toBe("P");
  });

  it("(b) the empty state carries exactly one primary action, and activating it moves focus to the add form's first input", async () => {
    listFetch([]);
    const surface = surfaceOf({ fields: [RECORD_LIST_WITH_DETAIL, ...ADD_FORM] });
    await renderForm({ installId: "i1", packageName: "@x/y", surface });
    await flushList();
    const empty = container.querySelector<HTMLElement>('[data-testid="record-list-empty"]')!;
    const buttons = empty.querySelectorAll("button");
    expect(buttons.length).toBe(1);
    expect(buttons[0].textContent?.trim()).toBe("Add a schedule");
    await act(async () => {
      buttons[0].click();
    });
    const target = container.querySelector<HTMLInputElement>('input[name="bookingPageUrl"]');
    expect(target).toBeTruthy();
    expect(document.activeElement).toBe(target);
  });

  it("(b2) the action targets the add form that FOLLOWS the list, not an unrelated input declared before it", async () => {
    listFetch([]);
    const surface = surfaceOf({
      fields: [
        { kind: "text", key: "workspaceName", label: "Workspace name" },
        RECORD_LIST_WITH_DETAIL,
        ...ADD_FORM,
      ],
    });
    await renderForm({ installId: "i1", packageName: "@x/y", surface });
    await flushList();
    const empty = container.querySelector<HTMLElement>('[data-testid="record-list-empty"]')!;
    const buttons = empty.querySelectorAll("button");
    expect(buttons.length).toBe(1);
    await act(async () => {
      buttons[0].click();
    });
    const before = container.querySelector<HTMLInputElement>('input[name="workspaceName"]');
    const target = container.querySelector<HTMLInputElement>('input[name="bookingPageUrl"]');
    expect(before).toBeTruthy();
    expect(target).toBeTruthy();
    expect(document.activeElement).toBe(target);
    expect(document.activeElement).not.toBe(before);
  });

  it("(c) `emptyState` alone still validates and renders headline + action; the additive detail key validates and renders both", async () => {
    // The runtime parser, both shapes. The generator-side validator is locked
    // to the SAME verdicts on these shapes by the node-env parity suite
    // (scripts/extensions/__tests__/schema-config-validator-parity.test.ts,
    // "record-list emptyStateDetail") — the jsdom transform cannot load the
    // generator module here.
    for (const field of [RECORD_LIST_HEADLINE_ONLY, RECORD_LIST_WITH_DETAIL]) {
      expect(parseSchemaConfig({ fields: [field] }).ok, `parser: ${field.label}`).toBe(true);
    }
    // Fail-closed on a smuggled key inside the detail.
    const smuggled = {
      fields: [{ ...RECORD_LIST_HEADLINE_ONLY, emptyStateDetail: { helper: "h", onClick: "x" } }],
    };
    expect(parseSchemaConfig(smuggled).ok).toBe(false);

    // Headline-only renders the headline plus the one action (no helper line).
    listFetch([]);
    const surface = surfaceOf({ fields: [RECORD_LIST_HEADLINE_ONLY, ...ADD_FORM] });
    await renderForm({ installId: "i1", packageName: "@x/y", surface });
    await flushList();
    const empty = container.querySelector<HTMLElement>('[data-testid="record-list-empty"]')!;
    expect(empty.querySelector('[data-slot="empty-title"]')?.textContent).toBe("No external MCP servers registered yet.");
    expect(empty.querySelector('[data-slot="empty-description"]')).toBeNull();
    expect(empty.querySelectorAll("button").length).toBe(1);
  });

  it("(d) the per-row delete opens an AlertDialog with Cancel and a destructive confirm; window.confirm is never called", async () => {
    listFetch([{ id: "r1", title: "Intro call" }]);
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    const surface = surfaceOf({ fields: [RECORD_LIST_WITH_DETAIL, ...ADD_FORM] });
    await renderForm({ installId: "i1", packageName: "@x/y", surface });
    await flushList();
    const del = container.querySelector<HTMLButtonElement>('button[aria-label="Delete Intro call"]');
    expect(del).toBeTruthy();
    await act(async () => {
      del!.click();
      await Promise.resolve();
    });
    const dialog = document.body.querySelector<HTMLElement>('[role="alertdialog"]');
    expect(dialog).toBeTruthy();
    // Header rule + the two actions the drawing names.
    // The header is the stock header: it holds no divider class. The retro
    // stylesheet draws the etched paired line after it.
    expect(dialog!.querySelector('[data-slot="alert-dialog-header"]')).toBeTruthy();
    expect(retroAdditive("alert-dialog-header", "::after")).toContain("height: 7px;");
    const cancel = Array.from(dialog!.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Cancel");
    expect(cancel).toBeTruthy();
    const confirmBtn = dialog!.querySelector<HTMLButtonElement>('[data-testid="record-list-delete-confirm"]');
    expect(confirmBtn).toBeTruthy();
    expect(confirmBtn!.className).toMatch(/destructive/);
    // Connector-neutral copy: no connector, vendor or row-type name in the dialog.
    expect(dialog!.textContent).not.toMatch(/Appointment|schedule|Google/i);
    expect(confirmSpy).not.toHaveBeenCalled();
  });

  it("(e) Cancel fires no delete and leaves the row; confirming fires the delete action exactly once", async () => {
    const seen = listFetch([{ id: "r1", title: "Intro call" }]);
    const surface = surfaceOf({ fields: [RECORD_LIST_WITH_DETAIL, ...ADD_FORM] });
    await renderForm({ installId: "i1", packageName: "@x/y", surface });
    await flushList();
    const del = () => container.querySelector<HTMLButtonElement>('button[aria-label="Delete Intro call"]')!;
    await act(async () => {
      del().click();
      await Promise.resolve();
    });
    const cancel = Array.from(document.body.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Cancel")!;
    await act(async () => {
      cancel.click();
      await Promise.resolve();
    });
    expect(seen.filter((u) => u.includes("/actions/deleteItem")).length).toBe(0);
    expect(container.querySelectorAll('[data-testid="record-list-item"]').length).toBe(1);

    await act(async () => {
      del().click();
      await Promise.resolve();
    });
    const confirmBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="record-list-delete-confirm"]')!;
    await act(async () => {
      confirmBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(seen.filter((u) => u.includes("/actions/deleteItem")).length).toBe(1);
  });

  it("(f) the field header row renders the label and nothing else — no button on it", async () => {
    listFetch([{ id: "r1", title: "Intro call" }]);
    const surface = surfaceOf({ fields: [RECORD_LIST_WITH_DETAIL, ...ADD_FORM] });
    await renderForm({ installId: "i1", packageName: "@x/y", surface });
    await flushList();
    const header = container.querySelector<HTMLElement>('[data-testid="record-list-header"]');
    expect(header).toBeTruthy();
    expect(header!.querySelectorAll("button").length).toBe(0);
    expect(header!.textContent?.trim()).toBe("Appointment schedules");
    expect(header!.children.length).toBe(1);
  });

  it("(d2) a role-less named-action's declared confirm opens an AlertDialog too — Cancel runs nothing, the confirm runs it once, never a bare prompt", async () => {
    const seen = listFetch([]);
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    const surface = surfaceOf({
      fields: [{ kind: "named-action", label: "Rotate key", actionId: "rotateKey", confirm: "Rotate the key now? Clients using the old key stop working." }],
    });
    await renderForm({ installId: "i1", packageName: "@x/y", surface });
    const trigger = () => [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Rotate key")!;
    await act(async () => {
      trigger().click();
      await Promise.resolve();
    });
    const dialog = document.body.querySelector<HTMLElement>('[role="alertdialog"]');
    expect(dialog).toBeTruthy();
    expect(dialog!.textContent).toContain("Rotate the key now?");
    const cancel = Array.from(dialog!.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Cancel")!;
    await act(async () => {
      cancel.click();
      await Promise.resolve();
    });
    expect(seen.filter((u) => u.includes("/actions/rotateKey")).length).toBe(0);
    await act(async () => {
      trigger().click();
      await Promise.resolve();
    });
    const confirmBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="named-action-confirm"]')!;
    expect(confirmBtn.textContent?.trim()).toBe("Rotate key");
    await act(async () => {
      confirmBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(seen.filter((u) => u.includes("/actions/rotateKey")).length).toBe(1);
    expect(confirmSpy).not.toHaveBeenCalled();
  });

  it("window.confirm no longer appears anywhere in the renderer", () => {
    const src = readFileSync(
      path.resolve(__dirname, "..", "schema-config-connector-form.tsx"),
      "utf8",
    );
    expect(src).not.toMatch(/window\.confirm/);
    expect(src).not.toMatch(/RefreshCwIcon/);
  });
});
