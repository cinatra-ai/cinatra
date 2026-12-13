import { describe, expect, it } from "vitest";
import { A2UI_ENVELOPE_VERSION } from "../a2ui-messages";
import { A2UI_DEFAULT_CATALOG_ID } from "../a2ui-translator";
import type * as Reader from "../a2ui-surface-reader";

// Loaded inside the tests so that this file still loads where the module does
// not exist yet; each test then fails by its assertion.
async function load(): Promise<Partial<typeof Reader>> {
  const modulePath = "../a2ui-surface-reader";
  return (await import(/* @vite-ignore */ modulePath).catch(() => ({}))) as Partial<typeof Reader>;
}

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const SID = "run-3:gate";
const frame = (kind: string, body: Any): Any => ({
  kind,
  surfaceId: SID,
  message: { version: A2UI_ENVELOPE_VERSION, [kind]: { surfaceId: SID, ...body } },
});
const create = () => frame("createSurface", { catalogId: A2UI_DEFAULT_CATALOG_ID, sendDataModel: true });
const comps = (components: Any[]) => frame("updateComponents", { components });
const data = (value: unknown) => frame("updateDataModel", { path: "/", value });

const baseComponents = (): Any[] => [
  { id: "root", component: "Column", children: ["q", "choice", "submit"] },
  { id: "q", component: "Text", text: "Pick?" },
  {
    id: "choice",
    component: "ChoicePicker",
    variant: "multipleSelection",
    options: [
      { label: { path: "/rows/0/title" }, value: "a" },
      { label: { path: "/rows/1/title" }, value: "b" },
    ],
    value: { path: "/selected" },
  },
  { id: "submit", component: "Button", child: "submit-label", variant: "primary", action: { event: { name: "go", context: { selected: { path: "/selected" }, rows: { path: "/rows" } } } } },
  { id: "submit-label", component: "Text", text: "Go" },
];
const baseData = (): Any => ({ selected: [], minSelected: 1, rows: [{ id: "a", title: "A" }, { id: "b", title: "B", detail: "Bd" }] });
const surface = (edit: (c: Any[], d: Any) => void = () => {}) => {
  const c = baseComponents();
  const d = baseData();
  edit(c, d);
  return [create(), comps(c), data(d)];
};
const byId = (c: Any[], id: string) => c.find((x) => x.id === id)!;

async function expectRead(frames: unknown, ok: boolean) {
  const { readA2UiSurface } = await load();
  expect(typeof readA2UiSurface).toBe("function");
  // One call only, so a test that counts the reader's reads counts one reading.
  let thrown: unknown = null;
  let read: Reader.A2UiSurfaceRead = { ok: false, reason: "not read" };
  try {
    read = readA2UiSurface!(frames);
  } catch (e) {
    thrown = e;
  }
  expect(thrown).toBeNull();
  expect(read.ok, read.ok ? "accepted" : read.reason).toBe(ok);
  if (!read.ok) expect(read.reason).toMatch(/\S/);
  return read;
}

describe("a well-formed surface", () => {
  it("is accepted", async () => {
    await expectRead(surface(), true);
  });
});

