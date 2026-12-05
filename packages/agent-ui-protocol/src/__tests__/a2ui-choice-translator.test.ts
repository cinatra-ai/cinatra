import { describe, expect, it } from "vitest";
import type { A2UiMessage, ComponentDefinition } from "../a2ui-messages";

// The module is loaded inside the tests so that this file still loads where
// the module does not exist yet.
type Translate = (input: Record<string, unknown>) => A2UiMessage[];
async function loadTranslate(): Promise<Translate | undefined> {
  const modulePath = "../a2ui-choice-translator";
  const mod = (await import(/* @vite-ignore */ modulePath).catch(() => ({}))) as {
    translateChoiceGateToA2Ui?: Translate;
  };
  return mod.translateChoiceGateToA2Ui;
}

const rows = [
  { id: "q-1", title: "Zorbel one", detail: "Plinth note" },
  { id: "q-2", title: "Zorbel two" },
  { id: "q-3", title: "Zorbel three" },
];

const base = {
  surfaceId: "surf-x",
  question: "Pick the zorbels?",
  rows,
  selection: "several",
  minSelected: 2,
  emptyText: "No zorbels here.",
  read: "ok",
  submitAction: { name: "evt-go", label: "Go on", context: { token: "t-9" } },
};

async function run(input: Record<string, unknown>) {
  const translate = await loadTranslate();
  expect(typeof translate).toBe("function");
  const messages = (translate as Translate)(input);
  const components = (
    messages.find((m) => "updateComponents" in m) as { updateComponents: { components: ComponentDefinition[] } }
  ).updateComponents.components;
  const data = (messages.find((m) => "updateDataModel" in m) as { updateDataModel: { value: Record<string, unknown> } })
    .updateDataModel.value;
  const byId = (id: string) => components.find((c) => c.id === id);
  return { messages, components, data, byId };
}

