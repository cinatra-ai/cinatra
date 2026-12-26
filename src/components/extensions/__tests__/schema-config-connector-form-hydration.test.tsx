// @vitest-environment jsdom
//
// cinatra#1082 item 4 — EDIT-FIDELITY of the hydrated setup form.
//
// The host resolver (`resolveSchemaConfigInitialValues`, unit-tested in
// src/lib/__tests__/extension-config-hydration.test.ts) decides WHICH saved
// values reach the form. These tests pin what the RENDERER then does with
// them, which is the half the "edit fidelity" item is about:
//
//   1. every hydratable field kind actually pre-fills from `initialValues`
//      (and a `secret` never does), and
//   2. an UNTOUCHED hydrated form submits back exactly what it was hydrated
//      with — the no-loss property. A field that renders a saved value but
//      submits something else (or nothing) silently rewrites saved
//      configuration the user never edited, which is worse than the blank
//      form the hydration replaced.
//
// Property 2 is asserted against the REAL submit path (`collectFormInputs`
// over the live DOM, dispatched through the host action endpoint), not
// against props — that is the only thing the connector's write handler
// actually sees.

import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseSchemaConfig } from "@/lib/extension-schema-config";
import { SchemaConfigConnectorForm } from "@/components/extensions/schema-config-connector-form";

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
  vi.unstubAllGlobals();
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
  // Flush the mount effects' fetch chains (deferred setState + response json()).
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

/** The live value the submit path (`collectFormInputs`) would read for a key. */
function submittedValue(key: string): string | undefined {
  const el = container.querySelector<HTMLInputElement>(`input[name="${key}"]`);
  return el?.value;
}

/**
 * Stub `fetch` and return the recorded action requests. Mirrors the stub the
 * action-scoping test uses; `responder` serves individual actions so an
 * options load can be made to succeed, fail, hang, or come back empty.
 */
function stubActions(responder?: (actionId: string) => Promise<Response>): {
  calls: { actionId: string; body: Record<string, string> }[];
} {
  const calls: { actionId: string; body: Record<string, string> }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const actionId = String(url).split("/").pop() ?? "";
      calls.push({ actionId, body: JSON.parse(String(init?.body ?? "{}")) });
      if (responder) return responder(actionId);
      return new Response(JSON.stringify({ result: {} }), { status: 200 });
    }) as unknown as typeof fetch,
  );
  return { calls };
}

async function clickSave() {
  const trigger = [...container.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === "Save",
  );
  expect(trigger, "Save button").toBeTruthy();
  await act(async () => {
    trigger!.click();
    await Promise.resolve();
    await Promise.resolve();
  });
}

const SAVE_ACTION = { kind: "named-action", label: "Save", actionId: "save" } as const;

