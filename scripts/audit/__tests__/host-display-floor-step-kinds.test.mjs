// host-display-floor-gate, step kinds against the base (cinatra#5298).
//
// Core gains no new step kind: no new key in the kind table, no new kind the
// manifest validator admits, no new renderer-id special case read from a
// string literal passed to `.endsWith(`. No list is stored; the gate reads the
// same items at the head and at the base commit. The fixture is a temporary git
// repository holding copies of the product's own three kinds of module, so the
// base is read with `git show <base>:<file>` exactly as in CI.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as gate from "../host-display-floor-gate.mjs";

const MADE_UP_KIND = "example-org-made-up-step";
const FILES = [
  "packages/agents/src/register-default-renderers.ts",
  "scripts/extensions/agent-binding-kinds.mjs",
  "packages/agents/src/hitl-gate-submit.ts",
  "packages/agents/src/orchestrator-mid-run-hitl.ts",
];
const [TABLE, VALIDATOR, SUBMIT] = FILES;

let repo;
let base;
const git = (...args) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.org", ...args], {
    cwd: repo,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const original = (rel) => readFileSync(join(String(gate.REPO_ROOT), rel), "utf8");
const write = (rel, text) => {
  mkdirSync(dirname(join(repo, rel)), { recursive: true });
  writeFileSync(join(repo, rel), text);
};
const edit = (rel, anchor, replacement) => {
  const text = original(rel);
  expect(text).toContain(anchor);
  write(rel, text.replace(anchor, replacement));
};
const reset = () => {
  for (const rel of FILES) write(rel, original(rel));
};

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), "step-kinds-"));
  git("init", "-q");
  reset();
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  base = git("rev-parse", "HEAD");
});

afterAll(() => {
  if (repo) rmSync(repo, { recursive: true, force: true });
});

