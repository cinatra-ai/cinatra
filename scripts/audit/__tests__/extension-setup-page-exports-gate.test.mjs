// extension-setup-page-exports-gate tests (cinatra#4532, rule 12).
//
// The gate module is imported inside each test, so a checkout without it fails
// every case by an assertion rather than failing to load. The fixture packs
// live under a temporary directory, in an `example-org` scope folder; each is
// a git repository of its own, and the locks pin each to a commit, as the CI
// clone makes them. The drift block holds the gate's copy of the subpaths
// against EXTENSION_PACKAGE_EXPORT_CONTRACTS (read with the TypeScript parser)
// and against the generator's loader maps. The last block is the TEST OF
// RECORD: it runs the gate's own scan over the real pinned tree and holds the
// committed list against it, and on a pull request's run the list against the
// base, so the root suite refuses a new or stale item on every pull request.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { NO_PULL_REQUEST_RUN, PULL_REQUEST_RUN } from "./floor-base-fixture.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REAL_ROOT = resolve(HERE, "..", "..", "..");
const GATE_SOURCE = join(HERE, "..", "extension-setup-page-exports-gate.mjs");
const RECORD_TIMEOUT = 120_000;
const FIXTURE_TIMEOUT = 60_000;

async function gate() {
  try {
    return await import("../extension-setup-page-exports-gate.mjs");
  } catch (err) {
    expect.fail(`the extension setup page exports gate module does not load: ${err?.message ?? err}`);
  }
}

const temps = [];
afterAll(() => {
  for (const t of temps) rmSync(t, { recursive: true, force: true });
});