describe("translateChoiceGateToA2Ui", () => {
  it("several rows: a multiple-selection ChoicePicker bound to the rows and a submit button carrying the selection", async () => {
    const { messages, components, data, byId } = await run(base);
    expect(messages.map((m) => Object.keys(m).find((k) => k !== "version"))).toEqual([
      "createSurface",
      "updateComponents",
      "updateDataModel",
    ]);
    expect(messages[0]).toMatchObject({ createSurface: { surfaceId: "surf-x", sendDataModel: true } });
    const picker = components.find((c) => c.component === "ChoicePicker");
    expect(picker).toMatchObject({
      variant: "multipleSelection",
      options: [
        { label: { path: "/rows/0/title" }, value: "q-1" },
        { label: { path: "/rows/1/title" }, value: "q-2" },
        { label: { path: "/rows/2/title" }, value: "q-3" },
      ],
      value: { path: "/selected" },
    });
    expect(byId("root")?.children).toEqual(["question", picker?.id, "submit-btn"]);
    expect(byId("submit-btn")?.action).toEqual({
      event: { name: "evt-go", context: { token: { literal: "t-9" }, selected: { path: "/selected" }, rows: { path: "/rows" } } },
    });
    expect(data).toMatchObject({ rows, selected: [], minSelected: 2, selection: "several" });
  });

  it("one: a mutually exclusive picker; rows go to the given rowsPath", async () => {
    const { components, data } = await run({ ...base, selection: "one", minSelected: 1, rowsPath: "/list/items" });
    const picker = components.find((c) => c.component === "ChoicePicker");
    expect(picker?.variant).toBe("mutuallyExclusive");
    expect((picker?.options as { label: unknown }[])[1]?.label).toEqual({ path: "/list/items/1/title" });
    expect(data).toMatchObject({ list: { items: rows }, minSelected: 1, selection: "one" });
  });

  it("no row: the empty text and nothing selectable", async () => {
    const { components, byId } = await run({ ...base, rows: [] });
    expect(byId("root")?.children).toEqual(["question", "empty"]);
    expect(byId("empty")?.text).toBe("No zorbels here.");
    expect(components.some((c) => c.component === "ChoicePicker" || c.component === "Button")).toBe(false);
  });

  it("failed read: the error text, a retry button when given, nothing selectable", async () => {
    const retryAction = { name: "evt-again", label: "Again" };
    const { components, data, byId } = await run({ ...base, read: "failed", errorText: "Read broke.", retryAction });
    expect(byId("error")?.text).toBe("Read broke.");
    const buttons = components.filter((c) => c.component === "Button");
    expect(buttons).toHaveLength(1);
    expect(buttons[0]?.action).toEqual({ event: { name: "evt-again", context: {} } });
    expect(components.some((c) => c.component === "ChoicePicker")).toBe(false);
    expect(data).toMatchObject({ read: "failed", rows: [] });

    const noRetry = await run({ ...base, read: "failed", errorText: "Read broke." });
    expect(noRetry.components.some((c) => c.component === "Button")).toBe(false);
  });

  it("caller context constants are encoded as literals, like the package's other translators", async () => {
    const { byId } = await run({ ...base, submitAction: { name: "evt-go", label: "Go on", context: { n: 4, flag: true } } });
    const context = (byId("submit-btn")?.action as { event: { context: Record<string, unknown> } }).event.context;
    expect(context.n).toEqual({ literal: 4 });
    expect(context.flag).toEqual({ literal: true });
  });

  it("refuses a caller context that holds a reserved key, on the submit and the retry action", async () => {
    const translate = await loadTranslate();
    expect(typeof translate).toBe("function");
    const failed = { ...base, read: "failed", errorText: "Read broke." };
    for (const key of ["selected", "rows"]) {
      const context = { other: 1, [key]: "x" };
      expect(() => (translate as Translate)({ ...base, submitAction: { ...base.submitAction, context } })).toThrow(key);
      expect(() =>
        (translate as Translate)({ ...failed, retryAction: { name: "evt-again", label: "Again", context } }),
      ).toThrow(key);
    }
  });

  it("a caller context with other keys arrives complete, on the submit and the retry action", async () => {
    const context = { a: "one", b: 2, c: { d: true } };
    const submit = await run({ ...base, submitAction: { ...base.submitAction, context } });
    expect((submit.byId("submit-btn")?.action as { event: { context: unknown } }).event.context).toEqual({
      a: { literal: "one" },
      b: { literal: 2 },
      c: { literal: { d: true } },
      selected: { path: "/selected" },
      rows: { path: "/rows" },
    });
    const retry = await run({
      ...base,
      read: "failed",
      errorText: "Read broke.",
      retryAction: { name: "evt-again", label: "Again", context },
    });
    expect((retry.byId("retry-btn")?.action as { event: { context: unknown } }).event.context).toEqual({
      a: { literal: "one" },
      b: { literal: 2 },
      c: { literal: { d: true } },
    });
  });

  it("refuses a rows path that leaves own properties or collides with the surface's own data", async () => {
    const translate = await loadTranslate();
    expect(typeof translate).toBe("function");
    for (const rowsPath of [
      "/__proto__/polluted",
      "/constructor/x",
      "/a/prototype",
      "/selected",
      "/selected/0",
      "/minSelected",
      "/selection",
      "/read/x",
      "",
      "rows",
    ]) {
      expect(() => (translate as Translate)({ ...base, rowsPath }), rowsPath).toThrow();
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    const inherited = await run({ ...base, rowsPath: "/toString/x" });
    expect(Object.hasOwn(inherited.data, "toString")).toBe(true);
    expect(typeof Object.prototype.toString).toBe("function");
    const { data } = await run({ ...base, rowsPath: "/a~1b/c~0d" });
    expect(data).toMatchObject({ "a/b": { "c~d": rows } });
  });

  // RFC 6901: a "~" is only valid as "~0" or "~1".
  const VALID_POINTER = /^(?:\/(?:[^~]|~[01])*)+$/;
  function emittedPaths(node: unknown, out: string[]): string[] {
    if (Array.isArray(node)) node.forEach((item) => emittedPaths(item, out));
    else if (node && typeof node === "object") {
      for (const [k, v] of Object.entries(node)) {
        if (k === "path" && typeof v === "string") out.push(v);
        else emittedPaths(v, out);
      }
    }
    return out;
  }

  it("refuses a rows path that is not a valid RFC 6901 pointer", async () => {
    const translate = await loadTranslate();
    expect(typeof translate).toBe("function");
    for (const rowsPath of ["/bad~2key", "/trailing~", "/a~~b", "/a/~", "/ok/x~3"]) {
      expect(() => (translate as Translate)({ ...base, rowsPath }), rowsPath).toThrow(/rowsPath .*JSON Pointer/);
    }
  });

  it("valid escapes in the rows path reach the data model unescaped and every binding unchanged", async () => {
    for (const [rowsPath, segments] of [
      ["/a~01", ["a~1"]],
      ["/x~10", ["x/0"]],
      ["/a~1b/c~0d", ["a/b", "c~d"]],
      ["/~0~1", ["~/"]],
    ] as const) {
      const translate = await loadTranslate();
      const messages = (translate as Translate)({ ...base, rowsPath });
      const { components, data } = await run({ ...base, rowsPath });
      let node: unknown = data;
      for (const seg of segments) node = (node as Record<string, unknown>)[seg];
      expect(node, rowsPath).toEqual(rows);
      const picker = components.find((c) => c.component === "ChoicePicker") as ComponentDefinition & {
        options: { label: { path: string } }[];
      };
      expect(picker.options.map((o) => o.label.path)).toEqual(rows.map((_, i) => `${rowsPath}/${i}/title`));
      const submit = components.find((c) => c.id === "submit-btn") as unknown as {
        action: { event: { context: Record<string, unknown> } };
      };
      expect(submit.action.event.context.rows).toEqual({ path: rowsPath });
      const paths = emittedPaths(messages, []);
      expect(paths.length).toBeGreaterThan(0);
      for (const p of paths) expect(p, p).toMatch(VALID_POINTER);
    }
  });

  it("refuses rows the picker cannot draw: a duplicate or non-string id, a non-string title", async () => {
    const translate = await loadTranslate();
    expect(typeof translate).toBe("function");
    const bad = [
      [{ id: "q-1", title: "A" }, { id: "q-1", title: "B" }],
      [{ id: 7, title: "A" }],
      [{ id: "q-1", title: 7 }],
      [{ id: "q-1", title: "A", detail: 7 }],
    ];
    for (const badRows of bad) {
      expect(() => (translate as Translate)({ ...base, rows: badRows, minSelected: 1 }), JSON.stringify(badRows)).toThrow(/row/);
    }
  });

  it("refuses a minimum or selection the surface cannot satisfy", async () => {
    const translate = await loadTranslate();
    expect(typeof translate).toBe("function");
    for (const patch of [
      { minSelected: -1 },
      { minSelected: 1.5 },
      { minSelected: 4 },
      { selection: "one", minSelected: 2 },
      { selection: "both" },
    ]) {
      expect(() => (translate as Translate)({ ...base, ...patch }), JSON.stringify(patch)).toThrow(/minSelected|selection/);
    }
    // Without rows there is nothing to pick: the minimum is not checked against the row count.
    expect(() => (translate as Translate)({ ...base, rows: [], minSelected: 2 })).not.toThrow();
  });

  it("is importable through its public package subpath", async () => {
    // Resolved through the root tsconfig.json paths (vitest.config.ts has no
    // hand-written alias for it), the mapping real callers use.
    const viaPublic = (await import("@cinatra-ai/agent-ui-protocol/choice-translator")) as Record<string, unknown>;
    const direct = (await import("../a2ui-choice-translator")) as Record<string, unknown>;
    expect(typeof viaPublic.translateChoiceGateToA2Ui).toBe("function");
    expect(viaPublic.translateChoiceGateToA2Ui).toBe(direct.translateChoiceGateToA2Ui);
    expect(viaPublic.CHOICE_SELECTED_PATH).toBe(direct.CHOICE_SELECTED_PATH);
  });

  it("stays off the server entry, which existing routes already reach", async () => {
    const entryPath = "../server";
    const mod = (await import(/* @vite-ignore */ entryPath)) as Record<string, unknown>;
    expect(mod.translateChoiceGateToA2Ui).toBeUndefined();
  });

  // Walk the known message structure. Structural positions are not text values:
  // the envelope (version, surfaceId, catalogId), a component's own id, type
  // name, child ids and style variant, and data-model bindings ({ path }).
  // Every other string, at any depth, is a text value.
  const COMPONENT_STRUCTURE = new Set(["id", "component", "child", "children", "variant"]);
  function collect(node: unknown, out: string[]): void {
    if (typeof node === "string") out.push(node);
    else if (Array.isArray(node)) node.forEach((item) => collect(item, out));
    else if (node && typeof node === "object") {
      const keys = Object.keys(node);
      if (keys.length === 1 && keys[0] === "path") return;
      Object.values(node).forEach((v) => collect(v, out));
    }
  }
  function textValues(messages: A2UiMessage[]): string[] {
    const out: string[] = [];
    for (const m of messages) {
      if ("updateComponents" in m) {
        for (const c of m.updateComponents.components) {
          for (const [k, v] of Object.entries(c)) if (!COMPONENT_STRUCTURE.has(k)) collect(v, out);
        }
      } else if ("updateDataModel" in m) collect(m.updateDataModel.value, out);
    }
    return out;
  }

  function states(p: string) {
    const r = [
      { id: `${p}-id1`, title: `${p} title one`, detail: `${p} detail` },
      { id: `${p}-id2`, title: `${p} title two` },
    ];
    const submitAction = { name: `${p}-submit`, label: `${p} submit`, context: { k: `${p}-const` } };
    const retryAction = { name: `${p}-retry`, label: `${p} retry` };
    const common = {
      surfaceId: `${p}-surface`,
      question: `${p} question`,
      selection: "several",
      minSelected: 1,
      emptyText: `${p} empty`,
      submitAction,
    };
    const shared = [common.question, "several"];
    return [
      {
        input: { ...common, rows: r, read: "ok" },
        expected: [...shared, "ok", submitAction.label, submitAction.name, `${p}-const`,
          ...r.flatMap((row) => Object.values(row)), r[0]!.id, r[1]!.id],
      },
      { input: { ...common, rows: [], read: "ok" }, expected: [...shared, "ok", common.emptyText] },
      {
        input: { ...common, rows: r, read: "failed", errorText: `${p} error`, retryAction },
        expected: [...shared, "failed", `${p} error`, retryAction.label, retryAction.name],
      },
    ];
  }

  it("every text value in each state's output is exactly that state's input texts", async () => {
    const translate = await loadTranslate();
    expect(typeof translate).toBe("function");
    for (const { input, expected } of states("Qx")) {
      const got = textValues((translate as Translate)(input));
      expect([...got].sort(), JSON.stringify(input)).toEqual([...expected].sort());
    }
  });

  it("the text check catches a hard-coded text, also under an option label", async () => {
    const translate = await loadTranslate();
    expect(typeof translate).toBe("function");
    const { input, expected } = states("Qx")[0]!;
    const sorted = [...expected].sort();
    const mutate = (change: (components: ComponentDefinition[]) => void) => {
      const messages = structuredClone((translate as Translate)(input));
      const update = messages.find((m) => "updateComponents" in m) as { updateComponents: { components: ComponentDefinition[] } };
      change(update.updateComponents.components);
      return [...textValues(messages)].sort();
    };
    expect(mutate(() => {})).toEqual(sorted);
    expect(mutate((cs) => cs.push({ id: "extra", component: "Text", text: "Again" }))).not.toEqual(sorted);
    expect(
      mutate((cs) => {
        const picker = cs.find((c) => c.component === "ChoicePicker") as unknown as { options: { label: unknown }[] };
        picker.options[0]!.label = "Literal";
      }),
    ).not.toEqual(sorted);
  });

  it("changing the input texts leaves no text of the first input in the output", async () => {
    const translate = await loadTranslate();
    expect(typeof translate).toBe("function");
    const first = states("Qx");
    const second = states("Wy");
    first.forEach(({ input }, i) => {
      const firstTexts = new Set(textValues((translate as Translate)(input)));
      const secondTexts = textValues((translate as Translate)(second[i]!.input));
      expect(secondTexts.filter((t) => firstTexts.has(t) && !["several", "ok", "failed"].includes(t))).toEqual([]);
    });
  });
});
