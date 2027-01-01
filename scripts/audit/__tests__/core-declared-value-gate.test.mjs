// red-first-expect: core-declared-value-gate
// Each fixture pins its own local git checkout. Only the test of record reads the repository.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { requiredOnlyTree } from "../../ci/required-only-root-suite.mjs";
import { envWithoutBase, makeFloorRepo, PULL_REQUEST_RUN } from "./floor-base-fixture.mjs";

const opened = vi.hoisted(() => new Set());
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal();
  return {
    ...fs,
    readFileSync(path, ...args) {
      opened.add(path);
      return fs.readFileSync(path, ...args);
    },
  };
});

const load = () => import("../core-declared-value-gate.mjs");
const LIST = "scripts/audit/core-declared-value-gate.recorded.json";
const GATE = "scripts/audit/core-declared-value-gate.mjs";
const JOBS = "src/lib/background-jobs-names.ts";
const SKILL = "example-page-writing";
const jobs = (name = "example-job", schedule = "example-daily") => `
const group = { run: "${name}" };
export const BACKGROUND_JOB_NAMES = { ...group };
export const EXAMPLE_LOOP_JOB_ID = "${schedule}";`;
const FILE = "src/example.ts";
const PACK = "@example-org/example-pack";
const MODEL = "example-model-2";
const INVENTORY = "src/lib/authz/__generated__/inventory.json";
const TOOL = "examplemail_send";
const code = (...values) => `const values = ${JSON.stringify(values)};\n`;
const row = (primitiveName, road = "mcp") => ({ primitiveName, file: FILE, road });
const entry = (count = 1, value = MODEL, kind = "model id") => ({ kind, file: FILE, value, count, issue: "cinatra#1" });
const list = (entries) => ({ stage: 6, note: "fixture", entries });
const text = (result) => result.lines.join("\n");
const unrelated = { mcpPrimitivePrefixes: ["exampleother_"] };
const manifest = {
  kind: "connector",
  capabilities: { write: SKILL },
  llmProvider: { models: { default: MODEL, allowed: [MODEL, "example-model-3"] } },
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

const CONFIG = "cinatra/config.json";

function pack(name, cinatra, moved, folder, previous = {}, linked = false, config, previousConfig) {
  const dir = mkdtempSync(join(tmpdir(), "example-pack-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, "init", "-q");
  const pin = (settings, message) => {
    write(dir, "package.json", { name, cinatra: settings });
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", message);
    return { packageName: name, resolvedSha: git(dir, "rev-parse", "HEAD") };
  };
  if (previousConfig !== undefined) write(dir, CONFIG, previousConfig);
  const before = moved ? pin(previous, "previous declarations") : undefined;
  if (config !== undefined) write(dir, CONFIG, config);
  if (linked) {
    if (linked === "chain") {
      write(dir, "target.md", "# Example");
      symlinkSync("target.md", join(dir, "example.md"));
    } else if (linked === "file") write(dir, "example.md", "# Example");
    mkdirSync(join(dir, "skills", folder), { recursive: true });
    symlinkSync("../../example.md", join(dir, "skills", folder, "SKILL.md"));
  } else if (folder) write(dir, `skills/${folder}/SKILL.md`, "# Example");
  return { dir, before, after: pin(cinatra, "declare values") };
}

async function check({
  source = code(), entries = [], rows = [row("example_lookup")], cinatra = manifest,
  folder, linked, missing, base, main, dirty = false, files = {},
  change = "moved", previous, secondPack, missingLock, unreadable,
  config, previousConfig, workingConfig, development = false, secondDevelopment,
} = {}) {
  const g = await load();
  const primary = pack(PACK, cinatra, base && change === "moved", folder, previous, linked, config, previousConfig);
  const secondManifest = secondDevelopment ?? { same: cinatra, unrelated }[secondPack] ?? manifest;
  const other = secondPack && pack("@example-org/second", secondManifest, secondPack === "moved");
  const locks = (pins, second = other?.after) => ({
    [REQUIRED]: { packages: [...(development || missing === "dev" ? [] : pins), ...(other && !secondDevelopment ? [second] : [])] },
    [DEV]: { packages: [...(development || missing === "dev" ? pins : []), ...(secondDevelopment ? [second] : [])] },
  });
  const headPins = change === "removed" ? [] : [primary.after];
  const head = { [JOBS]: jobs(), [FILE]: source, [LIST]: list(entries), [GATE]: "// fixture", ...files, ...locks(headPins) };
  let root;
  if (head[JOBS] === null) delete head[JOBS];
  if (base) {
    const pins = change === "new" ? [] : [primary.before ?? primary.after];
    const before = { ...locks(pins, other?.before), ...base };
    if (missingLock) delete before[missingLock];
    const fixture = makeFloorRepo({ base: before, head });
    cleanup.push(fixture.cleanup);
    root = fixture.root;
    if (main) {
      git(root, "checkout", "-q", "--detach", "origin/main");
      for (const [file, content] of Object.entries(main)) write(root, file, content);
      git(root, "add", "-A");
      git(root, "commit", "-qm", "main moves on");
      git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
      git(root, "checkout", "-q", "-");
    }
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

  if (linked === "uncommitted") write(primary.dir, "example.md", "# Example");
  if (dirty) write(primary.dir, "package.json", { name: PACK, cinatra: {} });
  if (workingConfig !== undefined) write(primary.dir, CONFIG, workingConfig);
  for (const checkout of [!missing && change !== "removed" && primary, other]) {
    if (!checkout) continue;
    const dest = join(root, "extensions", checkout.after.packageName.slice(1));
    mkdirSync(dirname(dest), { recursive: true });
    renameSync(checkout.dir, dest);
  }
  write(root, "package.json", { cinatra: { devExtensions: {} } });
  write(root, INVENTORY, { primitives: rows });
  const env = base ? { ...envWithoutBase(), ...PULL_REQUEST_RUN } : envWithoutBase();
  return { root, ...await g.runCheck({ repoRoot: root, env }) };
}

async function passes(options) {
  const r = await check(options);
  expect(r.ok, text(r)).toBe(true);
}

async function refuses(options, message) {
  const r = await check(options);
  expect(r.ok, text(r)).toBe(false);
  expect(text(r)).toContain(message);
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
    ["regular expression", "const x = /example_id/;", false],
    ["addition", 'const x = "example_" + "id";', false],
    ["partial span", "const x = `example_${suffix}`;", false],
    ["invalid tagged escape", "const x = tag`\\xZ${suffix}`;", false],
    ["longer text", 'const x = "use example_id";', true],
    ["substitution", "const x = `example_id${suffix}`;", false],
    ["quoted key", 'const x = { "example_id": 1 };', true],
    ["plain template", "const x = `example_id`;", true],
    ["JSX text", "const x = <p>  example_id  </p>;", true],
  ])("checks %s", async (_, source, match) => {
    const file = "src/example.tsx";
    const r = await check({ files: { [file]: source }, cinatra: { llmProvider: { models: { default: "example_id", allowed: ["example_id"] } } } });
    expect(r.ok, text(r)).toBe(!match);
    if (match) expect(text(r)).toContain(`model id :: ${file} :: example_id`);
  });

  it.each([
    ["whole string", 'const x = "ID";'],
    ["sentence", 'const x = "Use ID.";'],
    ["SQL", 'const x = "SELECT * FROM t WHERE model = \'ID\'";'],
    ["quoted key", 'const x = { "ID": 1 };'],
    ["whole template", "const x = `ID`;"],
    ["longer template", "const x = `Use ID.`;"],
    ["tagged template written as read", "const x = tag`Use ID.`;"],
    ["head of a template with a substitution", "const x = `Use ID or ${a}`;"],
    ["middle of a template with a substitution", "const x = `${a} ID ${b}`;"],
    ["tail of a template with a substitution", "const x = `${a}('ID')`;"],
    ["part of a tagged template written as read", "const x = tag`Use ID or ${a}`;"],
    ["part of a template type", "type X = `Use ID or ${string}`;"],
    ["part of a template inside a substitution", "const x = `${`Use ID or ${a}`}`;"],
    ["part of a tagged template inside a substitution", "const x = sql`a ${sql`'ID' = ${b}`}`;"],
    ["start of a head", "const x = `ID ${a}`;"],
    ["end of a tail", "const x = `${a} ID`;"],
    ["head with a point and more after it", "const x = `ID. ${a}`;"],
    ["JSX text", "const x = <p>Use ID.</p>;"],
    ["JSX attribute", 'const x = <p title="Use ID." />;'],
    ["JSON value", '{"items":["Use ID."]}', "packages/example/data.json"],
    ["JSON key", '{"org/ID":1}', "src/data.json"],
  ])("reads %s", async (_, template, file = "src/example.tsx") => {
    const options = (id) => ({ files: { [file]: template.replace("ID", id) } });
    await refuses(options(MODEL), `model id :: ${file} :: ${MODEL}`);
    await passes(options(`${MODEL}-mini`));
  });

  it.each([
    ["an id with a substitution directly after it", "const x = `ID${a}`;"],
    ["an id with a substitution directly before it", "const x = `${a}ID`;"],
    ["an id with a point and a substitution after it", "const x = `ID.${a}`;"],
    ["an id with a substitution and a point before it", "const x = `${a}.ID`;"],
    ["an id between two substitutions", "const x = `${a}ID${b}`;"],
    ["a part of a tagged template written another way than read", "const x = String.raw`a\\u0020ID ${a}`;"],
    ["a tagged template written another way than read", "const x = String.raw`a\\models\\ID`;"],
  ])("does not read %s", (_, template) =>
    passes({ files: { "src/example.tsx": template.replace("ID", MODEL) } }));

  it("does not trim a tagged template with written escapes around the id", () =>
    passes({ files: { "src/example.tsx": "const x = String.raw`\\nexample_id\\n`;" },
      cinatra: { llmProvider: { models: { allowed: ["example_id"] } } } }));

  it.each([["LF", "\n"], ["CRLF", "\r\n"]])("reads tagged templates in a file with %s line ends", async (_, end) => {
    const source = ["const x = tag`", "Use example-5", "or ${a}`;", "const y = tag`", "Use example-5", "`;"].join(end);
    await refuses({ source, cinatra: { llmProvider: { models: { allowed: ["example-5"] } } } },
      `model id :: ${FILE} :: example-5 at ${FILE}:2,5 (${PACK})`);
  });

  it("still reports a tagged template whose whole text is the id", () =>
    refuses({ files: { "src/example.tsx": "const x = tag`example\\_id`;" },
      cinatra: { llmProvider: { models: { allowed: ["example_id"] } } } }, "model id :: src/example.tsx :: example_id"));

  const declares = (...allowed) => ({ llmProvider: { models: { allowed } } });
  it.each([
    ["Use example-5.", true], ["'example-5'", true], ["org/example-5", true], ["example-5, then", true],
    ["example-5.5", false], ["example-5-mini", false], ["my-example-5", false],
    ["example-51", false], ["v1.example-5", false], ["example-5_x", false],
  ])("checks word boundaries in %s", async (value, match) => {
    const options = { source: code(value), cinatra: declares("example-5") };
    if (match) await refuses(options, `model id :: ${FILE} :: example-5`);
    else await passes(options);
  });

  it("reports only the longer id and treats its point literally", async () => {
    const r = await check({ source: code("Use example-5.5 or example-5x5"), cinatra: declares("example-5", "example-5.5") });
    expect(r.counts?.items, text(r)).toBe(1);
    expect(text(r)).toContain(`example-5.5 at ${FILE}:1 (${PACK})`);
  });

  const model = (value, count) => entry(count, value);
  it.each([
    ["with the same start", "org/example-5:latest",
      ["org/example-5", "org/example-5:latest"], [model("org/example-5:latest", 1)]],
    ["inside, in the middle", "org/example-5:latest",
      ["example-5", "org/example-5:latest"], [model("org/example-5:latest", 1)]],
    ["inside, at the end", "org/example-5",
      ["example-5", "org/example-5"], [model("org/example-5", 1)]],
    ["only overlapping", "org/model-5:latest",
      ["org/model-5", "model-5:latest"], [model("model-5:latest", 1), model("org/model-5", 1)]],
    ["twice in one text", "org/example-5 and org/example-5",
      ["example-5", "org/example-5"], [model("org/example-5", 2)]],
  ])("counts two ids that stand %s", (_, value, ids, entries) =>
    passes({ source: code(value), cinatra: declares(...ids), entries }));

  it.each([["example5", true], ["  example5  ", true], ["Use example5.", false]])(
    "checks a plain id in %s", async (value, match) => {
      const options = { source: code(value), cinatra: declares("example5") };
      if (match) await refuses(options, `model id :: ${FILE} :: example5`);
      else await passes(options);
    },
  );

  it("counts both occurrences in one template on their own lines", () =>
    refuses({ source: "const x = `Use\n" + MODEL + " or\n" + MODEL + ".`;", entries: [entry()] },
      `(count 1 -> 2) at ${FILE}:2,3`));

  it("counts an id in two parts of one template on their own lines", () =>
    refuses({ source: "const x = `" + MODEL + " ${a}\nUse " + MODEL + " ${b}`;", entries: [entry()] },
      `(count 1 -> 2) at ${FILE}:1,2`));

  it("does not read an id of letters and digits alone in a part of a template", () =>
    passes({ source: "const x = `example5 ${a} example5`;", cinatra: declares("example5") }));

  // No character stands for a substitution, so an id is compared with written text alone.
  it.each([["\u3400-5", "`${a}-5`"], ["5-\u3400", "`5-${a}`"], ["\ufffc-5", "`${a}-5`"], ["$-5", "`${a}-5`"], ["a-}", "`a-${a}`"]])(
    "does not complete the id %s with a substitution", (id, template) =>
      passes({ source: `const x = ${template};`, cinatra: declares(id) }));

  it.each([["example-5", "-5"], ["example-5-mini", "example-5"]])(
    "does not complete the id %s from the written part %s", (id, part) =>
      passes({ source: "const x = `${a}" + part + "${b}`;", cinatra: declares(id) }));

  it("counts two occurrences in one sentence", () =>
    refuses({ source: code(`Use ${MODEL} or ${MODEL}.`), entries: [entry()] }, `(count 1 -> 2) at ${FILE}:1,1`));
});

describe("product files", () => {
  it("names a broken JSON file", () =>
    refuses({ files: { "src/broken.json": '{"x":' } }, "src/broken.json does not parse"));

  it("reads a tsconfig with comments", () =>
    refuses({ files: { "packages/example/tsconfig.json": `{ // config\n"name": "${MODEL}" }` } },
      `model id :: packages/example/tsconfig.json :: ${MODEL}`));

  it.each(["__tests__", "fixtures", "__fixtures__"])("skips JSON under %s", (dir) =>
    passes({ files: { [`src/${dir}/data.json`]: { model: MODEL } } }));

  const skipped = [
    "node_modules", ".git", ".next", ".turbo", "dist", "build", "coverage", "__tests__", "tests",
    "__stubs__", "__mocks__", "__fixtures__", "__snapshots__", "fixtures", "test-support", "mocks", "e2e",
  ].map((dir) => `packages/example/src/${dir}/x.ts`).concat([
    "x.test.ts", "x.spec.js", "x.stories.tsx", "x.fixture.ts", "fixtures.ts", "testing.ts",
    "conformance-fixtures.ts", "x.d.ts", "x.d.mts", "x.d.cts", "vitest.config.ts", "vite.config.ts",
    "generated/list.ts", "authz/__generated__/x.ts", "object-history/__generated__/x.ts",
  ].map((name) => `src/lib/${name}`), "src/app/design-fixtures/x.ts", "packages/example/fixtures/x.ts");
  const included = [
    "src/app/example/test/route.ts", "src/lib/fixture-list.ts", "packages/example/src/generated/list.ts",
    "src/lib/stories.ts", "src/lib/testing-tools.ts", "src/lib/mocks-extra/x.ts",
  ];

  it("skips fixtures and other excluded paths but reads similar product paths", async () => {
    const files = Object.fromEntries([...skipped, ...included].map((file) => [file, code(MODEL)]));
    opened.clear();
    const r = await check({ files });
    for (const file of [FILE, ...included]) expect(opened).toContain(join(r.root, file));
    for (const file of skipped) expect(opened).not.toContain(join(r.root, file));
    expect(r.counts?.items, text(r)).toBe(included.length);
    for (const file of included) expect(text(r)).toContain(`model id :: ${file} :: ${MODEL}`);
  });
});

describe("skill names", () => {
  it("ignores sentences, whole templates with more text and JSON", () =>
    passes({ source: code(`Use ${SKILL}`) + "const x = `Use " + SKILL + "`;", files: { "src/data.json": [SKILL] } }));

  it.each([
    ["the head", "const x = `Use ID or ${a}`;"],
    ["a middle part", "const x = `${a} ID ${b}`;"],
    ["the tail", "const x = `${a}('ID')`;"],
    ["the start of a head", "const x = `ID ${a}`;"],
    ["the end of a tail", "const x = `${a}:ID`;"],
    ["a longer name with a slash", "const x = `skills/ID/${a}`;"],
    ["a sentence that ends before the substitution", "const x = `Use ID. ${a}`;"],
    ["a tagged template written as read", "const x = tag`Use ID or ${a}`;"],
    ["a template type", "type X = `ID:${string}`;"],
    ["a template inside a substitution", "const x = `${`ID ${a}`}`;"],
  ])("reads a name in %s of a template with a substitution", async (_, template) => {
    const options = (name) => ({ files: { "src/example.tsx": template.replace("ID", name) } });
    await refuses(options(SKILL), `skill name :: src/example.tsx :: ${SKILL} at src/example.tsx:1 (${PACK})`);
    await passes(options(`${SKILL}-extra`));
    await passes(options(`my-${SKILL}`));
  });

  it.each([
    ["a substitution directly after it", "const x = `ID${a}`;"],
    ["a substitution directly before it", "const x = `${a}ID`;"],
    ["a point and a substitution after it", "const x = `ID.${a}`;"],
    ["a substitution and a point before it", "const x = `${a}.ID`;"],
    ["a substitution inside it", "const x = `example-${a}-writing`;"],
    ["a tagged template written another way than read", "const x = String.raw`a\\u0020ID ${a}`;"],
  ])("does not read a name with %s", (_, template) =>
    passes({ files: { "src/example.tsx": template.replace("ID", SKILL) } }));

  it("gives a name in a part of a template its own line and counts each place", () =>
    refuses({ source: "const x = `Use\n" + SKILL + " ${a}\nor " + SKILL + " ${b}`;", entries: [entry(1, SKILL, "skill name")] },
      `(count 1 -> 2) at ${FILE}:2,3`));

  it("counts a whole name and a name in a part of a template together", () =>
    passes({ source: code(SKILL) + "const x = `Use " + SKILL + " or ${a}`;", entries: [entry(2, SKILL, "skill name")] }));

  it("reports only the longer of two names in a part of a template", async () => {
    const long = `team/${SKILL}`;
    const r = await check({ source: "const x = `" + long + " ${a}`;", cinatra: { ...manifest, capabilities: { write: SKILL, team: long } } });
    expect(r.counts?.items, text(r)).toBe(1);
    expect(text(r)).toContain(`skill name :: ${FILE} :: ${long} at ${FILE}:1`);
  });

  it("does not read a job of core or a name of letters and digits alone in a part of a template", async () => {
    for (const name of ["example-job", "writing"]) {
      await passes({ source: "const x = `Use " + name + " or ${a}`;", cinatra: { ...manifest, capabilities: { write: name } } });
    }
  });

  it.each([false, [SKILL], { write: false }, { write: "" }])("ignores invalid capabilities %j", (capabilities) =>
    passes({ cinatra: { kind: "connector", capabilities }, source: code(SKILL) }));

  it("reads a valid name beside ignored values", () =>
    refuses({
      cinatra: { kind: "connector", capabilities: { read: false, send: "", write: SKILL } },
      source: code(SKILL),
    }, `skill name :: ${FILE} :: ${SKILL}`));

  it("ignores skills without a kind", async () => {
    const folder = "example-page-reading";
    const capability = "example write";
    const options = {
      cinatra: { capabilities: { write: capability, run: "example-batch-job" } },
      folder, source: code("example-batch-job", capability, folder),
    };
    await passes(options);
  });

  it.each(["file", "chain"])("reads a linked SKILL.md (%s)", (linked) =>
    refuses({ folder: SKILL, linked, cinatra: { kind: "connector" }, source: code(SKILL) },
      `skill name :: ${FILE} :: ${SKILL}`));

  it.each(["missing", "uncommitted"])("ignores a linked SKILL.md with a %s target at the pin", (linked) =>
    passes({ folder: SKILL, linked, cinatra: { kind: "connector" }, source: code(SKILL) }));

  it("reads capabilities and skill folders at the pin", async () => {
    const folder = "example-page-reading";
    const r = await check({ source: code(SKILL, folder), folder, dirty: true });
    for (const name of [SKILL, folder]) expect(text(r)).toContain(`skill name :: ${FILE} :: ${name}`);
  });

  it.each([
    ["Écrire42", false], ["example-job", false], ["example-job-extra", true], ["example-daily", true],
    ["write-report", true], ["write_report", true], ["write report", true], ["write.report", true],
  ])("checks %s against the exported jobs", async (name, match) => {
    const r = await check({ source: code(name), cinatra: { ...manifest, capabilities: { write: name } } });
    expect(r.counts?.skillNames, text(r)).toBe(Number(match));
    expect(r.ok, text(r)).toBe(!match);
    if (match) expect(text(r)).toContain(`skill name :: ${FILE} :: ${name}`);
  });

  it.each([
    [null, "cannot load"],
    [`import "../example.ts";${jobs()}`, "cannot load"],
    ['throw new Error("broken jobs")', "cannot load"],
    ['export const OTHER = {}', "BACKGROUND_JOB_NAMES"],
    ['export const BACKGROUND_JOB_NAMES = { run: 2 }', "needs string values"],
  ])("refuses a bad job module %s", (source, message) =>
    refuses({ files: { [JOBS]: source } }, message));

  it.each(["{}", '{ run: "", other: " " }'])("accepts job names %s", (value) =>
    passes({ files: { [JOBS]: `export const BACKGROUND_JOB_NAMES = ${value};` } }));
});

describe("assistant personas", () => {
  const first = "Sort the imaginary shells by their moonlit stripes.";
  const second = "Mark each purple tide on the paper calendar.";
  const config = { assistant: { persona: `  ${first}  \r\n\t${second}\n` } };
  const source = code(first);
  const key = (line, file = FILE) => `persona :: ${file} :: ${line}`;
  const report = `${key(first)} at ${FILE}:1 (${PACK})`;
  const recorded = entry(1, first, "persona");

  it("Required lock", () => refuses({ config, source, cinatra: {} }, report));

  it("Development lock", () => refuses({ config, source, development: true }, report));

  it("Pinned config", async () => {
    const other = "Keep the silver buckets beside the painted pier.";
    const r = await check({ config, workingConfig: { assistant: { persona: other } }, source: code(first, other) });
    expect(text(r)).toContain(report);
    expect(text(r)).not.toContain(other);
  });

  it("Whole line", () => refuses({ config, source: code(second) }, key(second)));

  it("Longer literal", () => refuses({ config, source: code(`Note: ${first} Done.`) }, report));

  it("Multiline template", async () => {
    const r = await check({ config, source: `const x = \`Intro\n${first}\n${second}\`;` });
    for (const line of [first, second]) expect(text(r)).toContain(key(line));
  });

  it("JSX text", () => {
    const file = "src/example.tsx";
    return refuses({ config, files: { [file]: `const x = <p>  ${first}  </p>;` } }, key(first, file));
  });

  it("Joined array", async () => {
    const r = await check({ config, source: `const x = ["${first}", "${second}"].join("\\n");` });
    for (const line of [first, second]) expect(text(r)).toContain(key(line));
  });

  it("Line length", async () => {
    const short = "s".repeat(39);
    const long = "l".repeat(40);
    const r = await check({ config: { assistant: { persona: ` ${short} \n${long}` } }, source: code(short, long) });
    expect(text(r)).not.toContain(key(short));
    expect(text(r)).toContain(key(long));
  });

  it("Original text", () => passes({ config, source: code("Draw a tiny lighthouse on the back of the map.") }));

  it("Tests and fixtures", async () => {
    const files = { "src/x.test.ts": source, "packages/example/fixtures/x.ts": source };
    opened.clear();
    const r = await check({ config, files });
    expect(r.ok, text(r)).toBe(true);
    for (const file of Object.keys(files)) expect(opened).not.toContain(join(r.root, file));
  });

  it("Comment", () => passes({ config, source: `// "${first}"` }));

  it.each([
    ["the head", "const x = `LINE\\n${a}`;", true],
    ["a middle part", "const x = `${a}\\nLINE\\n${b}`;", true],
    ["the tail", "const x = `${a} Note: LINE Done.`;", true],
    ["a tagged template", "const x = tag`LINE ${a}`;", true],
    ["a part, up to the substitution", "const x = `${a}LINE${b}`;", true],
    ["two parts", "const x = `CUT`;", false],
    ["a part, but for its last sign", "const x = `SHORT${a}`;", false],
  ])("Template with substitutions: a line in %s", async (_, template, match) => {
    const source = template.replace("LINE", first).replace("SHORT", first.slice(0, -1))
      .replace("CUT", () => first.slice(0, 20) + "${a}" + first.slice(20));
    if (match) await refuses({ config, source }, report);
    else await passes({ config, source });
  });

  it("Template with substitutions: each line at its own place", async () => {
    const r = await check({ config, source: "const x = `Intro\n" + first + "\n${a}\n" + second + "`;" });
    expect(text(r)).toContain(`${key(first)} at ${FILE}:2 (${PACK})`);
    expect(text(r)).toContain(`${key(second)} at ${FILE}:4 (${PACK})`);
  });

  it("Template with substitutions: the least length", async () => {
    const [short, long] = ["s".repeat(39), "l".repeat(40)];
    const r = await check({ config: { assistant: { persona: `${short}\n${long}` } }, source: "const x = `" + short + " ${a} " + long + "`;" });
    expect(text(r)).not.toContain(key(short));
    expect(text(r)).toContain(key(long));
  });

  it("Line assembled at runtime", () =>
    passes({ config, source: `const x = "${first.slice(0, 20)}" + "${first.slice(20)}";` }));

  it("Display name", () => passes({ config: { assistant: { displayName: first, persona: second } }, source }));

  it("Missing config", () => passes({ source }));

  it("Missing assistant", () => passes({ config: { persona: first }, source }));

  it("Invalid JSON", () => refuses({ config: "{" }, "cinatra/config.json at the pinned commit is not JSON"));

  it("Invalid assistant", async () => {
    for (const assistant of [null, [], first]) await refuses({ config: { assistant } }, "assistant must be an object");
  });

  it("Invalid persona", async () => {
    for (const persona of [undefined, "", 42]) await refuses({ config: { assistant: { persona } } }, "assistant.persona needs a non-empty string");
  });

  it("Recorded count", async () => {
    const options = { config, entries: [recorded] };
    await passes({ ...options, source: code(`${first} ${first}`) });
    await passes({ ...options, source: "const x = `" + first + " ${a}`;" });
    await refuses({ ...options, source: "const x = `" + first + " ${a} " + first + "`;" }, "count 1 -> 2");
    await refuses({ ...options, source: code(first, first) }, "count 1 -> 2");
  });

  it("New entry", () => {
    const skill = entry(1, first, "skill name");
    return refuses({
      config, source, entries: [skill, recorded], base: { [LIST]: list([skill]), [FILE]: source },
      cinatra: { kind: "connector", capabilities: { write: first } },
    }, `${key(first)} (new)`);
  });

  it("Dropped entry", async () => {
    const held = code(`Note: ${first}`);
    const options = { previousConfig: config, config: {}, base: { [LIST]: list([recorded]), [FILE]: held } };
    await refuses({ ...options, source: held }, `${key(first)}. The base records this value`);
    await passes({ ...options, source: held, entries: [recorded] });
    await passes(options);
  });

  it("Missing development checkout", async () => {
    const r = await check({ config, source, missing: "dev" });
    expect(r.ok, text(r)).toBe(true);
    expect(r.notRead).toEqual([PACK]);
    expect(text(r)).toContain(PACK);
  });
});

describe("family words", () => {
  const SCREEN = "src/example.tsx";
  const family = {
    kind: "artifact",
    displayName: "Tide Almanac",
    artifact: { objectTypes: [{
      type: "@example-org/example-pack:shell-log",
      schema: { type: "object", properties: { voyageId: { type: "string" }, runId: { type: "string" } } },
    }] },
  };
  const screen = (source, more = {}) => ({ cinatra: family, development: true, files: { [SCREEN]: source }, ...more });
  const key = (word) => `family word :: ${SCREEN} :: ${word}`;
  const item = (word, count = 1) => ({ ...entry(count, word, "family word"), file: SCREEN });

  it.each([
    ["the display name", "Your tide almanac is ready.", "tide almanac"],
    ["a record type", "Open the shell log", "shell log"],
    ["an id property", "Outgoing voyage emails", "voyage"],
  ])("refuses a word from %s", (_, words, word) =>
    refuses(screen(`const x = <p>${words}</p>;`), `${key(word)} at ${SCREEN}:1 (${PACK})`));

  it("passes a screen without a family word, and a general word", () =>
    passes(screen("const x = <p>Every run has an artifact. Contact your administrator.</p>;", { cinatra: {
      kind: "artifact", displayName: "Contact",
      artifact: { objectTypes: [{ type: "@example-org/example-pack:artifact", schema: { properties: { runId: { type: "string" } } } }] },
    } })));

  it.each([
    ["the line before braces", "const x = <p>\n  Your voyage\n  {count}\n</p>;", "const x = <p>\n  Your profile\n  {count}\n</p>;", 2],
    ["the line after braces", "const x = <p>\n  {count}\n  voyage emails\n</p>;", "const x = <p>\n  {count}\n  profile emails\n</p>;", 3],
    ["a string in braces", 'const x = <p>{"A voyage"}</p>;', 'const x = <p>{"A profile"}</p>;', 1],
    ["a template in braces", "const x = <p title={`Open ${n} voyage`} />;", "const x = <p title={`Open ${n} profile`} />;", 1],
    ["a branch of a condition", 'const x = <p>{ready ? "Open" : "No voyage"}</p>;', 'const x = <p>{ready ? "Open" : "No profile"}</p>;', 1],
  ])("refuses a family word and passes a general word on %s", async (_, source, general, line) => {
    await refuses(screen(source), `${key("voyage")} at ${SCREEN}:${line} (${PACK})`);
    await passes(screen(general, { cinatra: { kind: "artifact", displayName: "Profile" } }));
  });
  it("refuses a family word and passes a general word under a key in a .ts file", async () => {
    await refuses({ ...screen("const x = <p>Open</p>;"), source: 'export const x = { label: "A voyage" };' }, `family word :: ${FILE} :: voyage at ${FILE}:1 (${PACK})`);
    await passes({ ...screen("const x = <p>Open</p>;", { cinatra: { kind: "artifact", displayName: "Profile" } }), source: 'export const x = { label: "A profile" };' });
  });
  it("names both issues of the check in its last line", async () =>
    expect(text(await check(screen("const x = <p>Open</p>;")))).toContain("(cinatra#7327, cinatra#8997)."));

  it("takes no word from a pack of another kind or from a required pack", async () => {
    const source = "const x = <p>A voyage</p>;";
    await refuses(screen(source), key("voyage"));
    await passes(screen(source, { cinatra: { ...family, kind: "connector" } }));
    await passes(screen(source, { development: false }));
  });

  // Every row runs through the whole check. The screen holds each name of the tables and the words that
  // a careless reading would make of them, so a row without a word passes only if the pack gives none.
  describe("the words a pack declares", () => {
    const TYPE = "@example-org/example-pack:";
    const named = (displayName) => ({ kind: "artifact", displayName });
    const record = (local) => ({ kind: "artifact", artifact: { objectTypes: [{ type: TYPE + local }] } });
    const rows = (schema) => ({ kind: "artifact", artifact: { objectTypes: [{ type: `${TYPE}run`, schema }] } });
    const idKey = (name) => rows({ properties: { [name]: { type: "string" } } });
    const inner = { properties: { voyageId: { type: "string" } } };
    const changed = (change) => ({ ...family, artifact: { objectTypes: [{ ...family.artifact.objectTypes[0], ...change }] } });
    const [NAME, RECORD, NOUN] = ["tide almanac", "shell log", "voyage"];

    const ROWS = [
      // Read: a display name of ASCII letters with single spaces.
      ["display name: one word", named("Voyage"), ["voyage"]],
      ["display name: several words", named("Shell Log"), ["shell log"]],
      ["display name: three words", named("Tide Voyage Log"), ["tide voyage log"]],
      ["display name: words of one letter", named("Plan B C"), ["plan b c"]],
      ["display name: a first word of one letter", named("A Plan"), ["a plan"]],
      ["display name: capitals", named("CRM"), ["crm"]],
      ["display name: a capital inside", named("LinkedIn Note"), ["linkedin note"]],
      ["display name: a plural stays as it is", named("Voyages"), ["voyages"]],
      // Read: a record name of a-z with single hyphens.
      ["record name: one word", record("voyage"), ["voyage"]],
      ["record name: several words", record("shell-log"), ["shell log"]],
      ["record name: three words", record("tide-voyage-log"), ["tide voyage log"]],
      ["record name: words of one letter", record("plan-b-c"), ["plan b c"]],
      ["record name: a first word of one letter", record("e-mail"), ["e mail"]],
      ["record name: a vendor and a pack with capitals, digits and _", { kind: "artifact", artifact: { objectTypes: [{ type: "@A1_-/B2_-:voyage" }] } }, ["voyage"]],
      ["record name: a vendor and a pack of one letter", { kind: "artifact", artifact: { objectTypes: [{ type: "@a/b:voyage" }] } }, ["voyage"]],
      // Read: a top-level key of a-z and Id.
      ["Id key", idKey("voyageId"), ["voyage"]],
      ["one word from two fields", { ...named("Voyage"), ...idKey("voyageId") }, ["voyage"]],
      ["all three fields", family, [NAME, RECORD, NOUN]],

      // Not read: a display name in another form.
      ["display name: a digit", named("Voyage 2"), []],
      ["display name: a hyphen", named("Shell-Log"), []],
      ["display name: an underscore", named("Shell_Log"), []],
      ["display name: another sign", named("A/B Voyage"), []],
      ["display name: an accent in a letter", named("Gr\u00f6\u00dfe"), []],
      ["display name: an accent apart", named("Vox\u0301"), []],
      ["display name: an accent alone", named("\u0301 Voyage"), []],
      ["display name: a letter whose lower case is longer", named("\u0130lan"), []],
      ["display name: letters of another script", named("\u822a\u6d77\u65e5\u8a8c"), []],
      ["display name: letters outside the basic plane", named("\u{20bb7}\u91ce\u5bb6"), []],
      ["display name: a point", named("Shell.Log"), []],
      ["display name: a tab", named("Shell\tLog"), []],
      ["display name: a no-break space", named("Shell\u00a0Log"), []],
      ["display name: two spaces", named("Shell  Log"), []],
      ["display name: a space at the start", named(" Voyage"), []],
      ["display name: a space at the end", named("Voyage "), []],
      ["display name: a line break", named("Shell\nLog"), []],
      ["display name: empty", named(""), []],
      ["display name: two letters", named("AB"), []],
      ["display name: two letters with a space", named("A B"), []],
      ["display name: a general word", named("Run"), []],
      // Not read: a record name in another form.
      ["record name: a capital", record("Voyage"), []],
      ["record name: a capital inside", record("shellLog"), []],
      ["record name: an underscore", record("shell_log"), []],
      ["record name: two hyphens", record("shell--log"), []],
      ["record name: a hyphen at the start", record("-voyage"), []],
      ["record name: a point", record("shell.log"), []],
      ["record name: a space", record("shell log"), []],
      ["record name: an accent", record("gr\u00f6\u00dfe"), []],
      ["record name: a hyphen at the end", record("voyage-"), []],
      ["record name: a digit", record("web2-log"), []],
      ["record name: two letters", record("ab"), []],
      ["record name: two letters with a hyphen", record("a-b"), []],
      ["record name: a general word", record("artifact"), []],
      ["type with a sign before the vendor", changed({ type: "x@a/b:crm" }), [NAME, NOUN]],
      ["type with a space in the pack", changed({ type: "@a/b :crm" }), [NAME, NOUN]],
      ["type with a space in the vendor", changed({ type: "@a b/c:crm" }), [NAME, NOUN]],
      ["type with a second @", changed({ type: "@a/@b:crm" }), [NAME, NOUN]],
      ["type with a letter outside ASCII in the vendor", changed({ type: "@\u00e9/b:crm" }), [NAME, NOUN]],
      ["type with a colon in the vendor", changed({ type: "@a:b/c:crm" }), [NAME, NOUN]],
      ["type with a pack of two parts", changed({ type: "@a/b/c:crm" }), [NAME, NOUN]],
      ["type with two record names", changed({ type: "@a/b:c:crm" }), [NAME, NOUN]],
      ["type without a record name", changed({ type: "shell" }), [NAME, NOUN]],
      // Not read: a key in another form or place.
      ["Id key: several words", idKey("shellLogId"), []],
      ["Id key: a capital at the start", idKey("VoyageId"), []],
      ["Id key: an acronym", idKey("CRMId"), []],
      ["Id key: ID", idKey("voyageID"), []],
      ["Id key: an underscore", idKey("voyage_id"), []],
      ["Id key: an underscore before Id", idKey("shell_logId"), []],
      ["Id key: a hyphen", idKey("shell-logId"), []],
      ["Id key: a point", idKey("shell.logId"), []],
      ["Id key: a space", idKey("shell logId"), []],
      ["Id key: a dollar sign", idKey("$voyageId"), []],
      ["Id key: a plural", idKey("voyageIds"), []],
      ["Id key: small letters alone", idKey("voyageid"), []],
      ["Id key: a digit", idKey("voyage2Id"), []],
      ["Id key: an accent", idKey("\u00e9coleId"), []],
      ["Id key: two letters", idKey("abId"), []],
      ["Id key: a general word", idKey("runId"), []],
      ["key without Id", idKey("voyage"), []],
      ["key that goes on after Id", idKey("voyageIdentifier"), []],
      ["Id key in a property", rows({ properties: { origin: inner } }), []],
      ["Id key in items", rows({ items: inner }), []],
      ["Id key in $defs", rows({ $defs: { origin: inner } }), []],
      ["Id key in a default", rows({ default: inner }), []],
      ["Id key in required", rows({ required: ["voyageId"] }), []],
      // A field of the wrong type gives no word, and the other fields are still read.
      ["kind of another extension", { ...family, kind: "connector" }, []],
      ["displayName null", { ...family, displayName: null }, [RECORD, NOUN]],
      ["artifact null", { ...family, artifact: null }, [NAME]],
      ["objectTypes an object", { ...family, artifact: { objectTypes: { first: record("crm").artifact.objectTypes[0] } } }, [NAME]],
      ["an entry null", { ...family, artifact: { objectTypes: [null, ...family.artifact.objectTypes] } }, [NAME, RECORD, NOUN]],
      ["type a list", changed({ type: [`${TYPE}crm`] }), [NAME, NOUN]],
      ["schema null", changed({ schema: null }), [NAME, RECORD]],
      ["properties a list", changed({ schema: { properties: ["crmId"] } }), [NAME, RECORD]],
    ];
    const SHOWN = [
      "Tide almanac", "tide voyage log", "plan b c", "a plan", "e mail", "voyage", "voyages", "shell log", "shell-log", "shell_log", "shelllog", "shell--log", "shell", "log", "logs", "linkedin note",
      "crm", "voyage 2", "voyage2", "a/b voyage", "a b voyage", "gr\u00f6\u00dfe", "gr", "vox\u0301", "vox", "\u0301 voyage", "\u0130lan", "ilan", "lan",
      "null", "\u822a\u6d77\u65e5\u8a8c", "\u{20bb7}\u91ce\u5bb6", "web2-log", "web2 log", "web", "ab", "a b", "\u00e9cole", "cole", "run", "artifact", "origin",
    ].join(", ");

    it.each(ROWS)("%s", async (_, cinatra, words) => {
      const { declaredFamilyWords } = await import("../lib/family-words.mjs");
      expect(declaredFamilyWords(cinatra)).toEqual(words);
      const r = await check(screen(`const x = <p>${SHOWN}</p>;`, { cinatra }));
      expect([...new Set([...text(r).matchAll(/family word :: \S+ :: (.+?) at /gu)].map((match) => match[1]))].sort(), text(r)).toEqual([...words].sort());
      expect(r.ok, text(r)).toBe(words.length === 0);
      expect(r.counts?.familyWords, text(r)).toBe(words.length);
    });

    // Each sign by itself, in the first and in a later word, so no other rule refuses the name.
    it.each([
      ["a digit", "2"], ["_", "_"], ["-", "-"], ["a point", "."], ["$", "$"], ["an apostrophe", "'"], ["a colon", ":"], ["/", "/"], ["a tab", "\t"],
      ["a space", " "], ["a no-break space", "\u00a0"], ["a dash", "\u2013"], ["a letter with an accent", "\u00e9"], ["an accent", "\u0301"], ["a capital", "A"],
    ])("a name with %s inside a word gives no word where the form has none", async (_, sign) => {
      const { declaredFamilyWords } = await import("../lib/family-words.mjs");
      const word = `voy${sign}age`;
      if (sign !== " " && sign !== "A") for (const name of [word, `Tide ${word}`]) expect(declaredFamilyWords(named(name)), name).toEqual([]);
      if (sign !== "-") for (const name of [word, `tide-${word}`]) expect(declaredFamilyWords(record(name)), name).toEqual([]);
      expect(declaredFamilyWords(idKey(`${word}Id`)), word).toEqual([]);
    });

    it("no two rows write the same manifest", () => {
      const written = ROWS.map(([, cinatra]) => JSON.stringify(cinatra));
      expect(written.filter((one, index) => written.indexOf(one) !== index)).toEqual([]);
    });

    it.each([
      "Artifact", "Run", "Connector", "Thread", "Audit", "Profile", "Recipient", "Body", "Contract", "Screenshot", "Guide", "Post", "Contact", "Company",
    ])("the general word %s is no family word, and a phrase with it is one", async (word) => {
      const { declaredFamilyWords } = await import("../lib/family-words.mjs");
      expect(declaredFamilyWords(named(word))).toEqual([]);
      expect(declaredFamilyWords(named(`Voyage ${word}`))).toEqual([`voyage ${word.toLowerCase()}`]);
    });
  });

  describe("the texts of a screen", () => {
    const words = ["voyage", "shell log", "voyage log", "copy", "log book"];
    /** The places of the words in one text, as "word:line". */
    const found = async (source, file = SCREEN) => {
      const { familyReader } = await import("../lib/family-words.mjs");
      return [...familyReader(new Map(words.map((word) => [word, new Set([PACK])])), new Map())(file, source)].map(({ value, line }) => `${value}:${line}`);
    };

    it.each([
      ["a text between tags", "const x = <p>A voyage</p>;", ["voyage:1"]],
      ["a fragment", "const x = <>A voyage</>;", ["voyage:1"]],
      ["an element in a condition", "const x = a ? <p>A voyage</p> : <p>{b && <i>voyage</i>}</p>;", ["voyage:1", "voyage:1"]],
      ["a text over several lines", "const x = <p>\n  Outgoing\n  voyage emails\n</p>;", ["voyage:3"]],
      ["Windows line ends", `const x = <p>\r\n${"  a\r\n".repeat(20)}  voyage emails\r\n</p>;`, ["voyage:22"]],
      ["a line after letters whose lower case is longer", `const x = <p>\n  ${"\u0130".repeat(12)}\n  voyage\n</p>;`, ["voyage:3"]],
      ["a no-break space after a line break beside braces", "const x = <p>{count}\n  \u00a0Voyage</p>;", ["voyage:2"]],
      ["a no-break space before a line break beside braces", "const x = <p>Voyage\u00a0\n  {count}</p>;", ["voyage:1"]],
      ["a no-break space beside braces", "const x = <p>{count}\u00a0Voyage\u00a0{count}</p>;", ["voyage:1"]],
      ["a space entity before a run that touches braces", "const x = <p>Voyage&nbsp;#{id}</p>;", ["voyage:1"]],
      ["a space entity after braces", "const x = <p>{id}&nbsp;Voyage</p>;", ["voyage:1"]],
      ["a space entity as a number", "const x = <p>{id}&#160;Voyage</p>;", ["voyage:1"]],
      ["a space entity as a hexadecimal number", "const x = <p>{id}&#xA0;Voyage {id}&#xa0;Voyage</p>;", ["voyage:1", "voyage:1"]],
      ["the other named space entities", "const x = <p>{id}&ensp;Voyage&emsp;#{id}<b>{id}&thinsp;Voyage</b></p>;", ["voyage:1", "voyage:1"]],
      ["a space entity beside a handle", "const x = <p>Voyage&nbsp;@example</p>;", ["voyage:1"]],
      ["a space entity in an attribute", 'const x = <Field label="Voyage&nbsp;@example" />;', ["voyage:1"]],
      ["a phrase over a space entity", "const x = <p>Shell&nbsp;log</p>;", ["shell log:1"]],
      ["a line after an address", `const x = <p>\n  https://example.com/${"a".repeat(40)}\n  voyage\n</p>;`, ["voyage:3"]],
      ["a line after space entities", `const x = <p>\n  ${"&nbsp;".repeat(8)}\n  voyage\n</p>;`, ["voyage:3"]],
      ["a line after an entity", `const x = <p>\n  ${"&rsquo;".repeat(8)}\n  voyage\n</p>;`, ["voyage:3"]],
      ["a line after a run that touches braces", `const x = <p>{n}\n  ${"a".repeat(40)}\n  voyage\n</p>;`, ["voyage:3"]],
      ["a line after another text", `const x = <p>${"a".repeat(40)}</p>;\nconst y = <p>\n  voyage</p>;`, ["voyage:3"]],
      ["an attribute over two lines", 'const x = <input\n  title="Search\n  voyage" />;', ["voyage:3"]],
      ["an object key on the next line", 'const x = {\n  label:\n    "Voyage" };', ["voyage:3"]],
      ["an attribute", 'const x = <input placeholder="Search voyage" />;', ["voyage:1"]],
      ["an attribute with a listed ending", 'const x = <Form submitLabel="Save voyage" />;', ["voyage:1"]],
      ["an object key", 'const x = [{ label: "Voyage", href: "/x" }];', ["voyage:1"]],
      ["a quoted object key", "const x = { 'aria-label': 'Voyage' };", ["voyage:1"]],
      ["any letter case", "const x = <p>VOYAGE, Voyage</p>;", ["voyage:1", "voyage:1"]],
      ["signs beside a word", "const x = <p>(voyage), voyage's voyage.</p>;", ["voyage:1", "voyage:1", "voyage:1"]],
      ["a phrase with a hyphen", "const x = <p>The shell-log page</p>;", ["shell log:1"]],
      ["a phrase over a line break", "const x = <p>The shell\n  log page</p>;", ["shell log:1"]],
      ["a space before braces", "const x = <p>A voyage {n} voyage</p>;", ["voyage:1", "voyage:1"]],
      ["a space in braces", 'const x = <p>\n  A voyage{" "}\n  <b>box</b>{" "}\n  voyage\n</p>;', ["voyage:2", "voyage:4"]],
      ["two spaces in braces", 'const x = <p>voyage{"  "}voyage</p>;', ["voyage:1", "voyage:1"]],
      ["a word away from the braces", "const x = <p>voyage box{n}box voyage</p>;", ["voyage:1", "voyage:1"]],
      ["a word after & without a semicolon", "const x = <p>Sales&Voyage</p>;", ["voyage:1"]],
      ["a word in the run beside an entity", "const x = <p>&copy; Voyage &middot; 2026</p>;", ["voyage:1"]],
      ["a word beside an address", "const x = <p>voyage me@example.com voyage</p>;", ["voyage:1", "voyage:1"]],
      ["a word after an emoji", "const x = <p>\u26a0\ufe0fVoyage, \u2709\ufe0fShell log, voyage\u2714\ufe0f</p>;", ["voyage:1", "shell log:1", "voyage:1"]],
      ["the lines before and after braces", "const x = <p>\n  A voyage\n  {n}\n  voyage\n  {n}\n</p>;", ["voyage:2", "voyage:4"]],
      ["the lines beside braces, with old line ends", "const x = <p>\r  A voyage\r  {n}\r  voyage\r</p>;", ["voyage:2", "voyage:4"]],
      ["the lines beside braces, with spaces and a tab at the line break", "const x = <p>Voyage \t\n\t {n} \t\n\t voyage</p>;", ["voyage:1", "voyage:3"]],
      ["the lines beside braces, with no indent or a blank line between", "const x = <p>voyage\n{a}\nvoyage\n\n{a}\n\nvoyage</p>;", ["voyage:1", "voyage:3", "voyage:7"]],
      ["the line after a comment in braces", "const x = <p>\n  {/* a */}\n  voyage\n</p>;", ["voyage:3"]],
      ["a string in the braces of a child", 'const x = <p>{"A voyage"}</p>, y = <>{\'voyage\'}</>;', ["voyage:1", "voyage:1"]],
      ["a string in the braces of an attribute", 'const x = <p title={"A voyage"} aria-label={\'voyage\'} />;', ["voyage:1", "voyage:1"]],
      ["a template without a substitution", "const x = <p title={`A voyage`}>{`voyage`}</p>;", ["voyage:1", "voyage:1"]],
      ["every fixed part of a template", "const x = <p title={`voyage ${a} copy ${b} shell log`} />;", ["voyage:1", "copy:1", "shell log:1"]],
      ["a word beside a run that touches a substitution", "const x = <p>{`voyage #${a}, copy box${b}s shell log`}</p>;", ["voyage:1", "copy:1", "shell log:1"]],
      ["a template over several lines", "const x = <p>{`\n  ${a}\n  voyage\n  copy ${b}\n  copy`}</p>;", ["voyage:3", "copy:4", "copy:5"]],
      ["a template with Windows line ends", `const x = <p>{\`\r\n${"  a\r\n".repeat(20)}  voyage\`}</p>;`, ["voyage:22"]],
      ["a template with old line ends", "const x = <p>{`a\r  a\r  voyage`}</p>;", ["voyage:3"]],
      ["a text with escapes, at its first line", "const y = 1;\nconst x = <p title={`a\\nvoyage\n b ${a}\n\\tcopy`} />;", ["voyage:2", "copy:3"]],
      ["both results of a condition", 'const x = <p title={a ? "voyage" : "copy"}>{a ? `copy` : `voyage`}</p>;', ["voyage:1", "copy:1", "copy:1", "voyage:1"]],
      ["the right side of &&", 'const x = <p title={a && "voyage"}>{a && b && "copy"}</p>;', ["voyage:1", "copy:1"]],
      ["both sides of ||", 'const x = <p title={name || "voyage"}>{"copy" || name}</p>;', ["voyage:1", "copy:1"]],
      ["both sides of ??", 'const x = <p title={name ?? "voyage"}>{"copy" ?? name}</p>;', ["voyage:1", "copy:1"]],
      ["conditions in conditions and in parentheses", 'const x = <p>{a ? (b ? "voyage" : c && ("copy")) : (name ?? (d ? "shell log" : ""))}</p>;', ["voyage:1", "copy:1", "shell log:1"]],
      ["a template in a condition", "const x = <p>{a && `${n} voyage`}</p>;", ["voyage:1"]],
      ["a string beside an element", 'const x = <p><b>a</b>{"voyage"}<b>a</b></p>;', ["voyage:1"]],
      ["a string beside a text with a space, a line break or a space entity", 'const x = <p>a {"voyage"} a</p>, y = <p>a\n{"voyage"}\na</p>, z = <p>a&nbsp;{"voyage"}&nbsp;a</p>;', ["voyage:1", "voyage:2", "voyage:3"]],
      ["a string with a space beside a text and braces", 'const x = <p>a{" voyage "}a</p>, y = <p>{a}{" voyage "}{a}</p>;', ["voyage:1", "voyage:1"]],
      ["a string beside a space in braces", 'const x = <p>{a}{" "}{"voyage"}{" "}{a}</p>;', ["voyage:1"]],
      ["the fixed part away from the text it touches at its other end", "const x = <p>a{`voyage ${n} copy`} a</p>, y = <p>a {`voyage ${n} copy`}a</p>;", ["copy:1", "voyage:1"]],
      ["the middle part of a template that touches a text", "const x = <p>a{`${n} voyage ${n}`}a</p>;", ["voyage:1"]],
      ["a space in braces as a template", "const x = <p>voyage{` `}voyage</p>;", ["voyage:1", "voyage:1"]],
      ["a key in an object in the braces of an attribute", 'const x = <Box items={[{ label: "voyage" }]} />;', ["voyage:1"]],
      ["an element in the braces of an attribute", "const x = <Box icon={<p>voyage</p>} />;", ["voyage:1"]],
      ["the first of two words that overlap", "const x = <p>A voyage log book</p>;", ["voyage log:1"]],
      ["the shorter word when the longer one does not go on", "const x = <p>A voyage logger, a shell voyage log</p>;", ["voyage:1", "voyage log:1"]],
      ["the longer of two words at one start", "const x = <p>A voyage log of a voyage</p>;", ["voyage log:1", "voyage:1"]],
    ])("reads %s", async (_, source, places) => expect(await found(source)).toEqual(places));

    // Written out, so a name that leaves the list turns its row red.
    it.each([
      "title", "subtitle", "heading", "label", "description", "placeholder", "hint", "tooltip", "caption", "blurb", "badge", "message",
      "text", "body", "error", "alt", "aria-label", "aria-description", "aria-roledescription", "aria-placeholder", "aria-valuetext",
      "pageTitle", "submitLabel", "emptyDescription", "searchPlaceholder", "errorMessage", "helpText",
    ])("reads the attribute and the key %s", async (name) => {
      expect(await found(`const x = <Box ${name}="A voyage" />;`)).toEqual(["voyage:1"]);
      expect(await found(`const x = { "${name}": "A voyage" };`)).toEqual(["voyage:1"]);
      expect(await found(`const x = <Box ${name}={"A voyage"} />;`)).toEqual(["voyage:1"]);
      expect(await found(`export const x = {\n  "${name}": "A voyage" };`, FILE)).toEqual(["voyage:2"]);
    });
    it.each(["name", "value", "href", "className", "reason", "titles", "labelled", "Titled", "Heading", "Hint", "context", "entitle"])("does not read the attribute and the key %s", async (name) => {
      expect(await found(`const x = <Box ${name}="A voyage" />;`)).toEqual([]);
      expect(await found(`const x = { ${name}: "A voyage" };`)).toEqual([]);
      expect(await found(`const x = <Box ${name}={"A voyage"} />;`)).toEqual([]);
      expect(await found(`const x = { ${name}: "A voyage" };`, FILE)).toEqual([]);
    });

    it.each([
      ["a longer word", "const x = <p>Voyager, prevoyage, voyage_id, voyage2, 2voyage, _voyage</p>;"],
      ["a word that an accent or a letter of another script continues", "const x = <p>voyage\u0301, \u00e9voyage, voyage\u00e9, voyage\u822a</p>;"],
      ["another form of the word", "const x = <p>All voyages</p>;"],
      ["another name", 'const x = <p className="voyage" id="voyage" />;'],
      ["another key", 'const x = { kind: "voyage", [label]: "voyage" };'],
      ["an address", 'const x = <input placeholder="https://example.com/voyage" />;'],
      ["a handle and a package name", "const x = <p>@voyage @example/voyage-tool voyage@example.com voyage-box@example.com</p>;"],
      ["a name put together after @", "const x = <p>@{scope}/voyage and @{scope}-voyage</p>;"],
      ["an address put together", "const x = <p>https://{host}/voyage</p>;"],
      ["a run before braces", "const x = <p>A voyage{ending}</p>;"],
      ["a run beside a string in braces", 'const x = <p>voyage{"s"}</p>;'],
      ["a run beside an empty string in braces", 'const x = <p>voyage{""}s</p>;'],
      ["a run beside a string that starts or ends with a space", 'const x = <p>voyage{"s "}</p>, y = <p>{" pre"}voyage</p>;'],
      ["an entity in the value of a key", 'const x = { label: "Voyage&nbsp;Box" };'],
      ["a run beside a comment in braces", "const x = <p>voyage{/* a */}</p>;"],
      ["an entity", "const x = <p>&copy; 2026</p>;"],
      ["a phrase over an entity that is no space", "const x = <p>Shell&middot;log</p>;"],
      ["an entity that is no space beside braces", "const x = <p>{id}&middot;Voyage</p>;"],
      ["a run with an entity", "const x = <p>voyage&rsquo;s &ldquo;Voyage&rdquo; Sales&Voyage;</p>;"],
      ["an address with its signs as entities", 'const x = <p title="support&#64;voyage.example">https&#58;//example.org/voyage</p>;'],
      ["an entity in an address", "const x = <p>https://example.org/?a=1&amp;voyage=2</p>;"],
      ["an entity with a number that is no character", "const x = <p>&#99999999;Voyage</p>;"],
      ["a phrase over another sign", "const x = <p>Shell - log, shell/log, shell.log, shell--log, shell, log, shell\u2011log, shell\u2013log</p>;"],
      ["a phrase over an address", "const x = <p>Shell @example/pack log, shell https://example.com log</p>;"],
      ["a phrase over braces", 'const x = <p>Shell {n} log, shell{" "}log</p>;'],
      ["a phrase over an element", "const x = <p>Shell <br /> log</p>;"],
      ["a string that touches a text or braces", 'const x = <p>a{"voyage"} a</p>, y = <p>a {"voyage"}a</p>, z = <p>{a}{"voyage"}</p>, w = <p>{"voyage"}{a}</p>;'],
      ["a string in a condition that touches a text", 'const x = <p>a{b ? "voyage" : "copy"} a</p>, y = <p>a {b && "voyage"}s</p>;'],
      ["a run that touches a substitution", "const x = <p title={`voyage${a}voyage${b}voyage`} />, y = <p title={`${a} voyage${b} box`} />;"],
      ["a run that touches a substitution over other signs", "const x = <p>{`@${scope}/voyage https://${host}/voyage`}</p>;"],
      ["a phrase over a substitution", "const x = <p>{`Shell ${n} log`}</p>;"],
      ["a phrase over a string and a text", 'const x = <p>{"Shell"} log</p>;'],
      ["an address in braces", 'const x = <p title={"https://example.com/voyage"}>{"me@voyage.example"}</p>;'],
      ["an entity in a string in braces", 'const x = <p title={"voyage&nbsp;box"} />;'],
      ["the part of a condition that is tested", 'const x = <p title={"voyage" ? a : b}>{"voyage" && a} {kind === "voyage" ? a : b} {kind === "voyage" && "box"}</p>;'],
      ["a comparison in braces", 'const x = <p title={a === "voyage"} label={"voyage" + a} />;'],
      ["joined strings in braces", 'const x = <p title={"A " + "voyage"}>{a ? "A " + "voyage" : ""}</p>;'],
      ["a string in a substitution", 'const x = <p>{`a ${b ? "voyage" : "copy"} ${"voyage"}`}</p>;'],
      ["an argument, a list and a function in braces", 'const x = <p title={t("voyage")}>{["voyage"]} {items.map(() => "voyage")} {css`voyage`}</p>;'],
      ["a string with as or satisfies in braces", 'const x = <p title={"voyage" as string}>{"voyage" satisfies string}</p>;'],
      ["braces of an attribute with another name", 'const x = <p className={"voyage"} id={a ? "voyage" : `voyage`} />;'],
      ["braces in a style sheet and a script", 'const x = <><style>{"voyage"} {`voyage`}</style><script>{"voyage"} {a && "voyage"}</script></>;'],
      ["empty braces", "const x = <p>{}</p>;"],
      ["a condition as the value of a key", 'const x = { label: a ? "voyage" : "copy", title: a && "voyage" };'],
      ["a template as the value of a key", "const x = { label: `voyage` };"],
      ["joined strings", 'const x = { label: "A " + "voyage" };'],
      ["a value with as or in parentheses", 'const x = { label: "voyage" as const, title: ("voyage") };'],
      ["a style sheet and a script", "const x = <><style>voyage</style><script>voyage</script></>;"],
      ["a comment", "const x = <p>{/* voyage */}Open</p>; // voyage"],
    ])("does not read %s", async (_, source) => expect(await found(source)).toEqual([]));

    it("reads no other text of a .ts file", async () => {
      expect(await found('// voyage\nexport const x = "voyage"; toast("voyage"); const y = { kind: "voyage", label: `voyage`, title: a ? "voyage" : b };', FILE)).toEqual([]);
      expect(await found("const x = <string>voyage; const label = 1;", FILE)).toEqual([]);
    });
    it.each(["src/example.mts", "src/example.js", "src/example.jsx", "src/example.json", "src/example.tsx.txt"])("does not read %s", async (file) =>
      expect(await found('const x = { label: "voyage" };', file)).toEqual([]));

    it.each(["&#9;", "&#10;", "&#13;", "&#32;", "&#x9;", "&#xA;", "&#xD;", "&#x20;"])("does not read a word that %s ties to braces", async (entity) => {
      expect(await found(`const x = <p>{id}${entity}Voyage</p>;`)).toEqual([]);
      expect(await found(`const x = <p>Voyage${entity}{id}</p>;`)).toEqual([]);
    });
    it.each([
      "&#9;", "&#32;", "&#8217;", "&#128640;", "&#xA;", "&#x20;", "&#x2019;", "&#x201C;", "&#x1F680;", "&R;", "&lt;", "&zwnj;", "&shy;", "&amp;", "&rsquo;", "&thetasym;", "&Harbourmaster;", "&Auml;", "&frac12;",
    ])("does not read a run with %s", async (entity) => {
      expect(await found(`const x = <p>Voyage${entity}Box</p>;`)).toEqual([]);
      expect(await found(`const x = <p>Box${entity}Voyage</p>;`)).toEqual([]);
    });
  });

  describe("recorded list", () => {
    const held = "const x = <p>A voyage</p>;";
    const base = (source, entries = []) => ({ [JOBS]: jobs(), [GATE]: "// fixture", [LIST]: list(entries), [FILE]: code(), [SCREEN]: source });

    it("holds the exact count", async () => {
      await passes(screen(held, { entries: [item("voyage")] }));
      await refuses(screen("const x = <p>A voyage, a voyage</p>;", { entries: [item("voyage")] }), "count 1 -> 2");
      await refuses(screen("const x = <p>Open</p>;", { entries: [item("voyage")] }), "a listed value is gone");
    });

    it("refuses a new entry and a higher count against the base", async () => {
      const unchanged = { change: "unchanged" };
      await refuses(screen(held, { ...unchanged, entries: [item("voyage")], base: base("const x = 1;") }), `${key("voyage")} (new)`);
      const two = "const x = <p>A voyage, a voyage</p>;";
      await refuses(screen(two, { ...unchanged, entries: [item("voyage", 2)], base: base(held, [item("voyage")]) }), "(count 1 -> 2)");
    });

    it("accepts an entry when a moved pin declares a word that core already held", async () => {
      await passes(screen(held, { entries: [item("voyage")], base: base(held), previous: unrelated }));
      await refuses(screen(held, { entries: [item("voyage")], base: base("const x = 1;"), previous: unrelated }), `${key("voyage")} (new)`);
    });

    // The word stands at the base in each case, so only the named condition refuses the entry.
    const declared = { entries: [item("voyage")], base: base(held), previous: unrelated };
    it.each([
      ["an unchanged pin", held, { ...declared, change: "unchanged" }],
      ["one unchanged pack of two that declare it", held, { ...declared, secondPack: "unchanged", secondDevelopment: family }],
      ["no pack that declares it", held, { ...declared, previous: family, cinatra: unrelated }],
      ["a pack that is not read", held, { ...declared, previous: family, cinatra: unrelated, missing: "dev", secondPack: "moved", secondDevelopment: family }],
      ["fewer places at the base", "const x = <p>A voyage, a voyage</p>;", { ...declared, entries: [item("voyage", 2)] }],
    ])("refuses a new entry with %s", (_, source, options) => refuses(screen(source, options), `${key("voyage")} (new)`));
    it("reads the base with the words it records, so a shorter word is not found inside a longer one", () =>
      refuses(screen(held, {
        entries: [item("voyage")], base: base("const x = <p>A voyage log</p>;", [item("voyage log")]),
        previous: { kind: "artifact", displayName: "Voyage Log" }, cinatra: { kind: "artifact", displayName: "Voyage" },
      }), `${key("voyage")} (new)`));
    it("accepts a new entry when both packs that declare it moved", () =>
      passes(screen(held, { ...declared, secondPack: "moved", secondDevelopment: family })));

    it("refuses a new entry when the base file does not parse", () =>
      refuses(screen(held, { entries: [item("voyage")], base: base(`${held} const y =`), previous: unrelated }), `${key("voyage")} (new)`));

    it("keeps the entry after the declaration leaves until core drops the word", async () => {
      const options = { cinatra: unrelated, previous: family, base: base(held, [item("voyage")]) };
      await passes(screen(held, { ...options, entries: [item("voyage")] }));
      await refuses(screen(held, options), `${key("voyage")}. The base records this value`);
      await passes(screen("const x = <p>Open</p>;", options));
    });
  });

  it("gives every general word a reason", async () => {
    const { GENERAL_WORDS } = await import("../lib/family-words.mjs");
    expect(GENERAL_WORDS.filter(({ word, reason }) => !word || !reason)).toEqual([]);
    expect(new Set(GENERAL_WORDS.map(({ word }) => word)).size).toBe(GENERAL_WORDS.length);
  });
});

describe("tool prefixes", () => {
  it.each([
    [row(TOOL, "passthrough"), false],
    [row(`other_${TOOL}`), false],
    [row(TOOL), true],
  ])("checks %j against the prefix", async (tool, match) => {
    const r = await check({ source: "\n" + code(tool.primitiveName, tool.primitiveName), rows: [tool] });
    expect(r.ok, text(r)).toBe(!match);
    if (match) expect(text(r)).toContain(`tool prefix :: ${FILE} :: ${TOOL} at ${FILE}:2 (${PACK})`);
  });

  it("gives the line of the whole literal, not of a part of a template", () =>
    refuses({ source: "const x = `" + TOOL + "${a}`;\n" + code(TOOL), rows: [row(TOOL)] },
      `tool prefix :: ${FILE} :: ${TOOL} at ${FILE}:2 (${PACK})`));

  it("keeps a recorded tool while its row stands without the prefix", () =>
    passes({ rows: [row(TOOL)], entries: [entry(1, TOOL, "tool prefix")], cinatra: unrelated }));
});

describe("the recorded list", () => {
  it("accepts exactly the recorded count", () =>
    passes({ source: code(MODEL), entries: [entry()] }));

  it.each([
    ["widened", code(MODEL, MODEL), 1, "count 1 -> 2"],
    ["narrowed", code(MODEL), 2, "count 2 -> 1"],
    ["gone", code(), 1, "is gone"],
  ])("refuses a %s entry", (_, source, count, message) =>
    refuses({ source, entries: [entry(count)] }, message));

  it("keeps the longer recorded id whole after both declarations leave", async () => {
    const [short, long] = ["example-5", "org/example-5"];
    const both = [entry(1, short), entry(1, long)];
    const base = { [JOBS]: jobs(), [GATE]: "// fixture", [LIST]: list(both), [FILE]: code(short, long) };
    const previous = { llmProvider: { models: { allowed: [short, long] } } };
    const options = { base, previous, cinatra: unrelated };
    await passes({ ...options, source: code(long), entries: [entry(1, long)] });
    await refuses({ ...options, source: code(short, long), entries: [entry(1, long)] }, `${short}. The base records this value`);
  });

  it("counts every place even after the declaration is removed", () =>
    refuses({ source: code(MODEL, MODEL), entries: [entry()], cinatra: unrelated }, "count 1 -> 2"));

  it("follows a recorded id inside a sentence after its declaration leaves", () =>
    passes({ source: code(`Use ${MODEL}.`), entries: [entry()], cinatra: unrelated }));

  it.each([["dev", true], ["required", false]])("checks a missing %s pack", async (missing, ok) => {
    const r = await check({ source: code(MODEL), entries: [entry()], missing });
    expect(r.ok, text(r)).toBe(ok);
    expect(text(r)).toContain(PACK);
    if (ok) expect(r.counts).toMatchObject({ packsRead: 0, items: 1 });
    else expect(text(r)).toContain("is not checked out");
  });
});

it.each([
  ["empty prefix lists", { mcpPrimitivePrefixes: [] }, 0, 0],
  ["omitted prefixes", {}, 0, 0],
  ["models alone", { llmProvider: manifest.llmProvider }, 2, 0],
  ["prefixes alone", unrelated, 0, 1],
])("reads every pack with %s", async (_, cinatra, modelIds, prefixes) => {
  const r = await check({ cinatra, secondPack: "same" });
  expect(r.ok, text(r)).toBe(true);
  expect(r.counts).toMatchObject({ packsRead: 2, modelIds, prefixes, recorded: 0 });
});

describe("reading errors", () => {
  it.each([undefined, 1, 2, 3, 4, 5, 7])("refuses head stage %s", (stage) =>
    refuses({ files: { [LIST]: { stage, entries: [] } } }, "is not well formed: stage"));

  it("refuses malformed entries", () =>
    refuses({ entries: [entry(0)] }, "positive whole count"));

  it.each([
    [{ llmProvider: { models: { default: "", allowed: [MODEL, ""] } } }, "models.default"],
    [{ llmProvider: { models: { allowed: [2] } } }, "models.allowed"],
    [{ llmProvider: { models: { allowed: MODEL } } }, "models.allowed"],
    [{ mcpPrimitivePrefixes: "examplemail_" }, "mcpPrimitivePrefixes"],
  ])("refuses malformed fields in %j", (cinatra, message) =>
    refuses({ cinatra }, message));
});

describe("against the base branch", () => {
  const floor = (source, entries = []) => ({ [JOBS]: jobs(), [GATE]: "// fixture", [LIST]: list(entries), [FILE]: source });
  const head = { source: code(MODEL), entries: [entry()] };

  const skill = entry(1, SKILL, "skill name");
  const sourceSkill = code(SKILL);

  const builtinJobs = `import "node:path";${jobs()}`;
  it.each([
    ["a built-in import at both revisions", builtinJobs, "moved", true, builtinJobs],
    ["existing string", jobs(), "moved", true],
    ["new pack", jobs(), "new", true],
    ["unchanged pin", jobs(), "unchanged", false],
    ["dropped job", jobs(SKILL), "moved", false],
    ["job moved to a schedule id", jobs(SKILL), "moved", false, jobs("example-job", SKILL)],
  ])("checks a new skill entry with %s", async (_, before, change, ok, today = jobs()) => {
    const base = { ...floor(sourceSkill), [JOBS]: before };
    const options = { base, source: sourceSkill, entries: [skill], change, files: { [JOBS]: today } };
    if (ok) await passes(options);
    else await refuses(options, `skill name :: ${FILE} :: ${SKILL} (new)`);
  });

  it.each([
    ["an unchanged skill entry", sourceSkill, [skill], [skill], true],
    ["an unchanged empty list", code(), [], [], true],
    ["a new skill entry", sourceSkill, [], [skill], false],
  ])("handles an unloadable base module with %s", async (_, source, before, entries, ok) => {
    const base = { ...floor(source, before), [JOBS]: `import "../example.ts";${jobs()}` };
    const r = await check({ base, source, entries, change: "moved" });
    expect(r.ok, text(r)).toBe(ok);
    const key = `skill name :: ${FILE} :: ${SKILL}`;
    if (!ok) expect(text(r)).toContain(`${key} (new)`);
    expect(r.lines.filter((line) => line.includes("gives no job names"))).toEqual(ok ? [] : [
      `[core-declared-value] ${key}: the base's ${JOBS} gives no job names when it is loaded alone. The check reads it only for a new skill entry.`,
    ]);
  });

  it("keeps the old match and checks the new one when a skill is renamed", () => {
    const next = "example-page-editing";
    const source = code(SKILL, next);
    return passes({
      base: floor(source, [skill]), source, previous: manifest,
      cinatra: { ...manifest, capabilities: { write: next } },
      entries: [skill, entry(1, next, "skill name")],
    });
  });

  it.each([jobs("example-other"), "export const BACKGROUND_JOB_NAMES = {}"])(
    "allows a job to change or leave when its old name leaves core with it (%s)", (today) =>
      passes({ base: { ...floor(sourceSkill), [JOBS]: jobs(SKILL) }, files: { [JOBS]: today } }),
  );

  it.each([
    ["whole text", sourceSkill],
    ["part of a template", "const x = `Use " + SKILL + " or ${a}`;"],
  ])("allows a skill entry to leave when core takes the name as a job (%s)", async (_, source) => {
    const r = await check({ base: floor(source, [skill]), source, files: { [JOBS]: jobs(SKILL) } });
    expect(r.ok, text(r)).toBe(true);
    expect(r.counts.skillNames).toBe(0);
  });

  it.each([undefined, 1, 2, 3, 4, 5])("compares no entry with a base list of stage %s", async (stage) => {
    const source = code(SKILL, MODEL, MODEL);
    const base = { ...floor(source), [LIST]: { stage, entries: [entry()] } };
    const r = await check({ base, source, entries: [skill, entry(2)], change: "unchanged" });
    expect(r.ok, text(r)).toBe(true);
    expect(text(r)).toContain("the base list is at an earlier stage. Its entries are not compared.");
  });

  it("judges the head list against core when the base list is of an earlier stage", () =>
    refuses({ base: { ...floor(head.source), [LIST]: { stage: 2, entries: [] } }, source: head.source }, `${MODEL} at ${FILE}:1`));

  it.each([
    ["of a later stage", { stage: 7, entries: [] }, "stage must be"],
    ["of this stage with a bad entry", list([entry(0)]), "positive whole count"],
  ])("refuses a base list %s", (_, doc, message) =>
    refuses({ base: { [LIST]: doc } }, message));

  it("keeps main's skill entry when the branch left its list alone", () =>
    passes({
      base: floor(sourceSkill), main: { [LIST]: list([skill]) },
      source: sourceSkill, cinatra: unrelated, change: "unchanged",
    }));

  it("checks a changed list against main after main adopts this stage", () =>
    refuses({
      base: { ...floor(sourceSkill), [LIST]: { entries: [] } }, main: { [LIST]: list([skill]) },
      source: sourceSkill, cinatra: unrelated, change: "unchanged",
    }, `skill name :: ${FILE} :: ${SKILL}. The base records this value`));

  it.each([
    ["in the base", "const x = `Use " + SKILL + " or ${a}`;", true],
    ["only in the head", code(), false],
  ])("checks a new skill entry for a part of a template that stood %s", async (_, before, ok) => {
    const options = { base: floor(before), source: "const x = `Use " + SKILL + " or ${a}`;", entries: [skill], change: "moved" };
    if (ok) await passes(options);
    else await refuses(options, `skill name :: ${FILE} :: ${SKILL} (new)`);
  });

  it.each([
    ["skill name", skill, SKILL, {}],
    ["persona line", entry(1, "Sort the imaginary shells by their moonlit stripes.", "persona"), "Sort the imaginary shells by their moonlit stripes.",
      { previousConfig: { assistant: { persona: "Sort the imaginary shells by their moonlit stripes." } }, config: {} }],
  ])("keeps the entry of a %s in a part of a template after its declaration leaves", async (_, item, value, configs) => {
    const source = "const x = `Use " + value + " or ${a}`;";
    const options = { base: floor(source, [item]), source, previous: manifest, cinatra: unrelated, ...configs };
    await passes({ ...options, entries: [item] });
    await refuses(options, `${value}. The base records this value`);
  });

  it("refuses a new skill entry when the base file does not parse", () =>
    refuses({ base: floor(`${sourceSkill} const y =`), source: sourceSkill, entries: [skill], change: "moved" },
      `skill name :: ${FILE} :: ${SKILL} (new)`));

  it("does not take a name that a substitution touches at the base for a whole skill name", () =>
    refuses({ base: floor("const x = `" + SKILL + "${a}`;"), source: sourceSkill, entries: [skill], change: "moved" },
      `skill name :: ${FILE} :: ${SKILL} (new)`));

  it("refuses a new entry in a new file", () =>
    refuses({ base: { [LIST]: list([]) }, ...head }, `${MODEL} (new)`));

  it("refuses a raised count even if the base held both places", async () => {
    const source = code(MODEL, MODEL);
    await refuses({ base: floor(source, [entry()]), source, entries: [entry(2)] }, "count 1 -> 2");
  });

  it.each([
    ["skill pack", skill, { change: "removed", secondPack: "unrelated" }],
    ["skill declaration", skill, { previous: manifest, cinatra: unrelated }],
    ["model declaration", entry(), { previous: manifest, cinatra: unrelated }],
    ["tool declaration", entry(1, TOOL, "tool prefix"), { previous: manifest, cinatra: unrelated }],
    ["pack from both locks", entry(), { change: "removed", secondPack: "unrelated" }],
  ])("keeps the entry until core drops the value after removing the %s", async (_, item, options) => {
    const source = code(item.value);
    const rows = [row(item.kind === "tool prefix" ? TOOL : "example_lookup")];
    const base = { ...floor(source, [item]), [INVENTORY]: { primitives: rows } };
    const r = await check({ base, source, rows, ...options });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("GREW against");
    expect(text(r)).toContain(`${item.kind} :: ${FILE} :: ${item.value}`);
    expect(text(r)).toContain("The base records this value and core still holds it here. Keep its entry until core drops the value.");

    await passes({ base, ...options });
  });

  it("passes when only main records a value already in core after the branch point", async () => {
    const source = code(MODEL);
    const r = await check({
      source, cinatra: unrelated, change: "unchanged",
      base: floor(source), main: { [LIST]: list([entry()]) },
    });
    expect(r.ok, text(r)).toBe(true);
    expect(text(r)).toContain("does not grow against the merge base");
  });

  it("refuses a branch that drops the entry while main moves on", async () => {
    const source = code(MODEL);
    const r = await check({
      source, cinatra: unrelated, change: "unchanged",
      base: floor(source, [entry()]), main: { "other.txt": "main" },
    });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("moved since the merge base");
    expect(text(r)).toContain(`model id :: ${FILE} :: ${MODEL}. The base records this value`);
  });

  it("accepts removal of the last entry when core drops the value", () =>
    passes({ base: floor(head.source, head.entries) }));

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

  it.each(["moved", "new"])("accepts an existing model id with a %s pin", (change) =>
    passes({ base: floor(head.source), ...head, change }));

  it.each([
    ["an unchanged pin", { change: "unchanged" }],
    ["one unchanged co-owner", { secondPack: "unchanged" }],
    ["no owner", { cinatra: unrelated }],
    ["missing required lock", { missingLock: REQUIRED }],
    ["missing development lock", { missingLock: DEV }],
    ["invalid lock", { base: { ...floor(head.source), [DEV]: "{" } }],
    ["unchanged absent pack", { missing: "dev", change: "unchanged" }],
  ])("refuses an existing string with %s", (_, options) =>
    refuses({ base: floor(head.source), ...head, ...options }, `model id :: ${FILE} :: ${MODEL} (new)`));

  it.each([
    ["only an unread pack", undefined, head.source],
    ["a moved owner and an unread pack", "moved", head.source],
    ["no base match", undefined, code()],
  ])("refuses a new entry with %s", async (_, secondPack, source) => {
    const r = await check({ base: floor(source), ...head, missing: "dev", secondPack });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain(`${MODEL} (new)`);
    const notices = r.lines.filter((line) => line.includes("check out"));
    expect(notices).toEqual(source === head.source
      ? [expect.stringContaining(`model id :: ${FILE} :: ${MODEL}: check out the unread packs: ${PACK}`)] : []);
  });

  it("accepts a missing dev pack when the remaining pack declares nothing", async () => {
    const r = await check({
      base: floor(head.source, head.entries), ...head, missing: "dev", change: "unchanged", secondPack: "same", cinatra: {},
    });
    expect(r.ok, text(r)).toBe(true);
    expect(r.notRead).toEqual([PACK]);
    expect(text(r)).toContain(PACK);
    expect(r.counts).toMatchObject({ packsRead: 1, items: 1, modelIds: 0, prefixes: 0 });
  });

  it("accepts a sentence at the base when a moved pin declares its id", () =>
    passes({ base: floor(code(`use ${MODEL}`)), ...head, change: "moved" }));

  it("reads the base with the ids it records, so a shorter id is not found inside a longer one", () => {
    const [short, long] = ["example-5", "org/example-5"];
    const declares = (id) => ({ llmProvider: { models: { allowed: [id] } } });
    return refuses({
      base: floor(code(long), [entry(1, long)]), source: code(short), entries: [entry(1, short)],
      previous: declares(long), cinatra: declares(short), change: "moved",
    }, `${short} (new)`);
  });

  it("refuses a new sentence when a moved pin declares its id", () =>
    refuses({ base: floor(code()), ...head, source: code(`use ${MODEL}`) }, `${MODEL} (new)`));

  it("checks a dropped base entry inside a sentence after the declaration leaves", () =>
    refuses({ base: floor(head.source, head.entries), source: code(`use ${MODEL}`), previous: manifest, cinatra: unrelated },
      `${MODEL}. The base records this value`));

  it.each([code("example-other"), `const x = "${MODEL}" +`, code(`use ${MODEL}-mini`)])(
    "refuses a new entry without a whole word in parseable base code %s", (source) =>
      refuses({ base: floor(source), ...head }, `${MODEL} (new)`),
  );

  it("refuses a new entry with too few places at the base", () =>
    refuses({ base: floor(code(MODEL)), source: code(MODEL, MODEL), entries: [entry(2)] }, `${MODEL} (new)`));

  it("refuses a new tool even if the string stood at the base", () =>
    refuses({
      base: floor(code(TOOL)), source: code(TOOL), rows: [row(TOOL)], entries: [entry(1, TOOL, "tool prefix")],
    }, `${TOOL} (new)`));
});

it("holds the recorded list on the repository tree", async () => {
  const g = await load();
  const names = (lock) => JSON.parse(readFileSync(join(g.REPO_ROOT, lock), "utf8")).packages.map((p) => p.packageName);
  const required = new Set(names(REQUIRED));
  const missing = [...new Set(names(DEV))]
    .filter((name) => !required.has(name) && !existsSync(join(g.REPO_ROOT, "extensions", name.slice(1))));
  const r = await g.runCheck({ repoRoot: g.REPO_ROOT, env: requiredOnlyTree() ? envWithoutBase() : process.env });
  expect(r.ok, text(r)).toBe(true);
  expect(r.counts.items).toBe(r.counts.recorded);
  expect([...r.notRead].sort(), text(r)).toEqual([...missing].sort());
}, 120_000);
