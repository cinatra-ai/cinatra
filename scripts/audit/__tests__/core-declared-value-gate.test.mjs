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
const list = (entries) => ({ stage: 5, note: "fixture", entries });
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
  config, previousConfig, workingConfig, development = false,
} = {}) {
  const g = await load();
  const primary = pack(PACK, cinatra, base && change === "moved", folder, previous, linked, config, previousConfig);
  const secondManifest = { same: cinatra, unrelated }[secondPack] ?? manifest;
  const other = secondPack && pack("@example-org/second", secondManifest, secondPack === "moved");
  const locks = (pins, second = other?.after) => ({
    [REQUIRED]: { packages: [...(development || missing === "dev" ? [] : pins), ...(other ? [second] : [])] },
    [DEV]: { packages: development || missing === "dev" ? pins : [] },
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
    displayName: "Tide Almanac Artifacts",
    artifact: { objectTypes: [{
      type: "@example-org/example-pack:shell-log",
      schema: {
        type: "object",
        properties: {
          voyageId: { type: "string" }, runId: { type: "string" }, companyId: { type: "string" }, contactId: { type: "string" },
          origin: { type: "object", properties: { lagoonId: { type: "string" } } },
        },
      },
    }] },
  };
  const screen = (source, more = {}) => ({ cinatra: family, development: true, files: { [SCREEN]: source }, ...more });
  const key = (word) => `family word :: ${SCREEN} :: ${word}`;
  const item = (word, count = 1) => ({ ...entry(count, word, "family word"), file: SCREEN });

  it.each([
    ["the display name", "Your tide almanac is ready.", "tide almanac"],
    ["a record type", "Open the shell log", "shell log"],
    ["an id property", "Outgoing voyage emails", "voyage"],
    ["an id property inside another one", "Choose a lagoon", "lagoon"],
    ["another letter case", "VOYAGE settings", "voyage"],
    ["the plural", "All voyages", "voyage"],
    ["the plural of a general singular", "Your contacts", "contact"],
    ["the plural in -ies", "Your companies", "company"],
    ["a hyphen between the words", "The shell-log page", "shell log"],
  ])("refuses a word from %s", (_, words, word) =>
    refuses(screen(`const x = <p>${words}</p>;`), `${key(word)} at ${SCREEN}:1 (${PACK})`));

  it.each([
    ["a text over several lines", "const x = <p>\n  Outgoing\n  voyage emails\n</p>;", 3],
    ["a string as a child", 'const x = <p>{"A voyage"}</p>;'],
    ["a branch of a condition", 'const x = <p>{a ? "None" : "A voyage"}</p>;'],
    ["a text after a condition", 'const x = <p>{a && "A voyage"}</p>;'],
    ["a fallback", 'const x = <p title={a ?? "A voyage"} />;'],
    ["a template part", "const x = <p>{`${n} voyage emails`}</p>;"],
    ["joined strings", 'const x = <p title={"A " + "voyage"} />;'],
    ["words split over joined strings", 'const x = <p title={"A shell " + "log"} />;', 1, "shell log"],
    ["a plural ending in a template", 'const x = <p>{`${n} contact${n === 1 ? "" : "s"}`}</p>;', 1, "contact"],
    ["a plural ending beside JSX text", 'const x = <p>{n} contact{n === 1 ? "" : "s"}</p>;', 1, "contact"],
    ["a fragment", "const x = <>A voyage</>;"],
    ["an attribute of the list", 'const x = <input placeholder="Search voyages" />;'],
    ["an attribute with an ending of the list", 'const x = <Form submitLabel="Save voyage" />;'],
    ["an object key of the list", 'const x = [{ label: "Voyages", href: "/x" }];'],
    ["a quoted object key of the list", 'const x = { "aria-label": "Voyages" };'],
  ])("reads %s", (_, source, line = 1, word = "voyage") => refuses(screen(source), `${key(word)} at ${SCREEN}:${line}`));

  it.each([
    ["a general word", "const x = <p>Every run has an artifact. Contact your administrator.</p>;"],
    ["the plural of a general word", "const x = <p>All runs</p>;"],
    ["a general singular", "const x = <p>Company name</p>;"],
    ["a longer word", "const x = <p>Voyager and prevoyage</p>;"],
    ["a class name", 'const x = <p className="voyage" />;'],
    ["an address", 'const x = <a href="/voyage">Open</a>;'],
    ["an address inside a text", 'const x = <input placeholder="https://example.com/voyage" />;'],
    ["a package name inside a text", 'const x = <input placeholder="@example/voyage-tool" />;'],
    ["a style sheet", "const x = <style>{`.voyage { top: 0 }`}</style>;"],
    ["a comment", "const x = <p>{/* voyage */}Open</p>; // voyage"],
    ["the test of a condition", 'const x = <p>{a === "voyage" ? "Open" : "Closed"}</p>;'],
    ["a string outside the positions", 'const voyage = "voyage"; const x = { kind: "voyage" };'],
  ])("passes %s", (_, source) => passes(screen(source)));

  it("reads .tsx files only", () => passes({ ...screen("const x = <p>Open</p>;"), source: 'const x = { label: "Voyages" };' }));

  it("takes no word from a pack of another kind or from a required pack", async () => {
    const source = "const x = <p>A voyage</p>;";
    await passes(screen(source, { cinatra: { ...family, kind: "connector" } }));
    await passes(screen(source, { development: false }));
  });

  it("counts a place once when two declared words cover it", async () => {
    const both = { ...family, displayName: "Voyage Log" };
    const source = "const x = <p>A voyage log</p>;";
    await passes(screen(source, { cinatra: both, entries: [item("voyage log")] }));
    await refuses(screen(source, { cinatra: both }), `${key("voyage log")} at ${SCREEN}:1`);
  });

  /** The words found in one `.tsx` text, for made-up declared words. */
  const found = async (words, source) => {
    const { familyReader } = await import("../lib/family-words.mjs");
    return [...familyReader(new Map(words.map((word) => [word, new Set([PACK])])), new Map())(SCREEN, source)].map(({ value }) => value);
  };

  describe("word forms", () => {
    it.each([
      // Names that pinned extensions declare today.
      ["campaign", ["campaign", "campaigns"], ["campaigner"]],
      ["company", ["companies"], ["company", "companie"]],
      ["contact", ["contacts"], ["contact"]],
      ["received reply", ["received reply", "received replies"], ["reply"]],
      ["marketing strategy", ["marketing strategies"], ["strategy"]],
      ["competitive analysis", ["competitive analysis", "competitive analyses"], ["competitive analysi"]],
      ["crm", ["CRM", "CRMs"], ["cr"]],
      ["cms page", ["CMS pages"], ["cm page"]],
      ["episode", ["episodes"], ["episod"]],
      // Made-up names, one for each row of the two tables of endings.
      ["news", ["news"], ["new", "new vendor name"]],
      ["series", ["series"], ["serie", "sery"]],
      ["goods", ["goods"], ["good"]],
      ["movies", ["movie", "movies"], ["movy"]],
      ["lenses", ["lens", "lenses"], ["lense"]],
      ["axis", ["axis", "axes"], []],
      ["status", ["status", "statuses"], ["statu"]],
      ["canvas", ["canvas", "canvases"], ["canva"]],
      ["quiz", ["quiz", "quizzes"], []],
      ["quizzes", ["quiz", "quizzes"], []],
      ["survey", ["surveys"], ["surveies"]],
      ["companies", ["companies"], ["companie"]],
      ["ferries", ["ferry", "ferries"], ["ferrie"]],
      ["mailboxes", ["mailbox", "mailboxes"], ["mailboxe"]],
      ["mailbox", ["mailbox", "mailboxes"], ["mailboxs"]],
      ["branches", ["branch"], ["branche"]],
      ["caches", ["cache"], ["cach"]],
      ["databases", ["database"], ["databas"]],
      ["analyses", ["analysis"], ["analyse"]],
      ["statuses", ["status"], ["statuse"]],
      ["posters", ["poster"], ["post"]],
      ["posts", ["posts"], ["post"]],
      ["logs", ["logs"], ["log"]],
      ["shell logs", ["shell log", "shell logs"], ["shell"]],
    ])("%s", async (word, reads, passed) => {
      for (const form of reads) expect(await found([word], `const x = <p>The ${form} here</p>;`), form).toEqual([word]);
      for (const form of passed) expect(await found([word], `const x = <p>The ${form} here</p>;`), form).toEqual([]);
    });
  });

  describe("how a text is put together", () => {
    const phrase = ["shell log"];
    it.each([
      // Joined.
      ["two strings", 'const x = <p title={"Shell " + "log"} />;', phrase],
      ["a string in braces", 'const x = <p>Shell {"log"}</p>;', phrase],
      ["a space in braces", 'const x = <p>Shell{" "}\n  log</p>;', phrase],
      ["a string in a template", 'const x = <p>{`Shell ${"log"}`}</p>;', phrase],
      ["a comment", "const x = <p>Shell {/* a */}log</p>;", phrase],
      ["null", "const x = <p>Shell {null}log</p>;", phrase],
      ["undefined, true and false", "const x = <p>Shell {undefined}{true}{false}log</p>;", phrase],
      ["satisfies and !", 'const x = <p>{("Shell " satisfies string)}{("log")!}</p>;', phrase],
      ["a fixed space by its number", "const x = <p>Shell&#160;log and shell&#xa0;log</p>;", ["shell log", "shell log"]],
      ["a Windows line end", "const x = <p>Shell\r\n  log</p>;", phrase],
      ["a line break inside a text", "const x = <p>Shell\n  log</p>;", phrase],
      ["a fixed space", "const x = <p>Shell&nbsp;log</p>;", phrase],
      ["as const", 'const x = <p>Shell {("log" as const)}</p>;', phrase],
      ["words that a dropped line break puts together", 'const x = <p>Shell\n  {"log"}</p>;', phrase],
      // Each choice joined.
      ["the second branch", 'const x = <p>Shell {n === 1 ? "box" : "logs"}</p>;', phrase],
      ["the first branch", 'const x = <p>Shell {n === 1 ? "log" : "box"}</p>;', phrase],
      ["both branches, one place", 'const x = <p>Shell {n === 1 ? "log" : "logs"}</p>;', phrase],
      ["a branch before the text", 'const x = <p>{a ? "Shell" : "Box"} log</p>;', phrase],
      ["two conditions side by side", 'const x = <p>{a ? "Box" : "Shell"} {b ? "lid" : "log"}</p>;', phrase],
      ["a condition in a condition", 'const x = <p>Shell {a ? "box" : b ? "lid" : "log"}</p>;', phrase],
      ["a condition in a template", 'const x = <p title={`Shell ${a ? "box" : "log"} here`} />;', phrase],
      ["the text after &&", 'const x = <p>Shell {a && "log"}</p>;', phrase],
      ["nothing in place of &&", 'const x = <p>Shell {a && "old"} log</p>;', phrase],
      ["nothing in place of an element", "const x = <p>Shell {a && <b>old</b>} log</p>;", phrase],
      ["a fallback", 'const x = <p>Shell {a ?? "log"}</p>;', phrase],
      ["the left side of a fallback", 'const x = <p>Shell {(a ? "log" : "") || "box"}</p>;', phrase],
      ["an ending of a word", 'const x = <p>{n} contact{n === 1 ? "" : "s"}</p>;', ["contact"]],
      ["an ending in a template", 'const x = <p>{`${n} contact${n === 1 ? "" : "s"}`}</p>;', ["contact"]],
      ["an ending after &&", 'const x = <p>{n} contact{n !== 1 && "s"}</p>;', ["contact"]],
      ["an ending on the next line", 'const x = <p>\n  {n} contact\n  {n === 1 ? "" : "s"}\n</p>;', ["contact"]],
      ["many conditions", `const x = <p>${'{a && "box"} '.repeat(30)}Shell {b ? "lid" : "log"}</p>;`, phrase],
      // Break.
      ["an address", "const x = <p>Shell https://example.com log</p>;", []],
      ["a package name", "const x = <p>Shell @example/pack log</p>;", []],
      ["a value", "const x = <p>Shell {name} log</p>;", []],
      ["a value in a template", "const x = <p>{`Shell ${name} log`}</p>;", []],
      ["a value between joined strings", 'const x = <p title={"Shell " + name + " log"} />;', []],
      ["a number", "const x = <p>Shell {2} log</p>;", []],
      ["a call", 'const x = <p>Shell {format("a")} log</p>;', []],
      ["an element", "const x = <p>Shell <b>old</b> log</p>;", []],
      ["an empty element", "const x = <p>Shell <br /> log</p>;", []],
      ["the missing side of a fallback", 'const x = <p>Shell {name ?? "old"} log</p>;', []],
      // Not one text, or no word.
      ["an ending of the singular only", 'const x = <p>{n} contact{n === 1 ? "" : "ing"}</p>;', []],
      ["a longer word put together after a long text", 'const x = <p>Open the big new contacts{"ville"} now</p>;', []],
      ["a script", "const x = <script>{`a shell log`}</script>;", []],
      ["two texts side by side", "const x = <ul><li>Shell</li><li>log</li></ul>;", []],
      ["branches of one condition", 'const x = <p>{a ? "Shell" : "log"}</p>;', []],
    ])("%s", async (_, source, expected) => expect(await found(["shell log", "contact"], source)).toEqual(expected));

    it("reads the text inside an element and in each branch by itself", async () => {
      expect(await found(["voyage"], "const x = <p>A <b>voyage</b> now</p>;")).toEqual(["voyage"]);
      expect(await found(["voyage"], 'const x = <p>{a ? "voyage" : "voyages"}</p>;')).toEqual(["voyage", "voyage"]);
      expect(await found(["voyage"], 'const x = <p>{a ? "voyage" : "voyage"}</p>;')).toEqual(["voyage", "voyage"]);
    });

    it("counts the longer of two declared words at one place, and the shorter elsewhere", async () => {
      const words = ["voyage", "voyage log"];
      expect(await found(words, "const x = <p>A voyage log</p>;")).toEqual(["voyage log"]);
      expect(await found(words, "const x = <p>A voyage log of a voyage</p>;")).toEqual(["voyage log", "voyage"]);
      expect(await found(words, 'const x = <p>A voyage {a ? "log" : "box"}</p>;')).toEqual(["voyage log"]);
    });
  });

  /** The words an artifact with this display name, row schema or record name declares. */
  const declared = async ({ displayName, schema, record = "zz" }) => {
    const { declaredFamilyWords } = await import("../lib/family-words.mjs");
    const words = declaredFamilyWords(PACK, { kind: "artifact", displayName, artifact: { objectTypes: [{ type: `${PACK}:${record}`, schema }] } });
    return record === "zz" ? words.filter((word) => word !== "zz") : words;
  };

  describe("where a schema declares properties", () => {
    const row = { properties: { voyageId: { type: "string" } } };
    const DATA = ["const", "enum", "default", "examples", "required", "x-anything"];
    const MAPS = ["properties", "patternProperties", "$defs", "definitions", "dependentSchemas", "dependencies"];
    const HOLDERS = [
      "items", "prefixItems", "additionalItems", "unevaluatedItems", "contains", "additionalProperties", "unevaluatedProperties",
      "propertyNames", "allOf", "anyOf", "oneOf", "not", "if", "then", "else", "contentSchema",
    ];
    const NAMES = [...DATA, ...HOLDERS, ...MAPS];

    it.each(DATA)("%s as a keyword holds data", async (keyword) => {
      expect(await declared({ schema: { [keyword]: row } })).toEqual([]);
      expect(await declared({ schema: { [keyword]: [row] } })).toEqual([]);
      expect(await declared({ schema: { properties: { note: { [keyword]: row } } } })).toEqual([]);
    });
    it.each(HOLDERS)("%s as a keyword holds a schema", async (keyword) =>
      expect(await declared({ schema: { [keyword]: ["prefixItems", "allOf", "anyOf", "oneOf"].includes(keyword) ? [row] : row } })).toEqual(["voyage"]));
    it.each(MAPS.flatMap((map) => NAMES.map((name) => [name, map])))("%s as a name in %s is a name", async (name, map) =>
      expect(await declared({ schema: { [map]: { [name]: row } } })).toEqual(["voyage"]));
    it("a name that is a keyword at two depths", async () =>
      expect(await declared({ schema: { $defs: { default: { properties: { enum: { items: row } } } } } })).toEqual(["voyage"]));
  });

  describe("words of a name", () => {
    it.each([
      ["camel", "crmLeadId", "crm lead", ["CRM lead", "crm-lead"]],
      ["Pascal", "ShellLogId", "shell log", ["Shell log", "ShellLog"]],
      ["one word", "voyageId", "voyage", ["Voyage"]],
      ["an acronym first", "CRMLeadId", "crm lead", ["CRM lead"]],
      ["an acronym in the middle", "tideCRMLeadId", "tide crm lead", ["Tide CRM lead"]],
      ["an acronym last", "tideCRMId", "tide crm", ["Tide CRM"]],
      ["one letter in the middle", "tideXLogId", "tide x log", ["Tide X log", "Tide X-Log"]],
      ["one letter first", "xLogEntryId", "x log entry", ["X log entry", "xLog entry"]],
      ["one letter last", "tidePlanBId", "tide plan b", ["Tide plan B"]],
      ["two single letters", "planABoxId", "plan a box", ["Plan A box"]],
      ["one letter between digits", "tide2B3LogId", "tide 2 b 3 log", ["Tide 2B3 log"]],
      ["an inner capital", "linkedInNoteId", "linked in note", ["LinkedIn note"]],
      ["digits in the middle", "web2LeadId", "web 2 lead", ["Web2 lead", "web 2 lead", "Web2Lead"]],
      ["digits last", "tide7Id", "tide 7", ["Tide 7", "tide7"]],
      ["snake", "shell_log_id", "shell log", ["Shell log"]],
      ["kebab", "shell-log-id", "shell log", ["Shell log"]],
      ["a doubled separator", "shell__log__id", "shell log", ["Shell log"]],
      ["ID in capitals", "voyageID", "voyage", ["voyages"]],
      ["snake in capitals", "SHELL_LOG_ID", "shell log", ["Shell log"]],
    ])("%s", async (_, name, word, texts) => {
      expect(await declared({ schema: { properties: { [name]: {} } } })).toEqual([word]);
      for (const text of texts) expect(await found([word], `const x = <p>The ${text} here</p>;`), text).toEqual([word]);
      const record = name.replace(/[_-]*id$/iu, "");
      expect(await declared({ record })).toEqual([word]);
    });

    it.each(["Voyage", "Shell Log", "Shell-Log", "Web2 Log", "  Shell   Log  Artifacts"])("the display name %s matches its own text", async (displayName) => {
      const [word, ...more] = await declared({ displayName });
      expect(more).toEqual([]);
      expect(await found([word], `const x = <p>The ${displayName.replace("Artifacts", "")} here</p>;`)).toEqual([word]);
    });
    it.each(["A/B Shell Log", "Q&A Voyage", "Captain's Voyage", "Captain’s Voyage", "Voyage.js Log", "C++ Voyage", "Voyage (draft)", "Voyage_Log"])(
      "the display name %s has another sign and gives no word", async (displayName) => {
        expect(await declared({ displayName })).toEqual([]);
        expect(await declared({ displayName, record: "shell-log" })).toEqual(["shell log"]);
      });

    it.each(["id", "ID", "_id", "__id", "paid", "GRID", "CRMID", "toId", "eMailId", "createdByRunId"])("%s gives no word", async (name) =>
      expect(await declared({ schema: { properties: { [name]: {} } } })).toEqual([]));
  });

  describe("an address or a handle, however it is put together", () => {
    // Left: one run of characters. Right: the same parts with a space, so the word stands alone.
    it.each([
      ["one text", "<p>@voyage</p>", "<p>@ voyage</p>"],
      ["a string in braces", '<p>@{"voyage"}</p>', '<p>@ {"voyage"}</p>'],
      ["parentheses and as", '<p>@{("voyage" as const)}</p>', '<p>@ {("voyage" as const)}</p>'],
      ["a template", "<p>{`@${\"voyage\"}`}</p>", "<p>{`@ ${\"voyage\"}`}</p>"],
      ["joined strings", '<p title={"@" + "voyage"} />', '<p title={"@ " + "voyage"} />'],
      ["nothing between", "<p>@{null}{/* a */}voyage</p>", "<p>@{null}{/* a */} voyage</p>"],
      ["each branch", '<p>@{a ? "voyage" : "voyages"}</p>', '<p>@ {a ? "voyage" : "box"}</p>'],
      ["the sign in a branch", '<p>{a ? "@" : "https://"}voyage</p>', '<p>{a ? "@ " : "https:// "}voyage</p>'],
      ["the text after &&", '<p>@{a && "voyage"}</p>', '<p>@ {a && "voyage"}</p>'],
      ["both sides of ||", '<p>@{a || "voyage"}</p>', '<p>@ {a || "voyage"}</p>'],
      ["a fallback", '<p>@{a ?? "voyage"}</p>', '<p>@ {a ?? "voyage"}</p>'],
      ["a value before the word", "<p>@{scope}/voyage</p>", "<p>@{scope} voyage</p>"],
      ["a value in a template", "<p>{`@${scope}/voyage`}</p>", "<p>{`@${scope} voyage`}</p>"],
      ["a value and joined strings", '<p title={"https://" + host + "/voyage"} />', '<p title={"https://" + host + " voyage"} />'],
      ["the sign after the word", "<p>voyage-{n}@{host}</p>", "<p>voyage {n}@{host}</p>"],
      ["an address over two parts", '<p>https:{"//"}voyage</p>', '<p>https:{"//"} voyage</p>'],
      ["a line break that JSX drops", '<p>\n  @\n  {"voyage"}\n</p>', '<p>\n  @{" "}\n  {"voyage"}\n</p>'],
      ["a line break in a text", "<p>@voyage\n  box</p>", "<p>@box\n  voyage</p>"],
      ["a fixed space", "<p>@voyage&nbsp;box</p>", "<p>@box&nbsp;voyage</p>"],
      ["many conditions", `<p>@${'{a && f()}'.repeat(30)}/voyage</p>`, `<p>@${'{a && f()}'.repeat(30)} voyage</p>`],
      ["a long text before it", '<p>Open one two three four @{"voyage"}</p>', '<p>Open one two three four {"voyage"}</p>'],
      ["an element ends it", "<p>@<b>box</b></p>", "<p>me@example.com<br />voyage</p>"],
    ])("%s", async (_, address, word) => {
      expect(await found(["voyage"], `const x = ${address};`)).toEqual([]);
      expect(await found(["voyage"], `const x = ${word};`)).toEqual(["voyage"]);
    });

    it("reads the word when only one choice makes an address", async () =>
      expect(await found(["voyage"], 'const x = <p>{a && "@"}voyage</p>;')).toEqual(["voyage"]));
  });

  it.each([
    ["artifact", { artifact: [] }, "cinatra.artifact must be an object"],
    ["object types", { artifact: { objectTypes: {} } }, "artifact.objectTypes must be a list"],
    ["record type", { artifact: { objectTypes: [{ type: "voyage" }] } }, "needs entries with a type like"],
    ["display name", { displayName: 1 }, "cinatra.displayName must be a string"],
  ])("fails on a malformed %s", (_, change, message) =>
    refuses(screen("const x = 1;", { cinatra: { ...family, ...change } }), message));

  describe("recorded list", () => {
    const held = "const x = <p>A voyage</p>;";
    const base = (source, entries = []) => ({ [JOBS]: jobs(), [GATE]: "// fixture", [LIST]: list(entries), [FILE]: code(), [SCREEN]: source });

    it("holds the exact count", async () => {
      await passes(screen(held, { entries: [item("voyage")] }));
      await refuses(screen("const x = <p>A voyage, two voyages</p>;", { entries: [item("voyage")] }), "count 1 -> 2");
      await refuses(screen("const x = <p>Open</p>;", { entries: [item("voyage")] }), "a listed value is gone");
    });

    it("refuses a new entry and a higher count against the base", async () => {
      const unchanged = { change: "unchanged" };
      await refuses(screen(held, { ...unchanged, entries: [item("voyage")], base: base("const x = 1;") }), `${key("voyage")} (new)`);
      const two = "const x = <p>A voyage, two voyages</p>;";
      await refuses(screen(two, { ...unchanged, entries: [item("voyage", 2)], base: base(held, [item("voyage")]) }), "(count 1 -> 2)");
    });

    it("accepts an entry when a moved pin declares a word that core already held", async () => {
      await passes(screen(held, { entries: [item("voyage")], base: base(held), previous: unrelated }));
      await refuses(screen(held, { entries: [item("voyage")], base: base("const x = 1;"), previous: unrelated }), `${key("voyage")} (new)`);
    });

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
    const r = await check({ source: "\n" + code(TOOL, TOOL), rows: [tool] });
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
  it.each([undefined, 1, 2, 3, 4, 6])("refuses head stage %s", (stage) =>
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

  it.each([undefined, 1, 2, 3, 4])("compares no entry with a base list of stage %s", async (stage) => {
    const source = code(SKILL, MODEL, MODEL);
    const base = { ...floor(source), [LIST]: { stage, entries: [entry()] } };
    const r = await check({ base, source, entries: [skill, entry(2)], change: "unchanged" });
    expect(r.ok, text(r)).toBe(true);
    expect(text(r)).toContain("the base list is at an earlier stage. Its entries are not compared.");
  });

  it("judges the head list against core when the base list is of an earlier stage", () =>
    refuses({ base: { ...floor(head.source), [LIST]: { stage: 2, entries: [] } }, source: head.source }, `${MODEL} at ${FILE}:1`));

  it.each([
    ["of a later stage", { stage: 6, entries: [] }, "stage must be"],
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
