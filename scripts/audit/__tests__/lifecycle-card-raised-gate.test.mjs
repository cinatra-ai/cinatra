// lifecycle-card-raised-gate (cinatra#5941): every card of core's closed set is
// raised by core on the road core declares for it (`LIFECYCLE_CARD_ROAD`), the
// named test of `PROOFS` proves it, and an author's declaration that touches a
// card has a named test of its refusal. The test of record: the check over this
// checkout, made-up inputs for each failure, and the read road held true
// against the product by the type checker.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import ts from "typescript";
import { afterAll, describe, expect, it } from "vitest";
import * as gate from "../lifecycle-card-raised-gate.mjs";
import { makeResolver, readCompilerOptions } from "../host-display-floor-gate.mjs";

const KINDS = `
export const LIFECYCLE_CARD_KINDS = ["made_up_review", "made_up_audit", "made_up_publish"] as const;
export const LIFECYCLE_MOMENT_CARD_KIND = {
  review: "made_up_review",
  audit: "made_up_audit",
} as const satisfies Record<string, string>;
export const LIFECYCLE_CARD_ROAD = {
  made_up_review: "moment",
  made_up_audit: "read",
  made_up_publish: "read",
} as const satisfies Record<string, "moment" | "read">;
`;
const COMPILER = "const read = gate.metadata?.cinatra?.madeUpReview;";

const REVIEW_TEST = "packages/made-up/src/__tests__/review.test.ts";
const AUDIT_TEST = "src/__tests__/audit.test.tsx";
const PUBLISH_TEST = "packages/made-up/src/__tests__/publish.test.ts";
const MISUSE_TEST = "packages/made-up/src/__tests__/misuse.test.ts";
const LOADER_TEST = "docker/wayflow/tests/test_made_up.py";

const FILES = {
  [REVIEW_TEST]: 'it("states the review moment", () => { expect(kind).toBe("made_up_review"); });\n',
  [AUDIT_TEST]: 'describe("x", () => { it("draws the audit card", () => { expect(k).toBe("made_up_audit"); }); });\n',
  [PUBLISH_TEST]: 'test("parks the publish decision", () => { expect(k).toBe("made_up_publish"); });\n',
  [MISUSE_TEST]: 'it("refuses the misuse", () => {});\n',
  [LOADER_TEST]: "def test_injects_the_context() -> None:\n    pass\n",
};

function proofs() {
  return {
    kinds: {
      made_up_review: {
        road: "moment",
        author: "madeUpReview",
        raised: [{ file: REVIEW_TEST, test: "states the review moment" }],
        misuse: [{ file: MISUSE_TEST, test: "refuses the misuse" }],
      },
      made_up_audit: { road: "read", author: "none", raised: [{ file: AUDIT_TEST, test: "draws the audit card" }], misuse: [] },
      made_up_publish: { road: "read", author: "none", raised: [{ file: PUBLISH_TEST, test: "parks the publish decision" }], misuse: [] },
    },
    steps: { context: { raised: [{ file: LOADER_TEST, test: "test_injects_the_context" }], misuse: [] } },
  };
}

function inputs({ kindsText = KINDS, table = proofs(), files = FILES } = {}) {
  return {
    kindsText,
    compilerText: COMPILER,
    proofs: table,
    readFile: (rel) => (Object.prototype.hasOwnProperty.call(files, rel) ? files[rel] : null),
  };
}

// ---------------------------------------------------------------------------
// Who refers to a module's export, by the type checker's symbol resolution: any
// import form (named, renamed, namespace, dynamic, re-exported) and any use (a
// call, a value handed on), the module's own other functions included (its
// declaration and its export are not uses). The files are those the project's
// own tsconfig gives the program (its includes and extensions), less test
// files and declaration files.
// ---------------------------------------------------------------------------
const TEST_FILE = /(^|\/)(__tests__|__fixtures__|__mocks__)\/|\.(test|spec)\.[^/]+$/;

