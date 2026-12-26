import { globSync, readFileSync } from "node:fs";
import { matchesGlob } from "node:path";
import ts from "typescript";
import { expect, test } from "vitest";
import { parse } from "yaml";
import { check, readBase, scan } from "../unused-code-ratchet.mjs";

const { reasons } = JSON.parse(readFileSync(
  new URL("../unused-code-ratchet.baseline.json", import.meta.url), "utf8",
));
const list = (...findings) => ({ reasons, findings });
const clean = { status: 0, stdout: '{"issues":[]}', stderr: "" };
const report = (...issues) => scan(() => ({ ...clean, stdout: JSON.stringify({ issues }) }));
const file = "src/example.ts";
const entry = ["exports", file, "example"];
const current = report({ file, exports: [{ name: "example" }] });

function readRepoFile(path) {
  return readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
}

test("the unused code ratchet compares against the commit fixed by each event", () => {
  const workflow = parse(readRepoFile(".github/workflows/gates.yml"));
  const steps = workflow.jobs["gates-pnpm"].steps.filter(({ run }) => run?.includes("unused-code-ratchet.mjs"));
  expect(steps).toHaveLength(1);
  const [step] = steps;
  expect(step.run.trim()).toBe("pnpm exec next typegen\nnode scripts/audit/unused-code-ratchet.mjs");
  expect(step.if).toBeUndefined();
  expect(step["continue-on-error"]).toBeUndefined();
  const base = step.env.UNUSED_CODE_RATCHET_BASE;
  expect(base).not.toContain("steps.border-base");
  expect(base).toBe(
    "${{ github.event_name == 'merge_group' && github.event.merge_group.base_sha || " +
    "github.event_name == 'pull_request' && github.event.pull_request.base.sha || " +
    "github.event_name == 'push' && github.event.before || 'origin/main' }}",
  );
});

const knip = JSON.parse(readRepoFile("knip.json"));
const agentEntries = knip.workspaces["packages/agents"].entry;

test("agents entries cover every Vitest config's includes and local setup files", () => {
  const configs = globSync("vitest*.config.*", { cwd: new URL("../../../packages/agents/", import.meta.url) });
  expect(configs.length).toBeGreaterThan(0);
  for (const config of configs) {
    const source = ts.createSourceFile(config, readRepoFile(`packages/agents/${config}`), ts.ScriptTarget.Latest);
    const properties = [];
    function visit(node) {
      if (ts.isPropertyAssignment(node) && ["include", "setupFiles", "globalSetup"].includes(node.name.text)) {
        properties.push(node);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
    expect(properties.map(({ name }) => name.text), config).toContain("include");
    for (const { name, initializer } of properties) {
      const items = ts.isArrayLiteralExpression(initializer) ? initializer.elements : [initializer];
      for (const item of items) {
        expect(ts.isStringLiteralLike(item), config).toBe(true);
        if (name.text !== "include" && item.text.startsWith("../")) continue;
        expect(agentEntries, config).toContain(item.text.replace(/^\.\//, ""));
      }
    }
  }
});

test("Knip ignores remain outside the report even when a file or dependency is unused", () => {
  expect(knip.ignore.some((pattern) => matchesGlob("src/components/ui/unused.ts", pattern))).toBe(true);
  expect(knip.ignoreDependencies).toContain("katex");
  expect(knip.ignoreWorkspaces).toContain("extensions/**");
  expect(knip.ignoreBinaries).toContain("python3");
  expect(knip.ignoreExportsUsedInFile).toBe(true);
  const base = compare({ "knip.json": JSON.stringify({ ignore: [file] }) });
  expect(check(list(), current, base).errors).toContainEqual(expect.stringContaining("New unused"));
  expect(check(list(), report(), base).errors).toEqual([]);
});

test("agents mock entries are exactly the Vitest alias targets", () => {
  const config = readRepoFile("packages/agents/vitest.config.ts");
  const targets = config.matchAll(/path\.join\(\s*__dirname,\s*["'](src\/__tests__\/__mocks__\/[^"']+)["']/g);
  const mocks = new Set(Array.from(targets, (match) => match[1]));
  expect(mocks.size).toBeGreaterThan(0);
  expect(agentEntries.filter((pattern) => pattern.includes("__mocks__")).sort())
    .toEqual([...mocks].sort());
});

test("an unreferenced agents mock is eligible for unused file detection", () => {
  const abandoned = "src/__tests__/__mocks__/abandoned-mock.ts";
  expect(agentEntries.filter((pattern) => matchesGlob(abandoned, pattern))).toEqual([]);
});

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

test("refuses stale entries and offers only the shrinking command", () => {
  const { errors } = check(list(entry), report(), null);
  expect(errors.join("\n")).toContain("Strike stale entry");
  expect(errors).toContain("Run node scripts/audit/unused-code-ratchet.mjs --write");
  expect(errors.join("\n")).not.toContain("--init");
  expect(check(list(entry), report(), null, "--write")).toEqual({ errors: [], findings: [] });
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

const inputs = {
  "package.json": '{"devDependencies":{"knip":"6.17.1"}}',
  "pnpm-lock.yaml": "importers:\n  .:\n    devDependencies:\n      knip:\n        version: 6.17.1\n",
  "knip.json": "{}",
};

function compare(edits = {}, original = inputs, commands = []) {
  const files = {
    ...original,
    "scripts/audit/unused-code-ratchet.baseline.json": JSON.stringify(list()),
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
  expect(check(list(entry), report(), base).errors.join("\n")).toContain("Strike stale entry");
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
])("an upgrade only excuses %s already declared in the same manifest", (kind, section) => {
  const manifest = "packages/example/package.json";
  const declaration = JSON.stringify({ [section]: { example: "1" } });
  const edits = { ...upgrade, [manifest]: declaration };
  const doc = list([kind, manifest, "example"]);
  const findings = report({ file: manifest, [kind]: [{ name: "example" }] });
  for (const original of [inputs, { ...inputs, [manifest]: "{}", "package.json": declaration }]) {
    expect(check(doc, findings, compare(edits, original)).errors)
      .toEqual([expect.stringMatching(/example.*Remove it or use it/)]);
  }
  const base = compare(edits, { ...inputs, [manifest]: declaration.replace("1", "0") });
  expect(check(doc, findings, base).errors).toEqual([]);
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