describe("step kinds grow only against the base (cinatra#5298)", () => {
  it("the gate exports the reading", () => {
    expect(typeof gate.checkStepKindGrowth).toBe("function");
    expect(typeof gate.stepKindItems).toBe("function");
  });

  it("an unchanged table, validator and special cases pass", () => {
    reset();
    expect(gate.checkStepKindGrowth(repo, base)).toEqual([]);
  });

  it("refuses a made-up new kind added to the kind table", () => {
    reset();
    edit(TABLE, "  cta: { renderer: CtaRenderer", `  "${MADE_UP_KIND}": { renderer: SchemaOnlyFloorRenderer },\n  cta: { renderer: CtaRenderer`);
    expect(gate.checkStepKindGrowth(repo, base)).toEqual([`kind-table :: ${MADE_UP_KIND}`]);
  });

  it("refuses a made-up new kind admitted by the manifest validator", () => {
    reset();
    edit(VALIDATOR, "KNOWN_FIELD_RENDERER_KINDS = Object.freeze([", `KNOWN_FIELD_RENDERER_KINDS = Object.freeze([\n  "${MADE_UP_KIND}",`);
    expect(gate.checkStepKindGrowth(repo, base)).toEqual([`admitted-kind :: ${MADE_UP_KIND}`]);
  });

  it("refuses a new renderer-id special case passed to endsWith as a string literal", () => {
    reset();
    const text = original(SUBMIT);
    write(SUBMIT, `${text}\nexport const madeUp = (x: string) => x.endsWith(":${MADE_UP_KIND}");\n`);
    expect(gate.checkStepKindGrowth(repo, base)).toEqual([`suffix-case :: ${SUBMIT} :: :${MADE_UP_KIND}`]);
  });

  it("does not read an endsWith argument that is not a string literal (a stated limit)", () => {
    reset();
    const text = original(SUBMIT);
    write(SUBMIT, `${text}\nconst suffix = ":${MADE_UP_KIND}";\nexport const madeUp = (x: string) => x.endsWith(suffix);\n`);
    expect(gate.checkStepKindGrowth(repo, base)).toEqual([]);
  });

  // Third stage (cinatra#5335): the other forms of a renderer-id special case, and
  // host renderers registered outside the kind table.
  it("refuses a made-up special case written with an equality test on the renderer id", () => {
    reset();
    const text = original(SUBMIT);
    write(SUBMIT, `${text}\nexport const madeUp = (xRenderer: string) => xRenderer === ":${MADE_UP_KIND}";\n`);
    expect(gate.checkStepKindGrowth(repo, base)).toEqual([`id-case :: ${SUBMIT} :: == ":${MADE_UP_KIND}"`]);
  });

  it("refuses made-up special cases written with a switch, includes and a non-literal endsWith on the renderer id", () => {
    reset();
    const text = original(SUBMIT);
    write(
      SUBMIT,
      `${text}\nconst MADE_UP = ":${MADE_UP_KIND}";\n` +
        `export function madeUp(gate: { xRenderer: string }): number {\n` +
        `  switch (gate.xRenderer) {\n    case "${MADE_UP_KIND}-a": return 1;\n    default: break;\n  }\n` +
        `  if (["${MADE_UP_KIND}-b"].includes(gate.xRenderer)) return 2;\n` +
        `  return gate.xRenderer.endsWith(MADE_UP) ? 3 : 0;\n}\n`,
    );
    expect(gate.checkStepKindGrowth(repo, base)).toEqual([
      `id-case :: ${SUBMIT} :: endsWith MADE_UP`,
      `id-case :: ${SUBMIT} :: includes "${MADE_UP_KIND}-b"`,
      `id-case :: ${SUBMIT} :: switch "${MADE_UP_KIND}-a"`,
    ]);
  });

  it("does not read a comparison that holds no renderer id (a field name, a typeof)", () => {
    reset();
    const text = original(SUBMIT);
    write(SUBMIT, `${text}\nexport const plain = (fieldName: string, xRenderer: unknown) => fieldName === "${MADE_UP_KIND}" || typeof xRenderer === "string";\n`);
    expect(gate.checkStepKindGrowth(repo, base)).toEqual([]);
  });

  it("refuses a made-up host renderer registered outside the kind table, in the table's module and in another module", () => {
    reset();
    const call = (id) =>
      `  fieldRendererRegistry.register({ id: ${id}, priority: 1, condition: () => false, renderer: SchemaOnlyFloorRenderer });\n`;
    edit(TABLE, "export function ensureDefaultFieldRenderersRegistered(): void {\n", `export function ensureDefaultFieldRenderersRegistered(): void {\n${call(`"${MADE_UP_KIND}"`)}${call("b.id")}`);
    const other = "packages/agents/src/example-org-made-up-host.ts";
    write(
      other,
      `import { fieldRendererRegistry } from "./field-renderer-registry";\nimport { SchemaOnlyFloorRenderer } from "./schema-field-renderer";\n` +
        `export function madeUp(): void {\n${call(`"${MADE_UP_KIND}-other"`)}}\n`,
    );
    try {
      expect(gate.checkStepKindGrowth(repo, base)).toEqual([
        `host-renderer :: ${other} :: "${MADE_UP_KIND}-other"`,
        `host-renderer :: ${TABLE} :: "${MADE_UP_KIND}"`,
        `host-renderer :: ${TABLE} :: b.id #3`,
      ]);
    } finally {
      rmSync(join(repo, other), { force: true });
    }
  });

  it("refuses a turned polarity of an existing equality test on the renderer id", () => {
    reset();
    edit(SUBMIT, "xRenderer === GROUPED_SETUP_FORM_RENDERER_ID ||", "xRenderer !== GROUPED_SETUP_FORM_RENDERER_ID ||");
    expect(gate.checkStepKindGrowth(repo, base)).toEqual([`id-case :: ${SUBMIT} :: != GROUPED_SETUP_FORM_RENDERER_ID`]);
  });

  it("refuses a second site of a special case the module already holds", () => {
    reset();
    const text = original(SUBMIT);
    write(
      SUBMIT,
      `${text}\nexport const again = (xRenderer: string) => xRenderer === GROUPED_SETUP_FORM_RENDERER_ID || xRenderer.endsWith(":list-picker");\n`,
    );
    const grown = gate.checkStepKindGrowth(repo, base);
    expect(grown).toHaveLength(2);
    expect(grown[0]).toBe(`id-case :: ${SUBMIT} :: == GROUPED_SETUP_FORM_RENDERER_ID #2`);
    expect(grown[1]).toMatch(/^suffix-case :: packages\/agents\/src\/hitl-gate-submit\.ts :: :list-picker #\d+$/);
  });

  it("reads a shorthand id of a registration as the id, whatever else the argument holds", () => {
    const read = (text) => gate.hostRendererRegistrations(gate.parseModuleText("example-org-host.ts", text));
    expect(read("fieldRendererRegistry.register({ id, priority: 1 });")).toEqual(["id"]);
    expect(read("fieldRendererRegistry.register({ id, priority: 1, /* note */ });")).toEqual(["id"]);
    expect(read("fieldRendererRegistry.register({ ...entry });")).toEqual(["(object without id)"]);
  });

  it("a removed kind passes: nothing has to be ratcheted", () => {
    reset();
    edit(TABLE, '  "list-picker": { renderer: ListPickerRenderer, bareAliases: ["list-picker"] },\n', "");
    edit(VALIDATOR, '  "list-picker",\n', "");
    expect(gate.checkStepKindGrowth(repo, base)).toEqual([]);
  });

  it("fails closed when the kind table is absent at the head", () => {
    reset();
    rmSync(join(repo, TABLE));
    expect(() => gate.checkStepKindGrowth(repo, base)).toThrow(gate.ScannerError);
  });

  it("fails closed on a base that holds none of the modules: every head item is new", () => {
    reset();
    const tree = execFileSync("git", ["mktree"], { cwd: repo, input: "", encoding: "utf8" }).trim();
    const empty = git("commit-tree", tree, "-m", "empty");
    const grown = gate.checkStepKindGrowth(repo, empty);
    expect(grown).toContain("kind-table :: cta");
    expect(grown).toContain("admitted-kind :: cta");
  });
});
