// The checker of a setup page given as data (cinatra#6005): what it accepts,
// and one test for each form it refuses.
//
// red-first-expect: setup-page-nodes

import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";

import {
  checkSetupPage,
  SETUP_PAGE_COMPONENTS,
  SETUP_PAGE_LIMITS,
  type SetupPageNode,
} from "../setup-page-nodes";

const PAGE: SetupPageNode = {
  component: "page",
  props: { title: "Made-up", description: "Connector setup" },
  children: [
    {
      component: "tabs",
      children: [
        {
          component: "tab",
          props: { id: "setup", label: "Setup" },
          children: [
            {
              component: "columns",
              children: [
                { component: "field", props: { kind: "url", name: "siteUrl", label: "Site address", required: true } },
                { component: "field", props: { kind: "text", name: "userName", label: "User", defaultValue: "ada" } },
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
                    defaultValue: "us",
                  },
                },
                { component: "secret-field", props: { name: "password", label: "Password" } },
                { component: "action-button", props: { actionId: "connect", label: "Connect", role: "connect" } },
                { component: "status-card", props: { status: "disconnected", checkActionId: "check" } },
              ],
            },
          ],
        },
        {
          component: "tab",
          props: { id: "help", label: "Help" },
          children: [{ component: "text", props: { title: "Where", text: "Look at 1 < 2 <b>here</b>." } }],
        },
      ],
    },
  ],
};

/** A page that holds one node, untyped so that a test can break it. */
const withNode = (node: unknown) => ({ component: "page", props: { title: "T" }, children: [node] });

function refusalsOf(raw: unknown) {
  const result = checkSetupPage(raw);
  if (result.ok) throw new Error("the page was accepted");
  for (const refusal of result.refusals) expect(refusal.message.length).toBeGreaterThan(10);
  return result.refusals;
}
const codesOf = (raw: unknown) => refusalsOf(raw).map((refusal) => refusal.code);

const text = { component: "text", props: { text: "a" } };
const button = { actionId: "save", label: "Save" };
const secret = { name: "password", label: "Password" };
const select = { kind: "select", name: "s", label: "S", options: [{ value: "a", label: "A" }] };
const optionList = (length: number) => Array.from({ length }, (_, i) => ({ value: `v${i}`, label: "L" }));

describe("checkSetupPage accepts", () => {
  it("a page with every component of the list, as a new plain copy", () => {
    const used = new Set<string>();
    JSON.stringify(PAGE, (key, value) => {
      if (key === "component") used.add(value);
      return value;
    });
    expect([...used].sort()).toEqual([...SETUP_PAGE_COMPONENTS].sort());

    const result = checkSetupPage(PAGE);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.page).not.toBe(PAGE);
    expect(result.page).toMatchObject(PAGE);
    // It crosses a build border as JSON without a loss.
    expect(JSON.parse(JSON.stringify(result.page))).toEqual(result.page);
  });

  it("a prop that is undefined as an absent prop", () => {
    const result = checkSetupPage(withNode({ component: "text", props: { text: "a", title: undefined } }));
    expect(result.ok && result.page.children[0]).toEqual({ component: "text", props: { text: "a" } });
  });

  it("a page exactly at the node, option and character limits", () => {
    const { nodes, options, characters } = SETUP_PAGE_LIMITS;
    expect(checkSetupPage({ ...withNode(text), children: Array(nodes - 1).fill(text) }).ok).toBe(true);
    const field = { component: "field", props: { ...select, options: optionList(options) } };
    expect(checkSetupPage(withNode(field)).ok).toBe(true);
    const long = { component: "text", props: { text: "a".repeat(characters - 1) } };
    expect(checkSetupPage(withNode(long)).ok).toBe(true);
  });
});

