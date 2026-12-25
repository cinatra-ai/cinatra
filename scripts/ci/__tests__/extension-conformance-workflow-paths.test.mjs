// THE EXTENSION CONFORMANCE WORKFLOW RUNS WHEN THE SDK'S EXPORT MAP CHANGES
// (cinatra#3968).
//
// Proves: push and pull_request each have a `paths` list, and every trigger of
// .github/workflows/extension-conformance-gate.yml that has a `paths` list holds
// each string of REQUIRED_PATHS below as an exact member.
//
// Not proven:
//   - that this is every file the check reads (the list is complete);
//   - a negated path that excludes one of them;
//   - the reusable workflow's callers in other repositories.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import { globToRegExp } from "../../audit/ci-pinned-tests-exist.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

// `yaml` is loaded here and not by a static import, so that this file loads on a
// tree without it and fails an assertion there.
const yamlModule = await import("yaml").catch((error) => ({
  parse() {
    throw error;
  },
}));

const workflow = yamlModule.parse(
  readFileSync(join(REPO_ROOT, ".github", "workflows", "extension-conformance-gate.yml"), "utf8"),
);
const triggers = workflow.on ?? workflow.true ?? {};
const withPaths = Object.entries(triggers).filter(([, trigger]) => Array.isArray(trigger?.paths));

// The files the conformance check reads that a list must hold, as exact strings.
const REQUIRED_PATHS = [
  "packages/sdk-ui/package.json",
  "scripts/audit/lib/strip-comments.mjs",
  "scripts/audit/connector-access-config-gate.mjs",
  "packages/extensions/check/**",
  "packages/sdk-extensions/src/chat-views-contract.ts",
  "packages/sdk-extensions/src/llm-provider-contract.ts",
  "packages/sdk-extensions/src/artifact-client-bundle.ts",
  "extensions/**/*.js",
  "extensions/**/*.jsx",
  "extensions/**/*.md",
  "extensions/**/*.json",
];

describe("the paths lists of extension-conformance-gate.yml (cinatra#3968)", () => {
  for (const name of ["push", "pull_request"]) {
    it(`the ${name} trigger exists and has a paths list`, () => {
      expect(Array.isArray(triggers[name]?.paths)).toBe(true);
    });
  }

  for (const [name, trigger] of withPaths) {
    for (const path of REQUIRED_PATHS) {
      it(`the ${name} trigger holds ${path}`, () => {
        expect(trigger.paths).toContain(path);
      });
    }
  }
});

