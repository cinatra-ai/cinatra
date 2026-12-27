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
import { runInNewContext } from "node:vm";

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
// stands once, in the `detect` job; everything below reads the workflow with
// the YAML parser.
describe("queue reuse in the main build", () => {
  const { jobs } = parseYaml(read("build-image.yml"));
  // The only place of the workflow that names the queue's answer.
  const NAMES_THE_ANSWER = ["detect.outputs.tested_in_group"];
  // Jobs that start on every candidate; under reuse their steps only report it.
  const START_AND_ONLY_REPORT = ["chat-hitl-held-turn-e2e", "e2e-rbac", "rbac-authz-unit"];
  // Never switched off by the queue's answer.
  const ALWAYS_WORK = ["detect", "image", "build", "publish-nonrelease-image"];
  const RELEASE_ONLY = ["create-release", "publish-release-image", "release-dispatch", "upgrade-proof"];

  const detectOutputs = (counted) => {
    const outputs = withQueueReuse(selectCiImpact({ event: "push" }), { tested_in_group: counted, group_run: counted ? "17" : "" });
    return Object.fromEntries(Object.entries(jobs.detect.outputs).map(([name, value]) => {
      const key = /^\$\{\{ steps\.impact\.outputs\.(\w+) \}\}$/.exec(value)?.[1];
      expect(key, name).toBeTruthy();
      return [name, String(outputs[key])];
    }));
  };
  const onMain = (counted) => ({
    needs: { detect: { result: "success", outputs: detectOutputs(counted) }, build: { result: "success" } },
    github: { event_name: "push", ref: "refs/heads/main", repository: "cinatra-ai/cinatra" },
    steps: new Proxy({}, { get: () => ({ outcome: "success", outputs: {} }) }),
    runner: { environment: "github-hosted" },
    always: () => true,
    cancelled: () => false,
    startsWith: (text, prefix) => String(text).startsWith(prefix),
  });
  const holds = (condition, context) =>
    condition === undefined || Boolean(runInNewContext(String(condition).trim().replace(/^\$\{\{|\}\}$/g, ""), context));
  const started = (context) => Object.keys(jobs).filter((id) => holds(jobs[id].if, context)).sort();

  it("names the queue's answer in one place only, never in a condition", () => {
    const found = [];
    const walk = (value, place) => {
      if (typeof value === "string") {
        if (value.includes("tested_in_group")) found.push(place);
      } else if (value && typeof value === "object") {
        for (const [key, inner] of Object.entries(value)) walk(inner, `${place}.${key}`);
      }
    };
    for (const [id, job] of Object.entries(jobs)) walk(job, id);
    expect(found).toEqual(NAMES_THE_ANSWER);
  });

  it("under counted evidence no job tests anything, and the image is still built", () => {
    const context = onMain(true);
    expect(started(context)).toEqual([...ALWAYS_WORK, ...START_AND_ONLY_REPORT].sort());
    for (const id of START_AND_ONLY_REPORT) {
      const running = jobs[id].steps.filter((step) => holds(step.if, context));
      expect(running.map((step) => [step.uses, /^\s*echo /.test(step.run ?? "")]), id).toEqual([[undefined, true]]);
      for (const service of Object.values(jobs[id].services ?? {})) {
        expect(runInNewContext(String(service.image).replace(/^\$\{\{|\}\}$/g, ""), context), id).toBe("");
      }
    }
    for (const step of jobs.image.steps.slice(1)) expect(String(step.if ?? "")).not.toContain("needs.detect.outputs");
  });

  it("without counted evidence every job of a push to main starts, the releases aside", () => {
    expect(started(onMain(false))).toEqual(Object.keys(jobs).filter((id) => !RELEASE_ONLY.includes(id)).sort());
  });

  it("the build job accepts the reused skips, and only a successful build publishes", () => {
    const needs = Object.fromEntries(jobs.build.needs.map((id) => [id, { result: "skipped" }]));
    needs.detect = onMain(true).needs.detect;
    needs.image.result = "success";
    needs["chat-hitl-held-turn-e2e"].result = "success";
    expect(prerequisiteFailures(needs)).toEqual([]);
    for (const [id, result] of [["test", "failure"], ["chat-hitl-held-turn-e2e", "cancelled"], ["image", "skipped"], ["image", "failure"]]) {
      expect(prerequisiteFailures({ ...needs, [id]: { result } }), `${id} ${result}`).not.toEqual([]);
    }
    expect(prerequisiteFailures({ ...needs, detect: onMain(false).needs.detect })).not.toEqual([]);
    const publishes = (result) => holds(jobs["publish-nonrelease-image"].if, { ...onMain(true), needs: { build: { result } } });
    expect(publishes("success")).toBe(true);
    for (const result of ["failure", "cancelled", "skipped", undefined]) expect(publishes(result), String(result)).toBe(false);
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
