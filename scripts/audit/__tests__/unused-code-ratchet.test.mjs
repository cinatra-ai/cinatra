import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { changesRecord, check, readBase, sameStage, scan, testOnly } from "../unused-code-ratchet.mjs";

const { reasons } = JSON.parse(readFileSync(
  new URL("../unused-code-ratchet.baseline.json", import.meta.url), "utf8",
));
const list = (...findings) => ({ reasons, findings });
const clean = { status: 0, stdout: '{"issues":[]}', stderr: "" };
const report = (...issues) => scan(() => ({ ...clean, stdout: JSON.stringify({ issues }) }));
const file = "src/example.ts";
const entry = ["exports", file, "example"];
const current = report({ file, exports: [{ name: "example" }] });

for (const kind of [
  "files", "dependencies", "devDependencies", "optionalPeerDependencies",
  "exports", "types", "enumMembers", "namespaceMembers",
]) {
  const name = kind === "files" ? "example.ts" : "example";
  const findings = report({ file, [kind]: [{ name, line: 2 }, { name, line: 30 }] });

  test(`refuses new ${kind} and identifies the finding`, () => {
    const { errors } = check(list(), findings, null);
    expect(errors).toEqual([`New unused ${JSON.stringify([kind, file, name])}. Remove it or use it.`]);
  });

  test(`accepts listed ${kind} independently of position`, () => {
    expect(check(list([kind, file, name]), findings, null).errors).toEqual([]);
  });
}

test("ignores unrelated issues and distinguishes members by namespace", () => {
  const findings = report({
    file, duplicates: [[]], binaries: [{}], unlisted: [{}], unresolved: [{}],
    enumMembers: ["First", "Second"].map((namespace) => ({ namespace, name: "value" })),
  });
  expect(check(list(), findings, null, "--init").findings).toEqual([
    ["enumMembers", file, "First.value"],
    ["enumMembers", file, "Second.value"],
  ]);
});

test("reports stale entries and refuses them only on baseline edits", () => {
  const result = check(list(entry), report(), null);
  expect(result.errors).toEqual([]);
  expect(result.notice).toContain(`Stale entry ${JSON.stringify(entry)}.\n`);
  expect(result.notice).toContain("--write");
  const { errors } = check(list(entry), report(), null, undefined, true);
  expect(errors).toEqual([
    `Strike stale entry ${JSON.stringify(entry)}.`,
    "Run node scripts/audit/unused-code-ratchet.mjs --write",
  ]);
  expect(errors.join("\n")).not.toContain("--init");
  expect(check(list(entry), report(), null, "--write")).toEqual({ errors: [], findings: [] });
});

test("a new finding beside a stale entry fails only for the new finding", () => {
  const old = ["types", file, "old"];
  const { errors, notice } = check(list(old), current, null);
  expect(errors).toEqual([`New unused ${JSON.stringify(entry)}. Remove it or use it.`]);
  expect(notice).toContain(JSON.stringify(old));
});

test("--write retains matches, drops stale entries and still refuses additions", () => {
  const mixed = report({ file, exports: [{ name: "example" }, { name: "extra" }] });
  const result = check(list(entry, ["types", file, "old"]), mixed, null, "--write");
  expect(result.findings).toEqual([entry]);
  expect(result.errors).toEqual([expect.stringContaining("extra")]);
});

test("the base permits shrinkage and refuses even an equal-size replacement", () => {
  const other = ["types", file, "other"];
  expect(check(list(entry), current, list(entry, other)).errors).toEqual([]);
  expect(check(list(entry), current, list(other)).errors).toEqual([expect.stringContaining("Baseline grew")]);
  expect(check(list(), current, list(), "--init").errors).toHaveLength(1);
});

const record = "scripts/audit/unused-code-ratchet.baseline.json";