function programFiles(root) {
  const path = join(root, "tsconfig.json");
  const read = ts.readConfigFile(path, ts.sys.readFile);
  if (read.error) throw new Error(`tsconfig.json cannot be read at ${root}`);
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, root, undefined, path);
  return parsed.fileNames
    .map((abs) => relative(root, abs).split(sep).join("/"))
    .filter((rel) => !rel.endsWith(".d.ts") && !TEST_FILE.test(rel));
}

function referencesOf({ root, targetRel, exportName, files = programFiles(root) }) {
  const options = readCompilerOptions(root);
  const resolve = makeResolver(root, options);
  const imports = new Map();
  const texts = new Map();
  for (const rel of files) {
    const text = readFileSync(join(root, rel), "utf8");
    texts.set(rel, text);
    const out = new Set();
    for (const f of ts.preProcessFile(text, true, true).importedFiles) {
      const to = resolve(rel, f.fileName);
      if (to) out.add(to);
    }
    imports.set(rel, out);
  }
  const reaches = new Set([targetRel]);
  const users = new Set([targetRel]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [rel, out] of imports) {
      if (reaches.has(rel) || ![...out].some((to) => reaches.has(to))) continue;
      users.add(rel);
      if (/\bexport\s*(\*|\{)/.test(texts.get(rel))) {
        reaches.add(rel);
        grew = true;
      }
    }
  }
  const roots = [...new Set([...reaches, ...users])].map((rel) => join(root, rel));
  const program = ts.createProgram(roots, { ...options, noResolve: true, types: [] });
  const checker = program.getTypeChecker();
  const targetFile = program.getSourceFile(join(root, targetRel));
  const moduleSymbol = targetFile && checker.getSymbolAtLocation(targetFile);
  const target = moduleSymbol && checker.getExportsOfModule(moduleSymbol).find((s) => s.name === exportName);
  if (!target) throw new Error(`${targetRel} exports no ${exportName}`);
  const final = (s) => (s && s.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(s) : s);
  const wanted = final(target);
  const ownNames = new Set((wanted.declarations ?? []).map((d) => d.name).filter(Boolean));
  const found = [];
  for (const rel of users) {
    const sf = program.getSourceFile(join(root, rel));
    if (!sf) continue;
    const visit = (node) => {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isExportAssignment(node)) return;
      if (ts.isIdentifier(node) && !ownNames.has(node) && final(checker.getSymbolAtLocation(node)) === wanted) {
        found.push(`${rel}:${sf.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return [...new Set(found)].sort();
}

const COORDINATOR = "packages/agents/src/lifecycle-coordinator.ts";
// The coordinator entry that states each moment whose kind core declares as
// raised by a read. A kind declared `read` that has a moment must have a row.
const READ_ROAD_MOMENT_ENTRIES = { audit: "onReviewedWorkChanged" };

describe("lifecycle-card-raised-gate over this checkout", () => {
  // red-first-expect: lifecycle-card-raised-gate.mjs
  it("passes with nothing recorded, and reports each kind's declared road", () => {
    const { failures, roads } = gate.evaluate(gate.readRepo());
    expect(failures).toEqual([]);
    expect(roads.artifact_review_gate.road).toBe("moment");
    expect(roads.recommendation_hold.road).toBe("moment");
    expect(roads.trigger_schedule_proposal.road).toBe("moment");
    expect(roads.agent_hitl_screen.road).toBe("moment");
    expect(roads.publish_decision).toEqual({ road: "read", moment: null });
    expect(roads.verification_summary).toEqual({ road: "read", moment: "audit" });
  });

  // red-first-expect: lifecycle-card-raised-gate.mjs
  it("reads the closed set, the road table, the proofs table and the named test files, and nothing of how the coordinator is written", () => {
    expect(Object.keys(gate.readRepo()).sort()).toEqual(["compilerText", "kindsText", "proofs", "readFile"]);
  });
});

describe("a declared read road holds against the product (the audit limit)", () => {
  const root = String(gate.REPO_ROOT);
  const files = programFiles(root);
  const { kinds, momentOfKind, roadOfKind } = gate.readDeclarations(readFileSync(join(root, gate.KINDS_MODULE), "utf8"));

  // red-first-expect: lifecycle-card-raised-gate.mjs
  it("takes the production files from the project's tsconfig, the coordinator included, no test file", () => {
    expect(files).toContain(COORDINATOR);
    expect(files).toContain("packages/agents/src/execution.ts");
    expect(files.some((rel) => TEST_FILE.test(rel))).toBe(false);
  });

  // red-first-expect: lifecycle-card-raised-gate.mjs
  it("finds the production references of entries the run is known to call (the finder reads the real program)", () => {
    expect(referencesOf({ root, files, targetRel: COORDINATOR, exportName: "onRunStoppedAtReviewGate" })).not.toEqual([]);
    expect(referencesOf({ root, files, targetRel: COORDINATOR, exportName: "onAgentHitl" })).not.toEqual([]);
    expect(referencesOf({ root, files, targetRel: COORDINATOR, exportName: "launchAgentRun" })).not.toEqual([]);
  }, 300_000);

  // red-first-expect: lifecycle-card-raised-gate.mjs
  it("a kind declared raised by a read whose moment exists: no production code refers to the entry that states it", () => {
    const readWithMoment = kinds.filter((k) => roadOfKind.get(k) === "read" && momentOfKind.has(k));
    expect(readWithMoment).toEqual(["verification_summary"]);
    for (const kind of readWithMoment) {
      const moment = momentOfKind.get(kind);
      expect(Object.keys(READ_ROAD_MOMENT_ENTRIES)).toContain(moment);
      // If this fails, production code now states the moment: declare the kind's
      // road `moment` in LIFECYCLE_CARD_ROAD and name the test that proves it.
      expect(referencesOf({ root, files, targetRel: COORDINATOR, exportName: READ_ROAD_MOMENT_ENTRIES[moment] })).toEqual([]);
    }
  }, 300_000);
});

describe("the finder reads every import form and use, never a written shape", () => {
  const dir = mkdtempSync(join(tmpdir(), "lifecycle-raised-5941-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const write = (rel, text) => {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  };
  write(
    "tsconfig.json",
    JSON.stringify({
      compilerOptions: { target: "es2022", module: "esnext", moduleResolution: "bundler", strict: true },
      include: ["**/*.ts", "**/*.mts"],
      exclude: ["node_modules"],
    }),
  );
  // The coordinator's helper and entry are arrow functions, and another
  // function of the same module calls the entry.
  write(
    "packages/made-up/src/coord.ts",
    [
      "async function stateMoment(input: { moment: string }) { return input; }",
      'const inner = async () => stateMoment({ moment: "audit" });',
      "export const onAudit = async () => inner();",
      'export const onReview = async () => stateMoment({ moment: "review" });',
      "export async function reviewThenAudit() { await onReview(); await onAudit(); }",
      "",
    ].join("\n"),
  );
  write("packages/made-up/src/index.ts", 'export { onAudit as auditNow } from "./coord";\n');
  write("src/namespace-call.ts", 'import * as lifecycle from "../packages/made-up/src/coord";\nexport async function land() { await lifecycle.onAudit(); }\n');
  write("src/reexport-call.ts", 'import { auditNow } from "../packages/made-up/src/index";\nexport const land = async () => auditNow();\n');
  write("src/handed-on.ts", 'import { onAudit } from "../packages/made-up/src/coord";\nexport const later = [onAudit];\n');
  write("src/module-caller.mts", 'import { onAudit } from "../packages/made-up/src/coord";\nexport async function fromMts() { await onAudit(); }\n');
  write(
    "src/returns-moment.ts",
    'import { onReview } from "../packages/made-up/src/coord";\nexport function answer() { return Promise.resolve({ moment: "audit" }); }\nexport async function review() { await onReview(); }\n',
  );
  write("src/__tests__/caller.test.ts", 'import { onAudit } from "../../packages/made-up/src/coord";\nonAudit();\n');
  const target = "packages/made-up/src/coord.ts";

  // red-first-expect: lifecycle-card-raised-gate.mjs
  it("takes its files from the tsconfig: the .mts source counts, a test file does not", () => {
    const files = programFiles(dir);
    expect(files).toContain("src/module-caller.mts");
    expect(files).not.toContain("src/__tests__/caller.test.ts");
  });

  // red-first-expect: lifecycle-card-raised-gate.mjs
  it("finds an in-module call, a namespace-import call, a renamed re-export's call, a .mts call and a reference handed on; never a returned object with a moment, a declaration or a test", () => {
    expect(referencesOf({ root: dir, targetRel: target, exportName: "onAudit" })).toEqual([
      "packages/made-up/src/coord.ts:5",
      "src/handed-on.ts:2",
      "src/module-caller.mts:2",
      "src/namespace-call.ts:2",
      "src/reexport-call.ts:2",
    ]);
  });

  // red-first-expect: lifecycle-card-raised-gate.mjs
  it("an entry written as an arrow function is found like a declaration", () => {
    expect(referencesOf({ root: dir, targetRel: target, exportName: "onReview" })).toEqual([
      "packages/made-up/src/coord.ts:5",
      "src/returns-moment.ts:3",
    ]);
  });

  // red-first-expect: lifecycle-card-raised-gate.mjs
  it("none of these forms changes the check's verdict: the check reads the declared road and the proofs table only", () => {
    const withCoordinator = { ...inputs(), coordinatorText: readFileSync(join(dir, target), "utf8") };
    expect(gate.evaluate(withCoordinator)).toEqual(gate.evaluate(inputs()));
    expect(gate.evaluate(inputs()).failures).toEqual([]);
  });
});

describe("lifecycle-card-raised-gate over made-up inputs", () => {
  // red-first-expect: lifecycle-card-raised-gate.mjs
  it("passes when every kind's named proofs exist with exactly those test names", () => {
    const { failures, roads } = gate.evaluate(inputs());
    expect(failures).toEqual([]);
    expect(roads.made_up_review.road).toBe("moment");
    expect(roads.made_up_audit).toEqual({ road: "read", moment: "audit" });
    expect(roads.made_up_publish).toEqual({ road: "read", moment: null });
  });

  // red-first-expect: lifecycle-card-raised-gate.mjs
  it("fails a kind the road table does not rule, a road that is no road, a moment road with no moment, and a kind with no proofs row", () => {
    const kindsText = KINDS.replace('"made_up_publish"]', '"made_up_publish", "made_up_seventh"]')
      .replace('made_up_publish: "read",', 'made_up_publish: "moment",')
      .replace('made_up_audit: "read",', 'made_up_audit: "maybe",');
    expect(gate.evaluate(inputs({ kindsText })).failures).toEqual([
      'made_up_audit: LIFECYCLE_CARD_ROAD declares the road "maybe"; a road is `moment` or `read`',
      "made_up_publish: declared raised by a moment, but LIFECYCLE_MOMENT_CARD_KIND gives it none",
      "made_up_seventh: LIFECYCLE_CARD_ROAD declares no road for it",
      "made_up_audit: PROOFS proves the road read, but LIFECYCLE_CARD_ROAD declares maybe",
      "made_up_publish: PROOFS proves the road read, but LIFECYCLE_CARD_ROAD declares moment",
      "made_up_seventh: PROOFS names no test that it is raised",
    ]);
  });

  // red-first-expect: lifecycle-card-raised-gate.mjs
  it("fails rows for kinds outside the set", () => {
    const kindsText = KINDS.replace('made_up_publish: "read",', 'made_up_publish: "read",\n  made_up_gone: "read",');
    const table = proofs();
    table.kinds.made_up_other = { road: "read", author: "none", raised: [], misuse: [] };
    expect(gate.evaluate(inputs({ kindsText, table })).failures).toEqual([
      'LIFECYCLE_CARD_ROAD names "made_up_gone", which is no kind of LIFECYCLE_CARD_KINDS',
      'PROOFS names "made_up_other", which is no kind of LIFECYCLE_CARD_KINDS',
    ]);
  });

  // red-first-expect: lifecycle-card-raised-gate.mjs
  it("fails when the declared road changes and the proofs still prove the old road", () => {
    const kindsText = KINDS.replace('made_up_audit: "read",', 'made_up_audit: "moment",');
    expect(gate.evaluate(inputs({ kindsText })).failures).toEqual(["made_up_audit: PROOFS proves the road read, but LIFECYCLE_CARD_ROAD declares moment"]);
  });

  // red-first-expect: lifecycle-card-raised-gate.mjs
  it("fails a proof file that is gone, a test name only a comment holds, and a file that does not name the kind", () => {
    const files = {
      ...FILES,
      [AUDIT_TEST]: undefined,
      [REVIEW_TEST]: '// it("states the review moment")\nit("states another thing", () => { expect(kind).toBe("made_up_review"); });\n',
      [PUBLISH_TEST]: 'test("parks the publish decision", () => {});\n',
    };
    delete files[AUDIT_TEST];
    expect(gate.evaluate(inputs({ files })).failures).toEqual([
      `made_up_review: ${REVIEW_TEST} holds no test named "states the review moment"`,
      `made_up_audit: the raising proof ${AUDIT_TEST} does not exist`,
      `made_up_publish: the raising proof ${PUBLISH_TEST} does not name the kind`,
    ]);
  });

  // red-first-expect: lifecycle-card-raised-gate.mjs
  it("a row may name the coordinator entry its file names in place of the kind", () => {
    const table = proofs();
    table.kinds.made_up_publish.raised = [{ file: MISUSE_TEST, test: "refuses the misuse", names: "it" }];
    expect(gate.evaluate(inputs({ table })).failures).toEqual([]);
    table.kinds.made_up_publish.raised = [{ file: MISUSE_TEST, test: "refuses the misuse", names: "notNamedAnywhere" }];
    expect(gate.evaluate(inputs({ table })).failures).toEqual([
      `made_up_publish: the raising proof ${MISUSE_TEST} does not name notNamedAnywhere`,
    ]);
  });

  // red-first-expect: lifecycle-card-raised-gate.mjs
  it("fails an author key with no misuse proof, and an author key the compiler does not read", () => {
    const table = proofs();
    table.kinds.made_up_review.misuse = [];
    table.kinds.made_up_publish.author = "notAKeyAnywhere";
    table.kinds.made_up_publish.misuse = [{ file: MISUSE_TEST, test: "refuses the misuse" }];
    expect(gate.evaluate(inputs({ table })).failures).toEqual([
      'made_up_review: a flow author can write "madeUpReview", and PROOFS names no test that its misuse is refused',
      `made_up_publish: the author declaration "notAKeyAnywhere" is not one ${gate.COMPILER_MODULE} reads`,
    ]);
  });

  // red-first-expect: lifecycle-card-raised-gate.mjs
  it("fails a missing context step proof, and reads a Python test only by its def line", () => {
    const table = proofs();
    table.steps.context.raised = [];
    expect(gate.evaluate(inputs({ table })).failures).toEqual(["the context step: PROOFS names no test that it is raised"]);
    const files = { ...FILES, [LOADER_TEST]: "# def test_injects_the_context():\n" };
    expect(gate.evaluate(inputs({ files })).failures).toEqual([`the context step: ${LOADER_TEST} holds no test named "test_injects_the_context"`]);
  });

  // red-first-expect: lifecycle-card-raised-gate.mjs
  it("names core's own test files only, never an extension's", () => {
    const rels = [
      ...Object.values(gate.PROOFS.kinds).flatMap((row) => [...row.raised, ...row.misuse]),
      ...gate.PROOFS.steps.context.raised,
      ...gate.PROOFS.steps.context.misuse,
    ].map((p) => p.file);
    for (const rel of rels) expect(rel.startsWith("extensions/")).toBe(false);
  });
});