describe("hydrated setup form — per-kind pre-fill fidelity (cinatra#1082 item 4)", () => {
  it("pre-fills every hydratable field kind, and NEVER a secret", async () => {
    const surface = surfaceOf({
      fields: [
        { kind: "text", key: "projectId", label: "Project" },
        { kind: "secret", key: "apiKey", label: "API key" },
        { kind: "copyable-credential", key: "webhookUrl", label: "Webhook URL" },
        {
          kind: "select",
          key: "tier",
          label: "Tier",
          defaultValue: "standard",
          options: [
            { value: "standard", label: "Standard" },
            { value: "priority", label: "Priority" },
          ],
        },
        { kind: "boolean", key: "streaming", label: "Streaming", defaultValue: true },
        { kind: "number", key: "timeout", label: "Timeout", defaultValue: 30 },
        { kind: "free-list", key: "domains", label: "Domains" },
      ],
    });
    await renderForm({
      installId: "i1",
      packageName: "@x/c",
      surface,
      initialValues: {
        projectId: "proj_saved",
        apiKey: "sk-must-never-render",
        webhookUrl: "https://hooks.example/abc",
        tier: "priority",
        // Explicit "false" must beat the declared `defaultValue: true` — a
        // saved OFF toggle rendering ON would flip the setting on the next save.
        streaming: "false",
        timeout: "90",
        domains: JSON.stringify(["a.example", "b.example"]),
      },
    });

    expect(submittedValue("projectId")).toBe("proj_saved");
    expect(submittedValue("tier")).toBe("priority");
    expect(submittedValue("streaming")).toBe("false");
    expect(submittedValue("timeout")).toBe("90");
    expect(JSON.parse(submittedValue("domains") ?? "null")).toEqual(["a.example", "b.example"]);
    // The copyable credential is a read-only DISPLAY row: it renders the saved
    // value in its own input but carries no `name`, so it never enters a
    // submission (the connector owns the value; the form only shows it).
    const copyable = container.querySelector<HTMLInputElement>("#webhookUrl");
    expect(copyable?.value).toBe("https://hooks.example/abc");
    expect(copyable?.getAttribute("name")).toBeNull();
    // The secret field is present but EMPTY, and its value appears nowhere.
    expect(submittedValue("apiKey")).toBe("");
    expect(container.innerHTML).not.toContain("sk-must-never-render");
  });

  it("an UNTOUCHED hydrated form submits back exactly what it was hydrated with", async () => {
    const { calls } = stubActions();
    const surface = surfaceOf({
      fields: [
        { kind: "text", key: "projectId", label: "Project" },
        { kind: "secret", key: "apiKey", label: "API key" },
        {
          kind: "select",
          key: "tier",
          label: "Tier",
          defaultValue: "standard",
          options: [
            { value: "standard", label: "Standard" },
            { value: "priority", label: "Priority" },
          ],
        },
        { kind: "boolean", key: "streaming", label: "Streaming", defaultValue: true },
        { kind: "number", key: "timeout", label: "Timeout", defaultValue: 30 },
        SAVE_ACTION,
      ],
    });
    await renderForm({
      installId: "i1",
      packageName: "@x/c",
      surface,
      initialValues: {
        projectId: "proj_saved",
        tier: "priority",
        streaming: "false",
        timeout: "90",
      },
    });
    await clickSave();

    const save = calls.find((c) => c.actionId === "save");
    expect(save?.body).toEqual({
      projectId: "proj_saved",
      // A write-only secret submits empty — the connector reads "unchanged".
      apiKey: "",
      tier: "priority",
      streaming: "false",
      timeout: "90",
    });
  });

  it("hydrates fields that live in a TAB panel, not only the flat fields", async () => {
    const surface = surfaceOf({
      fields: [{ kind: "text", key: "projectId", label: "Project" }],
      tabs: [
        {
          id: "advanced",
          label: "Advanced",
          fields: [{ kind: "text", key: "region", label: "Region" }],
        },
      ],
    });
    await renderForm({
      installId: "i1",
      packageName: "@x/c",
      surface,
      initialValues: { projectId: "proj_saved", region: "eu-central" },
    });
    // Tab panels are force-mounted so the submit scan sees them; the hydrated
    // value must reach the panel field too (collectHydrationKeySets admits
    // tab keys, so the renderer must honour them).
    expect(submittedValue("region")).toBe("eu-central");
  });
});

