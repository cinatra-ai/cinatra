import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import {
  changesRecord, check, declared, isLoadedByNext, passedOnApart, readBase, scan, testOnly,
} from "../unused-code-ratchet.mjs";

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
  expect([...testOnly(current, none)]).toEqual([JSON.stringify(entry)]);
});

test("the second record leaves out what the first run reports too", () => {
  expect([...testOnly(current, current)]).toEqual([]);
});

test("the second record holds files, exports and types, no dependency and no member", () => {
  const findings = report(
    { file, dependencies: [{ name: "example" }], devDependencies: [{ name: "other" }], types: [{ name: "Shape" }] },
    { file, enumMembers: [{ namespace: "Colour", name: "red" }], namespaceMembers: [{ namespace: "Space", name: "inner" }] },
    { file: "src/other.ts", files: [{ name: "src/other.ts" }] },
  );
  expect([...testOnly(findings, none)])
    .toEqual([["types", file, "Shape"], ["files", "src/other.ts", "other.ts"]].map((key) => JSON.stringify(key)));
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
  inSetupFile: "scripts/vitest.helper.setup.mjs",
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
  const withoutTests = ["!**/__tests__/**!", "!**/*.{test,spec}.*!", "!**/tests/**!", "!**/test-support/**!", "!**/vitest*{config,setup}.*!"];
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
          "src/lib/__tests__/support/connector-behaviour/observe-one.ts",
          "scripts/**/*.{ts,mjs,mts,js}!",
          // Started as a process of its own by the check service.
          "docker/extension-check/follow-imports.mjs!",
          // Started as a thread of its own by the check service.
          "docker/extension-check/hints-worker.mjs!",
          "docker/extension-check/known-bad.mjs!",
          "docker/extension-check/list-form.mjs!",
          ...withoutTests,
        ],
        project: ["src/**/*.{ts,tsx}!", "scripts/**/*.{ts,mjs,mts,js}!", ...withoutTests],
      },
      "packages/*": {
        includeEntryExports: true,
        entry: [],
        project,
      },
      // Extensions import these, and knip does not read extensions.
      "packages/mcp-client": {
        entry: [],
        project,
      },
      "packages/sdk-dashboard": {
        entry: [],
        project,
      },
      "packages/sdk-extensions": {
        entry: [],
        project,
      },
      "packages/sdk-ui": {
        entry: [],
        project,
      },
      "packages/extensions/check": {
        entry: ["test-packages/*/register.mjs!"],
        project,
      },
      "packages/agents": {
        includeEntryExports: true,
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
        includeEntryExports: true,
        entry: [],
        project,
      },
      "packages/execution-plane": {
        includeEntryExports: true,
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
        includeEntryExports: true,
        entry: ["bin/cinatra.mjs!"],
        project,
      },
      "packages/google-oauth-connection": {
        includeEntryExports: true,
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
    // A stock file has to keep all its parts (check-stock-components), also the ones that nothing uses yet.
    ignoreIssues: { "packages/sdk-ui/src/ui/card.tsx": ["exports"] },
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
    dir, env, git, write, main,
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
    const between = barrel && used === "./lib.ts" ? [["files", "src/barrel.ts", "barrel.ts"]] : [];
    expect(project.found()).toEqual([[exported("third"), shape], [exported("second"), ...between]]);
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
    // The file stands in the second record as a whole: Knip names none of its exports.
    expect(project.found()).toEqual([[shape], [wholeFile]]);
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

test("a first test for a file that was unused as a whole: what it leaves out fails, and the file is to be moved", () => {
  const project = madeUpProject({ "src/lib.ts": lib, "src/main.ts": "export {};\n", "src/__tests__/lib.test.ts": "export {};\n" });
  try {
    project.asBase();
    expect(project.found()).toEqual([[wholeFile], []]);
    project.write("src/__tests__/lib.test.ts", calls("first"));
    const result = project.main();
    expect(result.stderr).toContain([exported("second"), shape].map((name) => `New unused ${JSON.stringify(name)}. Remove it or use it.\n`).join(""));
    expect(result.stderr).toContain(`New unused ${JSON.stringify(wholeFile)}`);
    expect(result.stderr).toContain("--write to move it.");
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

// A file that only tests use stands in the second record as a whole.
const helper = "export function help() {}\nexport const other = 1;\n";
const uses = (path, ...names) => `${calls("first")}import { ${names.join(", ")} } from "${path}";\n${names.map((name) => `${name};\n`).join("")}`;
const whole = (path) => ["files", path, path.slice(path.lastIndexOf("/") + 1)];
const withHelper = () => madeUpProject({
  "src/lib.ts": lib, "src/main.ts": production, "src/helper.ts": helper,
  "src/__tests__/lib.test.ts": uses("../helper.ts", "help", "other"),
});

test("a new file that only tests use is refused, also by --write; a test folder or production use accepts it", () => {
  const project = madeUpProject({ "src/lib.ts": lib, "src/main.ts": production, "src/__tests__/lib.test.ts": calls("first") });
  try {
    project.asBase();
    project.write("src/helper.ts", helper);
    project.write("src/__tests__/lib.test.ts", uses("../helper.ts", "help", "other"));
    for (const mode of [[], ["--write"]]) {
      const result = project.main(...mode);
      expect(result.stderr).toContain(`New unused ${JSON.stringify(whole("src/helper.ts"))}`);
      expect(result.stderr).toContain("a helper of tests belongs in a __tests__, tests or test-support folder");
      expect(result.status).toBe(1);
    }
    expect(project.found()[1]).toEqual([]);
    // Used by production code; the export that only the test names stays one that only tests use.
    project.write("src/main.ts", `${production}import { help, other } from "./helper.ts";\nhelp();\nother;\n`);
    expect(project.main()).toMatchObject({ status: 0, stderr: "" });
    project.write("src/main.ts", production);
    for (const folder of ["__tests__", "tests", "test-support"]) {
      project.write(`src/${folder}/helper.ts`, helper);
      project.write("src/__tests__/lib.test.ts", uses(`../${folder}/helper.ts`, "help", "other"));
      rmSync(join(project.dir, "src/helper.ts"), { force: true });
      expect(project.main()).toMatchObject({ status: 0, stderr: "" });
      // Not left behind: a helper that no test imports is unused.
      rmSync(join(project.dir, "src", folder, "helper.ts"));
    }
  } finally {
    project.remove();
  }
}, 180_000);

test("a recorded file may rename or drop exports, it may not export one more", () => {
  const project = withHelper();
  try {
    project.asBase();
    expect(project.found()[1]).toEqual([whole("src/helper.ts")]);
    const change = (text, ...names) => {
      project.write("src/helper.ts", text);
      project.write("src/__tests__/lib.test.ts", uses("../helper.ts", ...names));
      return project.main();
    };
    // Renamed, and one dropped.
    expect(change(helper.replace("help(", "assist("), "assist", "other")).toMatchObject({ status: 0, stderr: "" });
    expect(change("export function help() {}\n", "help")).toMatchObject({ status: 0, stderr: "" });
    expect(change(`${helper}/** @internal */\nexport function reset() {}\n`, "help", "other", "reset"))
      .toMatchObject({ status: 0, stderr: "" });
    const result = change(`${helper}export function more() {}\n`, "help", "other", "more");
    expect(result.stderr).toContain(`New export ${JSON.stringify(["src/helper.ts", "more"])} in a file that only tests use.`);
    expect(result.stderr).not.toContain('"help"');
    expect(result.status).toBe(1);
  } finally {
    project.remove();
  }
}, 180_000);

test("a recorded file is renamed with its entry, or moves into a test folder", () => {
  const project = withHelper();
  const move = (from, to) => {
    mkdirSync(dirname(join(project.dir, to)), { recursive: true });
    renameSync(join(project.dir, from), join(project.dir, to));
    project.git("add", "-A");
  };
  try {
    project.asBase();
    // Into a test folder, with the record as it stands: the old entry is only stale.
    move("src/helper.ts", "src/test-support/helper.ts");
    project.write("src/__tests__/lib.test.ts", uses("../test-support/helper.ts", "help", "other"));
    expect(project.main()).toMatchObject({
      status: 0, stderr: "", stdout: expect.stringContaining(`Stale entry ${JSON.stringify(whole("src/helper.ts"))}.`),
    });
    move("src/test-support/helper.ts", "src/helper.ts");
    move("src/helper.ts", "src/assist.ts");
    project.write("src/__tests__/lib.test.ts", uses("../assist.ts", "help", "other"));
    const result = project.main();
    expect(result.stderr).toContain("--write to move it.");
    expect(result.status).toBe(1);
    expect(project.main("--write")).toMatchObject({ status: 0, stderr: "" });
    expect(project.found()[1]).toEqual([whole("src/assist.ts")]);
    expect(project.main()).toMatchObject({ status: 0, stderr: "" });
    // The new name is compared with the base's copy under the old one.
    project.write("src/assist.ts", `${helper}export function more() {}\n`);
    project.write("src/__tests__/lib.test.ts", uses("../assist.ts", "help", "other", "more"));
    expect(project.main().stderr).toContain(`New export ${JSON.stringify(["src/assist.ts", "more"])}`);
    // A file of the first record is renamed with its entries too.
    move("src/lib.ts", "src/core.ts");
    project.write("src/assist.ts", helper);
    project.write("src/main.ts", production.replace("./lib.ts", "./core.ts"));
    project.write("src/__tests__/lib.test.ts", uses("../assist.ts", "help", "other").replace("../lib.ts", "../core.ts"));
    expect(project.main("--write")).toMatchObject({ status: 0, stderr: "" });
    expect(project.found()[0]).toEqual(["second", "Shape"].map((name) => [name === "Shape" ? "types" : "exports", "src/core.ts", name]));
    move("src/assist.ts", "src/tests/assist.ts");
    project.write("src/__tests__/lib.test.ts", uses("../tests/assist.ts", "help", "other").replace("../lib.ts", "../core.ts"));
    expect(project.main("--write")).toMatchObject({ status: 0, stderr: "" });
    expect(project.found()[1]).toEqual([]);
  } finally {
    project.remove();
  }
}, 180_000);

// The extension says how a text parses, so the base's copy is read under the name it has there.
test.each([
  [".ts", ".tsx", "export const same = <T>(value: T) => value;", "export const same = <T,>(value: T) => value;"],
  [".tsx", ".ts", "export const same = () => <p>press ` to open</p>;", "export const same = () => \"press to open\";"],
])("a recorded %s file that becomes %s keeps the exports it had", (from, to, old, moved) => {
  const rest = "export function help() {}\nexport function other() {}\nexport function third() {}\nexport function fourth() {}\n";
  const names = ["same", "help", "other", "third", "fourth"];
  const project = madeUpProject({
    "src/lib.ts": lib, "src/main.ts": production, [`src/helper${from}`]: `${old}\n${rest}`,
    "src/__tests__/lib.test.ts": uses(`../helper${from}`, ...names),
  });
  try {
    project.asBase();
    expect(project.found()[1]).toEqual([whole(`src/helper${from}`)]);
    renameSync(join(project.dir, `src/helper${from}`), join(project.dir, `src/helper${to}`));
    project.write(`src/helper${to}`, `${moved}\n${rest}`);
    project.write("src/__tests__/lib.test.ts", uses(`../helper${to}`, ...names));
    project.git("add", "-A");
    expect(project.main("--write")).toMatchObject({ status: 0, stderr: "" });
    expect(project.found()[1]).toEqual([whole(`src/helper${to}`)]);
    expect(project.main()).toMatchObject({ status: 0, stderr: "" });
  } finally {
    project.remove();
  }
}, 180_000);

test("a first test for a file that was unused as a whole may not bring an export with it", () => {
  const dead = "export function old() {}\n";
  const project = madeUpProject({ "src/lib.ts": lib, "src/main.ts": production, "src/dead.ts": dead, "src/__tests__/lib.test.ts": calls("first") });
  try {
    project.asBase();
    expect(project.found()[0]).toContainEqual(whole("src/dead.ts"));
    project.write("src/dead.ts", `${dead}export function fresh() {}\n`);
    project.write("src/__tests__/lib.test.ts", uses("../dead.ts", "old", "fresh"));
    for (const mode of [["--write"], []]) {
      const result = project.main(...mode);
      expect(result.stderr).toContain(`New export ${JSON.stringify(["src/dead.ts", "fresh"])} in a file that only tests use.`);
      expect(result.status).toBe(1);
    }
    project.write("src/dead.ts", dead);
    project.write("src/__tests__/lib.test.ts", uses("../dead.ts", "old"));
    expect(project.main()).toMatchObject({ status: 0, stderr: "" });
  } finally {
    project.remove();
  }
}, 180_000);

test("the names a file exports are read in the plain forms", () => {
  const text = [
    "export const a = 1, b = 2;", "export let c = 3;", "export function d(): void;", "export function d() {}",
    "export class E {}", "export type F = string;", "export interface G {}", "export enum H {}",
    "const i = 1, j = 2;", "export { i, j as k };", 'export { l, m as n } from "./other";', "export type { o } from './other';",
    "export default function p() {}", "/** @internal */", "export const q = 1;", "/** @public */", "export const r = 1;",
    'export * from "./other";', 'export * as s from "./other";', "export namespace t { export const u = 1; }",
    "export const { v } = w;", "export declare const x: number;", "const unexported = 1;",
  ].join("\n");
  expect([...declared("src/example.ts", text)].sort())
    .toEqual(["E", "F", "G", "H", "a", "b", "c", "d", "default", "i", "k", "l", "n", "o", "x"]);
  expect([...declared("src/example.tsx", "const value = <div />;\nexport default value;")]).toEqual(["default"]);
});

// The tag is read at the declaration a name leads to, and of overloads at the signatures a caller can use.
test.each([
  ["a function exported later", "/** @internal */\nfunction helper() {}\nexport { helper };", []],
  ["a function exported under another name", "/** @internal */\nfunction helper() {}\nexport { helper as other };", []],
  ["a const that holds a function", "/** @internal */\nconst helper = () => {};\nexport { helper };", []],
  [
    "a class, a type, an interface and an enum",
    "/** @internal */\nclass A {}\n/** @internal */\ntype B = string;\n/** @public */\ninterface C {}\n/** @internal */\nenum D {}\nexport { A, B, C, D };",
    [],
  ],
  ["names taken apart", "/** @internal */\nconst { a, b: [c] } = d;\nexport { a, c };", []],
  ["a name that is the default export", "/** @internal */\nfunction helper() {}\nexport default helper;", []],
  ["a name exported as default", "/** @internal */\nfunction helper() {}\nexport { helper as default };", []],
  [
    "overloads whose signatures are all tagged",
    "/** @internal */\nexport function f(a: string): void;\n/** @internal */\nexport function f(a: number): void;\nexport function f(a) {}",
    [],
  ],
  ["such overloads exported later", "/** @internal */\nfunction f(a: string): void;\nfunction f(a) {}\nexport { f };", []],
  ["such overloads as the default export", "/** @internal */\nexport default function f(a: string): void;\nexport default function f(a) {}", []],
  ["a type and a value under one name, both tagged", "/** @internal */\nconst A = 1;\n/** @internal */\ntype A = number;\nexport { A };", []],
  [
    "overloads with one signature that has no tag",
    "/** @internal */\nexport function f(a: string): void;\nexport function f(a: number): void;\nexport function f(a) {}",
    ["f"],
  ],
  ["a type and a value under one name, one tagged", "/** @internal */\nexport const A = 1;\nexport type A = number;", ["A"]],
  ["a declaration without a tag, exported later", "function helper() {}\nexport { helper as other };\nexport default helper;", ["default", "other"]],
  ["a tag at the export of a name", "function helper() {}\nexport { /** @internal */ helper };", []],
  ["names that another file brings", "import { helper } from \"./other\";\nexport { helper };\nexport { help as assist } from \"./other\";", ["assist", "helper"]],
])("a tag holds for the name it leads to: %s", (_, text, names) => {
  expect([...declared("src/example.ts", text)].sort()).toEqual(names);
});

// A package of the workspace with an entry file that passes on what another file declares.
const { workspaces, ignoreExportsUsedInFile } = JSON.parse(readFileSync(new URL("../../../knip.json", import.meta.url), "utf8"));
function withPackage(folder, passedOn, entry = []) {
  const project = madeUpProject({
    "package.json": '{"name":"example","type":"module","workspaces":["packages/*"]}',
    "knip.json": JSON.stringify({
      ignoreExportsUsedInFile,
      workspaces: {
        ".": { entry: ["src/main.ts!", "src/proxy.ts!", "src/app/**/page.tsx!", "src/__tests__/lib.test.ts"], project: workspaces["."].project },
        "packages/*": workspaces["packages/*"],
        "packages/tools": { ...workspaces["packages/*"], entry },
        "packages/sdk-ui": workspaces["packages/sdk-ui"],
      },
    }),
    [`packages/${folder}/package.json`]: `{"name":"@cinatra-ai/${folder}","type":"module","main":"./src/index.ts","exports":{".":"./src/index.ts","./other":"./src/other.ts"}}`,
    [`packages/${folder}/src/index.ts`]: passedOn,
    [`packages/${folder}/src/lib.ts`]: lib,
    "src/main.ts": `import { first } from "@cinatra-ai/${folder}";\nfirst();\n`,
    "src/__tests__/lib.test.ts": "export {};\n",
  });
  mkdirSync(join(project.dir, "node_modules/@cinatra-ai"), { recursive: true });
  symlinkSync(join(project.dir, "packages", folder), join(project.dir, "node_modules/@cinatra-ai", folder));
  return project;
}

test.each([
  ["export *", 'export * from "./lib.ts";\n', "../../packages/tools/src/lib.ts"],
  ["export *", 'export * from "./lib.ts";\n', "../../packages/tools/src/index.ts"],
  ["export *", 'export * from "./lib.ts";\n', "@cinatra-ai/tools"],
  ["a name", 'export { first, second, fresh } from "./lib.ts";\n', "@cinatra-ai/tools"],
])("a new export that a package's entry file passes on with %s is refused when only a test uses it (%#)", (_, passedOn, from) => {
  const project = withPackage("tools", passedOn);
  try {
    project.asBase();
    const fresh = ["exports", "packages/tools/src/lib.ts", "fresh"];
    project.write("packages/tools/src/lib.ts", `${lib}export function fresh() {}\n`);
    project.write("src/__tests__/lib.test.ts", `import { fresh } from "${from}";\nfresh();\n`);
    const result = project.main();
    expect(result.stderr).toContain(`New unused ${JSON.stringify(fresh)}`);
    expect(result.stderr).toContain(threeWays.slice(0, -1));
    expect(result.status).toBe(1);
    // Production code that reaches it through the entry file makes it used.
    project.write("src/main.ts", 'import { first, fresh } from "@cinatra-ai/tools";\nfirst();\nfresh();\n');
    expect(project.main()).toMatchObject({ status: 0, stderr: "" });
  } finally {
    project.remove();
  }
}, 120_000);

test("an unused export passes in a test that is listed as an entry, not in a product entry or a helper of tests", () => {
  const project = withPackage("tools", 'export * from "./lib.ts";\n', [
    "src/start.ts!", "src/__tests__/started.ts", "src/**/*.integration.test.{ts,tsx}",
  ]);
  try {
    const files = ["start.ts", "__tests__/started.ts", "__tests__/a.integration.test.ts", "__tests__/helper.ts"];
    for (const file of files) project.write(`packages/tools/src/${file}`, "export function used() {}\n");
    project.write("src/__tests__/lib.test.ts", files.map((file, at) =>
      `import { used as used${at} } from "../../packages/tools/src/${file}";\nused${at}();\n`).join(""));
    project.write("src/main.ts", 'import { first } from "@cinatra-ai/tools";\nimport { used } from "../packages/tools/src/start.ts";\nfirst();\nused();\n');
    project.asBase();
    for (const file of files) project.write(`packages/tools/src/${file}`, "export function used() {}\nexport function fresh() {}\nexport type Fresh = 1;\n");
    const named = [...project.main().stderr.matchAll(/New unused (\[.*?\])\. /g)].map(([, key]) => JSON.parse(key).slice(1));
    expect(named.sort()).toEqual([
      ["packages/tools/src/__tests__/helper.ts", "Fresh"], ["packages/tools/src/__tests__/helper.ts", "fresh"],
      ["packages/tools/src/start.ts", "Fresh"], ["packages/tools/src/start.ts", "fresh"],
    ]);
  } finally {
    project.remove();
  }
}, 120_000);

test.each([
  ["src/app/page.tsx", true], ["src/app/a/[id]/route.ts", true], ["src/app/a/icon2.tsx", true], ["src/app/a/sitemap.ts", true],
  ["src/app/manifest.ts", true], ["src/app/global-error.tsx", true], ["src/proxy.ts", true], ["src/instrumentation.ts", true],
  ["src/app/a/manifest.ts", false], ["src/app/a/robots.ts", false], ["src/app/a/page-parts.tsx", false],
  ["src/app/_parts/page.tsx", false], ["src/app/proxy.ts", false], ["src/lib/page.tsx", false], ["src/instrumentation.node.ts", false],
  // As `join` writes a path on Windows.
  ["src\\app\\page.tsx", true], ["src\\proxy.ts", true], ["src\\app\\_parts\\page.tsx", false],
])("Next.js loads %s by its name: %s", (file, loaded) => {
  expect(isLoadedByNext(file)).toBe(loaded);
});

test("the types beside a JavaScript file are not named, an unused export of the file is", () => {
  const project = withPackage("tools", 'export * from "./lib.ts";\n');
  try {
    project.write("packages/tools/tsconfig.json", '{"include":["src"]}');
    project.write("packages/tools/src/plain.mjs", "export function plain() {}\n");
    project.write("packages/tools/src/plain.d.mts", "export declare function plain(): void;\n");
    project.write("src/main.ts", 'import { first } from "@cinatra-ai/tools";\nimport { plain } from "../packages/tools/src/plain.mjs";\nfirst();\nplain();\n');
    project.asBase();
    const names = ["shown", "fresh"];
    project.write("packages/tools/src/plain.mjs", ["plain", ...names].map((name) => `export function ${name}() {}\n`).join(""));
    project.write("packages/tools/src/plain.d.mts", ["plain", ...names].map((name) => `export declare function ${name}(): void;\n`).join(""));
    project.write("src/proxy.ts", 'export { shown as proxy } from "../packages/tools/src/plain.mjs";\n');
    const named = [...project.main().stderr.matchAll(/New unused (\["(?:exports|types)".*?\])\. /g)].map(([, key]) => JSON.parse(key));
    expect(named).toEqual([["exports", "packages/tools/src/plain.mjs", "fresh"]]);
  } finally {
    project.remove();
  }
}, 120_000);

// What the check does not read: `State` and `helper` have a use inside their own file. No other file imports one of
// them. The entry file imports `carried` before it exports it: knip names that in no run, so the form itself is refused.
test("a new export that only its own file uses is not named, the one beside it is", () => {
  const project = withPackage("tools", 'export * from "./lib.ts";\n');
  try {
    project.asBase();
    project.write("packages/tools/src/lib.ts",
      `${lib}export type State = string;\nexport function helper(): State { return ""; }\nexport function fresh() { helper(); }\n`);
    project.write("packages/tools/src/carried.ts", "export function carried() {}\n");
    project.write("packages/tools/src/index.ts",
      'import { carried } from "./carried.ts";\nexport * from "./lib.ts";\nexport { carried };\n');
    const result = project.main();
    expect(result.stderr).toContain(`New unused ${JSON.stringify(["exports", "packages/tools/src/lib.ts", "fresh"])}`);
    expect(result.stderr).not.toMatch(/"(State|helper)"|New unused [^\n]*"carried"/);
    expect(result.stderr).toContain(`New export ${JSON.stringify(["packages/tools/src/index.ts", "carried"])} apart from its import.`);
    expect(result.status).toBe(1);
  } finally {
    project.remove();
  }
}, 120_000);

// `other.ts` is another module of the package. It has a `Screen` of its own.
test.each([
  ["export *", 'export * from "./lib.ts";\n'],
  ["a name", 'export { first, second, Screen, Farther, Other } from "./lib.ts";\n'],
])("a page uses the export it passes on, not one of that name in another module, nor what a helper passes on (%s)", (_, passedOn) => {
  const project = withPackage("tools", 'export * from "./lib.ts";\n');
  try {
    project.write("packages/tools/src/other.ts", "export function kept() {}\n");
    project.write("src/main.ts", 'import { first } from "@cinatra-ai/tools";\nimport { kept } from "@cinatra-ai/tools/other";\nfirst();\nkept();\n');
    project.asBase();
    project.write("packages/tools/src/index.ts", passedOn);
    project.write("packages/tools/src/lib.ts", `${lib}export function Screen() {}\nexport function Farther() {}\nexport function Other() {}\n`);
    project.write("packages/tools/src/other.ts", "export function kept() {}\nexport function Screen() {}\n");
    project.write("src/app/tools/page.tsx", 'export { Screen as default } from "@cinatra-ai/tools";\n');
    // A second page passes on what a file of core passes on from the package.
    project.write("src/app/more/page.tsx", 'export { Mounted as default } from "../../mounts.ts";\n');
    project.write("src/mounts.ts", 'export { Farther as Mounted } from "@cinatra-ai/tools";\n');
    project.write("src/app/tools/helper.tsx", 'export { Other } from "@cinatra-ai/tools";\n');
    const result = project.main();
    const refused = (file, name) => `New unused ${JSON.stringify(["exports", `packages/tools/src/${file}`, name])}`;
    expect(result.stderr).toContain(refused("lib.ts", "Other"));
    expect(result.stderr).toContain(refused("other.ts", "Screen"));
    expect(result.stderr).not.toContain(refused("lib.ts", "Screen"));
    expect(result.stderr).not.toContain(refused("index.ts", "Screen"));
    expect(result.stderr).not.toContain('"Farther"');
    expect(result.status).toBe(1);
  } finally {
    project.remove();
  }
}, 120_000);

// A name that a file exports itself hides the one that `export *` would bring, however the file declares it.
test.each([
  ["by taking a value apart", "const made = { Screen() {} };\nexport const { Screen } = made;\n"],
  ["by taking a list apart", "const made = [() => {}];\nexport const [Screen] = made;\n"],
  ["with a tag", "/** @internal */\nexport function Screen() {}\n"],
  ["as the name of another module", 'export * as Screen from "./other-local.ts";\n'],
])("a page does not use the export of a package when the file on the way has that name of its own, declared %s", (_, own) => {
  const project = withPackage("tools", 'export * from "./lib.ts";\n');
  try {
    project.write("src/other-local.ts", "export const made = 1;\n");
    project.asBase();
    project.write("packages/tools/src/lib.ts", `${lib}export function Screen() {}\n`);
    project.write("src/mounts.ts", `export * from "@cinatra-ai/tools";\n${own}`);
    project.write("src/app/tools/page.tsx", 'export { Screen as default } from "../../mounts.ts";\n');
    const result = project.main();
    expect(result.stderr).toContain(`New unused ${JSON.stringify(["exports", "packages/tools/src/lib.ts", "Screen"])}`);
    expect(result.status).toBe(1);
  } finally {
    project.remove();
  }
}, 120_000);

// red-first-pin: an export of an SDK package that core does not use is accepted: an extension may import it
test("an export of an SDK package that core does not use is accepted: an extension may import it", () => {
  const project = withPackage("sdk-ui", 'export * from "./lib.ts";\n');
  try {
    project.asBase();
    project.write("packages/sdk-ui/src/lib.ts", `${lib}export function fresh() {}\n`);
    expect(project.main()).toMatchObject({ status: 0, stderr: "" });
  } finally {
    project.remove();
  }
}, 120_000);

// cinatra#7808: knip reports no name that an entry file imports and then exports in a statement of its own.
test.each([
  ["a name", 'import { a } from "./x.ts";\nexport { a };\n', ["a"]],
  ["a name under another one, at either end", 'import { a as b } from "./x.ts";\nexport { b as c };\n', ["c"]],
  ["a default import", 'import a from "./x.ts";\nexport { a };\n', ["a"]],
  ["a whole module", 'import * as all from "./x.ts";\nexport { all };\n', ["all"]],
  ["a type", 'import type { T } from "./x.ts";\nexport type { T };\n', ["T"]],
  ["an export above its import", 'export { a as default };\nimport { a } from "./x.ts";\n', ["default"]],
  ["one statement with from", 'export { a } from "./x.ts";\nexport * as all from "./y.ts";\n', []],
  ["a name the file declares itself", 'import { a } from "./x.ts";\nconst b = a;\nexport { b };\n', []],
  ["an import that nothing exports", 'import "./x.ts";\nimport { a } from "./y.ts";\na();\n', []],
])("an export apart from its import is read: %s", (_, text, names) => {
  expect([...passedOnApart("src/example.ts", text)]).toEqual(names);
});

const onBase = 'export { first } from "./lib.ts";\nimport { second } from "./lib.ts";\nexport { second };\n';
const addedApart = 'import { fresh } from "./lib.ts";\nexport { fresh };\n';
const productionUses = 'import { first, fresh } from "@cinatra-ai/tools";\nfirst();\nfresh();\n';

test("a core entry file may not export an imported name apart from its import, unless it did on the base", () => {
  const project = withPackage("tools", onBase);
  const [index, other] = ["packages/tools/src/index.ts", "packages/tools/src/other.ts"];
  const refused = (file, name) => `New export ${JSON.stringify([file, name])} apart from its import.`;
  try {
    project.asBase();
    expect(project.main()).toMatchObject({ status: 0, stderr: "" });
    project.write("packages/tools/src/lib.ts", `${lib}export function fresh() {}\n`);
    project.write("src/main.ts", productionUses);
    // Refused though production uses it: with no from, the check could not tell.
    project.write(index, `${onBase}${addedApart}`);
    const added = project.main();
    expect(added.stderr).toContain(refused(index, "fresh"));
    expect(added.stderr).not.toContain('"second"');
    expect(added.status).toBe(1);
    project.write(index, `${onBase}export { fresh } from "./lib.ts";\n`);
    expect(project.main()).toMatchObject({ status: 0, stderr: "" });
    // Each file that package.json names is an entry, a new one too: here production reaches the name by its sub-path.
    project.write(other, 'import { first as one } from "./lib.ts";\nexport { one };\n');
    project.write("src/main.ts", `${productionUses}import { one } from "@cinatra-ai/tools/other";\none();\n`);
    const subPath = project.main();
    expect(subPath.stderr).toContain(refused(other, "one"));
    expect(subPath.status).toBe(1);
    project.write("src/main.ts", productionUses);
    // A file that is no entry is read by knip as before.
    project.write(other, "export {};\n");
    project.write("packages/tools/src/more.ts", "export const more = 1;\n");
    project.write("packages/tools/src/lib.ts", `${lib}export function fresh() {}\nimport { more } from "./more.ts";\nexport { more };\n`);
    project.write(index, `${onBase}export { fresh, more } from "./lib.ts";\n`);
    project.write("src/main.ts", `${productionUses}import { more } from "@cinatra-ai/tools";\nconsole.log(more);\n`);
    expect(project.main()).toMatchObject({ status: 0, stderr: "" });
  } finally {
    project.remove();
  }
}, 240_000);

// knip.json may take files out of a list of entries with a pattern that starts with `!`; the list is read as a whole.
test("a file that a later entry pattern takes out again is no entry", () => {
  const project = withPackage("tools", 'export { first } from "./lib.ts";\n', ["src/**/*.ts!", "!src/internal/**!"]);
  const apart = 'import { second } from "../lib.ts";\nexport { second };\n';
  try {
    project.write("packages/tools/src/internal/inner.ts", "export {};\n");
    project.write("src/main.ts",
      'import { first } from "@cinatra-ai/tools";\nimport "../packages/tools/src/internal/inner.ts";\nfirst();\n');
    project.asBase();
    project.write("packages/tools/src/internal/inner.ts", apart);
    project.write("src/main.ts",
      'import { first } from "@cinatra-ai/tools";\nimport { second } from "../packages/tools/src/internal/inner.ts";\nfirst();\nsecond();\n');
    expect(project.main()).toMatchObject({ status: 0, stderr: "" });
    // A file that the first pattern adds and no later one takes out is an entry.
    project.write("packages/tools/src/listed.ts", 'import { second } from "./lib.ts";\nexport { second };\n');
    expect(project.main().stderr).toContain(
      `New export ${JSON.stringify(["packages/tools/src/listed.ts", "second"])} apart from its import.`,
    );
  } finally {
    project.remove();
  }
}, 120_000);

// Extensions import these packages and are not read, so their entry files stay outside.
test("an entry file of a package outside core may export an imported name apart from its import", () => {
  const project = withPackage("sdk-ui", 'export { first } from "./lib.ts";\n');
  try {
    project.asBase();
    project.write("packages/sdk-ui/src/index.ts", `export { first } from "./lib.ts";\nimport { second } from "./lib.ts";\nexport { second };\n`);
    expect(project.main()).toMatchObject({ status: 0, stderr: "" });
  } finally {
    project.remove();
  }
}, 120_000);
