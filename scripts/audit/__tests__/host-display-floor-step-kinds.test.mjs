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

  it("does not read endsWith with a non-literal argument on a receiver that is not the renderer id (here `x`)", () => {
    reset();
    const text = original(SUBMIT);
    write(SUBMIT, `${text}\nconst suffix = ":${MADE_UP_KIND}";\nexport const madeUp = (x: string) => x.endsWith(suffix);\n`);
    expect(gate.checkStepKindGrowth(repo, base)).toEqual([]);
  });

  // Third stage (cinatra#5335): the other forms of a renderer-id special case.
  it("refuses a made-up special case written with an equality test on the renderer id", () => {
    reset();
    const text = original(SUBMIT);
    write(SUBMIT, `${text}\nexport const madeUp = (xRenderer: string) => xRenderer === ":${MADE_UP_KIND}";\n`);
    expect(gate.checkStepKindGrowth(repo, base)).toEqual([`id-case :: ${SUBMIT} :: xRenderer == ":${MADE_UP_KIND}"`]);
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
      `id-case :: ${SUBMIT} :: gate.xRenderer in "${MADE_UP_KIND}-b"`,
      `id-case :: ${SUBMIT} :: gate.xRenderer.endsWith(MADE_UP)`,
      `id-case :: ${SUBMIT} :: switch gate.xRenderer: "${MADE_UP_KIND}-a"`,
    ]);
  });

  it("does not read a comparison that holds no renderer id (a field name, a typeof)", () => {
    reset();
    const text = original(SUBMIT);
    write(SUBMIT, `${text}\nexport const plain = (fieldName: string, xRenderer: unknown) => fieldName === "${MADE_UP_KIND}" || typeof xRenderer === "string";\n`);
    expect(gate.checkStepKindGrowth(repo, base)).toEqual([]);
  });

  it("refuses a turned polarity of an existing equality test on the renderer id", () => {
    reset();
    edit(SUBMIT, "xRenderer === GROUPED_SETUP_FORM_RENDERER_ID ||", "xRenderer !== GROUPED_SETUP_FORM_RENDERER_ID ||");
    expect(gate.checkStepKindGrowth(repo, base)).toEqual([`id-case :: ${SUBMIT} :: xRenderer != GROUPED_SETUP_FORM_RENDERER_ID`]);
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
    expect(grown[0]).toBe(`id-case :: ${SUBMIT} :: xRenderer == GROUPED_SETUP_FORM_RENDERER_ID #2`);
    expect(grown[1]).toMatch(/^suffix-case :: packages\/agents\/src\/hitl-gate-submit\.ts :: :list-picker #\d+$/);
  });

  const cases = (text) => gate.rendererIdCases(gate.parseModuleText("example-org-cases.ts", text));

  it("keeps the direction of includes: the id one of a list is not a substring test", () => {
    expect(cases(`["${MADE_UP_KIND}"].includes(xRenderer); xRenderer.includes("${MADE_UP_KIND}");`)).toEqual([
      `xRenderer in "${MADE_UP_KIND}"`,
      `xRenderer.includes("${MADE_UP_KIND}")`,
    ]);
  });

  it("folds a wrapping negation into the polarity, through any parentheses", () => {
    expect(cases(`!(xRenderer === ID); !((gate.xRenderer !== ID)); !!(xRenderer === ID);`)).toEqual(["xRenderer != ID", "gate.xRenderer == ID", "xRenderer == ID"]);
    expect(cases(`!xRenderer.startsWith(P); !LIST.includes(xRenderer); !xRenderer.endsWith(":${MADE_UP_KIND}");`)).toEqual([
      "!xRenderer.startsWith(P)",
      "!xRenderer in LIST",
      `!xRenderer.endsWith(":${MADE_UP_KIND}")`,
    ]);
  });

  it("refuses a position argument added to an existing startsWith or literal endsWith", () => {
    reset();
    const text = original(SUBMIT);
    expect(text).toContain("xRenderer.startsWith(`${GROUPED_SETUP_FORM_RENDERER_ID}:`)");
    expect(text).toContain('xRenderer.endsWith(":setup-form")');
    write(
      SUBMIT,
      text
        .replace("xRenderer.startsWith(`${GROUPED_SETUP_FORM_RENDERER_ID}:`)", "xRenderer.startsWith(`${GROUPED_SETUP_FORM_RENDERER_ID}:`, 1)")
        .replace('xRenderer.endsWith(":setup-form")', 'xRenderer.endsWith(":setup-form", 20)'),
    );
    expect(gate.checkStepKindGrowth(repo, base)).toEqual([
      `id-case :: ${SUBMIT} :: xRenderer.startsWith(\`\${GROUPED_SETUP_FORM_RENDERER_ID}:\`, 1)`,
      `suffix-case :: ${SUBMIT} :: :setup-form, 20`,
    ]);
  });

  it("an added position argument changes the item of every call form", () => {
    for (const [plain, positioned] of [
      ["xRenderer.startsWith(P);", "xRenderer.startsWith(P, 1);"],
      ["xRenderer.includes(P);", "xRenderer.includes(P, 1);"],
      ["xRenderer.endsWith(P);", "xRenderer.endsWith(P, 9);"],
      ["!xRenderer.endsWith(\":x\");", "!xRenderer.endsWith(\":x\", 9);"],
      ["LIST.includes(xRenderer);", "LIST.includes(xRenderer, 1);"],
      ["[A].includes(xRenderer);", "[A].includes(xRenderer, 1);"],
    ]) {
      expect(cases(positioned), positioned).toHaveLength(1);
      expect(cases(positioned), positioned).not.toEqual(cases(plain));
    }
  });

  it("names the renderer id as written, so comparing another holder's id is a new item", () => {
    expect(cases("gate.xRenderer === ID;")).not.toEqual(cases("next.xRenderer === ID;"));
    expect(cases("switch (gate.xRenderer) { case A: }")).not.toEqual(cases("switch (next.xRenderer) { case A: }"));
    expect(cases("gate.xRenderer.startsWith(P);")).not.toEqual(cases("next.xRenderer.startsWith(P);"));
    expect(cases("LIST.includes(gate.xRenderer);")).not.toEqual(cases("LIST.includes(next.xRenderer);"));
  });

  it("reads a wrapped string literal passed to endsWith as a suffix case", () => {
    reset();
    const text = original(SUBMIT);
    write(SUBMIT, `${text}\nexport const madeUp = (xRenderer: string) => xRenderer.endsWith((":${MADE_UP_KIND}" satisfies string) as string);\n`);
    expect(gate.checkStepKindGrowth(repo, base)).toEqual([`suffix-case :: ${SUBMIT} :: :${MADE_UP_KIND}`]);
  });

  it("a comment inside an existing special case is no new item", () => {
    reset();
    edit(SUBMIT, "xRenderer.startsWith(`${GROUPED_SETUP_FORM_RENDERER_ID}:`)", "xRenderer.startsWith(`${GROUPED_SETUP_FORM_RENDERER_ID /* the base id */}:`)");
    expect(gate.checkStepKindGrowth(repo, base)).toEqual([]);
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
