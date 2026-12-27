// Direction 6 of ci-pinned-tests-exist.mjs (cinatra#7514, stage 1). Each tracked
// database test under src/ belongs to exactly one group: Vitest lists it for a
// config directly in vitest/integration/, it has a workflow step of its own, or
// it is recorded as not run. Direction 4 holds that a blocking step runs each config.
// A config recorded as not run names its files, and the list may not grow either.
// Next stages: packages/, configs in a folder below vitest/integration/, database
// tests with another name, and tests that skip themselves without a database
// address.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath, { join, resolve } from "node:path";

export const DB_EXCEPTIONS_FILE = "scripts/audit/db-test-runner-exceptions.json";

export function readDbTestExceptions(repoRoot, text) {
  const path = join(repoRoot, DB_EXCEPTIONS_FILE);
  if (text === undefined && !existsSync(path)) return [];
  let entries;
  try {
    entries = JSON.parse(text ?? readFileSync(path, "utf8"))?.exceptions;
  } catch (error) {
    throw new Error(`${DB_EXCEPTIONS_FILE}: restore valid JSON — ${error.message}`);
  }
  if (!Array.isArray(entries)) throw new Error(`${DB_EXCEPTIONS_FILE}: supply an exceptions array`);
  const seen = new Set();
  const errors = [];
  for (const [i, entry] of entries.entries()) {
    const at = `${DB_EXCEPTIONS_FILE}[${i}] ${entry?.file ?? "(missing file)"}`;
    for (const key of ["file", "issue", "reason"]) {
      if (typeof entry?.[key] !== "string" || !entry[key].trim()) errors.push(`${at}: supply a non-empty ${key}`);
    }
    if (entry?.issue && !/^https:\/\/github\.com\/cinatra-ai\/cinatra\/issues\/[1-9]\d*$/.test(entry.issue)) {
      errors.push(`${at}: use a cinatra-ai/cinatra issue URL`);
    }
    if (entry?.file && seen.has(entry.file)) errors.push(`${at}: remove the duplicate entry`);
    seen.add(entry?.file);
  }
  if (errors.length) throw new Error(errors.join("\n"));
  return entries;
}

export const dbTestLedger = {
  file: DB_EXCEPTIONS_FILE,
  keys: (text) => readDbTestExceptions("", text).map((e) => e.file),
};

// Stage 2 moves these commands into test: scripts and removes this list.
// We do not check that the steps still exist. Add new tests to a config.
const OWN_STEPS = Object.freeze([
  "src/lib/__tests__/integration/anthropic-skill-upload-outbox.integration.test.ts",
  "src/lib/__tests__/integration/blog-pipeline-install-record-heal.integration.test.ts",
  "src/lib/__tests__/integration/demote-optional-extension-anchors.integration.test.ts",
  "src/lib/__tests__/integration/extension-declared-tables-boot-activation.integration.test.ts",
  "src/lib/__tests__/integration/install-batch-compensation-scope.integration.test.ts",
  "src/lib/__tests__/integration/org-write-archive-race.integration.test.ts",
  "src/lib/__tests__/integration/skill-injection-drop-ledger.integration.test.ts",
  "src/lib/dashboards/__tests__/integration/dashboard-actor-team-roles.integration.test.ts",
  "src/lib/execution/__tests__/run-seam-declared-environment.integration.test.ts",
  "src/lib/objects/__tests__/artifact-promotion-approvals.integration.test.ts",
  "src/lib/objects/__tests__/memory-promotion-atomic-apply.integration.test.ts",
]);

const vitest = resolve(import.meta.dirname, "../../../node_modules/vitest/vitest.mjs");
const unusedDb = "postgres://127.0.0.1:1/unused";

// Vitest gives a path in the form of the machine; Git and the records use "/".
// Every listed path takes the form of the repository here and nowhere else.
export const repoPath = (root, file, path = nodePath) => path.relative(root, path.resolve(root, file)).split(path.sep).join("/");

