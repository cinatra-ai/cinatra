import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as gate from "../ci-pinned-tests-exist.mjs";
import { auditDbTestRunners, DB_EXCEPTIONS_FILE, readDbTestExceptions, repoPath } from "../lib/db-runner-coverage.mjs";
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

const gap = "src/__tests__/integration/gap.test.ts";
const none = () => [];
const audit = (root, files, list, ownSteps = [], tiers = tier) => auditDbTestRunners(root, files, tiers, list, ownSteps);

it("reads both name patterns under src/ and no other test", () => {
  const files = [file, "src/nested/run.integration.test.tsx", own, gap];
  const { root } = fixture([]);
  const { findings, total } = audit(root, [...files, pkg, "src/unit.test.ts", "src/integration/other.test.ts"], none);
  expect(total).toBe(4);
  expect(findings).toEqual(files.map(path => expect.stringContaining(`${path}: add`)));
});

it("counts each of the four groups", () => {
  const run = "src/run.integration.test.ts";
  const other = "vitest/integration/2.config.ts";
  const files = [file, run, own, gap];
  const { root } = fixture(files, [entry]);
  const list = (_, path) => path === config ? [run] : [gap];
  expect(audit(root, files, list, [own], { tiers: [config, other], exempt: [{ config: other, files: [gap] }] })).toEqual({
    findings: [], total: 4, counts: { Vitest: 1, "own step": 1, "recorded config": 1, "recorded file": 1 },
  });
});

it("names a file added to a config that no step runs, and a recorded one that left it", () => {
  const { root } = fixture([file, gap]);
  const tiers = { tiers: [config], exempt: [{ config, files: [file, "src/gone.integration.test.ts"] }] };
  expect(audit(root, [file, gap], () => [file, gap], [], tiers).findings).toEqual([
    expect.stringContaining(`${gap}: no blocking step runs ${config}`),
    expect.stringContaining("src/gone.integration.test.ts: remove"),
  ]);
});

it("wants the files of a config that no step runs recorded, also when it lists none", () => {
  const { root, write } = fixture([]);
  write(config, `export default { test: { include: ["src/none.integration.test.ts"] } }`);
  const check = files => audit(root, [], undefined, [], { tiers: [config], exempt: [{ config, files }] }).findings;
  expect(check(undefined)).toEqual([`${config}: record its files, an empty list when it has none`]);
  expect(check([])).toEqual([]);
}, 20_000);

it("names a file in no group", () => {
  const { root } = fixture([file]);
  expect(audit(root, [file], none).findings).toEqual([expect.stringContaining(`${file}: add`)]);
});

it("names a file in two groups", () => {
  const { root } = fixture([file, own], [entry]);
  expect(audit(root, [file, own], () => [file, own], [own]).findings).toEqual([
    `${file}: keep only one group (Vitest, recorded file)`,
    `${own}: keep only one group (Vitest, own step)`,
  ]);
});

it("names a listed file that is gone, on both lists", () => {
  const { root } = fixture([], [entry]);
  expect(audit(root, [], none, [own]).findings).toEqual([
    expect.stringContaining(`${file}: remove`), expect.stringContaining(`${own}: remove`),
  ]);
});

it("does not judge a recorded file under packages/", () => {
  const { root } = fixture([], [{ ...entry, file: pkg }]);
  expect(audit(root, [pkg], none)).toMatchObject({ findings: [], total: 0 });
});

it("compares a Windows path of Vitest in the form of the repository", () => {
  const { root } = fixture([file, gap]);
  const other = "vitest/integration/2.config.ts";
  const listed = { [config]: "C:\\work\\repo\\src\\x.integration.test.ts", [other]: "C:/work/repo/src/__tests__/integration/gap.test.ts" };
  const list = (_, path) => [repoPath("C:\\work\\repo", listed[path], win32)];
  expect(audit(root, [file, gap], list, [], { tiers: [config, other], exempt: [{ config: other, files: [gap] }] })).toMatchObject({
    findings: [], counts: { Vitest: 1, "recorded config": 1 },
  });
});

it("takes the list from Vitest: a glob and an exclusion built at run time", () => {
  const excluded = "src/y.integration.test.ts";
  const files = [file, excluded];
  const { root, write } = fixture(files);
  write(config, `
    const base = ["${file}", "${excluded}"];
    export default { test: {
      include: ["src/**/*.integration.test.ts"],
      exclude: base.filter(path => path.includes("/y.")),
    } };
  `);
  const { findings, counts } = audit(root, files);
  expect(findings).toEqual([expect.stringContaining(`${excluded}: add`)]);
  expect(counts.Vitest).toBe(1);
}, 20_000);

it("does not read what a config prints", () => {
  const { root, write } = fixture([file]);
  write(config, `
    console.log("loading config");
    console.log("[]");
    export default { test: { include: ["${file}"] } };
  `);
  expect(audit(root, [file]).findings).toEqual([]);
}, 20_000);

it("lists files through a symlink to the checkout", () => {
  const { root, write } = fixture([file]);
  const link = join(fixture([]).root, "checkout");
  symlinkSync(root, link, "dir");
  write(config, `export default { test: { include: ["${file}"] } }`);
  expect(audit(link, [file]).findings).toEqual([]);
}, 20_000);

it("names a config that throws and removes the listing folder", () => {
  const { root, write } = fixture([file]);
  write(config, `
    import { writeFileSync } from "node:fs";
    writeFileSync("listing", process.argv.find(arg => arg.startsWith("--json=")).slice(7));
    console.error("broken config");
    throw new Error("failed to load");
  `);
  expect(() => audit(root, [file])).toThrow(`${config}: broken config`);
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

  it("takes no new file for a config that no step runs, once the base records its files", () => {
    const tierEntry = files => ({ exceptions: [{ config, slice: issue, reason, files }] });
    const compareTier = (base, head) => {
      const lists = { [gate.PACKAGE_EXCEPTIONS_FILE]: { exceptions: [] }, [DB_EXCEPTIONS_FILE]: { exceptions: [] } };
      const fixture = makeFloorRepo({
        base: { ...lists, [gate.ROOT_TIER_EXCEPTIONS_FILE]: tierEntry(base) },
        head: { [gate.ROOT_TIER_EXCEPTIONS_FILE]: tierEntry(head) },
      });
      cleanup.push(fixture.cleanup);
      return gate.checkLedgersAgainstBase({ repoRoot: fixture.root, env: PULL_REQUEST_RUN })
        .find(result => result.lines[0].includes(gate.ROOT_TIER_EXCEPTIONS_FILE));
    };
    expect(compareTier([file], [file, gap])).toMatchObject({ ok: false, growth: [`${config}: ${gap}`] });
    expect(compareTier([file, gap], [gap])).toMatchObject({ ok: true, status: "held" });
    expect(compareTier(undefined, [file])).toMatchObject({ ok: true, status: "held" });
    // The last file left: the empty record holds too, so no new file starts it again.
    expect(compareTier([file], [])).toMatchObject({ ok: true, status: "held" });
    expect(compareTier([], [file])).toMatchObject({ ok: false, growth: [`${config}: ${file}`] });
    expect(compareTier([], [])).toMatchObject({ ok: true, status: "held" });
  });

  it("fails closed for an unresolved base and invalid base entries", () => {
    expect(compare({ exceptions: [] }, [], UNREADABLE_BASE_RUN).lines[0]).toContain("did not resolve");
    expect(compare({ exceptions: [{ file }] }, [])).toMatchObject({ ok: false, status: "unreadable" });
  });
});
