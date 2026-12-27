import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as gate from "../ci-pinned-tests-exist.mjs";
import { auditDbTestRunners, DB_EXCEPTIONS_FILE, readDbTestExceptions } from "../lib/db-runner-coverage.mjs";
import { fixtureGit, makeFloorRepo, PULL_REQUEST_RUN, UNREADABLE_BASE_RUN } from "./floor-base-fixture.mjs";

const cleanup = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()();
});

const file = "src/x.integration.test.ts";
const issue = "https://github.com/cinatra-ai/cinatra/issues/7514";
const reason = "The CI job has no database service yet.";
const entry = { file, issue, reason };
const config = "vitest/integration/1.config.ts";

function fixture(files, exceptions = []) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "db-runners-")));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  function write(path, text = "") {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  for (const path of files) write(path);
  write(DB_EXCEPTIONS_FILE, JSON.stringify({ exceptions }));
  return { root, write };
}

const tier = { tiers: [config], exempt: [] };
const pkg = "packages/a/x.integration.test.ts";
const own = "src/__tests__/integration/sub/a.test.tsx";

it("counts each group once and checks package entries only for existence", () => {
  const run = "src/nested/run.integration.test.tsx";
  const gap = "src/__tests__/integration/gap.test.ts";
  const files = [file, run, own, gap, pkg, "src/unit.test.ts"];
  const { root } = fixture(files, [entry, { ...entry, file: pkg }]);
  const other = "vitest/integration/2.config.ts";
  const tiers = { tiers: [config, other], exempt: [{ config: other }] };
  const list = (_, path) => path === config ? [run, pkg] : [gap];
  expect(auditDbTestRunners(root, files, tiers, list, [own])).toEqual({
    findings: [], total: 4, counts: { Vitest: 1, "own step": 1, "recorded config": 1, "recorded file": 1 },
  });
});

it("names gaps, overlaps and missing entries on both lists", () => {
  const gap = "src/new.integration.test.ts";
  const gone = "src/gone.integration.test.ts";
  const files = [file, gap];
  const { root } = fixture(files, [entry, { ...entry, file: pkg }, { ...entry, file: gone }]);
  const { findings } = auditDbTestRunners(root, files, tier, () => [file], [own]);
  expect(findings).toEqual([
    expect.stringContaining(`${pkg}: remove`),
    expect.stringContaining(`${gone}: remove`),
    expect.stringContaining(`${own}: remove`),
    `${file}: keep only one group (Vitest, recorded file)`,
    expect.stringContaining(`${gap}: add`),
  ]);
});

it("keeps spaces and non-ASCII characters in tracked test paths", () => {
  const path = " 日本語 test.test.ts";
  const { root } = fixture([path]);
  fixtureGit(root, ["init", "-q"]);
  fixtureGit(root, ["add", path]);
  expect(gate.trackedTestPaths(root)).toEqual([path]);
});

it("uses the glob and exclusion even when the config logs an array", () => {
  const excluded = "src/y.integration.test.ts";
  const files = [file, excluded];
  const { root, write } = fixture(files);
  write(config, `
    const base = ["${file}", "${excluded}"];
    console.log("loading config");
    console.log(JSON.stringify(base));
    export default { test: {
      include: ["src/**/*.integration.test.ts"],
      exclude: base.filter(path => path.includes("/y.")),
    } };
  `);
  const result = auditDbTestRunners(root, files, tier, undefined, []);
  expect(result.findings).toEqual([expect.stringContaining(`${excluded}: add`)]);
  expect(result.counts.Vitest).toBe(1);
}, 20_000);

it("lists files through a symlink to the checkout", () => {
  const { root, write } = fixture([file]);
  const link = join(fixture([]).root, "checkout");
  symlinkSync(root, link, "dir");
  write(config, `export default { test: { include: ["${file}"] } }`);
  expect(auditDbTestRunners(link, [file], tier, undefined, []).findings).toEqual([]);
}, 20_000);

it("leaves all files uncovered when the config lists none", () => {
  const files = [file, own];
  const { root, write } = fixture(files);
  write(config, 'export default { test: { include: ["missing/**/*.test.ts"] } }');
  const { findings } = auditDbTestRunners(root, files, tier, undefined, []);
  expect(findings).toEqual(files.map(path => expect.stringContaining(`${path}: add`)));
}, 20_000);

it("names a config that throws and removes the listing folder", () => {
  const { root, write } = fixture([file]);
  write(config, `
    import { writeFileSync } from "node:fs";
    writeFileSync("listing", process.argv.find(arg => arg.startsWith("--json=")).slice(7));
    console.error("broken config");
    throw new Error("failed to load");
  `);
  expect(() => auditDbTestRunners(root, [file], tier)).toThrow(`${config}: broken config`);
  expect(existsSync(dirname(readFileSync(join(root, "listing"), "utf8")))).toBe(false);
}, 20_000);

describe("database exceptions", () => {
  it.each(["file", "issue", "reason"])("requires %s", (key) => {
    const exceptions = [{ ...entry, [key]: " " }];
    expect(() => readDbTestExceptions("", JSON.stringify({ exceptions }))).toThrow(`non-empty ${key}`);
  });

  it.each(["#1", issue + "/edit", issue.replace("cinatra-ai", "other"), issue.replace("7514", "0")])(
    "rejects %s as a repository issue", (issue) => {
      expect(() => readDbTestExceptions("", JSON.stringify({ exceptions: [{ ...entry, issue }] }))).toThrow("cinatra-ai/cinatra issue URL");
    },
  );

  it("rejects duplicate files", () => {
    expect(() => readDbTestExceptions("", JSON.stringify({ exceptions: [entry, entry] }))).toThrow("remove the duplicate");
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
