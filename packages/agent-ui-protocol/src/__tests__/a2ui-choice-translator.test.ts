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
      event: { name: "evt-go", context: { token: "t-9", selected: { path: "/selected" }, rows: { path: "/rows" } } },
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

  it("every literal text on the surface comes from the input", async () => {
    const own = new Set(["Pick the zorbels?", "No zorbels here.", "Go on", "Read broke.", "Again"]);
    for (const input of [
      base,
      { ...base, rows: [] },
      { ...base, read: "failed", errorText: "Read broke.", retryAction: { name: "evt-again", label: "Again" } },
    ]) {
      const { components } = await run(input);
      for (const c of components) {
        for (const key of ["text", "label"]) {
          if (typeof c[key] === "string") expect(own.has(c[key] as string)).toBe(true);
        }
      }
    }
  });
});
