// @vitest-environment jsdom
//
// The drawer of a setup page given as data (cinatra#6005): every component and
// field kind draws, a secret stays masked and empty, the buttons hand the action
// id and the values to the caller, and a refused page draws no control.
//
// red-first-expect: setup-page

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { SetupPage, type SetupPageActionResult } from "../setup-page";
import type { SetupPageNode } from "../setup-page-nodes";

beforeAll(() => {
  // What the stock select list asks of a browser and jsdom does not have.
  Element.prototype.scrollIntoView = () => {};
  Element.prototype.hasPointerCapture = () => false;
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});
afterEach(cleanup);

type Status = "connected" | "disconnected";

const setupTab = (status: Status) =>
  ({
    component: "tab",
    props: { id: "setup", label: "Setup" },
    children: [
      {
        component: "columns",
        children: [
          { component: "field", props: { kind: "url", name: "siteUrl", label: "Site address", placeholder: "https://" } },
          {
            component: "field",
            props: { kind: "text", name: "userName", label: "User", defaultValue: "ada", description: "Who signs in." },
          },
          { component: "secret-field", props: { name: "apiKey", label: "API key" } },
          {
            component: "field",
            props: {
              kind: "select",
              name: "region",
              label: "Region",
              options: [
                { value: "eu", label: "Europe" },
                { value: "us", label: "America" },
              ],
            },
          },
          // The row has its own order, whatever order is declared.
          { component: "action-button", props: { actionId: "remove", label: "Disconnect", role: "disconnect" } },
          { component: "action-button", props: { actionId: "save", label: "Connect", role: "connect" } },
          { component: "status-card", props: { status, label: "Signed in", checkActionId: "probe" } },
        ],
      },
    ],
  }) as const;

const moreTab = {
  component: "tab",
  props: { id: "more", label: "More" },
  children: [
    { component: "text", props: { title: "About", text: "How it works." } },
    { component: "text", props: { text: "<b>shown as written</b>" } },
    { component: "field", props: { kind: "text", name: "constructor", label: "Builder" } },
    { component: "action-button", props: { actionId: "sync", label: "Sync now", description: "Reads again." } },
    { component: "action-button", props: { actionId: "reset", label: "Reset", confirm: "All is lost." } },
  ],
} as const;

const page = (status: Status = "disconnected", reversed = false): SetupPageNode => ({
  component: "page",
  props: { title: "Made-up", label: "Connector", description: "Connector setup" },
  children: [{ component: "tabs", children: reversed ? [moreTab, setupTab(status)] : [setupTab(status), moreTab] }],
});

const ok = () => vi.fn(async (): Promise<SetupPageActionResult> => ({ ok: true }));

/** A callback that answers when the test says so. */
function held() {
  let answer!: (result: SetupPageActionResult) => void;
  const onRunAction = vi.fn(
    (): Promise<SetupPageActionResult> =>
      new Promise((resolve) => {
        answer = resolve;
      }),
  );
  return { onRunAction, answer: (result = { ok: true }) => act(async () => answer(result)) };
}

/** A button that a person can reach: it stands in no tab that is not shown. */
const button = (name: string) => {
  const found = screen.getByRole("button", { name }) as HTMLButtonElement;
  if (found.closest('[role="tabpanel"][data-state="inactive"]')) throw new Error(`${name} is in a tab that is not shown.`);
  return found;
};
const openTab = (name: string) => fireEvent.mouseDown(screen.getByRole("tab", { name }));
const input = (label: string) => screen.getByLabelText(label) as HTMLInputElement;
const type = (label: string, value: string) => fireEvent.change(input(label), { target: { value } });
const click = (element: Element) => act(async () => void fireEvent.click(element));
const cardStatus = () =>
  document.querySelector('[data-slot="connection-status-badge"]')?.getAttribute("data-status");
const dialog = () => screen.getByRole("alertdialog");

describe("SetupPage draws every component and field kind", () => {
  it("draws the page header, the tabs, the columns, the fields, the card and the buttons", () => {
    render(<SetupPage page={page()} pageKey="a" onRunAction={ok()} />);

    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Made-up");
    expect(screen.getByText("Connector")).toBeTruthy();
    expect(screen.getByText("Connector setup")).toBeTruthy();
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["Setup", "More"]);
    expect(document.querySelector('[data-conformance-id="connector-setup"]')).toBeTruthy();
    expect(input("Site address").type).toBe("url");
    expect(input("Site address").placeholder).toBe("https://");
    expect(input("User").type).toBe("text");
    expect(input("User").value).toBe("ada");
    expect(screen.getByText("Who signs in.")).toBeTruthy();
    expect(screen.getByRole("combobox", { name: "Region" }).textContent).toContain("Europe");
    expect(cardStatus()).toBe("disconnected");
    expect(screen.getByText("Signed in")).toBeTruthy();
    expect(button("Check")).toBeTruthy();
    expect(screen.getByRole("heading", { level: 2, name: "About" })).toBeTruthy();
    expect(screen.getByText("How it works.")).toBeTruthy();
    expect(screen.getByText("<b>shown as written</b>")).toBeTruthy();
    expect(screen.getByText("Reads again.")).toBeTruthy();
    openTab("More");
    expect(button("Sync now")).toBeTruthy();
    expect(button("Reset")).toBeTruthy();
    expect(document.querySelector("b")).toBeNull();
  });

  // Catches: a button that does not work now, another order, a wrong or missing icon, the left end.
  it.each([
    ["disconnected", [["Connect", "lucide-plug-connected"]]],
    ["connected", [["Disconnect", "lucide-unplug"], ["Save", "lucide-save"]]],
  ] as Array<[Status, string[][]]>)("draws only the buttons that work on a %s card, at the right end", (status, drawn) => {
    render(<SetupPage page={page(status)} pageKey="a" onRunAction={ok()} />);
    const row = button(drawn[0][0]).parentElement!;
    const buttons = within(row).getAllByRole("button");
    expect(buttons.map((b) => b.textContent)).toEqual(drawn.map(([name]) => name));
    buttons.forEach((b, i) => expect(b.querySelector("svg")!.classList).toContain(drawn[i][1]));
    expect(row.className).toContain("justify-end");
  });

  it("keeps the secret field masked and empty", () => {
    render(<SetupPage page={page("connected")} pageKey="a" onRunAction={ok()} />);
    expect(input("API key").type).toBe("password");
    expect(input("API key").value).toBe("");
    expect(input("API key").getAttribute("autocomplete")).toBe("off");
    expect(screen.getByText("Write-only — the stored value is never shown again.")).toBeTruthy();
  });

  it("puts the buttons of a tab within reach only when the tab is opened", () => {
    render(<SetupPage page={page()} pageKey="a" onRunAction={ok()} />);
    expect(() => button("Sync now")).toThrow("not shown");
    openTab("More");
    expect(button("Sync now")).toBeTruthy();
    expect(() => button("Connect")).toThrow("not shown");
  });

  it("reads a field whose name an object already has as empty", () => {
    render(<SetupPage page={page()} pageKey="a" onRunAction={ok()} />);
    expect(input("Builder").value).toBe("");
  });
});

