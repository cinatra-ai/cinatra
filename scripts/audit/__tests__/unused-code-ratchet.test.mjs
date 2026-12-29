import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { changesRecord, check, readBase, scan, testOnly } from "../unused-code-ratchet.mjs";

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
  const other = ["types", file, "example"];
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

test("the second record holds exports and types, no file, no dependency and no member", () => {
  const findings = report(
    { file, dependencies: [{ name: "example" }], devDependencies: [{ name: "other" }], types: [{ name: "Shape" }] },
    { file, enumMembers: [{ namespace: "Colour", name: "red" }], namespaceMembers: [{ namespace: "Space", name: "inner" }] },
    { file: "src/other.ts", files: [{ name: "src/other.ts" }] },
  );
  expect([...testOnly(findings, none)]).toEqual([JSON.stringify(["types", file, "Shape"])]);
});

test("a pull request that edits the second record is asked for that record", () => {
  const commands = [];
  expect(changesRecord("pull_request", (args) => (commands.push(args), testOnlyRecord), testOnlyRecord)).toBe(true);
  expect(commands).toEqual([["diff", "--name-only", "HEAD^1", "--", testOnlyRecord]]);
});

test("the second record is read at the base by its own name", () => {
  const lock = "importers:\n  .:\n    devDependencies:\n      knip:\n        version: 6.17.1\n";
  const records = {
    [testOnlyRecord]: { files: ["second"] },
    "scripts/audit/unused-code-ratchet.baseline.json": { files: ["first"] },
  };
  const text = (name) => (name === "pnpm-lock.yaml" ? lock : JSON.stringify(records[name] ?? {}));
  const git = (args) => {
    if (args[0] === "rev-parse") return "abc\n";
    if (args[0] === "ls-tree") return `${args.at(-1)}\n`;
    if (args[0] === "show") return text(args[1].slice("abc:".length));
    return "";
  };
  expect(readBase("base", git, text, testOnlyRecord)).toMatchObject({ files: ["second"] });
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

// What knip.json reads and leaves out, as it stands, so that no change of it goes unnoticed. Nothing compares these
// entries with what is really started or declared: whoever adds a start edits knip.json and this list.
test("knip.json holds exactly these entries, file patterns and exceptions", () => {
  const config = JSON.parse(readFileSync(new URL("../../../knip.json", import.meta.url), "utf8"));
  // These three hide no file, no export and no type.
  for (const key of ["$schema", "ignoreBinaries", "ignoreDependencies"]) delete config[key];
  const withoutTests = ["!**/__tests__/**!", "!**/*.{test,spec}.*!", "!**/tests/**!", "!**/test-support/**!", "!**/vitest*.config.*!"];
  const project = ["**/*.{js,mjs,cjs,jsx,ts,tsx,mts,cts}!", ...withoutTests];
  expect(config).toEqual({
    ignoreWorkspaces: ["extensions/**"],
    workspaces: {
      ".": {
        entry: [
          "src/instrumentation.node.ts!",
          "src/proxy.ts!",
          "src/app/plugins-registry.tsx!",
          "src/app/plugins-routes.tsx!",
          "src/app/field-renderer-init.tsx!",
          "src/lib/generated/**/*.{ts,tsx}!",
          "src/lib/__tests__/support/connector-behaviour/assistants.ts",
          "src/lib/__tests__/support/connector-behaviour/cache.ts",
          "src/lib/__tests__/support/connector-behaviour/child.ts",
          "src/lib/__tests__/support/connector-behaviour/headers.ts",
          "scripts/**/*.{ts,mjs,mts,js}!",
          ...withoutTests,
        ],
        project: ["src/**/*.{ts,tsx}!", "scripts/**/*.{ts,mjs,mts,js}!", ...withoutTests],
      },
      "packages/*": {
        entry: [],
        project,
      },
      "packages/extensions/check": {
        entry: [],
        project,
      },
      "packages/agents": {
        vitest: false,
        entry: [
          "vitest.config.ts",
          "src/**/__tests__/**/*.test.{ts,tsx}",
          "src/**/*.integration.test.ts",
          "src/__tests__/__mocks__/auth.ts",
          "src/__tests__/__mocks__/extension-protection-host.ts",
          "src/__tests__/__mocks__/mcp-instructions.ts",
          "src/__tests__/__mocks__/mcp-server.ts",
          "src/__tests__/__mocks__/modelcontextprotocol-server.ts",
          "src/__tests__/__mocks__/primitive-handlers.ts",
          "src/__tests__/__mocks__/server-only.ts",
          "src/__tests__/__mocks__/toast.ts",
          "src/__tests__/__mocks__/verdaccio-config.ts",
        ],
        project,
      },
      "packages/agent-ui-protocol": {
        entry: [],
        project,
      },
      "packages/execution-plane": {
        entry: [
          "src/__tests__/e2e/support/kill-broker-harness.ts",
          "src/service/__tests__/audit-spool-kill-child.ts",
          "src/service/broker-entry.ts!",
          "src/service/worker-entry.ts!",
          "runtime/egress-gateway.cjs!",
        ],
        project,
      },
      "packages/cli": {
        entry: ["bin/cinatra.mjs!"],
        project,
      },
      "packages/google-oauth-connection": {
        entry: [],
        project,
      },
      "packages/design": {
        entry: ["scripts/generate-brand-colors.mjs!"],
        project,
      },
    },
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

// `main` itself, run on a made-up project.
const lib = "export function first() {}\nexport function second() {}\nexport type Shape = string;\n";
const exported = (name) => ["exports", "src/lib.ts", name];
const shape = ["types", "src/lib.ts", "Shape"];
const wholeFile = ["files", "src/lib.ts", "lib.ts"];
const threeWays = "Remove it, use it in production code, or tag it @internal if it exists only for tests.";

function madeUpProject(files) {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const config = JSON.parse(readFileSync(join(root, "knip.json"), "utf8"));
  const dir = mkdtempSync(join(tmpdir(), "unused-code-ratchet-"));
  const write = (name, text) => {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  };
  write("package.json", '{"name":"example","type":"module"}');
  write("pnpm-lock.yaml", inputs["pnpm-lock.yaml"]);
  write("knip.json", JSON.stringify({ entry: ["src/main.ts!", "src/__tests__/lib.test.ts"], project: config.workspaces["."].project }));
  write(record, JSON.stringify(list()));
  write(testOnlyRecord, JSON.stringify(list()));
  // `main` starts knip as `pnpm exec knip`; here that is the knip of this repository.
  write("bin/pnpm", `#!/bin/sh\nshift 2\nexec "${join(root, "node_modules/.bin/knip")}" "$@"\n`);
  chmodSync(join(dir, "bin/pnpm"), 0o755);
  for (const [name, text] of Object.entries(files)) write(name, text);
  const env = { ...process.env, PATH: `${join(dir, "bin")}${delimiter}${process.env.PATH}` };
  delete env.UNUSED_CODE_RATCHET_BASE;
  delete env.GITHUB_EVENT_NAME;
  const main = (...mode) => spawnSync(
    process.execPath, [join(root, "scripts/audit/unused-code-ratchet.mjs"), ...mode], { cwd: dir, env, encoding: "utf8" },
  );
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: dir });
  return {
    env, git, write, main,
    found: () => [record, testOnlyRecord].map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")).findings),
    // Records what is there and makes it the base of the runs that follow.
    asBase() {
      expect(main("--init").status).toBe(0);
      git("init", "-q");
      git("add", "-A");
      git("commit", "-qm", "base");
      env.UNUSED_CODE_RATCHET_BASE = "HEAD";
    },
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
}

const calls = (...names) => `import { ${names.join(", ")} } from "../lib.ts";\n${names.map((name) => `${name}();\n`).join("")}`;
const production = 'import { first } from "./lib.ts";\nfirst();\n';

// Each row is another way in which the test reaches `second`: what it imports, and a file between it and the declaration.
test.each([
  ["a plain import", 'import { second } from "../lib.ts";\nsecond();\n'],
  ["an import under another name", 'import { second as other } from "../lib.ts";\nother();\n'],
  ["the whole module", 'import * as lib from "../lib.ts";\nlib.second();\n'],
  ["the whole module under another name", 'import * as module from "../lib.ts";\nmodule.second();\n'],
  ["a re-export", 'import { second } from "../barrel.ts";\nsecond();\n', 'export { second } from "./lib.ts";\n'],
  ["a re-export under another name", 'import * as barrel from "../barrel.ts";\nbarrel.two();\n', 'export { second as two } from "./lib.ts";\n'],
  ["a re-export of everything", 'import * as barrel from "../barrel.ts";\nbarrel.second();\n', 'export * from "./lib.ts";\n'],
  ["a re-export of everything that production uses too", 'import * as barrel from "../barrel.ts";\nbarrel.second();\n', 'export * from "./lib.ts";\n', "./barrel.ts"],
  ["a re-export of the module under a name", 'import * as barrel from "../barrel.ts";\nbarrel.inner.second();\n', 'export * as inner from "./lib.ts";\n'],
])("a declaration is one entry with the same name when a test reaches the file through %s", (_, test, barrel, used = "./lib.ts") => {
  const project = madeUpProject({
    "src/lib.ts": `${lib}export function third() {}\n`, "src/main.ts": production.replace("./lib.ts", used), "src/__tests__/lib.test.ts": test,
    ...(barrel && { "src/barrel.ts": barrel }),
  });
  try {
    expect(project.main("--init").status).toBe(0);
    expect(project.found()).toEqual([[exported("third"), shape], [exported("second")]]);
  } finally {
    project.remove();
  }
}, 120_000);

test("a new export that only the test calls is refused, also by --write, and the ways out are named", () => {
  const project = madeUpProject({ "src/lib.ts": lib, "src/main.ts": production, "src/__tests__/lib.test.ts": calls("first", "second") });
  try {
    project.asBase();
    expect(project.found()).toEqual([[shape], [exported("second")]]);
    expect(project.main()).toMatchObject({ status: 0, stderr: "" });
    project.write("src/lib.ts", `${lib}export function fresh() {}\n`);
    project.write("src/__tests__/lib.test.ts", calls("first", "second", "fresh"));
    for (const mode of [[], ["--write"]]) {
      const result = project.main(...mode);
      expect(result.stderr).toContain(threeWays);
      expect(result.stderr).toContain(`New unused ${JSON.stringify(exported("fresh"))}`);
      expect(result.status).toBe(1);
    }
    expect(project.found()).toEqual([[shape], [exported("second")]]);
    // Each way out: used in production code, tagged, removed.
    project.write("src/main.ts", 'import { first, fresh } from "./lib.ts";\nfirst();\nfresh();\n');
    expect(project.main().status).toBe(0);
    project.write("src/main.ts", production);
    project.write("src/lib.ts", `${lib}/** @internal */\nexport function fresh() {}\n`);
    expect(project.main().status).toBe(0);
    project.write("src/lib.ts", lib);
    project.write("src/__tests__/lib.test.ts", calls("first", "second"));
    expect(project.main().status).toBe(0);
  } finally {
    project.remove();
  }
}, 180_000);

test("a name moves between the records with its test", () => {
  const project = madeUpProject({ "src/lib.ts": lib, "src/main.ts": production, "src/__tests__/lib.test.ts": calls("first") });
  try {
    project.asBase();
    expect(project.found()).toEqual([[exported("second"), shape], []]);
    // The export gets a test: refused until --write has moved the name.
    project.write("src/__tests__/lib.test.ts", calls("first", "second"));
    const result = project.main();
    expect(result.stderr).toContain("--write to move it.");
    expect(result.status).toBe(1);
    expect(project.main("--write").status).toBe(0);
    expect(project.found()).toEqual([[shape], [exported("second")]]);
    expect(project.main().status).toBe(0);
    // The test is taken away again, now that only the second record holds the name at the base.
    project.git("commit", "-qam", "moved");
    project.write("src/__tests__/lib.test.ts", calls("first"));
    const back = project.main();
    expect(back.stderr).toContain("--write to move it.");
    expect(back.status).toBe(1);
    expect(project.main("--write")).toMatchObject({ status: 0, stderr: "" });
    expect(project.found()).toEqual([[exported("second"), shape], []]);
  } finally {
    project.remove();
  }
}, 180_000);

test("a pull request that edits the second record strikes its stale entries", () => {
  const project = madeUpProject({ "src/lib.ts": lib, "src/main.ts": production, "src/__tests__/lib.test.ts": calls("first", "second") });
  try {
    project.asBase();
    const stale = JSON.stringify(exported("second"));
    project.env.GITHUB_EVENT_NAME = "pull_request";
    project.write("src/main.ts", 'import { first, second } from "./lib.ts";\nfirst();\nsecond();\n');
    project.git("commit", "-qam", "used");
    // The record is untouched: the stale entry is only printed.
    expect(project.main()).toMatchObject({ status: 0, stdout: expect.stringContaining(`[unused-code-ratchet test-only] Stale entry ${stale}.`) });
    project.write(testOnlyRecord, `${JSON.stringify(list(exported("second")))}\n`);
    project.git("commit", "-qam", "edited");
    const result = project.main();
    expect(result.stderr).toMatch(/^Strike stale entry /);
    expect(result.stderr).toContain(stale);
    expect(result.status).toBe(1);
    expect(project.main("--write").status).toBe(0);
    expect(project.found()).toEqual([[shape], []]);
  } finally {
    project.remove();
  }
}, 180_000);

// True findings about old code, and what a person reads.
test("when production starts to use one export of a file that only tests used, its other one fails", () => {
  const project = madeUpProject({ "src/lib.ts": lib, "src/main.ts": "export {};\n", "src/__tests__/lib.test.ts": calls("first", "second") });
  try {
    project.asBase();
    // The file as a whole is not recorded.
    expect(project.found()).toEqual([[shape], []]);
    project.write("src/main.ts", production);
    const result = project.main();
    expect(result.stderr).toContain(threeWays);
    expect(result.stderr).toContain("production just started to use another export of a file that only tests used");
    expect(result.stderr).toContain(`New unused ${JSON.stringify(exported("second"))}`);
    expect(result.stderr).not.toContain(JSON.stringify(exported("first")));
    expect(result.status).toBe(1);
  } finally {
    project.remove();
  }
}, 120_000);

test("a first test for a file that was unused as a whole fails in the first record for what the test leaves out", () => {
  const project = madeUpProject({ "src/lib.ts": lib, "src/main.ts": "export {};\n", "src/__tests__/lib.test.ts": "export {};\n" });
  try {
    project.asBase();
    expect(project.found()).toEqual([[wholeFile], []]);
    project.write("src/__tests__/lib.test.ts", calls("first"));
    const result = project.main();
    expect(result.stderr).toBe([exported("second"), shape].map((name) => `New unused ${JSON.stringify(name)}. Remove it or use it.\n`).join(""));
    expect(result.stdout).toContain("[unused-code-ratchet test-only] OK — 0 listed findings");
    expect(result.status).toBe(1);
  } finally {
    project.remove();
  }
}, 120_000);

test("a name that only the other record held on the base is no growth, any other name is", () => {
  expect(check(list(), current, list(), "--write", false, list(entry))).toEqual({ errors: [], findings: [entry] });
  expect(check(list(entry), current, list(), undefined, false, list(entry)).errors).toEqual([]);
  expect(check(list(entry), current, list(), undefined, false, list(["exports", file, "other"])).errors)
    .toEqual([expect.stringContaining("Baseline grew")]);
});
