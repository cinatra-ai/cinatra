// @vitest-environment jsdom
//
// The drawer of a checked setup page (cinatra#6005): every component of the set
// draws with the SDK's existing component, and the buttons run their action.
//
// red-first-expect: setup-page-

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { checkSetupPage, type SetupPageNode } from "../setup-page-nodes";
import { SetupPageTree } from "../setup-page-tree";

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}
Element.prototype.scrollIntoView ??= () => {};
Element.prototype.hasPointerCapture ??= () => false;

afterEach(cleanup);

type OnAction = (actionId: string, values: Record<string, string>) => void | Promise<void>;

function draw(children: SetupPageNode["children"], onAction: OnAction = () => {}) {
  const page: SetupPageNode = {
    component: "page",
    props: { title: "Made-up", label: "Connector", description: "Connector setup" },
    children,
  };
  const result = checkSetupPage(page);
  if (!result.ok) throw new Error(JSON.stringify(result.refusals));
  return render(<SetupPageTree page={result.page} onAction={onAction} />).container;
}

/** An action that the test settles itself. */
function openAction() {
  let settle = () => {};
  const onAction = vi.fn<OnAction>(
    () =>
      new Promise<void>((resolve) => {
        settle = resolve;
      }),
  );
  return { onAction, settle: () => settle() };
}

const slot = (root: Element, name: string) => root.querySelector(`[data-slot="${name}"]`);

const REGION = {
  kind: "select" as const,
  name: "region",
  label: "Region",
  options: [
    { value: "eu", label: "Europe" },
    { value: "us", label: "America" },
  ],
};

describe("SetupPageTree draws", () => {
  it("page: the setup page shell with its title, label and description", () => {
    const root = draw([{ component: "text", props: { text: "a" } }]);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Made-up");
    expect(root.querySelector("header")?.textContent).toBe("ConnectorMade-upConnector setup");
    expect(root.querySelector("header .divider-etched")).not.toBeNull();
  });

  it("columns and status-card: the fields left and the card right", () => {
    const root = draw([
      {
        component: "columns",
        children: [
          { component: "status-card", props: { status: "connected", label: "3 sites" } },
          { component: "field", props: { kind: "text", name: "a", label: "A" } },
        ],
      },
    ]);
    const [left, right] = root.querySelector('[data-conformance-id="connector-setup"]')!.children;
    expect(within(left as HTMLElement).getByLabelText("A")).toBeTruthy();
    expect(slot(right, "connection-status-card")).not.toBeNull();
    expect(slot(right, "connection-status-badge")?.textContent).toBe("3 sites");
    expect(within(right as HTMLElement).queryByRole("button")).toBeNull();
  });

  it("tabs: the tab row, Help last, one rule, and every panel mounted", () => {
    const root = draw([
      {
        component: "tabs",
        children: [
          { component: "tab", props: { id: "help", label: "Help" }, children: [{ component: "text", props: { text: "how" } }] },
          { component: "tab", props: { id: "setup", label: "Setup" }, children: [{ component: "text", props: { text: "first" } }] },
          { component: "tab", props: { id: "more", label: "More" }, children: [{ component: "field", props: { kind: "text", name: "m", label: "M" } }] },
        ],
      },
    ]);
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["Setup", "More", "Help"]);
    expect(screen.getByRole("tab", { name: "Setup" }).getAttribute("aria-selected")).toBe("true");
    expect(root.querySelectorAll(".divider-etched")).toHaveLength(1);
    const configTabs = root.querySelectorAll('[data-conformance-id="connector-config-tab"]');
    expect(configTabs).toHaveLength(1);
    expect(configTabs[0].querySelector('input[name="m"]')).not.toBeNull();
  });

  it("text: a heading and a paragraph, markup as text", () => {
    const root = draw([{ component: "text", props: { title: "Where", text: "<b>here</b>" } }]);
    expect(screen.getByRole("heading", { level: 3 }).textContent).toBe("Where");
    expect(screen.getByText("<b>here</b>")).toBeTruthy();
    expect(root.querySelector("b")).toBeNull();
  });

  it("field: text, url and select with label, default and description", () => {
    const root = draw([
      { component: "field", props: { kind: "text", name: "user", label: "User", defaultValue: "ada", description: "Who" } },
      { component: "field", props: { kind: "url", name: "site", label: "Site", placeholder: "https://", required: true } },
      { component: "field", props: { ...REGION, defaultValue: "us" } },
    ]);
    const user = screen.getByLabelText<HTMLInputElement>("User");
    expect([user.type, user.value, user.dataset.slot]).toEqual(["text", "ada", "input"]);
    expect(slot(root, "field-description")?.textContent).toBe("Who");
    const site = screen.getByLabelText<HTMLInputElement>("Site");
    expect([site.type, site.placeholder, site.required]).toEqual(["url", "https://", true]);
    const trigger = screen.getByRole("combobox", { name: "Region" });
    expect([trigger.dataset.slot, trigger.textContent]).toEqual(["select-trigger", "America"]);
  });

  it("secret-field: a masked empty input with the write-only note", () => {
    const root = draw([{ component: "secret-field", props: { name: "password", label: "Password" } }]);
    const input = screen.getByLabelText<HTMLInputElement>("Password");
    expect([input.type, input.value, input.getAttribute("autocomplete")]).toEqual(["password", "", "off"]);
    expect(slot(root, "field-description")?.textContent).toContain("never shown again");
  });
});

