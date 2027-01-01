import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { spawnSync } from "node:child_process";
import { groupTestResult, selectCiImpact, withQueueReuse } from "../ci-impact.mjs";
const pick = (files, draft = false) => selectCiImpact({ event: "pull_request", files, draft });

test("docs-only omits work; mixed and unknown/global paths retain full gates", () => {
  assert.equal(pick(["docs/guide.md"]).skip, true);
  for (const p of ["src/app/layout.tsx", "pnpm-lock.yaml", "packages/new/src/index.ts", "new.config.mjs", ".github/workflows/build-image.yml", "tests/e2e/config/base.ts"]) {
    const plan = pick(["docs/guide.md", p]);
    assert.equal(plan.skip_runtime, false, p);
    assert.equal(plan.skip_unit, false, p);
    assert.equal(plan.skip_notifications, false, p);
  }
});
test("drafts get type and unit feedback while runtime jobs stay deferred", () => {
  const plan = pick(["src/app/page.tsx"], true);
  assert.equal(plan.skip, true);
  assert.equal(plan.skip_runtime, true);
  assert.equal(plan.skip_unit, true);
  assert.equal(plan.skip_feedback, false);
  assert.equal(plan.skip_agents, false);
});
test("independently wired design and static audit tests avoid unrelated builds", () => {
  assert.equal(pick(["tests/e2e/design/functional-acceptance.spec.ts"]).skip_runtime, true);
  const plan = pick(["scripts/audit/__tests__/gate.test.mjs"]);
  assert.equal(plan.skip_runtime, true);
  assert.equal(plan.skip_unit, false);
});
test("notification test changes retain their browser suite", () => {
  const plan = pick(["tests/e2e/notifications/inbox.spec.ts"]);
  assert.equal(plan.skip_notifications, false);
  assert.equal(plan.skip_runtime, true);
});
test("a step change runs the step tests in a real browser; any other pull request skips them and names why", () => {
  for (const p of ["tests/e2e/steps/navigate-to.mjs", "tests/e2e/steps/__tests__/fixture-app.mjs", ".github/workflows/build-image.yml"]) {
    const plan = pick(["docs/guide.md", p]);
    assert.equal(plan.skip_steps_browser, false, p);
    assert.equal(plan.steps_browser_reason, `${p} changed`, p);
  }
  // Markdown is prose, a sibling folder is not the folder, and a change that
  // selects every other gate still leaves this job to its own inputs.
  for (const p of ["tests/e2e/steps/README.md", "tests/e2e/steps-old/navigate-to.mjs", "tests/e2e/notifications/inbox.spec.ts", "src/app/page.tsx", "pnpm-lock.yaml"]) {
    const plan = pick([p]);
    assert.equal(plan.skip_steps_browser, true, p);
    assert.match(plan.steps_browser_reason, /^no change under tests\/e2e\/steps\//, p);
  }
  const draft = pick(["tests/e2e/steps/navigate-to.mjs"], true);
  assert.equal(draft.skip_steps_browser, true);
  assert.match(draft.steps_browser_reason, /^a draft pull request/);
});
test("missing inventories and non-PR events retain full verification", () => {
  for (const files of [null, undefined, {}, [23], [""]]) {
    assert.equal(pick(files).skip_runtime, false);
    assert.equal(pick(files).skip_steps_browser, false);
  }
  for (const event of ["push", "merge_group", "workflow_dispatch"]) {
    const plan = selectCiImpact({ event, draft: true, files: [] });
    assert.equal(plan.skip_runtime, false);
    assert.equal(plan.skip_unit, false);
    assert.equal(plan.skip_steps_browser, false);
  }
});
test("workflow gates consume impact and design receives every widening input", () => {
  const read = (name) => readFileSync(new URL(`../../../.github/workflows/${name}`, import.meta.url), "utf8");
  const build = read("build-image.yml");
  assert.match(build, /test:\n[\s\S]*?if: \$\{\{ needs.detect.outputs.skip_feedback != 'true' \}\}/);
  assert.match(build, /GITHUB_TOKEN: \$\{\{ github.token \}\}/);
  assert.match(read("e2e-app-suites.yml"), /needs.detect.outputs.skip_notifications/);
  assert.match(read("design-visual-verify.yml"), /pull_request:\n(?!    paths:)/);
});


test("the required aggregate refuses failures, cancellations, accidental skips and missing decisions", async () => {
  const { prerequisiteFailures } = await import("../ci-result-gate.mjs");
  const jobs = ["image", "test", "skills-unit", "a2a-unit", "execution-plane-unit", "package-unit-suites", "hosted-mcp-wire-gate", "chat-hitl-held-turn-e2e", "chat-hitl-db-tiers-moment", "chat-hitl-db-tiers-object", "steps-browser"];
  const needs = (decision, result) => ({ detect: { result: "success", outputs: { skip: decision, skip_feedback: decision, skip_runtime: decision, skip_image: decision, skip_steps_browser: decision } }, ...Object.fromEntries(jobs.map((j) => [j, { result }])) });
  assert.deepEqual(prerequisiteFailures(needs("false", "success")), []);
  assert.deepEqual(prerequisiteFailures(needs("true", "skipped")), []);
  for (const decision of ["true", "false"]) for (const result of ["failure", "cancelled", undefined]) assert.ok(prerequisiteFailures(needs(decision, result)).length);
  assert.ok(prerequisiteFailures(needs("false", "skipped")).length);
  assert.ok(prerequisiteFailures(needs(undefined, "success")).length);
  const mixed = needs("false", "success");
  mixed.detect.outputs.skip_image = "true";
  mixed.image.result = "skipped";
  mixed.test.result = "failure";
  assert.ok(prerequisiteFailures(mixed).some((f) => f.startsWith("test:")));

  // The decisions of a push to main exactly as `detect` hands them over, with and without queue evidence.
  const push = (testedInGroup, resultOf) => ({
    detect: { result: "success", outputs: Object.fromEntries(Object.entries(
      withQueueReuse(selectCiImpact({ event: "push" }), { tested_in_group: testedInGroup }),
    ).map(([key, value]) => [key, String(value)])) },
    ...Object.fromEntries(jobs.map((job) => [job, { result: resultOf(job) }])),
  });
  const refused = (value) => prerequisiteFailures(value).map((failure) => failure.split(":")[0]);
  // Under reuse every test job is skipped, and the image still has to succeed.
  assert.deepEqual(refused(push(true, (job) => job === "image" ? "success" : "skipped")), []);
  assert.deepEqual(refused(push(true, () => "skipped")), ["image"]);
  // Each job's own output: a skip passes under reuse only, and the image's never.
  for (const skipped of jobs) {
    const only = (job) => job === skipped ? "skipped" : "success";
    assert.deepEqual(refused(push(true, only)), skipped === "image" ? ["image"] : [], skipped);
    assert.deepEqual(refused(push(false, only)), [skipped], skipped);
  }
});


test("renamed runtime inputs and deletions retain full gates", async () => {
  const { changedPrPaths } = await import("../ci-impact.mjs");
  const event = { pull_request: { number: 1, head: { sha: "abc" }, base: { sha: "base" } } };
  const metadata = { head: { sha: "abc" }, base: { sha: "base" }, changed_files: 1 };
  const collect = (row) => changedPrPaths({ event, repository: "org/repo", request: async (url) => url.includes("/files?") ? [row] : metadata });
  const renamed = await collect({ status: "renamed", filename: "docs/retired.md", previous_filename: "src/app/page.tsx" });
  assert.equal(pick(renamed).skip_runtime, false);
  const deleted = await collect({ status: "removed", filename: "src/app/page.tsx" });
  assert.equal(pick(deleted).skip_runtime, false);
  assert.equal(await collect({ status: "renamed", filename: "docs/retired.md" }), undefined);
});
test("empty, truncated, stale and over-limit inventories cannot omit work", async () => {
  const { changedPrPaths } = await import("../ci-impact.mjs");
  const event = { pull_request: { number: 1, head: { sha: "abc" }, base: { sha: "base" } } };
  for (const metadata of [{ head: { sha: "abc" }, base: { sha: "base" }, changed_files: 0 }, { head: { sha: "abc" }, base: { sha: "base" }, changed_files: 3001 }, { head: { sha: "stale" }, changed_files: 1 }, { head: { sha: "abc" }, base: { sha: "base" }, changed_files: 2 }]) {
    const result = await changedPrPaths({ event, repository: "org/repo", request: async (url) => url.includes("/files?") ? [] : metadata });
    assert.equal(result, undefined);
    assert.equal(pick(result).skip_runtime, false);
  }
  assert.equal(pick([]).skip_runtime, false);
});


test("partition preflight rejects another server and an unreserved/shared Redis before tests", async () => {
  const { verifyDesignPartition } = await import("../design-partition-preflight.mjs");
  const partition = { current: 1, total: 2, runId: "trial-p1", runBase: "trial", headSha: "a".repeat(40), database: "cinatra_design_trial_p1", port: 3007, baseURL: "http://127.0.0.1:3007", redisOrigin: "redis://127.0.0.1:6398", redisDatabase: 1 };
  const input = { partition, token: "a".repeat(40), redisUrl: "redis://127.0.0.1:6398/1", request: async () => ({ ok: true, json: async () => ({ partition }) }), readRedisOwner: async () => "trial" };
  await verifyDesignPartition(input);
  for (const owner of [null, "other-run"]) await assert.rejects(() => verifyDesignPartition({ ...input, readRedisOwner: async () => owner }), /not reserved/);
  for (const field of ["runId", "database", "headSha", "redisOrigin"]) await assert.rejects(() => verifyDesignPartition({ ...input, request: async () => ({ ok: true, json: async () => ({ partition: { ...partition, [field]: "other" } }) }) }), /does not match/);
  await assert.rejects(() => verifyDesignPartition({ ...input, request: async () => ({ ok: false, status: 404 }) }), /probe failed/);
});


// Exercise the committed Actions conditions, not a second copy of their logic.
// These expressions use the common GitHub/JavaScript boolean subset; status
// functions are supplied explicitly so a dependency failure is not confused
// with cancellation of the workflow itself.
function buildJob(id) {
  const workflow = readFileSync(new URL("../../../.github/workflows/build-image.yml", import.meta.url), "utf8");
  const blocks = workflow.slice(workflow.indexOf("\njobs:\n") + 7).split(/^  (?=[a-z0-9_-]+:\s*$)/m);
  const block = blocks.find((value) => value.startsWith(id + ":\n"));
  assert.ok(block, `missing workflow job ${id}`);
  return block;
}
function condition(block) {
  const matches = [...block.matchAll(/^    if: \$\{\{ (.+) \}\}$/gm)];
  assert.equal(matches.length, 1, "expected one explicit job condition");
  return matches[0][1];
}
function evaluate(expression, needs, cancelled = false) {
  return runInNewContext(expression, { needs, always: () => true, cancelled: () => cancelled }, { timeout: 100 });
}
const cancellableJobs = ["rbac-authz-unit", "schema-migration-gate", "archive-acceptance-gate",
  "perpetual-core", "perpetual-core-gates", "perpetual-core-root-suite-1", "perpetual-core-root-suite-2",
  "perpetual-extension-suites", "e2e-rbac", "chat-hitl-held-turn-e2e",
  "chat-hitl-db-tiers-moment", "chat-hitl-db-tiers-object", "image"];
const detected = (result, skip = "false") => ({ detect: { result, outputs: { skip, skip_runtime: skip, skip_image: skip } } });

test("execution jobs stop after cancellation but still admit failed detection for a red guard", () => {
  for (const job of cancellableJobs) {
    const expression = condition(buildJob(job));
    assert.match(expression, /cancelled\(\)/, "explicit status function preserves failure handling");
    for (const result of ["success", "failure", "cancelled", "skipped", undefined]) {
      for (const skip of ["false", "true", undefined]) {
        const needs = detected(result, skip);
        if (skip === undefined) needs.detect.outputs = {};
        assert.equal(evaluate(expression, needs, true), false, `${job}: cancelled workflow`);
        if (result !== "success" || skip !== "true") {
          assert.equal(evaluate(expression, needs), true, `${job}: prerequisite ${result}`);
        } else {
          assert.equal(evaluate(expression, needs),
            ["rbac-authz-unit", "e2e-rbac", "chat-hitl-held-turn-e2e",
              "chat-hitl-db-tiers-moment", "chat-hitl-db-tiers-object"].includes(job),
            `${job}: preserve the declared docs-only stub or intentional skip`);
        }
      }
    }
    assert.match(buildJob(job), /name: Guard[^\n]*\n[\s\S]*?exit 1/,
      `${job}: prerequisite failures must retain a hard-fail guard`);
  }
});

test("cancellation blocks the actual late archive fan-out after its dependencies settle", () => {
  const block = buildJob("archive-acceptance-gate");
  const dependencies = block.match(/^    needs: \[([^\]]+)\]$/m)[1].split(",").map((id) => id.trim());
  assert.deepEqual(dependencies, ["detect", "test", "extension-lifecycle-db-tests",
    "perpetual-loops-invariants", "agents-integration-db", "e2e-rbac"]);
  const needs = { ...Object.fromEntries(dependencies.map((id) => [id, { result: "success" }])),
    ...detected("success") };
  assert.equal(evaluate(condition(block), needs), true);
  assert.equal(evaluate(condition(block), needs, true), false,
    "completed prerequisites must not start fresh work for a cancelled old head");
  needs["e2e-rbac"].result = "failure";
  assert.equal(evaluate(condition(block), needs), true, "ordinary failure still reaches the red guard");
  const guard = block.match(/^        if: \$\{\{ (.+) \}\}$/m)[1];
  assert.equal(evaluate(guard, needs), true);
  assert.equal(evaluate(condition(block), needs, true), false);
});

