// Merge-queue trigger coverage for the required callers and the two
// path-filtered suites (engineering#658 item 1).
//
// A GitHub merge-queue candidate runs its checks under the `merge_group`
// event. A required context whose workflow does not trigger on that event
// never reports on the candidate and the queue entry hangs forever. The
// sibling guard (merge-group-coverage-guard.mjs) enforces this for the
// contexts in its committed branch-protection mirror; the four callers below
// are required on `main` but are NOT resolvable through that mirror today
// (the toast-banner caller shares its job name with the reusable workflow it
// calls, which the guard fails closed on as ambiguous), so their coverage is
// pinned here instead — file by file, on the parser the guard already owns.
//
// The two path-filtered suites are pinned here too: GitHub does not apply a
// `paths:` filter to a `merge_group` event, so each carries its changed-path
// detection INSIDE the workflow and must end on a deterministic conclusion —
// never a skipped required check.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

import { BUILD_ONLY_HEAD_CONDITION } from "../build-only-heads.mjs";
import { selectCiImpact, withQueueReuse } from "../ci-impact.mjs";
import { prerequisiteFailures } from "../ci-result-gate.mjs";
import { parseTriggers } from "../merge-group-coverage-guard.mjs";
import { decide } from "../merge-group-path-select.mjs";

const REPO_ROOT = path.resolve(fileURLToPath(import.meta.url), "..", "..", "..", "..");
const read = (file) => fs.readFileSync(path.join(REPO_ROOT, ".github", "workflows", file), "utf8");

/**
 * A job-level condition on a line of its own: the job's own condition, joined
 * with the condition that skips a build-only head (cinatra#3890).
 */
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const jobIf = (own) =>
  new RegExp(`^ {4}if: ${escapeRegExp(`\${{ (${own}) && ${BUILD_ONLY_HEAD_CONDITION} }}`)}$`, "m");

/** Whole-line YAML comments are invisible: a commented-out trigger is not one. */
const uncommented = (text) =>
  text
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");

const REQUIRED_CALLERS = [
  "actions-pinned-gate.yml",
  "gitignore-gate.yml",
  "secret-scan-gate.yml",
  "toast-banner-gate.yml",
];

const PATH_FILTERED_SUITES = ["design-visual-verify.yml", "execution-plane-e2e.yml"];

describe("the required callers report on a merge-queue candidate", () => {
  for (const file of REQUIRED_CALLERS) {
    it(`${file} triggers on merge_group and on pull_request`, () => {
      const triggers = parseTriggers(read(file));
      expect(triggers, `${file}: no parseable top-level on:`).not.toBeNull();
      expect(triggers).toContain("merge_group");
      expect(triggers).toContain("pull_request");
    });
  }
});

describe("secret scanning receives the queue's own base and head", () => {
  const TEXT = uncommented(read("secret-scan-gate.yml"));

  it("reads merge_group.base_sha / head_sha on the queue event", () => {
    expect(TEXT).toMatch(/base_sha:.*github\.event\.merge_group\.base_sha/);
    expect(TEXT).toMatch(/head_sha:.*github\.event\.merge_group\.head_sha/);
  });

  it("still reads the pull request's own base and head on a pull_request run", () => {
    expect(TEXT).toMatch(/base_sha:.*github\.event\.pull_request\.base\.sha/);
    expect(TEXT).toMatch(/head_sha:.*github\.event\.pull_request\.head\.sha/);
  });

  it("keeps the permanent path exclusion untouched", () => {
    expect(TEXT).toContain("extra_args: --exclude-paths=.trufflehog-exclude");
  });
});