describe("checkSetupPage refuses", () => {
  it.each<[string, unknown, string]>([
    ["an unknown component name", { component: "marquee", props: {} }, "unknown-component"],
    ["an HTML element name", { component: "div", props: {} }, "unknown-component"],
    ["a name of Object.prototype", { component: "constructor", props: {} }, "unknown-component"],
    ["a function as a node", () => text, "function"],
    ["a function as a component", { component: () => null, props: {} }, "function"],
    ["a function as a prop", { component: "action-button", props: { ...button, onClick: () => {} } }, "function"],
    ["a function deep in a prop", { component: "field", props: { ...select, options: [{ value: "a", label: () => "A" }] } }, "function"],
    ["a function as children", { component: "columns", children: () => [] }, "function"],
    ["a React element as a node", createElement("b"), "react-element"],
    ["a React element as a prop", { component: "text", props: { text: createElement("b") } }, "react-element"],
    ["a React element as children", { component: "columns", children: createElement("b") }, "react-element"],
    ["dangerouslySetInnerHTML", { component: "text", props: { text: "a", dangerouslySetInnerHTML: { __html: "x" } } }, "raw-html"],
    ["html on the node", { ...text, html: "x" }, "raw-html"],
    ["className", { component: "text", props: { text: "a", className: "p-4" } }, "class-or-style"],
    ["class", { component: "text", props: { text: "a", class: "p-4" } }, "class-or-style"],
    ["style on the node", { ...text, style: { color: "red" } }, "class-or-style"],
    ["className in an option", { component: "field", props: { ...select, options: [{ value: "a", label: "A", className: "x" }] } }, "class-or-style"],
    ["value on a secret field", { component: "secret-field", props: { ...secret, value: "s3cret" } }, "secret-value"],
    ["defaultValue on a secret field", { component: "secret-field", props: { ...secret, defaultValue: "s3cret" } }, "secret-value"],
    ["an empty value on a secret field", { component: "secret-field", props: { ...secret, value: "" } }, "secret-value"],
    ["an action button without an action id", { component: "action-button", props: { label: "Save" } }, "action-without-id"],
    ["an empty action id", { component: "action-button", props: { ...button, actionId: "" } }, "action-without-id"],
    ["an action id that is a path", { component: "action-button", props: { ...button, actionId: "../other" } }, "action-without-id"],
    ["a class instance", { component: "text", props: { text: new Date() } }, "not-plain-data"],
    ["a huge buffer", { component: "text", props: { text: new Uint8Array(2 ** 27) } }, "not-plain-data"],
    ["a symbol", { component: "text", props: { text: Symbol("a") } }, "not-plain-data"],
    ["a string as a node", "hello", "invalid-node"],
    ["a node without a component", { props: {} }, "invalid-node"],
    ["an unknown node key", { ...text, key: "a" }, "invalid-node"],
    ["children that are no list", { component: "columns", children: { 0: text } }, "invalid-node"],
    ["an unknown prop", { component: "text", props: { text: "a", adminOnly: true } }, "unknown-prop"],
    ["a missing prop", { component: "text", props: {} }, "invalid-prop"],
    ["an unknown field kind", { component: "field", props: { kind: "password", name: "p", label: "P" } }, "invalid-prop"],
    ["a select without options", { component: "field", props: { kind: "select", name: "s", label: "S" } }, "invalid-prop"],
    ["a default that is no option", { component: "field", props: { ...select, defaultValue: "z" } }, "invalid-prop"],
    ["an option with a key it does not have", { component: "field", props: { ...select, options: [{ value: "a", label: "A", adminOnly: true }] } }, "invalid-prop"],
    ["a confirm text on a Disconnect button", { component: "action-button", props: { ...button, role: "disconnect", confirm: "Sure?" } }, "invalid-prop"],
    ["columns without a status card", { component: "columns", children: [text] }, "wrong-children"],
    ["tabs without a tab", { component: "tabs", children: [] }, "wrong-children"],
    ["a status card outside columns", { component: "status-card", props: { status: "connected" } }, "wrong-children"],
    ["children of a text", { ...text, children: [text] }, "wrong-children"],
  ])("%s", (_name, node, code) => {
    expect(codesOf(withNode(node))).toEqual([code]);
  });

  it("a tree that does not start with a page", () => {
    for (const raw of [text, null, undefined]) expect(codesOf(raw)).toEqual(["invalid-node"]);
  });

  it("two fields with one name, a secret field included", () => {
    const field = { component: "field", props: { kind: "text", name: "password", label: "A" } };
    const page = { ...withNode(field), children: [field, { component: "secret-field", props: secret }] };
    expect(codesOf(page)).toEqual(["duplicate-name"]);
  });

  it("a tree that is too deep, also one that holds itself", () => {
    let node: unknown = text;
    for (let i = 0; i < SETUP_PAGE_LIMITS.depth; i += 1) node = { component: "columns", children: [node] };
    expect(codesOf(withNode(node))).toEqual(["too-deep"]);
    const loop: { component: string; children: unknown[] } = { component: "columns", children: [] };
    loop.children.push(loop);
    expect(codesOf(withNode(loop))).toEqual(["too-deep"]);
    const prop: Record<string, unknown> = {};
    prop.self = prop;
    expect(codesOf(withNode({ component: "text", props: { text: prop } }))).toEqual(["too-deep"]);
  });

  it("a tree that is too large", () => {
    const { nodes, options, characters, values } = SETUP_PAGE_LIMITS;
    const tooLarge = [
      { ...withNode(text), children: Array(nodes).fill(text) },
      { ...withNode(text), children: new Array(2 ** 31) },
      withNode({ component: "field", props: { ...select, options: optionList(options + 1) } }),
      // The title of the page has the first character.
      withNode({ component: "text", props: { text: "a".repeat(characters) } }),
      withNode({ component: "text", props: { text: Array(values).fill(1) } }),
    ];
    for (const raw of tooLarge) expect(codesOf(raw)).toEqual(["too-large"]);
  });

  it("a tree whose nested lists together pass the node limit", () => {
    const card = { component: "status-card", props: { status: "connected" } };
    const page = (texts: number) => ({
      ...withNode(text),
      children: [{ component: "columns", children: [card] }, ...Array(texts).fill(text)],
    });
    // The page, the columns node and its card are three nodes.
    expect(checkSetupPage(page(SETUP_PAGE_LIMITS.nodes - 3)).ok).toBe(true);
    expect(codesOf(page(SETUP_PAGE_LIMITS.nodes - 2))).toEqual(["too-large"]);
  });

  it("a tree whose many small objects together pass the value limit, undefined ones included", () => {
    const { values } = SETUP_PAGE_LIMITS;
    const wide = (length: number) => Object.fromEntries(Array.from({ length }, (_, i) => [`k${i}`, undefined]));
    const half = wide(values / 2);
    const pages = [
      withNode({ component: "text", props: { text: [half, half] } }),
      { ...withNode(text), children: [{ ...text, ...half }, { ...text, ...half }] },
      { ...withNode(text), children: [1, 2].map(() => ({ component: "text", props: { text: "a", ...half } })) },
    ];
    for (const raw of pages) expect(codesOf(raw)).toEqual(["too-large"]);
  });

  it("every fault of a page at once, each with its place", () => {
    const page = { ...withNode(text), children: [{ component: "marquee" }, { component: "action-button", props: { label: "Save" } }] };
    expect(refusalsOf(page).map(({ code, path }) => [code, path])).toEqual([
      ["unknown-component", "page.children[0]"],
      ["action-without-id", "page.children[1]"],
    ]);
  });

  it("a secret value without repeating it", () => {
    const refusals = refusalsOf(withNode({ component: "secret-field", props: { ...secret, value: "s3cret" } }));
    expect(JSON.stringify(refusals)).not.toContain("s3cret");
  });

  it("any other given value without repeating it", () => {
    const field = { component: "field", props: { kind: "text", name: "s3cret", label: "A" } };
    const tab = { component: "tab", props: { id: "s3cret", label: "A" }, children: [text] };
    const nodes = [
      { ...withNode(field), children: [field, field] },
      withNode({ component: "tabs", children: [tab, tab] }),
      withNode({ component: "s3cret" }),
      withNode({ component: "text", props: { text: { s3cret: () => {} } } }),
      withNode({ component: "text", props: { text: { s3cretHtml: "a", s3cretClassName: "a" } } }),
      withNode({ component: "status-card", props: { status: "s3cret" } }),
      withNode({ component: "action-button", props: { ...button, actionId: "s3cret/" } }),
      withNode({ component: "field", props: { ...select, defaultValue: "s3cret" } }),
    ];
    for (const raw of nodes) expect(JSON.stringify(refusalsOf(raw))).not.toContain("s3cret");
  });

  it("a getter at any place, without running it", () => {
    const run = vi.fn(() => "a");
    const withGetter = (target: object, key: PropertyKey) =>
      Object.defineProperty(target, key, { get: run, enumerable: true, configurable: true });
    const pages = [
      { ...withNode(text), props: withGetter({}, "title") },
      withNode(withGetter({ props: { text: "a" } }, "component")),
      withGetter({ component: "page", props: { title: "T" } }, "children"),
      { ...withNode(text), children: withGetter([text], 0) },
      withNode({ component: "field", props: { ...select, options: withGetter([], 0) } }),
      withNode({ component: "field", props: { ...select, options: [withGetter({ value: "a" }, "label")] } }),
      withNode({ component: "field", props: { ...select, options: withGetter([...select.options], Symbol.iterator) } }),
    ];
    for (const raw of pages) expect(codesOf(raw)).toContain("not-plain-data");
    expect(run).not.toHaveBeenCalled();
  });

  it("every own property that is not enumerable plain data under a text key, on each object and list", () => {
    const run = vi.fn(() => "a");
    const odd: [string, PropertyKey, PropertyDescriptor][] = [
      ["hidden value", "value", { value: "s3cret", enumerable: false }],
      ["hidden getter", "value", { get: run, enumerable: false }],
      ["getter", "value", { get: run, enumerable: true }],
      ["setter", "value", { set: run, enumerable: true }],
      ["symbol", Symbol("value"), { value: "s3cret", enumerable: true }],
      ["hidden symbol", Symbol("value"), { value: "s3cret", enumerable: false }],
    ];
    for (const [name, key, descriptor] of odd) {
      const add = <T extends object>(target: T): T => Object.defineProperty(target, key, descriptor);
      const option = { value: "a", label: "A" };
      const places: Record<string, unknown> = {
        page: add(withNode(text)),
        "page props": { ...withNode(text), props: add({ title: "T" }) },
        "page children": { ...withNode(text), children: add([text]) },
        node: withNode(add({ ...text })),
        "secret props": withNode({ component: "secret-field", props: add({ ...secret }) }),
        options: withNode({ component: "field", props: { ...select, options: add([option]) } }),
        option: withNode({ component: "field", props: { ...select, options: [add({ label: "A" })] } }),
        "unknown prop": withNode({ component: "text", props: { text: "a", more: add({}) } }),
      };
      for (const [place, raw] of Object.entries(places)) {
        const refusals = refusalsOf(raw);
        expect([name, place, refusals[0].code]).toEqual([name, place, "not-plain-data"]);
        expect(JSON.stringify(refusals)).not.toContain("s3cret");
      }
    }
    expect(run).not.toHaveBeenCalled();
  });

  it("a list with a hole, and an object with too many keys", () => {
    expect(codesOf({ ...withNode(text), children: [text, , text] })).toEqual(["not-plain-data"]);
    const wide = Object.fromEntries(Array.from({ length: SETUP_PAGE_LIMITS.values + 1 }, (_, i) => [`k${i}`, undefined]));
    expect(codesOf({ ...withNode(text), props: wide })).toEqual(["too-large"]);
  });

  describe("an object that only looks plain, before its keys are listed", () => {
    const disguised = <T extends object>(value: T): T => Object.setPrototypeOf(value, Object.prototype);
    const size = 2 ** 20;
    const argumentsObject = (function () {
      // eslint-disable-next-line prefer-rest-params -- the object itself is under test
      return arguments;
    })();
    it.each<[string, () => object]>([
      ["a typed array", () => disguised(new Uint8Array(size))],
      ["a typed array without a prototype", () => Object.setPrototypeOf(new Uint8Array(size), null)],
      ["a typed array that names itself an object", () =>
        Object.defineProperty(disguised(new Uint8Array(size)), Symbol.toStringTag, { value: "Object" })],
      ["an ArrayBuffer", () => disguised(new ArrayBuffer(size))],
      ["a DataView", () => disguised(new DataView(new ArrayBuffer(size)))],
      ["a String object", () => disguised(new String("a".repeat(size)))],
      ["an arguments object", () => argumentsObject],
    ])("%s", (_name, make) => {
      const value = make();
      const listKeys = vi.spyOn(Reflect, "ownKeys");
      try {
        for (const raw of [
          value,
          withNode(value),
          { ...withNode(text), children: value },
          { ...withNode(text), props: value },
          withNode({ component: "text", props: { text: value } }),
        ]) {
          expect(refusalsOf(raw)[0].code).toBe("not-plain-data");
        }
        expect(listKeys.mock.calls.some(([target]) => target === value)).toBe(false);
      } finally {
        listKeys.mockRestore();
      }
    });
  });

  it("an array of a subclass or with a changed prototype", () => {
    for (const list of [class extends Array {}.from([text]), Object.setPrototypeOf([text], Object.prototype)]) {
      expect(codesOf({ ...withNode(text), children: list })).toEqual(["not-plain-data"]);
      expect(codesOf(withNode({ component: "text", props: { text: list } }))).toEqual(["not-plain-data"]);
    }
  });

  it("a list with a huge length and few items, before its keys are listed", () => {
    const list: unknown[] = [text];
    list.length = 2 ** 32 - 1;
    const listKeys = vi.spyOn(Reflect, "ownKeys");
    try {
      expect(codesOf({ ...withNode(text), children: list })).toEqual(["too-large"]);
      expect(codesOf(withNode({ component: "text", props: { text: list } }))).toEqual(["too-large"]);
      expect(listKeys.mock.calls.some(([target]) => target === list)).toBe(false);
    } finally {
      listKeys.mockRestore();
    }
  });

  it("an object with a million own keys, before it reads one of them", () => {
    const wide: Record<string, unknown> = {};
    for (let i = 0; i < 1_000_000; i += 1) wide[`k${i}`] = 1;
    const list = Object.assign([text], Object.fromEntries(optionList(SETUP_PAGE_LIMITS.values + 1).map((o) => [o.value, 1])));
    const read = vi.spyOn(Object, "getOwnPropertyDescriptor");
    try {
      expect(codesOf(wide)).toEqual(["too-large"]);
      wide.$$typeof = 1;
      expect(codesOf(withNode({ component: "text", props: { text: wide } }))).toEqual(["too-large"]);
      expect(codesOf({ ...withNode(text), children: list })).toEqual(["too-large"]);
      expect(read.mock.calls.length).toBeLessThan(100);
    } finally {
      read.mockRestore();
    }
  }, 60_000);

  it("a property name that is too long, at any place", () => {
    const long = { ["k".repeat(61)]: "a" };
    for (const raw of [{ ...withNode(text), ...long }, withNode({ component: "text", props: { text: "a", ...long } }), withNode({ component: "text", props: { text: long } })]) {
      expect(codesOf(raw)).toEqual(["too-large"]);
    }
  });

  it("a property name with control characters, escaped in the path and in the message", () => {
    const key = "a\n\u001b[31m\u009b\u202e\"b";
    const raws = [
      withNode({ component: "text", props: { text: "a", [key]: "x" } }),
      withNode({ component: "text", props: { text: "a", [key]: () => {} } }),
      withNode({ ...text, [key]: "x" }),
      withNode({ ...text, [key]: () => {} }),
    ];
    const shown = String.raw`"a\n\u001b[31m\u009b\u202e\"b"`;
    for (const raw of raws) {
      const [refusal] = refusalsOf(raw);
      expect(refusal.path + refusal.message).toMatch(/^[\x20-\x7e]+$/);
      expect(refusal.path + refusal.message).toContain(shown);
    }
    expect(refusalsOf(raws[1])[0].path).toBe(`page.children[0][${shown}]`);
  });

  it("an object that throws a value which cannot be read, without throwing", () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    const fail = () => {
      throw proxy;
    };
    const hostile = [
      proxy,
      new Proxy({}, { ownKeys: fail }),
      new Proxy({}, { getPrototypeOf: fail }),
      new Proxy({ component: "text" }, { getOwnPropertyDescriptor: fail }),
    ];
    for (const value of hostile) {
      expect(codesOf(value)).toEqual(["not-plain-data"]);
      expect(codesOf(withNode(value))).toEqual(["not-plain-data"]);
    }
    const list = new Proxy([text], { getOwnPropertyDescriptor: fail });
    expect(codesOf({ ...withNode(text), children: list })).toEqual(["not-plain-data"]);
  });

  it("an object that throws while it is read, without throwing", () => {
    const hostile = new Proxy({}, {
      ownKeys: () => {
        throw new Error("no");
      },
    });
    expect(codesOf(withNode(hostile))).toEqual(["not-plain-data"]);
  });
});