test("the archive guard accepts a unit job only when detect switched it off, as the job's own condition says", () => {
  const block = buildJob("archive-acceptance-gate");
  assert.equal(condition(buildJob("test")), "needs.detect.outputs.skip_feedback != 'true'");
  const guard = block.match(/^        if: \$\{\{ (.+) \}\}$/m)[1];
  const needs = (skipFeedback, testResult, other = "success") => ({
    detect: { result: "success", outputs: { skip: "false", skip_feedback: skipFeedback } },
    test: { result: testResult },
    "extension-lifecycle-db-tests": { result: other }, "perpetual-loops-invariants": { result: "success" },
    "agents-integration-db": { result: "success" }, "e2e-rbac": { result: "success" },
  });
  // The guard step runs (and exits 1) exactly when a prerequisite is not acceptable.
  assert.equal(evaluate(guard, needs("true", "skipped")), false, "a selected skip of test is accepted");
  assert.equal(evaluate(guard, needs("false", "success")), false, "all green is accepted");
  assert.equal(evaluate(guard, needs("false", "skipped")), true, "a skip detect did not select is refused");
  for (const result of ["failure", "cancelled"]) {
    for (const skipFeedback of ["true", "false"]) {
      assert.equal(evaluate(guard, needs(skipFeedback, result)), true, `test ${result} is refused`);
    }
  }
  assert.equal(evaluate(guard, needs("true", "skipped", "skipped")), true,
    "a prerequisite whose condition reads no skip_feedback may not be skipped");
  const failedDetect = needs("true", "skipped");
  failedDetect.detect.result = "failure";
  assert.equal(evaluate(guard, failedDetect), true, "a detect failure stays red");
});

