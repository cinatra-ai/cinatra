// red-first-expect: core-declared-value-gate
// Each fixture pins its own local git checkout. Only the test of record reads the repository.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { envWithoutBase, makeFloorRepo, PULL_REQUEST_RUN } from "./floor-base-fixture.mjs";

const load = () => import("../core-declared-value-gate.mjs");
const LIST = "scripts/audit/core-declared-value-gate.recorded.json";
const GATE = "scripts/audit/core-declared-value-gate.mjs";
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

async function check({
  source = code(), entries = [], rows = [row("example_lookup")], cinatra = manifest,
  folder = "example-page-reading", missing, base, dirty = false,
} = {}) {
  const g = await load();
  const head = { [FILE]: source, [LIST]: list(entries), [GATE]: "// fixture" };
  let root;
  if (base) {
    const fixture = makeFloorRepo({ base, head });
    cleanup.push(fixture.cleanup);
    root = fixture.root;
  } else {
    root = mkdtempSync(join(tmpdir(), "core-declared-value-"));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    for (const [file, value] of Object.entries(head)) write(root, file, value);
  }

  const dir = join(root, "extensions", PACK.slice(1));
  write(dir, "package.json", { name: PACK, cinatra });
  if (folder) write(dir, `skills/${folder}/SKILL.md`, "# Example");
  git(dir, "init", "-q");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "pin");
  const pin = { packageName: PACK, resolvedSha: git(dir, "rev-parse", "HEAD") };
  if (dirty) write(dir, "package.json", { name: PACK, cinatra: {} });
  const absent = { packageName: "@example-org/absent", resolvedSha: "a".repeat(40) };
  const required = missing === "required" ? [pin, absent] : [pin];
  const dev = missing === "dev" ? [absent] : [];
  write(root, "cinatra-required-extensions.lock.json", { packages: required });
  write(root, "cinatra-dev-extensions.lock.json", { packages: dev });
  write(root, "package.json", { cinatra: { devExtensions: {} } });
  write(root, "src/lib/background-jobs-names.ts", 'export const BACKGROUND_JOB_NAMES = { run: "example-job" };');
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

  it("accepts another id and ignores comments and unquoted keys", async () => {
    const source = `// "${MODEL}"\nconst x = { example_model: "example-model-4" };`;
    const r = await check({ source, cinatra: { llmProvider: { models: { default: MODEL, allowed: ["example_model"] } } } });
    expect(r.ok, text(r)).toBe(true);
  });
});

describe("skill names", () => {
  it("reads both capabilities and skill folders", async () => {
    const r = await check({ source: code(SKILL, "example-page-reading") });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain(`skill name :: ${FILE} :: ${SKILL}`);
    expect(text(r)).toContain(`skill name :: ${FILE} :: example-page-reading`);
  });

  it("accepts longer text, a single word and a core job", async () => {
    const r = await check({ source: code(`Use ${SKILL}`, "reading", "example-job") });
    expect(r.ok, text(r)).toBe(true);
    expect(r.counts.skillNames).toBe(2);
  });
});

describe("tool prefixes", () => {
  it("counts registrations and reports the first literal line", async () => {
    const r = await check({ source: "\n" + code(TOOL, TOOL), rows: [row(TOOL)] });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain(`tool prefix :: ${FILE} :: ${TOOL} at ${FILE}:2 (${PACK})`);
  });

  it("accepts a prefix later in a name and a passthrough admission", async () => {
    const r = await check({ rows: [row(`other_${TOOL}`), row(TOOL, "passthrough")] });
    expect(r.ok, text(r)).toBe(true);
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

  it("names a missing development pack and keeps its recorded value", async () => {
    const value = "example-absent-model";
    const r = await check({ source: code(value), entries: [entry(1, value)], missing: "dev" });
    expect(r.ok, text(r)).toBe(true);
    expect(r.counts.packsRead).toBe(1);
    expect(text(r)).toContain("@example-org/absent");
    expect(r.counts.items).toBe(1);
  });
});

describe("reading errors", () => {
  it("refuses a missing required pack", async () => {
    const r = await check({ missing: "required" });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("@example-org/absent");
  });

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
  const floor = (source, entries = []) => ({ [GATE]: "// fixture", [LIST]: list(entries), [FILE]: source });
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

  it("accepts the change that introduces the check", async () => {
    const r = await check({ base: { [FILE]: code() }, ...head });
    expect(r.ok, text(r)).toBe(true);
    expect(text(r)).toContain("introduces the check");
  });

  it("accepts a new declaration for a string already in the file", async () => {
    const r = await check({ base: floor(code(MODEL, "example-other")), ...head });
    expect(r.ok, text(r)).toBe(true);
  });

  it("accepts a newly declared skill already in the file", async () => {
    const r = await check({ base: floor(code(SKILL)), source: code(SKILL), entries: [entry(1, SKILL, "skill name")] });
    expect(r.ok, text(r)).toBe(true);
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
  const r = g.runCheck({ repoRoot: g.REPO_ROOT, env: process.env });
  expect(r.ok, text(r)).toBe(true);
  expect(r.counts.items).toBe(r.counts.recorded);
  if (!r.notRead.length) {
    expect(r.counts.modelIds).toBeGreaterThan(0);
    expect(r.counts.skillNames).toBeGreaterThan(0);
    expect(r.counts.prefixes).toBeGreaterThan(0);
  }
}, 120_000);
