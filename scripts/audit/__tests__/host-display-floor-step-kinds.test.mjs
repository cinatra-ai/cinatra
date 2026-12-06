// host-display-floor-gate, step kinds against the base (cinatra#5298).
//
// Core gains no new step kind: no new key in the kind table, no new kind the
// manifest validator admits, no new renderer-id special case read from a
// string literal passed to `.endsWith(`. No list is stored; the gate reads the
// same items at the head and at the base commit. The fixture is a temporary git
// repository holding copies of the product's own three kinds of module, so the
// base is read with `git show <base>:<file>` exactly as in CI.
//
// Third stage (cinatra#5335): the renderer-id special cases in the other forms.
// A comparison with a string literal is keyed by the literal; any other
// comparison on the renderer id is only counted, so a count that grows is
// refused and a rename inside an existing comparison is not.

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
const [TABLE, VALIDATOR, SUBMIT, MID_RUN] = FILES;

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

  it("refuses a new renderer-id equality with a string literal", () => {
    reset();
    edit(SUBMIT, "    xRenderer === GROUPED_SETUP_FORM_RENDERER_ID ||", `    xRenderer === ":${MADE_UP_KIND}" ||\n    xRenderer === GROUPED_SETUP_FORM_RENDERER_ID ||`);
    expect(gate.checkStepKindGrowth(repo, base)).toEqual([`id-case :: ${SUBMIT} :: == ":${MADE_UP_KIND}"`]);
  });

  it("refuses a new renderer-id case in a switch and in a literal list", () => {
    reset();
    const text = original(SUBMIT);
    write(
      SUBMIT,
      `${text}\nexport const a = (xRenderer: string) => { switch (xRenderer) { case ":${MADE_UP_KIND}": return 1; } return 0; };\n` +
        `export const b = (s: { xRenderer: string }) => [":${MADE_UP_KIND}-list"].includes(s.xRenderer);\n`,
    );
    expect(gate.checkStepKindGrowth(repo, base)).toEqual([
      `id-case :: ${SUBMIT} :: in ":${MADE_UP_KIND}-list"`,
      `id-case :: ${SUBMIT} :: switch ":${MADE_UP_KIND}"`,
    ]);
  });

  it("refuses a new renderer-id comparison without a literal: the count grows", () => {
    reset();
    const text = original(SUBMIT);
    write(
      SUBMIT,
      `${text}\nexport const c = (xRenderer: string, gate: { xRenderer: string }) => xRenderer === gate.xRenderer;\n` +
        `export const d = (xRenderer: string, gate: { xRenderer: string }) => xRenderer.startsWith(gate.xRenderer);\n`,
    );
    expect(gate.checkStepKindGrowth(repo, base)).toEqual([
      `id-count :: ${SUBMIT} :: == #2`,
      `id-count :: ${SUBMIT} :: startsWith #2`,
    ]);
  });

  it("a renamed variable inside an existing renderer-id comparison passes", () => {
    reset();
    edit(MID_RUN, ".some((e) => e.midRunHitl === true && e.id === xRenderer);", ".some((entry) => entry.midRunHitl === true && entry.id === xRenderer);");
    expect(gate.checkStepKindGrowth(repo, base)).toEqual([]);
  });

  it("does not see a second argument added to an existing renderer-id call (a stated limit)", () => {
    reset();
    edit(SUBMIT, "xRenderer.startsWith(`${GROUPED_SETUP_FORM_RENDERER_ID}:`)", "xRenderer.startsWith(`${GROUPED_SETUP_FORM_RENDERER_ID}:`, 1)");
    expect(gate.checkStepKindGrowth(repo, base)).toEqual([]);
  });

  it("a removed renderer-id comparison passes: the count may fall", () => {
    reset();
    edit(MID_RUN, ".some((e) => e.midRunHitl === true && e.id === xRenderer);", ".some((e) => e.midRunHitl === true);");
    expect(gate.checkStepKindGrowth(repo, base)).toEqual([]);
  });

  it("reads the renderer-id comparisons of the product, literal endsWith calls included, the same at head and base", () => {
    reset();
    // The two modules of this test only; another module of SUFFIX_CASE_MODULES is absent here.
    const items = [...gate.stepKindItems((rel) => (FILES.includes(rel) ? original(rel) : null))].filter((x) => x.startsWith("id-"));
    expect(items).toEqual([
      `id-count :: ${SUBMIT} :: == #1`,
      `id-count :: ${SUBMIT} :: startsWith #1`,
      `id-case :: ${SUBMIT} :: endsWith ":setup-form"`,
      `id-case :: ${SUBMIT} :: !endsWith ":context-selector"`,
      `id-case :: ${SUBMIT} :: endsWith ":list-picker"`,
      `id-case :: ${SUBMIT} :: endsWith ":list-picker" #2`,
      `id-case :: ${SUBMIT} :: endsWith ":setup-form" #2`,
      `id-case :: ${SUBMIT} :: endsWith ":scrape-schema-review"`,
      `id-case :: ${SUBMIT} :: endsWith ":final-list-review"`,
      `id-case :: ${SUBMIT} :: !endsWith ":list-picker"`,
      `id-count :: ${MID_RUN} :: == #1`,
      `id-case :: ${MID_RUN} :: endsWith ":output"`,
      `id-case :: ${MID_RUN} :: endsWith "-output"`,
      `id-case :: ${MID_RUN} :: endsWith ":list-picker"`,
      `id-case :: ${MID_RUN} :: endsWith ":scrape-schema-review"`,
      `id-case :: ${MID_RUN} :: endsWith ":final-list-review"`,
      `id-case :: ${MID_RUN} :: endsWith ":setup-form"`,
    ]);
    const baseItems = gate.stepKindItems((rel) => (FILES.includes(rel) ? git("show", `${base}:${rel}`) : null));
    expect([...baseItems].filter((x) => x.startsWith("id-"))).toEqual(items);
    expect(gate.checkStepKindGrowth(repo, base)).toEqual([]);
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

// A literal endsWith on the renderer id is read with its form, not only as a
// suffix: a negated call and a repeat of a literal that is already there are
// new items. The fixture repository holds made-up gate modules.
describe("a literal endsWith on the renderer id is read with its form (cinatra#5335)", () => {
  const SUFFIX = `:${MADE_UP_KIND}`;
  const one = `export const f = (xRenderer: string) => xRenderer.endsWith("${SUFFIX}");\n`;
  const twice = `${one}export const g = (xRenderer: string) => xRenderer.endsWith("${SUFFIX}");\n`;
  let fx;
  let baseOne;
  let baseTwice;
  const fxGit = (...args) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.org", ...args], {
      cwd: fx,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const fxWrite = (rel, text) => {
    mkdirSync(dirname(join(fx, rel)), { recursive: true });
    writeFileSync(join(fx, rel), text);
  };
  const commit = (submitText) => {
    fxWrite(SUBMIT, submitText);
    fxGit("add", "-A");
    fxGit("commit", "-q", "-m", "base");
    return fxGit("rev-parse", "HEAD");
  };

  beforeAll(() => {
    fx = mkdtempSync(join(tmpdir(), "step-kinds-suffix-"));
    fxGit("init", "-q");
    fxWrite(TABLE, original(TABLE));
    fxWrite(VALIDATOR, original(VALIDATOR));
    fxWrite(MID_RUN, "export const none = 0;\n");
    baseOne = commit(one);
    baseTwice = commit(twice);
  });

  afterAll(() => {
    if (fx) rmSync(fx, { recursive: true, force: true });
  });

  it("refuses a negated call with a suffix the module already holds", () => {
    fxWrite(SUBMIT, `${one}export const h = (xRenderer: string) => !xRenderer.endsWith("${SUFFIX}");\n`);
    expect(gate.checkStepKindGrowth(fx, baseOne)).toEqual([`id-case :: ${SUBMIT} :: !endsWith "${SUFFIX}"`]);
  });

  it("refuses a second call with a suffix the module already holds", () => {
    fxWrite(SUBMIT, twice);
    expect(gate.checkStepKindGrowth(fx, baseOne)).toEqual([`id-case :: ${SUBMIT} :: endsWith "${SUFFIX}" #2`]);
  });

  it("accepts one of two such calls removed", () => {
    const baseItems = gate.stepKindItems((rel) => {
      try {
        return fxGit("show", `${baseTwice}:${rel}`);
      } catch {
        return null; // a module the fixture does not hold is absent at the base
      }
    });
    expect(baseItems.has(`id-case :: ${SUBMIT} :: endsWith "${SUFFIX}" #2`)).toBe(true);
    expect(baseItems.has(`suffix-case :: ${SUBMIT} :: ${SUFFIX}`)).toBe(true);
    fxWrite(SUBMIT, one);
    expect(gate.checkStepKindGrowth(fx, baseTwice)).toEqual([]);
  });
});

// One rule for every form and position: each compared operand that is not the id and
// is a string literal is an item keyed by the form and that literal. Each cell of the
// table below holds a comparison with one literal; changing that literal is refused.
describe("every form and position of a renderer-id comparison is keyed by its literal (cinatra#5335)", () => {
  const OLD = `:${MADE_UP_KIND}-a`;
  const NEW = `:${MADE_UP_KIND}-b`;
  const S = "(xRenderer: string, s: { xRenderer: string }, k: number)";
  // [cell, module text for a literal, the items the new literal adds]
  const CELLS = [
    ["equality, id left", (l) => `xRenderer === "${l}"`, (l) => [`== "${l}"`]],
    ["equality, id right", (l) => `"${l}" === s.xRenderer`, (l) => [`== "${l}"`]],
    ["inequality, id right", (l) => `"${l}" !== xRenderer`, (l) => [`!= "${l}"`]],
    ["switch on the id, case label", (l) => `(() => { switch (xRenderer) { case "${l}": return 1; } return 0; })()`, (l) => [`switch "${l}"`]],
    ["id as case label, switch value", (l) => `(() => { switch ("${l}") { case xRenderer: return 1; } return 0; })()`, (l) => [`case "${l}"`]],
    ["includes, id as receiver", (l) => `xRenderer.includes("${l}")`, (l) => [`includes "${l}"`]],
    ["includes, id as argument of a string", (l) => `"${l},:other".includes(xRenderer)`, (l) => [`includes(id) "${l},:other"`]],
    ["includes, id as argument of an array", (l) => `["${l}"].includes(xRenderer)`, (l) => [`in "${l}"`]],
    ["startsWith, id as receiver", (l) => `s.xRenderer.startsWith(\`${l}\`)`, (l) => [`startsWith "${l}"`]],
    ["startsWith, id as argument", (l) => `"${l}:rest".startsWith(xRenderer)`, (l) => [`startsWith(id) "${l}:rest"`]],
    ["endsWith, id as receiver", (l) => `!xRenderer.endsWith("${l}")`, (l) => [`!endsWith "${l}"`]],
    ["endsWith, id as argument", (l) => `"rest${l}".endsWith(xRenderer)`, (l) => [`endsWith(id) "rest${l}"`]],
  ];
  let fx;
  const fxGit = (...args) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.org", ...args], {
      cwd: fx,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const fxWrite = (rel, text) => {
    mkdirSync(dirname(join(fx, rel)), { recursive: true });
    writeFileSync(join(fx, rel), text);
  };
  const moduleOf = (expr) => `export const f = ${S} => ${expr};\n`;
  const grownAfter = (baseText, headText) => {
    fxWrite(SUBMIT, baseText);
    fxGit("add", "-A");
    fxGit("commit", "-q", "--allow-empty", "-m", "base");
    const sha = fxGit("rev-parse", "HEAD");
    fxWrite(SUBMIT, headText);
    return gate.checkStepKindGrowth(fx, sha);
  };

  beforeAll(() => {
    fx = mkdtempSync(join(tmpdir(), "step-kinds-cells-"));
    fxGit("init", "-q");
    fxWrite(TABLE, original(TABLE));
    fxWrite(VALIDATOR, original(VALIDATOR));
    fxWrite(MID_RUN, "export const none = 0;\n");
  });

  afterAll(() => {
    if (fx) rmSync(fx, { recursive: true, force: true });
  });

  it.each(CELLS)("refuses a changed literal: %s", (_cell, expr, added) => {
    const grown = grownAfter(moduleOf(expr(OLD)), moduleOf(expr(NEW)));
    const ids = grown.filter((x) => x.startsWith("id-"));
    expect(ids).toEqual(added(NEW).map((x) => `id-case :: ${SUBMIT} :: ${x}`));
    expect(grownAfter(moduleOf(expr(OLD)), moduleOf(expr(OLD)))).toEqual([]);
  });

  it("counts a comparison with the id as argument of a receiver that is not a literal", () => {
    const base = "export const f = (xRenderer: string, prefix: string) => prefix.startsWith(xRenderer);\n";
    const head = `${base}export const g = (xRenderer: string, prefix: string) => prefix.startsWith(xRenderer);\n`;
    expect(grownAfter(base, head)).toEqual([`id-count :: ${SUBMIT} :: startsWith(id) #2`]);
  });
});

// Host renderers registered outside the kind table: each call
// `fieldRendererRegistry.register({ id, ... })` in a code file of the product. A
// literal id is an item keyed by that id; any other id is only counted per file.
describe("a host renderer registered outside the kind table is refused (cinatra#5335)", () => {
  const HOST = "packages/agents/src/example-org-made-up-host.ts";
  const GENERATED = "src/lib/generated/example-org-made-up-renderers.ts";
  const HEAD = `import { fieldRendererRegistry } from "./field-renderer-registry";\nconst Floor = () => null;\n`;
  const call = (id) => `fieldRendererRegistry.register({ id: ${id}, priority: 1, condition: () => false, renderer: Floor });\n`;
  let fx;
  const fxGit = (...args) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.org", ...args], {
      cwd: fx,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const fxWrite = (rel, text) => {
    mkdirSync(dirname(join(fx, rel)), { recursive: true });
    writeFileSync(join(fx, rel), text);
  };
  const commitHost = (text) => {
    fxWrite(HOST, text);
    fxGit("add", "-A");
    fxGit("commit", "-q", "--allow-empty", "-m", "base");
    return fxGit("rev-parse", "HEAD");
  };
  const showAt = (sha) => (r) => {
    try {
      return fxGit("show", `${sha}:${r}`);
    } catch {
      return null; // absent at that commit
    }
  };
  const itemsAt = (sha, rel) =>
    [...gate.stepKindItems(showAt(sha), { registryFiles: [rel] })].filter((x) => x.startsWith("host-"));

  beforeAll(() => {
    fx = mkdtempSync(join(tmpdir(), "step-kinds-hosts-"));
    fxGit("init", "-q");
    fxWrite(TABLE, original(TABLE));
    fxWrite(VALIDATOR, original(VALIDATOR));
  });

  afterAll(() => {
    if (fx) rmSync(fx, { recursive: true, force: true });
  });

  it("refuses a registration with a literal id added outside the table", () => {
    const base = commitHost(HEAD);
    fxWrite(HOST, `${HEAD}${call(`"@example-org/made-up:${MADE_UP_KIND}"`)}`);
    expect(gate.checkStepKindGrowth(fx, base)).toEqual([`host-renderer :: ${HOST} :: "@example-org/made-up:${MADE_UP_KIND}"`]);
  });

  it("refuses a registration with a literal id in a generated source", () => {
    const base = commitHost(HEAD);
    fxWrite(GENERATED, `import { fieldRendererRegistry } from "@cinatra-ai/agents";\nconst Floor = () => null;\n${call(`"${MADE_UP_KIND}"`)}`);
    try {
      expect(gate.checkStepKindGrowth(fx, base)).toEqual([`host-renderer :: ${GENERATED} :: "${MADE_UP_KIND}"`]);
    } finally {
      rmSync(join(fx, "src"), { recursive: true, force: true });
    }
  });

  it("refuses a registration whose id is not a literal: the count grows", () => {
    const base = commitHost(`${HEAD}const madeUpId = "${MADE_UP_KIND}";\n${call("madeUpId")}`);
    fxWrite(HOST, `${HEAD}const madeUpId = "${MADE_UP_KIND}";\n${call("madeUpId")}${call("`${madeUpId}-2`")}`);
    expect(gate.checkStepKindGrowth(fx, base)).toEqual([`host-renderer-count :: ${HOST} #2`]);
  });

  it("does not refuse a renamed local variable inside a registration", () => {
    const base = commitHost(`${HEAD}const madeUpId = "${MADE_UP_KIND}";\n${call("madeUpId")}`);
    expect(itemsAt(base, HOST)).toEqual([`host-renderer-count :: ${HOST} #1`]);
    fxWrite(HOST, `${HEAD}const renamedId = "${MADE_UP_KIND}";\n${call("renamedId")}`);
    expect(gate.checkStepKindGrowth(fx, base)).toEqual([]);
  });

  it("accepts a removed registration", () => {
    const base = commitHost(`${HEAD}${call(`"${MADE_UP_KIND}"`)}${call("Symbol.name")}`);
    expect(itemsAt(base, HOST)).toEqual([`host-renderer :: ${HOST} :: "${MADE_UP_KIND}"`, `host-renderer-count :: ${HOST} #1`]);
    fxWrite(HOST, HEAD);
    expect(gate.checkStepKindGrowth(fx, base)).toEqual([]);
  });

  it("reads the product's own registrations as counts, the same at head and base", () => {
    commitHost(HEAD);
    const head = [...gate.stepKindItems((rel) => original(rel), { registryFiles: [TABLE] })].filter((x) => x.startsWith("host-"));
    expect(head).toEqual([1, 2, 3, 4, 5, 6].map((n) => `host-renderer-count :: ${TABLE} #${n}`));
    expect(itemsAt(fxGit("rev-parse", "HEAD"), TABLE)).toEqual(head);
  });
});