const isFile = path => statSync(path, { throwIfNoEntry: false })?.isFile();

function listFiles(root, config) {
  const dir = mkdtempSync(join(tmpdir(), "db-runner-list-"));
  const out = join(dir, "files.json");
  let rows;
  try {
    execFileSync(process.execPath, [vitest, "list", "--filesOnly", `--json=${out}`, "--config", config], {
      cwd: root, encoding: "utf8", stdio: ["ignore", "ignore", "pipe"], timeout: 60_000,
      env: {
        ...process.env, CINATRA_DB_INTEGRATION_TESTS: "1", NO_COLOR: "1",
        CINATRA_TEST_DB_URL: unusedDb, SUPABASE_DB_URL: unusedDb, REDIS_URL: "redis://127.0.0.1:1",
      },
    });
    rows = JSON.parse(readFileSync(out, "utf8"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  if (!Array.isArray(rows)) throw new Error("expected a list of files");
  const real = realpathSync(root);
  return rows.map(row => {
    if (typeof row?.file !== "string" || !isFile(resolve(real, row.file))) throw new Error("expected a file path");
    return repoPath(real, row.file);
  });
}

export function auditDbTestRunners(root, tracked, { tiers, exempt }, list = listFiles, own = OWN_STEPS) {
  const files = new Set(tracked.filter(file => file.startsWith("src/") &&
    (/\.integration\.test\.tsx?$/.test(file) || /\/__tests__\/integration\/.*\.test\.tsx?$/.test(file))));
  const recorded = new Map(exempt.map(e => [e.config, e.files]));
  const groups = { Vitest: new Set(), "own step": new Set(own), "recorded config": new Set(), "recorded file": new Set() };
  const findings = [];
  for (const config of tiers) {
    const group = recorded.has(config) ? groups["recorded config"] : groups.Vitest;
    try {
      const listed = list(root, config);
      for (const file of listed) if (files.has(file)) group.add(file);
      if (recorded.has(config)) {
        const known = recorded.get(config);
        if (!known) {
          findings.push(`${config}: record its files, an empty list when it has none`);
          continue;
        }
        for (const file of listed) if (!known.includes(file)) findings.push(`${file}: no blocking step runs ${config}; add this test to a config that one runs`);
        for (const file of known) if (!listed.includes(file)) findings.push(`${file}: remove it from the files recorded for ${config}`);
      }
    } catch (error) {
      const first = (error.stderr?.trim() || error.message).split(/\r?\n/)[0];
      throw new Error(`${config}: ${first}`);
    }
  }
  for (const { file } of readDbTestExceptions(root)) {
    if (file.startsWith("packages/")) continue;
    if (files.has(file)) groups["recorded file"].add(file);
    else findings.push(`${file}: remove the missing test from ${DB_EXCEPTIONS_FILE}`);
  }
  for (const file of own) {
    if (!files.has(file)) findings.push(`${file}: remove the missing test from OWN_STEPS`);
  }
  const counts = Object.fromEntries(Object.entries(groups).map(([name, set]) => [name, set.size]));
  for (const file of files) {
    const names = Object.keys(groups).filter(name => groups[name].has(file));
    if (!names.length) findings.push(`${file}: add this test to a config directly in vitest/integration/ that a blocking step runs`);
    if (names.length > 1) findings.push(`${file}: keep only one group (${names.join(", ")})`);
  }
  return { findings, total: files.size, counts };
}

export function reportDbTestRunners(root, tracked, tier) {
  try {
    const { findings, total, counts } = auditDbTestRunners(root, tracked, tier);
    if (findings.length) throw new Error(findings.join("\n"));
    const summary = Object.entries(counts).map(([name, count]) => `${name} ${count}`);
    console.log(`✓ ${total} database tests (${summary.join(", ")})`);
    return true;
  } catch (error) {
    console.error(`✗ database test runner audit: ${error.message}`);
    return false;
  }
}
