// lifecycle-card-raised-gate (cinatra#5941): every card of core's closed set is
// raised by core at its moment, a test proves it, and an author's declaration
// that touches a card has a test of its refusal. The test of record: the check
// over this checkout, and made-up inputs for each failure.

import { describe, expect, it } from "vitest";
import * as gate from "../lifecycle-card-raised-gate.mjs";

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
`;
const COORDINATOR = `
async function stateMoment(input: unknown) { return input; }
export async function onReview(run: unknown) { await stateMoment({ run, moment: "review" }); }
export async function onAudit(run: unknown) { await stateMoment({ run, moment: "audit" }); }
export async function answers() { return { moment: "audit" }; }
async function inner(run: unknown) { await stateMoment({ run, moment: "review" as const }); }
export async function launch(run: unknown) { await inner(run); }
`;
const COMPILER = "const read = gate.metadata?.cinatra?.madeUpReview;";
const CALLS_REVIEW = {
  rel: "packages/agents/src/run.ts",
  text: `import { onReview } from "./lifecycle-coordinator";\nexport async function run() { await onReview({}); }\n`,
};
const CALLS_AUDIT = {
  rel: "src/lib/audit.ts",
  text: `import { onAudit as audit } from "@cinatra-ai/agents/lifecycle-coordinator";\nexport async function land() { await audit({}); }\n`,
};

function inputs({ production = [CALLS_REVIEW], tests } = {}) {
  return {
    kindsText: KINDS,
    coordinatorText: COORDINATOR,
    compilerText: COMPILER,
    production,
    tests: tests ?? [
      { rel: "packages/agents/src/__tests__/review.test.ts", text: `// ${RAISED} made_up_review by moment author madeUpReview\n// ${MISUSE} made_up_review\nonReview();\n` },
      { rel: "src/__tests__/audit.test.tsx", text: `// ${RAISED} made_up_audit by read author none\n"made_up_audit";\n` },
      { rel: "packages/agents/src/__tests__/publish.test.ts", text: `// ${RAISED} made_up_publish by read author none\n"made_up_publish";\n` },
      { rel: "docker/wayflow/tests/test_context.py", text: `# ${STEP}\n` },
    ],
  };
}

describe("lifecycle-card-raised-gate over this checkout", () => {
  // red-first-expect: lifecycle-card-raised-gate.mjs
  it("passes with nothing recorded, and reads each kind's road from core's code", () => {
    const { failures, roads } = gate.evaluate(gate.readRepo());
    expect(failures).toEqual([]);
    expect(roads.artifact_review_gate.road).toBe("moment");
    expect(roads.recommendation_hold.road).toBe("moment");
    expect(roads.trigger_schedule_proposal.road).toBe("moment");
    expect(roads.agent_hitl_screen.road).toBe("moment");
    expect(roads.publish_decision.road).toBe("read");
    // The stated limit: no production code states the audit moment today.
    expect(roads.verification_summary).toEqual({ road: "read", moment: "audit", momentStated: false });
  });
});

describe("lifecycle-card-raised-gate over made-up inputs", () => {
  // red-first-expect: lifecycle-card-raised-gate.mjs
  it("passes when every kind has its road's test and its misuse test", () => {
    const { failures, roads } = gate.evaluate(inputs());
    expect(failures).toEqual([]);
    expect(roads.made_up_review.road).toBe("moment");
    expect(roads.made_up_audit.road).toBe("read");
    expect(roads.made_up_publish.road).toBe("read");
  });

  // red-first-expect: lifecycle-card-raised-gate.mjs
  it("reads the exported entries that state a moment in a call, also through a helper of the file, never a returned answer", () => {
    expect(gate.readMomentEntries(COORDINATOR)).toEqual(new Map([["review", new Set(["onReview", "launch"])], ["audit", new Set(["onAudit"])]]));
  });

  // red-first-expect: lifecycle-card-raised-gate.mjs
  it("fails a new kind of the set that no test raises", () => {
    const more = inputs();
    more.kindsText = KINDS.replace('"made_up_publish"]', '"made_up_publish", "made_up_seventh"]');
    expect(gate.evaluate(more).failures).toEqual([expect.stringMatching(/^made_up_seventh: no test says it is raised/)]);
  });

  // red-first-expect: lifecycle-card-raised-gate.mjs
  it("fails when the audit moment gains a production caller and its only test is the read", () => {
    const { failures } = gate.evaluate(inputs({ production: [CALLS_REVIEW, CALLS_AUDIT] }));
    expect(failures).toEqual([expect.stringMatching(/^made_up_audit: the run states the audit moment, and no test says the moment raises it/)]);
  });

  // red-first-expect: lifecycle-card-raised-gate.mjs
  it("fails a moment test for a moment no production code states", () => {
    const t = inputs().tests;
    t[1] = { rel: "src/__tests__/audit.test.tsx", text: `// ${RAISED} made_up_audit by moment author none\nonAudit();\n` };
    expect(gate.evaluate(inputs({ tests: t })).failures).toEqual([expect.stringMatching(/the audit moment, but no production code calls an entry that states it \(onAudit\)$/)]);
  });

  // red-first-expect: lifecycle-card-raised-gate.mjs
  it("fails when the read test goes", () => {
    const t = inputs().tests.filter((f) => !f.rel.includes("audit"));
    expect(gate.evaluate(inputs({ tests: t })).failures).toEqual([expect.stringMatching(/^made_up_audit: no test says it is raised/)]);
  });

  // red-first-expect: lifecycle-card-raised-gate.mjs
  it("fails a moment marker in a file that names none of the moment's entries, and a read marker that does not name the kind", () => {
    const t = inputs().tests;
    t[0] = { rel: "packages/agents/src/__tests__/review.test.ts", text: `// ${RAISED} made_up_review by moment author madeUpReview\n// ${MISUSE} made_up_review\n` };
    t[2] = { rel: "packages/agents/src/__tests__/publish.test.ts", text: `// ${RAISED} made_up_publish by read author none\n` };
    expect(gate.evaluate(inputs({ tests: t })).failures).toEqual([
      expect.stringMatching(/review\.test\.ts: made_up_review .* names none of its entries \(onReview, launch\)$/),
      expect.stringMatching(/publish\.test\.ts: made_up_publish .* does not name the kind$/),
    ]);
  });

  // red-first-expect: lifecycle-card-raised-gate.mjs
  it("fails an author key with no misuse test, and an author key the compiler does not read", () => {
    const t = inputs().tests;
    t[0] = { rel: "packages/agents/src/__tests__/review.test.ts", text: `// ${RAISED} made_up_review by moment author madeUpReview\nonReview();\n` };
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
  it("counts as a test file only a test, and as production only product source", () => {
    expect(gate.isTestFile("packages/agents/src/__tests__/a.test.ts")).toBe(true);
    expect(gate.isTestFile("docker/wayflow/tests/test_a.py")).toBe(true);
    expect(gate.isTestFile("packages/agents/src/a.ts")).toBe(false);
    expect(gate.isProductionFile("packages/agents/src/a.ts")).toBe(true);
    expect(gate.isProductionFile("packages/agents/src/__tests__/a.test.ts")).toBe(false);
    expect(gate.isProductionFile(gate.COORDINATOR_MODULE)).toBe(false);
  });
});