const malformed: [string, () => unknown][] = [
  ["no list", () => ({})],
  ["an empty list", () => []],
  ["a frame that is no object", () => [create(), "x"]],
  ["a frame without a message object", () => [create(), { kind: "updateComponents", surfaceId: SID, message: [] }]],
  ["a frame with a property of its own", () => [{ ...create(), extra: 1 }]],
  ["a frame whose kind differs from its message's kind", () => [{ ...create(), kind: "updateComponents" }]],
  ["a message with two kind keys", () => [create(), { ...comps([]), message: { ...comps([]).message, updateDataModel: { surfaceId: SID, path: "/", value: {} } } }]],
  ["a message with no kind key", () => [{ kind: "createSurface", surfaceId: SID, message: { version: A2UI_ENVELOPE_VERSION } }]],
  ["another version", () => [{ ...create(), message: { ...create().message, version: "other" } }]],
  ["a message body that is no object", () => [{ ...create(), message: { version: A2UI_ENVELOPE_VERSION, createSurface: "x" } }]],
  ["another surface id in a body", () => [create(), { ...comps([]), message: { version: A2UI_ENVELOPE_VERSION, updateComponents: { surfaceId: "run-3:other", components: [] } } }]],
  ["another surface id on a frame", () => [create(), { ...data({}), surfaceId: "run-3:other" }]],
  ["no createSurface first", () => surface().slice(1)],
  ["a second createSurface", () => [...surface(), create()]],
  ["a deleteSurface", () => [...surface(), frame("deleteSurface", {})]],
  ["another catalog", () => [frame("createSurface", { catalogId: "elsewhere" })]],
  ["a sendDataModel that is no boolean", () => [frame("createSurface", { catalogId: A2UI_DEFAULT_CATALOG_ID, sendDataModel: "yes" })]],
  ["a component list that is no list", () => [create(), frame("updateComponents", { components: {} })]],
  ["a component id twice in one message", () => surface((c) => c.push({ id: "q", component: "Text", text: "again" }))],
  ["a component that is no object", () => surface((c) => (c as unknown[]).push(7))],
  ["a component this stage does not read", () => surface((c) => c.push({ id: "sl", component: "Slider", value: 1 }))],
  ["a property this stage does not read", () => surface((c) => (byId(c, "q").weight = 1))],
  ["an unknown variant", () => surface((c) => (byId(c, "q").variant = "shout"))],
  ["an id that is not plain", () => surface((c) => c.push({ id: "a b", component: "Text", text: "x" }))],
  ["no root", () => surface((c) => (byId(c, "root").id = "top"))],
  ["an unknown child", () => surface((c) => byId(c, "root").children.push("ghost"))],
  ["a child with two parents", () => surface((c) => byId(c, "root").children.push("q"))],
  ["the root as a child", () => surface((c) => c.push({ id: "loop", component: "Column", children: ["root"] }))],
  ["a cycle", () => surface((c) => c.push({ id: "x1", component: "Column", children: ["x2"] }, { id: "x2", component: "Column", children: ["x1"] }))],
  ["a children list of ids that are no strings", () => surface((c) => (byId(c, "root").children = [1]))],
  ["a data update of a part of the model", () => [...surface(), frame("updateDataModel", { path: "/rows", value: [] })]],
  ["a data model that is no object", () => [...surface(), data([1])]],
  ["a data model without a value", () => [...surface(), frame("updateDataModel", { path: "/" })]],
  ["a data value that is not JSON", () => surface((_c, d) => (d.when = new Date(0)))],
  ["a number that is not finite", () => surface((_c, d) => (d.n = Infinity))],
  ["a prototype key in the data", () => surface((_c, d) => (d.inner = JSON.parse('{"__proto__": {"x": 1}}')))],
  ["a binding with a ~ not followed by 0 or 1", () => surface((c) => (byId(c, "q").text = { path: "/a~2b" }))],
  ["a binding of the whole model", () => surface((c) => (byId(c, "q").text = { path: "/" }))],
  ["a binding that is no pointer", () => surface((c) => (byId(c, "q").text = { path: "rows" }))],
  ["a binding through a prototype key", () => surface((c) => (byId(c, "q").text = { path: "/rows/constructor" }))],
  ["a binding with an empty segment", () => surface((c) => (byId(c, "q").text = { path: "/rows//title" }))],
  ["a binding with a property of its own", () => surface((c) => (byId(c, "q").text = { path: "/rows/0/title", x: 1 }))],
  ["a text bound to a value that is no string", () => surface((c) => (byId(c, "q").text = { path: "/minSelected" }))],
  ["a text bound to no value", () => surface((c) => (byId(c, "q").text = { path: "/nothing" }))],
  ["an option value twice", () => surface((c) => (byId(c, "choice").options[1].value = "a"))],
  ["an option that is no object", () => surface((c) => byId(c, "choice").options.push("c"))],
  ["a detail that is no string", () => surface((_c, d) => (d.rows[1].detail = 5))],
  ["a selection that is no list of strings", () => surface((_c, d) => (d.selected = "a"))],
  ["a selection that does not resolve", () => surface((_c, d) => delete d.selected)],
  ["a minimum that cannot be met", () => surface((_c, d) => (d.minSelected = 3))],
  ["a minimum above one for a single pick", () => surface((c, d) => ((byId(c, "choice").variant = "mutuallyExclusive"), (d.minSelected = 2)))],
  ["a minimum that is no whole number", () => surface((_c, d) => (d.minSelected = 0.5))],
  ["an action without an event", () => surface((c) => (byId(c, "submit").action = { functionCall: {} }))],
  ["an action context value that is a literal", () => surface((c) => (byId(c, "submit").action.event.context.extra = "lit"))],
  ["an action context with a prototype key", () => surface((c) => (byId(c, "submit").action.event.context = JSON.parse('{"__proto__": {"path": "/rows"}}')))],
  ["an action that binds a part of a selection", () => surface((c) => (byId(c, "submit").action.event.context.first = { path: "/selected/0" }))],
  ["two pickers on one selection", () => surface((c) => (byId(c, "root").children.push("choice2"), c.push({ ...byId(c, "choice"), id: "choice2" })))],
  ["a frame whose reading throws", () => [create(), Object.defineProperty({ kind: "updateComponents", surfaceId: SID }, "message", { enumerable: true, get: () => { throw new Error("boom"); } })]],
];

