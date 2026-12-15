// Tests for the check that core keeps no rule that draws a field by its name, a tool or
// a domain kind (cinatra#5849). Every reading runs over a made-up tree in a temporary
// directory; one test runs the check over the real tree, and one suite runs the base
// guard in a git fixture. The check is loaded inside each test, so this file loads on a
// tree from before the check.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { PULL_REQUEST_RUN, envWithoutBase, makeFloorRepo } from "./floor-base-fixture.mjs";

const load = () => import("../core-domain-keyed-rule-gate.mjs");
const RECORDED = "scripts/audit/core-domain-keyed-rule-gate.recorded.json";
const GATE = "scripts/audit/core-domain-keyed-rule-gate.mjs";
const CATALOGUE = "packages/agent-ui-protocol/src/a2ui-surface-reader.ts";
const REG = "packages/agents/src/field-renderer-registry.ts";

const roots = [];
const fixtures = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
  while (fixtures.length) fixtures.pop().cleanup();
});

/**
 * The surface reader of the made-up tree, with the catalogue's declaration: its default part is Column, Text, ChoicePicker (plus `extra`), its custom
 * part `custom` (none unless given).
 */
const catalogueModule = (extra = [], custom = []) =>
  `const check = () => 1;\n` +
  `export const A2UI_SURFACE_CATALOGUE = {\n  id: "made-up",\n  default: {\n` +
  ["Column", "Text", "ChoicePicker", ...extra].map((n) => `    ${n}: check,\n`).join("") +
  `  } satisfies Record<string, () => number>,\n  custom: {\n` +
  custom.map((n) => `    ${n}: { properties: null },\n`).join("") +
  `  },\n} as const;\n`;

const DRAWINGS = "packages/agents/src/a2ui-surface-renderer.tsx";
/** The surface renderer of the made-up tree: its map of drawings draws Column, Text, ChoicePicker (plus `extra`). */
const drawingsModule = (extra = []) =>
  `export const A2UI_SURFACE_DRAWERS = Object.freeze({\n` +
  ["Column", "Text", "ChoicePicker", ...extra].map((n) => `  ${n}: () => null,\n`).join("") +
  `} satisfies Record<string, () => null>);\n`;

const REGISTRY =
  `export type FieldRendererProps = { fieldName: string };\n` +
  `export type FieldRendererCondition = (fieldName: string, schema: Record<string, unknown>, context: { connectedApps: string[] }) => boolean;\n` +
  `export const fieldRendererRegistry = { register(_e: unknown) {} };\n`;

const EMPTY = { conditions: [], kinds: [], propertyKeyed: [], kindLiterals: [] };

function baseFiles({ recorded = EMPTY, code = {}, catalogue = [] } = {}) {
  return { [CATALOGUE]: catalogueModule(catalogue), [DRAWINGS]: drawingsModule(catalogue), [REG]: REGISTRY, [RECORDED]: recorded, ...code };
}

function tree(files) {
  const root = mkdtempSync(join(tmpdir(), "core-domain-keyed-rule-"));
  roots.push(root);
  for (const [rel, content] of Object.entries(files)) {
    if (content === null) continue;
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, typeof content === "string" ? content : JSON.stringify(content, null, 2) + "\n");
  }
  return root;
}

async function check(opts) {
  const g = await load();
  return g.runCheck({ repoRoot: tree(baseFiles(opts)), env: envWithoutBase() });
}
const failText = (r) => r.lines.filter((l) => l.includes("FAIL") || /^\s+[+!-] /.test(l)).join("\n");
const IMPORTS = `import { fieldRendererRegistry, type FieldRendererCondition } from "./field-renderer-registry";\n`;
const ISSUE = "cinatra#5849";

