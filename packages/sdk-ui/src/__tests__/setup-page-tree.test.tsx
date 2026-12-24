// @vitest-environment jsdom
//
// The drawer of a checked setup page (cinatra#6005): every component of the set
// draws with the SDK's existing component, and the buttons run their action.
//
// red-first-expect: setup-page-

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { checkSetupPage, type SetupPageNode } from "../setup-page-nodes";
import { SetupPageTree } from "../setup-page-tree";
import { toast } from "../toast";

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}
Element.prototype.scrollIntoView ??= () => {};
Element.prototype.hasPointerCapture ??= () => false;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

type OnAction = (actionId: string, values: Record<string, string>) => void | Promise<void>;

function tree(children: SetupPageNode["children"], onAction: OnAction = () => {}, connectorId = "made-up") {
  const page: SetupPageNode = {
    component: "page",
    props: { title: "Made-up", label: "Connector", description: "Connector setup" },
    children,
  };
  const result = checkSetupPage(page);
  if (!result.ok) throw new Error(JSON.stringify(result.refusals));
  return <SetupPageTree connectorId={connectorId} page={result.page} onAction={onAction} />;
}

const draw = (children: SetupPageNode["children"], onAction?: OnAction) => render(tree(children, onAction)).container;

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

describe("SetupPageTree given a new page", () => {
  const save = { component: "action-button", props: { actionId: "save", label: "Save" } } as const;
  const secret = (name: string) => ({ component: "secret-field", props: { name, label: "Secret" } }) as const;
  const typeSecret = () => fireEvent.change(screen.getByLabelText("Secret"), { target: { value: "typed" } });
  const saved = async (onAction: ReturnType<typeof vi.fn<OnAction>>) => {
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    // The button has its own name again when the action settled.
    await screen.findByRole("button", { name: "Save" });
    return onAction.mock.lastCall?.[1];
  };
  const choose = async (name: string) => {
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
    fireEvent.keyDown(await screen.findByRole("option", { name }), { key: "Enter" });
    await screen.findByRole("button", { name: "Save" });
  };

  it("keeps a typed secret for the same field only", async () => {
    const onAction = vi.fn<OnAction>();
    const { rerender } = render(tree([secret("password"), save], onAction));
    typeSecret();
    rerender(tree([{ component: "text", props: { text: "Refused." } }, secret("password"), save], onAction));
    expect(await saved(onAction)).toEqual({ password: "typed" });
    rerender(tree([{ component: "text", props: { text: "Refused." } }, secret("token"), save], onAction));
    expect(await saved(onAction)).toEqual({ token: "" });
  });

  it("starts empty for another connector with the same field", async () => {
    const onAction = vi.fn<OnAction>();
    const { rerender } = render(tree([secret("password"), save], onAction, "one"));
    typeSecret();
    rerender(tree([secret("password"), save], onAction, "two"));
    expect(await saved(onAction)).toEqual({ password: "" });
  });

  it("does not give a chosen option to another select or to a list without it", async () => {
    const onAction = vi.fn<OnAction>();
    const { rerender } = render(tree([{ component: "field", props: REGION }, save], onAction));
    await choose("America");
    expect(await saved(onAction)).toEqual({ region: "us" });
    rerender(tree([{ component: "field", props: { ...REGION, name: "zone" } }, save], onAction));
    expect(await saved(onAction)).toEqual({ zone: "eu" });
    await choose("America");
    const options = [{ value: "asia", label: "Asia" }];
    rerender(tree([{ component: "field", props: { ...REGION, name: "zone", options } }, save], onAction));
    expect(await saved(onAction)).toEqual({ zone: "asia" });
    // The option comes back; the dropped choice does not.
    rerender(tree([{ component: "field", props: { ...REGION, name: "zone" } }, save], onAction));
    expect(await saved(onAction)).toEqual({ zone: "eu" });
  });

  it("does not leave the confirmation of one action open for another", () => {
    const confirmed = (actionId: string) =>
      ({ component: "action-button", props: { actionId, label: "Reset", confirm: "All goes." } }) as const;
    const leave = (actionId: string) =>
      ({ component: "action-button", props: { actionId, label: "Disconnect", role: "disconnect" } }) as const;
    for (const button of [confirmed, leave]) {
      const { rerender, unmount } = render(tree([button("one")]));
      fireEvent.click(screen.getByRole("button"));
      expect(screen.queryByRole("alertdialog")).not.toBeNull();
      rerender(tree([button("two")]));
      expect(screen.queryByRole("alertdialog")).toBeNull();
      unmount();
    }
  });

  it("opens the first tab when the open tab is gone", () => {
    const tab = (id: string) =>
      ({ component: "tab", props: { id, label: id }, children: [{ component: "text", props: { text: id } }] }) as const;
    const { rerender } = render(tree([{ component: "tabs", children: [tab("a"), tab("b")] }]));
    fireEvent.mouseDown(screen.getByRole("tab", { name: "b" }));
    expect(screen.getByRole("tab", { name: "b" }).getAttribute("aria-selected")).toBe("true");
    rerender(tree([{ component: "tabs", children: [tab("a"), tab("c")] }]));
    expect(screen.getByRole("tab", { name: "a" }).getAttribute("aria-selected")).toBe("true");
    rerender(tree([{ component: "tabs", children: [tab("a"), tab("b")] }]));
    expect(screen.getByRole("tab", { name: "a" }).getAttribute("aria-selected")).toBe("true");
  });

  const connection = (status: "connected" | "disconnected"): SetupPageNode["children"] => [
    {
      component: "columns",
      children: [
        { component: "action-button", props: { actionId: "leave", label: "Disconnect", role: "disconnect" } },
        { component: "status-card", props: { status } },
      ],
    },
  ];

  it("closes the Disconnect confirmation for good when the connection is gone", () => {
    const onAction = vi.fn<OnAction>();
    const { rerender } = render(tree(connection("connected"), onAction));
    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    const confirm = within(screen.getByRole("alertdialog")).getByRole("button", { name: "Disconnect" });
    rerender(tree(connection("disconnected"), onAction));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    fireEvent.click(confirm);
    expect(onAction).not.toHaveBeenCalled();
    rerender(tree(connection("connected"), onAction));
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("closes a confirmation for good when its action or its text is gone", () => {
    const reset = (confirm: string) =>
      ({ component: "action-button", props: { actionId: "reset", label: "Reset", confirm } }) as const;
    for (const other of [save, reset("Something else goes.")]) {
      const { rerender, unmount } = render(tree([reset("All goes.")]));
      fireEvent.click(screen.getByRole("button", { name: "Reset" }));
      expect(screen.queryByRole("alertdialog")).not.toBeNull();
      rerender(tree([other]));
      expect(screen.queryByRole("alertdialog")).toBeNull();
      rerender(tree([reset("All goes.")]));
      expect(screen.queryByRole("alertdialog")).toBeNull();
      unmount();
    }
  });

  it("opens one confirmation when two tabs have the same button", () => {
    const reset = { component: "action-button", props: { actionId: "reset", label: "Reset", confirm: "All goes." } } as const;
    const tab = (id: string) => ({ component: "tab", props: { id, label: id }, children: [reset] }) as const;
    render(tree([{ component: "tabs", children: [tab("a"), tab("b")] }]));
    // Both panels are mounted; only the style sheet hides the second one.
    fireEvent.click(screen.getAllByRole("button", { name: "Reset" })[0]);
    expect(screen.getAllByRole("alertdialog", { hidden: true })).toHaveLength(1);
  });

  it("does not run an action again while it runs, also when its button was away", async () => {
    const { onAction, settle } = openAction();
    const { rerender } = render(tree([save], onAction));
    const button = screen.getByRole("button");
    act(() => {
      button.click();
      button.click();
    });
    expect(onAction).toHaveBeenCalledTimes(1);
    rerender(tree([secret("password")], onAction));
    rerender(tree([save], onAction));
    expect(screen.getByRole<HTMLButtonElement>("button").disabled).toBe(true);
    const renamed = { component: "action-button", props: { actionId: "save", label: "Save again" } } as const;
    rerender(tree([renamed], onAction));
    expect(screen.getByRole<HTMLButtonElement>("button").disabled).toBe(true);
    settle();
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button").disabled).toBe(false));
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

  it.each<[string, OnAction]>([
    ["rejects", () => Promise.reject(new Error("s3cret"))],
    [
      "throws",
      () => {
        throw new Error("s3cret");
      },
    ],
  ])("that %s: says so once, closes the confirmation and frees the button", async (_name, onAction) => {
    const error = vi.spyOn(toast, "error").mockReturnValue("");
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    const buttons: [SetupPageNode["children"], string][] = [
      [[{ component: "action-button", props: { actionId: "a", label: "Save" } }], "Save"],
      [[{ component: "action-button", props: { actionId: "a", label: "Reset", confirm: "All goes." } }], "Reset"],
      [[{ component: "action-button", props: { actionId: "a", label: "Connect", role: "connect" } }], "Connect"],
      [[{ component: "action-button", props: { actionId: "a", label: "Disconnect", role: "disconnect" } }], "Disconnect"],
      [[{ component: "columns", children: [{ component: "status-card", props: { status: "connected", checkActionId: "a" } }] }], "Check"],
    ];
    for (const [children, name] of buttons) {
      error.mockClear();
      draw(children, onAction);
      fireEvent.click(screen.getByRole("button", { name }));
      const dialog = screen.queryByRole("alertdialog");
      if (dialog) fireEvent.click(within(dialog).getByRole("button", { name }));
      await waitFor(() => expect(error).toHaveBeenCalledExactlyOnceWith("Action failed."));
      await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name }).disabled).toBe(false));
      expect(screen.queryByRole("alertdialog")).toBeNull();
      cleanup();
    }
    await new Promise((resolve) => setTimeout(resolve));
    process.off("unhandledRejection", unhandled);
    expect(unhandled).not.toHaveBeenCalled();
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