describe("the path-filtered suites detect the changed paths themselves", () => {
  for (const file of PATH_FILTERED_SUITES) {
    it(`${file} triggers on merge_group`, () => {
      expect(parseTriggers(read(file))).toContain("merge_group");
    });
  }

  it("design-visual-verify binds its selection and its ratchet to the queue's base", () => {
    const TEXT = uncommented(read("design-visual-verify.yml"));
    expect(TEXT).toMatch(/DESIGN_SELECT_DIFF_BASE:.*github\.event\.merge_group\.base_sha/);
    expect(TEXT).toMatch(/DESIGN_SELECT_DIFF_BASE:.*github\.event\.pull_request\.base\.sha/);
    expect(TEXT).toMatch(/BASE_SHA:.*github\.event\.merge_group\.base_sha/);
    expect(TEXT).toMatch(/BASE_SHA:.*github\.event\.pull_request\.base\.sha/);
  });

  it("design-visual-verify concludes on an always-running verdict job", () => {
    const TEXT = uncommented(read("design-visual-verify.yml"));
    expect(TEXT).toMatch(/^ {2}verdict:$/m);
    expect(TEXT).toMatch(jobIf("always()"));
  });

  it("execution-plane-e2e gates its discovery on an in-workflow path selection", () => {
    const TEXT = uncommented(read("execution-plane-e2e.yml"));
    expect(TEXT).toMatch(/^ {2}select:$/m);
    expect(TEXT).toContain("node scripts/ci/merge-group-path-select.mjs");
    expect(TEXT).toMatch(jobIf("needs.select.outputs.applies == 'true'"));
    // The verdict never reports a healthy tier on a group the selection let
    // through: every battery guard is conditioned on the selection saying yes.
    expect(TEXT).toMatch(/needs\.select\.outputs\.applies == 'true' &&/);
  });
});

// cinatra#6868: the agent validation reads the combined tree, so it runs on a
// queue candidate too, but only on one that touches what it reads.
describe("the agent validation on a merge-queue candidate", () => {
  const FILE = ".github/workflows/validate-agents.yml";
  const workflow = parseYaml(read("validate-agents.yml"));
  const VALIDATIONS = ["validate-shape", "validate-runtime-invariants", "validate-wayflow-mount"];
  const SHA = "a".repeat(40);

  it("triggers on merge_group, for every group", () => {
    expect(Object.hasOwn(workflow.on, "merge_group")).toBe(true);
    expect(workflow.on.merge_group).toBeNull();
  });

  it("asks the shared path selector first, and every validation job follows its answer", () => {
    const step = workflow.jobs.select?.steps.find((s) => s.id === "select");
    expect(step?.run).toBe("node scripts/ci/merge-group-path-select.mjs");
    expect(step.env).toEqual({
      MERGE_GROUP_SELECT_WORKFLOW: FILE,
      MERGE_GROUP_BASE_SHA: "${{ github.event.merge_group.base_sha }}",
      MERGE_GROUP_HEAD_SHA: "${{ github.event.merge_group.head_sha }}",
    });
    expect(Object.keys(workflow.jobs).sort()).toEqual(["select", ...VALIDATIONS].sort());
    for (const id of VALIDATIONS) {
      expect(workflow.jobs[id].needs, id).toEqual(["select"]);
      expect(workflow.jobs[id].if, id).toBe(
        `\${{ (needs.select.outputs.applies == 'true') && ${BUILD_ONLY_HEAD_CONDITION} }}`,
      );
    }
  });

  it("selects a group that moves a lock file or the selector, and not one that touches only docs", () => {
    const appliesFor = (file) =>
      decide(
        { GITHUB_EVENT_NAME: "merge_group", MERGE_GROUP_SELECT_WORKFLOW: FILE, MERGE_GROUP_BASE_SHA: SHA, MERGE_GROUP_HEAD_SHA: SHA },
        (args) => (args[0] === "diff" ? `${file}\n` : ""),
      ).applies;
    expect(appliesFor("cinatra-dev-extensions.lock.json")).toBe(true);
    expect(appliesFor("docker/wayflow/agent_loader.py")).toBe(true);
    expect(appliesFor("scripts/ci/merge-group-path-select.mjs")).toBe(true);
    expect(appliesFor("docs/README.md")).toBe(false);
  });

  it("compares the pins with the group's own base, which no push field carries", () => {
    const step = workflow.jobs["validate-shape"].steps.find((s) => s.env?.PIN_BASE !== undefined);
    // The expression holds only field names, one string, `==`, `&&` and `||`, which read the same here.
    const pinBase = (event) => {
      const code = step.env.PIN_BASE.replace(/^\$\{\{|\}\}$/g, "").replace(/github\.([a-z_.]+)/g, (_, key) => JSON.stringify(event[key] ?? ""));
      return new Function(`return ${code};`)();
    };
    expect(pinBase({ event_name: "merge_group", "event.merge_group.base_sha": SHA })).toBe(SHA);
    expect(pinBase({ event_name: "pull_request" })).toBe("HEAD^1");
    expect(pinBase({ event_name: "push", "event.before": SHA })).toBe(SHA);
    expect(pinBase({ event_name: "merge_group" })).toBe("");
  });
});

