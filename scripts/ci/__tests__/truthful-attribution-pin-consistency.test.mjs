// PIN-CONSISTENCY guard for the truthful-attribution gate's six coupled pins.
//
// The reusable engine matches the resolved Actions run's referenced_workflows[]
// entry against the suite's pinned SHA EXACTLY, so a suite pin that lags the
// caller `uses:@` (or the reverse) fails the gate arm CLOSED on every merge.
// Six values must therefore advance in ONE commit:
//   1. .github/workflows/truthful-attribution-gate.yml  `uses: ...@<sha>`
//   2. the same caller's `with.ref` engine-checkout input
//   3. .github/gate-suite.json requiredContexts[].pinned for the
//      "truthful-attribution-gate / truthful-attribution-gate" context
//   4. .github/workflows/attribution-record-reverify.yml's gate-engine checkout
//      (a re-verification on a different engine than the one the repo gates on
//      would answer a question nobody asked)
//   5. .github/workflows/merge-readiness-reusable.yml's gate-engine checkout
//   6. scripts/ci/merge-readiness.mjs QUEUE_ENGINE_PIN, which refuses any other
//      engine checkout on a merge group (5 and 6 must name the same commit)
//
// EXPECTED_PIN is deliberately a literal, the same pattern the sibling suite
// gate-suite-highrisk-authz-credential-globs.test.mjs uses for the CalVer: a
// later advance reds here and sends the editor back to move all of them together
// rather than discovering the mismatch as a fail-closed gate arm in CI.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

import { QUEUE_ENGINE_DIRECTORY, QUEUE_ENGINE_PIN } from "../merge-readiness.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const EXPECTED_PIN = "b04160fe6696b25c7229b39a26afd321c92b5dba";

const CALLER_PATH = ".github/workflows/truthful-attribution-gate.yml";
const REVERIFY_PATH = ".github/workflows/attribution-record-reverify.yml";
const READINESS_PATH = ".github/workflows/merge-readiness-reusable.yml";
const REVERIFY_ENGINE_DIRECTORY = ".truthful-attribution-gate";
const SUITE_PATH = ".github/gate-suite.json";
const CONTEXT = "truthful-attribution-gate / truthful-attribution-gate";

const read = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");

// The pins are read as YAML values, so a quoted and an unquoted SHA are the
// same pin. A SHA of digits only, left unquoted, is a YAML number and is not
// read as the pin.
const ENGINE_WORKFLOW = "cinatra-ai/ci/.github/workflows/truthful-attribution-gate.yml@";
const jobsOf = (text) => Object.values(parseYaml(text)?.jobs ?? {});
const callerPins = (text) => jobsOf(text)
  .filter((job) => typeof job?.uses === "string" && job.uses.startsWith(ENGINE_WORKFLOW))
  .map((job) => ({ uses: job.uses.slice(ENGINE_WORKFLOW.length), ref: job.with?.ref }));
// Only a checkout of the engine repository into the named engine directory is
// the engine checkout; another step may name the same repository.
const engineCheckoutRefs = (text, directory) => jobsOf(text)
  .flatMap((job) => (Array.isArray(job?.steps) ? job.steps : []))
  .filter((step) => typeof step?.uses === "string" && step.uses.startsWith("actions/checkout@")
    && step.with?.repository === "cinatra-ai/ci" && step.with.path === directory)
  .map((step) => step.with.ref);

