import { readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { translateChoiceGateToA2Ui, translateChoiceStepToA2Ui, type ChoiceGateInput } from "../a2ui-choice-translator";
import { readA2UiFrame } from "../a2ui-messages";
import type * as Reader from "../a2ui-surface-reader";

// The module is loaded inside the tests so that this file still loads where
// the module does not exist yet; each test then fails by its assertion.
async function load(): Promise<Partial<typeof Reader>> {
  const modulePath = "../a2ui-surface-reader";
  return (await import(/* @vite-ignore */ modulePath).catch(() => ({}))) as Partial<typeof Reader>;
}

const RUN = "run-7";
const SURFACE = `${RUN}:gate`;
const rows = [
  { id: "q-1", title: "Zorbel one", detail: "Plinth note" },
  { id: "q-2", title: "Zorbel two" },
  { id: "q-3", title: "Zorbel three" },
];
const base: ChoiceGateInput = {
  surfaceId: SURFACE,
  question: "Pick the zorbels?",
  rows,
  selection: "several",
  minSelected: 2,
  emptyText: "No zorbels here.",
  read: "ok",
  errorText: "The zorbels could not be read.",
  retryAction: { name: "evt-retry", label: "Again" },
  submitAction: { name: "evt-go", label: "Go on" },
};

// The frames as the run stream hook keeps them: each message through the transport's own frame reader.
const framesOf = (input: ChoiceGateInput) => translateChoiceGateToA2Ui(input).map((m) => readA2UiFrame(m, RUN));

async function readOk(input: ChoiceGateInput, extra: unknown[] = []) {
  const { readA2UiSurface } = await load();
  expect(typeof readA2UiSurface).toBe("function");
  const read = readA2UiSurface!([...framesOf(input), ...extra]);
  if (!read.ok) expect.fail(read.reason);
  return read.model;
}

describe("the choice translator's own output is accepted in each state", () => {
  it("several: question, a multiple picker with titles and details, a gated submit", async () => {
    const model = await readOk(base);
    expect(model.surfaceId).toBe(SURFACE);
    expect(model.root).toMatchObject({ component: "Column", id: "root" });
    const kids = model.root.component === "Column" ? model.root.children : [];
    expect(kids.map((k) => k.component)).toEqual(["Text", "ChoicePicker", "Button"]);
    expect(kids[0]).toEqual({ component: "Text", id: "question", text: "Pick the zorbels?", variant: "body" });
    expect(kids[1]).toEqual({
      component: "ChoicePicker",
      id: "choice",
      label: "Pick the zorbels?",
      multiple: true,
      options: [
        { value: "q-1", label: "Zorbel one", detail: "Plinth note" },
        { value: "q-2", label: "Zorbel two", detail: null },
        { value: "q-3", label: "Zorbel three", detail: null },
      ],
      valuePath: "/selected",
      selected: [],
      minSelected: 2,
    });
    expect(kids[2]).toMatchObject({
      component: "Button",
      variant: "primary",
      child: { component: "Text", text: "Go on" },
      action: { name: "evt-go", context: [{ key: "selected", path: "/selected" }, { key: "rows", path: "/rows" }] },
    });
  });

  it("one: a single picker with a minimum of one", async () => {
    const model = await readOk({ ...base, selection: "one", minSelected: 1 });
    const picker = model.root.component === "Column" ? model.root.children[1] : null;
    expect(picker).toMatchObject({ component: "ChoicePicker", multiple: false, minSelected: 1 });
  });

  it("no rows: the question and the empty text, nothing to pick and no submit", async () => {
    const model = await readOk({ ...base, rows: [] });
    expect(model.root).toEqual({
      component: "Column",
      id: "root",
      children: [
        { component: "Text", id: "question", text: "Pick the zorbels?", variant: "body" },
        { component: "Text", id: "empty", text: "No zorbels here.", variant: "body" },
      ],
    });
  });

  it("failed read with a retry: the error text and a retry button with an empty context", async () => {
    const model = await readOk({ ...base, read: "failed" });
    const kids = model.root.component === "Column" ? model.root.children : [];
    expect(kids.map((k) => k.id)).toEqual(["question", "error", "retry-btn"]);
    expect(kids[2]).toMatchObject({ component: "Button", variant: "default", action: { name: "evt-retry", context: [] } });
  });

  it("failed read without a retry: the question and the error text only", async () => {
    const model = await readOk({ ...base, retryAction: undefined, read: "failed" });
    const kids = model.root.component === "Column" ? model.root.children : [];
    expect(kids.map((k) => [k.component, k.id])).toEqual([["Text", "question"], ["Text", "error"]]);
  });
});

describe("a data update after the first frames", () => {
  it("yields the updated model: new rows, and picks no longer offered are dropped", async () => {
    // The translator's later output for two rows: its component update, then its data with a selection set.
    const [, components, later] = translateChoiceGateToA2Ui({ ...base, rows: [{ id: "q-9", title: "Zorbel nine" }, rows[0]!], minSelected: 1 });
    const picked = { ...(later as { updateDataModel: { value: Record<string, unknown> } }).updateDataModel.value, selected: ["q-1", "q-2"] };
    const message = { ...later!, updateDataModel: { surfaceId: SURFACE, path: "/", value: picked } };
    const model = await readOk(base, [readA2UiFrame(components!, RUN), readA2UiFrame(message, RUN)]);
    const picker = model.root.component === "Column" ? model.root.children[1] : null;
    expect(picker).toMatchObject({
      options: [
        { value: "q-9", label: "Zorbel nine", detail: null },
        { value: "q-1", label: "Zorbel one", detail: "Plinth note" },
      ],
      selected: ["q-1"],
      minSelected: 1,
    });
    expect(model.data.rows).toEqual([{ id: "q-9", title: "Zorbel nine" }, rows[0]]);
  });
});

describe("the action reports its name and its context with each binding resolved", () => {
  it("several: the picked ids and the rows", async () => {
    const { resolveA2UiAction } = await load();
    expect(typeof resolveA2UiAction).toBe("function");
    const model = await readOk(base);
    // red-first-expect: the action also answers the surface's inputs
    expect(resolveA2UiAction!(model, "submit-btn", [{ path: "/selected", selected: ["q-1", "q-3"] }]), "the action also answers the surface's inputs").toEqual({
      ok: true,
      name: "evt-go",
      context: [
        { key: "selected", value: ["q-1", "q-3"] },
        { key: "rows", value: rows },
      ],
      fields: [],
    });
  });

  it("one: the one picked id; fewer than the minimum or two picks are refused", async () => {
    const { resolveA2UiAction } = await load();
    expect(typeof resolveA2UiAction).toBe("function");
    const model = await readOk({ ...base, selection: "one", minSelected: 1 });
    expect(resolveA2UiAction!(model, "submit-btn", [{ path: "/selected", selected: ["q-2"] }])).toMatchObject({
      ok: true,
      context: [{ key: "selected", value: ["q-2"] }, { key: "rows" }],
    });
    expect(resolveA2UiAction!(model, "submit-btn", [{ path: "/selected", selected: [] }])).toMatchObject({ ok: false });
    expect(resolveA2UiAction!(model, "submit-btn", [{ path: "/selected", selected: ["q-1", "q-2"] }])).toMatchObject({ ok: false });
  });

  it("the retry action has an empty context", async () => {
    const { resolveA2UiAction } = await load();
    expect(typeof resolveA2UiAction).toBe("function");
    const model = await readOk({ ...base, read: "failed" });
    expect(resolveA2UiAction!(model, "retry-btn", []), "the action also answers the surface's inputs").toEqual({ ok: true, name: "evt-retry", context: [], fields: [] });
  });
});

describe("the entry", () => {
  it("the public subpath serves the reader", async () => {
    const own = await load();
    const viaPublic = (await import(/* @vite-ignore */ "@cinatra-ai/agent-ui-protocol/surface-reader").catch(() => ({}))) as Partial<typeof Reader>;
    expect(typeof own.readA2UiSurface).toBe("function");
    expect(viaPublic.readA2UiSurface).toBe(own.readA2UiSurface);
    expect(viaPublic.resolveA2UiAction).toBe(own.resolveA2UiAction);
  });

  // The renderer (cinatra#5670) is the reader's one importer. A package's own
  // test config may map the subpath to the reader's source (a package whose
  // tests load the renderer needs that alias); any other line naming the
  // reader in the application or the packages fails this test.
  it("only the surface renderer and package test aliases name the reader", async () => {
    const { readA2UiSurface } = await load();
    expect(typeof readA2UiSurface).toBe("function");
    const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
    const importers: string[] = [];
    const lineMatches = (rel: string, source: string) =>
      source.split("\n").flatMap((line) => (/surface-reader/.test(line) ? [`${rel}: ${line.trim()}`] : []));
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.name === "node_modules" || e.name === "__tests__") continue;
        const full = path.join(dir, e.name);
        if (path.relative(repo, full) === "packages/agent-ui-protocol/src/a2ui-surface-reader.ts") continue;
        if (e.isDirectory()) walk(full);
        else if (/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(e.name)) importers.push(...lineMatches(path.relative(repo, full), readFileSync(full, "utf8")));
      }
    };
    walk(path.join(repo, "src"));
    for (const pkg of readdirSync(path.join(repo, "packages"))) walk(path.join(repo, "packages", pkg));
    const isTestAlias = (entry: string) =>
      /^packages\/[^/]+\/vitest\.config\.ts: /.test(entry) &&
      (entry.endsWith(': "@cinatra-ai/agent-ui-protocol/surface-reader": path.join(') ||
        entry.endsWith(': "packages/agent-ui-protocol/src/a2ui-surface-reader.ts",'));
    expect(importers.filter((entry) => !isTestAlias(entry)).sort()).toEqual([
      'packages/agents/src/a2ui-surface-renderer.tsx: } from "@cinatra-ai/agent-ui-protocol/surface-reader";',
    ]);
    expect(importers.filter(isTestAlias)).toContain(
      'packages/agents/vitest.config.ts: "@cinatra-ai/agent-ui-protocol/surface-reader": path.join(',
    );
  });
});