describe("(a) a field renderer condition", () => {
  it("RED: a new registration whose condition reads the field name fails as a new item", async () => {
    const code = {
      "packages/agents/src/made-up-registration.ts":
        IMPORTS +
        `export function registerMadeUp() {\n` +
        `  fieldRendererRegistry.register({ id: "made-up", priority: 1, condition: (fieldName, schema) => fieldName === "madeUpSender" && schema.type === "string", renderer: null });\n}\n`,
    };
    const r = await check({ code });
    expect(r.ok).toBe(false);
    expect(failText(r)).toContain("is not on the list");
    expect(failText(r)).toContain('conditions packages/agents/src/made-up-registration.ts :: register("made-up")');
    expect(failText(r)).toContain("reads the field name");
    expect(failText(r)).toContain('"madeUpSender"');
  });

  it("RED: a condition module wired by a register call, comparing the context with a literal, is an item", async () => {
    const code = {
      "packages/agents/src/made-up-condition.ts":
        IMPORTS + `export const whenMadeUpAppIsOn: FieldRendererCondition = (_f, _s, context) => context.connectedApps.includes("made-up-app");\n`,
      "packages/agents/src/made-up-registration.ts":
        `import { fieldRendererRegistry } from "./field-renderer-registry";\nimport { whenMadeUpAppIsOn } from "./made-up-condition";\n` +
        `export function registerMadeUp() {\n  fieldRendererRegistry.register({ id: "made-up", priority: 1, condition: whenMadeUpAppIsOn, renderer: null });\n}\n`,
    };
    const g = await load();
    const found = g.scan(tree(baseFiles({ code })));
    expect(found.conditions).toEqual([
      { file: "packages/agents/src/made-up-condition.ts", name: "whenMadeUpAppIsOn", readsFieldName: false, literals: ["made-up-app"], comparisons: 1 },
    ]);
  });

  it("RED: a condition factory whose returned condition reads the field name is an item", async () => {
    const code = {
      "packages/agents/src/made-up-factory.ts":
        IMPORTS +
        `const NAMES = new Set(["madeupfrom", "madeupsender"]);\n` +
        `export const makeMadeUpCondition = (ids: readonly string[]): FieldRendererCondition => (fieldName, schema) => {\n` +
        `  const xr = (schema as { ["x-renderer"]?: string })["x-renderer"];\n  if (typeof xr === "string" && ids.includes(xr)) return true;\n` +
        `  return NAMES.has(fieldName.toLowerCase());\n};\n`,
    };
    const g = await load();
    const found = g.scan(tree(baseFiles({ code })));
    expect(found.conditions).toEqual([
      { file: "packages/agents/src/made-up-factory.ts", name: "makeMadeUpCondition", readsFieldName: true, literals: ["madeupfrom", "madeupsender"], comparisons: 1 },
    ]);
  });

  it("a strict-id condition (true only when the schema names the binding id) is NOT an item, in each written form", async () => {
    const code = {
      "packages/agents/src/strict.ts":
        IMPORTS +
        `const MADE_UP_ID = "@made-up/pack:screen";\n` +
        `function xRendererOf(schema: Record<string, unknown>): string { const x = schema["x-renderer"]; return typeof x === "string" ? x : ""; }\n` +
        `export const isMadeUp: FieldRendererCondition = (_f, schema) => ([MADE_UP_ID, "made-up-alias"] as string[]).includes((schema as Record<string, unknown>)["x-renderer"] as string ?? "");\n` +
        `export const isGuarded: FieldRendererCondition = (_f, schema, context) => {\n  if (!context.connectedApps.includes("made-up-app")) return false;\n  const xr = (schema as { "x-renderer"?: string })["x-renderer"];\n  return xr === MADE_UP_ID && schema.type === "string";\n};\n` +
        `function conditionFor(id: string): FieldRendererCondition {\n  const ids = [id];\n  return (_f, schema) => ids.includes(xRendererOf(schema));\n}\n` +
        `export function registerAll() {\n` +
        `  fieldRendererRegistry.register({ id: MADE_UP_ID, priority: 1, condition: (_f, schema) => xRendererOf(schema) === MADE_UP_ID, renderer: null });\n` +
        `  fieldRendererRegistry.register({ id: "b", priority: 1, condition: conditionFor("b"), renderer: null });\n}\n`,
    };
    const r = await check({ code });
    expect(r.ok, failText(r)).toBe(true);
    expect(r.counts.conditions).toBe(0);
    expect(r.counts.conditionsRead).toBe(4);
  });

  it("RED: widening a listed condition fails (a new literal, a higher count, the field name newly read)", async () => {
    const entry = { file: "packages/agents/src/c.ts", name: "c", readsFieldName: false, literals: ["a"], comparisons: 1, issue: ISSUE };
    const recorded = { ...EMPTY, conditions: [entry] };
    const code = { "packages/agents/src/c.ts": IMPORTS + `export const c: FieldRendererCondition = (fieldName, _s, ctx) => ctx.connectedApps.includes("a") || fieldName === "b";\n` };
    const r = await check({ recorded, code });
    expect(r.ok).toBe(false);
    const t = failText(r);
    expect(t).toContain("a listed rule reads more than its entry");
    expect(t).toContain('compares with "b"');
    expect(t).toContain("comparisons 1 -> 2");
    expect(t).toContain("reads the field name");
  });

  it("passes a listed condition that reads exactly what its entry records", async () => {
    const entry = { file: "packages/agents/src/c.ts", name: "c", readsFieldName: true, literals: ["a", "b"], comparisons: 2, issue: ISSUE };
    const code = { "packages/agents/src/c.ts": IMPORTS + `export const c: FieldRendererCondition = (fieldName, _s, ctx) => ctx.connectedApps.includes("a") || fieldName === "b";\n` };
    const r = await check({ recorded: { ...EMPTY, conditions: [entry] }, code });
    expect(r.ok, failText(r)).toBe(true);
  });

  it("RED: a listed condition that reads less fails until its entry is lowered", async () => {
    const entry = { file: "packages/agents/src/c.ts", name: "c", readsFieldName: true, literals: ["a", "b"], comparisons: 2, issue: ISSUE };
    const code = { "packages/agents/src/c.ts": IMPORTS + `export const c: FieldRendererCondition = (fieldName) => fieldName === "b";\n` };
    const r = await check({ recorded: { ...EMPTY, conditions: [entry] }, code });
    expect(r.ok).toBe(false);
    expect(failText(r)).toContain("a listed rule reads less than its entry");
    expect(failText(r)).toContain('no longer compares with "a"');
  });

  it("RED: a listed condition that disappears must be removed from the list", async () => {
    const entry = { file: "packages/agents/src/gone.ts", name: "gone", readsFieldName: true, literals: [], comparisons: 0, issue: ISSUE };
    const r = await check({ recorded: { ...EMPTY, conditions: [entry] } });
    expect(r.ok).toBe(false);
    expect(failText(r)).toContain("a listed rule is gone");
    expect(failText(r)).toContain("conditions packages/agents/src/gone.ts :: gone");
  });
});

