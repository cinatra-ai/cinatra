/**
 * cinatra#5941 — THE PROOF UNITS OF THE LIFECYCLE CARDS ARE WHERE THEY ARE DECLARED.
 *
 * Each lifecycle card kind, and the context step, is proved by proof units
 * (`LIFECYCLE_PROOF_UNITS_OF`, core's declaration beside the closed set). Each
 * unit is one test file whose closing check fails the run when one of its
 * proofs did not run. A file that no longer runs cannot fail anything, so this
 * suite, which runs on every pull request, holds the files themselves:
 *   - every unit's file exists at its declared path, and the path ends in the
 *     suffix the suites run (`.test.ts` or `.test.tsx`), so a renamed, moved or
 *     deleted proof file fails here;
 *   - every unit's proofs cover exactly the subjects core maps to it.
 * It also holds the closing check's own rules: CI is always strict, and a
 * failure names the kind, the unit, its file and what to do.
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import {
  LIFECYCLE_CARD_KINDS,
  LIFECYCLE_PROOF_UNITS,
  LIFECYCLE_PROOF_UNITS_OF,
  LIFECYCLE_SCREENS_WITHOUT_CARD_KIND,
} from "@cinatra-ai/agent-ui-protocol/renderable-views";
import {
  LIFECYCLE_PROOF_FILES,
  LIFECYCLE_PROOFS_MODULE,
  lifecycleProofFilterRefusal,
  lifecycleProofGaps,
  lifecycleProofIsStrict,
  lifecycleProofKey,
  provedLifecycleCard,
  recordedLifecycleProofs,
  refuseTestNameFilterUnderCi,
} from "../../../agent-ui-protocol/src/__tests__/support/lifecycle-card-proofs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const SUBJECTS = [...LIFECYCLE_CARD_KINDS, ...LIFECYCLE_SCREENS_WITHOUT_CARD_KIND];

// Under CI a test name filter is refused here too: a filter that selects only
// this file would leave every proof file without a runnable task (cinatra#5941).
beforeEach(() => refuseTestNameFilterUnderCi("the lifecycle proof file check"));

describe("the proof files are where core's declaration says (cinatra#5941)", () => {
  // red-first-expect: LIFECYCLE_SCREENS_WITHOUT_CARD_KIND is not iterable
  it("every proof unit's file exists at its declared path and ends in a suffix the suites run", () => {
    expect(Object.keys(LIFECYCLE_PROOF_FILES).sort()).toEqual([...LIFECYCLE_PROOF_UNITS].sort());
    for (const unit of LIFECYCLE_PROOF_UNITS) {
      const path = LIFECYCLE_PROOF_FILES[unit].path;
      expect(path.endsWith(".test.ts") || path.endsWith(".test.tsx"), `${unit}: ${path} does not end in .test.ts or .test.tsx`).toBe(true);
      expect(existsSync(join(REPO_ROOT, path)), `${unit}: no proof file at ${path}; restore it, or update ${LIFECYCLE_PROOFS_MODULE}`).toBe(true);
    }
  });

  // red-first-expect: LIFECYCLE_SCREENS_WITHOUT_CARD_KIND is not iterable
  it("every unit proves exactly the subjects core maps to it, and every subject has a unit", () => {
    for (const subject of SUBJECTS) {
      expect(LIFECYCLE_PROOF_UNITS_OF[subject].length, `${subject} has no proof unit`).toBeGreaterThan(0);
    }
    for (const unit of LIFECYCLE_PROOF_UNITS) {
      const mapped = SUBJECTS.filter((s) => (LIFECYCLE_PROOF_UNITS_OF[s] as readonly string[]).includes(unit)).sort();
      const proved = [...new Set(LIFECYCLE_PROOF_FILES[unit].proofs.map((p) => p.subject))].sort();
      expect(proved, `${unit} proves other subjects than core maps to it`).toEqual(mapped);
    }
  });
});

describe("the closing check's own rules (cinatra#5941)", () => {
  // red-first-expect: LIFECYCLE_SCREENS_WITHOUT_CARD_KIND is not iterable
  it("is always strict under CI, filter or not; locally strict unless a name filter was given", () => {
    for (const ci of ["true", "1", "yes", "false"]) {
      expect(lifecycleProofIsStrict({ ci, nameFilter: undefined })).toBe(true);
      expect(lifecycleProofIsStrict({ ci, nameFilter: "one proof" })).toBe(true);
      expect(lifecycleProofIsStrict({ ci, nameFilter: /one proof/ })).toBe(true);
    }
    expect(lifecycleProofIsStrict({ ci: undefined, nameFilter: undefined })).toBe(true);
    expect(lifecycleProofIsStrict({ ci: "", nameFilter: "" })).toBe(true);
    expect(lifecycleProofIsStrict({ ci: undefined, nameFilter: "one proof" })).toBe(false);
    expect(lifecycleProofIsStrict({ ci: undefined, nameFilter: /one proof/ })).toBe(false);
  });

  // red-first-expect: LIFECYCLE_SCREENS_WITHOUT_CARD_KIND is not iterable
  it("refuses a test name filter under CI with a plain message, and nothing else", () => {
    for (const ci of ["true", "1"]) {
      for (const nameFilter of ["one proof", /one proof/]) {
        expect(lifecycleProofFilterRefusal({ ci, nameFilter }, "the closing test")).toBe(
          "the closing test: a test name filter (-t) is refused under CI, because it would leave lifecycle card proofs out. " +
            "Run the whole file under CI, or run the filtered tests locally without CI.",
        );
      }
    }
    expect(lifecycleProofFilterRefusal({ ci: "true", nameFilter: undefined }, "x")).toBeNull();
    expect(lifecycleProofFilterRefusal({ ci: "true", nameFilter: "" }, "x")).toBeNull();
    expect(lifecycleProofFilterRefusal({ ci: undefined, nameFilter: "one proof" }, "x")).toBeNull();
    expect(lifecycleProofFilterRefusal({ ci: "", nameFilter: "one proof" }, "x")).toBeNull();
  });

  // red-first-expect: LIFECYCLE_SCREENS_WITHOUT_CARD_KIND is not iterable
  it("names the kind, the unit, its file and what to do for a proof that did not run, and nothing when every proof ran", () => {
    const unit = "app:review-page";
    const file = LIFECYCLE_PROOF_FILES[unit];
    const at = `/somewhere/${file.path}`;
    expect(lifecycleProofGaps(unit, at, new Set(file.proofs.map(lifecycleProofKey)))).toEqual([]);
    const [gap] = lifecycleProofGaps(unit, at, new Set());
    expect(gap).toContain("Lifecycle card proof missing: verification_summary");
    expect(gap).toContain(`unit ${unit} (${file.path})`);
    expect(gap).toContain("skipped, filtered out, removed, put under a condition");
    expect(gap).toContain(`Restore that test, or move the proof together with its unit in ${LIFECYCLE_PROOFS_MODULE}`);
  });

  // red-first-expect: LIFECYCLE_SCREENS_WITHOUT_CARD_KIND is not iterable
  it("refuses a closing check that runs in another file than its unit's", () => {
    const unit = "agents:coordinator";
    const file = LIFECYCLE_PROOF_FILES[unit];
    const gaps = lifecycleProofGaps(unit, "/somewhere/packages/agents/src/__tests__/moved.test.ts", new Set(file.proofs.map(lifecycleProofKey)));
    expect(gaps).toEqual([
      expect.stringContaining(`The closing check of lifecycle proof unit ${unit} ran in /somewhere/packages/agents/src/__tests__/moved.test.ts, but its file is declared as ${file.path}`),
    ]);
  });

  // red-first-expect: LIFECYCLE_SCREENS_WITHOUT_CARD_KIND is not iterable
  it("counts a record only for the file that made it", () => {
    provedLifecycleCard("publish_decision", "a record made in this file");
    const here = String(expect.getState().testPath ?? "");
    expect(recordedLifecycleProofs(here).has(lifecycleProofKey({ subject: "publish_decision", road: "a record made in this file" }))).toBe(true);
    expect(recordedLifecycleProofs("/somewhere/else.test.ts").size).toBe(0);
  });
});
