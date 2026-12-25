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
          // Declared the other way round: the row still puts Connect first.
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

const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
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
    expect(button("Sync now")).toBeTruthy();
    expect(button("Reset")).toBeTruthy();
    expect(document.querySelector("b")).toBeNull();
  });

  it("puts Connect before Disconnect in one row", () => {
    render(<SetupPage page={page()} pageKey="a" onRunAction={ok()} />);
    const row = button("Connect").parentElement!;
    expect(within(row).getAllByRole("button").map((b) => b.textContent)).toEqual(["Connect", "Disconnect"]);
  });

  it("keeps the secret field masked and empty", () => {
    render(<SetupPage page={page("connected")} pageKey="a" onRunAction={ok()} />);
    expect(input("API key").type).toBe("password");
    expect(input("API key").value).toBe("");
    expect(input("API key").getAttribute("autocomplete")).toBe("off");
    expect(screen.getByText("Write-only — the stored value is never shown again.")).toBeTruthy();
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

  it("sends no field value with Check, and shows the answer on the card", async () => {
    const { onRunAction, answer } = held();
    render(<SetupPage page={page()} pageKey="a" onRunAction={onRunAction} />);
    type("API key", "s3cret");

    await click(button("Check"));
    expect(onRunAction).toHaveBeenCalledWith("probe", {});
    expect(cardStatus()).toBe("checking");
    expect(button("Check").disabled).toBe(true);

    await answer({ ok: true });
    expect(cardStatus()).toBe("connected");
    expect(screen.queryByText("Signed in")).toBeNull();
    expect(button("Disconnect").disabled).toBe(false);
  });

  it("takes a rejected promise as a failed action", async () => {
    const onRunAction = vi.fn(async (): Promise<SetupPageActionResult> => {
      throw new Error("no network");
    });
    render(<SetupPage page={page("connected")} pageKey="a" onRunAction={onRunAction} />);
    await click(button("Check"));
    expect(cardStatus()).toBe("disconnected");
  });

  it("blocks a confirmed action until the person accepts", async () => {
    const onRunAction = ok();
    render(<SetupPage page={page()} pageKey="a" onRunAction={onRunAction} />);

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
  it("keeps Disconnect disabled until the card says connected", async () => {
    const onRunAction = ok();
    render(<SetupPage page={page()} pageKey="a" onRunAction={onRunAction} />);
    expect(button("Disconnect").disabled).toBe(true);
    await click(button("Disconnect"));
    expect(screen.queryByRole("alertdialog")).toBeNull();

    await click(button("Connect"));
    expect(onRunAction).toHaveBeenLastCalledWith("save", expect.objectContaining({ userName: "ada" }));
    expect(cardStatus()).toBe("connected");
    expect(button("Disconnect").disabled).toBe(false);
  });

  it("stays disconnected when Connect fails", async () => {
    const onRunAction = vi.fn(async () => ({ ok: false }));
    render(<SetupPage page={page()} pageKey="a" onRunAction={onRunAction} />);
    await click(button("Connect"));
    expect(cardStatus()).toBe("disconnected");
    expect(button("Disconnect").disabled).toBe(true);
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
    expect(cardStatus()).toBe("disconnected");
    expect(button("Disconnect").disabled).toBe(true);
  });

  it("takes the status of a later page over the answer of an action", async () => {
    const onRunAction = ok();
    const { rerender } = render(<SetupPage page={page()} pageKey="a" onRunAction={onRunAction} />);
    await click(button("Connect"));
    expect(cardStatus()).toBe("connected");
    rerender(<SetupPage page={page("disconnected")} pageKey="a" onRunAction={onRunAction} />);
    expect(cardStatus()).toBe("disconnected");
    expect(screen.getByText("Signed in")).toBeTruthy();
    expect(button("Disconnect").disabled).toBe(true);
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

describe("SetupPage shows the status that the supplied page holds", () => {
  it("does not bring an old answer back when a page gives the first status again", async () => {
    const next = supply(pageOf(account("x")));
    await click(button("Connect x"));
    expect(cardStatuses()).toEqual(["connected"]);
    next(pageOf(account("x", "connected")));
    next(pageOf(account("x", "disconnected")));
    expect(cardStatuses()).toEqual(["disconnected"]);
    expect(button("Disconnect x").disabled).toBe(true);
  });

  it("does not move an answer to another card when the columns are reversed", async () => {
    const next = supply(pageOf(account("x"), account("y")));
    await click(button("Connect x"));
    expect(cardStatuses()).toEqual(["connected", "disconnected"]);
    next(pageOf(account("y"), account("x")));
    expect(cardStatuses()).toEqual(["disconnected", "disconnected"]);
    expect(button("Disconnect x").disabled).toBe(true);
    expect(button("Disconnect y").disabled).toBe(true);
  });

  it("does not move an answer to another card when its columns are removed", async () => {
    const next = supply(pageOf(account("x"), account("y")));
    await click(button("Connect x"));
    next(pageOf(account("y")));
    expect(cardStatuses()).toEqual(["disconnected"]);
    expect(button("Disconnect y").disabled).toBe(true);
    next(pageOf(account("x"), account("y")));
    expect(cardStatuses()).toEqual(["disconnected", "disconnected"]);
  });

  it("drops the answer of a check when a page reorders or removes the cards", async () => {
    const next = supply(pageOf(account("x"), account("y")));
    await click(screen.getAllByRole("button", { name: "Check" })[0]);
    expect(cardStatuses()).toEqual(["connected", "disconnected"]);
    next(pageOf(account("y"), account("x")));
    expect(cardStatuses()).toEqual(["disconnected", "disconnected"]);
    await click(screen.getAllByRole("button", { name: "Check" })[0]);
    next(pageOf(account("x")));
    expect(cardStatuses()).toEqual(["disconnected"]);
  });

  it.each(["Connect x", "Check"])("ignores an answer to %s that arrives after a newer page", async (name) => {
    const { onRunAction, answer } = held();
    const next = supply(pageOf(account("x", "disconnected", true)), onRunAction);
    await click(button(name));
    next(pageOf(account("y", "disconnected", true)));
    await answer();
    expect(cardStatuses()).toEqual(["disconnected"]);
    expect(button("Disconnect y").disabled).toBe(true);
  });
});

describe("SetupPage never confirms on another node", () => {
  it("keeps a confirmation open when another button gets its answer", async () => {
    const { onRunAction, answer } = held();
    render(<SetupPage page={page()} pageKey="a" onRunAction={onRunAction} />);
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

type Kept = { outcomes: ReadonlyMap<unknown, unknown> };
type Hook = { memoizedState: Kept | null; next: Hook | null };
type Fiber = { type: unknown; memoizedState: Hook | null; child: Fiber | null; sibling: Fiber | null };

/** The record the drawer keeps about its page, read from React's own tree. */
function keptRecord(container: HTMLElement): Kept {
  const key = Object.keys(container).find((name) => name.startsWith("__reactContainer$"))!;
  const root = (container as unknown as Record<string, { stateNode: { current: Fiber } }>)[key];
  const fibers = [root.stateNode.current];
  while (fibers.length > 0) {
    const fiber = fibers.pop()!;
    if (typeof fiber.type === "function" && fiber.type.name === "CheckedPage") {
      for (let hook = fiber.memoizedState; hook; hook = hook.next) {
        if (hook.memoizedState?.outcomes) return hook.memoizedState;
      }
    }
    fibers.push(...[fiber.child, fiber.sibling].filter((next) => next !== null));
  }
  throw new Error("The drawer keeps no record.");
}

describe("SetupPage keeps nothing of an earlier page", () => {
  it("holds the answers of the supplied page only, over ten supplied pages", async () => {
    const onRunAction = ok();
    const both = () => <SetupPage page={pageOf(account("x"), account("y"))} pageKey="a" onRunAction={onRunAction} />;
    const view = render(both());
    for (let i = 0; i < 10; i += 1) {
      await click(button("Connect x"));
      await click(button("Connect y"));
      expect(keptRecord(view.container).outcomes.size).toBe(2);
      view.rerender(both());
      expect(keptRecord(view.container).outcomes.size).toBe(0);
    }
  });

  it("stores no answer that arrives for an earlier page", async () => {
    const { onRunAction, answer } = held();
    const one = () => <SetupPage page={pageOf(account("x"))} pageKey="a" onRunAction={onRunAction} />;
    const view = render(one());
    await click(button("Connect x"));
    view.rerender(one());
    await answer();
    expect(keptRecord(view.container).outcomes.size).toBe(0);
  });
});

describe("SetupPage never runs an action twice at once", () => {
  it("ignores a second press, also after leaving the page and coming back", async () => {
    const { onRunAction, answer } = held();
    const { rerender } = render(<SetupPage page={page()} pageKey="a" onRunAction={onRunAction} />);

    await click(button("Sync now"));
    expect(button("Sync now").disabled).toBe(true);
    await click(button("Sync now"));
    expect(onRunAction).toHaveBeenCalledTimes(1);

    rerender(<SetupPage page={page()} pageKey="b" onRunAction={onRunAction} />);
    expect(button("Sync now").disabled).toBe(false);
    rerender(<SetupPage page={page()} pageKey="a" onRunAction={onRunAction} />);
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
