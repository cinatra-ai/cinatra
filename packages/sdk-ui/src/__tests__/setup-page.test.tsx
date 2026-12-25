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
    rerender(<SetupPage page={page("connected")} pageKey="a" onRunAction={onRunAction} />);
    expect(cardStatus()).toBe("connected");
    expect(screen.getByText("Signed in")).toBeTruthy();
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