describe("hydrated dynamic-select-options — the saved value survives an options load that cannot serve it", () => {
  const surface = surfaceOf({
    fields: [
      {
        kind: "dynamic-select-options",
        key: "defaultModel",
        label: "Default model",
        optionsAction: "listModels",
        defaultValue: "gpt-5.5",
        placeholder: "Save a working key first.",
      },
      SAVE_ACTION,
    ],
  });

  async function renderMissingChoice(formSurface = surface) {
    const options = [
      { value: "gpt-5.4", label: "Basic" },
      { value: "gpt-5.5", label: "Standard" },
    ];
    const { calls } = stubActions(async (actionId) =>
      new Response(JSON.stringify({ result: actionId === "listModels" ? { options } : {} })),
    );
    await renderForm({
      installId: "i1",
      packageName: "@x/c",
      surface: formSurface,
      initialValues: { defaultModel: "gpt-5.5-pro" },
    });
    return calls;
  }

  it("shows and submits the missing saved value even when the default is offered", async () => {
    const calls = await renderMissingChoice();
    expect(submittedValue("defaultModel")).toBe("gpt-5.5-pro");
    expect(container.querySelector('button[role="combobox"]')?.textContent).toBe("gpt-5.5-pro");
    await clickSave();
    expect(calls.find((c) => c.actionId === "save")?.body).toEqual({ defaultModel: "gpt-5.5-pro" });
  });

  it("keeps the missing saved value over the first option when there is no default", async () => {
    const calls = await renderMissingChoice(surfaceOf({
      fields: [
        {
          kind: "dynamic-select-options",
          key: "defaultModel",
          label: "Default model",
          optionsAction: "listModels",
        },
        SAVE_ACTION,
      ],
    }));
    expect(container.querySelector('button[role="combobox"]')).toBeTruthy();
    await clickSave();
    expect(calls.find((c) => c.actionId === "save")?.body).toEqual({ defaultModel: "gpt-5.5-pro" });
  });

  it("submits an offered option when the user chooses it", async () => {
    const calls = await renderMissingChoice();
    const trigger = container.querySelector('button[role="combobox"]');
    await act(async () => {
      trigger!.dispatchEvent(new KeyboardEvent("keydown", { key: "b", bubbles: true }));
    });
    expect(submittedValue("defaultModel")).toBe("gpt-5.4");
    await clickSave();
    expect(calls.find((c) => c.actionId === "save")?.body).toEqual({ defaultModel: "gpt-5.4" });
  });

  it("keeps the saved value while the options are still LOADING", async () => {
    // An options action that never settles: the picker stays in its loading
    // state, so the user cannot have chosen anything.
    stubActions((actionId) =>
      actionId === "listModels"
        ? new Promise<Response>(() => {})
        : Promise.resolve(new Response(JSON.stringify({ result: {} }), { status: 200 })),
    );
    await renderForm({
      installId: "i1",
      packageName: "@x/c",
      surface,
      initialValues: { defaultModel: "gpt-5.5-pro" },
    });
    expect(container.querySelector('[data-testid="dynamic-select-loading"]')).toBeTruthy();
    expect(submittedValue("defaultModel")).toBe("gpt-5.5-pro");
  });

  it("keeps the saved value when the options action FAILS, and submits it back", async () => {
    // This is the openai `listModels` case: the options action calls the live
    // provider and fails (rejected/expired key). The field renders an error
    // instead of a picker, so the user cannot pick — submitting an empty
    // value here would ask the connector to rewrite a setting nobody touched.
    const { calls } = stubActions((actionId) =>
      Promise.resolve(
        actionId === "listModels"
          ? new Response(JSON.stringify({ error: "401 invalid_api_key" }), { status: 500 })
          : new Response(JSON.stringify({ result: {} }), { status: 200 }),
      ),
    );
    await renderForm({
      installId: "i1",
      packageName: "@x/c",
      surface,
      initialValues: { defaultModel: "gpt-5.5-pro" },
    });
    expect(container.querySelector('[data-testid="dynamic-select-error"]')).toBeTruthy();
    expect(submittedValue("defaultModel")).toBe("gpt-5.5-pro");

    await clickSave();
    expect(calls.find((c) => c.actionId === "save")?.body).toEqual({
      defaultModel: "gpt-5.5-pro",
    });
  });

  it("keeps the saved value when the options action returns NO options", async () => {
    stubActions((actionId) =>
      Promise.resolve(
        new Response(JSON.stringify({ result: actionId === "listModels" ? { options: [] } : {} }), {
          status: 200,
        }),
      ),
    );
    await renderForm({
      installId: "i1",
      packageName: "@x/c",
      surface,
      initialValues: { defaultModel: "gpt-5.5-pro" },
    });
    expect(container.querySelector('[data-testid="dynamic-select-empty"]')).toBeTruthy();
    expect(submittedValue("defaultModel")).toBe("gpt-5.5-pro");
  });

  it("selects the saved value once the options DO load, over the declared default", async () => {
    stubActions((actionId) =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            result:
              actionId === "listModels"
                ? {
                    options: [
                      { value: "gpt-5.5", label: "GPT-5.5" },
                      { value: "gpt-5.5-pro", label: "GPT-5.5 Pro" },
                    ],
                  }
                : {},
          }),
          { status: 200 },
        ),
      ),
    );
    await renderForm({
      installId: "i1",
      packageName: "@x/c",
      surface,
      initialValues: { defaultModel: "gpt-5.5-pro" },
    });
    expect(submittedValue("defaultModel")).toBe("gpt-5.5-pro");
  });

  it("with NO saved value the declared default still wins once options load (opt-out unchanged)", async () => {
    stubActions((actionId) =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            result:
              actionId === "listModels"
                ? {
                    options: [
                      { value: "gpt-5.4", label: "GPT-5.4" },
                      { value: "gpt-5.5", label: "GPT-5.5" },
                    ],
                  }
                : {},
          }),
          { status: 200 },
        ),
      ),
    );
    await renderForm({ installId: "i1", packageName: "@x/c", surface });
    expect(submittedValue("defaultModel")).toBe("gpt-5.5");
  });

  it("re-syncs to NEWLY hydrated values while a re-load is in flight (no remount)", async () => {
    // A fresh server render can hand the same mounted form new saved values
    // (e.g. after a route refresh). The options re-load is in flight — or
    // hangs — so nothing re-picks; the hidden input must already carry the NEW
    // saved value rather than the one the previous render seeded.
    stubActions((actionId) =>
      actionId === "listModels"
        ? new Promise<Response>(() => {})
        : Promise.resolve(new Response(JSON.stringify({ result: {} }), { status: 200 })),
    );
    const props = {
      installId: "i1",
      packageName: "@x/c",
      surface,
      initialValues: { defaultModel: "gpt-5.5-pro" },
    } as const;
    await renderForm(props);
    expect(submittedValue("defaultModel")).toBe("gpt-5.5-pro");

    await act(async () => {
      root.render(
        <SchemaConfigConnectorForm {...props} initialValues={{ defaultModel: "gpt-5.6" }} />,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(submittedValue("defaultModel")).toBe("gpt-5.6");
  });

  it("a non-hydrating connector still submits an empty value when its options fail (no invented value)", async () => {
    // Fail-closed the other way: with nothing hydrated there is nothing to
    // preserve, so the field must NOT invent the declared default it could
    // not offer the user.
    stubActions((actionId) =>
      Promise.resolve(
        actionId === "listModels"
          ? new Response(JSON.stringify({ error: "boom" }), { status: 500 })
          : new Response(JSON.stringify({ result: {} }), { status: 200 }),
      ),
    );
    await renderForm({ installId: "i1", packageName: "@x/c", surface });
    expect(submittedValue("defaultModel")).toBe("");
  });
});

// cinatra#6978: a saved key changes what a select has on offer, so its options are
// loaded again after every action, whatever the saved value is.
describe("dynamic-select-options after an action of the form", () => {
  const surface = surfaceOf({
    fields: [
      { kind: "secret", key: "apiKey", label: "API key" },
      { kind: "dynamic-select-options", key: "model", label: "Model", optionsAction: "listModels", placeholder: "Save a key first." },
      { kind: "banner", label: "Result", variants: [{ name: "error", tone: "destructive", message: "Not saved." }] },
      SAVE_ACTION,
      { kind: "named-action", label: "Clear", actionId: "clear" },
    ],
  });
  /** The models on offer; null when the list cannot be read. */
  let offered: string[] | null;
  let saveResult: object;
  /** A load of the options waits for this. */
  let loading: Promise<void>;
  /** What each save sent. */
  let saves: Record<string, string>[];

  const show = (initialValues: Record<string, string>) =>
    renderForm({ installId: "i1", packageName: "@x/c", surface, initialValues });
  const settle = () =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  const press = async (label: string) => {
    await act(async () => {
      [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === label)!.click();
    });
    await settle();
  };
  const picker = () => container.querySelector<HTMLButtonElement>('button[role="combobox"]');
  /** Chooses the option that starts with the letter, as the keyboard does. */
  const choose = (letter: string) =>
    act(async () => {
      picker()!.dispatchEvent(new KeyboardEvent("keydown", { key: letter, bubbles: true }));
    });

  beforeEach(() => {
    offered = [];
    saveResult = {};
    loading = Promise.resolve();
    saves = [];
    const { calls } = stubActions(async (actionId) => {
      if (actionId === "save") saves.push(calls[calls.length - 1].body);
      if (actionId !== "listModels") return Response.json({ result: actionId === "save" ? saveResult : {} });
      await loading;
      if (!offered) return Response.json({ error: "no list" }, { status: 500 });
      return Response.json({ result: { options: offered.map((value) => ({ value, label: value })) } });
    });
  });

  it.each(["", "latest", "beta"])("fills after the first key, and empties after a clear (saved value: %o)", async (saved) => {
    await show({ model: saved });
    expect(picker()).toBeNull();
    offered = ["latest", "alpha", "beta"];
    await press("Save");
    expect(picker()).not.toBeNull();
    expect(submittedValue("model")).toBe(saved || "latest");
    offered = [];
    await press("Clear");
    expect(picker()).toBeNull();
    expect(container.textContent).toContain("Save a key first.");
  });

  it("says that the list could not be loaded, and the next save tries again", async () => {
    offered = null;
    await show({ model: "beta" });
    await press("Save");
    expect(container.querySelector('[data-testid="dynamic-select-error"]')).not.toBeNull();
    expect(submittedValue("model")).toBe("beta");
    offered = ["latest", "beta"];
    await press("Save");
    expect(container.querySelector('[data-testid="dynamic-select-error"]')).toBeNull();
    expect(submittedValue("model")).toBe("beta");
  });

  it("fills also after a save that was refused in part, because its key can be saved", async () => {
    await show({ model: "latest" });
    offered = ["latest", "beta"];
    saveResult = { banner: "error", message: "The model was not changed." };
    await press("Save");
    expect(picker()).not.toBeNull();
  });

  it("keeps the choice of the person while the page still has the former saved value, and then takes the page's", async () => {
    offered = ["latest", "alpha", "beta"];
    await show({ model: "latest" });
    await settle();
    await choose("b");
    expect(submittedValue("model")).toBe("beta");
    await press("Save");
    expect(submittedValue("model")).toBe("beta");
    // The page brings what is saved now, here changed by another person.
    await show({ model: "alpha" });
    await settle();
    expect(submittedValue("model")).toBe("alpha");
    await press("Save");
    expect(submittedValue("model")).toBe("alpha");
  });

  describe.each([
    ["cannot be read", null],
    ["comes back empty", []],
  ])("while the list %s", (_case, outage) => {
    it.each([
      ["a chosen option, without a saved value", "", "b", "beta"],
      ["a chosen option, with a saved value", "alpha", "b", "beta"],
      ["the option it showed, without a saved value", "", null, "latest"],
      ["the saved value", "alpha", null, "alpha"],
    ])("the field keeps %s, also for the next press", async (_kept, saved, letter, kept) => {
      offered = ["latest", "alpha", "beta"];
      saveResult = { banner: "error", message: "Not reachable." };
      await show(saved ? { model: saved } : {});
      await settle();
      if (letter) await choose(letter);
      offered = outage;
      await press("Save");
      expect(picker()).toBeNull();
      expect(submittedValue("model")).toBe(kept);
      await press("Save");
      expect(saves.map(({ model }) => model)).toEqual([kept, kept]);
      // The list is back, and the field still shows it.
      offered = ["latest", "alpha", "beta"];
      await press("Save");
      expect(submittedValue("model")).toBe(kept);
      expect(picker()!.textContent).toBe(kept);
    });
  });

  it("sends the option it showed while the options are loaded again", async () => {
    offered = ["latest", "alpha"];
    await show({});
    await settle();
    loading = new Promise(() => {});
    await press("Save");
    expect(container.querySelector('[data-testid="dynamic-select-loading"]')).not.toBeNull();
    expect(submittedValue("model")).toBe("latest");
  });

  it("forgets a value the page no longer has, as after a clear", async () => {
    offered = ["latest", "beta"];
    await show({ model: "latest" });
    await settle();
    await choose("b");
    await press("Save");
    await show({ model: "beta" });
    await settle();
    offered = [];
    await press("Clear");
    await show({});
    await settle();
    expect(submittedValue("model")).toBe("");
  });

  it("drops a choice that is no longer on offer", async () => {
    offered = ["latest", "beta"];
    await show({ model: "latest" });
    await settle();
    await choose("b");
    offered = ["latest", "alpha"];
    await press("Save");
    expect(submittedValue("model")).toBe("latest");
  });
});
