// Path-guarded pull-request workflows — cinatra#3508.
//
// A pull-request workflow whose jobs read a bounded set of files runs those
// jobs only when the pull request touched something they read: a first
// `changes` job (the repository's own dorny/paths-filter pin) publishes one
// boolean per heavy job group, and every heavy job carries `needs:` on that
// job plus an `if:` on one of its outputs. A job skipped that way reports
// `skipped`, which branch protection counts as passing, so the required
// contexts keep concluding — unlike a `paths:` trigger filter, which leaves a
// required context "Expected" forever because the workflow never runs.
//
// This guard pins that SHAPE, file by file:
//
//   1. every conditional workflow carries a changed-path detector job at the
//      repository's own action pin, and every one of its filter lists covers a
//      change to the workflow files themselves, so editing a workflow always
//      runs it in full;
//   2. every other job in those workflows is gated on that detector — at job
//      level, at step level (the green-stub shape the required contexts use),
//      or transitively through a job that is — except the jobs listed here as
//      tree-wide, each with the reason its reading is the whole tree;
//   3. the four gates the `main` ruleset requires carry NO such guard: their
//      reading is the whole tree and they must run on every push.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

import { splitBuildOnlyHeadGuard } from "../build-only-heads.mjs";
import { selectCiImpact } from "../ci-impact.mjs";
import { parseTriggers } from "../merge-group-coverage-guard.mjs";
// The workflow file the skills-drift check is called from is named through the
// derivation's own exported path constant ("exported so callers/tests need no
// literal"), so this file keeps no second copy of that name.
import { GATE_CALLER as SKILLS_DRIFT_GATE_CALLER } from "../skills-drift-watched-packages.mjs";

const REPO_ROOT = path.resolve(fileURLToPath(import.meta.url), "..", "..", "..", "..");
const WORKFLOWS_DIR = path.join(REPO_ROOT, ".github", "workflows");

/** The repository's OWN changed-files action pin — the only one allowed. */
const PATHS_FILTER_PIN = "dorny/paths-filter@ceb8a2b8f2d89434be7ff52d3de7ec3738c5cc9d";

/** Job ids that carry a workflow's changed-path detection. */
const IMPACT_DETECTOR = "run: node scripts/ci/ci-impact.mjs";
const DETECTOR_IDS = ["changes", "detect", "changed-paths"];

/**
 * The workflows whose heavy jobs are conditional on the changed paths. Each
 * must carry a detector job; every other job in it must be gated on that
 * detector unless it is listed in TREE_WIDE_JOBS below.
 */
const CONDITIONAL = [
  "build-image.yml",
  "codeql.yml",
  "crm-migration-gate.yml",
  "dashboard-live-verify.yml",
  "e2e-app-suites.yml",
  "gates.yml",
  "knip-report.yml",
  "org-write-boundary-gate.yml",
  "works-after-proof.yml",
  "wp-drupal-rename-gate.yml",
  "wp-drupal-uat.yml",
];

/**
 * Jobs inside a conditional workflow that stay unconditional, and why. Each is
 * asserted to carry NO detector guard, so an exemption cannot be taken
 * silently: it is either listed here with its reason or it is guarded.
 */
const TREE_WIDE_JOBS = {
  "gates.yml": {
    gates: "pure-node micro-gates: the product-tree hygiene guard reads `git ls-files` and the docs-tree guard reads docs/ — the whole tracked tree is its input",
    "design-pin-drift": "reads the pull request's own touched-path set against the design pin maps — every path is its input",
    "design-pin-freshness": "sibling of design-pin-drift on the same touched-path set",
    "design-anchor-resolution": "sibling of design-pin-drift on the same touched-path set",
  },
};

/**
 * Workflows outside the ruleset four that stay unconditional too, each with the
 * reason the pull request's file set does not predict them. Asserted so an
 * omission from CONDITIONAL is a recorded decision, never an oversight.
 */
const CALLER_CONTEXT_REASON =
  "a reusable-workflow caller whose `<caller> / <called>` context branch protection requires: a SKIPPED caller posts no such check run at all, so a path guard here leaves the required context waiting forever";