// cinatra#6050: a step may declare the answer that asks for its list again.
describe("the retry of a step's failed read", () => {
  const declaration = {
    rowsFrom: "zorbels", selection: "one" as const, minSelected: 1, question: "Which zorbel?",
    submitLabel: "Use it", emptyText: "No zorbel.", errorText: "Zorbels unreadable.",
  };
  const retryValue = "read again, \"please\"";
  const framesFor = (rows: unknown, over: object) => translateChoiceStepToA2Ui(SURFACE, { declaration: { ...declaration, ...over }, rows });
  async function retryOf(rows: unknown, over: object) {
    const { readA2UiSurface, resolveA2UiAction } = await load();
    const read = readA2UiSurface!(framesFor(rows, over).map((m) => readA2UiFrame(m, RUN)));
    if (!read.ok) expect.fail(read.reason);
    const button = read.model.root.component === "Column" ? read.model.root.children.find((c) => c.id === "retry-btn") : undefined;
    return button === undefined ? null : resolveA2UiAction!(read.model, "retry-btn", []);
  }

  // red-first-expect: to match object
  it("resolves to exactly the declared value, for a value that is no list and for a list below the minimum", async () => {
    for (const rows of ["unreadable", undefined, [{ id: 1 }]]) {
      expect(await retryOf(rows, { retryValue })).toMatchObject({ ok: true, name: "retry", context: [{ key: "retry", value: retryValue }] });
    }
    expect(await retryOf([{ id: "z-1", title: "Z" }], { retryValue, selection: "several", minSelected: 2 })).toMatchObject({ ok: true, context: [{ key: "retry", value: retryValue }] });
  });

  // red-first-pin: a list that was read, an empty one included, offers no retry and carries no value
  it("a list that was read, an empty one included, offers no retry and carries no value", () => {
    for (const rows of [[], [{ id: "z-1", title: "Z" }]]) {
      expect(framesFor(rows, { retryValue })).toEqual(framesFor(rows, {}));
    }
  });

  // red-first-pin: without a retry value a failed read offers none
  it("without a retry value a failed read offers none", async () => {
    expect(await retryOf("unreadable", {})).toBeNull();
    expect(JSON.stringify(framesFor("unreadable", {}))).not.toContain("retry");
  });
});