test("both short fan-ins still report selected failed or cancelled dependencies as red", async () => {
  const { prerequisiteFailures } = await import("../ci-result-gate.mjs");
  const required = ["image", "test", "skills-unit", "a2a-unit", "execution-plane-unit",
    "package-unit-suites", "hosted-mcp-wire-gate", "chat-hitl-held-turn-e2e",
    "chat-hitl-db-tiers-moment", "chat-hitl-db-tiers-object", "steps-browser"];
  const build = buildJob("build");
  assert.match(build, /run: node scripts\/ci\/ci-result-gate\.mjs/);
  const loops = buildJob("perpetual-loops-invariants");
  const run = loops.match(/^        run: \|\n((?:^          .*\n|^\n)+)/m)[1]
    .split("\n").map((line) => line.slice(10)).join("\n");
  for (const result of ["success", "failure", "cancelled", "skipped"]) {
    const needs = { ...detected("success"), ...Object.fromEntries(required.map((id) => [id, { result }])) };
    needs.detect.outputs.skip_feedback = "false";
    needs.detect.outputs.skip_steps_browser = "false";
    for (const cancelled of [false, true]) assert.equal(evaluate(condition(build), needs, cancelled), true);
    assert.equal(prerequisiteFailures(needs).length === 0, result === "success");
    const shards = { ...detected("success"), "perpetual-core": { result },
      "perpetual-extension-suites": { result: "success" } };
    for (const cancelled of [false, true]) assert.equal(evaluate(condition(loops), shards, cancelled), true);
    const rendered = run.replace(/\$\{\{ (.+?) \}\}/g, (_, expression) => String(evaluate(expression, shards)));
    const executed = spawnSync("bash", ["-c", rendered], { encoding: "utf8", timeout: 5000 });
    assert.equal(executed.status, result === "success" ? 0 : 1, executed.stderr);
  }
});