const UNCONDITIONAL = {
  [path.basename(SKILLS_DRIFT_GATE_CALLER)]: CALLER_CONTEXT_REASON,
  "toast-banner-gate.yml": CALLER_CONTEXT_REASON,
  "ui-design-system-gate.yml": CALLER_CONTEXT_REASON,
  "secrets-required-gate.yml":
    "a live-config drift probe: it reads the repository's configured secrets against the pinned manifest, never a file in the diff, so no path list could predict when it must run",
  "truthful-attribution-gate.yml": "reads the candidate's commit records, not the tree",
  "merge-readiness.yml": "reads the candidate's own check runs, not the tree",
  "design-record-grammar.yml":
    "reads the pull request body against the branch's pin, and must run again when the body is edited, which changes no file",
};

/** The gates the `main` ruleset requires: unconditional, whole-tree readers. */
const RULESET_GATES = [
  "actions-pinned-gate.yml",
  "gitignore-gate.yml",
  "source-leak-gate.yml",
  "secret-scan-gate.yml",
];

const read = (file) => fs.readFileSync(path.join(WORKFLOWS_DIR, file), "utf8");
const workflowFiles = () => fs.readdirSync(WORKFLOWS_DIR).filter((f) => /\.ya?ml$/.test(f));

/** Split a workflow's `jobs:` block into {job id -> the job's own lines}. */
function parseJobBlocks(text) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => /^jobs:\s*(#.*)?$/.test(l));
  const jobs = new Map();
  if (start === -1) return jobs;
  let current = null;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() !== "" && /^\S/.test(line)) break; // next top-level section
    const head = line.match(/^ {2}(['"]?)([A-Za-z_][\w-]*)\1:\s*(#.*)?$/);
    if (head) {
      current = [];
      jobs.set(head[2], current);
      continue;
    }
    if (current) current.push(line);
  }
  return new Map([...jobs].map(([id, body]) => [id, body.join("\n")]));
}

/** The job-level `if:` (jobs are two-space keys, so their own keys are four). */
const jobIf = (body) => body.match(/^ {4}if:\s*(.+)$/m)?.[1]?.trim() ?? null;

/** The job-level `needs:`, inline (`a`) or flow-list (`[a, b]`) form. */
function jobNeeds(body) {
  const inline = body.match(/^ {4}needs:\s*(.+)$/m);
  if (!inline) return [];
  const value = inline[1].trim().replace(/\s+#.*$/, "");
  const raw = value.startsWith("[") ? value.replace(/^\[|\]$/g, "").split(",") : [value];
  return raw.map((s) => s.trim().replace(/^['"]|['"]$/g, "")).filter(Boolean);
}

/** The `filters: |` block of a detector job, as {key -> path globs}. */
function filterLists(body) {
  const head = body.match(/^( +)filters:\s*\|\s*$/m);
  if (!head) return null;
  const blockIndent = head[1].length;
  const rest = body.slice(head.index + head[0].length).split("\n").slice(1);
  const lists = new Map();
  let key = null;
  for (const line of rest) {
    if (line.trim() === "") continue;
    const indent = line.match(/^ */)[0].length;
    if (indent <= blockIndent) break;
    if (line.trim().startsWith("#")) continue;
    const keyLine = line.match(/^ +([A-Za-z_][\w-]*):\s*$/);
    if (keyLine) {
      key = keyLine[1];
      lists.set(key, []);
      continue;
    }
    const item = line.match(/^\s*-\s*'([^']*)'\s*$/) ?? line.match(/^\s*-\s*"([^"]*)"\s*$/);
    if (item && key) lists.get(key).push(item[1]);
  }
  return lists;
}

/**
 * A list covers a change to the workflow files when it names them explicitly
 * (`.github/workflows/**` or this workflow's own file) or is a catch-all whose
 * negations cannot exclude a workflow file.
 */
function coversWorkflowFiles(globs, file) {
  if (globs.includes(".github/workflows/**")) return true;
  if (globs.includes(`.github/workflows/${file}`)) return true;
  const negations = globs.filter((g) => g.startsWith("!"));
  return globs.includes("**") && !negations.some((g) => /\.github|\.ya?ml/.test(g));
}

/** The detector jobs of a workflow: a job id we know, running the pinned action. */
function detectorsOf(jobs) {
  return [...jobs]
    .filter(([id, body]) => DETECTOR_IDS.includes(id) && (body.includes("dorny/paths-filter@") || body.includes(IMPACT_DETECTOR)))
    .map(([id]) => id);
}

/** A job reads a detector's outputs (job-level `if:` or any step's own `if:`). */
const readsDetector = (body, detectors) =>
  detectors.some((d) => new RegExp(`needs(?:\\.${d}\\b|\\['${d}'\\]|\\["${d}"\\])`).test(body));

/** A job that only ever runs outside a pull request needs no path guard. */
function eventScoped(body) {
  // The build-only heads condition (cinatra#3890) names the pull request's
  // head repository on every job; only the job's own condition beside it says
  // which events the job runs on.
  const split = splitBuildOnlyHeadGuard(jobIf(body));
  const guard = split.carries ? split.existing : jobIf(body);
  return Boolean(guard) && guard.includes("github.event_name") && !guard.includes("pull_request");
}

function isGuarded(id, jobs, detectors, seen = new Set()) {
  if (seen.has(id)) return false;
  seen.add(id);
  const body = jobs.get(id);
  if (body === undefined) return false;
  if (detectors.includes(id)) return true;
  if (eventScoped(body)) return true;
  const needs = jobNeeds(body);
  if (needs.some((n) => detectors.includes(n)) && readsDetector(body, detectors)) return true;
  // The transitive arm must not walk INTO a detector: a job that merely
  // declares `needs: [changes]` and reads none of its outputs runs on every
  // pull request, and the direct arm above already covers the real shape.
  return needs.some((n) => !detectors.includes(n) && isGuarded(n, jobs, detectors, seen));
}

describe("every conditional pull-request workflow carries its changed-path detector", () => {
  for (const file of CONDITIONAL) {
    const text = read(file);
    const jobs = parseJobBlocks(text);
    const detectors = detectorsOf(jobs);

    it(`${file} triggers on pull_request`, () => {
      expect(parseTriggers(text), `${file}: no parseable top-level on:`).toContain("pull_request");
    });

    it(`${file} has a changed-path detector job at the repository's action pin`, () => {
      expect(
        detectors,
        `${file}: no \`changes\` job running ${PATHS_FILTER_PIN} — its heavy jobs would run on every push`,
      ).not.toHaveLength(0);
      for (const id of detectors) {
        const body = jobs.get(id);
        if (body.includes(IMPACT_DETECTOR)) {
          expect(["build-image.yml", "e2e-app-suites.yml"]).toContain(file);
          expect(body).toContain("GITHUB_TOKEN: ${{ github.token }}");
          expect(body).toContain("pull-requests: read");
        } else {
          expect(body, `${file}: detector must use the repository's own pin`).toContain(PATHS_FILTER_PIN);
        }
      }
    });

    it(`${file} keeps every filter list covering a change to the workflow files`, () => {
      for (const id of detectors) {
        if (jobs.get(id).includes(IMPACT_DETECTOR)) {
          const selected = selectCiImpact({ event: "pull_request", files: [`.github/workflows/${file}`] });
          expect(selected.skip_runtime).toBe(false);
          expect(selected.skip_feedback).toBe(false);
          expect(selected.skip_notifications).toBe(false);
          continue;
        }
        const lists = filterLists(jobs.get(id));
        expect(lists, `${file}: job \`${id}\` has no \`filters: |\` block`).not.toBeNull();
        expect([...lists.keys()], `${file}: job \`${id}\` declares no filter key`).not.toHaveLength(0);
        for (const [key, globs] of lists) {
          expect(
            coversWorkflowFiles(globs, file),
            `${file}: filter \`${key}\` does not cover a workflow-file change — editing ${file} would not run it`,
          ).toBe(true);
        }
      }
    });

    it(`${file} gates every other job on the detector`, () => {
      const exempt = TREE_WIDE_JOBS[file] ?? {};
      for (const [id] of jobs) {
        if (detectors.includes(id)) continue;
        if (id in exempt) {
          expect(
            readsDetector(jobs.get(id), detectors),
            `${file}: job \`${id}\` is listed as tree-wide (${exempt[id]}) but reads the detector — drop the exemption`,
          ).toBe(false);
          continue;
        }
        expect(
          isGuarded(id, jobs, detectors),
          `${file}: job \`${id}\` runs on every pull request — give it \`needs: [${detectors[0]}]\` and an \`if:\` on one of its outputs, or list it in TREE_WIDE_JOBS with the reason its reading is the whole tree`,
        ).toBe(true);
      }
    });
  }
});

describe("the gates the main ruleset requires stay unconditional", () => {
  for (const file of RULESET_GATES) {
    it(`${file} carries no changed-path guard`, () => {
      const text = read(file);
      expect(text, `${file}: reads the whole tree — it must not filter by path`).not.toContain(
        "dorny/paths-filter@",
      );
      const jobs = parseJobBlocks(text);
      for (const [id, body] of jobs) {
        expect(DETECTOR_IDS, `${file}: job \`${id}\` looks like a changed-path detector`).not.toContain(id);
        expect(
          /needs\.[A-Za-z_-]+\.outputs/.test(jobIf(body) ?? ""),
          `${file}: job \`${id}\` is gated on another job's output`,
        ).toBe(false);
      }
    });
  }
});

describe("the record and live-config readers stay unconditional", () => {
  for (const [file, reason] of Object.entries(UNCONDITIONAL)) {
    it(`${file} carries no changed-path guard (${reason})`, () => {
      const text = read(file);
      expect(text, `${file}: ${reason} — it must not filter by path`).not.toContain(
        "dorny/paths-filter@",
      );
      const jobs = parseJobBlocks(text);
      for (const [id, body] of jobs) {
        expect(DETECTOR_IDS, `${file}: job \`${id}\` looks like a changed-path detector`).not.toContain(id);
        expect(
          /needs\.[A-Za-z_-]+\.outputs/.test(jobIf(body) ?? ""),
          `${file}: job \`${id}\` is gated on another job's output`,
        ).toBe(false);
      }
    });
  }
});

describe("the small checks that had jobs of their own run inside the gate jobs", () => {
  it("has no workflow of their own any more and runs each in gates or gates-pnpm", () => {
    for (const removed of ["doc-code-value-gate.yml", "mcp-route-gate.yml"]) {
      expect(fs.existsSync(path.join(WORKFLOWS_DIR, removed)), removed).toBe(false);
    }
    const { jobs } = parseYaml(fs.readFileSync(path.join(WORKFLOWS_DIR, "gates.yml"), "utf8"));
    // The step's own script is run, so bash says whether a failing call fails
    // the step: `node` and `pnpm` are stand-ins that exit 1 for a call
    // whose arguments end in all the given words, and 0 otherwise.
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "gate-calls-"));
    const standIn = [
      "#!/bin/sh",
      '[ -n "$FAILING" ] || exit 0',
      'for word in $FAILING; do case " ${0##*/} $* " in *"$word "*) ;; *) exit 0 ;; esac; done',
      "exit 1",
    ].join("\n");
    for (const program of ["node", "pnpm"]) fs.writeFileSync(path.join(bin, program), standIn, { mode: 0o755 });
    const status = (step, failing) =>
      spawnSync(
        "bash",
        [step.shell === "bash" ? "-eo" : "-e", ...(step.shell === "bash" ? ["pipefail"] : []), "-c",
          step.run.replace(/\$\{\{[^}]*\}\}/g, "x")],
        { cwd: REPO_ROOT, env: { PATH: `${bin}:/usr/bin:/bin`, FAILING: failing }, timeout: 5000 },
      ).status;
    const reds = (id, script, call) =>
      jobs[id].steps.some((step) =>
        step.run?.includes(script) && status(step, "") === 0 && status(step, call) === 1);

    try {
      for (const [id, script, call] of [
        ["gates", "actions-pinned-gate.mjs", "node scripts/audit/actions-pinned-gate.mjs"],
        ["gates", "ci-impact.test.mjs",
          "node --test scripts/audit/__tests__/actions-pinned-gate.test.mjs scripts/ci/__tests__/ci-impact.test.mjs"],
        ["gates", "administration-mcp-machine-flow-banned.mjs",
          "node scripts/audit/administration-mcp-machine-flow-banned.mjs"],
        ["gates-pnpm", "advertised-url-routes.test.ts",
          "pnpm vitest run src/__tests__/advertised-url-routes.test.ts"],
      ]) {
        expect(reds(id, script, call), `${id}: ${call}`).toBe(true);
      }
    } finally {
      fs.rmSync(bin, { recursive: true, force: true });
    }
  });
});

describe("changed-path detection uses one pinned action", () => {
  it("every paths-filter in .github/workflows is the repository's own pin", () => {
    const offenders = [];
    for (const file of workflowFiles()) {
      const text = read(file);
      if (!text.includes("dorny/paths-filter@")) continue;
      for (const line of text.split("\n")) {
        const used = line.match(/dorny\/paths-filter@\S+/);
        if (used && used[0] !== PATHS_FILTER_PIN) offenders.push(`${file}: ${used[0]}`);
      }
    }
    expect(offenders, "a changed-files action must stay on the repository's own SHA pin").toEqual([]);
  });
});

/** The MCP route gate — the repository's own scanner of every tracked `.yml`. */
const MCP_ROUTE_GATE = path.join(
  REPO_ROOT,
  "scripts",
  "audit",
  "administration-mcp-machine-flow-banned.mjs",
);

/**
 * The MCP route gate's OWN banned-URL matcher, read out of the gate script
 * rather than copied: a second copy of that pattern here would itself be one of
 * the strings the gate bans (it opens every tracked `.mjs`), and it would drift
 * the day the gate's pattern changes.
 */
function mcpRouteGateBannedMatcher() {
  const source = fs.readFileSync(MCP_ROUTE_GATE, "utf8");
  const literal = source.match(/^const\s+BANNED_URL_RE\s*=\s*([\s\S]*?);\s*$/m)?.[1]?.trim();
  const parts = literal?.match(/^\/([\s\S]+)\/([a-z]*)$/);
  if (!parts) {
    throw new Error(
      `could not read BANNED_URL_RE out of ${path.relative(REPO_ROOT, MCP_ROUTE_GATE)} — the gate's pattern moved; re-point this guard at it`,
    );
  }
  return new RegExp(parts[1], parts[2]);
}

/** Every path glob of every detector job's filter lists, across the directory. */
function everyFilterGlob() {
  const out = [];
  for (const file of workflowFiles()) {
    const jobs = parseJobBlocks(read(file));
    for (const id of detectorsOf(jobs)) {
      for (const [key, globs] of filterLists(jobs.get(id)) ?? []) {
        for (const glob of globs) out.push({ file, job: id, key, glob });
      }
    }
  }
  return out;
}

describe("no changed-path list spells a route the repository's own gates ban", () => {
  it("every filter glob passes the MCP route gate's own matcher", () => {
    const banned = mcpRouteGateBannedMatcher();
    const globs = everyFilterGlob();
    expect(
      globs,
      "no detector job declares a filter list — this guard would pass vacuously",
    ).not.toHaveLength(0);
    const offenders = globs
      .filter(({ glob }) => banned.test(glob))
      .map(({ file, key, glob }) => `${file}: filter \`${key}\` names ${glob}`);
    expect(
      offenders,
      "a path list names what the workflow READS; it must not spell a route the MCP machine-flow gate bans — that gate scans .github/workflows too, so such a literal turns the gate red on the guard's own file. Name the namespace root instead.",
    ).toEqual([]);
  });
});

// Concurrency of build-image.yml (maintainer decision of 2026-12-19): a newer run
// cancels the older one for a pull request and NEVER on main. Two merges that
// land close together used to cancel the first merge commit's build, whose
// summary jobs then ended red although no test failed. The group and the
// cancel-in-progress expression are evaluated for each kind of ref, so this pins
// what GitHub computes and not only the text. The expressions use `&&`, `||`,
// `==`, `!=`, quoted strings and format(), which JavaScript reads the same way.
describe("build-image.yml concurrency: main builds do not cancel each other", () => {
  const concurrency = parseYaml(read("build-image.yml")).concurrency;
  const actionsFormat = (template, ...args) =>
    String(template).replace(/\{(\d+)\}/g, (_, i) => String(args[Number(i)]));
  const run = (expression, github) =>
    new Function("github", "format", `return (${expression});`)(github, actionsFormat);
  const evaluate = (value, github) => {
    if (typeof value === "boolean") return value;
    const text = String(value);
    const whole = /^\$\{\{\s*([\s\S]+?)\s*\}\}$/.exec(text);
    if (whole) return run(whole[1], github);
    return text.replace(/\$\{\{\s*([\s\S]+?)\s*\}\}/g, (_, expression) => String(run(expression, github)));
  };
  const SHA_A = "a".repeat(40);
  const SHA_B = "b".repeat(40);
  const group = (ref, sha = SHA_A) => evaluate(concurrency.group, { ref, sha });
  const cancels = (ref, sha = SHA_A) => evaluate(concurrency["cancel-in-progress"], { ref, sha });

  it("has one workflow-level block with a group and a cancel-in-progress", () => {
    expect(concurrency, "build-image.yml has no top-level concurrency block").toBeTruthy();
    expect(typeof concurrency.group).toBe("string");
    expect(concurrency["cancel-in-progress"]).toBeDefined();
  });

  it("gives every commit on main its own group, so no queued run replaces another", () => {
    const first = group("refs/heads/main", SHA_A);
    const second = group("refs/heads/main", SHA_B);
    expect(first).not.toBe(second);
    expect(first).toContain(SHA_A);
    expect(second).toContain(SHA_B);
  });

  it("never cancels a run on main", () => {
    expect(cancels("refs/heads/main", SHA_A)).toBe(false);
    expect(cancels("refs/heads/main", SHA_B)).toBe(false);
  });

  it("keeps one group per pull request, whatever the head, and cancels the older run", () => {
    const ref = "refs/pull/6451/merge";
    expect(group(ref, SHA_A)).toBe(`image-${ref}`);
    expect(group(ref, SHA_B)).toBe(`image-${ref}`);
    expect(cancels(ref)).toBe(true);
  });

  it("keeps today's behaviour for tags, merge-queue candidates and other branches", () => {
    for (const ref of [
      "refs/tags/vNEXT",
      "refs/heads/gh-readonly-queue/main/pr-1-abc",
      "refs/heads/some-feature",
    ]) {
      expect(group(ref, SHA_A), ref).toBe(`image-${ref}`);
      expect(group(ref, SHA_B), ref).toBe(`image-${ref}`);
      expect(cancels(ref), ref).toBe(true);
    }
  });

  it("shares no group between main and a pull request or a tag", () => {
    const main = group("refs/heads/main", SHA_A);
    expect(main).not.toBe(group("refs/pull/1/merge"));
    expect(main).not.toBe(group("refs/tags/vOTHER"));
  });
});

// The publish job of build-image.yml (maintainer decision of 2026-12-19). Builds
// of merge commits to main run side by side, so an older commit's publish can end
// after a newer one's. Three things keep `:latest` and `:main` from going back to
// older code: no publish is ever replaced (a group per commit on main, never
// cancelling), the build pushes only the immutable `:<sha>` tag on main, and the
// moving tags are written by a short last step that reads the head of main right
// before a retag by manifest and does nothing when this commit is not the head.
// The step is run for real against a throwaway origin with a stand-in `docker`.
describe("build-image.yml publish job: only the head of main moves the moving tags", () => {
  const PUBLISH = "publish-nonrelease-image";
  const STEP = "move-tags";
  const workflow = parseYaml(read("build-image.yml"));
  const job = workflow.jobs[PUBLISH];
  const steps = job?.steps ?? [];
  const retag = steps.find((step) => step.id === STEP);
  const meta = steps.find((step) => step.id === "meta");
  const push = steps.find((step) => String(step.uses ?? "").startsWith("docker/build-push-action@"));

  const actionsFormat = (template, ...args) =>
    String(template).replace(/\{(\d+)\}/g, (_, i) => String(args[Number(i)]));
  /** Evaluate a value holding `${{ expression }}` segments for a github context. */
  const evaluate = (value, github) => {
    if (typeof value === "boolean") return value;
    const run = (expression) => new Function("github", "format", `return (${expression});`)(github, actionsFormat);
    const text = String(value);
    const whole = /^\$\{\{\s*([\s\S]+?)\s*\}\}$/.exec(text);
    if (whole) return run(whole[1]);
    return text.replace(/\$\{\{\s*([\s\S]+?)\s*\}\}/g, (_, expression) => String(run(expression)));
  };
  const SHA_A = "a".repeat(40);
  const SHA_B = "b".repeat(40);
  const group = (ref, sha = SHA_A) => evaluate(job.concurrency.group, { ref, sha });

  it("never cancels, and has a group per commit on main so no publish can replace another", () => {
    expect(job, `${PUBLISH} is missing`).toBeTruthy();
    expect(job.concurrency, "the publish job has no job-level concurrency").toBeTruthy();
    expect(job.concurrency["cancel-in-progress"]).toBe(false);
    expect(group("refs/heads/main", SHA_A)).toContain(SHA_A);
    expect(group("refs/heads/main", SHA_B)).toContain(SHA_B);
    expect(group("refs/heads/main", SHA_A)).not.toBe(group("refs/heads/main", SHA_B));
  });

  it("keeps one group per ref for any other ref, apart from main's", () => {
    for (const ref of ["refs/heads/some-feature", "refs/pull/1/merge"]) {
      expect(group(ref, SHA_A)).toBe(group(ref, SHA_B));
      expect(group(ref, SHA_A)).toContain(ref);
    }
    expect(group("refs/heads/main", SHA_A)).not.toBe(group("refs/heads/some-feature", SHA_A));
    expect(job.concurrency.group).not.toBe(workflow.concurrency.group);
  });

  it("writes the moving tags in a step after the push, conditioned on main, from the sha reference", () => {
    expect(retag, "no step with id move-tags").toBeTruthy();
    expect(push, "no build-push-action step").toBeTruthy();
    expect(push.with.push).toBe(true);
    expect(push.with.tags).toBe("${{ steps.meta.outputs.tags }}");
    expect(steps.indexOf(retag)).toBeGreaterThan(steps.indexOf(push));
    expect(String(retag.if)).toContain("github.ref == 'refs/heads/main'");
    expect(retag.run).toContain("git ls-remote origin refs/heads/main");
    expect(retag.run).toContain('"$head" != "$GITHUB_SHA"');
    expect(retag.run).toMatch(/docker buildx imagetools create .*--tag "\$image:latest" .*--tag "\$image:main" "\$image:\$GITHUB_SHA"/);
    // The retag is the only place a moving tag is written on main, and it is
    // the last step that pushes: nothing after it may push or retag.
    const after = steps.slice(steps.indexOf(retag) + 1).map((step) => `${step.uses ?? ""} ${step.run ?? ""}`);
    expect(after.filter((text) => /build-push-action|imagetools|docker push/.test(text))).toEqual([]);
  });

  describe("the tag list of the metadata step", () => {
    const lines = String(meta?.with?.tags ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
    const enabled = (ref) =>
      lines.filter((line) => {
        const m = /(?:^|,)enable=(.*)$/.exec(line);
        return m ? evaluate(m[1], { ref }) === true || evaluate(m[1], { ref }) === "true" : true;
      });
    const kinds = (list) => list.map((line) => line.replace(/,enable=.*$/, ""));

    it("holds the sha tag with no condition, so every publish keeps it", () => {
      const sha = lines.find((line) => line.startsWith("type=sha"));
      expect(sha, "no sha tag").toBeTruthy();
      expect(sha).not.toContain("enable=");
    });

    it("has no moving tag at build time on main: no branch tag and no latest", () => {
      expect(lines.some((line) => line.includes("value=latest")), "a latest tag is still listed").toBe(false);
      expect(kinds(enabled("refs/heads/main")).sort()).toEqual(
        ["type=ref,event=pr", "type=ref,event=tag", "type=semver,pattern={{version}}", "type=sha,format=long,prefix="].sort(),
      );
    });

    it("keeps the branch tag of a manual run on another branch", () => {
      expect(kinds(enabled("refs/heads/some-feature"))).toContain("type=ref,event=branch");
    });
  });

  describe("the retag step, run against a throwaway origin and a stand-in docker", () => {
    const git = (cwd, ...args) => {
      const out = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
        cwd,
        encoding: "utf8",
        env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
      });
      expect(out.status, `git ${args.join(" ")}: ${out.stderr}`).toBe(0);
      return out.stdout.trim();
    };

    /** An origin whose main holds OLDER then NEWER, a clone of it, and a docker that records its calls. */
    const fixture = () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "retag-"));
      const origin = path.join(root, "origin.git");
      const work = path.join(root, "work");
      git(root, "init", "-q", "--bare", "-b", "main", origin);
      git(root, "init", "-q", "-b", "main", work);
      git(work, "commit", "-q", "--allow-empty", "-m", "older");
      const older = git(work, "rev-parse", "HEAD");
      git(work, "commit", "-q", "--allow-empty", "-m", "newer");
      const newer = git(work, "rev-parse", "HEAD");
      git(work, "remote", "add", "origin", origin);
      git(work, "push", "-q", "origin", "main");
      const bin = path.join(root, "bin");
      fs.mkdirSync(bin);
      const calls = path.join(root, "docker-calls");
      fs.writeFileSync(path.join(bin, "docker"), `#!/bin/sh\necho "$@" >> "${calls}"\nexit "\${FAKE_DOCKER_EXIT:-0}"\n`, {
        mode: 0o755,
      });
      return { root, work, older, newer, bin, calls };
    };

    const run = (f, { sha, ref = "refs/heads/main", dockerExit = "0" }) => {
      const summary = path.join(f.root, "summary");
      fs.writeFileSync(summary, "");
      const result = spawnSync("bash", ["-c", retag.run], {
        cwd: f.work,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${f.bin}:${process.env.PATH}`,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_SYSTEM: "/dev/null",
          GITHUB_SHA: sha,
          GITHUB_REF: ref,
          GITHUB_REPOSITORY: "Some-Org/Some-Repo",
          GITHUB_STEP_SUMMARY: summary,
          FAKE_DOCKER_EXIT: dockerExit,
        },
      });
      return {
        status: result.status,
        calls: fs.existsSync(f.calls) ? fs.readFileSync(f.calls, "utf8").trim().split("\n") : [],
        summary: fs.readFileSync(summary, "utf8"),
        log: result.stdout,
      };
    };

    it("retags :latest and :main from the sha reference for the commit that is the head", () => {
      const f = fixture();
      const result = run(f, { sha: f.newer });
      expect(result.status).toBe(0);
      expect(result.calls).toEqual([
        `buildx imagetools create --tag ghcr.io/some-org/some-repo:latest --tag ghcr.io/some-org/some-repo:main ghcr.io/some-org/some-repo:${f.newer}`,
      ]);
      expect(result.summary).toContain("is the head of main");
    });

    it("moves nothing for a commit that is no longer the head, and says so in the log and the summary", () => {
      const f = fixture();
      const result = run(f, { sha: f.older });
      expect(result.status).toBe(0);
      expect(result.calls).toEqual([]);
      expect(result.log).toContain("no longer the head of main");
      expect(result.summary).toContain(f.older);
      expect(result.summary).toContain(f.newer);
    });

    it("moves nothing, and warns, when the head of main cannot be read", () => {
      const f = fixture();
      git(f.work, "remote", "set-url", "origin", path.join(f.root, "does-not-exist.git"));
      const result = run(f, { sha: f.newer });
      expect(result.status).toBe(0);
      expect(result.calls).toEqual([]);
      expect(result.log).toContain("::warning::");
    });

    it("fails the step when the retag itself fails", () => {
      const f = fixture();
      const result = run(f, { sha: f.newer, dockerExit: "1" });
      expect(result.status).not.toBe(0);
    });
  });

  // A model of the interleavings, as a pure function. Events are in time order:
  // `merge:X` puts X at the head of main, `check:X` is the head check of X's
  // publish and its retag in one go (the retag follows the check within seconds,
  // while the next commit's own check needs that commit's whole build). The
  // publish of X moves the tags only if X is the head at its check; no publish
  // is ever replaced, so every publish that is started has its check.
  describe("the interleavings of publishes (a model of the rule)", () => {
    const finalTag = (events) => {
      let head = null;
      let tag = null;
      for (const event of events) {
        const [kind, commit] = event.split(":");
        if (kind === "merge") head = commit;
        else if (kind === "check" && commit === head) tag = commit;
      }
      return tag;
    };

    it.each([
      ["A, B, C each publish after the last ended", ["merge:A", "check:A", "merge:B", "check:B", "merge:C", "check:C"], "C"],
      ["B and C finish during P(A): P(B) and P(C) both run", ["merge:A", "merge:B", "merge:C", "check:A", "check:B", "check:C"], "C"],
      ["C first, then A, B", ["merge:A", "merge:B", "merge:C", "check:C", "check:A", "check:B"], "C"],
      ["P(A) checks, then B and C merge, then the rest", ["merge:A", "check:A", "merge:B", "merge:C", "check:B", "check:C"], "C"],
      ["P(A) running, C finishes before B (the round-2 case)", ["merge:A", "merge:B", "merge:C", "check:A", "check:C", "check:B"], "C"],
      ["C's publish has not run yet: the tags hold the last head that ran", ["merge:A", "check:A", "merge:B", "merge:C", "check:B"], "A"],
    ])("%s", (_name, events, expected) => {
      expect(finalTag(events)).toBe(expected);
    });

    it("ends on the newest commit for every allowed order of merges and checks, once every publish has run", () => {
      const all = ["merge:A", "merge:B", "merge:C", "check:A", "check:B", "check:C"];
      const permutations = (items) =>
        items.length <= 1
          ? [items]
          : items.flatMap((x, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [x, ...rest]));
      const allowed = (events) =>
        events.indexOf("merge:A") < events.indexOf("merge:B") &&
        events.indexOf("merge:B") < events.indexOf("merge:C") &&
        ["A", "B", "C"].every((x) => events.indexOf(`merge:${x}`) < events.indexOf(`check:${x}`));
      const orders = permutations(all).filter(allowed);
      expect(orders.length).toBeGreaterThan(10);
      for (const events of orders) expect(finalTag(events), events.join(" ")).toBe("C");
    });
  });
});