test.each([
  ["pull_request", record + "\n", true],
  ["pull_request", "", false],
  ["merge_group", record + "\n", false],
  ["push", record + "\n", false],
  ["workflow_dispatch", record + "\n", false],
  [undefined, record + "\n", false],
])("event %s with baseline diff %j enforces stale entries: %s", (event, output, enforced) => {
  const commands = [];
  expect(changesRecord(event, (args) => {
    commands.push(args);
    return output;
  })).toBe(enforced);
  expect(commands).toEqual(event === "pull_request" ? [["diff", "--name-only", "HEAD^1", "--", record]] : []);
});

test("fails closed when the baseline diff fails", () => {
  const git = () => { throw new Error("diff failed"); };
  expect(() => changesRecord("pull_request", git)).toThrow("diff failed");
});

const inputs = {
  "package.json": '{"devDependencies":{"knip":"6.17.1"}}',
  "pnpm-lock.yaml": "importers:\n  .:\n    devDependencies:\n      knip:\n        version: 6.17.1\n",
  "knip.json": "{}",
};

function compare(edits = {}, original = inputs, commands = []) {
  const files = {
    ...original,
    [record]: JSON.stringify(list()),
  };
  const local = { ...inputs, ...edits };
  return readBase("base", (args) => {
    commands.push(args);
    if (args[0] === "diff") return Object.keys(edits).join("\0") + "\0";
    if (args[0] === "rev-parse") return "abc";
    if (args[0] === "ls-tree") return Object.hasOwn(files, args.at(-1)) ? args.at(-1) : "";
    const name = args[1].slice("abc:".length);
    if (args[0] !== "show" || files[name] == null) throw new Error(`Cannot read ${name}`);
    return files[name];
  }, (name) => local[name]);
}

const upgrade = { "pnpm-lock.yaml": inputs["pnpm-lock.yaml"].replace("6.17.1", "6.17.2") };
const reconfigure = { "knip.json": '{"ignore":["vendor/**"]}' };

test("allows growth when the resolved knip version changes", () => {
  const base = compare(upgrade);
  const result = check(list(entry), current, base);
  expect(result.errors).toEqual([]);
  expect(result.notice).toContain("Allowed 1 baseline addition because knip version changed");
  expect(check(list(), current, base, "--init")).toMatchObject({ errors: [], findings: [entry] });
});

test("a knip.json edit allows growth but still requires an up-to-date list", () => {
  const base = compare(reconfigure);
  const result = check(list(entry), current, base);
  expect(result.errors).toEqual([]);
  expect(result.notice).toContain("Allowed 1 baseline addition because knip.json changed");
  const { errors } = check(list(), current, base);
  expect(errors.join("\n")).toContain("New unused");
  expect(errors.join("\n")).toContain("--init");
  expect(check(list(entry), report(), base).notice).toContain(`${result.notice}\nStale entry`);
  expect(check(list(entry), report(), base, undefined, true).errors.join("\n")).toContain("Strike stale entry");
});

test("unchanged knip inputs forbid growth and omit the regeneration hint", () => {
  const base = compare();
  expect(check(list(entry), current, base).errors.join("\n"))
    .toContain("Only a change to the knip version or knip.json may add entries");
  expect(check(list(), current, base).errors.join("\n")).not.toContain("--init");
});

test("changing only the manifest range cannot authorize growth", () => {
  const base = compare({ "package.json": '{"devDependencies":{"knip":"^6.17.1"}}' });
  expect(check(list(entry), current, base).errors.join("\n"))
    .toContain("Only a change to the knip version or knip.json may add entries");
});

test.each(['{"a":1,"b":2}\n', '{"b":2,"a":1}'])("reformatting knip.json cannot authorize growth: %s", (config) => {
  const base = compare({ "knip.json": config }, { ...inputs, "knip.json": '{"a":1,"b":2}' });
  expect(check(list(entry), current, base).errors).toEqual([expect.stringContaining("Baseline grew")]);
});

test("removing the last import during an upgrade can still expose an untouched export", () => {
  const consumer = "src/consumer.ts";
  const base = compare({ ...upgrade, [consumer]: "" }, { ...inputs, [consumer]: 'import { example } from "./example";' });
  expect(check(list(entry), current, base).errors).toEqual([]);
});

