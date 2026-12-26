// red-first-expect: core-declared-value-gate
// Each fixture pins its own local git checkout. Only the test of record reads the repository.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { requiredOnlyTree } from "../../ci/required-only-root-suite.mjs";
import { envWithoutBase, makeFloorRepo, PULL_REQUEST_RUN } from "./floor-base-fixture.mjs";

const load = () => import("../core-declared-value-gate.mjs");
const LIST = "scripts/audit/core-declared-value-gate.recorded.json";
const GATE = "scripts/audit/core-declared-value-gate.mjs";
const JOBS = "src/lib/background-jobs-names.ts";
const jobs = (name, schedule = "example-loop-daily") => `export const BACKGROUND_JOB_NAMES = { run: "${name}" };
export const EXAMPLE_LOOP_JOB_ID = "${schedule}";`;
const FILE = "src/example.ts";
const PACK = "@example-org/example-pack";
const MODEL = "example-model-2";
const SKILL = "example-page-writing";
const TOOL = "examplemail_send";
const code = (...values) => `const values = ${JSON.stringify(values)};\n`;
const row = (primitiveName, road = "mcp") => ({ primitiveName, file: FILE, road });
const entry = (count = 1, value = MODEL, kind = "model id") => ({ kind, file: FILE, value, count, issue: "cinatra#1" });
const list = (entries) => ({ note: "fixture", entries });
const text = (result) => result.lines.join("\n");
const manifest = {
  kind: "connector",
  llmProvider: { models: { default: MODEL, allowed: ["example-model-3"] } },
  capabilities: { write: SKILL, read: "reading", job: "example-job" },
  mcpPrimitivePrefixes: ["examplemail_"],
};

const cleanup = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()();
});

function write(root, file, content) {
  const path = join(root, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content));
}