describe("each kind of malformed frame yields cannot be shown and no exception", () => {
  for (const [name, make] of malformed) {
    it(name, async () => {
      await expectRead(make(), false);
    });
  }
});

describe("text that looks like markup", () => {
  it("is kept as the same plain string, not parsed", async () => {
    const markup = '<img src=x onerror="alert(1)"> **bold** <script>x</script>';
    const read = await expectRead(surface((c) => (byId(c, "q").text = markup)), true);
    expect(read.ok && read.model.root.component === "Column" && read.model.root.children[0]).toEqual({ component: "Text", id: "q", text: markup, variant: "body" });
  });

  it("a pointer escape is decoded per RFC 6901", async () => {
    const read = await expectRead(surface((c, d) => ((byId(c, "q").text = { path: "/a~1b~0c" }), (d["a/b~c"] = "slash"))), true);
    expect(read.ok && read.model.root.component === "Column" && read.model.root.children[0]).toMatchObject({ text: "slash" });
  });
});

const B = { frames: 64, components: 256, items: 200, depth: 16, dataValues: 5000, textLength: 2000, idLength: 128, pathLength: 256 };
const only = (components: Any[], value: Any = {}) => [create(), comps(components), data(value)];
const texts = (n: number, prefix = "t") => Array.from({ length: n }, (_, i) => ({ id: `${prefix}${i}`, component: "Text", text: "x" }));
const nest = (levels: number): unknown => (levels === 0 ? "leaf" : { a: nest(levels - 1) });
const chain = (deepest: number): Any[] =>
  Array.from({ length: deepest + 1 }, (_, i) =>
    i === deepest ? { id: i === 0 ? "root" : `c${i}`, component: "Text", text: "x" } : { id: i === 0 ? "root" : `c${i}`, component: "Column", children: [`c${i + 1}`] },
  );
const picker = (options: number, picks = 0): Any => ({
  id: "root",
  component: "ChoicePicker",
  variant: "multipleSelection",
  options: Array.from({ length: options }, (_, i) => ({ label: "o", value: `v${i}` })),
  value: Array.from({ length: picks }, (_, i) => `v${i}`),
});
const button = (keys: number): Any[] => [
  { id: "root", component: "Button", child: "l", action: { event: { name: "go", context: Object.fromEntries(Array.from({ length: keys }, (_, i) => [`k${i}`, { path: "/x" }])) } } },
  { id: "l", component: "Text", text: "Go" },
];

