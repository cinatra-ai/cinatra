import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as gate from "../ci-pinned-tests-exist.mjs";
import { auditDbTestRunners, DB_EXCEPTIONS_FILE, readDbTestExceptions } from "../lib/db-runner-coverage.mjs";
import { makeFloorRepo, PULL_REQUEST_RUN, UNREADABLE_BASE_RUN } from "./floor-base-fixture.mjs";

const cleanup = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()();
});

const file = "src/x.integration.test.ts";
const issue = "https://github.com/cinatra-ai/cinatra/issues/7514";
const reason = "The CI job has no database service yet.";
const entry = { file, issue, reason };
const config = "vitest/integration/1.config.ts";
const pin = (path) => `pnpm exec vitest run ${path}`;
const tierScript = { "test:x": `vitest run --config ${config}` };
const discovery = (include, exclude = []) => `export default { test: ${JSON.stringify({ include, exclude })} }`;

// As in the package fixtures the file list stands in for git's inventory.
// Commands below are inert workflow text. Each fixture supplies its own Redis URL.
function audit({
  files = [file], run = "echo idle", cwd, step, trigger = "on: pull_request",
  workflow = "build-image.yml", configs = {}, scripts = {}, exceptions = [], tiers = [],
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "db-runners-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  function write(path, content) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), typeof content === "string" ? content : JSON.stringify(content));
  }
  write(`.github/workflows/${workflow}`, [
    trigger,
    "env:",
    "  REDIS_URL: redis://127.0.0.1:16379/1",
    "jobs:",
    "  agents-integration-db:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - name: suite",
    ...(cwd ? [`        working-directory: ${cwd}`] : []),
    ...(step ? [`        ${step}`] : []),
    `        run: ${run}`,
  ].join("\n"));
  write("package.json", { scripts });
  for (const path of files) write(path, "// fixture");
  for (const [path, content] of Object.entries(configs)) write(path, content);
  write(DB_EXCEPTIONS_FILE, { exceptions });
  write(gate.ROOT_TIER_EXCEPTIONS_FILE, { exceptions: tiers.map((config) => ({ config, slice: issue, reason })) });
  return auditDbTestRunners(gate, root, { tracked: files, pkgDirs: new Map() });
}

function expectGap(report, path = file) {
  expect(report.findings).toEqual([expect.stringContaining(`${path}: no blocking runner`)]);
  expect(report.findings[0]).toContain("Wire");
}

describe("database test names and exact root pins", () => {
  it.each([file, "a.integration.test.tsx", "__tests__/integration/x.test.ts", "src/__tests__/integration/sub/x.test.tsx"])(
    "requires a runner for %s and accepts its exact pin",
    (path) => {
      const files = [path];
      expectGap(audit({ files }), path);
      const report = audit({ files, run: pin(path) });
      expect(report.findings).toEqual([]);
      expect([...report.rows.pin]).toEqual(files);
    },
  );

  it("leaves other names outside the inventory", () => {
    const files = ["x.integration.test.js", "src/__tests__/integrations/a.test.ts", "integration/a.test.tsx", "x.integration.spec.ts"];
    expect(audit({ files }).files.size).toBe(0);
  });

  it.each([
    { workflow: "agents-integration-diagnostic.yml", trigger: "on:\n  schedule:\n    - cron: '0 1 * * *'\n  workflow_dispatch:" },
    { trigger: "on: workflow_dispatch" },
    { trigger: "on:\n  push:\n    branches: [other]" },
    { trigger: "on:\n  push:\n    tags: ['v*']" },
    { step: "continue-on-error: true" },
    { step: "if: false" },
    { run: pin(file) + " || true" },
    { run: pin(file) + " --changed" },
    { run: pin(file) + " --unknown" },
    { run: pin("--outputFile " + file) },
    { run: pin("x.integration.test.ts") },
    { cwd: "packages/p" },
  ])("refuses a pin without proof of a blocking run %j", (opts) => {
    expectGap(audit({ run: pin(file), ...opts }));
  });

  it.each(["on: [merge_group]", "on:\n  push:\n    branches: [main]"])("credits %s", (trigger) => {
    expect(audit({ run: pin(file), trigger }).rows.pin.has(file)).toBe(true);
  });
});