test("the build fan-in requires the step tests in a real browser whenever detect selects them", async () => {
  const { prerequisiteFailures } = await import("../ci-result-gate.mjs");
  const job = buildJob("steps-browser");
  assert.equal(condition(job), "needs.detect.outputs.skip_steps_browser != 'true'");
  assert.match(job, /^    runs-on: \$\{\{ fromJSON\(vars\.CI_RUNNER_E2E \|\| '"ubuntu-latest"'\) \}\}$/m);
  assert.match(job, /^          E2E_STEPS_UNIT_BROWSER: "1"$/m);
  // The page double runs first, and a browser leg that was skipped reds the job.
  assert.ok(job.indexOf("name: Step tests on the page double") > 0, "no page-double step");
  assert.ok(job.indexOf("name: Step tests on the page double") < job.indexOf("name: Install Playwright Chromium"));
  assert.match(job, /numPassedTests[\s\S]*c\.fullName\.includes\("\[browser\]"\)/);
  assert.match(buildJob("detect"), /^      skip_steps_browser: \$\{\{ steps\.impact\.outputs\.skip_steps_browser \}\}$/m);
  const fanIn = buildJob("build").match(/^    needs: \[([^\]]+)\]$/m)[1].split(",").map((id) => id.trim()).filter((id) => id !== "detect");
  assert.ok(fanIn.includes("steps-browser"), "the build fan-in does not need the job");
  const needs = (decision, result) => ({
    detect: { result: "success", outputs: { skip: "false", skip_feedback: "false", skip_runtime: "false", skip_image: "false", skip_steps_browser: decision } },
    ...Object.fromEntries(fanIn.map((id) => [id, { result: "success" }])),
    "steps-browser": { result },
  });
  assert.deepEqual(prerequisiteFailures(needs("true", "skipped")), []);
  assert.deepEqual(prerequisiteFailures(needs("false", "success")), []);
  for (const result of ["skipped", "failure", "cancelled", undefined]) {
    assert.ok(prerequisiteFailures(needs("false", result)).some((f) => f.startsWith("steps-browser:")), String(result));
  }
});