const bounds: [string, (n: number) => unknown, number][] = [
  ["frames", (n) => [create(), comps([{ id: "root", component: "Text", text: "x" }]), ...Array.from({ length: n - 2 }, () => data({}))], B.frames],
  ["components in one message", (n) => only([{ id: "root", component: "Text", text: "x" }, ...texts(n - 1)]), B.components],
  ["components of the surface", (n) => [create(), comps([{ id: "root", component: "Text", text: "x" }, ...texts(127, "a")]), comps(texts(n - 128, "b"))], B.components],
  ["children of a Column", (n) => only([{ id: "root", component: "Column", children: texts(n).map((t) => t.id) }, ...texts(n)]), B.items],
  ["options of a ChoicePicker", (n) => only([picker(n)]), B.items],
  ["picks of a literal selection", (n) => only([picker(B.items, n)]), B.items],
  ["keys of an action context", (n) => only(button(n)), B.items],
  ["depth of the component tree", (n) => only(chain(n)), B.depth],
  ["depth of the data model", (n) => only([{ id: "root", component: "Text", text: "x" }], nest(n) as Any), B.depth],
  ["segments of a binding path", (n) => only([{ id: "root", component: "Text", text: { path: "/a".repeat(n) } }], nest(Math.min(n, B.depth)) as Any), B.depth],
  ["values of the data model", (n) => only([{ id: "root", component: "Text", text: "x" }], { list: Array(n - 2).fill(0) }), B.dataValues],
  ["characters of a drawn text", (n) => only([{ id: "root", component: "Text", text: "x".repeat(n) }]), B.textLength],
  ["characters of a data string", (n) => only([{ id: "root", component: "Text", text: "x" }], { s: "x".repeat(n) }), B.textLength],
  ["characters of an id", (n) => only([{ id: "root", component: "Column", children: ["i".repeat(n)] }, { id: "i".repeat(n), component: "Text", text: "x" }]), B.idLength],
  ["characters of a binding path", (n) => only([{ id: "root", component: "Text", text: { path: `/${"p".repeat(n - 1)}` } }], { ["p".repeat(n - 1)]: "t" }), B.pathLength],
];

describe("each size bound accepts its limit and refuses one past it", () => {
  it("the bounds are the stated ones", async () => {
    const { A2UI_SURFACE_BOUNDS } = await load();
    expect(A2UI_SURFACE_BOUNDS).toEqual(B);
  });

  // red-first-expect: the bounds cannot be widened at run time
  it("the bounds are frozen: a bound cannot be widened or added at run time", async () => {
    const { A2UI_SURFACE_BOUNDS } = await load();
    expect(Object.isFrozen(A2UI_SURFACE_BOUNDS), "the bounds cannot be widened at run time").toBe(true);
    const bounds = A2UI_SURFACE_BOUNDS as unknown as Record<string, number>;
    expect(() => {
      bounds.textLength = 1e9;
    }).toThrow(TypeError);
    expect(() => {
      bounds.extra = 1;
    }).toThrow(TypeError);
    expect(A2UI_SURFACE_BOUNDS).toEqual(B);
  });
  for (const [name, make, limit] of bounds) {
    it(`${name}: ${limit} accepted, ${limit + 1} refused`, async () => {
      await expectRead(make(limit), true);
      await expectRead(make(limit + 1), false);
    });
  }
});

describe("an action that cannot be resolved is refused, never thrown", () => {
  const cases: [string, (c: Any[], d: Any) => void, string, { path: string; selected: string[] }[]][] = [
    ["an unknown button", () => {}, "ghost", [{ path: "/selected", selected: ["a"] }]],
    ["a binding that names no value", (c) => (byId(c, "submit").action.event.context.gone = { path: "/nothing" }), "submit", [{ path: "/selected", selected: ["a"] }]],
    ["a selection the action does not read", () => {}, "submit", [{ path: "/selected", selected: ["a"] }, { path: "/rows", selected: [] }]],
    ["a selection given twice", () => {}, "submit", [{ path: "/selected", selected: ["a"] }, { path: "/selected", selected: ["a"] }]],
    ["a pick that is no option", () => {}, "submit", [{ path: "/selected", selected: ["zz"] }]],
    ["a pick twice", () => {}, "submit", [{ path: "/selected", selected: ["a", "a"] }]],
    ["fewer picks than the minimum", () => {}, "submit", [{ path: "/selected", selected: [] }]],
    ["no selection for a selection the action reads", () => {}, "submit", []],
  ];
  for (const [name, edit, buttonId, selections] of cases) {
    it(name, async () => {
      const { readA2UiSurface, resolveA2UiAction } = await load();
      expect(typeof resolveA2UiAction).toBe("function");
      const read = readA2UiSurface!(surface(edit));
      if (!read.ok) expect.fail(read.reason);
      const call = () => resolveA2UiAction!(read.model, buttonId, selections);
      expect(call).not.toThrow();
      const out = call();
      expect(out.ok).toBe(false);
      expect(!out.ok && out.reason).toMatch(/\S/);
    });
  }

  it("a good selection resolves the bound picks and the data", async () => {
    const { readA2UiSurface, resolveA2UiAction } = await load();
    expect(typeof resolveA2UiAction).toBe("function");
    const read = readA2UiSurface!(surface());
    if (!read.ok) expect.fail(read.reason);
    // red-first-expect: the action also answers the surface's inputs
    expect(resolveA2UiAction!(read.model, "submit", [{ path: "/selected", selected: ["b"] }]), "the action also answers the surface's inputs").toEqual({
      ok: true,
      name: "go",
      context: [
        { key: "selected", value: ["b"] },
        { key: "rows", value: baseData().rows },
      ],
      fields: [],
    });
  });
});

