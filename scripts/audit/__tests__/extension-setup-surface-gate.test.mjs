// extension-setup-surface-gate tests (cinatra#4532, rule 8).
//
// The gate module is imported inside each test, so a checkout without it fails
// every case by an assertion rather than failing to load. The fixture packs
// live under a temporary directory, in an `example-org` scope folder; each is
// a git repository of its own, and the locks pin each to a commit, as the CI
// clone makes them. The last block is the TEST OF RECORD: it runs the gate's
// own scan over the real pinned tree and holds the committed list against it,
// and on a pull request's run the list against the base, so the root suite
// refuses a new or stale item on every pull request.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { NO_PULL_REQUEST_RUN, PULL_REQUEST_RUN } from "./floor-base-fixture.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REAL_ROOT = resolve(HERE, "..", "..", "..");
const GATE_SOURCE = join(HERE, "..", "extension-setup-surface-gate.mjs");
const RECORD_TIMEOUT = 120_000;
const FIXTURE_TIMEOUT = 60_000;

async function gate() {
  try {
    return await import("../extension-setup-surface-gate.mjs");
  } catch (err) {
    expect.fail(`the extension setup surface gate module does not load: ${err?.message ?? err}`);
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
/** Write the manifest of the pack at `dir`, commit it and pin `name` to that commit. */
function remanifest(root, dir, packageJson) {
  writeJson(join(packDir(root, dir), "package.json"), packageJson);
  pin(root, packageJson.name, commitAll(packDir(root, dir), "change"));
}

/** packs: dir -> { packageJson, files: { rel: text } }, each committed in its own git repository and pinned to that commit. */
function makeRoot(packs) {
  const root = mkdtempSync(join(tmpdir(), "extension-setup-surface-"));
  temps.push(root);
  const shas = new Map();
  for (const [dir, pack] of Object.entries(packs)) {
    const base = packDir(root, dir);
    writeJson(join(base, "package.json"), pack.packageJson);
    for (const [rel, text] of Object.entries(pack.files ?? {})) writeFile(join(base, rel), text);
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

const NO_BASE = { GITHUB_EVENT_NAME: "", GITHUB_BASE_REF: "", EXTENSION_SETUP_SURFACE_BASE: "" };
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
const NOTE_ARTIFACT = "@example-org/note-artifact";
const MAIL_CONNECTOR = "@example-org/mail-connector";
const ODD_CONNECTOR = "@example-org/odd-connector";

const SCHEMA = { fields: [{ kind: "secret", key: "apiKey", label: "API key" }] };

const surfacePacks = () => ({
  // Items: both keys in an agent; a bundled-react surface in an artifact.
  "read-agent": { packageJson: { name: AGENT, cinatra: { kind: "agent", uiSurface: "schema-config", configSchema: SCHEMA } }, files: { "cinatra/oas.json": "{}\n" } },
  "note-artifact": { packageJson: { name: NOTE_ARTIFACT, cinatra: { kind: "artifact", uiSurface: "bundled-react" } } },
  // Not items: no key; `null` values, which declare nothing in the product.
  "pick-skill": { packageJson: { name: SKILL, cinatra: { kind: "skill" } } },
  "post-workflow": { packageJson: { name: WORKFLOW, cinatra: { kind: "workflow", uiSurface: null, configSchema: null } } },
  // A connector pack is not read, not even a value of a form the gate does not read.
  "mail-connector": { packageJson: { name: MAIL_CONNECTOR, cinatra: { kind: "connector", uiSurface: "schema-config", configSchema: SCHEMA } } },
  "odd-connector": { packageJson: { name: ODD_CONNECTOR, cinatra: { kind: "connector", uiSurface: 7, configSchema: "x" } } },
});
const SURFACE_ITEMS = () => ({
  [AGENT]: { count: 2, items: ["cinatra.configSchema", "cinatra.uiSurface"] },
  [NOTE_ARTIFACT]: { count: 1, items: ["cinatra.uiSurface"] },
});
const SURFACE_SUMMARY = /3 setupSurfaces in 2 package\(s\) over 6 pinned package\(s\)/;

describe("the rule", () => {
  it("counts a declared cinatra.uiSurface and a cinatra.configSchema object in a pack of any kind but connector; nothing else", async () => {
    const m = await gate();
    expect(m.setupSurfaceItems, "the gate has no setupSurfaceItems").toBeTypeOf("function");
    const items = (kind, cinatra) => m.setupSurfaceItems(kind, { name: "x", cinatra });
    for (const kind of ["agent", "skill", "workflow", "artifact", "something-new"]) {
      for (const uiSurface of ["schema-config", "bundled-react"]) expect(items(kind, { kind, uiSurface }), `${kind} ${uiSurface}`).toEqual(["cinatra.uiSurface"]);
      for (const configSchema of [SCHEMA, {}]) expect(items(kind, { kind, configSchema }), `${kind} ${JSON.stringify(configSchema)}`).toEqual(["cinatra.configSchema"]);
      expect(items(kind, { kind, uiSurface: "schema-config", configSchema: SCHEMA }), kind).toEqual(["cinatra.configSchema", "cinatra.uiSurface"]);
      expect(items(kind, { kind }), kind).toEqual([]);
      expect(items(kind, { kind, uiSurface: null, configSchema: null }), kind).toEqual([]);
      // Fields outside the two keys are not read: a stray top-level key, another block's field of the same name.
      expect(items(kind, { kind, views: { uiSurface: "schema-config" }, artifact: { configSchema: SCHEMA } }), kind).toEqual([]);
    }
    // A connector pack is never read.
    for (const uiSurface of ["schema-config", "bundled-react", "x", 1, null]) expect(items("connector", { kind: "connector", uiSurface, configSchema: uiSurface })).toEqual([]);
    // The kind is spelled exactly.
    expect(items("Connector", { kind: "Connector", uiSurface: "schema-config" })).toEqual(["cinatra.uiSurface"]);
  });

  it("reports a form it does not read, in another kind's pack, as a scanner error naming the package", async () => {
    const m = await gate();
    expect(m.setupSurfaceItems, "the gate has no setupSurfaceItems").toBeTypeOf("function");
    for (const uiSurface of ["", "Schema-Config", "custom", 1, true, [], {}]) {
      expect(() => m.setupSurfaceItems("agent", { cinatra: { uiSurface } }, "pack/package.json"), JSON.stringify(uiSurface)).toThrow(
        /^form not read yet: pack\/package\.json: cinatra\.uiSurface of a pack of kind "agent" is not "schema-config" or "bundled-react"$/,
      );
    }
    for (const configSchema of ["x", 1, false, [], [SCHEMA]]) {
      expect(() => m.setupSurfaceItems("skill", { cinatra: { configSchema } }, "pack/package.json"), JSON.stringify(configSchema)).toThrow(
        /^form not read yet: pack\/package\.json: cinatra\.configSchema of a pack of kind "skill" is not an object$/,
      );
    }
    expect(() => m.setupSurfaceItems("workflow", { cinatra: { configSchema: [] } })).toThrow(m.ScannerError);
  });

  it("names no package of today: no key of the real list appears in the gate's source", async () => {
    const m = await gate();
    const listPath = join(REAL_ROOT, m.LIST_REL);
    expect(existsSync(listPath), "the real list exists").toBe(true);
    const list = m.parseList(readFileSync(listPath, "utf8"));
    const source = readFileSync(GATE_SOURCE, "utf8");
    for (const key of Object.keys(list)) expect(source.includes(key), key).toBe(false);
  });
});

describe("the gate over a fixture tree", () => {
  it(
    "fails for a setup surface declared outside a connector package until it is recorded; connector packs and other fields are not read",
    async () => {
      const m = await gate();
      expect(m.main, "the gate has no main").toBeTypeOf("function");
      const root = makeRoot(surfacePacks());
      writeList(m, root, {});
      const res = run(m, root);
      expect(res.status, res.out).toBe(1);
      expect(res.out).toContain(
        [
          "[extension-setup-surface] FAIL — items the list does not hold (a package of a kind other than connector declares no setup surface):",
          "  + @example-org/note-artifact: cinatra.uiSurface",
          "  + @example-org/read-agent: cinatra.configSchema",
          "  + @example-org/read-agent: cinatra.uiSurface",
          "",
        ].join("\n"),
      );
      expect(res.out).not.toMatch(/pick-skill|post-workflow|mail-connector|odd-connector/);
      const report = run(m, root, ["--report"]);
      expect(report.status).toBe(0);
      expect(report.out).toMatch(SURFACE_SUMMARY);
      expect(report.out).toContain("  @example-org/read-agent: 2\n    cinatra.configSchema\n    cinatra.uiSurface\n");

      writeList(m, root, SURFACE_ITEMS());
      const ok = run(m, root);
      expect(ok.status, ok.out).toBe(0);
      expect(ok.out).toMatch(SURFACE_SUMMARY);
    },
    FIXTURE_TIMEOUT,
  );

  it(
    "reads the pinned commit only; a form not read yet is a scanner error naming the package; a gone item is stale; the list only shrinks",
    async () => {
      const m = await gate();
      expect(m.main, "the gate has no main").toBeTypeOf("function");
      const root = makeRoot(surfacePacks());
      writeList(m, root, SURFACE_ITEMS());
      expect(run(m, root).status).toBe(0);
      const skill = packDir(root, "pick-skill");
      const skillSurface = { name: SKILL, cinatra: { kind: "skill", configSchema: SCHEMA } };

      // The pinned commit decides: a later commit counts only once the lock moves to it; the working tree and the index are never read.
      writeJson(join(skill, "package.json"), skillSurface);
      expect(run(m, root).status).toBe(0);
      git(skill, "add", "-A");
      expect(run(m, root).status).toBe(0);
      const lateSha = commitAll(skill, "late");
      expect(run(m, root).status).toBe(0);
      pin(root, SKILL, lateSha);
      const moved = run(m, root);
      expect(moved.status, moved.out).toBe(1);
      expect(moved.out).toMatch(/items the list does not hold[^\n]*\n {2}\+ @example-org\/pick-skill: cinatra\.configSchema\n/);
      // --write-baseline never adds an item to an existing list.
      const refused = run(m, root, ["--write-baseline"]);
      expect(refused.status, refused.out).toBe(1);
      expect(refused.out).toMatch(/REFUSING --write-baseline — the list only shrinks:\n {2}\+ @example-org\/pick-skill: cinatra\.configSchema\n/);

      // A form not read yet is a scanner error that names the package, never a pass; --report reads it too.
      remanifest(root, "pick-skill", { name: SKILL, cinatra: { kind: "skill", uiSurface: "custom" } });
      const notRead = run(m, root);
      expect(notRead.status, notRead.out).toBe(2);
      expect(notRead.out).toMatch(/SCANNER ERROR — form not read yet: extensions\/example-org\/pick-skill\/package\.json at the pinned commit [0-9a-f]{40}: cinatra\.uiSurface of a pack of kind "skill" is not/);
      expect(run(m, root, ["--report"]).status).toBe(2);

      // A recorded item that is gone is stale; --write-baseline shrinks the list.
      remanifest(root, "pick-skill", { name: SKILL, cinatra: { kind: "skill" } });
      remanifest(root, "read-agent", { name: AGENT, cinatra: { kind: "agent", uiSurface: "schema-config" } });
      const stale = run(m, root);
      expect(stale.status, stale.out).toBe(1);
      expect(stale.out).toContain("recorded items that are gone (shrink the list: --write-baseline):\n  - @example-org/read-agent: cinatra.configSchema\n");
      expect(run(m, root, ["--write-baseline"]).status).toBe(0);
      const shrunk = m.parseList(readFileSync(join(root, m.LIST_REL), "utf8"));
      expect(Object.keys(shrunk).sort()).toEqual([NOTE_ARTIFACT, AGENT]);
      expect(run(m, root).status).toBe(0);
    },
    FIXTURE_TIMEOUT,
  );

  it(
    "fails closed: a missing list, an unreadable list, a pinned pack that is not checked out, a manifest without a kind",
    async () => {
      const m = await gate();
      expect(m.main, "the gate has no main").toBeTypeOf("function");
      const root = makeRoot(surfacePacks());
      const missing = run(m, root);
      expect(missing.status, missing.out).toBe(2);
      expect(missing.out).toMatch(/SCANNER ERROR — scripts\/audit\/extension-setup-surface-gate\.baseline\.json is missing/);
      writeFile(join(root, m.LIST_REL), "{ not json");
      const unreadable = run(m, root);
      expect(unreadable.status, unreadable.out).toBe(2);
      expect(unreadable.out).toMatch(/is not a readable list/);
      writeList(m, root, SURFACE_ITEMS());
      remanifest(root, "post-workflow", { name: WORKFLOW });
      const kindless = run(m, root);
      expect(kindless.status, kindless.out).toBe(2);
      expect(kindless.out).toMatch(/the pinned pack @example-org\/post-workflow \(extensions\/example-org\/post-workflow\) has no readable cinatra\.kind/);
      const noTree = makeRoot(surfacePacks());
      writeList(m, noTree, SURFACE_ITEMS());
      rmSync(join(noTree, "extensions", "example-org", "post-workflow"), { recursive: true, force: true });
      const absent = run(m, noTree);
      expect(absent.status, absent.out).toBe(2);
      expect(absent.out).toMatch(/the pinned pack @example-org\/post-workflow is not checked out/);
      const bare = makeRoot(surfacePacks());
      writeList(m, bare, SURFACE_ITEMS());
      rmSync(join(bare, "extensions"), { recursive: true, force: true });
      const noExtensions = run(m, bare);
      expect(noExtensions.status, noExtensions.out).toBe(2);
      expect(noExtensions.out).toMatch(/SCANNER ERROR — no extensions\/ tree/);
    },
    FIXTURE_TIMEOUT,
  );
});

describe("the list against the base", () => {
  /** A fixture root that is a git repository of its own: `base` commits the given list (or none) and, with `withGate`, a stand-in of this script. */
  function baseRepo(m, { list, withGate = false }) {
    const root = makeRoot(surfacePacks());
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
      writeList(m, root, SURFACE_ITEMS());
      commitAll(root, "seed the list");
      const seed = run(m, root, [], { ...PULL_REQUEST_RUN, FLOOR_BASE_FETCH: "0" });
      expect(seed.status, seed.out).toBe(0);
      expect(seed.out).toMatch(/holds neither scripts\/audit\/extension-setup-surface-gate\.baseline\.json nor scripts\/audit\/extension-setup-surface-gate\.mjs — this change introduces the gate/);
      const nameless = run(m, root, [], { GITHUB_EVENT_NAME: "pull_request", GITHUB_BASE_REF: "no-such-base-4532", FLOOR_BASE_FETCH: "0" });
      expect(nameless.status, nameless.out).toBe(1);
      expect(nameless.out).toMatch(/cannot be compared with the base[^\n]*Failing closed/);

      const gated = baseRepo(m, { withGate: true });
      writeList(m, gated.root, SURFACE_ITEMS());
      const closed = run(m, gated.root, [], { EXTENSION_SETUP_SURFACE_BASE: gated.base });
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
      const { root, base } = baseRepo(m, { list: SURFACE_ITEMS(), withGate: true });
      remanifest(root, "post-workflow", { name: WORKFLOW, cinatra: { kind: "workflow", uiSurface: "bundled-react" } });
      const grown = SURFACE_ITEMS();
      grown[WORKFLOW] = { count: 1, items: ["cinatra.uiSurface"] };
      writeList(m, root, grown);
      const grew = run(m, root, [], { EXTENSION_SETUP_SURFACE_BASE: base });
      expect(grew.status, grew.out).toBe(1);
      expect(grew.out).toMatch(/GREW against the base[\s\S]*@example-org\/post-workflow: cinatra\.uiSurface \(the base does not hold it\)/);

      commitAll(root, "head");
      const pr = m.checkRecord({ repoRoot: root, env: { ...NO_BASE, ...PULL_REQUEST_RUN, FLOOR_BASE_FETCH: "0" } });
      expect(pr.fresh).toEqual([]);
      expect(pr.stale).toEqual([]);
      expect(pr.guard.ok, pr.guard.lines.join("\n")).toBe(false);
      expect(pr.guard.status).toBe("grew");
      expect(pr.guard.growth).toEqual(["@example-org/post-workflow: cinatra.uiSurface (the base does not hold it)"]);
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
    "no package of a kind other than connector declares a setup surface beyond the committed list, and the list holds no stale item",
    async () => {
      const m = await gate();
      if (REAL_TREE_EMPTY) {
        throw new Error("the extension tree is not materialized on a CI run; clone it back before the root suite");
      }
      const { fresh, stale, guard } = m.checkRecord({ repoRoot: REAL_ROOT, env: process.env });
      expect(fresh, "a package of a kind other than connector declares a setup surface the list does not hold").toEqual([]);
      expect(stale, "a recorded item is gone; shrink the list with --write-baseline").toEqual([]);
      expect(guard.ok, guard.lines.join("\n")).toBe(true);
      if (["pull_request", "pull_request_target"].includes(process.env.GITHUB_EVENT_NAME ?? "")) {
        expect(guard.status, "a pull request's run compares the list with its base").not.toBe("no-base");
      }
    },
    RECORD_TIMEOUT,
  );
});