// The steps that choose a gate's comparison base from the event, wherever a
// workflow has one. Each is run with the event's values filled in.
describe("a gate's comparison base follows the event", () => {
  const LADDER = /^ *if \[ -n "\$\{\{ github\.event\.pull_request\.base\.ref \}\}" \]; then\n[\s\S]*?^ *fi$/gm;
  const ladders = fs.readdirSync(path.join(REPO_ROOT, ".github", "workflows"))
    .filter((file) => /\.ya?ml$/.test(file))
    .flatMap((file) => (read(file).match(LADDER) ?? []).map((text, i) => ({ file, name: `${file}, base step ${i + 1}`, text })));
  const baseFor = (text, event) =>
    execFileSync("bash", ["-c", `${text.replace(/\$\{\{ github\.event\.([a-z_.]+) \}\}/g, (_, key) => event[key] ?? "")}\nprintf %s "$base"`], { encoding: "utf8" });
  const SHA = "a".repeat(40);

  it("finds the base steps of the gate workflows", () => {
    expect([...new Set(ladders.map((l) => l.file))]).toEqual(expect.arrayContaining(["build-image.yml", "gates.yml"]));
    expect(ladders.filter((l) => l.file === "build-image.yml")).toHaveLength(2);
  });
  for (const { name, text } of ladders) {
    it(`${name}: a merge group is compared with its own base, not with the branch`, () => {
      expect(baseFor(text, { "merge_group.base_sha": SHA })).toBe(SHA);
      expect(baseFor(text, { "pull_request.base.ref": "main" })).toBe("origin/main");
      expect(baseFor(text, { before: SHA })).toBe(SHA);
    });
  }
});