// cinatra#3968, line 5: the scan joins the merge road's expected checks. The clone set (the root
// package.json's `cinatra.devExtensions`, read by packages/cli/src/cinatra-dev-extensions.mjs) and the
// two modules that clone it are inputs of the scan, so both paths lists name them; the workflow
// triggers on merge_group, answers the queue's path question with the shared selector, and the
// generated inventory lists the scan as a skippable expected check.
describe("the extension scan on the merge road (cinatra#3968)", () => {
  const CLONE_INPUTS = [
    "package.json",
    "packages/cli/src/cinatra-dev-extensions.mjs",
    "packages/cli/src/dev-repo-sync.mjs",
  ];

  for (const name of ["push", "pull_request"]) {
    it(`the ${name} paths list names the clone set and the modules that clone it`, () => {
      for (const path of CLONE_INPUTS) expect(triggers[name]?.paths ?? [], path).toContain(path);
    });
  }

  it("triggers on merge_group, which GitHub fires with no paths filter", () => {
    expect(Object.hasOwn(triggers, "merge_group")).toBe(true);
    expect(triggers.merge_group?.paths).toBeUndefined();
  });

  it("selects the scan for a queue candidate with the shared path selector over this workflow's own list", () => {
    const select = workflow.jobs?.select;
    expect(select?.name).toBe("Extension conformance queue path selection");
    const step = (select?.steps ?? []).find((s) => s.id === "select");
    expect(step?.run).toBe("node scripts/ci/merge-group-path-select.mjs");
    expect(step?.env?.MERGE_GROUP_SELECT_WORKFLOW).toBe(".github/workflows/extension-conformance-gate.yml");
    const scan = workflow.jobs?.["extension-conformance-gate"];
    expect([scan?.needs].flat()).toContain("select");
    expect(String(scan?.if)).toContain("needs.select.outputs.applies == 'true'");
  });

  it("is an expected, skippable check of the merge road, with this workflow's pull_request paths", () => {
    const inventory = JSON.parse(readFileSync(join(REPO_ROOT, ".github", "merge-readiness.json"), "utf8"));
    const entry = inventory.expected.find((e) => e.context === "Extension conformance gate (materialized tree)");
    expect(entry?.workflow).toBe(".github/workflows/extension-conformance-gate.yml");
    expect(entry?.skippable).toBe(true);
    expect(entry?.paths).toEqual(triggers.pull_request.paths);
  });

  // Every script a step of the workflow runs, directly or through a local action it uses, is named
  // by a pattern of both paths lists, so a script added to a step cannot be forgotten in the lists.
  it("names in both paths lists every script its steps and its local actions run", () => {
    const runTexts = [];
    for (const job of Object.values(workflow.jobs ?? {})) {
      for (const step of job.steps ?? []) {
        if (typeof step.run === "string") runTexts.push(step.run);
        if (typeof step.uses === "string" && step.uses.startsWith("./")) {
          const action = yamlModule.parse(readFileSync(join(REPO_ROOT, step.uses, "action.yml"), "utf8"));
          for (const s of action?.runs?.steps ?? []) if (typeof s.run === "string") runTexts.push(s.run);
        }
      }
    }
    const scripts = [...new Set(runTexts.flatMap((t) => [...t.matchAll(/\b((?:scripts|packages)\/[\w./-]+\.(?:mjs|cjs|js|sh|py))\b/g)].map((m) => m[1])))];
    expect(scripts).toContain("scripts/ci/merge-group-path-select.mjs");
    expect(scripts).toContain("scripts/ci/sync-dev-extensions.mjs");
    expect(scripts).toContain("scripts/extensions/conformance-gate.mjs");
    for (const name of ["push", "pull_request"]) {
      const matchers = (triggers[name]?.paths ?? []).map((p) => globToRegExp(p));
      expect(scripts.filter((f) => !matchers.some((re) => re.test(f))), name).toEqual([]);
    }
  });
});

// cinatra#3968, review of pull request 5644: the scan reads every declared extension of every scope,
// where the product clones it (destDirForExtension: `extensions/<scope>/<name>`, or the entry's own
// `path`). The sync script prints that list (`--print-destinations`) and the workflow scans exactly it.
const SYNC_SCRIPT = join(REPO_ROOT, "scripts", "ci", "sync-dev-extensions.mjs");
// The script syncs on a plain run, so it is imported and run here only once it has the listing mode.
const SYNC_HAS_LIST = readFileSync(SYNC_SCRIPT, "utf8").includes("export function extensionDestinations");
const sync = SYNC_HAS_LIST ? await import(pathToFileURL(SYNC_SCRIPT).href) : {};

const DECLARED = {
  "@example-org/made-up-connector": { repo: "https://github.com/example-org/made-up-connector" },
  "@example-vendor/made-up-connector": { repo: "https://github.com/example-vendor/made-up-connector" },
  "@example-vendor/elsewhere-connector": { repo: "https://github.com/example-vendor/elsewhere-connector", path: "custom/elsewhere" },
};

/** A required-lock row the product's reader accepts, for a made-up package. */
function lockRow(packageName) {
  return {
    packageName,
    packageVersion: "1.0.0",
    repo: packageName.slice(1),
    resolvedSha: "0".repeat(40),
    treeSha256: "0".repeat(64),
  };
}

/** A repository root with `cinatra.devExtensions` = DECLARED, a required lock pinning `required`, and each
 *  declared one materialized where the product clones it. */
