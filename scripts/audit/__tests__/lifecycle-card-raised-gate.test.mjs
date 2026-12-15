// lifecycle-card-raised-gate (cinatra#5941): every card of core's closed set is
// raised by core on the road core declares for it (`LIFECYCLE_CARD_ROAD`), a
// test proves it, and an author's declaration that touches a card has a test of
// its refusal. The test of record: the check over this checkout, made-up inputs
// for each failure, and the read road held true against the product.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import ts from "typescript";
import { afterAll, describe, expect, it } from "vitest";
import * as gate from "../lifecycle-card-raised-gate.mjs";
import { makeResolver, readCompilerOptions } from "../host-display-floor-gate.mjs";

// The markers of the made-up tests are assembled, so this file carries none.
const RAISED = "lifecycle-card-" + "raised:";
const MISUSE = "lifecycle-card-" + "misuse:";
const STEP = "lifecycle-step-" + "raised: context";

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

function inputs({ kindsText = KINDS, tests } = {}) {
  return {
    kindsText,
    compilerText: COMPILER,
    tests: tests ?? [
      { rel: "packages/agents/src/__tests__/review.test.ts", text: `// ${RAISED} made_up_review by moment author madeUpReview\n// ${MISUSE} made_up_review\n"made_up_review";\n` },
      { rel: "src/__tests__/audit.test.tsx", text: `// ${RAISED} made_up_audit by read author none\n"made_up_audit";\n` },
      { rel: "packages/agents/src/__tests__/publish.test.ts", text: `// ${RAISED} made_up_publish by read author none\n"made_up_publish";\n` },
      { rel: "docker/wayflow/tests/test_context.py", text: `# ${STEP}\n` },
    ],
  };
}