test.each([
  ["upgrade", upgrade, {}],
  ["configuration change", reconfigure, { [file]: "export const used = 1" }],
])("a Knip %s cannot excuse an export in an added or modified file", (_, change, original) => {
  const commands = [];
  const base = compare({ ...change, [file]: "export const example = 1" }, { ...inputs, ...original }, commands);
  const result = check(list(entry), current, base);
  expect(result.errors).toEqual([expect.stringContaining("Remove it or use it.")]);
  expect(result.notice).toBeUndefined();
  expect(commands).toContainEqual(["diff", "--name-only", "--no-renames", "-z", "abc", "--"]);
  expect(check(list(), current, base, "--init").errors).toEqual(result.errors);
  expect(check(list(), current, base).errors.join("\n")).not.toContain("--init");
});

test("a changed file cannot hide among legitimate additions", () => {
  const base = compare({ ...reconfigure, "new.ts": "" });
  const findings = report({ file, exports: [{ name: "example" }] }, { file: "new.ts", files: [{}] });
  const result = check(list(entry, ["files", "new.ts", "new.ts"]), findings, base);
  expect(result.errors).toEqual([expect.stringMatching(/new\.ts.*Remove it or use it/)]);
  expect(result.notice).toBeUndefined();
});

test.each([
  ["dependencies", "dependencies"],
  ["devDependencies", "devDependencies"],
  ["optionalPeerDependencies", "peerDependencies"],
])("an upgrade only excuses %s declared in an unchanged manifest", (kind, section) => {
  const manifest = "packages/example/package.json";
  const declaration = JSON.stringify({ [section]: { example: "1" } });
  const edits = { ...upgrade, [manifest]: declaration };
  const doc = list([kind, manifest, "example"]);
  const findings = report({ file: manifest, [kind]: [{ name: "example" }] });
  const errors = (changes, original) => check(doc, findings, compare(changes, original)).errors;
  const rejected = [expect.stringMatching(/example.*Remove it or use it/)];
  expect(errors(edits, inputs)).toEqual(rejected);
  expect(errors(edits, { ...inputs, [manifest]: declaration.replace("1", "0") })).toEqual(rejected);
  expect(errors(upgrade, { ...inputs, [manifest]: "{}", "package.json": declaration })).toEqual(rejected);
  expect(errors(upgrade, { ...inputs, [manifest]: declaration })).toEqual([]);
});

test("a listed export replaced under the same name and path keeps its identity", () => {
  const base = compare({ [file]: "export function example() {}" }, { ...inputs, [file]: "export const example = 1" });
  base.findings = [entry];
  expect(check(list(entry), current, base).errors).toEqual([]);
});

test("without a base, local --init can seed the list but a normal run still checks it", () => {
  expect(check(list(), current, null, "--init")).toMatchObject({ errors: [], findings: [entry] });
  expect(check(list(entry), current, null).errors).toEqual([]);
  expect(check(list(), current, null).errors).toEqual([expect.stringContaining("New unused")]);
  expect(() => readBase(" ")).toThrow("Missing base ref");
});

test("distinguishes a new knip.json from an unreadable base file", () => {
  const original = { ...inputs };
  delete original["knip.json"];
  expect(check(list(entry), current, compare({}, original)).errors).toEqual([]);
  expect(() => compare({}, { ...inputs, "knip.json": null })).toThrow("Cannot read knip.json");
});

test("a readable base without the file permits the first list", () => {
  const base = readBase("origin/main", ([command]) => {
    if (command === "rev-parse") return "abc\n";
    if (command === "ls-tree") return "";
    throw new Error("unexpected git command");
  });
  expect(check(list(entry), current, base).errors).toEqual([]);
});

for (const failure of ["rev-parse", "ls-tree", "show"]) {
  test(`fails closed when git ${failure} fails`, () => {
    expect(() => readBase("base", ([command]) => {
      if (command === failure) throw new Error("unreadable base");
      return "abc";
    })).toThrow("unreadable base");
  });
}