function madeUpRoot({ skip = [], required = ["@example-org/made-up-connector"] } = {}) {
  const root = mkdtempSync(join(tmpdir(), "extension-scan-destinations-"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "made-up-root", cinatra: { devExtensions: DECLARED } }));
  writeFileSync(
    join(root, "cinatra-required-extensions.lock.json"),
    JSON.stringify({ schemaVersion: 1, packages: required.map(lockRow) }),
  );
  const dirs = {
    "@example-org/made-up-connector": "extensions/example-org/made-up-connector",
    "@example-vendor/made-up-connector": "extensions/example-vendor/made-up-connector",
    "@example-vendor/elsewhere-connector": "custom/elsewhere",
  };
  for (const [name, dir] of Object.entries(dirs)) {
    if (skip.includes(name)) continue;
    mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, dir, "package.json"), JSON.stringify({ name }));
  }
  return { root, dirs };
}

describe("the scan's list of extensions (cinatra#3968)", () => {
  it("lists every declared extension of any scope, and an entry's own path, where the product clones it", () => {
    const { extensionDestinations = () => [] } = sync;
    expect(extensionDestinations(DECLARED, "/repo")).toEqual([
      { name: "@example-org/made-up-connector", dir: "extensions/example-org/made-up-connector" },
      { name: "@example-vendor/made-up-connector", dir: "extensions/example-vendor/made-up-connector" },
      { name: "@example-vendor/elsewhere-connector", dir: "custom/elsewhere" },
    ]);
  });

  it("finds an extension cloned to its own contained path, and reports one that is missing", () => {
    const { missingExtensions = () => ["(no missingExtensions)"] } = sync;
    const { root } = madeUpRoot();
    const gone = madeUpRoot({ skip: ["@example-vendor/elsewhere-connector"] });
    try {
      expect(missingExtensions(DECLARED, root)).toEqual([]);
      expect(missingExtensions(DECLARED, gone.root)).toEqual(["@example-vendor/elsewhere-connector"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(gone.root, { recursive: true, force: true });
    }
  });

  it("prints the list with --print-destinations, and fails naming an extension that is not materialized", () => {
    expect(SYNC_HAS_LIST).toBe(true);
    const { root } = madeUpRoot();
    const gone = madeUpRoot({ skip: ["@example-vendor/made-up-connector"] });
    try {
      const ok = spawnSync(process.execPath, [SYNC_SCRIPT, "--print-destinations"], { cwd: root, encoding: "utf8" });
      expect(ok.status, ok.stderr).toBe(0);
      expect(ok.stdout.trim().split("\n")).toEqual([
        "extensions/example-org/made-up-connector",
        "extensions/example-vendor/made-up-connector",
        "custom/elsewhere",
      ]);
      const bad = spawnSync(process.execPath, [SYNC_SCRIPT, "--print-destinations"], { cwd: gone.root, encoding: "utf8" });
      expect(bad.status).toBe(1);
      expect(bad.stderr).toContain("@example-vendor/made-up-connector");
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(gone.root, { recursive: true, force: true });
    }
  });

  // The scan step's own shell text, run by bash as the runner runs it, in a made-up root whose gate
  // script records each package it is given and reports a finding for the other scope's extension.
  it("scans every listed extension, reports the other scope's finding, and fails when it scanned fewer than listed", () => {
    const steps = workflow.jobs?.["extension-conformance-gate"]?.steps ?? [];
    const run = steps.find((s) => s.name === "Run the conformance gate over each materialized extension")?.run ?? "";
    expect(run).not.toBe("");
    const { root } = madeUpRoot();
    try {
      mkdirSync(join(root, "scripts", "ci"), { recursive: true });
      mkdirSync(join(root, "scripts", "extensions"), { recursive: true });
      symlinkSync(SYNC_SCRIPT, join(root, "scripts", "ci", "sync-dev-extensions.mjs"));
      writeFileSync(
        join(root, "scripts", "extensions", "conformance-gate.mjs"),
        [
          'import { appendFileSync } from "node:fs";',
          'const dir = process.argv[process.argv.indexOf("--package") + 1];',
          'appendFileSync("scanned.txt", dir + "\\n");',
          'process.exit(dir.includes("example-vendor/made-up-connector") ? 1 : 0);',
        ].join("\n"),
      );
      const res = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", run], {
        cwd: root,
        encoding: "utf8",
        env: { PATH: process.env.PATH, CONFORMANCE_ENFORCE: "1" },
      });
      // No file at all when the step scanned nothing.
      const scanned = existsSync(join(root, "scanned.txt"))
        ? readFileSync(join(root, "scanned.txt"), "utf8").trim().split("\n")
        : [];
      expect(scanned).toEqual([
        "extensions/example-org/made-up-connector",
        "extensions/example-vendor/made-up-connector",
        "custom/elsewhere",
      ]);
      expect(res.status).toBe(1);
      expect(res.stdout).toContain("scanned 3 of 3 declared package(s), 1 with finding(s)");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// cinatra#3968, first review of pull request 5645: the scan set is what the product installs (every
// package the required lock pins) and every declared dev extension; a required package this job has not
// materialized fails by name. The list travels in a file written synchronously, its count is printed,
// and the step requires the scanned count to equal that count and an independent count of the scan set.
const SCAN_STEP = (workflow.jobs?.["extension-conformance-gate"]?.steps ?? []).find(
  (s) => s.name === "Run the conformance gate over each materialized extension",
)?.run ?? "";

/** Runs the scan step's shell text in `root` with a gate script that records each package it is given. */
function runScanStep(root) {
  mkdirSync(join(root, "scripts", "extensions"), { recursive: true });
  writeFileSync(
    join(root, "scripts", "extensions", "conformance-gate.mjs"),
    [
      'import { appendFileSync } from "node:fs";',
      'appendFileSync("scanned.txt", process.argv[process.argv.indexOf("--package") + 1] + "\\n");',
    ].join("\n"),
  );
  const res = spawnSync("bash", ["--noprofile", "--norc", "-e", "-c", SCAN_STEP], {
    cwd: root,
    encoding: "utf8",
    env: { PATH: process.env.PATH, CONFORMANCE_ENFORCE: "1" },
  });
  const scanned = existsSync(join(root, "scanned.txt")) ? readFileSync(join(root, "scanned.txt"), "utf8").trim().split("\n") : [];
  return { ...res, scanned };
}

/** A stand-in for the sync script that writes `lines` folders, prints `written` and counts `expected`. */
function fakeSync(root, { lines, written, expected }) {
  mkdirSync(join(root, "scripts", "ci"), { recursive: true });
  writeFileSync(
    join(root, "scripts", "ci", "sync-dev-extensions.mjs"),
    [
      'import { writeFileSync } from "node:fs";',
      'const i = process.argv.indexOf("--destinations-file");',
      `if (process.argv.includes("--count-scan-set")) { console.log(${JSON.stringify(String(expected))}); process.exit(0); }`,
      `if (i !== -1) { writeFileSync(process.argv[i + 1], ${JSON.stringify(lines.map((l) => `${l}\n`).join(""))}); console.log(${JSON.stringify(String(written))}); }`,
    ].join("\n"),
  );
}

describe("the scan set and its list file (cinatra#3968)", () => {
  it("fails by name for a package the required lock pins that this job has not materialized", () => {
    const { scanDestinations = () => ({ dirs: [], problems: [] }) } = sync;
    const result = scanDestinations(DECLARED, ["@example-org/made-up-connector", "@example-org/installed-only-connector"], "/repo");
    expect(result.problems).toContain(
      "@example-org/installed-only-connector (pinned by the required lock, not materialized here: cannot be scanned)",
    );
    const { root } = madeUpRoot({ required: ["@example-org/made-up-connector", "@example-org/installed-only-connector"] });
    try {
      const file = join(root, "dests.txt");
      const res = spawnSync(process.execPath, [SYNC_SCRIPT, "--destinations-file", file], { cwd: root, encoding: "utf8" });
      expect(res.status).toBe(1);
      expect(res.stderr).toContain("@example-org/installed-only-connector (pinned by the required lock, not materialized here");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("counts the scan set as the union of the declared extensions and the required lock's packages", () => {
    const { scanSetSize = () => -1 } = sync;
    expect(scanSetSize(DECLARED, ["@example-org/made-up-connector", "@example-org/installed-only-connector"])).toBe(4);
    const { root } = madeUpRoot();
    try {
      const res = spawnSync(process.execPath, [SYNC_SCRIPT, "--count-scan-set"], { cwd: root, encoding: "utf8" });
      expect(res.status, res.stderr).toBe(0);
      expect(res.stdout).toBe("3\n");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("writes a list of several thousand folders to the named file complete, and prints its count", () => {
    expect(SYNC_HAS_LIST).toBe(true);
    const root = mkdtempSync(join(tmpdir(), "extension-scan-large-"));
    try {
      const names = Array.from({ length: 3000 }, (_, i) => `@example-org/made-up-${String(i).padStart(4, "0")}-connector`);
      const config = Object.fromEntries(names.map((n) => [n, { repo: `https://github.com/${n.slice(1)}` }]));
      writeFileSync(join(root, "package.json"), JSON.stringify({ name: "made-up-root", cinatra: { devExtensions: config } }));
      writeFileSync(join(root, "cinatra-required-extensions.lock.json"), JSON.stringify({ schemaVersion: 1, packages: [lockRow(names[0])] }));
      for (const n of names) {
        const dir = join(root, "extensions", ...n.slice(1).split("/"));
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "package.json"), JSON.stringify({ name: n }));
      }
      const file = join(root, "dests.txt");
      const res = spawnSync(process.execPath, [SYNC_SCRIPT, "--destinations-file", file], { cwd: root, encoding: "utf8" });
      expect(res.status, res.stderr).toBe(0);
      expect(res.stdout).toBe("3000\n");
      const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
      expect(lines.length).toBe(3000);
      expect(lines.at(-1)).toBe("extensions/example-org/made-up-2999-connector");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses by name an extension whose folder path holds a line break", () => {
    const { scanDestinations = () => ({ dirs: ["x"], problems: [] }) } = sync;
    const config = { "@example-org/split-connector": { repo: "https://github.com/example-org/split-connector", path: "custom/a\nb" } };
    const result = scanDestinations(config, [], "/repo");
    expect(result.dirs).toEqual([]);
    expect(result.problems).toContain("@example-org/split-connector (its folder path holds a line break: refused)");
  });

  it("fails the step and scans nothing when the list file holds fewer folders than the count printed", () => {
    const root = mkdtempSync(join(tmpdir(), "extension-scan-short-"));
    try {
      fakeSync(root, { lines: ["extensions/example-org/a"], written: 2, expected: 2 });
      const res = runScanStep(root);
      expect(res.status).toBe(1);
      expect(res.scanned).toEqual([]);
      expect(res.stdout).toContain("the list holds 1 folder(s), the sync wrote 2 and the scan set has 2");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails the step and scans nothing when the count written differs from the scan set's own count", () => {
    const root = mkdtempSync(join(tmpdir(), "extension-scan-stale-"));
    try {
      fakeSync(root, { lines: ["extensions/example-org/a"], written: 1, expected: 2 });
      const res = runScanStep(root);
      expect(res.status).toBe(1);
      expect(res.scanned).toEqual([]);
      expect(res.stdout).toContain("the list holds 1 folder(s), the sync wrote 1 and the scan set has 2");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("leaves a declared folder at any depth under extensions/ out of the stale-checkout walk", () => {
    const { isDeclaredOrRelated = () => false } = sync;
    const declared = new Set([join("example-org", "deep", "elsewhere"), "example-vendor", join("example-org", "made-up-connector")]);
    // A folder that holds a deeper declared folder, one inside a declared folder, and a declared one.
    expect(isDeclaredOrRelated(join("example-org", "deep"), declared)).toBe(true);
    expect(isDeclaredOrRelated(join("example-vendor", "src"), declared)).toBe(true);
    expect(isDeclaredOrRelated(join("example-org", "made-up-connector"), declared)).toBe(true);
    // An undeclared folder is still walked.
    expect(isDeclaredOrRelated(join("example-org", "retired-connector"), declared)).toBe(false);
  });
});