describe("SetupPage hands actions to the caller", () => {
  it("gives the action id and the values of every field, on every tab", async () => {
    const onRunAction = ok();
    render(<SetupPage page={page()} pageKey="a" onRunAction={onRunAction} />);
    type("Site address", "https://example.org");
    type("API key", "s3cret");
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Region" }), { key: "Enter" });
    fireEvent.keyDown(screen.getByRole("option", { name: "America" }), { key: "Enter" });

    openTab("More");
    await click(button("Sync now"));

    expect(onRunAction).toHaveBeenCalledTimes(1);
    expect(onRunAction).toHaveBeenCalledWith("sync", {
      siteUrl: "https://example.org",
      userName: "ada",
      apiKey: "s3cret",
      region: "us",
      constructor: "",
    });
  });

  it("sends no field value with Check, and reads checking while it runs", async () => {
    const { onRunAction, answer } = held();
    render(<SetupPage page={page()} pageKey="a" onRunAction={onRunAction} />);
    type("API key", "s3cret");

    await click(button("Check"));
    expect(onRunAction).toHaveBeenCalledWith("probe", {});
    expect(cardStatus()).toBe("checking");
    expect(button("Check").disabled).toBe(true);

    expect(screen.queryByText("Signed in")).toBeNull();

    await answer({ ok: true });
    expect(cardStatus()).toBe("disconnected");
    expect(screen.getByText("Signed in")).toBeTruthy();
    expect(button("Check").disabled).toBe(false);
  });

  it("frees the buttons after a rejected promise", async () => {
    const onRunAction = vi.fn(async (): Promise<SetupPageActionResult> => {
      throw new Error("no network");
    });
    render(<SetupPage page={page("connected")} pageKey="a" onRunAction={onRunAction} />);
    await click(button("Check"));
    expect(onRunAction).toHaveBeenCalledTimes(1);
    expect(cardStatus()).toBe("connected");
    expect(button("Check").disabled).toBe(false);
    expect(button("Save").disabled).toBe(false);
    expect(button("Disconnect").disabled).toBe(false);
  });

  it("blocks a confirmed action until the person accepts", async () => {
    const onRunAction = ok();
    render(<SetupPage page={page()} pageKey="a" onRunAction={onRunAction} />);
    openTab("More");

    await click(button("Reset"));
    expect(within(dialog()).getByText("Reset?")).toBeTruthy();
    expect(within(dialog()).getByText("All is lost.")).toBeTruthy();
    expect(onRunAction).not.toHaveBeenCalled();
    await click(within(dialog()).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(onRunAction).not.toHaveBeenCalled();

    await click(button("Reset"));
    await click(within(dialog()).getByRole("button", { name: "Reset" }));
    expect(onRunAction).toHaveBeenCalledTimes(1);
    expect(onRunAction).toHaveBeenCalledWith("reset", expect.objectContaining({ userName: "ada" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });
});

describe("SetupPage Connect and Disconnect", () => {
  it("draws Disconnect and Save only while the supplied page says connected", async () => {
    const onRunAction = ok();
    const { rerender } = render(<SetupPage page={page()} pageKey="a" onRunAction={onRunAction} />);
    const names = () => ["Connect", "Disconnect", "Save"].filter((name) => screen.queryByRole("button", { name }));
    expect(names()).toEqual(["Connect"]);

    await click(button("Connect"));
    expect(onRunAction).toHaveBeenLastCalledWith("save", expect.objectContaining({ userName: "ada" }));
    expect(names()).toEqual(["Connect"]);

    rerender(<SetupPage page={page("connected")} pageKey="a" onRunAction={onRunAction} />);
    expect(cardStatus()).toBe("connected");
    expect(names()).toEqual(["Disconnect", "Save"]);
    await click(button("Save"));
    expect(onRunAction).toHaveBeenCalledTimes(2);
    expect(onRunAction).toHaveBeenLastCalledWith("save", expect.objectContaining({ userName: "ada" }));
    rerender(<SetupPage page={page("disconnected")} pageKey="a" onRunAction={onRunAction} />);
    expect(cardStatus()).toBe("disconnected");
    expect(names()).toEqual(["Connect"]);
  });

  it.each([
    ["Check", "disconnected", true],
    ["Check", "connected", false],
    ["Connect", "disconnected", true],
    ["Connect", "disconnected", false],
    ["Save", "connected", false],
    ["Disconnect", "connected", true],
    ["Disconnect", "connected", false],
  ] as const)("shows the supplied status after %s on a %s card answers ok %s", async (name, status, succeeded) => {
    const onRunAction = vi.fn(async () => ({ ok: succeeded }));
    render(<SetupPage page={page(status)} pageKey="a" onRunAction={onRunAction} />);
    await click(button(name));
    if (name === "Disconnect") await click(within(dialog()).getByRole("button", { name }));
    expect(onRunAction).toHaveBeenCalledTimes(1);
    expect(cardStatus()).toBe(status);
    expect(screen.getByText("Signed in")).toBeTruthy();
    for (const shown of status === "connected" ? ["Disconnect", "Save"] : ["Connect"]) {
      expect(button(shown).disabled).toBe(false);
    }
  });

  // Catches: a focus that is lost with Disconnect, whenever the new page comes.
  it.each([
    ["before the answer", 0],
    ["with the answer", 1],
    ["after the closed dialog gave the focus back", 2],
  ])("moves the focus to Connect when the page says disconnected %s", async (_when, step) => {
    const { onRunAction, answer } = held();
    const later = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    const { rerender } = render(<SetupPage page={page("connected")} pageKey="a" onRunAction={onRunAction} />);
    const disconnected = () =>
      rerender(<SetupPage page={page("disconnected")} pageKey="a" onRunAction={onRunAction} />);
    button("Disconnect").focus();
    await click(button("Disconnect"));
    await click(within(dialog()).getByRole("button", { name: "Disconnect" }));
    if (step === 0) disconnected();
    await answer();
    if (step === 1) disconnected();
    await later();
    if (step === 2) {
      expect(document.activeElement).toBe(button("Disconnect"));
      disconnected();
      await later();
    }
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(document.activeElement).toBe(button("Connect"));
  });

  // Catches: taking the focus from where the person went meanwhile.
  it("leaves the focus where the person put it after a disconnect", async () => {
    const { rerender } = render(<SetupPage page={page("connected")} pageKey="a" onRunAction={ok()} />);
    await click(button("Disconnect"));
    await click(within(dialog()).getByRole("button", { name: "Disconnect" }));
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    input("User").focus();
    rerender(<SetupPage page={page("disconnected")} pageKey="a" onRunAction={ok()} />);
    expect(document.activeElement).toBe(input("User"));
  });

  const roleButton = (role: "connect" | "disconnect", id: string, label: string) => ({
    component: "action-button",
    props: { actionId: `${role}-${id}`, label, role },
  });
  const cardOf = (status: Status, checkActionId: string) => ({ component: "status-card", props: { status, checkActionId } });
  const pageWith = (...children: object[]) =>
    ({ component: "page", props: { title: "Made-up" }, children }) as unknown as SetupPageNode;
  const actions = () => screen.getAllByRole("button").map((b) => b.textContent).filter((name) => name !== "Check");
  const disconnect = async () => {
    await click(button("Disconnect"));
    await click(within(dialog()).getByRole("button", { name: "Disconnect" }));
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
  };

  // Catches: Save and the focus decided by the list a button stands in, not by its card.
  it.each([
    ["Connect outside the columns", (status: Status) => pageWith(
      roleButton("connect", "a", "Connect"),
      { component: "columns", children: [roleButton("disconnect", "a", "Disconnect"), cardOf(status, "probe")] },
    ), ["Save", "Disconnect"]],
    ["Disconnect outside the columns", (status: Status) => pageWith(
      { component: "columns", children: [roleButton("connect", "a", "Connect"), cardOf(status, "probe")] },
      roleButton("disconnect", "a", "Disconnect"),
    ), ["Save", "Disconnect"]],
  ] as Array<[string, (status: Status) => SetupPageNode, string[]]>)("counts the two buttons of a card together: %s", async (_where, of, connected) => {
    const { rerender } = render(<SetupPage page={of("connected")} pageKey="a" onRunAction={ok()} />);
    expect(actions()).toEqual(connected);
    await disconnect();
    rerender(<SetupPage page={of("disconnected")} pageKey="a" onRunAction={ok()} />);
    expect(actions()).toEqual(["Connect"]);
    expect(document.activeElement).toBe(button("Connect"));
  });

  // Catches: a focus that goes to the button of another card, and one that is lost when the page drops Disconnect.
  it("moves the focus to the Connect of the same card, also when the page has no Disconnect any more", async () => {
    const account = (id: string, status: Status, ...more: object[]) => ({
      component: "columns",
      children: [roleButton("connect", id, `Connect ${id}`), ...more, cardOf(status, `probe-${id}`)],
    });
    const before = pageWith(account("x", "disconnected"), account("y", "connected", roleButton("disconnect", "y", "Disconnect")));
    const { rerender } = render(<SetupPage page={before} pageKey="a" onRunAction={ok()} />);
    expect(actions()).toEqual(["Connect x", "Disconnect", "Save"]);
    await disconnect();
    rerender(<SetupPage page={pageWith(account("x", "disconnected"), account("y", "disconnected"))} pageKey="a" onRunAction={ok()} />);
    expect(actions()).toEqual(["Connect x", "Connect y"]);
    expect(document.activeElement).toBe(button("Connect y"));
  });

  // Catches: a focus that another card takes or uses up because it shares an action id.
  it.each([
    ["the check", ["probe", "probe"], ["connect-x", "connect-y"], ["disconnect-x", "disconnect-y"]],
    ["the check and the connect action", ["probe", "probe"], ["connect", "connect"], ["disconnect-x", "disconnect-y"]],
    ["the disconnect action", ["probe-x", "probe-y"], ["connect-x", "connect-y"], ["disconnect", "disconnect"]],
    ["all actions", ["probe", "probe"], ["connect", "connect"], ["disconnect", "disconnect"]],
  ])("moves the focus to the right Connect when two cards share %s", async (_what, check, connects, disconnects) => {
    const row = (i: number, name: string, status: Status) => ({
      component: "columns",
      children: [
        { component: "action-button", props: { actionId: connects[i], label: `Connect ${name}`, role: "connect" } },
        { component: "action-button", props: { actionId: disconnects[i], label: "Disconnect", role: "disconnect" } },
        cardOf(status, check[i]),
      ],
    });
    const of = (status: Status) => pageWith(row(0, "x", "disconnected"), row(1, "y", status));
    const { onRunAction, answer } = held();
    const { rerender } = render(<SetupPage page={of("connected")} pageKey="a" onRunAction={onRunAction} />);
    await disconnect();
    await answer();
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    rerender(<SetupPage page={of("disconnected")} pageKey="a" onRunAction={onRunAction} />);
    expect(actions()).toEqual(["Connect x", "Connect y"]);
    expect(document.activeElement).toBe(button("Connect y"));
  });

  // Catches: a focus that jumps to Connect long after a disconnect that failed.
  it("takes no focus once the person went on after a disconnect", async () => {
    const of = (status: Status) =>
      pageWith({
        component: "columns",
        children: [
          { component: "field", props: { name: "user", label: "User", kind: "text" } },
          roleButton("connect", "a", "Connect"),
          roleButton("disconnect", "a", "Disconnect"),
          cardOf(status, "probe"),
        ],
      });
    const { onRunAction, answer } = held();
    const { rerender } = render(<SetupPage page={of("connected")} pageKey="a" onRunAction={onRunAction} />);
    await disconnect();
    await answer({ ok: false });
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    act(() => input("User").focus());
    act(() => input("User").blur());
    rerender(<SetupPage page={of("disconnected")} pageKey="a" onRunAction={onRunAction} />);
    expect(document.activeElement).toBe(document.body);
  });

  // Catches: "Save" where the button adds one more connection.
  it("keeps Connect on a connected card of a page without a disconnect button", () => {
    const connect = { component: "action-button", props: { actionId: "add", label: "Connect", role: "connect" } };
    const card = { component: "status-card", props: { status: "connected" } };
    const only = { component: "page", props: { title: "Made-up" }, children: [{ component: "columns", children: [connect, card] }] };
    render(<SetupPage page={only as SetupPageNode} pageKey="a" onRunAction={ok()} />);
    expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual(["Connect"]);
  });

  it("asks before it disconnects", async () => {
    const onRunAction = ok();
    render(<SetupPage page={page("connected")} pageKey="a" onRunAction={onRunAction} />);

    await click(button("Disconnect"));
    expect(within(dialog()).getByText("Disconnect connector?")).toBeTruthy();
    expect(onRunAction).not.toHaveBeenCalled();
    await click(within(dialog()).getByRole("button", { name: "Disconnect" }));

    expect(onRunAction).toHaveBeenCalledWith("remove", expect.objectContaining({ userName: "ada" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });
});

describe("SetupPage keeps what was typed", () => {
  it("keeps the values over a tab switch and a new order of the tabs", async () => {
    const onRunAction = ok();
    const { rerender } = render(<SetupPage page={page()} pageKey="a" onRunAction={onRunAction} />);
    type("API key", "s3cret");
    fireEvent.mouseDown(screen.getByRole("tab", { name: "More" }));
    type("Builder", "grace");
    expect(screen.getByRole("tab", { name: "More" }).getAttribute("data-state")).toBe("active");
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Setup" }));

    rerender(<SetupPage page={page("disconnected", true)} pageKey="a" onRunAction={onRunAction} />);

    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["More", "Setup"]);
    expect(screen.getByRole("tab", { name: "Setup" }).getAttribute("data-state")).toBe("active");
    expect(input("API key").value).toBe("s3cret");
    expect(input("Builder").value).toBe("grace");
    openTab("More");
    await click(button("Sync now"));
    expect(onRunAction).toHaveBeenCalledWith("sync", expect.objectContaining({ apiKey: "s3cret", constructor: "grace" }));
  });

  it("drops the values when the page key changes", () => {
    const { rerender } = render(<SetupPage page={page()} pageKey="a" onRunAction={ok()} />);
    type("API key", "s3cret");
    type("User", "grace");
    rerender(<SetupPage page={page()} pageKey="b" onRunAction={ok()} />);
    expect(input("API key").value).toBe("");
    expect(input("User").value).toBe("ada");
  });

  it("never shows a typed secret in a field of another kind", () => {
    const one = (child: object) =>
      ({ component: "page", props: { title: "Made-up" }, children: [child] }) as SetupPageNode;
    const onRunAction = ok();
    const { rerender } = render(
      <SetupPage
        page={one({ component: "secret-field", props: { name: "key", label: "Key" } })}
        pageKey="a"
        onRunAction={onRunAction}
      />,
    );
    type("Key", "s3cret");
    rerender(
      <SetupPage
        page={one({ component: "field", props: { kind: "text", name: "key", label: "Key" } })}
        pageKey="a"
        onRunAction={onRunAction}
      />,
    );
    expect(input("Key").value).toBe("");
  });
});

const pageOf = (...children: object[]) =>
  ({ component: "page", props: { title: "Made-up" }, children }) as SetupPageNode;

/** One connection in its own columns. `shared` gives every connection the same action ids. */
const account = (id: string, status: Status = "disconnected", shared = false) => {
  const own = shared ? "" : `-${id}`;
  return {
    component: "columns",
    children: [
      { component: "action-button", props: { actionId: `save${own}`, label: `Connect ${id}`, role: "connect" } },
      { component: "action-button", props: { actionId: `remove${own}`, label: `Disconnect ${id}`, role: "disconnect" } },
      { component: "status-card", props: { status, checkActionId: `probe${own}` } },
    ],
  };
};

const cardStatuses = () =>
  [...document.querySelectorAll('[data-slot="connection-status-badge"]')].map((badge) =>
    badge.getAttribute("data-status"),
  );

const supply = (first: SetupPageNode, onRunAction: () => Promise<SetupPageActionResult> = ok()) => {
  const view = render(<SetupPage page={first} pageKey="a" onRunAction={onRunAction} />);
  return (next: SetupPageNode) => view.rerender(<SetupPage page={next} pageKey="a" onRunAction={onRunAction} />);
};

describe("SetupPage runs one action of a card at a time", () => {
  const both = () => pageOf(account("x", "connected"), account("y", "connected"));
  // By place in the document, also behind an open confirmation.
  const off = (name: string, at = 0) =>
    (screen.getAllByRole("button", { name, hidden: true })[at] as HTMLButtonElement).disabled;
  const offs = () => ({
    x: [off("Check", 0), off("Save", 0), off("Disconnect x")],
    y: [off("Check", 1), off("Save", 1), off("Disconnect y")],
  });
  const none = [false, false, false];
  const all = [true, true, true];
  const press = (name: string) => click(screen.getAllByRole("button", { name })[0]);

  it.each(["Check", "Save", "Disconnect x"])(
    "disables the actions of a card while its %s runs, and none of another card",
    async (name) => {
      const { onRunAction, answer } = held();
      supply(both(), onRunAction);
      expect(offs()).toEqual({ x: none, y: none });
      await press(name);
      if (name === "Disconnect x") await click(within(dialog()).getByRole("button", { name }));
      expect(offs()).toEqual({ x: all, y: none });
      await answer();
      expect(offs()).toEqual({ x: none, y: none });
    },
  );

  it("does not start Connect while Check runs", async () => {
    const { onRunAction, answer } = held();
    supply(pageOf(account("x")), onRunAction);
    await press("Check");
    await press("Connect x");
    expect(onRunAction).toHaveBeenCalledTimes(1);
    await answer({ ok: false });
    expect(cardStatuses()).toEqual(["disconnected"]);
    await press("Connect x");
    expect(onRunAction).toHaveBeenCalledTimes(2);
    await answer();
  });

  it.each([
    ["Check", "Connect x"],
    ["Connect x", "Check"],
  ])("starts %s only, when %s is pressed before the card is drawn again", async (first, second) => {
    const { onRunAction, answer } = held();
    supply(pageOf(account("x")), onRunAction);
    const buttons = [first, second].map((name) => button(name));
    await act(async () => buttons.forEach((element) => fireEvent.click(element)));
    expect(onRunAction).toHaveBeenCalledTimes(1);
    expect((onRunAction.mock.calls[0] as unknown[])[0]).toBe(first === "Check" ? "probe-x" : "save-x");
    await answer();
  });

  it("keeps a card busy over a newly supplied page", async () => {
    const { onRunAction, answer } = held();
    const next = supply(both(), onRunAction);
    await press("Check");
    next(pageOf(account("y", "connected"), account("x", "connected")));
    expect(off("Save", 1)).toBe(true);
    expect(off("Disconnect x")).toBe(true);
    expect(off("Save", 0)).toBe(false);
    await answer();
  });

  const role = (name: "connect" | "disconnect") => ({
    component: "action-button",
    props: { actionId: name, label: name, role: name },
  });
  const card = {
    component: "status-card",
    props: { status: "connected", checkActionId: "probe" },
  };

  it.each(["Check", "Save"])("counts buttons outside the columns to the only card: %s runs", async (name) => {
    const { onRunAction, answer } = held();
    supply(pageOf(role("connect"), role("disconnect"), { component: "columns", children: [card] }), onRunAction);
    await press(name);
    expect([off("Check"), off("Save"), off("disconnect")]).toEqual(all);
    await answer();
  });

  it("leaves free a button without a role, and a role button that reads no card", async () => {
    const { onRunAction, answer } = held();
    const plain = { component: "action-button", props: { actionId: "sync", label: "Sync" } };
    const columns = account("x");
    supply(pageOf(role("connect"), { ...columns, children: [...columns.children, plain] }, account("y")), onRunAction);
    await press("Check");
    expect(off("Connect x")).toBe(true);
    expect(off("Sync")).toBe(false);
    expect(off("connect")).toBe(false);
    await answer();
    await press("Sync");
    expect([off("Check"), off("Connect x")]).toEqual([false, false]);
    await answer();
  });

  it("makes two cards busy together when they declare the same action ids", async () => {
    const { onRunAction, answer } = held();
    supply(pageOf(account("x", "connected", true), account("y", "connected", true)), onRunAction);
    await press("Check");
    expect(offs()).toEqual({ x: all, y: all });
    await answer();
  });
});

describe("SetupPage never confirms on another node", () => {
  it("keeps a confirmation open when another button gets its answer", async () => {
    const { onRunAction, answer } = held();
    render(<SetupPage page={page()} pageKey="a" onRunAction={onRunAction} />);
    openTab("More");
    await click(button("Sync now"));
    await click(button("Reset"));
    await answer();
    expect(dialog()).toBeTruthy();
  });

  it.each([
    ["reorders", [account("y", "connected", true), account("x", "connected", true)]],
    ["removes", [account("y", "connected", true)]],
  ])("closes the Disconnect confirmation when a page %s the columns", async (_what, columns) => {
    const onRunAction = ok();
    const next = supply(pageOf(account("x", "connected", true), account("y", "connected", true)), onRunAction);
    await click(button("Disconnect x"));
    expect(dialog()).toBeTruthy();
    next(pageOf(...columns));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(onRunAction).not.toHaveBeenCalled();
  });

  const reset = (confirm?: string, label = "Reset") => ({
    component: "action-button",
    props: { actionId: "reset", label, ...(confirm ? { confirm } : {}) },
  });

  it.each([
    ["reorders", [reset("Second.", "Reset two"), reset("First.", "Reset one")]],
    ["removes", [reset("Second.", "Reset two")]],
    ["drops the confirmation of", [reset(undefined, "Reset one"), reset("Second.", "Reset two")]],
  ])("closes the confirmation of a button when a page %s it", async (_what, buttons) => {
    const onRunAction = ok();
    const both = [reset("First.", "Reset one"), reset("Second.", "Reset two")];
    const next = supply(pageOf(...both), onRunAction);
    await click(button("Reset one"));
    next(pageOf(...buttons));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    next(pageOf(...both));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(onRunAction).not.toHaveBeenCalled();
  });
});

describe("SetupPage keeps a typed value only while the page can take it", () => {
  const text = (kind = "text") => ({ component: "field", props: { kind, name: "k", label: "K" } });
  const secret = { component: "secret-field", props: { name: "k", label: "K" } };
  const other = { component: "text", props: { text: "other" } };
  const send = { component: "action-button", props: { actionId: "send", label: "Send" } };

  it.each([
    ["a text field that was removed", text(), other],
    ["a secret field that was removed", secret, other],
    ["a secret field that was a text field in between", secret, text()],
    ["a text field that was a secret field in between", text(), secret],
    ["a text field that was a url field in between", text(), text("url")],
  ])("starts %s afresh", async (_what, field, between) => {
    const onRunAction = ok();
    const next = supply(pageOf(field, send), onRunAction);
    type("K", "typed");
    next(pageOf(between, send));
    next(pageOf(field, send));
    expect(input("K").value).toBe("");
    await click(button("Send"));
    expect(onRunAction).toHaveBeenCalledWith("send", { k: "" });
  });

  it("sends no value of a removed field, and keeps one over a new order of the fields", async () => {
    const onRunAction = ok();
    const second = { component: "field", props: { kind: "text", name: "j", label: "J" } };
    const next = supply(pageOf(text(), second, send), onRunAction);
    type("K", "typed");
    type("J", "too");
    next(pageOf(send, second, text()));
    expect(input("K").value).toBe("typed");
    next(pageOf(second, send));
    await click(button("Send"));
    expect(onRunAction).toHaveBeenCalledWith("send", { j: "too" });
  });

  it("forgets a choice that the select no longer offers", () => {
    const select = (...values: string[]) => ({
      component: "field",
      props: { kind: "select", name: "k", label: "K", options: values.map((v) => ({ value: v, label: v })) },
    });
    const next = supply(pageOf(select("one", "two")));
    fireEvent.keyDown(screen.getByRole("combobox", { name: "K" }), { key: "Enter" });
    fireEvent.keyDown(screen.getByRole("option", { name: "two" }), { key: "Enter" });
    next(pageOf(select("two", "one")));
    expect(screen.getByRole("combobox", { name: "K" }).textContent).toBe("two");
    next(pageOf(select("one")));
    next(pageOf(select("one", "two")));
    expect(screen.getByRole("combobox", { name: "K" }).textContent).toBe("one");
  });
});

describe("SetupPage keeps the open tab only while the page has it", () => {
  it("shows the first tab when the open one is removed, also after it is back", () => {
    const tab = (id: string) => ({
      component: "tab",
      props: { id, label: id },
      children: [{ component: "text", props: { text: id } }],
    });
    const tabs = (...ids: string[]) => pageOf({ component: "tabs", children: ids.map(tab) });
    const openTab = () => screen.getByRole("tab", { selected: true }).textContent;
    const next = supply(tabs("one", "two"));
    fireEvent.mouseDown(screen.getByRole("tab", { name: "two" }));
    next(tabs("two", "one"));
    expect(openTab()).toBe("two");
    next(tabs("one"));
    expect(openTab()).toBe("one");
    next(tabs("one", "two"));
    expect(openTab()).toBe("one");
  });
});

const tabsOf = (...ids: string[]) => ({
  component: "tabs",
  children: ids.map((id) => ({
    component: "tab",
    props: { id, label: id },
    children: [{ component: "text", props: { text: `body of ${id}` } }],
  })),
});

const shownTabs = () => screen.getAllByRole("tab", { selected: true }).map((tab) => tab.textContent);

describe("SetupPage keeps the shown tab from the first drawing on", () => {
  it("shows the same tab after a new order, with no tab chosen by hand", () => {
    const next = supply(pageOf(tabsOf("one", "two")));
    next(pageOf(tabsOf("two", "one")));
    expect(shownTabs()).toEqual(["one"]);
  });

  it("shows the same tab after a new order that follows a fallback", () => {
    const next = supply(pageOf(tabsOf("one", "two", "three")));
    next(pageOf(tabsOf("two", "three")));
    expect(shownTabs()).toEqual(["two"]);
    next(pageOf(tabsOf("three", "two")));
    expect(shownTabs()).toEqual(["two"]);
    next(pageOf(tabsOf("one", "three", "two")));
    expect(shownTabs()).toEqual(["two"]);
  });

  it("keeps the shown tab of each group when the groups change places", () => {
    const next = supply(pageOf(tabsOf("a1", "a2"), tabsOf("b1", "b2")));
    fireEvent.mouseDown(screen.getByRole("tab", { name: "a2" }));
    expect(shownTabs()).toEqual(["a2", "b1"]);
    next(pageOf(tabsOf("b2", "b1"), tabsOf("a1", "a2")));
    expect(shownTabs()).toEqual(["b1", "a2"]);
  });
});

const oneField = (props: object, component = "field") =>
  pageOf({ component, props: { name: "k", label: "K", ...props } }, {
    component: "action-button",
    props: { actionId: "send", label: "Send" },
  });

/** Presses Send and reads what the action received for the field. */
async function sent(onRunAction: ReturnType<typeof ok>) {
  await click(button("Send"));
  const [, values] = onRunAction.mock.calls.at(-1) as unknown as [string, Record<string, string>];
  return values.k;
}

describe("SetupPage hands an action what the person sees", () => {
  it.each([
    ["text", "a line break", "a\nb", "ab"],
    ["text", "a carriage return", "a\r\nb", "ab"],
    ["text", "outer spaces", "  a  ", "  a  "],
    ["text", "a tab character", "a\tb", "a\tb"],
    ["url", "a line break", "https://x.test/a\nb", "https://x.test/ab"],
    ["url", "outer spaces", "  https://x.test  ", "https://x.test"],
    ["url", "outer tabs and line breaks", "\t\nhttps://x.test\r\n\t", "https://x.test"],
    ["url", "a tab character", "https://x.test/a\tb", "https://x.test/a\tb"],
  ])("for a %s default with %s", async (kind, _what, defaultValue, seen) => {
    const onRunAction = ok();
    render(<SetupPage page={oneField({ kind, defaultValue })} pageKey="a" onRunAction={onRunAction} />);
    expect(input("K").value).toBe(seen);
    expect(await sent(onRunAction)).toBe(input("K").value);
  });

  it.each([
    ["text", "field", " a\n\tb "],
    ["url", "field", " https://x.test/\nb\t "],
    ["secret", "secret-field", " a\n\tb "],
  ])("for text put into a %s field", async (kind, component, typed) => {
    const onRunAction = ok();
    const props = kind === "secret" ? {} : { kind };
    render(<SetupPage page={oneField(props, component)} pageKey="a" onRunAction={onRunAction} />);
    type("K", typed);
    expect(input("K").value).not.toContain("\n");
    expect(await sent(onRunAction)).toBe(input("K").value);
  });

  it.each(["a\nb", "  a  ", "a\tb"])("for the select option %j", async (value) => {
    const onRunAction = ok();
    const options = [
      { value: "other", label: "Other" },
      { value, label: "Meant" },
    ];
    const props = { kind: "select", options, defaultValue: value };
    render(<SetupPage page={oneField(props)} pageKey="a" onRunAction={onRunAction} />);
    expect(screen.getByRole("combobox", { name: "K" }).textContent).toBe("Meant");
    expect(await sent(onRunAction)).toBe(value);
  });

  it("draws no control for a default that is not among the options", () => {
    const props = { kind: "select", options: [{ value: "a", label: "A" }], defaultValue: "b" };
    render(<SetupPage page={oneField(props)} pageKey="a" onRunAction={ok()} />);
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
  });

  it("reads a field of a tab that is not shown, from behind a confirmation", async () => {
    const onRunAction = ok();
    const tab = (id: string, child: object) => ({ component: "tab", props: { id, label: id }, children: [child] });
    const address = { component: "field", props: { kind: "url", name: "k", label: "K", defaultValue: " https://x.test " } };
    const reset = { component: "action-button", props: { actionId: "send", label: "Send", confirm: "Sure?" } };
    const view = pageOf({ component: "tabs", children: [tab("act", reset), tab("data", address)] });
    render(<SetupPage page={view} pageKey="a" onRunAction={onRunAction} />);
    await click(button("Send"));
    await click(within(dialog()).getByRole("button", { name: "Send" }));
    expect(onRunAction).toHaveBeenCalledWith("send", { k: "https://x.test" });
  });
});

describe("SetupPage never runs an action twice at once", () => {
  it("ignores a second press, also after leaving the page and coming back", async () => {
    const { onRunAction, answer } = held();
    const { rerender } = render(<SetupPage page={page()} pageKey="a" onRunAction={onRunAction} />);
    openTab("More");

    await click(button("Sync now"));
    expect(button("Sync now").disabled).toBe(true);
    await click(button("Sync now"));
    expect(onRunAction).toHaveBeenCalledTimes(1);

    rerender(<SetupPage page={page()} pageKey="b" onRunAction={onRunAction} />);
    openTab("More");
    expect(button("Sync now").disabled).toBe(false);
    rerender(<SetupPage page={page()} pageKey="a" onRunAction={onRunAction} />);
    openTab("More");
    expect(button("Sync now").disabled).toBe(true);
    await click(button("Sync now"));
    expect(onRunAction).toHaveBeenCalledTimes(1);

    await answer();
    expect(button("Sync now").disabled).toBe(false);
  });

  it("follows the action, not the place, when a page reorders or removes the buttons", async () => {
    const { onRunAction, answer } = held();
    const named = (actionId: string) => ({ component: "action-button", props: { actionId, label: actionId } });
    const next = supply(pageOf(named("one"), named("two")), onRunAction);
    await click(button("one"));
    next(pageOf(named("two"), named("one")));
    expect(button("one").disabled).toBe(true);
    expect(button("two").disabled).toBe(false);
    next(pageOf(named("two")));
    next(pageOf(named("one"), named("two")));
    expect(button("one").disabled).toBe(true);
    await click(button("one"));
    expect(onRunAction).toHaveBeenCalledTimes(1);
    await answer();
    expect(button("one").disabled).toBe(false);
  });

  it("starts one run for two presses before the buttons are drawn again", async () => {
    const { onRunAction, answer } = held();
    render(<SetupPage page={page()} pageKey="a" onRunAction={onRunAction} />);
    openTab("More");
    const sync = button("Sync now");
    await act(async () => {
      fireEvent.click(sync);
      fireEvent.click(sync);
    });
    expect(onRunAction).toHaveBeenCalledTimes(1);
    await answer();
  });

  it("holds a second drawing of the same page too", async () => {
    const { onRunAction, answer } = held();
    render(
      <>
        <SetupPage page={page()} pageKey="a" onRunAction={onRunAction} />
        <SetupPage page={page()} pageKey="a" onRunAction={onRunAction} />
      </>,
    );
    const [first, second] = screen.getAllByRole("button", { name: "Connect" });
    await click(first);
    await click(second);
    expect(onRunAction).toHaveBeenCalledTimes(1);
    await answer();
    await waitFor(() => expect((second as HTMLButtonElement).disabled).toBe(false));
  });
});

describe("SetupPage draws only a checked page", () => {
  const refused: Array<[string, object]> = [
    ["an unknown component", { component: "iframe", props: { title: "x" } }],
    ["a value on a secret field", { component: "secret-field", props: { name: "k", label: "K", defaultValue: "v" } }],
    ["a function", { component: "action-button", props: { actionId: "go", label: "Go", onClick: () => {} } }],
    ["a class name", { component: "text", props: { text: "x", className: "y" } }],
  ];

  it.each(refused)("draws the refusal state and no control for %s", (_what, child) => {
    const bad = {
      component: "page",
      props: { title: "Made-up" },
      children: [{ component: "field", props: { kind: "text", name: "a", label: "A" } }, child],
    } as unknown as SetupPageNode;
    const onRunAction = ok();
    render(<SetupPage page={bad} pageKey="a" onRunAction={onRunAction} />);

    expect(screen.getByRole("alert").textContent).toBe("This connector's setup could not be loaded.");
    expect(document.querySelector('[data-state="error"]')).toBeTruthy();
    expect(document.querySelectorAll("input, button, select, textarea, [role=combobox]")).toHaveLength(0);
    expect(screen.queryByText("Made-up")).toBeNull();
    expect(onRunAction).not.toHaveBeenCalled();
  });
});

describe("SetupPage ships from subpaths only", () => {
  const src = join(__dirname, "..");
  const read = (name: string) => readFileSync(join(src, name), "utf8");

  it("names both subpaths in the export map and neither in a barrel", () => {
    const { exports } = JSON.parse(read("../package.json")) as { exports: Record<string, string> };
    expect(exports["./setup-page"]).toBe("./src/setup-page.tsx");
    expect(exports["./setup-page-nodes"]).toBe("./src/setup-page-nodes.ts");
    expect(read("index.ts")).not.toMatch(/setup-page["'-]/);
    expect(read("marketplace.ts")).not.toMatch(/setup-page["'-]/);
  });

  it("hand-makes no control", () => {
    expect(read("setup-page.tsx")).not.toMatch(/<(input|select|button|textarea|dialog|table)[\s/>]/);
  });
});

type Ids = { check?: string; connect?: string; disconnect?: string };

/** One connected card in its own columns, with the buttons of the given actions. */
const cardWith = (at: string, { check, connect, disconnect }: Ids) => {
  const roleButton = (role: "connect" | "disconnect", actionId: string, label: string) => ({
    component: "action-button",
    props: { actionId, label: `${label} ${at}`, role },
  });
  return {
    component: "columns",
    children: [
      ...(connect ? [roleButton("connect", connect, "Connect")] : []),
      ...(disconnect ? [roleButton("disconnect", disconnect, "Disconnect")] : []),
      { component: "status-card", props: { status: "connected", ...(check ? { checkActionId: check } : {}) } },
    ],
  };
};

/** The labels of the disabled buttons, card by card: Disconnect, Connect or Save, Check. */
const disabled = () =>
  screen
    .getAllByRole("button")
    .filter((element) => (element as HTMLButtonElement).disabled)
    .map((element) => element.textContent);

describe("SetupPage keeps a run with its card over a newly supplied page", () => {
  const x = { check: "probe-x", connect: "save-x" };
  const y = { check: "probe-y", connect: "save-y", disconnect: "remove-y" };
  const allX = ["Disconnect x", "Save", "Check"];
  const allY = ["Disconnect y", "Save", "Check"];
  const both = () => pageOf(cardWith("x", x), cardWith("y", y));

  it.each<[string, SetupPageNode[], string[]]>([
    ["drops the running button", [pageOf(cardWith("x", { check: "probe-x", disconnect: "remove-x" }), cardWith("y", y))], ["Disconnect x", "Check"]],
    ["renames every action of the card", [pageOf(cardWith("x", { check: "probe-2", connect: "save-2", disconnect: "remove-2" }), cardWith("y", y))], allX],
    [
      "drops the running button, then the last action the card had",
      [
        pageOf(cardWith("x", { check: "probe-x", disconnect: "remove-x" }), cardWith("y", y)),
        pageOf(cardWith("x", { disconnect: "remove-x" }), cardWith("y", y)),
      ],
      ["Disconnect x"],
    ],
    ["moves the running button to the other card", [pageOf(cardWith("x", { check: "probe-x" }), cardWith("y", { ...y, connect: "save-x" }))], ["Check", ...allY]],
    [
      "moves the running button out of the columns",
      [
        pageOf(
          { component: "action-button", props: { actionId: "save-x", label: "Connect x", role: "connect" } },
          cardWith("x", { check: "probe-x" }),
          cardWith("y", y),
        ),
      ],
      ["Connect x", "Check"],
    ],
    ["removes the card", [pageOf(cardWith("y", y))], []],
    [
      "adds a card whose actions are all new",
      [pageOf(cardWith("x", x), cardWith("y", y), cardWith("z", { connect: "save-z" }))],
      ["Connect x", "Check", "Connect z"],
    ],
  ])("when the page %s", async (_what, pages, off) => {
    const { onRunAction, answer } = held();
    const next = supply(both(), onRunAction);
    await click(button("Connect x"));
    for (const page of pages) next(page);
    expect(disabled()).toEqual(off);
    await answer();
    expect(disabled()).toEqual([]);
    expect(onRunAction).toHaveBeenCalledTimes(1);
  });

  it("does not offer Disconnect in place of a running Connect", async () => {
    const { onRunAction, answer } = held();
    const next = supply(pageOf(cardWith("x", { connect: "save-x" })), onRunAction);
    await click(button("Connect x"));
    next(pageOf(cardWith("x", { disconnect: "remove-x" })));
    await click(button("Disconnect x"));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await answer();
    await click(button("Disconnect x"));
    expect(dialog()).toBeTruthy();
  });

  it.each([
    ["drops", { connect: "save-x" }, ["Connect x"]],
    ["renames", { check: "probe-2", connect: "save-x" }, ["Connect x", "Check"]],
  ])("reads checking on the card of a check that the page %s", async (_what, ids, offX) => {
    const { onRunAction, answer } = held();
    const next = supply(both(), onRunAction);
    await click(screen.getAllByRole("button", { name: "Check" })[0]);
    next(pageOf(cardWith("x", ids), cardWith("y", y)));
    expect(cardStatuses()).toEqual(["checking", "connected"]);
    expect(disabled()).toEqual(offX);
    await answer();
    expect(cardStatuses()).toEqual(["connected", "connected"]);
    expect(disabled()).toEqual([]);
  });

  it("holds the card after the person left and came back to a renamed page", async () => {
    const { onRunAction, answer } = held();
    const first = render(<SetupPage page={both()} pageKey="a" onRunAction={onRunAction} />);
    await click(button("Connect x"));
    first.unmount();
    const renamed = pageOf(cardWith("x", { connect: "save-2" }), cardWith("y", y));
    render(<SetupPage page={renamed} pageKey="a" onRunAction={onRunAction} />);
    expect(disabled()).toEqual(["Connect x"]);
    await answer();
    expect(disabled()).toEqual([]);
  });

  it("holds no card for a button that belongs to none, also over renamed actions", async () => {
    const { onRunAction, answer } = held();
    const sync = { component: "action-button", props: { actionId: "sync", label: "Sync" } };
    const next = supply(pageOf(cardWith("x", x), sync), onRunAction);
    await click(button("Sync"));
    next(pageOf(cardWith("x", { check: "probe-2", connect: "save-2" }), sync));
    expect(disabled()).toEqual(["Sync"]);
    await answer();
  });

  it("makes two cards busy together when they share one action id", async () => {
    const { onRunAction, answer } = held();
    const shared = pageOf(cardWith("x", { check: "probe-x", connect: "save" }), cardWith("y", { ...y, connect: "save" }));
    supply(shared, onRunAction);
    await click(screen.getAllByRole("button", { name: "Check" })[0]);
    expect(disabled()).toEqual(["Connect x", "Check", ...allY]);
    expect(cardStatuses()).toEqual(["checking", "connected"]);
    await answer();
  });

  it.each(["Check", "Save again"])("counts a button without a role to the card of its action id: %s runs", async (name) => {
    const { onRunAction, answer } = held();
    const again = { component: "action-button", props: { actionId: "save-x", label: "Save again" } };
    supply(pageOf(cardWith("x", x), again), onRunAction);
    await click(button(name));
    expect(disabled()).toEqual(["Connect x", "Check", "Save again"]);
    await answer();
    expect(disabled()).toEqual([]);
  });
});

describe("SetupPage waits for the answer of an action", () => {
  it.each(["Reset", "Disconnect"])("keeps the %s confirmation open; Cancel and Escape do nothing", async (name) => {
    const { onRunAction, answer } = held();
    render(<SetupPage page={page("connected")} pageKey="a" onRunAction={onRunAction} />);
    if (name === "Reset") openTab("More");
    await click(button(name));
    await click(within(dialog()).getByRole("button", { name }));
    const cancel = within(dialog()).getByRole("button", { name: "Cancel" }) as HTMLButtonElement;
    expect(cancel.disabled).toBe(true);
    await click(cancel);
    await act(async () => void fireEvent.keyDown(dialog(), { key: "Escape" }));
    expect(screen.queryByRole("alertdialog")).not.toBeNull();
    await answer();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(onRunAction).toHaveBeenCalledTimes(1);
  });

  it("frees the buttons when the callback throws at once", async () => {
    const onRunAction = vi.fn((): Promise<SetupPageActionResult> => {
      throw new Error("no handler");
    });
    render(<SetupPage page={page("connected")} pageKey="a" onRunAction={onRunAction} />);
    await click(button("Check"));
    expect([button("Check").disabled, button("Save").disabled]).toEqual([false, false]);
    await click(button("Disconnect"));
    await click(within(dialog()).getByRole("button", { name: "Disconnect" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await click(button("Check"));
    expect(onRunAction).toHaveBeenCalledTimes(3);
  });
});

describe("SetupPage keeps a typed secret out of the value attribute", () => {
  const secret = { component: "secret-field", props: { name: "k", label: "K" } };
  const text = { component: "field", props: { kind: "text", name: "k", label: "K" } };
  const send = { component: "action-button", props: { actionId: "send", label: "Send" } };
  const status = { component: "status-card", props: { status: "connected" } };

  it("writes it into no attribute, also in a field that a new page draws elsewhere", async () => {
    const onRunAction = ok();
    const next = supply(pageOf(secret, send), onRunAction);
    const clean = () => {
      expect(input("K").value).toBe("s3cret");
      expect(input("K").getAttribute("value")).toBeNull();
      expect(document.body.innerHTML).not.toContain("s3cret");
    };
    type("K", "s3cret");
    clean();
    next(pageOf(secret, send));
    clean();
    // Into columns: the control is drawn anew, and takes the typed text.
    next(pageOf({ component: "columns", children: [secret, status] }, send));
    clean();
    await click(button("Send"));
    expect(onRunAction).toHaveBeenCalledWith("send", { k: "s3cret" });
  });

  it("does not put the text of a text field into the secret field of the same name", () => {
    const next = supply(pageOf(text));
    type("K", "typed");
    next(pageOf(secret));
    expect(input("K").value).toBe("");
  });
});
