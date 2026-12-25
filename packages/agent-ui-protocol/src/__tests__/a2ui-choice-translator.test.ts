import { readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { A2UiMessage, ChoicePickerComponent, ComponentDefinition } from "../a2ui-messages";
import type { ChoiceGateInput } from "../a2ui-choice-translator";
import { installedUpstreamFolder, specSchemaDir, upstreamMessageProblems } from "./upstream-spec-support";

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
  submitAction: { name: "evt-go", label: "Go on" },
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
        { label: { "@path": "/rows/0/title" }, value: "q-1" },
        { label: { "@path": "/rows/1/title" }, value: "q-2" },
        { label: { "@path": "/rows/2/title" }, value: "q-3" },
      ],
      value: { "@path": "/selected" },
    });
    expect(byId("root")?.children).toEqual(["question", picker?.id, "submit_btn"]);
    expect(byId("submit_btn")?.action).toEqual({
      event: { name: "evt-go", context: { selected: { "@path": "/selected" }, rows: { "@path": "/rows" } } },
    });
    expect(data).toMatchObject({ rows, selected: [], minSelected: 2, selection: "several" });
  });

  it("one: a mutually exclusive picker; rows sit at the fixed rows place", async () => {
    const { components, data } = await run({ ...base, selection: "one", minSelected: 1 });
    const picker = components.find((c) => c.component === "ChoicePicker");
    expect(picker?.variant).toBe("mutuallyExclusive");
    expect((picker?.options as { label: unknown }[])[1]?.label).toEqual({ "@path": "/rows/1/title" });
    expect(data).toMatchObject({ rows, minSelected: 1, selection: "one" });
  });

  it("no row: the empty text and nothing selectable", async () => {
    const { components, byId } = await run({ ...base, rows: [] });
    expect(byId("root")?.children).toEqual(["question", "empty"]);
    expect(byId("empty")?.text).toBe("No zorbels here.");
    expect(components.some((c) => c.component === "ChoicePicker" || c.component === "Button")).toBe(false);
  });

  it("failed read: the host's message, a retry button when given, nothing selectable", async () => {
    const retryAction = { name: "evt-again", label: "Again" };
    const { components, data, byId } = await run({ ...base, read: "failed", retryAction });
    expect(byId("root")?.children).toEqual(["question", "error", "retry_btn"]);
    expect(byId("error")?.text).toBe("This list could not be read.");
    const buttons = components.filter((c) => c.component === "Button");
    expect(buttons).toHaveLength(1);
    expect(buttons[0]?.action).toEqual({ event: { name: "evt-again", context: {} } });
    expect(components.some((c) => c.component === "ChoicePicker")).toBe(false);
    expect(data).toMatchObject({ read: "failed", rows: [] });
    // The step's selection mode stays on a surface with no picker, so the host
    // words its waiting pill for one pick or several.
    expect(data).toMatchObject({ selection: base.selection });
    expect((await run({ ...base, selection: "one", minSelected: 1, read: "failed" })).data).toMatchObject({ selection: "one" });

    const noRetry = await run({ ...base, read: "failed" });
    expect(noRetry.byId("error")?.text).toBe("This list could not be read.");
    expect(noRetry.components.some((c) => c.component === "Button")).toBe(false);
  });

  it("a declared text for a failed read never reaches the frame", async () => {
    const { translateChoiceStepToA2Ui } = await import("../a2ui-choice-translator");
    const declaration = {
      rowsFrom: "candidates", selection: "one" as const, minSelected: 1, question: "Which one?",
      submitLabel: "Use it", emptyText: "None.", errorText: "Zorbel service said 503.",
    };
    const messages = translateChoiceStepToA2Ui("surf-x", { declaration, rows: null });
    const update = messages.find((m) => "updateComponents" in m) as { updateComponents: { components: ComponentDefinition[] } };
    expect(update.updateComponents.components.find((c) => c.id === "error")).toEqual({
      id: "error", component: "Text", text: "This list could not be read.",
    });
    expect(JSON.stringify(messages)).not.toContain("Zorbel service said 503.");
  });

  it("a caller's context, rows path, maximum, row value or row selection does not compile, also through a variable", async () => {
    const translate = await import("../a2ui-choice-translator").then((m) => m.translateChoiceGateToA2Ui);
    const typed = base as unknown as ChoiceGateInput;
    const withContext = { name: "evt-go", label: "Go on", context: { flag: true } };
    // @ts-expect-error -- an action takes no caller context
    expect(() => translate({ ...typed, submitAction: withContext })).not.toThrow();
    // @ts-expect-error -- the retry action takes no caller context either
    translate({ ...typed, read: "failed", retryAction: withContext });
    const withErrorText = { ...typed, read: "failed" as const, errorText: "E" };
    // @ts-expect-error -- the message of a failed read is the host's own
    translate(withErrorText);
    const withRowsPath = { ...typed, rowsPath: "/list" };
    // @ts-expect-error -- the rows sit at a fixed place
    translate(withRowsPath);
    const withMax = { ...typed, maxSelected: 2 };
    // @ts-expect-error -- there is no maximum
    translate(withMax);
    const rowWithValue = { id: "q-1", title: "A", value: "v" };
    // @ts-expect-error -- the option value is the row id
    translate({ ...typed, rows: [rowWithValue], minSelected: 1 });
    const rowSelected = { id: "q-1", title: "A", selected: true };
    // @ts-expect-error -- the selection starts empty
    translate({ ...typed, rows: [rowSelected], minSelected: 1 });
    // An action built without context yields only the context the translator builds.
    const plain = { name: "evt-go", label: "Go on" };
    const button = translate({ ...typed, submitAction: plain })[1] as {
      updateComponents: { components: ComponentDefinition[] };
    };
    expect(button.updateComponents.components.find((c) => c.id === "submit_btn")?.action).toEqual({
      event: { name: "evt-go", context: { selected: { "@path": "/selected" }, rows: { "@path": "/rows" } } },
    });
  });

  function emittedPaths(node: unknown, out: string[]): string[] {
    if (Array.isArray(node)) node.forEach((item) => emittedPaths(item, out));
    else if (node && typeof node === "object") {
      for (const [k, v] of Object.entries(node)) {
        if (k === "@path" && typeof v === "string") out.push(v);
        else emittedPaths(v, out);
      }
    }
    return out;
  }

  it("takes no path from the caller: every binding is a fixed path, for 0, 1 and N rows and a failed read", async () => {
    const translate = await loadTranslate();
    expect(typeof translate).toBe("function");
    const one = [rows[0]!];
    const cases = [
      { input: { ...base, rows: [] }, expected: [] as string[] },
      { input: { ...base, rows: one, minSelected: 1 }, expected: ["/rows/0/title", "/selected", "/selected", "/rows"] },
      { input: base, expected: ["/rows/0/title", "/rows/1/title", "/rows/2/title", "/selected", "/selected", "/rows"] },
      { input: { ...base, read: "failed", retryAction: { name: "r", label: "R" } }, expected: [] },
      // A caller field named like a path is not read as one.
      { input: { ...base, rowsPath: "/" }, expected: ["/rows/0/title", "/rows/1/title", "/rows/2/title", "/selected", "/selected", "/rows"] },
    ];
    for (const { input, expected } of cases) {
      const messages = (translate as Translate)(input);
      const update = messages.find((m) => "updateDataModel" in m) as { updateDataModel: { path: string; value: Record<string, unknown> } };
      expect(update.updateDataModel.path).toBe("/");
      const withoutModelRoot = messages.filter((m) => !("updateDataModel" in m));
      expect(emittedPaths(withoutModelRoot, []).sort(), JSON.stringify(input)).toEqual([...expected].sort());
      expect(Object.keys(update.updateDataModel.value).sort()).toEqual(
        expected.length > 0 ? ["minSelected", "read", "rows", "selected", "selection"] : ["read", "rows", "selection"],
      );
    }
  });

  it("writes each row as its own id, title and detail; other caller keys do not reach the data model", async () => {
    const extra = [{ id: "q-1", title: "T", detail: "D", __proto__: { polluted: 1 }, other: "x" }, { id: "q-2", title: "U" }];
    const { data } = await run({ ...base, rows: extra, minSelected: 1 });
    expect(data.rows).toEqual([{ id: "q-1", title: "T", detail: "D" }, { id: "q-2", title: "U" }]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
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
  });

  it("with no picker (no rows, or a failed read) a minimum is accepted and the model states no requirement and offers no submit", async () => {
    for (const input of [
      { ...base, rows: [], minSelected: 2 },
      { ...base, read: "failed", minSelected: 2 },
      { ...base, rows: [], read: "failed", minSelected: 3, retryAction: { name: "r", label: "R" } },
    ]) {
      const { components, data } = await run(input);
      expect(data, JSON.stringify(input)).toEqual({ selection: input.selection, read: input.read, rows: [] });
      expect(components.some((c) => c.id === "submit_btn" || c.component === "ChoicePicker")).toBe(false);
    }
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
  // name, child ids and style variant, and data-model bindings ({ "@path": path }).
  // Every other string, at any depth, is a text value.
  const COMPONENT_STRUCTURE = new Set(["id", "component", "child", "children", "variant"]);
  function collect(node: unknown, out: string[]): void {
    if (typeof node === "string") out.push(node);
    else if (Array.isArray(node)) node.forEach((item) => collect(item, out));
    else if (node && typeof node === "object") {
      const keys = Object.keys(node);
      if (keys.length === 1 && keys[0] === "@path") return;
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
    const submitAction = { name: `${p}-submit`, label: `${p} submit` };
    const retryAction = { name: `${p}-retry`, label: `${p} retry` };
    const common = {
      surfaceId: `${p}-surface`,
      question: `${p} question`,
      selection: "several",
      minSelected: 1,
      emptyText: `${p} empty`,
      submitAction,
    };
    return [
      {
        input: { ...common, rows: r, read: "ok" },
        expected: [common.question, "several", "ok", submitAction.label, submitAction.name,
          ...r.flatMap((row) => Object.values(row)), r[0]!.id, r[1]!.id],
      },
      { input: { ...common, rows: [], read: "ok" }, expected: [common.question, "several", "ok", common.emptyText] },
      {
        input: { ...common, rows: r, read: "failed", retryAction },
        // The message of a failed read is the host's own, whatever the caller's words.
        expected: [common.question, "several", "failed", "This list could not be read.", retryAction.label, retryAction.name],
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
      expect(secondTexts.filter((t) => firstTexts.has(t) && !["several", "ok", "failed", "This list could not be read."].includes(t))).toEqual([]);
    });
  });
});

// The ChoicePicker of the installed basic catalog of the spec the copy states:
// the property names and required names of the component envelope and of its
// allOf parts (common types and the catalog's own).
type SchemaPart = { $ref?: string; properties?: Record<string, { enum?: string[] }>; required?: string[] };
function choicePickerSchema(folder: string) {
  const dir = specSchemaDir(folder);
  const read = (f: string) => JSON.parse(readFileSync(path.join(dir, f), "utf8"));
  const catalog = read("catalogs/basic/catalog.json");
  const common = read("common_types.json");
  const props: Record<string, { enum?: string[] }> = {};
  const required: string[] = [];
  for (const part of [{ $ref: "common_types.json#/$defs/ComponentCommon" }, ...(catalog.components.ChoicePicker.allOf as SchemaPart[])]) {
    const ref = part.$ref;
    const def: SchemaPart = ref
      ? ref.startsWith("#/$defs/")
        ? catalog.$defs[ref.slice(8)]
        : common.$defs[ref.split("#/$defs/")[1]!]
      : part;
    Object.assign(props, def.properties ?? {});
    required.push(...(def.required ?? []));
  }
  return { props, required };
}
// Left out of the type on purpose (see a2ui-messages.ts): no translator emits them.
const NOT_MODELLED = ["@catalogId", "@accessibility", "@metadata"];

describe("ChoicePicker against the installed schema of the spec the copy states", () => {
  const folder = installedUpstreamFolder(import.meta.url);
  const need = (ctx: { skip: (note: string) => void }) => {
    if (!folder) {
      if (process.env.CI) expect.fail("@a2ui/web_core is not installed; CI must install it");
      ctx.skip("@a2ui/web_core is not installed here");
    }
    return choicePickerSchema(folder!);
  };

  it("the closed type alias's own key list is the schema's, less the ones left out on purpose; a field outside it does not compile", (ctx) => {
    const { props } = need(ctx);
    const source = readFileSync(fileURLToPath(new URL("../a2ui-messages.ts", import.meta.url)), "utf8");
    const start = source.indexOf("export type ChoicePickerComponent = {");
    expect(start).toBeGreaterThan(-1);
    const block = source.slice(start);
    const body = block.slice(block.indexOf("{") + 1, block.indexOf("\n};"));
    expect(body).not.toMatch(/\[\s*\w+\s*:\s*string\s*\]/);
    const typeProps = [...body.matchAll(/^ {2}(\w+|"@\w+")\??:/gm)].map((m) => m[1]!.replace(/"/g, ""));
    expect([...typeProps].sort()).toEqual(Object.keys(props).filter((k) => !NOT_MODELLED.includes(k)).sort());
    for (const k of NOT_MODELLED) expect(Object.keys(props)).toContain(k);
    expect(body).toContain(`variant?: ${props.variant!.enum!.map((v) => JSON.stringify(v)).join(" | ")};`);
    expect(body).toContain(`displayStyle?: ${props.displayStyle!.enum!.map((v) => JSON.stringify(v)).join(" | ")};`);
    const picker: ChoicePickerComponent = {
      id: "c",
      component: "ChoicePicker",
      options: [],
      value: { "@path": "/selected" },
      // @ts-expect-error -- `child` is not a ChoicePicker property of the spec
      child: "x",
    };
    // The closed alias still fits the open components list of a message.
    const list: ComponentDefinition[] = [picker];
    expect(list).toHaveLength(1);
  });

  it("the emitted ChoicePicker holds only schema properties and every required one, for 1 and N rows, single and multiple", async (ctx) => {
    const { props, required } = need(ctx);
    for (const input of [
      { ...base, rows: [rows[0]!], minSelected: 1 },
      { ...base, rows: [rows[0]!], selection: "one", minSelected: 1 },
      base,
      { ...base, selection: "one", minSelected: 1 },
    ]) {
      const { components } = await run(input);
      const picker = components.find((c) => c.component === "ChoicePicker")!;
      for (const k of Object.keys(picker)) expect(Object.keys(props), k).toContain(k);
      for (const k of required) expect(Object.keys(picker), k).toContain(k);
      expect(props.variant!.enum).toContain(picker.variant);
      for (const option of picker.options as Record<string, unknown>[]) {
        expect(Object.keys(option).sort()).toEqual(["label", "value"]);
        expect(typeof option.value).toBe("string");
        expect(Object.keys(option.label as object)).toEqual(["@path"]);
      }
      expect(picker.value).toEqual({ "@path": "/selected" });
    }
  });

  it("the whole output of each state is valid under the installed package's own checks of the spec", async (ctx) => {
    need(ctx);
    const retryAction = { name: "r", label: "R" };
    for (const input of [
      { ...base, selection: "one", minSelected: 1 },
      base,
      { ...base, rows: [] },
      { ...base, read: "failed", retryAction },
      { ...base, read: "failed" },
    ]) {
      const where = JSON.stringify(input).slice(0, 80);
      const messages = (await loadTranslate())!(input);
      expect(await upstreamMessageProblems(messages), where).toEqual([]);
      const components = (messages[1] as { updateComponents: { components: ComponentDefinition[] } }).updateComponents.components;
      expect(components.some((c) => c.id === "root")).toBe(true);
    }
  });
});
