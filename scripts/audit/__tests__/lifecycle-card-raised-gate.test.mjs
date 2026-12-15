// lifecycle-card-raised-gate (cinatra#5941): every card of core's closed set is
// raised by core on the road core declares for it (`LIFECYCLE_CARD_ROAD`), the
// named test of `PROOFS` proves it, and an author's declaration that touches a
// card has a named test of its refusal. The test of record: the check over this
// checkout, and made-up inputs for each failure.

import { describe, expect, it } from "vitest";
import * as gate from "../lifecycle-card-raised-gate.mjs";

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
  it("reads the closed set, the road table, the proofs table and the named test files, and nothing of how the product's code is written", () => {
    expect(Object.keys(gate.readRepo()).sort()).toEqual(["compilerText", "kindsText", "proofs", "readFile"]);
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
  it("fails a proof file that is gone, a renamed test whose old name only a comment holds, and a file that does not name the kind, each naming its row", () => {
    const files = {
      ...FILES,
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
  it("never counts a test that may not run: skipped, todo or conditional, by itself or by its block", () => {
    const named = (body) => ({ ...FILES, [REVIEW_TEST]: `${body}\nconst k = "made_up_review";\n` });
    const forms = [
      'it.skip("states the review moment", () => {});',
      'test.skip("states the review moment", () => {});',
      'it.todo("states the review moment");',
      'xit("states the review moment", () => {});',
      'describe.skip("block", () => { it("states the review moment", () => {}); });',
      'xdescribe("block", () => { it("states the review moment", () => {}); });',
      'describe.skipIf(process.env.CI)("block", () => { it("states the review moment", () => {}); });',
      'describe.runIf(process.env.CI)("block", () => { it("states the review moment", () => {}); });',
      'it.skipIf(process.env.CI)("states the review moment", () => {});',
    ];
    for (const body of forms) {
      expect(gate.evaluate(inputs({ files: named(body) })).failures, body).toEqual([
        `made_up_review: ${REVIEW_TEST} holds no test named "states the review moment"`,
      ]);
    }
    // The forms that do run count: `.only`, and a test inside a block that runs.
    for (const body of ['it.only("states the review moment", () => {});', 'describe("block", () => { test("states the review moment", () => {}); });']) {
      expect(gate.evaluate(inputs({ files: named(body) })).failures, body).toEqual([]);
    }
  });

  // red-first-expect: lifecycle-card-raised-gate.mjs
  it("never counts a generated name as an exact name", () => {
    const named = (body) => ({ ...FILES, [REVIEW_TEST]: `${body}\nconst k = "made_up_review";\n` });
    for (const body of [
      'it.each([1])("states the review moment", () => {});',
      'const what = "review";\nit(`states the ${what} moment`, () => {});',
    ]) {
      expect(gate.evaluate(inputs({ files: named(body) })).failures, body).toEqual([
        `made_up_review: ${REVIEW_TEST} holds no test named "states the review moment"`,
      ]);
    }
    expect(gate.evaluate(inputs({ files: named("it(`states the review moment`, () => {});") })).failures).toEqual([]);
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
  it("fails a missing context step proof, and reads a Python test only by a def line that no skip mark holds", () => {
    const table = proofs();
    table.steps.context.raised = [];
    expect(gate.evaluate(inputs({ table })).failures).toEqual(["the context step: PROOFS names no test that it is raised"]);
    const missing = `the context step: ${LOADER_TEST} holds no test named "test_injects_the_context"`;
    for (const text of [
      "# def test_injects_the_context():\n",
      "@pytest.mark.skip(reason='later')\ndef test_injects_the_context() -> None:\n    pass\n",
      "@pytest.mark.skipif(\n    True,\n    reason='later',\n)\ndef test_injects_the_context() -> None:\n    pass\n",
    ]) {
      expect(gate.evaluate(inputs({ files: { ...FILES, [LOADER_TEST]: text } })).failures, text).toEqual([missing]);
    }
    const parametrized = "@pytest.mark.parametrize('x', [1])\ndef test_injects_the_context(x) -> None:\n    pass\n";
    expect(gate.evaluate(inputs({ files: { ...FILES, [LOADER_TEST]: parametrized } })).failures).toEqual([]);
  });
});