test.each([
  { status: 1 },
  { status: null, signal: "SIGTERM" },
  { error: new Error("spawn failed") },
  { stdout: "" },
  { stdout: "not JSON" },
  { stdout: "{}" },
  { stdout: '{"issues":[{"file":"a.ts","types":[{}]}]}' },
  { stderr: "ERROR: Error loading some/other.config.ts (missing environment)" },
  { stdout: 'ERROR: Error loading config.ts\n{"issues":[]}' },
])("rejects unsuccessful or incomplete scans %j", (result) => {
  expect(() => scan(() => ({ ...clean, ...result }))).toThrow();
});

// The second run: what only tests use (cinatra#7808).

const testOnlyRecord = "scripts/audit/unused-code-ratchet.test-only.baseline.json";
const none = report();

test("a finding of the production run alone is left to the second record", () => {
  // red-first-expect: testOnly) is not a function
  expect([...testOnly(current, none)]).toEqual([JSON.stringify(entry)]);
});

test("the second record leaves out what the first run reports too", () => {
  expect([...testOnly(current, current)]).toEqual([]);
});

test("the second run reads no dependency kind", () => {
  const findings = report({ file, dependencies: [{ name: "example" }], devDependencies: [{ name: "other" }] });
  expect([...testOnly(findings, none)]).toEqual([]);
});

test("a base record of this stage is compared, one of an earlier stage is not", () => {
  const same = { stage: 1, ...list() };
  expect(check(list(entry), current, sameStage(same)).errors).toEqual([expect.stringContaining("Baseline grew")]);
  expect(check(list(entry), current, sameStage({ stage: 0, ...list() })).errors).toEqual([]);
  expect(sameStage(null)).toBeNull();
});

test.each([2, undefined])("a base record of stage %s is refused", (stage) => {
  expect(() => sameStage({ stage, ...list() })).toThrow("at the base has stage");
});

test("the second record is read at the base by its own name", () => {
  const lock = "importers:\n  .:\n    devDependencies:\n      knip:\n        version: 6.17.1\n";
  const records = {
    [testOnlyRecord]: { stage: 1, files: ["second"] },
    "scripts/audit/unused-code-ratchet.baseline.json": { files: ["first"] },
  };
  const text = (name) => (name === "pnpm-lock.yaml" ? lock : JSON.stringify(records[name] ?? {}));
  const git = (args) => {
    if (args[0] === "rev-parse") return "abc\n";
    if (args[0] === "ls-tree") return `${args.at(-1)}\n`;
    if (args[0] === "show") return text(args[1].slice("abc:".length));
    return "";
  };
  expect(readBase("base", git, text, testOnlyRecord)).toMatchObject({ stage: 1, files: ["second"] });
});

// One file for each pattern that leaves tests out, each named so that only its own pattern fits.
const testFiles = {
  inTestFolder: "scripts/__tests__/helper.mjs",
  inSpecFile: "scripts/helper.spec.mjs",
  inTestsFolder: "scripts/tests/helper.mjs",
  inTestSupport: "scripts/test-support/helper.mjs",
  inTestConfig: "scripts/vitest.helper.config.mjs",
};