describe("SetupPageTree runs an action", () => {
  it("with the fields of every tab, the chosen option and the typed secret", async () => {
    const onAction = vi.fn<OnAction>();
    draw(
      [
        {
          component: "tabs",
          children: [
            {
              component: "tab",
              props: { id: "setup", label: "Setup" },
              children: [
                { component: "secret-field", props: { name: "password", label: "Password" } },
                { component: "field", props: REGION },
                { component: "action-button", props: { actionId: "save", label: "Save", description: "Keeps it" } },
              ],
            },
            {
              component: "tab",
              props: { id: "more", label: "More" },
              children: [{ component: "field", props: { kind: "text", name: "note", label: "Note", defaultValue: "n" } }],
            },
          ],
        },
      ],
      onAction,
    );
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "typed" } });
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Region" }), { key: "Enter" });
    fireEvent.keyDown(await screen.findByRole("option", { name: "America" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("button", { name: "Save" }));
    expect(onAction).toHaveBeenCalledExactlyOnceWith("save", { password: "typed", region: "us", note: "n" });
  });

  it("and keeps the button disabled until the action settled", async () => {
    const { onAction, settle } = openAction();
    draw([{ component: "action-button", props: { actionId: "save", label: "Save" } }], onAction);
    const button = screen.getByRole<HTMLButtonElement>("button");
    fireEvent.click(button);
    expect(button.disabled).toBe(true);
    expect(slot(button, "spinner")).not.toBeNull();
    settle();
    await waitFor(() => expect(button.disabled).toBe(false));
  });

  it("only after the declared confirmation", async () => {
    const onAction = vi.fn<OnAction>();
    draw([{ component: "action-button", props: { actionId: "reset", label: "Reset", confirm: "All settings go." } }], onAction);
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    const dialog = screen.getByRole("alertdialog", { name: "Reset?" });
    expect(dialog.textContent).toContain("All settings go.");
    expect(onAction).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Reset" }));
    expect(onAction).toHaveBeenCalledExactlyOnceWith("reset", {});
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  it("from the status card without the fields, and shows the check in progress", async () => {
    const { onAction, settle } = openAction();
    const root = draw(
      [
        {
          component: "columns",
          children: [
            { component: "secret-field", props: { name: "password", label: "Password" } },
            { component: "status-card", props: { status: "connected", checkActionId: "check" } },
          ],
        },
      ],
      onAction,
    );
    const status = () => slot(root, "connection-status-badge")?.getAttribute("data-status");
    fireEvent.click(screen.getByRole("button", { name: "Check" }));
    expect(onAction).toHaveBeenCalledExactlyOnceWith("check", {});
    expect(status()).toBe("checking");
    settle();
    await waitFor(() => expect(status()).toBe("connected"));
  });

  it("from Connect and Disconnect side by side; Disconnect needs a connection and asks first", async () => {
    const pair = (status: "connected" | "disconnected"): SetupPageNode["children"] => [
      {
        component: "columns",
        children: [
          { component: "action-button", props: { actionId: "leave", label: "Disconnect", role: "disconnect" } },
          { component: "action-button", props: { actionId: "join", label: "Connect", role: "connect" } },
          { component: "status-card", props: { status } },
        ],
      },
    ];
    draw(pair("disconnected"));
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Disconnect" }).disabled).toBe(true);
    cleanup();

    const onAction = vi.fn<OnAction>();
    const root = draw(pair("connected"), onAction);
    const row = slot(root, "setup-page-connection-actions")!;
    expect([...row.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Connect", "Disconnect"]);
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(onAction).toHaveBeenLastCalledWith("join", {});
    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    expect(onAction).toHaveBeenCalledTimes(1);
    const dialog = screen.getByRole("alertdialog", { name: "Disconnect connector?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect" }));
    expect(onAction).toHaveBeenLastCalledWith("leave", {});
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });
});