// cinatra#6874: a push to main reuses the queue's test result. The decision
// stands once, in the `detect` job. The conditions below are compared as whole
// strings with what is recorded here; nothing evaluates them. A change to one of
// them needs this record changed on purpose.
describe("queue reuse in the main build", () => {
  const workflow = parseYaml(read("build-image.yml"));
  const { jobs } = workflow;
  // The only places that read the queue's answer: `detect` declares its two
  // outputs, and the build job hands every result and output it waits on to its
  // gate script.
  const READS_OF_THE_ANSWER = [
    "jobs.detect.outputs.tested_in_group",
    "jobs.detect.outputs.group_run",
    "jobs.build.steps.Gate every selected prerequisite and explain intentional skips.env.CI_NEEDS",
  ];
  // Jobs with a condition of their own: the image path, the three jobs that
  // start on every candidate and then follow a skip output step by step, and
  // the release jobs.
  const OWN_CONDITION = ["detect", "image", "build", "publish-nonrelease-image",
    "chat-hitl-held-turn-e2e", "e2e-rbac", "rbac-authz-unit",
    "create-release", "publish-release-image", "release-dispatch", "upgrade-proof"];
  // Every other job carries one of these, each of which follows a skip output.
  const FOLLOWS_A_SKIP_OUTPUT = [
    "${{ needs.detect.outputs.skip != 'true' }}",
    "${{ needs.detect.outputs.skip_unit != 'true' }}",
    "${{ needs.detect.outputs.skip_feedback != 'true' }}",
    "${{ needs.detect.outputs.skip_steps_browser != 'true' }}",
    "${{ !cancelled() && (needs.detect.result != 'success' || needs.detect.outputs.skip != 'true') }}",
    "${{ always() && (needs.detect.result != 'success' || needs.detect.outputs.skip != 'true') }}",
    "${{ github.event_name != 'pull_request' && needs.detect.outputs.skip_runtime != 'true' }}",
    "${{ always() && github.event_name != 'pull_request' && needs.detect.outputs.skip_runtime != 'true' }}",
  ];
  const IMAGE_CONDITION = "${{ !cancelled() && (needs.detect.result != 'success' || needs.detect.outputs.skip_image != 'true') }}";
  // The steps that build the image and boot it, with their condition (none).
  const IMAGE_STEPS = {
    "Build image (load for prod-boot e2e)": undefined,
    "Prod-boot e2e — boot the core without private extensions": undefined,
  };
  const PUBLISH_CONDITION = "${{ !cancelled() && needs.build.result == 'success' && ((github.event_name == 'push' && !startsWith(github.ref, 'refs/tags/v')) || github.event_name == 'workflow_dispatch') }}";

  const detectOutputs = (counted) => {
    const outputs = withQueueReuse(selectCiImpact({ event: "push" }), { tested_in_group: counted, group_run: counted ? "17" : "" });
    return Object.fromEntries(Object.entries(jobs.detect.outputs).map(([name, value]) => {
      const key = /^\$\{\{ steps\.impact\.outputs\.(\w+) \}\}$/.exec(value)?.[1];
      expect(key, name).toBeTruthy();
      return [name, String(outputs[key])];
    }));
  };

  // The places of a workflow whose expression reads the answer, in every value
  // of it. An `if` is an expression as a whole; in any other value only what
  // stands between ${{ and }} is one.
  const READS = /\b(?:tested_in_group|group_run)\b|\btoJSON\(\s*needs\b/;
  const readers = (value, place = []) => {
    if (value && typeof value === "object") {
      return Object.entries(value).flatMap(([key, inner]) =>
        readers(inner, [...place, Array.isArray(value) ? (inner?.name ?? key) : key]));
    }
    const text = String(value);
    const expressions = place.at(-1) === "if" ? [text] : (text.match(/\$\{\{[\s\S]*?\}\}/g) ?? []);
    return expressions.some((expression) => READS.test(expression)) ? [place.join(".")] : [];
  };

  it("reads the queue's answer in the recorded places only", () => {
    expect(readers(workflow)).toEqual(READS_OF_THE_ANSWER);
  });

  it("turns red for a run script that reads the answer", () => {
    const planted = structuredClone(workflow);
    planted.jobs.test.steps.push({ name: "planted", run: 'test -z "${{ needs.detect.outputs.group_run }}"' });
    expect(readers(planted)).toContain("jobs.test.steps.planted.run");
    expect(readers(planted)).not.toEqual(READS_OF_THE_ANSWER);
  });

  it("sees a read in a condition or in any expression, and none in plain text", () => {
    const sample = parseYaml([
      "jobs:",
      "  a:",
      "    if: needs.detect.outputs.group_run != ''",
      "    environment: ${{ needs.detect.outputs.group_run }}",
      "    strategy: { matrix: { x: \"${{ toJSON(needs) }}\" } }",
      "    env: { NOTE: tested_in_group is only mentioned }",
      "    steps:",
      "      - name: Explain tested_in_group",
      "        run: echo group_run",
      "      - name: Report ${{ needs.detect.outputs.group_run }}",
      "        if: ${{ needs.detect.outputs.tested_in_group != 'true' }}",
      "        run: exit 0",
      "      - uses: owner/action@v1",
      "        with: { answer: \"${{ needs['detect'].outputs['group_run'] }}\" }",
    ].join("\n"));
    const step = "jobs.a.steps.Report ${{ needs.detect.outputs.group_run }}";
    expect(readers(sample)).toEqual(["jobs.a.if", "jobs.a.environment", "jobs.a.strategy.matrix.x",
      `${step}.name`, `${step}.if`, "jobs.a.steps.2.with.answer"]);
  });

  it("gives every job without a condition of its own one that follows a skip output", () => {
    for (const [id, job] of Object.entries(jobs)) {
      if (!OWN_CONDITION.includes(id)) expect(FOLLOWS_A_SKIP_OUTPUT, id).toContain(job.if);
    }
  });

  it("builds and boots the image under the recorded conditions only", () => {
    expect(jobs.image.if).toBe(IMAGE_CONDITION);
    for (const [name, condition] of Object.entries(IMAGE_STEPS)) {
      const found = jobs.image.steps.filter((step) => step.name === name);
      expect(found, name).toHaveLength(1);
      expect(found[0].if, name).toBe(condition);
    }
  });

  it("publishes under exactly the recorded condition", () => {
    expect(jobs["publish-nonrelease-image"].needs).toBe("build");
    expect(jobs["publish-nonrelease-image"].if).toBe(PUBLISH_CONDITION);
  });

  it("the build job accepts the reused skips and no other failure", () => {
    const needs = Object.fromEntries(jobs.build.needs.map((id) => [id, { result: "skipped" }]));
    needs.detect = { result: "success", outputs: detectOutputs(true) };
    needs.image.result = "success";
    needs["chat-hitl-held-turn-e2e"].result = "success";
    expect(prerequisiteFailures(needs)).toEqual([]);
    for (const [id, result] of [["test", "failure"], ["chat-hitl-held-turn-e2e", "cancelled"], ["image", "skipped"], ["image", "failure"]]) {
      expect(prerequisiteFailures({ ...needs, [id]: { result } }), `${id} ${result}`).not.toEqual([]);
    }
    expect(prerequisiteFailures({ ...needs, detect: { result: "success", outputs: detectOutputs(false) } })).not.toEqual([]);
  });

  it("a merge group run compares with its base or is red", () => {
    const scripts = Object.values(jobs).flatMap((job) => (job.steps ?? []).filter((step) => step.id === "base").map((step) => step.run));
    expect(scripts).toHaveLength(2);
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ci-base-"));
    try {
      const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid",
        "-c", "commit.gpgsign=false", ...args], { cwd: directory, encoding: "utf8" }).trim();
      git("init", "-q");
      git("commit", "-q", "--allow-empty", "-m", "base");
      const present = git("rev-parse", "HEAD");
      git("commit", "-q", "--allow-empty", "-m", "head");
      const head = git("rev-parse", "HEAD");
      const output = path.join(directory, "output");
      const run = (script, event) => {
        const values = { "github.event_name": event.name, "github.event.pull_request.base.ref": "",
          "github.event.merge_group.base_sha": event.base ?? "", "github.event.before": event.before ?? "" };
        const rendered = script.replace(/\$\{\{ ([\w.]+) \}\}/g, (all, name) => values[name] ?? all);
        expect(rendered, "an expression this test does not know").not.toContain("${{");
        fs.writeFileSync(output, "");
        const done = spawnSync("bash", ["-e", "-c", rendered], { cwd: directory, encoding: "utf8",
          env: { ...process.env, GITHUB_OUTPUT: output } });
        return { status: done.status, output: fs.readFileSync(output, "utf8") };
      };
      for (const script of scripts) {
        expect(run(script, { name: "merge_group", base: present })).toEqual({ status: 0, output: `base=${present}\n` });
        for (const base of ["", "e".repeat(40)]) {
          const refused = run(script, { name: "merge_group", base, before: present });
          expect(refused.status, base).not.toBe(0);
          expect(refused.output).toBe("");
        }
        // A push is as before: its base, or this commit when it cannot be found.
        expect(run(script, { name: "push", before: present }).output).toBe(`base=${present}\n`);
        expect(run(script, { name: "push", before: "e".repeat(40) }).output).toBe(`base=${head}\n`);
      }
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});