test("the inventory treats sole cancellation guards as required reporting, not intentional skips", async () => {
  const { deriveInventory, isConditional } = await import("../merge-readiness-inventory.mjs");
  for (const expression of ["always()", "${{ always() }}", "!cancelled()", "${{ !cancelled() }}",
    "${{  ! cancelled ( )  }}", "${{ !cancelled() && needs.detect.outputs.skip != 'true' }}"]) {
    assert.equal(isConditional(expression), expression.includes("&&"), expression);
    if (expression === "!cancelled()") continue; // YAML uses the expression wrapper for leading !.
    const text = `on:
  pull_request:
  merge_group:
jobs:
  verify:
    if: ${expression}
    runs-on: ubuntu-latest
    steps:
      - run: echo validation
`;
    const derived = deriveInventory([{ file: "fixture.yml", text }]);
    assert.equal(derived.expected.length, 1);
    assert.equal(derived.expected[0].skippable, expression.includes("&&"), expression);
  }
});

test("required cancellation-only contexts reject skipped and cancelled even when build is green", async () => {
  const { evaluateReadiness } = await import("../merge-readiness.mjs");
  const inventory = JSON.parse(readFileSync(new URL("../../../.github/merge-readiness.json", import.meta.url)));
  const required = ["Chat-HITL held-turn dev-runtime e2e", "RBAC authz unit tests", "RBAC browser e2e",
    "Chat-HITL real-DB tiers (lifecycle moment, extension tables)", "Chat-HITL real-DB tiers (object contract and the others)"];
  const green = inventory.expected.map((entry) => ({
    name: entry.context, app: entry.app, workflow: entry.workflow,
    workflowResolved: true, status: "completed", conclusion: "success",
  }));
  const verdict = (checks) => evaluateReadiness({
    inventory, checks, changedPaths: ["src/app/page.tsx"], eventName: "pull_request",
  });
  assert.equal(verdict(green).verdict, "PASS");
  for (const name of required) {
    assert.equal(inventory.expected.find((entry) => entry.context === name).skippable, false);
    for (const conclusion of ["skipped", "cancelled"]) {
      const result = verdict(green.map((check) => check.name === name ? { ...check, conclusion } : check));
      assert.equal(result.verdict, "FAIL", `${name}: ${conclusion}, all other contexts green`);
      assert.ok(result.failures.some((message) => message.includes(name)));
    }
  }
  assert.equal(inventory.expected.find((entry) => entry.context === "image").skippable, true);
  const intentional = green.map((check) => check.name === "image" ? { ...check, conclusion: "skipped" } : check);
  assert.equal(verdict(intentional).verdict, "PASS", "compound impact-selection guards keep their existing skip policy");
  const redAggregate = intentional.map((check) => check.name === "build" ? { ...check, conclusion: "failure" } : check);
  assert.equal(verdict(redAggregate).verdict, "FAIL", "intentional skips cannot hide a red required aggregate");
});