describe("a present malformed value never takes a default", () => {
  const cases: [string, () => unknown][] = [
    ["a null minimum", () => surface((_c, d) => (d.minSelected = null))],
    ["a data update without a path", () => [...surface(), frame("updateDataModel", { value: baseData() })]],
    ["a data update with a null path", () => [...surface(), frame("updateDataModel", { path: null, value: baseData() })]],
    ["a data update with a numeric path", () => [...surface(), frame("updateDataModel", { path: 1, value: baseData() })]],
    ["a null action context", () => surface((c) => (byId(c, "submit").action.event.context = null))],
    ["a children list with a hole", () => surface((c) => (byId(c, "root").children = new Array(3)))],
    ["an options list with a hole", () => surface((c) => (byId(c, "choice").options.length = 3))],
  ];
  for (const [name, make] of cases) {
    it(`${name} is refused`, async () => {
      await expectRead(make(), false);
    });
  }

  it("a list of selections that is no list is refused", async () => {
    const { readA2UiSurface, resolveA2UiAction } = await load();
    expect(typeof resolveA2UiAction).toBe("function");
    const read = readA2UiSurface!(surface());
    if (!read.ok) expect.fail(read.reason);
    const selections: unknown = { path: "/selected", selected: ["a"] };
    const call = () => Reflect.apply(resolveA2UiAction!, undefined, [read.model, "submit", selections]);
    expect(call).not.toThrow();
    expect(call()).toMatchObject({ ok: false });
  });
});

// A list whose entries are counted as they are read: `length` is the sender's, the reads are the reader's work.
function countedList(length: number, entry: (i: number) => unknown) {
  const counter = { reads: 0 };
  const isIndex = (key: string | symbol) => typeof key === "string" && /^\d+$/.test(key);
  const list = new Proxy(new Array(length), {
    get(target, key, receiver) {
      if (!isIndex(key)) return Reflect.get(target, key, receiver);
      counter.reads++;
      return entry(Number(String(key)));
    },
    has: (target, key) => (isIndex(key) ? Number(String(key)) < length : Reflect.has(target, key)),
  });
  return { list, counter };
}

describe("a sender-sized value is bounded before it is read", () => {
  it("a data list longer than the budget is refused without reading an entry", async () => {
    const { list, counter } = countedList(1e6, () => 0);
    await expectRead(surface((_c, d) => (d.big = list)), false);
    expect(counter.reads).toBe(0);
  });

  it("a sparse data list of a million holes is refused", async () => {
    await expectRead(surface((_c, d) => (d.big = new Array(1e6))), false);
  });

  // The Proxy only counts what the reader does to the object; it is no input the transport can deliver.
  it("a data object with more keys than the budget: one listing of its keys and no value read past the budget", async () => {
    const target: Record<string, number> = {};
    for (let i = 0; i < 20000; i++) target[`k${i}`] = i;
    const counter = { reads: 0, listings: 0 };
    const big = new Proxy(target, {
      get(t, key, receiver) {
        counter.reads++;
        return Reflect.get(t, key, receiver);
      },
      ownKeys(t) {
        counter.listings++;
        return Reflect.ownKeys(t);
      },
    });
    await expectRead(surface((_c, d) => (d.big = big)), false);
    expect(counter.listings).toBe(1);
    expect(counter.reads).toBeGreaterThan(0);
    expect(counter.reads).toBeLessThanOrEqual(B.dataValues + 1);
  });

  it("a frames list longer than its bound is refused without reading a frame", async () => {
    const { list, counter } = countedList(B.frames + 1, () => create());
    await expectRead(list, false);
    expect(counter.reads).toBe(0);
  });

  it("a components list longer than its bound is refused without reading a component", async () => {
    const { list, counter } = countedList(B.components + 1, (i) => ({ id: `t${i}`, component: "Text", text: "x" }));
    await expectRead([create(), frame("updateComponents", { components: list })], false);
    expect(counter.reads).toBe(0);
  });
});