describe("(b) a key of a drawing table", () => {
  const kindTable = (keys) =>
    `import type { ComponentType } from "react";\nimport type { FieldRendererProps } from "./field-renderer-registry";\n` +
    `const R = (() => null) as unknown as ComponentType<FieldRendererProps>;\n` +
    `const KIND_TABLE: Readonly<Record<string, { renderer: ComponentType<FieldRendererProps> }>> = {\n` +
    keys.map((k) => `  ${JSON.stringify(k)}: { renderer: R },\n`).join("") +
    `};\nexport const kinds = () => Object.keys(KIND_TABLE);\n`;

  it("RED: a new kind in the renderer kind table fails as a new item", async () => {
    const r = await check({ code: { "packages/agents/src/kinds.ts": kindTable(["made-up-review"]) } });
    expect(r.ok).toBe(false);
    expect(failText(r)).toContain("kinds packages/agents/src/kinds.ts :: KIND_TABLE :: made-up-review");
  });

  it("RED: a new key in a surface translator table fails as a new item", async () => {
    const code = {
      "packages/agent-ui-protocol/src/translators.ts":
        `export type MidRunTranslator = (schema: Record<string, unknown>) => unknown[];\nconst t: MidRunTranslator = () => [];\n` +
        `export const TRANSLATORS: Readonly<Record<string, MidRunTranslator>> = Object.freeze({ "made-up-output": t });\n`,
    };
    const r = await check({ code });
    expect(r.ok).toBe(false);
    expect(failText(r)).toContain("kinds packages/agent-ui-protocol/src/translators.ts :: TRANSLATORS :: made-up-output");
  });

  it("a key that is a component of the renderer's own catalogue is NOT an item; the catalogue is read from the catalogue module", async () => {
    const g = await load();
    const code = { "packages/agents/src/kinds.ts": kindTable(["ChoicePicker", "MadeUpComponent"]) };
    expect(g.scan(tree(baseFiles({ code }))).kinds.map((k) => k.key)).toEqual(["MadeUpComponent"]);
    const r = await check({ code, catalogue: ["MadeUpComponent"] });
    expect(r.ok, failText(r)).toBe(true);
    expect(r.counts.catalogue).toBe(4);
  });

  it("the catalogue is the default part and the custom part of the catalogue module's declaration", async () => {
    const g = await load();
    const read = g.readCatalogue(tree({ [CATALOGUE]: catalogueModule(["Button"], ["MadeUpCustom"]) }));
    expect(read).toEqual({ ok: true, names: ["Button", "ChoicePicker", "Column", "MadeUpCustom", "Text"] });
    const code = { "packages/agents/src/kinds.ts": kindTable(["MadeUpCustom", "made-up-kind"]) };
    expect(g.scan(tree({ ...baseFiles({ code }), [CATALOGUE]: catalogueModule([], ["MadeUpCustom"]), [DRAWINGS]: drawingsModule(["MadeUpCustom"]) })).kinds.map((k) => k.key)).toEqual(["made-up-kind"]);
  });

  it("RED: a name in the catalogue's custom part that the renderer's map does not draw fails, and a table key of that name stays an item", async () => {
    const g = await load();
    const code = { "packages/agents/src/kinds.ts": kindTable(["madeUpKind"]) };
    const files = { ...baseFiles({ code }), [CATALOGUE]: catalogueModule([], ["madeUpKind"]) };
    const r = g.runCheck({ repoRoot: tree(files), env: envWithoutBase() });
    expect(r.ok, "a declared name the renderer does not draw fails").toBe(false);
    expect(failText(r)).toContain('A2UI_SURFACE_CATALOGUE declares "madeUpKind", which A2UI_SURFACE_DRAWERS in packages/agents/src/a2ui-surface-renderer.tsx does not draw');
    expect(g.scan(tree(files)).kinds.map((k) => k.key)).toEqual(["madeUpKind"]);
  });

  it("RED: a recorded kind given a custom name without a drawing and taken off the list fails; with a drawing and its kind entry removed it passes", async () => {
    const kinds = [{ file: "packages/agents/src/kinds.ts", table: "KIND_TABLE", key: "madeUpPick", issue: ISSUE }];
    const listed = await check({ code: { "packages/agents/src/kinds.ts": kindTable(["madeUpPick"]) }, recorded: { ...EMPTY, kinds } });
    expect(listed.ok, failText(listed)).toBe(true);
    const g = await load();
    const relabelled = { ...baseFiles({ code: { "packages/agents/src/kinds.ts": kindTable(["madeUpPick"]) } }), [CATALOGUE]: catalogueModule([], ["madeUpPick"]) };
    const r = g.runCheck({ repoRoot: tree(relabelled), env: envWithoutBase() });
    expect(r.ok, "a kind relabelled custom without a drawing fails").toBe(false);
    expect(failText(r)).toContain("does not draw");
    expect(failText(r)).toContain("kinds packages/agents/src/kinds.ts :: KIND_TABLE :: madeUpPick");
    const moved = {
      ...baseFiles({ code: { "packages/agents/src/kinds.ts": kindTable([]) } }),
      [CATALOGUE]: catalogueModule([], ["MadeUpPick"]),
      [DRAWINGS]: drawingsModule(["MadeUpPick"]),
    };
    const ok = g.runCheck({ repoRoot: tree(moved), env: envWithoutBase() });
    expect(ok.ok, failText(ok)).toBe(true);
    expect(ok.counts.catalogue).toBe(4);
  });

  it("fails closed when the renderer module is absent, declares no map of drawings, or the map has a member without a fixed name", async () => {
    const g = await load();
    const run = (drawings) => g.runCheck({ repoRoot: tree({ ...baseFiles(), [DRAWINGS]: drawings }), env: envWithoutBase() });
    expect(failText(run(null)), "the renderer's drawings cannot be read").toContain(`the renderer's drawings cannot be read: ${DRAWINGS} is absent`);
    expect(failText(run(`export const OTHER = { Column: 1 };\n`))).toContain("declares no A2UI_SURFACE_DRAWERS object literal");
    expect(failText(run(`const more = {};\nexport const A2UI_SURFACE_DRAWERS = Object.freeze({ Column: 1, ...more });\n`))).toContain("a member of A2UI_SURFACE_DRAWERS has no fixed name");
  });

  it("a switch on <x>.component beside the declaration is not the catalogue", async () => {
    const g = await load();
    const withSwitch = `export function f(c: { component: string }) {\n  switch (c.component) {\n    case "MadeUpSwitched":\n      return 1;\n  }\n}\n`;
    const read = g.readCatalogue(tree({ [CATALOGUE]: catalogueModule() + withSwitch }));
    expect(read).toEqual({ ok: true, names: ["ChoicePicker", "Column", "Text"] });
  });

  it("fails closed on a catalogue module without the declaration, without a part, or with a part member that has no fixed name", async () => {
    const g = await load();
    const noDecl = g.readCatalogue(tree({ [CATALOGUE]: `export const OTHER = { default: { Column: 1 }, custom: {} };\n` }));
    expect(noDecl.ok).toBe(false);
    expect(noDecl.reason).toContain("declares no A2UI_SURFACE_CATALOGUE object literal");
    const noCustom = g.readCatalogue(tree({ [CATALOGUE]: `export const A2UI_SURFACE_CATALOGUE = { default: { Column: 1 } } as const;\n` }));
    expect(noCustom.ok).toBe(false);
    expect(noCustom.reason).toContain("has no `custom` object literal");
    const spread = g.readCatalogue(tree({ [CATALOGUE]: `const more = {};\nexport const A2UI_SURFACE_CATALOGUE = { default: { Column: 1, ...more }, custom: {} };\n` }));
    expect(spread.ok).toBe(false);
    expect(spread.reason).toContain("A2UI_SURFACE_CATALOGUE.default has no fixed name");
    const empty = g.readCatalogue(tree({ [CATALOGUE]: `export const A2UI_SURFACE_CATALOGUE = { default: {}, custom: {} };\n` }));
    expect(empty).toEqual({ ok: false, reason: "A2UI_SURFACE_CATALOGUE names no component" });
  });

  it("a table whose type names no drawing contract type is not read", async () => {
    const code = { "packages/agents/src/other.ts": `export const LABELS: Record<string, string> = { "made-up": "Made up" };\n` };
    const r = await check({ code });
    expect(r.ok, failText(r)).toBe(true);
    expect(r.counts.tablesRead).toBe(0);
  });

  it("RED: a listed kind that disappears must be removed from the list", async () => {
    const recorded = { ...EMPTY, kinds: [{ file: "packages/agents/src/kinds.ts", table: "KIND_TABLE", key: "made-up-review", issue: ISSUE }] };
    const r = await check({ recorded, code: { "packages/agents/src/kinds.ts": kindTable([]) } });
    expect(r.ok).toBe(false);
    expect(failText(r)).toContain("a listed rule is gone");
    expect(failText(r)).toContain("kinds packages/agents/src/kinds.ts :: KIND_TABLE :: made-up-review");
  });

  it("fails closed when the catalogue module is absent or a table member has no fixed name", async () => {
    const g = await load();
    const noCatalogue = g.runCheck({ repoRoot: tree({ ...baseFiles(), [CATALOGUE]: null }), env: envWithoutBase() });
    expect(failText(noCatalogue)).toContain("the renderer's catalogue cannot be read");
    expect(failText(noCatalogue)).toContain(`${CATALOGUE} is absent`);
    const spread =
      `import type { FieldRendererProps } from "./field-renderer-registry";\nconst more = {};\n` +
      `export const T: Record<string, (p: FieldRendererProps) => null> = { ...more };\n`;
    const r = await check({ code: { "packages/agents/src/spread.ts": spread } });
    expect(r.ok).toBe(false);
    expect(failText(r)).toContain("has no fixed name");
  });
});

