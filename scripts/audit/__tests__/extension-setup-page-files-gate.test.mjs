// extension-setup-page-files-gate tests (cinatra#4532, rule 11).
//
// The gate module is imported inside each test, so a checkout without it fails
// every case by an assertion rather than failing to load. The fixture packs
// live under a temporary directory, in an `example-org` scope folder; each is
// a git repository of its own, and the locks pin each to a commit, as the CI
// clone makes them. The drift block holds the gate's copy of the paths against
// the generator's source. The last block is the TEST OF RECORD: it runs the
// gate's own scan over the real pinned tree and holds the committed list
// against it, and on a pull request's run the list against the base, so the
// root suite refuses a new or stale item on every pull request.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { NO_PULL_REQUEST_RUN, PULL_REQUEST_RUN } from "./floor-base-fixture.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REAL_ROOT = resolve(HERE, "..", "..", "..");
const GATE_SOURCE = join(HERE, "..", "extension-setup-page-files-gate.mjs");
const RECORD_TIMEOUT = 120_000;
const FIXTURE_TIMEOUT = 60_000;

async function gate() {
  try {
    return await import("../extension-setup-page-files-gate.mjs");
  } catch (err) {
    expect.fail(`the extension setup page files gate module does not load: ${err?.message ?? err}`);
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
/** Commit the pack at `dir` as it is on disk and pin `name` to that commit. */
function repin(root, dir, name) {
  pin(root, name, commitAll(packDir(root, dir), "change"));
}

/** packs: dir -> { packageJson, files: { rel: text }, links: { rel: target } }, each committed in its own git repository and pinned to that commit. */
function makeRoot(packs) {
  const root = mkdtempSync(join(tmpdir(), "extension-setup-page-files-"));
  temps.push(root);
  const shas = new Map();
  for (const [dir, pack] of Object.entries(packs)) {
    const base = packDir(root, dir);
    writeJson(join(base, "package.json"), pack.packageJson);
    for (const [rel, text] of Object.entries(pack.files ?? {})) writeFile(join(base, rel), text);
    for (const [rel, target] of Object.entries(pack.links ?? {})) {
      mkdirSync(dirname(join(base, rel)), { recursive: true });
      symlinkSync(target, join(base, rel));
    }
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

const NO_BASE = { GITHUB_EVENT_NAME: "", GITHUB_BASE_REF: "", EXTENSION_SETUP_PAGE_FILES_BASE: "" };
/** Run the gate's command line in-process; `{ status, out }` with every line it printed. */
function run(m, root, args = [], env = {}) {
  const lines = [];
  const out = { log: (l) => lines.push(String(l)), error: (l) => lines.push(String(l)) };
  const status = m.main([...args, "--repo-root", root], { env: { ...NO_BASE, ...env }, out });
  return { status, out: `${lines.join("\n")}\n` };
}
const writeList = (m, root, items) => writeFile(join(root, m.LIST_REL), m.listDocument(items));

const AGENT = "@example-org/read-agent";
const SKILL = "@example-org/pick-skill";
const WORKFLOW = "@example-org/post-workflow";
const ARTIFACT = "@example-org/note-artifact";
const CONNECTOR = "@example-org/mail-connector";
const LOOK_AGENT = "@example-org/look-agent";

const PAGE = "export default function Page() { return null; }\n";

const pagePacks = () => ({
  // Items: a setup page in an agent; a skills settings tab in a skill; a directory of that name in an artifact.
  "read-agent": { packageJson: { name: AGENT, cinatra: { kind: "agent" } }, files: { "cinatra/oas.json": "{}\n", "src/setup-page.tsx": PAGE } },
  "pick-skill": { packageJson: { name: SKILL, cinatra: { kind: "skill" } }, files: { "src/skills-settings-page.tsx": PAGE } },
  "note-artifact": { packageJson: { name: ARTIFACT, cinatra: { kind: "artifact" } }, files: { "src/settings-page.tsx/index.tsx": PAGE } },
  // Not an item: no such file.
  "post-workflow": { packageJson: { name: WORKFLOW, cinatra: { kind: "workflow" } }, files: { "src/index.ts": "export {};\n" } },
  // Not items: similar names in other places or with another extension; the generator does not look for them.
  "look-agent": {
    packageJson: { name: LOOK_AGENT, cinatra: { kind: "agent" } },
    files: {
      "src/pages/look-settings-page.tsx": PAGE,
      "setup-page.tsx": PAGE,
      "src/setup-page.jsx": PAGE,
      "src/setup-page.ts": PAGE,
      "src/settings-page.tsx.bak": PAGE,
      "src/__tests__/setup-page.test.ts": "export {};\n",
      "lib/src/setup-page.tsx": PAGE,
    },
  },
  // A connector pack is not read: every page file is its own.
  "mail-connector": {
    packageJson: { name: CONNECTOR, cinatra: { kind: "connector" } },
    files: { "src/setup-page.tsx": PAGE, "src/settings-page.tsx": PAGE, "src/skills-settings-page.tsx": PAGE },
  },
});
const REASON = "held for the fixture";
const PAGE_ITEMS = () => ({
  [AGENT]: { count: 1, items: ["src/setup-page.tsx"], reason: REASON },
  [SKILL]: { count: 1, items: ["src/skills-settings-page.tsx"], reason: REASON },
  [ARTIFACT]: { count: 1, items: ["src/settings-page.tsx"], reason: REASON },
});
const PAGE_SUMMARY = /3 setupPageFiles in 3 package\(s\) over 6 pinned package\(s\)/;

describe("the rule", () => {
  it("counts a page file at an exact generator path in a pack of any kind but connector; nothing else", async () => {
    const m = await gate();
    expect(m.setupPageFileItems, "the gate has no setupPageFileItems").toBeTypeOf("function");
    const entries = (...rels) => rels.map((rel) => ({ rel, mode: "100644", link: false }));
    for (const kind of ["agent", "skill", "workflow", "artifact", "something-new"]) {
      expect(m.setupPageFileItems(kind, entries("src/setup-page.tsx")), kind).toEqual(["src/setup-page.tsx"]);
      expect(m.setupPageFileItems(kind, entries("src/settings-page.tsx")), kind).toEqual(["src/settings-page.tsx"]);
      expect(m.setupPageFileItems(kind, entries("src/skills-settings-page.tsx")), kind).toEqual(["src/skills-settings-page.tsx"]);
      expect(m.setupPageFileItems(kind, entries("src/skills-settings-page.tsx", "package.json", "src/setup-page.tsx")), kind).toEqual(["src/setup-page.tsx", "src/skills-settings-page.tsx"]);
      // A directory of that name counts: the generator's existsSync takes it.
      expect(m.setupPageFileItems(kind, entries("src/setup-page.tsx/index.tsx")), kind).toEqual(["src/setup-page.tsx"]);
      // An executable regular file counts; a symlink or a gitlink at the exact path is not read by this stage.
      expect(m.setupPageFileItems(kind, [{ rel: "src/setup-page.tsx", mode: "100755", link: false }]), kind).toEqual(["src/setup-page.tsx"]);
      expect(m.setupPageFileItems(kind, [{ rel: "src/setup-page.tsx", mode: "120000", link: true }]), kind).toEqual([]);
      expect(m.setupPageFileItems(kind, [{ rel: "src/settings-page.tsx", mode: "160000", link: true }]), kind).toEqual([]);
      // No such file, or a similar name in another place: not read.
      expect(m.setupPageFileItems(kind, entries("package.json", "src/index.ts")), kind).toEqual([]);
      expect(
        m.setupPageFileItems(kind, entries("setup-page.tsx", "src/setup-page.jsx", "src/setup-page.ts", "src/pages/x-settings-page.tsx", "lib/src/setup-page.tsx", "src/setup-page.tsx.bak", "src/setup-page.tsxx")),
        kind,
      ).toEqual([]);
    }
    // A connector pack is never read.
    expect(m.setupPageFileItems("connector", entries(...m.SETUP_PAGE_FILES))).toEqual([]);
    // The kind is spelled exactly.
    expect(m.setupPageFileItems("Connector", entries("src/setup-page.tsx"))).toEqual(["src/setup-page.tsx"]);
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
    expect(m.parseList(doc({ count: 1, items: ["src/setup-page.tsx"], reason: REASON }))[AGENT].reason).toBe(REASON);
    for (const reason of [undefined, "", "  ", 1]) expect(() => m.parseList(doc({ count: 1, items: ["src/setup-page.tsx"], reason })), JSON.stringify(reason)).toThrow(/has no reason/);
  });
});

const PAGE_FLAGS = Object.freeze(["hasSetupPage", "hasSettingsPage", "hasSkillsSettingsPage"]);

/**
 * Parses `source` with the TypeScript parser and reads the body of
 * `classifyUiSurface` only: `{ ok: true }` when its connector guard
 * (`if (rec.kind !== "connector") return null;`) ends before the first
 * mention of any page flag (an identifier or a string literal naming it) in
 * that body; else `{ ok: false, reason }`.
 */
function classifierGuardsFirst(source) {
  const ts = createRequire(import.meta.url)("typescript");
  const sf = ts.createSourceFile("generator.mjs", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  let fn = null;
  const find = (node) => {
    if (fn) return;
    if (ts.isFunctionDeclaration(node) && node.name?.text === "classifyUiSurface") fn = node;
    else ts.forEachChild(node, find);
  };
  find(sf);
  if (!fn?.body) return { ok: false, reason: "no classifyUiSurface body" };
  const isGuard = (st) =>
    ts.isIfStatement(st) &&
    st.expression.getText(sf).replace(/\s+/g, " ") === 'rec.kind !== "connector"' &&
    ((ts.isReturnStatement(st.thenStatement) && st.thenStatement.expression?.kind === ts.SyntaxKind.NullKeyword) ||
      (ts.isBlock(st.thenStatement) && st.thenStatement.statements.length === 1 && ts.isReturnStatement(st.thenStatement.statements[0]) && st.thenStatement.statements[0].expression?.kind === ts.SyntaxKind.NullKeyword));
  const guard = fn.body.statements.find(isGuard);
  if (!guard) return { ok: false, reason: "no connector guard in classifyUiSurface" };
  let firstRead = null;
  const scan = (node) => {
    if ((ts.isIdentifier(node) || ts.isStringLiteral(node)) && PAGE_FLAGS.includes(node.text)) {
      if (firstRead === null || node.getStart(sf) < firstRead) firstRead = node.getStart(sf);
    }
    ts.forEachChild(node, scan);
  };
  scan(fn.body);
  if (firstRead !== null && firstRead < guard.getEnd()) return { ok: false, reason: "a page flag is read before the connector guard" };
  return { ok: true };
}

describe("the paths against the generator", () => {
  /** The `entryFlags` function of the generator's source, as text. */
  function entryFlagsBody(m) {
    const source = readFileSync(join(REAL_ROOT, m.GENERATOR_REL), "utf8");
    const start = source.indexOf("function entryFlags(");
    expect(start, `${m.GENERATOR_REL} has no entryFlags`).toBeGreaterThanOrEqual(0);
    const end = source.indexOf("\n}\n", start);
    expect(end).toBeGreaterThan(start);
    return { source, body: source.slice(start, end) };
  }

  it("each path of the gate's copy is a has() of the generator's entryFlags, and entryFlags names no other page file", async () => {
    const m = await gate();
    expect(m.SETUP_PAGE_FILES, "the gate has no SETUP_PAGE_FILES").toBeDefined();
    const { body } = entryFlagsBody(m);
    for (const path of m.SETUP_PAGE_FILES) expect(body.includes(`has(${JSON.stringify(path)})`), `entryFlags no longer looks for ${path}`).toBe(true);
    const looked = [...body.matchAll(/has\("([^"]+)"\)/g)].map((x) => x[1]).filter((p) => /page/i.test(p));
    expect([...looked].sort(), "entryFlags looks for a page file the gate does not read").toEqual([...m.SETUP_PAGE_FILES].sort());
  });

  it("the generator uses each page flag for a connector only", async () => {
    const m = await gate();
    const { source } = entryFlagsBody(m);
    // The three loader maps take connector records only.
    for (const flag of ["hasSetupPage", "hasSettingsPage", "hasSkillsSettingsPage"]) {
      expect(source.includes(`.filter((r) => r.kind === "connector" && r.${flag})`), `the loader map of ${flag} no longer filters to connectors`).toBe(true);
    }
    // The classifier returns null for every other kind before it reads any page flag.
    expect(classifierGuardsFirst(source)).toEqual({ ok: true });
  });

  it("the classifier reading is bounded to classifyUiSurface and fails when any page flag is read before the connector guard", async () => {
    const m = await gate();
    const { source } = entryFlagsBody(m);
    const guardLine = 'if (rec.kind !== "connector") return null;';
    expect(source.includes(guardLine)).toBe(true);
    // In-memory copies of the source, never written to disk.
    for (const read of ['if (flags.hasSettingsPage) return "bundled-react";', 'if (flags.hasSkillsSettingsPage) return "bundled-react";', 'if (flags["hasSetupPage"]) return "bundled-react";', "const { hasSettingsPage } = flags;"]) {
      const mutated = source.replace(guardLine, `${read}\n  ${guardLine}`);
      expect(classifierGuardsFirst(mutated).ok, read).toBe(false);
    }
    // A missing guard fails; a read of a page flag outside the classifier does not matter.
    expect(classifierGuardsFirst(source.replace(guardLine, "")).ok).toBe(false);
    expect(classifierGuardsFirst(`function before(flags) { return flags.hasSettingsPage; }\n${source}`)).toEqual({ ok: true });
  });
});

describe("the gate over a fixture tree", () => {
  it(
    "fails for a page file outside a connector package until it is recorded; connector packs and similar names are not read",
    async () => {
      const m = await gate();
      expect(m.main, "the gate has no main").toBeTypeOf("function");
      const root = makeRoot(pagePacks());
      writeList(m, root, {});
      const res = run(m, root);
      expect(res.status, res.out).toBe(1);
      expect(res.out).toContain(
        [
          "[extension-setup-page-files] FAIL — items the list does not hold (a package of a kind other than connector ships no setup or settings page file):",
          "  + @example-org/note-artifact: src/settings-page.tsx",
          "  + @example-org/pick-skill: src/skills-settings-page.tsx",
          "  + @example-org/read-agent: src/setup-page.tsx",
          "",
        ].join("\n"),
      );
      expect(res.out).not.toMatch(/mail-connector|post-workflow|look-agent/);
      const report = run(m, root, ["--report"]);
      expect(report.status).toBe(0);
      expect(report.out).toMatch(PAGE_SUMMARY);
      expect(report.out).toContain("  @example-org/read-agent: 1\n    src/setup-page.tsx\n");

      writeList(m, root, PAGE_ITEMS());
      const ok = run(m, root);
      expect(ok.status, ok.out).toBe(0);
      expect(ok.out).toMatch(PAGE_SUMMARY);
    },
    FIXTURE_TIMEOUT,
  );

  it(
    "reads the pinned commit only; a symlink at the path is not read; a gone item is stale; the list only shrinks and keeps its reasons",
    async () => {
      const m = await gate();
      expect(m.main, "the gate has no main").toBeTypeOf("function");
      const root = makeRoot(pagePacks());
      writeList(m, root, PAGE_ITEMS());
      expect(run(m, root).status).toBe(0);
      const workflow = packDir(root, "post-workflow");

      // The pinned commit decides: a later commit counts only once the lock moves to it; the working tree and the index are never read.
      writeFile(join(workflow, "src/settings-page.tsx"), PAGE);
      expect(run(m, root).status).toBe(0);
      git(workflow, "add", "-A");
      expect(run(m, root).status).toBe(0);
      const lateSha = commitAll(workflow, "late");
      expect(run(m, root).status).toBe(0);
      pin(root, WORKFLOW, lateSha);
      const moved = run(m, root);
      expect(moved.status, moved.out).toBe(1);
      expect(moved.out).toMatch(/items the list does not hold[^\n]*\n {2}\+ @example-org\/post-workflow: src\/settings-page\.tsx\n/);
      // --write-baseline never adds an item to an existing list.
      const refused = run(m, root, ["--write-baseline"]);
      expect(refused.status, refused.out).toBe(1);
      expect(refused.out).toMatch(/REFUSING --write-baseline — the list only shrinks:\n {2}\+ @example-org\/post-workflow: src\/settings-page\.tsx\n/);

      // A symlink at the exact path, dangling or not, is not read by this stage: no item, no error.
      rmSync(join(workflow, "src/settings-page.tsx"));
      mkdirSync(join(workflow, "src"), { recursive: true });
      writeFile(join(workflow, "page.tsx"), PAGE);
      symlinkSync("../no-such-page.tsx", join(workflow, "src/setup-page.tsx"));
      symlinkSync("../page.tsx", join(workflow, "src/settings-page.tsx"));
      repin(root, "post-workflow", WORKFLOW);
      const linked = run(m, root);
      expect(linked.status, linked.out).toBe(0);
      expect(linked.out).not.toMatch(/post-workflow|SCANNER ERROR/);

      // A recorded item that is gone is stale; --write-baseline shrinks the list and keeps the remaining entries' reasons.
      rmSync(join(workflow, "src/setup-page.tsx"));
      rmSync(join(workflow, "src/settings-page.tsx"));
      repin(root, "post-workflow", WORKFLOW);
      rmSync(join(packDir(root, "read-agent"), "src/setup-page.tsx"));
      repin(root, "read-agent", AGENT);
      const stale = run(m, root);
      expect(stale.status, stale.out).toBe(1);
      expect(stale.out).toContain("recorded items that are gone (shrink the list: --write-baseline):\n  - @example-org/read-agent: src/setup-page.tsx\n");
      const shrink = run(m, root, ["--write-baseline"]);
      expect(shrink.status, shrink.out).toBe(0);
      const shrunk = m.parseList(readFileSync(join(root, m.LIST_REL), "utf8"));
      expect(Object.keys(shrunk).sort()).toEqual([ARTIFACT, SKILL]);
      expect(shrunk[SKILL].reason).toBe(REASON);
      expect(shrunk[ARTIFACT].reason).toBe(REASON);
      expect(run(m, root).status).toBe(0);
    },
    FIXTURE_TIMEOUT,
  );

  it(
    "fails closed: a missing list in every mode, an unreadable list, a list entry without a reason, a manifest without a kind, an unreadable manifest, a manifest naming another package",
    async () => {
      const m = await gate();
      expect(m.main, "the gate has no main").toBeTypeOf("function");
      const root = makeRoot(pagePacks());
      for (const flags of [[], ["--report"], ["--write-baseline"]]) {
        const noList = run(m, root, flags);
        expect(noList.status, `${flags} ${noList.out}`).toBe(2);
        expect(noList.out).toMatch(/SCANNER ERROR — scripts\/audit\/extension-setup-page-files-gate\.baseline\.json is missing/);
        expect(existsSync(join(root, m.LIST_REL)), `${flags} must not create the list`).toBe(false);
      }
      writeFile(join(root, m.LIST_REL), "{ not json");
      const unreadable = run(m, root);
      expect(unreadable.status, unreadable.out).toBe(2);
      expect(unreadable.out).toMatch(/is not a readable list/);
      writeFile(join(root, m.LIST_REL), JSON.stringify({ note: "n", items: { [AGENT]: { count: 1, items: ["src/setup-page.tsx"] } } }));
      for (const flags of [[], ["--report"], ["--write-baseline"]]) {
        const reasonless = run(m, root, flags);
        expect(reasonless.status, `${flags} ${reasonless.out}`).toBe(2);
        expect(reasonless.out).toMatch(/is not a readable list \(the entry "@example-org\/read-agent" has no reason\)/);
      }
      writeList(m, root, PAGE_ITEMS());
      expect(run(m, root).status).toBe(0);

      const workflow = packDir(root, "post-workflow");
      writeJson(join(workflow, "package.json"), { name: WORKFLOW });
      repin(root, "post-workflow", WORKFLOW);
      const kindless = run(m, root);
      expect(kindless.status, kindless.out).toBe(2);
      expect(kindless.out).toMatch(/the pinned pack @example-org\/post-workflow \(extensions\/example-org\/post-workflow\) has no readable cinatra\.kind/);

      writeFile(join(workflow, "package.json"), "{ not json");
      repin(root, "post-workflow", WORKFLOW);
      const badJson = run(m, root);
      expect(badJson.status, badJson.out).toBe(2);
      expect(badJson.out).toMatch(/SCANNER ERROR — extensions\/example-org\/post-workflow\/package\.json at the pinned commit is not JSON/);

      writeJson(join(workflow, "package.json"), { name: "@example-org/other-workflow", cinatra: { kind: "workflow" } });
      repin(root, "post-workflow", WORKFLOW);
      const renamed = run(m, root);
      expect(renamed.status, renamed.out).toBe(2);
      expect(renamed.out).toMatch(/names the package "@example-org\/other-workflow", not @example-org\/post-workflow/);
    },
    FIXTURE_TIMEOUT,
  );

  it(
    "fails closed: an absent extension tree, a pack not checked out, a pack not at its pin, a manifest missing at the pin",
    async () => {
      const m = await gate();
      expect(m.main, "the gate has no main").toBeTypeOf("function");
      const noTree = makeRoot(pagePacks());
      writeList(m, noTree, PAGE_ITEMS());
      rmSync(join(noTree, "extensions", "example-org", "post-workflow"), { recursive: true, force: true });
      const absent = run(m, noTree);
      expect(absent.status, absent.out).toBe(2);
      expect(absent.out).toMatch(/the pinned pack @example-org\/post-workflow is not checked out/);

      const offPin = makeRoot(pagePacks());
      writeList(m, offPin, PAGE_ITEMS());
      pin(offPin, WORKFLOW, "0".repeat(40));
      const unpinned = run(m, offPin);
      expect(unpinned.status, unpinned.out).toBe(2);
      expect(unpinned.out).toMatch(/SCANNER ERROR — extensions\/example-org\/post-workflow does not contain the pinned commit 0{40}/);

      const noManifest = makeRoot(pagePacks());
      writeList(m, noManifest, PAGE_ITEMS());
      rmSync(join(packDir(noManifest, "post-workflow"), "package.json"));
      repin(noManifest, "post-workflow", WORKFLOW);
      const missing = run(m, noManifest);
      expect(missing.status, missing.out).toBe(2);
      expect(missing.out).toMatch(/SCANNER ERROR — extensions\/example-org\/post-workflow\/package\.json is missing at the pinned commit/);

      const bare = makeRoot(pagePacks());
      writeList(m, bare, PAGE_ITEMS());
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
    const root = makeRoot(pagePacks());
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
      writeList(m, root, PAGE_ITEMS());
      commitAll(root, "seed the list");
      const seed = run(m, root, [], { ...PULL_REQUEST_RUN, FLOOR_BASE_FETCH: "0" });
      expect(seed.status, seed.out).toBe(0);
      expect(seed.out).toMatch(/holds neither scripts\/audit\/extension-setup-page-files-gate\.baseline\.json nor scripts\/audit\/extension-setup-page-files-gate\.mjs — this change introduces the gate/);
      const nameless = run(m, root, [], { GITHUB_EVENT_NAME: "pull_request", GITHUB_BASE_REF: "no-such-base-4532", FLOOR_BASE_FETCH: "0" });
      expect(nameless.status, nameless.out).toBe(1);
      expect(nameless.out).toMatch(/cannot be compared with the base[^\n]*Failing closed/);

      const gated = baseRepo(m, { withGate: true });
      writeList(m, gated.root, PAGE_ITEMS());
      const closed = run(m, gated.root, [], { EXTENSION_SETUP_PAGE_FILES_BASE: gated.base });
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
      const { root, base } = baseRepo(m, { list: PAGE_ITEMS(), withGate: true });
      writeFile(join(packDir(root, "post-workflow"), "src/setup-page.tsx"), PAGE);
      repin(root, "post-workflow", WORKFLOW);
      const grown = PAGE_ITEMS();
      grown[WORKFLOW] = { count: 1, items: ["src/setup-page.tsx"], reason: REASON };
      writeList(m, root, grown);
      const grew = run(m, root, [], { EXTENSION_SETUP_PAGE_FILES_BASE: base });
      expect(grew.status, grew.out).toBe(1);
      expect(grew.out).toMatch(/GREW against the base[\s\S]*@example-org\/post-workflow: src\/setup-page\.tsx \(the base does not hold it\)/);

      commitAll(root, "head");
      const pr = m.checkRecord({ repoRoot: root, env: { ...NO_BASE, ...PULL_REQUEST_RUN, FLOOR_BASE_FETCH: "0" } });
      expect(pr.fresh).toEqual([]);
      expect(pr.stale).toEqual([]);
      expect(pr.guard.ok, pr.guard.lines.join("\n")).toBe(false);
      expect(pr.guard.status).toBe("grew");
      expect(pr.guard.growth).toEqual(["@example-org/post-workflow: src/setup-page.tsx (the base does not hold it)"]);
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
    "no package of a kind other than connector ships a setup or settings page file beyond the committed list, and the list holds no stale item",
    async () => {
      const m = await gate();
      if (REAL_TREE_EMPTY) {
        throw new Error("the extension tree is not materialized on a CI run; clone it back before the root suite");
      }
      const { fresh, stale, guard } = m.checkRecord({ repoRoot: REAL_ROOT, env: process.env });
      expect(fresh, "a package of a kind other than connector ships a setup or settings page file the list does not hold").toEqual([]);
      expect(stale, "a recorded item is gone; shrink the list with --write-baseline").toEqual([]);
      expect(guard.ok, guard.lines.join("\n")).toBe(true);
      if (["pull_request", "pull_request_target"].includes(process.env.GITHUB_EVENT_NAME ?? "")) {
        expect(guard.status, "a pull request's run compares the list with its base").not.toBe("no-base");
      }
    },
    RECORD_TIMEOUT,
  );
});
