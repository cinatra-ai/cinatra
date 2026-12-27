import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { changesRecord, check, exportedNames, readBase, sameStage, scan, testOnly, withFileExports } from "../unused-code-ratchet.mjs";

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
  expect([...testOnly(current, none, list())]).toEqual([JSON.stringify(entry)]);
});

test.each([
  ["the first run reports too", current, list()],
  ["the first record lists", none, list(entry)],
])("the second record leaves out what %s", (_, all, doc) => {
  expect([...testOnly(current, all, doc)]).toEqual([]);
});

test("the second run reads no dependency kind", () => {
  const findings = report({ file, dependencies: [{ name: "example" }], devDependencies: [{ name: "other" }] });
  expect([...testOnly(findings, none, list())]).toEqual([]);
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

test("the second record is read at the base and watched in a pull request by its own name", () => {
  const commands = [];
  const git = (args) => {
    commands.push(args);
    if (args[0] === "rev-parse") return "abc\n";
    return args[0] === "diff" ? `${testOnlyRecord}\n` : "";
  };
  expect(readBase("base", git, undefined, testOnlyRecord)).toBeNull();
  expect(changesRecord("pull_request", git, testOnlyRecord)).toBe(true);
  expect(commands.filter((args) => args.includes(testOnlyRecord))).toHaveLength(2);
});

test("knip itself tells apart what only tests use, with the patterns of knip.json", () => {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const config = JSON.parse(readFileSync(join(root, "knip.json"), "utf8"));
  const dir = mkdtempSync(join(tmpdir(), "unused-code-ratchet-"));
  const files = {
    "package.json": '{"name":"example","type":"module"}',
    "knip.json": JSON.stringify({ entry: ["src/main.ts!", "src/__tests__/lib.test.ts"], project: config.workspaces["."].project }),
    "src/main.ts": 'import { used } from "./lib.ts";\nused();\n',
    "src/lib.ts": "export function used() {}\nexport function lonely() {}\n/** @internal */\nexport function reset() {}\n",
    "src/__tests__/lib.test.ts": 'import { lonely, reset, used } from "../lib.ts";\nused(); lonely(); reset();\n',
  };
  try {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), text);
    }
    const run = (...extra) => scan(() => spawnSync(
      join(root, "node_modules/.bin/knip"), [...extra, "--no-exit-code", "--reporter", "json"], { cwd: dir, encoding: "utf8" },
    ));
    expect([...run()].filter((key) => key.includes("lonely"))).toEqual([]);
    expect([...testOnly(run("--production"), run(), list())]).toEqual([JSON.stringify(["exports", "src/lib.ts", "lonely"])]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test("the exports of a file are read by name, without what is tagged @internal", () => {
  const text = [
    "export function a() {}",
    "export const { b, c: [d] } = value, e = 1;",
    "export class F {}",
    "export type G = string;",
    "export interface H {}",
    "export enum I {\n  one,\n  /** @internal */\n  two,\n}",
    "export default function () {}",
    'export { j, k as l } from "./other";',
    'export * as m from "./other";',
    'export * from "./other";',
    "/** @internal */",
    "export function reset() {}",
    "function local() {}",
  ].join("\n");
  expect(exportedNames(file, text).map(([kind, name]) => `${kind} ${name}`)).toEqual([
    "exports a", "exports b", "exports d", "exports e", "exports F", "exports G", "exports H", "exports I",
    "enumMembers I.one", "exports default", "exports j", "exports l", "exports m",
  ]);
});

const oldModule = "export function first() {}\nexport function second() {}\nexport type Shape = string;\n";
const testOfBoth = 'import { first, second, type Shape } from "../lib.ts";\nconst s: Shape = ""; first(); second();\n';

test.each([
  ["nothing changes", {}, [], []],
  [
    "a new function of that file that only a test calls is refused",
    {
      "src/lib.ts": `${oldModule}export function fresh() {}\n`,
      "src/__tests__/lib.test.ts": `${testOfBoth}import { fresh } from "../lib.ts";\nfresh();\n`,
    },
    [["exports", "src/lib.ts", "fresh"]],
    [],
  ],
  [
    "production starts to use one function of that file, and its old ones stay listed",
    { "src/main.ts": 'import { first } from "./lib.ts";\nfirst();\n' },
    [],
    [["exports", "src/lib.ts", "first"], ["files", "src/lib.ts", "lib.ts"]],
  ],
])("a file recorded as a whole: %s", (_, edits, refused, struck) => {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const config = JSON.parse(readFileSync(join(root, "knip.json"), "utf8"));
  const dir = mkdtempSync(join(tmpdir(), "unused-code-ratchet-"));
  const write = (files) => {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), text);
    }
  };
  const run = (...extra) => scan(() => spawnSync(
    join(root, "node_modules/.bin/knip"), [...extra, "--no-exit-code", "--reporter", "json"], { cwd: dir, encoding: "utf8" },
  ));
  const second = () => testOnly(withFileExports(run("--production"), (name) => readFileSync(join(dir, name), "utf8")), run(), list());
  try {
    write({
      "package.json": '{"name":"example","type":"module"}',
      "knip.json": JSON.stringify({ entry: ["src/main.ts!", "src/__tests__/lib.test.ts"], project: config.workspaces["."].project }),
      "src/main.ts": "export {};\n",
      "src/lib.ts": oldModule,
      "src/__tests__/lib.test.ts": testOfBoth,
    });
    const record = list(...[...second()].map((key) => JSON.parse(key)));
    write(edits);
    const current = second();
    const key = (parts) => JSON.stringify(parts);
    expect(check(record, current, null).errors).toEqual(refused.map((parts) => expect.stringContaining(`New unused ${key(parts)}`)));
    const gone = new Set(record.findings.map(key)).difference(current);
    expect([...gone].sort()).toEqual(struck.map(key).sort());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);