const repository = "org/repo";
const sha = "a".repeat(40);
const base = "c".repeat(40);
const run = {
  id: 17, created_at: "2026-09-10T12:00:00Z", head_sha: sha, event: "merge_group",
  status: "completed", conclusion: "success", path: ".github/workflows/build-image.yml",
  head_repository: { full_name: repository }, head_branch: `gh-readonly-queue/main/pr-7-${base}`,
};
const mainPush = { event: "push", ref: "refs/heads/main", repository, sha, before: base,
  workflowRef: "org/repo/.github/workflows/build-image.yml@refs/heads/main" };
const listing = (...runs) => async () => Response.json({ total_count: runs.length, workflow_runs: runs });

test("only a push to main looks up the exact queue commit and reports the newest successful run", async () => {
  const paths = [];
  const request = async (path) => {
    paths.push(path);
    return listing({ ...run, id: 18, path: run.path + "@refs/heads/main" }, run)();
  };
  for (const override of [{ ref: "refs/tags/v1" }, { ref: "refs/heads/topic" },
    { workflowRef: "org/repo/.github/workflows/e2e-app-suites.yml@refs/heads/main" },
    { workflowRef: undefined }, { workflowRef: "" },
    { event: "workflow_dispatch" }, { event: "pull_request" }, { event: "merge_group" }]) {
    const result = await groupTestResult({ ...mainPush, ...override, request });
    assert.equal(result.tested_in_group, false);
    assert.equal(result.group_run, "");
  }
  assert.deepEqual(paths, []);
  const result = await groupTestResult({ ...mainPush, request });
  assert.deepEqual(paths, [`/repos/org/repo/actions/workflows/build-image.yml/runs?head_sha=${sha}&event=merge_group&per_page=100`]);
  assert.equal(result.tested_in_group, true);
  assert.equal(result.group_run, "18");
  const recovered = await groupTestResult({ ...mainPush, request: listing(run,
    { ...run, id: 20, created_at: "2026-09-09T12:00:00Z", conclusion: "failure" }) });
  assert.equal(recovered.group_run, "17");
  assert.match(result.group_reason, /18/);
});