describe("(c) an enricher keyed by a property name", () => {
  const enricher = (names) =>
    `const NAMES = new Set(${JSON.stringify(names)});\n` +
    `function isNamed(name: string, prop: Record<string, unknown>): boolean {\n  const n = name.toLowerCase();\n  if (!NAMES.has(n)) return false;\n  return prop.type === "string";\n}\n` +
    `export function enrich(schema: Record<string, unknown>) {\n  const properties = schema.properties as Record<string, Record<string, unknown>>;\n` +
    `  for (const [name, prop] of Object.entries(properties)) {\n    if (isNamed(name, prop)) prop.enum = [];\n  }\n}\n`;

  it("RED: a new enricher keyed by property names fails as a new item", async () => {
    const r = await check({ code: { "packages/agent-ui-protocol/src/made-up-enricher.ts": enricher(["madeupsender"]) } });
    expect(r.ok).toBe(false);
    expect(failText(r)).toContain("propertyKeyed packages/agent-ui-protocol/src/made-up-enricher.ts :: isNamed");
    expect(failText(r)).toContain('"madeupsender"');
  });

  it("reads a list imported from another core file and a key compared in the loop itself", async () => {
    const g = await load();
    const code = {
      "packages/agent-ui-protocol/src/names.ts": `export const NAMES: ReadonlySet<string> = new Set(["madeupfrom"]);\n`,
      "packages/agent-ui-protocol/src/e.ts":
        `import { NAMES } from "./names";\n` +
        `export function enrich(schema: { properties?: Record<string, unknown> }) {\n` +
        `  Object.keys(schema.properties ?? {}).forEach((key) => {\n    if (NAMES.has(key) || key === "madeupreply") void 0;\n  });\n}\n`,
    };
    expect(g.scan(tree(baseFiles({ code }))).propertyKeyed).toEqual([
      { file: "packages/agent-ui-protocol/src/e.ts", name: "enrich", literals: ["madeupfrom", "madeupreply"], lookups: 2 },
    ]);
  });

  it("a loop that compares only a property's value, names over another object, or a deny list that leaves names out, is NOT an item", async () => {
    const code = {
      "packages/agent-ui-protocol/src/fine.ts":
        `export function f(schema: Record<string, unknown>, other: Record<string, unknown>) {\n` +
        `  const properties = schema.properties as Record<string, Record<string, unknown>>;\n` +
        `  for (const [, prop] of Object.entries(properties)) { if (prop.type === "string") prop.title = ""; }\n` +
        `  for (const [key] of Object.entries(other)) { if (key === "made-up") void 0; }\n}\n` +
        // A deny list of the host's own reserved names leaves fields out; it draws none by its name.
        `const RESERVED = ["approved"];\n` +
        `export function fillable(schema: { properties?: Record<string, unknown> }) {\n` +
        `  const props = schema?.properties;\n  if (!props) return [];\n  return Object.keys(props).filter((k) => !RESERVED.includes(k));\n}\n` +
        `export function skip(schema: { properties: Record<string, unknown> }) {\n` +
        `  for (const k in schema.properties) { if (k === "approved") continue; void k; }\n}\n`,
    };
    const r = await check({ code });
    expect(r.ok, failText(r)).toBe(true);
    expect(r.counts.propertyKeyed).toBe(0);
  });

  it("RED: widening a listed enricher (a new name in its list) fails", async () => {
    const recorded = {
      ...EMPTY,
      propertyKeyed: [{ file: "packages/agent-ui-protocol/src/made-up-enricher.ts", name: "isNamed", literals: ["madeupsender"], lookups: 1, issue: ISSUE }],
    };
    const ok = await check({ recorded, code: { "packages/agent-ui-protocol/src/made-up-enricher.ts": enricher(["madeupsender"]) } });
    expect(ok.ok, failText(ok)).toBe(true);
    const r = await check({ recorded, code: { "packages/agent-ui-protocol/src/made-up-enricher.ts": enricher(["madeupsender", "madeupfrom"]) } });
    expect(r.ok).toBe(false);
    expect(failText(r)).toContain('compares with "madeupfrom"');
  });
});