describe("truthful-attribution gate engine pins advance together", () => {
  const caller = read(CALLER_PATH);

  it("pins the caller `uses:` to the expected cinatra-ai/ci commit", () => {
    const pins = callerPins(caller);
    expect(pins, `no single engine caller job in ${CALLER_PATH}`).toHaveLength(1);
    expect(pins[0].uses).toBe(EXPECTED_PIN);
  });

  it("pins the caller's `ref:` engine-checkout input to the same commit", () => {
    expect(callerPins(caller)[0]?.ref, `no with.ref pin in ${CALLER_PATH}`).toBe(EXPECTED_PIN);
  });

  it("is the only workflow a milestone starts, and its job does not leave that event out", () => {
    const directory = path.join(REPO_ROOT, ".github", "workflows");
    const started = fs.readdirSync(directory)
      .filter((name) => /\.ya?ml$/.test(name))
      .filter((name) => {
        const on = parseYaml(read(`.github/workflows/${name}`))?.on;
        if (on === null || typeof on !== "object" || Array.isArray(on)) return [on].flat().includes("milestone");
        return "milestone" in on || ["pull_request", "pull_request_target"]
          .some((event) => [on[event]?.types ?? []].flat().includes("milestoned"));
      });
    expect(started).toEqual([path.basename(CALLER_PATH)]);
    const { on, jobs } = parseYaml(caller);
    expect(new Set(on.pull_request.types)).toEqual(new Set(["opened", "synchronize", "reopened", "milestoned"]));
    const job = Object.values(jobs).find((each) => each?.uses?.startsWith(ENGINE_WORKFLOW));
    expect(String(job.if)).not.toMatch(/github\.event\.action|milestone/);
  });

  it("carries a version comment whose short SHA matches the pin", () => {
    const m = caller.match(/truthful-attribution-gate\.yml@[0-9a-f]{40}["']?\s*#\s*(\S+)/);
    expect(m, `no version comment on the uses: line in ${CALLER_PATH}`).not.toBeNull();
    expect(m[1].endsWith(`.${EXPECTED_PIN.slice(0, 7)}`)).toBe(true);
  });

  it("pins gate-suite.json requiredContexts[].pinned to the same commit", () => {
    const suite = JSON.parse(read(SUITE_PATH));
    const entry = suite.requiredContexts.find((c) => c.context === CONTEXT);
    expect(entry, `no ${CONTEXT} entry in ${SUITE_PATH}`).toBeTruthy();
    expect(entry.pinned).toBe(EXPECTED_PIN);
  });

  it("pins the record-reverify gate-engine checkout to the same commit", () => {
    expect(engineCheckoutRefs(read(REVERIFY_PATH), REVERIFY_ENGINE_DIRECTORY), `no single cinatra-ai/ci engine checkout pin in ${REVERIFY_PATH}`)
      .toEqual([EXPECTED_PIN]);
  });

  it("pins the merge-readiness engine checkout and the evaluator's own engine pin to the same commit", () => {
    expect(engineCheckoutRefs(read(READINESS_PATH), QUEUE_ENGINE_DIRECTORY), `no single cinatra-ai/ci engine checkout pin in ${READINESS_PATH}`)
      .toEqual([EXPECTED_PIN]);
    expect(QUEUE_ENGINE_PIN).toBe(EXPECTED_PIN);
  });

  it("reads a quoted and an unquoted SHA as the same pin, and an unquoted digits-only SHA as no pin", () => {
    for (const q of ["", '"', "'"]) {
      const callerText = `jobs:\n  gate:\n    uses: ${q}${ENGINE_WORKFLOW}${EXPECTED_PIN}${q} # v\n    with:\n      ref: ${q}${EXPECTED_PIN}${q} # same\n`;
      expect(callerPins(callerText)).toEqual([{ uses: EXPECTED_PIN, ref: EXPECTED_PIN }]);
      const checkoutText = `jobs:\n  r:\n    steps:\n      - uses: actions/checkout@v1\n        with:\n          repository: cinatra-ai/ci\n          ref: ${q}${EXPECTED_PIN}${q}\n          path: .engine\n`;
      expect(engineCheckoutRefs(checkoutText, ".engine")).toEqual([EXPECTED_PIN]);
    }
    const digits = "1".repeat(40);
    const unquoted = `jobs:\n  r:\n    steps:\n      - uses: actions/checkout@v1\n        with:\n          repository: cinatra-ai/ci\n          ref: ${digits}\n          path: .engine\n`;
    expect(engineCheckoutRefs(unquoted, ".engine")).toEqual([Number(digits)]);
  });

  it("counts only a checkout of the engine repository into the engine directory", () => {
    const step = (uses, dir) => `      - uses: ${uses}\n        with:\n          repository: cinatra-ai/ci\n          ref: ${EXPECTED_PIN}\n          path: ${dir}\n`;
    const engine = step("actions/checkout@v1", ".engine");
    const refs = (...steps) => engineCheckoutRefs(`jobs:\n  r:\n    steps:\n${steps.join("")}`, ".engine");
    expect(refs(engine, step("actions/download-artifact@v1", ".engine"))).toEqual([EXPECTED_PIN]);
    expect(refs(engine, step("actions/checkout@v1", ".other"))).toEqual([EXPECTED_PIN]);
    expect(refs(engine, engine)).toEqual([EXPECTED_PIN, EXPECTED_PIN]);
    expect(refs(step("actions/checkout@v1", ".other"))).toEqual([]);
  });
});