// ---------------------------------------------------------------------------
// Who refers to a module's export in production code, by the type checker's
// symbol resolution: any import form (named, renamed, namespace, dynamic,
// re-exported) and any use (a call, a value handed on). The program holds the
// module, every file that imports it, and every file that imports a file that
// re-exports from it, followed to the end.
// ---------------------------------------------------------------------------
function referencesOf({ root, files, targetRel, exportName }) {
  const options = readCompilerOptions(root);
  const resolve = makeResolver(root, options);
  const texts = new Map(files.map((rel) => [rel, readFileSync(join(root, rel), "utf8")]));
  const imports = new Map();
  for (const [rel, text] of texts) {
    const out = new Set();
    for (const f of ts.preProcessFile(text, true, true).importedFiles) {
      const to = resolve(rel, f.fileName);
      if (to) out.add(to);
    }
    imports.set(rel, out);
  }
  const reaches = new Set([targetRel]);
  const users = new Set();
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
  const roots = [...new Set([targetRel, ...reaches, ...users])].map((rel) => join(root, rel));
  const program = ts.createProgram(roots, { ...options, noResolve: true, types: [] });
  const checker = program.getTypeChecker();
  const targetFile = program.getSourceFile(join(root, targetRel));
  const moduleSymbol = targetFile && checker.getSymbolAtLocation(targetFile);
  const target = moduleSymbol && checker.getExportsOfModule(moduleSymbol).find((s) => s.name === exportName);
  if (!target) throw new Error(`${targetRel} exports no ${exportName}`);
  const final = (s) => (s && s.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(s) : s);
  const wanted = final(target);
  const found = [];
  for (const rel of [...users, ...reaches].filter((r) => r !== targetRel)) {
    const sf = program.getSourceFile(join(root, rel));
    if (!sf) continue;
    const visit = (node) => {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
      if (ts.isIdentifier(node) && final(checker.getSymbolAtLocation(node)) === wanted) {
        found.push(`${rel}:${sf.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return [...new Set(found)].sort();
}

function productionFiles(root) {
  return execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 })
    .split("\n")
    .filter((rel) => /\.(ts|tsx)$/.test(rel) && !rel.endsWith(".d.ts"))
    .filter((rel) => /^packages\/[^/]+\/src\//.test(rel) || rel.startsWith("src/"))
    .filter((rel) => !/(^|\/)(__tests__|__fixtures__|__mocks__)\//.test(rel) && !/\.(test|spec)\.[^/]+$/.test(rel));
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
  it("reads the closed set, the road table and the tests, and nothing of how the coordinator is written", () => {
    expect(Object.keys(gate.readRepo()).sort()).toEqual(["compilerText", "kindsText", "tests"]);
  });
});

describe("a declared read road holds against the product (the audit limit)", () => {
  const root = String(gate.REPO_ROOT);
  const files = productionFiles(root);
  const { kinds, momentOfKind, roadOfKind } = gate.readDeclarations(readFileSync(join(root, gate.KINDS_MODULE), "utf8"));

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
      // road `moment` in LIFECYCLE_CARD_ROAD and mark the test that proves it.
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
  write("tsconfig.json", JSON.stringify({ compilerOptions: { target: "es2022", module: "esnext", moduleResolution: "bundler", strict: true } }));
  // Review case 2: the coordinator's helper and entry are arrow functions.
  write(
    "packages/made-up/src/coord.ts",
    [
      "async function stateMoment(input: { moment: string }) { return input; }",
      'const inner = async () => stateMoment({ moment: "audit" });',
      "export const onAudit = async () => inner();",
      'export const onReview = async () => stateMoment({ moment: "review" });',
      "",
    ].join("\n"),
  );
  write("packages/made-up/src/index.ts", 'export { onAudit as auditNow } from "./coord";\n');
  // Review case 1: a namespace import and a call through it.
  write("src/namespace-call.ts", 'import * as lifecycle from "../packages/made-up/src/coord";\nexport async function land() { await lifecycle.onAudit(); }\n');
  write("src/reexport-call.ts", 'import { auditNow } from "../packages/made-up/src/index";\nexport const land = async () => auditNow();\n');
  write("src/handed-on.ts", 'import { onAudit } from "../packages/made-up/src/coord";\nexport const later = [onAudit];\n');
  // Review case 3: a returned object that names the moment, and a call that is not the entry.
  write(
    "src/returns-moment.ts",
    'import { onReview } from "../packages/made-up/src/coord";\nexport function answer() { return Promise.resolve({ moment: "audit" }); }\nexport async function review() { await onReview(); }\n',
  );

  const files = ["packages/made-up/src/coord.ts", "packages/made-up/src/index.ts", "src/namespace-call.ts", "src/reexport-call.ts", "src/handed-on.ts", "src/returns-moment.ts"];

  // red-first-expect: lifecycle-card-raised-gate.mjs
  it("finds a namespace-import call, a renamed re-export's call and a reference handed on; never a returned object with a moment", () => {
    expect(referencesOf({ root: dir, files, targetRel: "packages/made-up/src/coord.ts", exportName: "onAudit" })).toEqual([
      "src/handed-on.ts:2",
      "src/namespace-call.ts:2",
      "src/reexport-call.ts:2",
    ]);
  });

  // red-first-expect: lifecycle-card-raised-gate.mjs
  it("an entry written as an arrow function is found like a declaration", () => {
    expect(referencesOf({ root: dir, files, targetRel: "packages/made-up/src/coord.ts", exportName: "onReview" })).toEqual(["src/returns-moment.ts:3"]);
  });

  // red-first-expect: lifecycle-card-raised-gate.mjs
  it("none of the three forms changes the check's verdict: the check reads the declared road only", () => {
    expect(gate.evaluate(inputs())).toEqual(gate.evaluate({ ...inputs(), coordinatorText: readFileSync(join(dir, "packages/made-up/src/coord.ts"), "utf8") }));
    expect(gate.evaluate(inputs()).failures).toEqual([]);
  });
});

describe("lifecycle-card-raised-gate over made-up inputs", () => {
  // red-first-expect: lifecycle-card-raised-gate.mjs
  it("passes when every kind has its declared road's test and its misuse test", () => {
    const { failures, roads } = gate.evaluate(inputs());
    expect(failures).toEqual([]);
    expect(roads.made_up_review.road).toBe("moment");
    expect(roads.made_up_audit).toEqual({ road: "read", moment: "audit" });
    expect(roads.made_up_publish).toEqual({ road: "read", moment: null });
  });

  // red-first-expect: lifecycle-card-raised-gate.mjs
  it("fails a kind the road table does not rule, a road that is no road, and a moment road with no moment", () => {
    const kindsText = KINDS.replace('"made_up_publish"]', '"made_up_publish", "made_up_seventh"]')
      .replace('made_up_publish: "read",', 'made_up_publish: "moment",')
      .replace('made_up_audit: "read",', 'made_up_audit: "maybe",');
    const { failures } = gate.evaluate(inputs({ kindsText }));
    expect(failures).toEqual([
      'made_up_audit: LIFECYCLE_CARD_ROAD declares the road "maybe"; a road is `moment` or `read`',
      "made_up_publish: declared raised by a moment, but LIFECYCLE_MOMENT_CARD_KIND gives it none",
      "made_up_seventh: LIFECYCLE_CARD_ROAD declares no road for it",
      expect.stringMatching(/audit\.test\.tsx: made_up_audit is said to be raised by read, but LIFECYCLE_CARD_ROAD declares maybe$/),
      expect.stringMatching(/publish\.test\.ts: made_up_publish is said to be raised by read, but LIFECYCLE_CARD_ROAD declares moment$/),
      expect.stringMatching(/^made_up_seventh: no test says it is raised/),
    ]);
  });

  // red-first-expect: lifecycle-card-raised-gate.mjs
  it("fails a road row for a kind outside the set", () => {
    const kindsText = KINDS.replace('made_up_publish: "read",', 'made_up_publish: "read",\n  made_up_gone: "read",');
    expect(gate.evaluate(inputs({ kindsText })).failures).toEqual(['LIFECYCLE_CARD_ROAD names "made_up_gone", which is no kind of LIFECYCLE_CARD_KINDS']);
  });

  // red-first-expect: lifecycle-card-raised-gate.mjs
  it("fails when the declared road changes and the test still says the old road", () => {
    const kindsText = KINDS.replace('made_up_audit: "read",', 'made_up_audit: "moment",');
    expect(gate.evaluate(inputs({ kindsText })).failures).toEqual([
      expect.stringMatching(/audit\.test\.tsx: made_up_audit is said to be raised by read, but LIFECYCLE_CARD_ROAD declares moment$/),
    ]);
  });

  // red-first-expect: lifecycle-card-raised-gate.mjs
  it("fails when the read test goes", () => {
    const t = inputs().tests.filter((f) => !f.rel.includes("audit"));
    expect(gate.evaluate(inputs({ tests: t })).failures).toEqual([expect.stringMatching(/^made_up_audit: no test says it is raised/)]);
  });

  // red-first-expect: lifecycle-card-raised-gate.mjs
  it("fails a marker in a file that names the kind only in the marker", () => {
    const t = inputs().tests;
    t[2] = { rel: "packages/agents/src/__tests__/publish.test.ts", text: `// ${RAISED} made_up_publish by read author none\n` };
    expect(gate.evaluate(inputs({ tests: t })).failures).toEqual([expect.stringMatching(/publish\.test\.ts: made_up_publish .* does not name the kind$/)]);
  });

  // red-first-expect: lifecycle-card-raised-gate.mjs
  it("fails an author key with no misuse test, and an author key the compiler does not read", () => {
    const t = inputs().tests;
    t[0] = { rel: "packages/agents/src/__tests__/review.test.ts", text: `// ${RAISED} made_up_review by moment author madeUpReview\n"made_up_review";\n` };
    t[2] = { rel: "packages/agents/src/__tests__/publish.test.ts", text: `// ${RAISED} made_up_publish by read author notAKeyAnywhere\n"made_up_publish";\n` };
    expect(gate.evaluate(inputs({ tests: t })).failures).toEqual([
      expect.stringMatching(/^made_up_review: a flow author can write "madeUpReview", and no test proves its misuse is refused/),
      expect.stringMatching(/made_up_publish names the author declaration "notAKeyAnywhere", which .* does not read$/),
    ]);
  });

  // red-first-expect: lifecycle-card-raised-gate.mjs
  it("fails a marker that names no kind of the set, and a missing context step test", () => {
    const t = inputs().tests.filter((f) => !f.rel.endsWith(".py"));
    t.push({ rel: "src/__tests__/other.test.ts", text: `// ${RAISED} not_a_kind by read author none\n` });
    expect(gate.evaluate(inputs({ tests: t })).failures).toEqual([
      expect.stringMatching(/other\.test\.ts: lifecycle-card-raised names "not_a_kind"/),
      expect.stringMatching(/^the context step: no test says it is raised/),
    ]);
  });

  // red-first-expect: lifecycle-card-raised-gate.mjs
  it("counts as a test file only a test", () => {
    expect(gate.isTestFile("packages/agents/src/__tests__/a.test.ts")).toBe(true);
    expect(gate.isTestFile("docker/wayflow/tests/test_a.py")).toBe(true);
    expect(gate.isTestFile("packages/agents/src/a.ts")).toBe(false);
  });
});