function writeFile(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}
const writeJson = (path, value) => writeFile(path, JSON.stringify(value, null, 2) + "\n");
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
const commitAll = (cwd, msg) => {
  git(cwd, "add", "-A");
  git(cwd, "-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "commit", "-qm", msg, "--allow-empty");
  return git(cwd, "rev-parse", "HEAD").trim();
};

const LOCKS = ["cinatra-required-extensions.lock.json", "cinatra-dev-extensions.lock.json"];
const packDir = (root, dir) => join(root, "extensions", "example-org", dir);

/** Point the lock entry of `name` at `sha`. */
function pin(root, name, sha) {
  for (const f of LOCKS) {
    const lock = JSON.parse(readFileSync(join(root, f), "utf8"));
    for (const p of lock.packages) if (p.packageName === name) p.resolvedSha = sha;
    writeJson(join(root, f), lock);
  }
}
/** Write `packageJson` into the pack at `dir`, commit it and pin `name` to that commit. */
function repinWith(root, dir, name, packageJson) {
  const base = packDir(root, dir);
  if (typeof packageJson === "string") writeFile(join(base, "package.json"), packageJson);
  else writeJson(join(base, "package.json"), packageJson);
  pin(root, name, commitAll(base, "change"));
}

/** packs: dir -> { packageJson }, each committed in its own git repository and pinned to that commit. */
function makeRoot(packs) {
  const root = mkdtempSync(join(tmpdir(), "extension-setup-page-exports-"));
  temps.push(root);
  const shas = new Map();
  for (const [dir, pack] of Object.entries(packs)) {
    const base = packDir(root, dir);
    writeJson(join(base, "package.json"), pack.packageJson);
    writeFile(join(base, "src/index.ts"), "export {};\n");
    git(base, "init", "-q");
    shas.set(pack.packageJson.name, commitAll(base, "pin"));
  }
  const names = [...shas.keys()];
  const entry = (packageName) => ({ packageName, resolvedSha: shas.get(packageName) });
  const [first, ...rest] = names;
  writeJson(join(root, LOCKS[0]), { packages: [entry(first)] });
  writeJson(join(root, LOCKS[1]), { packages: rest.map(entry) });
  writeJson(join(root, "package.json"), { name: "fixture-root", cinatra: { devExtensions: Object.fromEntries(names.map((n) => [n, "https://example.invalid/x.git"])) } });
  writeFile(join(root, ".gitignore"), "extensions/\n");
  return root;
}

const NO_BASE = { GITHUB_EVENT_NAME: "", GITHUB_BASE_REF: "", EXTENSION_SETUP_PAGE_EXPORTS_BASE: "" };
/** Run the gate's command line in-process; `{ status, out }` with every line it printed. */
function run(m, root, args = [], env = {}) {
  const lines = [];
  const out = { log: (l) => lines.push(String(l)), error: (l) => lines.push(String(l)) };
  const status = m.main([...args, "--repo-root", root], { env: { ...NO_BASE, ...env }, out });
  return { status, out: `${lines.join("\n")}\n` };
}
const writeList = (m, root, items) => writeFile(join(root, m.LIST_REL), m.listDocument(items));

const AGENT = "@example-org/read-agent";
const ARTIFACT = "@example-org/note-artifact";
const WORKFLOW = "@example-org/post-workflow";
const SKILL = "@example-org/pick-skill";
const LOOK_AGENT = "@example-org/look-agent";
const PLAIN_AGENT = "@example-org/plain-agent";
const CONNECTOR = "@example-org/mail-connector";

const exportPacks = () => ({
  // Items: a setup page subpath in an agent; both subpaths in an artifact, whatever their values.
  "read-agent": { packageJson: { name: AGENT, cinatra: { kind: "agent" }, exports: { ".": "./src/index.ts", "./register": "./src/register.ts", "./setup-page": "./src/setup-page.tsx" } } },
  "note-artifact": { packageJson: { name: ARTIFACT, cinatra: { kind: "artifact" }, exports: { "./settings-page": { import: "./x.js", default: "./y.js" }, "./setup-page": null } } },
  // Not items: no exports; exports as a string; exports as a condition object.
  "post-workflow": { packageJson: { name: WORKFLOW, cinatra: { kind: "workflow" } } },
  "pick-skill": { packageJson: { name: SKILL, cinatra: { kind: "skill" }, exports: "./src/index.ts" } },
  "look-agent": { packageJson: { name: LOOK_AGENT, cinatra: { kind: "agent" }, exports: { import: "./a.js", default: "./b.js" } } },
  // Not items: other subpaths, a similar name, a pattern that cannot match.
  "plain-agent": {
    packageJson: {
      name: PLAIN_AGENT,
      cinatra: { kind: "agent" },
      exports: { "./register": "./r.js", "./mcp-module": "./m.js", "./setup-pages": "./p.js", "./setup-page.js": "./p.js", "./skills-settings-page": "./s.js", "./lib/*": "./lib/*.js", "./*.css": "./*.css" },
    },
  },
  // A connector pack is not read: its subpaths, a pattern included, are its own.
  "mail-connector": { packageJson: { name: CONNECTOR, cinatra: { kind: "connector" }, exports: { "./setup-page": "./a.js", "./settings-page": "./b.js", "./*": "./*.js" } } },
});
const REASON = "held for the fixture";
const EXPORT_ITEMS = () => ({
  [AGENT]: { count: 1, items: ['exports["./setup-page"]'], reason: REASON },
  [ARTIFACT]: { count: 2, items: ['exports["./settings-page"]', 'exports["./setup-page"]'], reason: REASON },
});
const EXPORT_SUMMARY = /3 setupPageExports in 2 package\(s\) over 7 pinned package\(s\)/;

describe("the rule", () => {
  it("counts a connector-only subpath key of an exports object in a pack of any kind but connector; nothing else", async () => {
    const m = await gate();
    expect(m.setupPageExportItems, "the gate has no setupPageExportItems").toBeTypeOf("function");
    const items = (kind, exportsValue) => m.setupPageExportItems(kind, exportsValue, "a pack");
    for (const kind of ["agent", "skill", "workflow", "artifact", "something-new", "Connector"]) {
      expect(items(kind, { "./setup-page": "./a.js" }), kind).toEqual(['exports["./setup-page"]']);
      expect(items(kind, { "./settings-page": { import: "./a.js" } }), kind).toEqual(['exports["./settings-page"]']);
      expect(items(kind, { "./settings-page": null, ".": "./i.js", "./setup-page": ["./a.js"] }), kind).toEqual(['exports["./settings-page"]', 'exports["./setup-page"]']);
      // Absent exports, a string, an empty object and a condition object declare no subpath.
      expect(items(kind, undefined), kind).toEqual([]);
      expect(items(kind, "./index.js"), kind).toEqual([]);
      expect(items(kind, {}), kind).toEqual([]);
      expect(items(kind, { import: "./a.js", require: "./b.cjs", default: "./c.js" }), kind).toEqual([]);
      // Other subpaths and patterns that cannot match one of the subpaths.
      expect(items(kind, { ".": "./i.js", "./register": "./r.js", "./mcp-module": "./m.js", "./setup-pages": "./x.js", "./setup-page.js": "./x.js", "./skills-settings-page": "./x.js", "./lib/*": "./lib/*.js", "./*.css": "./*.css", "./setup-page/*": "./x/*.js" }), kind).toEqual([]);
    }
    // A connector pack is never read, whatever its exports.
    expect(items("connector", { "./setup-page": "./a.js", "./settings-page": "./b.js", "./*": "./*.js" })).toEqual([]);
    expect(items("connector", [1, 2])).toEqual([]);
  });

  it("fails closed on a form it does not read yet", async () => {
    const m = await gate();
    expect(m.setupPageExportItems, "the gate has no setupPageExportItems").toBeTypeOf("function");
    const items = (exportsValue) => () => m.setupPageExportItems("agent", exportsValue, "the pack @example-org/x");
    for (const value of [["./a.js"], null, 1, true]) {
      expect(items(value), JSON.stringify(value)).toThrow(m.ScannerError);
      expect(items(value), JSON.stringify(value)).toThrow(/the pack @example-org\/x: package\.json `exports` is an? [a-z]+, a form not read yet/);
    }
    // An object that mixes subpath keys and condition keys.
    expect(items({ ".": "./a.js", import: "./b.js" })).toThrow(/mixes subpath keys and condition keys, a form not read yet/);
    // A pattern that could match one of the subpaths, and a key with more than one `*`.
    for (const key of ["./*", "./set*", "./*-page", "./*page", "./settings-*", "./*/*"]) {
      expect(items({ [key]: "./x.js" }), key).toThrow(/the subpath pattern "[^"]+" (could match "\.\/(setup|settings)-page"|has more than one `\*`), a form not read yet/);
    }
    // A folder mapping (a key ending in "/") that is a prefix of one of the subpaths.
    expect(items({ "./": "./src/" })).toThrow(/the folder mapping "\.\/" could match "\.\/setup-page", a form not read yet/);
    expect(items({ "./lib/": "./src/" })()).toEqual([]);
  });

  it("names no package of today: no key of the real list appears in the gate's source", async () => {
    const m = await gate();
    const listPath = join(REAL_ROOT, m.LIST_REL);
    expect(existsSync(listPath), "the real list exists").toBe(true);
    const list = m.parseList(readFileSync(listPath, "utf8"));
    const source = readFileSync(GATE_SOURCE, "utf8");
    for (const key of Object.keys(list)) expect(source.includes(key), key).toBe(false);
  });

  it("reads a list entry only with a reason", async () => {
    const m = await gate();
    expect(m.parseList, "the gate has no parseList").toBeTypeOf("function");
    const doc = (entry) => JSON.stringify({ note: "n", items: { [AGENT]: entry } });
    expect(m.parseList(doc({ count: 1, items: ['exports["./setup-page"]'], reason: REASON }))[AGENT].reason).toBe(REASON);
    for (const reason of [undefined, "", "  ", 1]) expect(() => m.parseList(doc({ count: 1, items: ['exports["./setup-page"]'], reason })), JSON.stringify(reason)).toThrow(/has no reason/);
  });
});

const REGISTER_REL = "packages/sdk-extensions/src/register.ts";

/**
 * Parses `source` with the TypeScript parser and returns the string elements
 * of the array literal that initialises `EXTENSION_PACKAGE_EXPORT_CONTRACTS`
 * (through an `as const`), or null when there is no such literal or an
 * element is not a string literal.
 */
function contractSubpaths(source) {
  const ts = createRequire(import.meta.url)("typescript");
  const sf = ts.createSourceFile("register.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let init;
  const find = (node) => {
    if (init !== undefined) return;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "EXTENSION_PACKAGE_EXPORT_CONTRACTS") init = node.initializer ?? null;
    else ts.forEachChild(node, find);
  };
  find(sf);
  while (init && (ts.isAsExpression(init) || ts.isSatisfiesExpression?.(init) || ts.isParenthesizedExpression(init))) init = init.expression;
  if (!init || !ts.isArrayLiteralExpression(init)) return null;
  const out = [];
  for (const el of init.elements) {
    if (!ts.isStringLiteral(el) && !ts.isNoSubstitutionTemplateLiteral(el)) return null;
    out.push(el.text);
  }
  return out;
}

describe("the subpaths against the contract and the generator", () => {
  it("the contract is exactly the gate's connector-only subpaths plus its subpaths of other kinds, each with a reason", async () => {
    const m = await gate();
    expect(m.CONNECTOR_ONLY_EXPORT_SUBPATHS, "the gate has no CONNECTOR_ONLY_EXPORT_SUBPATHS").toBeDefined();
    expect(m.OTHER_KIND_EXPORT_SUBPATHS, "the gate has no OTHER_KIND_EXPORT_SUBPATHS").toBeDefined();
    const contract = contractSubpaths(readFileSync(join(REAL_ROOT, REGISTER_REL), "utf8"));
    expect(contract, `${REGISTER_REL} has no readable EXTENSION_PACKAGE_EXPORT_CONTRACTS array`).not.toBeNull();
    const others = Object.keys(m.OTHER_KIND_EXPORT_SUBPATHS);
    for (const k of others) expect(m.OTHER_KIND_EXPORT_SUBPATHS[k], k).toMatch(/\S/);
    for (const k of m.CONNECTOR_ONLY_EXPORT_SUBPATHS) expect(others.includes(k), k).toBe(false);
    expect([...contract].sort(), "the contract's subpaths changed: classify each one in the gate").toEqual([...m.CONNECTOR_ONLY_EXPORT_SUBPATHS, ...others].sort());
    expect([...m.CONNECTOR_ONLY_EXPORT_SUBPATHS].sort()).toEqual(["./settings-page", "./setup-page"]);
  });

  it("the contract reading fails on a changed contract", async () => {
    const m = await gate();
    const source = readFileSync(join(REAL_ROOT, REGISTER_REL), "utf8");
    const line = '  "./settings-page",\n';
    expect(source.includes(line)).toBe(true);
    const all = [...m.CONNECTOR_ONLY_EXPORT_SUBPATHS, ...Object.keys(m.OTHER_KIND_EXPORT_SUBPATHS)].sort();
    // In-memory copies of the source, never written to disk.
    expect([...contractSubpaths(source.replace(line, `${line}  "./skills-settings-page",\n`))].sort()).not.toEqual(all);
    expect([...contractSubpaths(source.replace(line, ""))].sort()).not.toEqual(all);
    expect(contractSubpaths(source.replace(line, "  `./settings-${'page'}`,\n"))).toBeNull();
    expect(contractSubpaths(source.replace("EXTENSION_PACKAGE_EXPORT_CONTRACTS = [", "OTHER_NAME = ["))).toBeNull();
  });

  it("the generator names the two subpaths only in the loader maps of connector records", async () => {
    const source = readFileSync(join(REAL_ROOT, "scripts/extensions/generate-extension-manifest.mjs"), "utf8");
    // Each subpath is emitted once, from the map built from connector records only.
    expect(source.match(/\/setup-page`/g), "the generator emits <pkg>/setup-page once").toHaveLength(1);
    expect(source.match(/[^-]\/settings-page`/g), "the generator emits <pkg>/settings-page once").toHaveLength(1);
    expect(source).toContain("function emitConnectorSetupPages(setupPages, settingsPages, skillsSettingsTabs = []) {");
    expect(source).toMatch(/const setupBody = setupPages\n\s*\.map\(\(p\) => `[^\n]*\$\{emitLoaderEntry\(p\.resolution, `\$\{p\.packageName\}\/setup-page`\)\}/);
    expect(source).toMatch(/const settingsBody = settingsPages\n\s*\.map\(\(p\) => `[^\n]*\$\{emitLoaderEntry\(p\.resolution, `\$\{p\.packageName\}\/settings-page`\)\}/);
    expect(source.match(/emitConnectorSetupPages\(/g), "emitConnectorSetupPages is defined once and called once").toHaveLength(2);
    expect(source).toContain("emitConnectorSetupPages(connectorSetupPages, connectorSettingsPages, connectorSkillsSettingsTabs)");
    expect(source).toContain('const connectorSetupPages = records\n    .filter((r) => r.kind === "connector" && r.hasSetupPage)');
    expect(source).toContain('const connectorSettingsPages = records\n    .filter((r) => r.kind === "connector" && r.hasSettingsPage)');
  });
});

describe("the gate over a fixture tree", () => {
  it(
    "fails for a connector-only subpath outside a connector package until it is recorded; connector packs and other forms are not read",
    async () => {
      const m = await gate();
      expect(m.main, "the gate has no main").toBeTypeOf("function");
      const root = makeRoot(exportPacks());
      writeList(m, root, {});
      const res = run(m, root);
      expect(res.status, res.out).toBe(1);
      expect(res.out).toContain(
        [
          "[extension-setup-page-exports] FAIL — items the list does not hold (a package of a kind other than connector declares no setup or settings page export subpath):",
          '  + @example-org/note-artifact: exports["./settings-page"]',
          '  + @example-org/note-artifact: exports["./setup-page"]',
          '  + @example-org/read-agent: exports["./setup-page"]',
          "",
        ].join("\n"),
      );
      expect(res.out).not.toMatch(/mail-connector|post-workflow|pick-skill|look-agent|plain-agent/);
      const report = run(m, root, ["--report"]);
      expect(report.status).toBe(0);
      expect(report.out).toMatch(EXPORT_SUMMARY);
      expect(report.out).toContain('  @example-org/read-agent: 1\n    exports["./setup-page"]\n');

      writeList(m, root, EXPORT_ITEMS());
      const ok = run(m, root);
      expect(ok.status, ok.out).toBe(0);
      expect(ok.out).toMatch(EXPORT_SUMMARY);
    },
    FIXTURE_TIMEOUT,
  );

  it(
    "reads the pinned commit only; a gone item is stale; the list only shrinks and keeps its reasons",
    async () => {
      const m = await gate();
      expect(m.main, "the gate has no main").toBeTypeOf("function");
      const root = makeRoot(exportPacks());
      writeList(m, root, EXPORT_ITEMS());
      expect(run(m, root).status).toBe(0);
      const workflow = packDir(root, "post-workflow");

      // The pinned commit decides: the working tree, the index and an unpinned commit are never read.
      const added = { name: WORKFLOW, cinatra: { kind: "workflow" }, exports: { "./settings-page": "./s.js" } };
      writeJson(join(workflow, "package.json"), added);
      expect(run(m, root).status).toBe(0);
      git(workflow, "add", "-A");
      expect(run(m, root).status).toBe(0);
      const lateSha = commitAll(workflow, "late");
      expect(run(m, root).status).toBe(0);
      pin(root, WORKFLOW, lateSha);
      const moved = run(m, root);
      expect(moved.status, moved.out).toBe(1);
      expect(moved.out).toMatch(/items the list does not hold[^\n]*\n {2}\+ @example-org\/post-workflow: exports\["\.\/settings-page"\]\n/);
      // --write-baseline never adds an item to an existing list.
      const refused = run(m, root, ["--write-baseline"]);
      expect(refused.status, refused.out).toBe(1);
      expect(refused.out).toMatch(/REFUSING --write-baseline — the list only shrinks:\n {2}\+ @example-org\/post-workflow: exports\["\.\/settings-page"\]\n/);

      // A recorded item that is gone is stale; --write-baseline shrinks the list and keeps the remaining entries' reasons.
      repinWith(root, "post-workflow", WORKFLOW, { name: WORKFLOW, cinatra: { kind: "workflow" } });
      repinWith(root, "read-agent", AGENT, { name: AGENT, cinatra: { kind: "agent" }, exports: { ".": "./src/index.ts" } });
      const stale = run(m, root);
      expect(stale.status, stale.out).toBe(1);
      expect(stale.out).toContain('recorded items that are gone (shrink the list: --write-baseline):\n  - @example-org/read-agent: exports["./setup-page"]\n');
      const shrink = run(m, root, ["--write-baseline"]);
      expect(shrink.status, shrink.out).toBe(0);
      const shrunk = m.parseList(readFileSync(join(root, m.LIST_REL), "utf8"));
      expect(Object.keys(shrunk)).toEqual([ARTIFACT]);
      expect(shrunk[ARTIFACT].reason).toBe(REASON);
      expect(run(m, root).status).toBe(0);
    },
    FIXTURE_TIMEOUT,
  );

  it(
    "fails closed: an exports form not read yet (an array, a matching pattern), a missing list in every mode, an unreadable list, an entry without a reason",
    async () => {
      const m = await gate();
      expect(m.main, "the gate has no main").toBeTypeOf("function");
      const root = makeRoot(exportPacks());
      for (const flags of [[], ["--report"], ["--write-baseline"]]) {
        const noList = run(m, root, flags);
        expect(noList.status, `${flags} ${noList.out}`).toBe(2);
        expect(noList.out).toMatch(/SCANNER ERROR — scripts\/audit\/extension-setup-page-exports-gate\.baseline\.json is missing/);
        expect(existsSync(join(root, m.LIST_REL)), `${flags} must not create the list`).toBe(false);
      }
      writeFile(join(root, m.LIST_REL), "{ not json");
      const unreadable = run(m, root);
      expect(unreadable.status, unreadable.out).toBe(2);
      expect(unreadable.out).toMatch(/is not a readable list/);
      writeFile(join(root, m.LIST_REL), JSON.stringify({ note: "n", items: { [AGENT]: { count: 1, items: ['exports["./setup-page"]'] } } }));
      for (const flags of [[], ["--report"], ["--write-baseline"]]) {
        const reasonless = run(m, root, flags);
        expect(reasonless.status, `${flags} ${reasonless.out}`).toBe(2);
        expect(reasonless.out).toMatch(/is not a readable list \(the entry "@example-org\/read-agent" has no reason\)/);
      }
      writeList(m, root, EXPORT_ITEMS());
      expect(run(m, root).status).toBe(0);

      repinWith(root, "post-workflow", WORKFLOW, { name: WORKFLOW, cinatra: { kind: "workflow" }, exports: ["./a.js", "./b.js"] });
      const array = run(m, root);
      expect(array.status, array.out).toBe(2);
      expect(array.out).toMatch(/SCANNER ERROR — the pinned pack @example-org\/post-workflow \(extensions\/example-org\/post-workflow\): package\.json `exports` is an array, a form not read yet/);

      repinWith(root, "post-workflow", WORKFLOW, { name: WORKFLOW, cinatra: { kind: "workflow" }, exports: { "./*": "./src/*.ts" } });
      const pattern = run(m, root);
      expect(pattern.status, pattern.out).toBe(2);
      expect(pattern.out).toMatch(/SCANNER ERROR — the pinned pack @example-org\/post-workflow [^\n]*the subpath pattern "\.\/\*" could match "\.\/setup-page", a form not read yet/);
    },
    FIXTURE_TIMEOUT,
  );

  it(
    "fails closed: a manifest without a kind, an unreadable manifest, a manifest naming another package, an absent extension tree, a pack not checked out, a pack not at its pin, a manifest missing at the pin",
    async () => {
      const m = await gate();
      expect(m.main, "the gate has no main").toBeTypeOf("function");
      const root = makeRoot(exportPacks());
      writeList(m, root, EXPORT_ITEMS());
      repinWith(root, "post-workflow", WORKFLOW, { name: WORKFLOW });
      const kindless = run(m, root);
      expect(kindless.status, kindless.out).toBe(2);
      expect(kindless.out).toMatch(/the pinned pack @example-org\/post-workflow \(extensions\/example-org\/post-workflow\) has no readable cinatra\.kind/);
      repinWith(root, "post-workflow", WORKFLOW, "{ not json");
      const badJson = run(m, root);
      expect(badJson.status, badJson.out).toBe(2);
      expect(badJson.out).toMatch(/SCANNER ERROR — extensions\/example-org\/post-workflow\/package\.json at the pinned commit is not JSON/);
      repinWith(root, "post-workflow", WORKFLOW, { name: "@example-org/other-workflow", cinatra: { kind: "workflow" } });
      const renamed = run(m, root);
      expect(renamed.status, renamed.out).toBe(2);
      expect(renamed.out).toMatch(/names the package "@example-org\/other-workflow", not @example-org\/post-workflow/);

      const noTree = makeRoot(exportPacks());
      writeList(m, noTree, EXPORT_ITEMS());
      rmSync(packDir(noTree, "post-workflow"), { recursive: true, force: true });
      const absent = run(m, noTree);
      expect(absent.status, absent.out).toBe(2);
      expect(absent.out).toMatch(/the pinned pack @example-org\/post-workflow is not checked out/);

      const offPin = makeRoot(exportPacks());
      writeList(m, offPin, EXPORT_ITEMS());
      pin(offPin, WORKFLOW, "0".repeat(40));
      const unpinned = run(m, offPin);
      expect(unpinned.status, unpinned.out).toBe(2);
      expect(unpinned.out).toMatch(/SCANNER ERROR — extensions\/example-org\/post-workflow does not contain the pinned commit 0{40}/);

      const noManifest = makeRoot(exportPacks());
      writeList(m, noManifest, EXPORT_ITEMS());
      rmSync(join(packDir(noManifest, "post-workflow"), "package.json"));
      pin(noManifest, WORKFLOW, commitAll(packDir(noManifest, "post-workflow"), "drop the manifest"));
      const missing = run(m, noManifest);
      expect(missing.status, missing.out).toBe(2);
      expect(missing.out).toMatch(/SCANNER ERROR — extensions\/example-org\/post-workflow\/package\.json is missing at the pinned commit/);

      const bare = makeRoot(exportPacks());
      writeList(m, bare, EXPORT_ITEMS());
      rmSync(join(bare, "extensions"), { recursive: true, force: true });
      const noExtensions = run(m, bare);
      expect(noExtensions.status, noExtensions.out).toBe(2);
      expect(noExtensions.out).toMatch(/no extensions\/ tree/);
    },
    FIXTURE_TIMEOUT,
  );
});

describe("the list against the base", () => {
  /** A fixture root that is a git repository of its own: `base` commits the given list (or none) and, with `withGate`, a stand-in of this script. */
  function baseRepo(m, { list, withGate = false }) {
    const root = makeRoot(exportPacks());
    if (list) writeList(m, root, list);
    if (withGate) writeFile(join(root, m.GATE_REL), "// the gate\n");
    git(root, "init", "-q");
    const base = commitAll(root, "base");
    git(root, "update-ref", "refs/remotes/origin/main", base);
    return { root, base };
  }

  it(
    "a base that holds neither the list nor this script is the introducing change; a base with the script and no list fails closed; a base that cannot be read fails closed",
    async () => {
      const m = await gate();
      expect(m.checkListAgainstBase, "the gate has no checkListAgainstBase").toBeTypeOf("function");
      const { root } = baseRepo(m, {});
      writeList(m, root, EXPORT_ITEMS());
      commitAll(root, "seed the list");
      const seed = run(m, root, [], { ...PULL_REQUEST_RUN, FLOOR_BASE_FETCH: "0" });
      expect(seed.status, seed.out).toBe(0);
      expect(seed.out).toMatch(/holds neither scripts\/audit\/extension-setup-page-exports-gate\.baseline\.json nor scripts\/audit\/extension-setup-page-exports-gate\.mjs — this change introduces the gate/);
      const nameless = run(m, root, [], { GITHUB_EVENT_NAME: "pull_request", GITHUB_BASE_REF: "no-such-base-4532", FLOOR_BASE_FETCH: "0" });
      expect(nameless.status, nameless.out).toBe(1);
      expect(nameless.out).toMatch(/cannot be compared with the base[^\n]*Failing closed/);

      const gated = baseRepo(m, { withGate: true });
      writeList(m, gated.root, EXPORT_ITEMS());
      const closed = run(m, gated.root, [], { EXTENSION_SETUP_PAGE_EXPORTS_BASE: gated.base });
      expect(closed.status, closed.out).toBe(1);
      expect(closed.out).toMatch(/cannot be compared with the base[^\n]*Failing closed/);
    },
    FIXTURE_TIMEOUT,
  );

  it(
    "a list that holds an item the base does not hold fails, even when the tree has the item; no pull request and no base named compares with no base",
    async () => {
      const m = await gate();
      expect(m.checkRecord, "the gate exports checkRecord, the test of record's check").toBeTypeOf("function");
      const { root, base } = baseRepo(m, { list: EXPORT_ITEMS(), withGate: true });
      repinWith(root, "post-workflow", WORKFLOW, { name: WORKFLOW, cinatra: { kind: "workflow" }, exports: { "./setup-page": "./p.js" } });
      const grown = EXPORT_ITEMS();
      grown[WORKFLOW] = { count: 1, items: ['exports["./setup-page"]'], reason: REASON };
      writeList(m, root, grown);
      const grew = run(m, root, [], { EXTENSION_SETUP_PAGE_EXPORTS_BASE: base });
      expect(grew.status, grew.out).toBe(1);
      expect(grew.out).toMatch(/GREW against the base[\s\S]*@example-org\/post-workflow: exports\["\.\/setup-page"\] \(the base does not hold it\)/);

      commitAll(root, "head");
      const pr = m.checkRecord({ repoRoot: root, env: { ...NO_BASE, ...PULL_REQUEST_RUN, FLOOR_BASE_FETCH: "0" } });
      expect(pr.fresh).toEqual([]);
      expect(pr.stale).toEqual([]);
      expect(pr.guard.ok, pr.guard.lines.join("\n")).toBe(false);
      expect(pr.guard.status).toBe("grew");
      expect(pr.guard.growth).toEqual(['@example-org/post-workflow: exports["./setup-page"] (the base does not hold it)']);
      const push = m.checkRecord({ repoRoot: root, env: { ...NO_BASE, ...NO_PULL_REQUEST_RUN } });
      expect(push.guard.status).toBe("no-base");
      const unreadable = m.checkRecord({ repoRoot: root, env: { ...NO_BASE, GITHUB_EVENT_NAME: "pull_request", GITHUB_BASE_REF: "no-such-base-4532", FLOOR_BASE_FETCH: "0" } });
      expect(unreadable.guard.ok).toBe(false);
    },
    FIXTURE_TIMEOUT,
  );
});

// ---------------------------------------------------------------------------
// TEST OF RECORD: the real pinned tree against the committed list and, on a
// pull request's run (GITHUB_BASE_REF, GITHUB_EVENT_NAME), the list against the
// base: a list that grew against the base fails, a base that cannot be read
// fails. Without the extension tree it skips on a machine and fails in CI.
// ---------------------------------------------------------------------------

function realTreeEmpty() {
  const ext = join(REAL_ROOT, "extensions");
  if (!existsSync(ext)) return true;
  try {
    return readdirSync(ext).length === 0;
  } catch {
    return true;
  }
}
const REAL_TREE_EMPTY = realTreeEmpty();

describe("test of record", () => {
  it.skipIf(REAL_TREE_EMPTY && !process.env.CI)(
    "no package of a kind other than connector declares a setup or settings page export subpath beyond the committed list, and the list holds no stale item",
    async () => {
      const m = await gate();
      if (REAL_TREE_EMPTY) {
        throw new Error("the extension tree is not materialized on a CI run; clone it back before the root suite");
      }
      const { fresh, stale, guard } = m.checkRecord({ repoRoot: REAL_ROOT, env: process.env });
      expect(fresh, "a package of a kind other than connector declares a setup or settings page export subpath the list does not hold").toEqual([]);
      expect(stale, "a recorded item is gone; shrink the list with --write-baseline").toEqual([]);
      expect(guard.ok, guard.lines.join("\n")).toBe(true);
      if (["pull_request", "pull_request_target"].includes(process.env.GITHUB_EVENT_NAME ?? "")) {
        expect(guard.status, "a pull request's run compares the list with its base").not.toBe("no-base");
      }
    },
    RECORD_TIMEOUT,
  );
});