describe("(d) a kind literal", () => {
  const KINDS = "packages/agents/src/kinds.ts";
  /** A kind table; `aliases` maps a kind to the bare aliases written in its entry. */
  const kindTable = (keys, aliases = {}) =>
    `import type { ComponentType } from "react";\nimport type { FieldRendererProps } from "./field-renderer-registry";\n` +
    `const R = (() => null) as unknown as ComponentType<FieldRendererProps>;\n` +
    `const KIND_TABLE: Readonly<Record<string, { renderer: ComponentType<FieldRendererProps>; bareAliases?: readonly string[] }>> = {\n` +
    keys.map((k) => `  ${JSON.stringify(k)}: { renderer: R${aliases[k] ? `, bareAliases: ${JSON.stringify(aliases[k])}` : ""} },\n`).join("") +
    `};\nexport const kinds = () => Object.keys(KIND_TABLE);\n`;
  const tableKinds = (keys) => keys.map((key) => ({ file: KINDS, table: "KIND_TABLE", key, issue: ISSUE }));
  const lit = (file, where, literal, count = 1) => ({ file, where, literal, count, issue: ISSUE });

  it("RED: a kind's text written outside the drawing tables fails as a new item, in each written form", async () => {
    const code = {
      [KINDS]: kindTable(["made-up-review", "made-up-pick"]),
      "packages/agents/src/mcp/made-up-handler.ts":
        `const MADE_UP_KIND = "made-up-review";\n` +
        `export function pick(b: { kind: string }) {\n  if (b.kind === "made-up-pick") return 1;\n  switch (b.kind) {\n    case \`made-up-pick\`:\n      return 2;\n  }\n  return b.kind === MADE_UP_KIND ? 3 : 0;\n}\n` +
        `export const MADE_UP_KINDS: ReadonlySet<string> = new Set(["made-up-review"]);\n`,
    };
    const g = await load();
    expect(g.scan(tree(baseFiles({ code }))).kindLiterals, "a kind literal outside the tables is an item").toEqual([
      { file: "packages/agents/src/mcp/made-up-handler.ts", where: "MADE_UP_KIND", literal: "made-up-review", count: 1 },
      { file: "packages/agents/src/mcp/made-up-handler.ts", where: "MADE_UP_KINDS", literal: "made-up-review", count: 1 },
      { file: "packages/agents/src/mcp/made-up-handler.ts", where: "pick", literal: "made-up-pick", count: 2 },
    ]);
    const r = await check({ code, recorded: { ...EMPTY, kinds: tableKinds(["made-up-pick", "made-up-review"]) } });
    expect(r.ok, "a kind literal outside the tables is an item").toBe(false);
    expect(failText(r)).toContain("kindLiterals packages/agents/src/mcp/made-up-handler.ts :: pick :: made-up-pick (count 2)");
  });

  it("RED: a string in a value of a drawing table (a kind's bare alias) is an item, whatever its text; a new alias of a listed kind fails", async () => {
    const g = await load();
    const code = { [KINDS]: kindTable(["made-up-review"], { "made-up-review": ["made-up-review"] }) };
    expect(g.scan(tree(baseFiles({ code }))).kindLiterals, "a string in a value of a drawing table is an item").toEqual([
      { file: KINDS, where: "KIND_TABLE.made-up-review", literal: "made-up-review", count: 1 },
    ]);
    const recorded = { ...EMPTY, kinds: tableKinds(["made-up-review"]), kindLiterals: [lit(KINDS, "KIND_TABLE.made-up-review", "made-up-review")] };
    const listed = await check({ code, recorded });
    expect(listed.ok, failText(listed)).toBe(true);
    const wider = { [KINDS]: kindTable(["made-up-review"], { "made-up-review": ["made-up-review", "madeup-old-name"] }) };
    const r = await check({ code: wider, recorded });
    expect(r.ok, "a new bare alias of a listed kind fails").toBe(false);
    expect(failText(r)).toContain("kindLiterals packages/agents/src/kinds.ts :: KIND_TABLE.made-up-review :: madeup-old-name");
  });

  it("RED: a listed literal that stands there more often fails as widened; one that is gone must be removed; one less must be lowered", async () => {
    const handler = "packages/agents/src/made-up-handler.ts";
    const code = (n) => ({ [KINDS]: kindTable(["made-up-review"]), [handler]: `export function f(k: string) {\n  return ${Array(n).fill('k === "made-up-review"').join(" || ")};\n}\n` });
    const recorded = { ...EMPTY, kinds: tableKinds(["made-up-review"]), kindLiterals: [lit(handler, "f", "made-up-review", 2)] };
    expect((await check({ code: code(2), recorded })).ok).toBe(true);
    const wider = await check({ code: code(3), recorded });
    expect(wider.ok).toBe(false);
    expect(failText(wider)).toContain("a listed rule reads more than its entry");
    expect(failText(wider)).toContain("count 2 -> 3");
    const less = await check({ code: code(1), recorded });
    expect(less.ok).toBe(false);
    expect(failText(less)).toContain("a listed rule reads less than its entry");
    const gone = await check({ code: { [KINDS]: kindTable(["made-up-review"]) }, recorded });
    expect(gone.ok).toBe(false);
    expect(failText(gone)).toContain(`kindLiterals ${handler} :: f :: made-up-review`);
  });

  it.each([
    ["a static import", `import { x } from "made-up-review";\nexport const y = x;\n`],
    ["an export from", `export { x } from "made-up-review";\n`],
    ["an import-equals declaration", `import x = require("made-up-review");\nexport const y = x;\n`],
    ["a dynamic import", `export const load = () => import("made-up-review");\n`],
    ["an import type", `export type T = import("made-up-review").T;\n`],
    ["a call of require", `const x = require("made-up-review");\nexport const y = x;\n`],
    ["a call of require.resolve", `export const p = require.resolve("made-up-review");\n`],
    ["a declare module name", `declare module "made-up-review" {\n  export const x: number;\n}\n`],
  ])("a module specifier equal to a kind's text is NOT an item: %s", async (_form, text) => {
    // red-first-expect: a module specifier is not a kind literal
    const g = await load();
    const code = { [KINDS]: kindTable(["made-up-review"]), "packages/agents/src/specifier.ts": text };
    expect(g.scan(tree(baseFiles({ code }))).kindLiterals, "a module specifier is not a kind literal").toEqual([]);
  });

  it("a string equal to a kind's text is an item where it is not a module specifier: new URL, an object key, a className, a data attribute, a translation key", async () => {
    const g = await load();
    const code = {
      [KINDS]: kindTable(["made-up-review"]),
      "packages/agents/src/url.ts": `export const u = new URL("made-up-review", import.meta.url);\n`,
      "packages/agents/src/labels.ts": `export const LABELS = { "made-up-review": "Review" };\n`,
      "packages/agents/src/view.tsx": `export function V() {\n  return <div className="made-up-review" data-kind="made-up-review" />;\n}\n`,
      "packages/agents/src/text.ts": `declare function t(key: string): string;\nexport const s = t("made-up-review");\n`,
    };
    expect(g.scan(tree(baseFiles({ code }))).kindLiterals).toEqual([
      { file: "packages/agents/src/labels.ts", where: "LABELS", literal: "made-up-review", count: 1 },
      { file: "packages/agents/src/text.ts", where: "s", literal: "made-up-review", count: 1 },
      { file: "packages/agents/src/url.ts", where: "u", literal: "made-up-review", count: 1 },
      { file: "packages/agents/src/view.tsx", where: "V", literal: "made-up-review", count: 2 },
    ]);
  });

  it("the table's own keys, a catalogue component's name, an import path, a comment and other strings are NOT items", async () => {
    const code = {
      [KINDS]: kindTable(["made-up-review", "MadeUpCustom"]),
      "packages/agents/src/fine.ts":
        `import { x } from "made-up-review";\nexport { x as w } from "made-up-review";\n` +
        `// the kind "made-up-review" is named in this comment only\n` +
        `export const y = x === 1 ? "made-up-review-card" : "MadeUpCustom";\nexport const z = \`made-up-review \${x}\`;\n`,
    };
    const files = { ...baseFiles({ code }), [CATALOGUE]: catalogueModule([], ["MadeUpCustom"]), [DRAWINGS]: drawingsModule(["MadeUpCustom"]) };
    const g = await load();
    const r = g.runCheck({ repoRoot: tree({ ...files, [RECORDED]: { ...EMPTY, kinds: tableKinds(["made-up-review"]) } }), env: envWithoutBase() });
    expect(r.ok, failText(r)).toBe(true);
    expect(r.counts.kindLiterals).toBe(0);
  });
});