function git(cwd, ...args) {
  return execFileSync("git", [
    "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false",
    "-c", "user.email=fixture@example.invalid", "-c", "user.name=fixture", ...args,
  ], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

const REQUIRED = "cinatra-required-extensions.lock.json";
const DEV = "cinatra-dev-extensions.lock.json";

function pack(name, cinatra, folder, base) {
  const dir = mkdtempSync(join(tmpdir(), "example-pack-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, "init", "-q");
  const pin = (settings, message) => {
    write(dir, "package.json", { name, cinatra: settings });
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", message);
    return { packageName: name, resolvedSha: git(dir, "rev-parse", "HEAD") };
  };
  const before = base && pin({}, "before declarations");
  if (folder) write(dir, `skills/${folder}/SKILL.md`, "# Example");
  return { dir, before, after: pin(cinatra, "declare values") };
}

async function check({
  source = code(), entries = [], rows = [row("example_lookup")], cinatra = manifest,
  folder = "example-page-reading", missing, base, dirty = false, files = {},
  change = "moved", shared, missingLock, unreadable,
} = {}) {
  const g = await load();
  const primary = pack(PACK, cinatra, folder, base);
  const other = shared && pack("@example-org/second", manifest, null, base);
  const locks = (pins, second = other?.after) => ({
    [REQUIRED]: { packages: [...(missing === "dev" ? [] : pins), ...(other ? [second] : [])] },
    [DEV]: { packages: missing === "dev" ? pins : [] },
  });
  const head = { [JOBS]: jobs("example-job"), [FILE]: source, [LIST]: list(entries), [GATE]: "// fixture", ...files, ...locks([primary.after]) };
  let root;
  if (base) {
    const pins = change === "new" ? [] : [change === "unchanged" ? primary.after : primary.before];
    const before = { ...locks(pins, shared === "moved" ? other.before : other?.after), ...base };
    if (missingLock) delete before[missingLock];
    const fixture = makeFloorRepo({ base: before, head });
    cleanup.push(fixture.cleanup);
    root = fixture.root;
    if (unreadable) {
      // Keep the path in the base tree while withholding its blob.
      const id = git(root, "rev-parse", `origin/main:${unreadable}`);
      renameSync(join(root, ".git/objects", id.slice(0, 2), id.slice(2)), join(root, ".git/withheld"));
    }
  } else {
    root = mkdtempSync(join(tmpdir(), "core-declared-value-"));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    for (const [file, value] of Object.entries(head)) write(root, file, value);
  }

  if (dirty) write(primary.dir, "package.json", { name: PACK, cinatra: {} });
  for (const checkout of [!missing && primary, other]) {
    if (!checkout) continue;
    const dest = join(root, "extensions", checkout.after.packageName.slice(1));
    mkdirSync(dirname(dest), { recursive: true });
    renameSync(checkout.dir, dest);
  }
  write(root, "package.json", { cinatra: { devExtensions: {} } });
  write(root, "src/lib/authz/__generated__/inventory.json", { primitives: rows });
  const env = base ? { ...envWithoutBase(), ...PULL_REQUEST_RUN } : envWithoutBase();
  return g.runCheck({ repoRoot: root, env });
}

describe("model ids", () => {
  it("reads a quoted key and an allowed id from the pinned manifest", async () => {
    const r = await check({ source: 'const x = { "example-model-2": 1 };\nconst y = "example-model-3";', dirty: true });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain(`model id :: ${FILE} :: ${MODEL} at ${FILE}:1 (${PACK})`);
    expect(text(r)).toContain(`example-model-3 at ${FILE}:2`);
  });

  it.each([
    ["comment", '// "example_id"', false],
    ["unquoted key", "const x = { example_id: 1 };", false],
    ["longer text", 'const x = "use example_id";', false],
    ["substitution", "const x = `example_id${suffix}`;", false],
    ["quoted key", 'const x = { "example_id": 1 };', true],
    ["plain template", "const x = `example_id`;", true],
    ["JSX text", "const x = <p>  example_id  </p>;", true],
  ])("checks %s", async (_, source, match) => {
    const file = "src/example.tsx";
    const r = await check({ files: { [file]: source }, cinatra: { llmProvider: { models: { default: "example_id" } } } });
    expect(r.ok, text(r)).toBe(!match);
    if (match) expect(text(r)).toContain(`model id :: ${file} :: example_id`);
  });
});

describe("product files", () => {
  const skipped = [
    "node_modules", ".git", ".next", ".turbo", "dist", "build", "coverage", "__tests__", "tests",
    "__stubs__", "__mocks__", "__fixtures__", "__snapshots__", "fixtures", "test-support", "mocks", "e2e",
  ].map((dir) => `packages/example/src/${dir}/x.ts`).concat([
    "x.test.ts", "x.spec.js", "x.stories.tsx", "x.fixture.ts", "fixtures.ts", "testing.ts",
    "conformance-fixtures.ts", "x.d.ts", "x.d.mts", "x.d.cts", "vitest.config.ts", "vite.config.ts",
    "generated/list.ts", "authz/__generated__/x.ts", "object-history/__generated__/x.ts",
  ].map((name) => `src/lib/${name}`), "src/app/design-fixtures/x.ts");
  const included = [
    "src/app/example/test/route.ts", "src/lib/fixture-list.ts", "packages/example/src/generated/list.ts",
    "src/lib/stories.ts", "src/lib/testing-tools.ts", "src/lib/mocks-extra/x.ts",
  ];

  it("reports only the product paths", async () => {
    const files = Object.fromEntries([...skipped, ...included].map((file) => [file, code(MODEL)]));
    const r = await check({ files });
    expect(r.counts?.items, text(r)).toBe(included.length);
    for (const file of included) expect(text(r)).toContain(`model id :: ${file} :: ${MODEL}`);
  });
});

describe("skill names", () => {
  it("reads both capabilities and skill folders", async () => {
    const r = await check({ source: code(SKILL, "example-page-reading") });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain(`skill name :: ${FILE} :: ${SKILL}`);
    expect(text(r)).toContain(`skill name :: ${FILE} :: example-page-reading`);
  });

  it.each([
    ["reading", false], ["Écrire42", false], ["example-job", false], ["example-loop-daily", true],
    ["write-report", true], ["write_report", true], ["write report", true],
    ["write.report", true], ["example-job-extra", true],
  ])("checks %s", async (name, match) => {
    const r = await check({ source: code(name), cinatra: { capabilities: { write: name } } });
    expect(r.ok, text(r)).toBe(!match);
    if (match) expect(text(r)).toContain(`skill name :: ${FILE} :: ${name}`);
  });
});

describe("tool prefixes", () => {
  it.each([
    [row(TOOL, "passthrough"), false],
    [row(`other_${TOOL}`), false],
    [row(TOOL), true],
  ])("checks %j against the prefix", async (tool, match) => {
    const r = await check({ source: "\n" + code(TOOL, TOOL), rows: [tool] });
    expect(r.ok, text(r)).toBe(!match);
    if (match) expect(text(r)).toContain(`tool prefix :: ${FILE} :: ${TOOL} at ${FILE}:2 (${PACK})`);
  });

  it("keeps a recorded tool while its row stands without the prefix", async () => {
    const r = await check({ rows: [row(TOOL)], entries: [entry(1, TOOL, "tool prefix")], cinatra: {} });
    expect(r.ok, text(r)).toBe(true);
  });
});

describe("the recorded list", () => {
  it("accepts exactly the recorded count", async () => {
    const r = await check({ source: code(MODEL), entries: [entry()] });
    expect(r.ok, text(r)).toBe(true);
  });

  it.each([
    ["widened", code(MODEL, MODEL), 1, "count 1 -> 2"],
    ["narrowed", code(MODEL), 2, "count 2 -> 1"],
    ["gone", code(), 1, "is gone"],
  ])("refuses a %s entry", async (_, source, count, message) => {
    const r = await check({ source, entries: [entry(count)] });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain(message);
  });

  it("counts every place even after the declaration is removed", async () => {
    const r = await check({ source: code(MODEL, MODEL), entries: [entry()], cinatra: {} });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("count 1 -> 2");
  });

  it.each([["dev", true], ["required", false]])("checks a missing %s pack", async (missing, ok) => {
    const r = await check({ source: code(MODEL), entries: [entry()], missing });
    expect(r.ok, text(r)).toBe(ok);
    expect(text(r)).toContain(PACK);
    if (ok) expect(r.counts).toMatchObject({ packsRead: 0, items: 1 });
    else expect(text(r)).toContain("is not checked out");
  });
});

describe("reading errors", () => {
  it("refuses malformed entries", async () => {
    const r = await check({ entries: [entry(0)] });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("positive whole count");
  });

  it.each([
    [{ llmProvider: { models: { allowed: [2] } } }, "models.allowed"],
    [{ capabilities: { write: false } }, "capabilities"],
    [{ mcpPrimitivePrefixes: "examplemail_" }, "mcpPrimitivePrefixes"],
    [{}, "no declared values"],
  ])("refuses an unreadable or empty declaration set %j", async (cinatra, message) => {
    const r = await check({ cinatra, folder: null });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain(message);
  });
});

describe("against the base branch", () => {
  const floor = (source, entries = []) => ({ [JOBS]: jobs("example-job"), [GATE]: "// fixture", [LIST]: list(entries), [FILE]: source });
  const head = { source: code(MODEL), entries: [entry()] };

  it("refuses a new entry in a new file", async () => {
    const r = await check({ base: { [LIST]: list([]) }, ...head });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain(`${MODEL} (new)`);
  });

  it("refuses a raised count even if the base held both places", async () => {
    const source = code(MODEL, MODEL);
    const r = await check({ base: floor(source, [entry()]), source, entries: [entry(2)] });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("count 1 -> 2");
  });

  it("accepts removal", async () => {
    const r = await check({ base: floor(head.source, head.entries) });
    expect(r.ok, text(r)).toBe(true);
  });

  it.each([
    ["neither", {}, true, undefined],
    ["only the gate", { [GATE]: "// base" }, false, GATE],
    ["only the unreadable list", { [LIST]: list([]) }, false, LIST],
    ["only the list before growth", { [LIST]: list([]) }, false, undefined],
  ])("checks introduction when the base holds %s", async (_, base, ok, unreadable) => {
    const r = await check({ base: { [FILE]: code(), ...base }, ...head, unreadable });
    expect(r.ok, text(r)).toBe(ok);
    expect(text(r).includes("introduces the check")).toBe(ok);
  });

  it.each([
    ["model id", MODEL, "moved"], ["skill name", SKILL, "moved"], ["model id", MODEL, "new"],
  ])("accepts an existing %s %s with a %s pin", async (kind, value, change) => {
    const source = code(value);
    const r = await check({ base: floor(source), source, entries: [entry(1, value, kind)], change });
    expect(r.ok, text(r)).toBe(true);
  });

  it.each([
    ["unchanged owner", { change: "unchanged" }],
    ["one unchanged co-owner", { shared: "unchanged" }],
    ["no owner", { cinatra: {} }],
    ["missing required lock", { missingLock: REQUIRED }],
    ["missing development lock", { missingLock: DEV }],
    ["invalid lock", { base: { ...floor(head.source), [DEV]: "{" } }],
    ["unchanged absent pack", { missing: "dev", change: "unchanged" }],
  ])("refuses an existing string with %s", async (_, options) => {
    const r = await check({ base: floor(head.source), ...head, ...options });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain(`model id :: ${FILE} :: ${MODEL} (new)`);
  });

  it.each([
    ["only an unread pack", undefined, head.source],
    ["a moved owner and an unread pack", "moved", head.source],
    ["no base match", undefined, code()],
  ])("refuses a new entry with %s", async (_, shared, source) => {
    const r = await check({ base: floor(source), ...head, missing: "dev", shared });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain(`${MODEL} (new)`);
    const notices = r.lines.filter((line) => line.includes("check out"));
    expect(notices).toEqual(source === head.source
      ? [expect.stringContaining(`model id :: ${FILE} :: ${MODEL}: check out the unread packs: ${PACK}`)] : []);
  });

  it.each([
    ["a dropped job", jobs(SKILL)],
    ["a job moved to a schedule id", jobs(SKILL), { [JOBS]: jobs("example-job", SKILL) }],
    ["an unreadable job file", "const x ="],
  ])("refuses a skill with %s despite a moved pin", async (_, before, files) => {
    const source = code(SKILL);
    const base = { ...floor(source), [JOBS]: before };
    const r = await check({ base, source, files, entries: [entry(1, SKILL, "skill name")] });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain(`skill name :: ${FILE} :: ${SKILL} (new)`);
  });

  it.each([code("example-other"), `const x = "${MODEL}" +`, code(`use ${MODEL}`)])(
    "refuses a new entry without a whole string in parseable base code %s", async (source) => {
      const r = await check({ base: floor(source), ...head });
      expect(r.ok).toBe(false);
      expect(text(r)).toContain(`${MODEL} (new)`);
    },
  );

  it("refuses a new entry with too few places at the base", async () => {
    const r = await check({ base: floor(code(MODEL)), source: code(MODEL, MODEL), entries: [entry(2)] });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain(`${MODEL} (new)`);
  });

  it("refuses a new tool even if the string stood at the base", async () => {
    const r = await check({ base: floor(code(TOOL)), source: code(TOOL), rows: [row(TOOL)], entries: [entry(1, TOOL, "tool prefix")] });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain(`${TOOL} (new)`);
  });
});

it("holds the recorded list on the repository tree", async () => {
  const g = await load();
  const requiredOnly = requiredOnlyTree();
  const r = g.runCheck({ repoRoot: g.REPO_ROOT, env: requiredOnly ? envWithoutBase() : process.env });
  expect(r.ok, text(r)).toBe(true);
  expect(r.counts.items).toBe(r.counts.recorded);
  if (!requiredOnly) {
    expect(r.notRead, text(r)).toEqual([]);
    expect(r.counts.modelIds).toBeGreaterThan(0);
    expect(r.counts.skillNames).toBeGreaterThan(0);
    expect(r.counts.prefixes).toBeGreaterThan(0);
  }
}, 120_000);
