import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { changesRecord, check, readBase, scan } from "../unused-code-ratchet.mjs";

const { reasons } = JSON.parse(readFileSync(
  new URL("../unused-code-ratchet.baseline.json", import.meta.url), "utf8",
));
const list = (...findings) => ({ reasons, findings });
const clean = { status: 0, stdout: '{"issues":[]}', stderr: "" };
const report = (...issues) => scan(() => ({ ...clean, stdout: JSON.stringify({ issues }) }));
const file = "src/example.ts";
const entry = ["exports", file, "example"];
const current = report({ file, exports: [{ name: "example" }] });

const unreached = (path) => ["unreachedModules", path, "no product code reaches it"];
const lantern = unreached("src/lib/artifacts/lantern.ts");

// One Knip run on a made-up tree with the repository's configuration, shared by the rows below.
let cards;
function scanCards() {
  if (cards) return cards;
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "knip-cards-"));
  const write = (path, ...lines) => {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), lines.join("\n"));
  };
  try {
    copyFileSync(join(root, "knip.json"), join(dir, "knip.json"));
    write("package.json", JSON.stringify({ name: "lantern", workspaces: ["packages/*"] }));
    write("packages/agents/package.json", JSON.stringify({ name: "@example-org/agents", exports: { "./horn": "./src/horn.ts" } }));
    write("packages/agents/src/horn.ts", "export const horn = 1;");
    write("packages/agents/src/index.ts", "export const lamp = 1;");
    write("packages/agents/src/ember.ts", "export const ember = 1;");
    write("packages/agents/src/__tests__/spark.ts", "export const spark = 1;");
    write("src/lib/artifacts/ash.ts", "export const ash = 1;");
    write("src/lib/artifacts/coal.test.ts", "export const coal = 1;");
    write("src/lib/lifecycle/lantern.ts", "export const lantern = 1;");
    write("src/lib/lifecycle/flame.ts", "export const flame = 1;");
    write("src/lib/soot.ts", "export const soot = 1;");
    write("src/lib/artifacts/moth.ts", "export const moth = 1;");
    write("src/lib/generated/__tests__/loaders.test.ts",
      'import { moth } from "../../artifacts/moth";', "moth;");
    write("src/lib/artifacts/vendor/parser.ts", "export const parser = 1;");
    write("src/lib/artifacts/schema.generated.ts", "export const schema = 1;");
    write("src/instrumentation.node.ts",
      'import { lantern } from "./lib/lifecycle/lantern";',
      'export async function register() { await import("./lib/lifecycle/flame"); return lantern; }');
    write("packages/agents/src/tests/glow.ts", "export const glow = 1;");
    write("src/lib/artifacts/card.mts", "export const card = 1;");
    // The configuration names this path as an entry, so the ordinary scan reaches what it imports.
    write("packages/agents/src/__tests__/ember.test.ts",
      'import { ember } from "../ember";',
      'import { glow } from "../tests/glow";',
      'import { spark } from "./spark";',
      'import { soot } from "../../../../src/lib/soot"; export const seen = [ember, glow, spark, soot];');
    const knip = join(root, "node_modules/knip");
    const { bin } = JSON.parse(readFileSync(join(knip, "package.json"), "utf8"));
    const findings = scan((args) => spawnSync(process.execPath,
      [join(knip, bin.knip ?? bin), "--directory", dir, ...args], { encoding: "utf8" }));
    cards = [...findings].map((key) => JSON.parse(key));
    return cards;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test.each([
  ["a module that only a test imports", "packages/agents/src/ember.ts", true],
  ["a module that nothing imports", "src/lib/artifacts/ash.ts", true],
  ["a module that its package names in exports", "packages/agents/src/horn.ts", false],
  ["a module that only a test in an entry folder imports", "src/lib/artifacts/moth.ts", true],
  ["a module in a vendor folder", "src/lib/artifacts/vendor/parser.ts", false],
  ["a generated module", "src/lib/artifacts/schema.generated.ts", false],
  ["a .mts module that nothing imports", "src/lib/artifacts/card.mts", true],
  ["a module in a folder named tests", "packages/agents/src/tests/glow.ts", false],
  ["a module that product code imports", "src/lib/lifecycle/lantern.ts", false],
  ["a module that product code imports dynamically", "src/lib/lifecycle/flame.ts", false],
  ["a module in a test folder", "packages/agents/src/__tests__/spark.ts", false],
  ["a test file", "src/lib/artifacts/coal.test.ts", false],
  ["a module outside the card folders", "src/lib/soot.ts", false],
])("production reach: %s", (_, path, reported) => {
  expect(scanCards().filter(([kind, name]) => kind === "unreachedModules" && name === path))
    .toEqual(reported ? [unreached(path)] : []);
});

test("the ordinary scan reaches the module that only a test imports", () => {
  expect(scanCards().filter(([kind, name]) => kind === "files" && name === "packages/agents/src/ember.ts")).toEqual([]);
});

test("a base without the reason for unreached modules still guards against growth", () => {
  const base = { reasons: { ...reasons }, findings: [] };
  delete base.reasons.unreachedModules;
  expect(check(list(lantern), new Set([JSON.stringify(lantern)]), base).errors)
    .toEqual([expect.stringContaining("Baseline grew")]);
  expect(() => check({ ...base, findings: [lantern] }, report(), null)).toThrow(/reason/);
});

test("an empty list of unreached modules on the base stays closed under a configuration change", () => {
  const findings = new Set([JSON.stringify(lantern)]);
  const base = compare(reconfigure);
  expect(check(list(lantern), findings, base).errors).toEqual([expect.stringContaining("Baseline grew")]);
  expect(check(list(), findings, base, "--init").errors).toEqual([expect.stringContaining("Baseline grew")]);
});

test("a configuration change admits the first list on a base without the reason", () => {
  const without = { ...reasons };
  delete without.unreachedModules;
  const base = compare(reconfigure, inputs, [], { reasons: without, findings: [] });
  expect(check(list(lantern), new Set([JSON.stringify(lantern)]), base).errors).toEqual([]);
});

test("a list without the reason for unreached modules fails, also when it holds none", () => {
  const without = { ...reasons };
  delete without.unreachedModules;
  expect(() => check({ reasons: without, findings: [] }, report(), null)).toThrow("Missing reason for unreachedModules");
});

test("fails closed when the production scan fails", () => {
  expect(() => scan((args) => args.includes("--production") ? { ...clean, status: 1 } : clean))
    .toThrow("Knip failed");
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

function compare(edits = {}, original = inputs, commands = [], recorded = list()) {
  const files = {
    ...original,
    [record]: JSON.stringify(recorded),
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