test("missing, incomplete, untrusted or unsuccessful queue evidence keeps the tests", async () => {
  const failed = { ...run, conclusion: "failure" };
  for (const [label, request] of Object.entries({
    absent: listing(), failed: listing(failed), cancelled: listing({ ...run, conclusion: "cancelled" }),
    unfinished: listing({ ...run, status: "in_progress" }),
    commit: listing({ ...run, head_sha: "b".repeat(40) }),
    workflow: listing({ ...run, path: run.path + ".other" }),
    emptyRef: listing({ ...run, path: run.path + "@" }),
    duplicate: listing(run, run),
    missingCount: async () => Response.json({ workflow_runs: [run] }),
    event: listing({ ...run, event: "push" }),
    branch: listing({ ...run, head_branch: `gh-readonly-queue/main-fork/pr-7-${base}` }),
    unnamedBase: listing({ ...run, head_branch: "gh-readonly-queue/main/pr-7" }),
    fork: listing({ ...run, head_repository: { full_name: "fork/repo" } }),
    newer: listing(run, { ...failed, id: 12, created_at: "2026-09-11T12:00:00Z" }),
    tie: listing({ ...failed, id: 19 }, run),
    malformed: listing(run, null), timestamp: listing({ ...run, created_at: "bad" }),
    missingId: listing({ ...run, id: undefined }),
    truncated: async () => Response.json({ total_count: 2, workflow_runs: [run] }),
    http: async () => Response.json({ total_count: 1, workflow_runs: [run] }, { status: 503 }),
    thrown: async () => { throw new Error("offline"); },
    timeout: async () => { throw new DOMException("timeout", "TimeoutError"); },
  })) {
    const result = await groupTestResult({ ...mainPush, request });
    assert.equal(result.tested_in_group, false, label);
    assert.equal(result.group_run, "", label);
    assert.ok(result.group_reason, label);
  }
});

test("queue evidence counts only when the queue compared with the base this push compares with", async () => {
  // A gate such as the schema migration gate judges the difference to a base.
  const other = await groupTestResult({ ...mainPush, before: "d".repeat(40), request: listing(run) });
  assert.equal(other.tested_in_group, false);
  assert.equal(other.group_run, "");
  assert.match(other.group_reason, /another base/);
  for (const before of [undefined, "", "0".repeat(40), base.slice(1)]) {
    const result = await groupTestResult({ ...mainPush, before, request: listing(run) });
    assert.equal(result.tested_in_group, false, String(before));
  }
});

test("counted queue evidence switches every skip output on except the image's; without it nothing changes", () => {
  const plan = selectCiImpact({ event: "push" });
  const unchanged = withQueueReuse(plan, { tested_in_group: false, group_run: "" });
  for (const [key, value] of Object.entries(plan)) assert.equal(unchanged[key], value, key);
  assert.equal(unchanged.skip_image, plan.skip_runtime);
  const reused = withQueueReuse(plan, { tested_in_group: true, group_run: "17" });
  const skips = Object.keys(reused).filter((key) => key === "skip" || key.startsWith("skip_"));
  assert.ok(skips.length > 6);
  for (const key of skips) assert.equal(reused[key], key === "skip_image" ? false : true, key);
  for (const value of ["true", "TRUE", 1, undefined]) {
    assert.equal(withQueueReuse(plan, { tested_in_group: value }).skip, false, String(value));
  }
});