describe("the recorded list", () => {
  it("RED: an entry without its issue, or recorded twice, is refused", async () => {
    const k = { file: "a.ts", table: "T", key: "k", issue: ISSUE };
    const r = await check({ recorded: { ...EMPTY, kinds: [k, k, { file: "b.ts", table: "T", key: "k" }] } });
    expect(r.ok).toBe(false);
    expect(failText(r)).toContain("is recorded twice");
    expect(failText(r)).toContain('an issue "cinatra#<n>"');
    const lit = await check({ recorded: { ...EMPTY, kindLiterals: [{ file: "a.ts", where: "f", literal: "k", count: 0, issue: ISSUE }] } });
    expect(lit.ok).toBe(false);
    expect(failText(lit)).toContain("needs file, where, literal, count (at least 1)");
  });

  it("recordedGrowth names a new entry and a widened one; a shrink is no growth", async () => {
    const { recordedGrowth } = await load();
    const c = { file: "c.ts", name: "c", readsFieldName: false, literals: ["a"], comparisons: 1, issue: ISSUE };
    const base = { ...EMPTY, conditions: [c] };
    expect(recordedGrowth(base, { ...EMPTY, conditions: [{ ...c, literals: [], comparisons: 0 }] })).toEqual([]);
    expect(recordedGrowth(base, { ...EMPTY, conditions: [{ ...c, readsFieldName: true }] })).toEqual([
      "conditions c.ts :: c (widened: reads the field name)",
    ]);
    expect(recordedGrowth(base, { ...base, kinds: [{ file: "k.ts", table: "T", key: "x", issue: ISSUE }] })).toEqual(["kinds k.ts :: T :: x (new)"]);
  });

  it("RED: against the base branch, an entry added in the change fails even when the code holds it", async () => {
    const code = { "packages/agents/src/kinds.ts": `import type { FieldRendererProps } from "./field-renderer-registry";\nexport const T: Record<string, (p: FieldRendererProps) => null> = { "made-up": () => null };\n` };
    const base = { ...baseFiles(), [GATE]: "// the check\n" };
    const head = { ...code, [RECORDED]: { ...EMPTY, kinds: [{ file: "packages/agents/src/kinds.ts", table: "T", key: "made-up", issue: ISSUE }] } };
    const f = makeFloorRepo({ base, head });
    fixtures.push(f);
    const g = await load();
    const r = g.runCheck({ repoRoot: f.root, env: { ...envWithoutBase(), ...PULL_REQUEST_RUN } });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain("kinds packages/agents/src/kinds.ts :: T :: made-up (new)");
  });

  it("recordedGrowth: a section the base list does not hold is introduced by the change; once it is on the base, even empty, an entry added to it is growth", async () => {
    const { recordedGrowth } = await load();
    const l = { file: "h.ts", where: "f", literal: "made-up", count: 1, issue: ISSUE };
    const withoutSection = { conditions: [], kinds: [], propertyKeyed: [] };
    expect(recordedGrowth(withoutSection, { ...EMPTY, kindLiterals: [l] })).toEqual([]);
    expect(recordedGrowth(EMPTY, { ...EMPTY, kindLiterals: [l] })).toEqual(["kindLiterals h.ts :: f :: made-up (new)"]);
    expect(recordedGrowth({ ...EMPTY, kindLiterals: [l] }, { ...EMPTY, kindLiterals: [{ ...l, count: 2 }] })).toEqual([
      "kindLiterals h.ts :: f :: made-up (widened: count 1 -> 2)",
    ]);
    expect(recordedGrowth(null, { ...EMPTY, kindLiterals: [l] })).toEqual(["kindLiterals h.ts :: f :: made-up (new)"]);
  });

  it("RED: against the base branch, the change that introduces a section may record what stands; a later change may not add to it", async () => {
    const kindsFile = "packages/agents/src/kinds.ts";
    // The made-up catalogue module's id is "made-up", so the kind here has another text.
    const table = `import type { FieldRendererProps } from "./field-renderer-registry";\nexport const T: Record<string, (p: FieldRendererProps) => null> = { "made-up-kind": () => null };\n`;
    const handler = (n) => `export function f(k: string) {\n  return ${Array(n).fill('k === "made-up-kind"').join(" || ")};\n}\n`;
    const kinds = [{ file: kindsFile, table: "T", key: "made-up-kind", issue: ISSUE }];
    const entry = (count) => ({ file: "packages/agents/src/h.ts", where: "f", literal: "made-up-kind", count, issue: ISSUE });
    const withoutSection = { conditions: [], kinds: [], propertyKeyed: [] };
    const g = await load();
    const run = (base, head) => {
      const f = makeFloorRepo({ base, head });
      fixtures.push(f);
      return g.runCheck({ repoRoot: f.root, env: { ...envWithoutBase(), ...PULL_REQUEST_RUN } });
    };
    const before = { ...baseFiles({ code: { [kindsFile]: table, "packages/agents/src/h.ts": handler(1) } }), [GATE]: "// the check\n" };
    // The change that introduces the section records the literal that stands on the base.
    const introduced = run(
      { ...before, [RECORDED]: { ...withoutSection, kinds } },
      { [RECORDED]: { ...EMPTY, kinds, kindLiterals: [entry(1)] } },
    );
    expect(introduced.ok, introduced.lines.join("\n")).toBe(true);
    // A later change, on a base that holds the section, may not add an entry or widen one.
    const onBase = { ...before, [RECORDED]: { ...EMPTY, kinds } };
    const added = run(onBase, { [RECORDED]: { ...EMPTY, kinds, kindLiterals: [entry(1)] } });
    expect(added.ok, "a later change may not add to the section").toBe(false);
    expect(added.lines.join("\n")).toContain("kindLiterals packages/agents/src/h.ts :: f :: made-up-kind (new)");
    const widened = run(
      { ...before, [RECORDED]: { ...EMPTY, kinds, kindLiterals: [entry(1)] } },
      { "packages/agents/src/h.ts": handler(2), [RECORDED]: { ...EMPTY, kinds, kindLiterals: [entry(2)] } },
    );
    expect(widened.ok).toBe(false);
    expect(widened.lines.join("\n")).toContain("(widened: count 1 -> 2)");
  });
});

describe("the real tree", () => {
  it(
    "passes over core as committed with its recorded list (and, on a pull request's run, holds the list against the base)",
    async () => {
      const g = await load();
      const r = g.runCheck({ repoRoot: g.REPO_ROOT, env: process.env });
      expect(r.ok, r.lines.join("\n")).toBe(true);
      expect(r.counts.catalogue).toBeGreaterThan(0);
      expect(r.counts.conditionsRead).toBeGreaterThan(0);
      expect(r.counts.tablesRead).toBeGreaterThan(0);
      expect(r.counts.recorded).toBe(r.counts.conditions + r.counts.kinds + r.counts.propertyKeyed + r.counts.kindLiterals);
    },
    120_000,
  );
});