test("knip itself tells apart what only tests use, with the patterns of knip.json", () => {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const config = JSON.parse(readFileSync(join(root, "knip.json"), "utf8"));
  const dir = mkdtempSync(join(tmpdir(), "unused-code-ratchet-"));
  // The entry patterns of knip.json that reach tests: a script test must not count as production.
  const patterns = config.workspaces["."].entry.filter((pattern) => pattern.startsWith("scripts/") || pattern.startsWith("!"));
  const files = {
    "package.json": '{"name":"example","type":"module"}',
    "knip.json": JSON.stringify({ entry: ["src/main.ts!", "src/__tests__/lib.test.ts", ...patterns], project: config.workspaces["."].project }),
    "scripts/__tests__/scripted.test.mjs": 'import { scripted } from "../../src/lib.ts";\nscripted();\n',
    "src/main.ts": 'import { used } from "./lib.ts";\nused();\n',
    "src/lib.ts": "export function used() {}\nexport function lonely() {}\n/** @internal */\nexport function reset() {}\nexport function scripted() {}\n",
    "src/__tests__/lib.test.ts": 'import { lonely, reset, used } from "../lib.ts";\nused(); lonely(); reset();\n',
    "scripts/run.mjs": 'import { started } from "../src/helped.ts";\nstarted();\n',
    "src/helped.ts": ["started", ...Object.keys(testFiles)].map((name) => `export function ${name}() {}\n`).join(""),
    ...Object.fromEntries(Object.entries(testFiles).map(([name, path]) => {
      const up = "../".repeat(path.split("/").length - 1);
      return [path, `import { ${name} } from "${up}src/helped.ts";\n${name}();\n`];
    })),
  };
  try {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), text);
    }
    const run = (...extra) => scan(() => spawnSync(
      join(root, "node_modules/.bin/knip"), [...extra, "--no-exit-code", "--reporter", "json"], { cwd: dir, encoding: "utf8" },
    ));
    // The first run counts every test, so it reports nothing that a test calls.
    expect([...run()].filter((key) => /lonely|helped/.test(key))).toEqual([]);
    const production = [...run("--production")].map((key) => JSON.parse(key));
    // A test file is no production use of what it calls, and is not reported itself; a script is a use.
    expect(production.filter(([, path]) => path === "src/helped.ts").map(([, , name]) => name).sort()).toEqual(Object.keys(testFiles).sort());
    expect(production.filter(([kind]) => kind === "files")).toEqual([]);
    expect([...testOnly(run("--production"), run())].filter((key) => key.includes("src/lib.ts")).sort())
      .toEqual(["lonely", "scripted"].map((name) => JSON.stringify(["exports", "src/lib.ts", name])));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

// Every workspace below `packages/`, nested ones too, read from the tree and from knip.json: no list of names here.
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const tracked = (...patterns) => execFileSync("git", ["ls-files", "-z", "--", ...patterns], { cwd: repoRoot, encoding: "utf8" }).split("\0").filter(Boolean);
const leaves = (value) => (typeof value === "string" ? [value] : Object.values(value ?? {}).flatMap(leaves));
const { workspaces, ...wholeRun } = JSON.parse(readFileSync(join(repoRoot, "knip.json"), "utf8"));

test("the app has these entries and no other, and every package reads all its code but the same test files", () => {
  const { entry, project } = workspaces["."];
  const leftOut = project.filter((pattern) => pattern.startsWith("!"));
  // No place in the tree names these, so the list stands here: the two files Next.js starts, the three
  // modules that register the plugins, the generated maps and the scripts.
  expect(entry).toEqual([
    "src/instrumentation.node.ts!", "src/proxy.ts!",
    "src/app/plugins-registry.tsx!", "src/app/plugins-routes.tsx!", "src/app/field-renderer-init.tsx!",
    "src/lib/generated/**/*.{ts,tsx}!", "scripts/**/*.{ts,mjs,mts,js}!", ...leftOut,
  ]);
  const packages = Object.keys(workspaces).filter((name) => name !== ".");
  const all = ["**/*.{js,mjs,cjs,jsx,ts,tsx,mts,cts}!", ...leftOut];
  expect(packages.map((name) => [name, workspaces[name].project])).toEqual(packages.map((name) => [name, all]));
});