describe("database suites", () => {
  const cwd = "packages/agents";
  const agent = `${cwd}/${file}`;
  const run = "pnpm exec vitest run --config vitest.integration.config.ts";
  const agents = {
    cwd, files: [agent], configs: {
      [`${cwd}/vitest.integration.config.ts`]: discovery(["src/**/*.integration.test.ts"]),
      [`${cwd}/vitest.config.ts`]: discovery(["src/**/*.test.ts"], ["**/*.integration.test.ts"]),
    },
  };

  it("applies each agents exclusion only to its own run", () => {
    const other = `${cwd}/src/y.integration.test.ts`;
    const report = audit({
      ...agents, files: [agent, other],
      run: `${run} --exclude '**/z.integration.test.ts' --exclude='**/x.integration.test.ts' --no-coverage`,
    });
    expect([...report.rows.agents]).toEqual([other]);
    expectGap(report, agent);
  });

  it("refuses a filtered agents invocation or an undecidable exclusion", () => {
    for (const suffix of [" src/other", " --exclude $FILES", " --shard=1/2"]) {
      expectGap(audit({ ...agents, run: run + suffix }), agent);
    }
  });

  it("preserves the other base exclusions when agents drops its integration exclusion", () => {
    const other = `${cwd}/src/y.integration.test.ts`;
    const configs = {
      [`${cwd}/vitest.config.ts`]: discovery(["src/**/*.test.ts"], ["**/*.integration.test.ts", file]),
      [`${cwd}/vitest.integration.config.ts`]: `
        const baseExclude = (baseConfig.test?.exclude ?? []) as string[];
        const filteredExclude = baseExclude.filter(
          (entry) => entry !== "**/*.integration.test.ts",
        );
        export default { test: { include: ["src/**/*.integration.test.ts"], exclude: filteredExclude } };
      `,
    };
    const report = audit({ cwd, run, files: [agent, other], configs });
    expect([...report.rows.agents]).toEqual([other]);
    expectGap(report, agent);
  });

  const configs = { [config]: discovery([file]) };
  it("credits an aggregate test: script and counts a file only in the first matching row", () => {
    const scripts = { ...tierScript, "test:all": "pnpm test:x" };
    const report = audit({ scripts, configs, run: `pnpm test:all && ${pin(file)}` });
    expect([...report.rows.tier]).toEqual([file]);
    expect(report.rows.pin.size).toBe(0);
  });

  it("refuses uncalled, directly invoked or narrowed tiers", () => {
    for (const run of ["echo idle", tierScript["test:x"], "pnpm test:x --changed"]) {
      expectGap(audit({ scripts: tierScript, configs, run }));
    }
  });

  it("names the rule and file when a computed tier cannot prove discovery", () => {
    const report = audit({
      scripts: tierScript, run: "pnpm test:x",
      configs: { [config]: "export default { test: { include: computed } }" },
    });
    expectGap(report);
    expect([...report.refused][0]).toContain(`root test: tier ${config}`);
  });

  it("accepts a recorded config and reports double recording", () => {
    const opts = { configs, tiers: [config] };
    expect(audit(opts).findings).toEqual([]);
    expect(audit({ ...opts, exceptions: [entry] }).findings[0]).toContain(`${file}: recorded twice via ${config}`);
  });

  it("requires wholesale package discovery, including the unit config's exclusions", () => {
    const path = "packages/p/" + file;
    const pkg = { files: [path], cwd: "packages/p", run: "pnpm exec vitest run" };
    const unit = (exclude) => ({ "packages/p/vitest.config.ts": discovery(["src/**/*.test.ts"], exclude) });
    expect([...audit({ ...pkg, configs: unit([]) }).rows.unit]).toEqual([path]);
    expectGap(audit({ ...pkg, configs: unit(["**/*.integration.test.ts"]) }), path);
    expectGap(audit({ ...pkg, run: pin(file), configs: unit([]) }), path);
  });
});

describe("database exceptions", () => {
  it("accepts a recorded gap, rejects missing files and retires wired entries", () => {
    const exceptions = [entry];
    expect(audit({ exceptions }).findings).toEqual([]);
    expect(audit({ exceptions, files: [] }).findings[0]).toContain(`${file}: missing tracked database test, remove`);
    expect(audit({ exceptions, run: pin(file) }).findings[0]).toContain(`${file}: already has a runner, remove`);
  });

  it.each(["file", "issue", "reason"])("requires %s", (key) => {
    const exceptions = [{ ...entry, [key]: " " }];
    expect(() => readDbTestExceptions("", JSON.stringify({ exceptions }))).toThrow(`non-empty ${key}`);
  });

  it.each(["#1", issue + "/edit", issue.replace("cinatra-ai", "other"), issue.replace("7514", "0")])(
    "rejects %s as a repository issue", (issue) => {
      expect(() => audit({ exceptions: [{ ...entry, issue }] })).toThrow("cinatra-ai/cinatra issue URL");
    },
  );

  it("rejects duplicate files", () => {
    expect(() => audit({ exceptions: [entry, entry] })).toThrow("remove the duplicate");
  });

  function compare(base, head, env = PULL_REQUEST_RUN) {
    const fixture = makeFloorRepo({
      base: {
        [gate.PACKAGE_EXCEPTIONS_FILE]: { exceptions: [] },
        [gate.ROOT_TIER_EXCEPTIONS_FILE]: { exceptions: [] },
        [DB_EXCEPTIONS_FILE]: base,
      },
      head: { [DB_EXCEPTIONS_FILE]: { exceptions: head } },
    });
    cleanup.push(fixture.cleanup);
    return gate.checkLedgersAgainstBase({ repoRoot: fixture.root, env })
      .find((result) => result.lines[0].includes(DB_EXCEPTIONS_FILE));
  }

  it("rejects a replacement even at equal size and accepts retirement", () => {
    const base = { exceptions: [{ ...entry, file: "old.integration.test.ts" }] };
    expect(compare({ exceptions: [] }, [entry])).toMatchObject({ ok: false, growth: [file] });
    expect(compare(base, [entry])).toMatchObject({ ok: false, growth: [file] });
    expect(compare(base, [])).toMatchObject({ ok: true, status: "held" });
  });

  it("fails closed for an unresolved base and invalid base entries", () => {
    expect(compare({ exceptions: [] }, [], UNREADABLE_BASE_RUN).lines[0]).toContain("did not resolve");
    expect(compare({ exceptions: [{ file }] }, [])).toMatchObject({ ok: false, status: "unreadable" });
  });
});

describe("the checked-out tree", () => {
  it("has no database runner findings", () => {
    expect(auditDbTestRunners(gate).findings).toEqual([]);
  });

  it("has live examples of every run row", () => {
    const { rows } = auditDbTestRunners(gate);
    for (const key of ["agents", "tier", "pin", "unit"]) expect(rows[key].size, key).toBeGreaterThan(0);
  });
});