// cinatra#3874: the real-database tiers that ran as steps of the held-turn job
// have jobs of their own. Each stays a step of a job that the `build` fan-in
// needs and whose failure the result gate refuses, so that none of them can
// leave the merge gate unnoticed.
const HELD_TURN_DB_TIERS = [
  "test:lifecycle-moment", "test:lent-action-grant", "test:named-agent-start", "test:run-window",
  "test:screen-fill", "test:server-owned-answer", "test:lifecycle-c-w3", "test:lifecycle-c-w2",
  "test:extension-tables", "test:lifecycle-c-w4", "test:run-folder", "test:lifecycle-c-w8",
  "test:widget-schedule-grant", "test:typed-schedule-adjust", "test:email-fanout-history",
];

test("each real-database tier runs outside the browser job, in a job the build fan-in needs", async () => {
  const { prerequisiteFailures } = await import("../ci-result-gate.mjs");
  const workflow = readFileSync(new URL("../../../.github/workflows/build-image.yml", import.meta.url), "utf8");
  const jobIds = [...workflow.slice(workflow.indexOf("\njobs:\n")).matchAll(/^  ([A-Za-z0-9_-]+):\s*$/gm)]
    .map((match) => match[1]);
  const fanIn = buildJob("build").match(/^    needs: \[([^\]]+)\]$/m)[1].split(",").map((id) => id.trim());
  // One entry per step; a comment line starts with `#` and matches none of the reads below.
  const steps = jobIds.flatMap((job) => buildJob(job).split(/^(?=      - )/m).slice(1).map((text) => ({ job, text })));

  // A step named `real-DB tier` cannot sit in the browser job or beside the
  // fan-in. The one job outside it is an expected check of its own.
  const named = steps.filter((step) => /^      - name: .*real-DB tier/m.test(step.text));
  assert.ok(named.length >= HELD_TURN_DB_TIERS.length, "no real-DB tier step was read");
  assert.deepEqual(named.filter((step) => step.job === "chat-hitl-held-turn-e2e").map((step) => step.job), [],
    "the browser job runs a real-DB tier");
  assert.deepEqual(named.filter((step) => step.job !== "extension-lifecycle-db-tests" && !fanIn.includes(step.job))
    .map((step) => step.job), [], "a real-DB tier runs in a job the build fan-in does not need");

  const needs = (failed) => ({
    detect: { result: "success", outputs: { skip: "false", skip_feedback: "false", skip_runtime: "false", skip_image: "false", skip_steps_browser: "false" } },
    ...Object.fromEntries(fanIn.filter((id) => id !== "detect").map((id) => [id, { result: id === failed ? "failure" : "success" }])),
  });
  for (const tier of HELD_TURN_DB_TIERS) {
    const runs = steps.filter((step) => step.text.split("\n").includes(`        run: pnpm ${tier}`));
    assert.equal(runs.length, 1, `${tier} must be run by exactly one step`);
    const [{ job, text }] = runs;
    assert.notEqual(job, "chat-hitl-held-turn-e2e", `${tier} is still in the browser job`);
    assert.ok(fanIn.includes(job), `the build fan-in does not need ${job}, which runs ${tier}`);
    assert.ok(prerequisiteFailures(needs(job)).some((failure) => failure.startsWith(`${job}:`)),
      `the result gate does not refuse a failed ${job}, which runs ${tier}`);
    assert.match(text, /^        if: \$\{\{ !cancelled\(\) && needs\.detect\.outputs\.skip_runtime != 'true' \}\}$/m, tier);
    assert.match(text, /^        shell: bash$/m, tier);
    // One worker: the files of a tier share one schema.
    assert.match(buildJob(job), /^      VITEST_MAX_WORKERS: "1"$/m, job);
  }
});