test("nothing else in knip.json takes a file out of the check", () => {
  // `ignore`, `ignoreFiles` or the block of a plugin would hide a file as an entry does.
  const others = Object.entries(workspaces).flatMap(([name, { entry, project, ...rest }]) => (Object.keys(rest).length ? [[name, rest]] : []));
  expect(others).toEqual([["packages/agents", { vitest: false }]]);
  const { $schema, ignoreDependencies, ignoreBinaries, ...hiding } = wholeRun; // these three hide no file and no export
  expect(hiding).toEqual({
    ignoreWorkspaces: ["extensions/**"],
    ignore: [
      "**/__fixtures__/**",
      "**/__tests__/__stubs__/**",
      "**/__tests__/fixtures/**",
      "**/tests/__stubs__/**",
      "**/tests/fixtures/**",
      "**/vendor/**",
      "src/lib/generated/**",
      "src/lib/__tests__/fixtures/**",
      "**/*.generated.{ts,tsx}",
      "tests/e2e/**",
      "**/vitest.integration.config.ts",
      "src/components/ui/**",
    ],
    ignoreExportsUsedInFile: true,
  });
});

test("in every package a file is an entry only as long as its package.json declares it", () => {
  const dir = mkdtempSync(join(tmpdir(), "unused-code-ratchet-"));
  const write = (name, text) => {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  };
  const manifests = tracked("packages/**/package.json").map((path) => {
    const { name, main, module, exports, bin } = JSON.parse(readFileSync(join(repoRoot, path), "utf8"));
    const declared = leaves([main, module, exports, bin]).filter((target) => /\.[cm]?[jt]sx?$/.test(target));
    return { path, name, entries: { main, module, exports, bin }, files: declared.map((target) => join(dirname(path), target)) };
  });
  const declared = [...new Set(manifests.flatMap(({ files }) => files))].sort();
  const indexes = manifests.map(({ path }) => join(dirname(path), "src/index.ts"));
  const unusedFiles = (withEntries, ...mode) => {
    for (const { path, name, entries } of manifests) {
      write(path, JSON.stringify({ name, type: "module", ...(withEntries ? entries : {}) }));
    }
    const run = spawnSync(join(repoRoot, "node_modules/.bin/knip"), [...mode, "--no-exit-code", "--reporter", "json"], { cwd: dir, encoding: "utf8" });
    return new Set([...scan(() => run)].map((key) => JSON.parse(key)).filter(([kind]) => kind === "files").map(([, path]) => path));
  };
  try {
    write("package.json", '{"name":"example","type":"module","workspaces":["packages/*"]}');
    write("knip.json", JSON.stringify({ workspaces }));
    for (const path of [...declared, ...indexes]) write(path, "export {};\n");
    expect(declared).not.toEqual([]);
    // Both runs of the check: the production run leaves out an entry without the mark `!`, the first run does not.
    for (const mode of [[], ["--production"]]) {
      const undeclared = unusedFiles(false, ...mode);
      expect([...declared, ...indexes].filter((path) => !undeclared.has(path)), mode.join()).toEqual([]);
      const reported = unusedFiles(true, ...mode);
      expect(declared.filter((path) => reported.has(path)), mode.join()).toEqual([]);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);

// What starts a file of a package, read from the places that do it and not from knip.json.
function startedFiles() {
  const files = tracked("packages").filter((path) => /\.[cm]?[jt]sx?$/.test(path));
  const manifests = tracked("package.json", "packages/**/package.json");
  const isPackage = new Set(manifests.map((path) => dirname(path)));
  // A package script starts what it gives to `node`; what a test runner reads is no start.
  const scripted = manifests.flatMap((path) => Object.values(JSON.parse(readFileSync(join(repoRoot, path), "utf8")).scripts ?? {})
    .flatMap((script) => [...script.matchAll(/\bnode\s+(?:-\S+\s+)*(\S+)/g)].map(([, target]) => join(dirname(path), target))));
  // A Dockerfile and a build script name a path: a file, or a folder that is copied and is no package of its own.
  const named = tracked("Dockerfile", "docker/**/Dockerfile", "scripts/build-*.mjs").flatMap((path) =>
    readFileSync(join(repoRoot, path), "utf8").split("\n").filter((line) => !/^\s*(#|\/\/|\*)/.test(line)).join("\n")
      .split(/[\s"',]+/).map((word) => word.replace(/^(\.\/|\/app\/)/, "")).filter((word) => word.startsWith("packages/")));
  const inFolder = (folder) => (isPackage.has(folder) ? [] : files.filter((path) => path.startsWith(`${folder}/`)));
  return new Set([...scripted, ...named].flatMap((path) => (files.includes(path) ? [path] : inFolder(path))));
}

test("the entries written by hand are exactly the started files that no package.json declares", () => {
  const declared = new Set(tracked("packages/**/package.json").flatMap((path) => {
    const { main, module, exports, bin } = JSON.parse(readFileSync(join(repoRoot, path), "utf8"));
    return leaves([main, module, exports, bin]).map((target) => join(dirname(path), target));
  }));
  const written = Object.entries(workspaces).flatMap(([name, { entry = [] }]) =>
    entry.filter((pattern) => !pattern.startsWith("!")).map((pattern) => join(name, pattern)));
  const ofPackages = written.filter((path) => !/^(src|scripts)\//.test(path));
  const production = ofPackages.filter((path) => path.endsWith("!")).map((path) => path.slice(0, -1));
  expect(production.sort()).toEqual([...startedFiles()].filter((path) => !declared.has(path)).sort());
  // An entry without the mark counts in the first run only, and stands there for tests alone.
  expect(ofPackages.filter((path) => !path.endsWith("!") && !/\/__tests__\/|\.test\.|\/vitest\.config\.ts$/.test(path))).toEqual([]);
});

// A file that only tests use as a whole, and `main` itself run on a made-up project.
const lib = "export function first() {}\nexport function second() {}\nexport type Shape = string;\n";
const exported = (name) => ["exports", "src/lib.ts", name];
const wholeFile = ["files", "src/lib.ts", "lib.ts"];

function madeUpProject() {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const config = JSON.parse(readFileSync(join(root, "knip.json"), "utf8"));
  const dir = mkdtempSync(join(tmpdir(), "unused-code-ratchet-"));
  const write = (name, text) => {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  };
  const read = (name) => JSON.parse(readFileSync(join(dir, name), "utf8"));
  write("package.json", '{"name":"example","type":"module"}');
  write("knip.json", JSON.stringify({ entry: ["src/main.ts!", "src/__tests__/lib.test.ts"], project: config.workspaces["."].project }));
  write("src/main.ts", "export {};\n");
  write("src/lib.ts", lib);
  write("src/__tests__/lib.test.ts", 'import * as lib from "../lib.ts";\nObject.values(lib);\n');
  write(record, JSON.stringify(list()));
  write(testOnlyRecord, JSON.stringify({ stage: 1, ...list() }));
  // `main` starts knip as `pnpm exec knip`; here that is the knip of this repository.
  write("bin/pnpm", `#!/bin/sh\nshift 2\nexec "${join(root, "node_modules/.bin/knip")}" "$@"\n`);
  chmodSync(join(dir, "bin/pnpm"), 0o755);
  const env = { ...process.env, PATH: `${join(dir, "bin")}${delimiter}${process.env.PATH}` };
  delete env.UNUSED_CODE_RATCHET_BASE;
  delete env.GITHUB_EVENT_NAME;
  const main = (...mode) => spawnSync(
    process.execPath, [join(root, "scripts/audit/unused-code-ratchet.mjs"), ...mode], { cwd: dir, env, encoding: "utf8" },
  );
  return { dir, env, write, read, main, remove: () => rmSync(dir, { recursive: true, force: true }) };
}

test("a stale whole-file entry of the first record hides no new export that only tests use", () => {
  const project = madeUpProject();
  try {
    expect(project.main("--init").status).toBe(0);
    expect(project.read(testOnlyRecord).findings).toContainEqual(wholeFile);
    // The first record still lists the file as unused; the tests use it, so the first run does not report it.
    project.write(record, JSON.stringify(list(wholeFile)));
    project.write("src/lib.ts", `${lib}export function fresh() {}\n`);
    const result = project.main();
    expect(result.stdout).toContain(`Stale entry ${JSON.stringify(wholeFile)}`);
    expect(result.stderr).toContain(`New unused ${JSON.stringify(exported("fresh"))}`);
    expect(result.status).toBe(1);
  } finally {
    project.remove();
  }
}, 120_000);

test("when production starts to use one export of such a file, the other export and the type stay listed", () => {
  const project = madeUpProject();
  try {
    expect(project.main("--init").status).toBe(0);
    expect(project.read(testOnlyRecord).findings).toEqual([exported("Shape"), exported("first"), exported("second"), wholeFile]);
    project.write("src/main.ts", 'import { first } from "./lib.ts";\nfirst();\n');
    expect(project.main("--write").status).toBe(0);
    expect(project.read(testOnlyRecord).findings).toEqual([exported("Shape"), exported("second")]);
  } finally {
    project.remove();
  }
}, 120_000);

// The whole road once, through `main` with a base.
test("--write moves the names that stood on the base and refuses a new export the test calls", () => {
  const project = madeUpProject();
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: project.dir });
  const found = () => [project.read(record).findings, project.read(testOnlyRecord).findings];
  const check = (...mode) => {
    project.env.UNUSED_CODE_RATCHET_BASE = "HEAD";
    return project.main(...mode);
  };
  try {
    project.write("pnpm-lock.yaml", inputs["pnpm-lock.yaml"]);
    project.write("src/__tests__/lib.test.ts", "export {};\n");
    expect(project.main("--init").status).toBe(0);
    git("init", "-q");
    git("add", "-A");
    git("commit", "-qm", "base");
    // The base holds the file as a whole, unused.
    expect(found()).toEqual([[wholeFile], []]);

    const shape = ["types", "src/lib.ts", "Shape"];
    const calls = (...names) => project.write("src/__tests__/lib.test.ts",
      `import { ${names.join(", ")} } from "../lib.ts";\n${names.map((name) => `${name}();\n`).join("")}`);

    // A test for one export of the unused file, which the change leaves as it is: the names move.
    calls("first");
    expect(check("--write").status).toBe(0);
    expect(found()).toEqual([[exported("second"), shape], [exported("first"), wholeFile]]);
    git("commit", "-qam", "tested");

    // The names move both ways, and a new export the test calls stays refused.
    project.write("src/lib.ts", `${lib}export function fresh() {}\n`);
    calls("second", "fresh");
    const result = check("--write");
    expect(result.stderr).toContain(`New unused ${JSON.stringify(exported("fresh"))}`);
    expect(result.status).toBe(1);
    expect(found()).toEqual([[exported("first"), shape], [exported("second"), wholeFile]]);
  } finally {
    project.remove();
  }
}, 180_000);

// When a name stood on the base, one row each: what a record held there, the change, the answer of --write.
const wholeExample = ["files", file, "example.ts"];
test.each([
  ["the other record held the name", [], [entry], false, [entry]],
  ["a record held the file as a whole and the change leaves it", [wholeExample], [], true, [entry]],
  ["a record held the file as a whole and the change touches it", [wholeExample], [], false, []],
  ["no record held the name", [], [], true, []],
  ["there is no base", null, null, true, []],
])("--write where %s", (_, own, other, untouched, kept) => {
  const base = own && { ...list(...own), changes: [], canAdd: () => untouched };
  const result = check(list(), current, base, "--write", false, other && list(...other));
  expect(result.findings).toEqual(kept);
  expect(result.errors).toEqual(kept.length ? [] : expect.arrayContaining([`New unused ${JSON.stringify(entry)}. Remove it or use it.`]));
});

test("a stale entry for a whole file fails also where no record is edited", () => {
  const stale = ["files", file, "example.ts"];
  expect(check(list(stale), report(), null).errors).toEqual([`Strike stale entry ${JSON.stringify(stale)} with --write.`]);
  expect(check(list(stale), report(), null, "--write")).toEqual({ errors: [], findings: [] });
});
