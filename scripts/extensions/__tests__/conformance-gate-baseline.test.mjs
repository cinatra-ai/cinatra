// Core's own run of the shared extension check enforces (cinatra#3828).
//
// The check's module is imported inside each test, so a checkout without the
// new exports fails each case by an assertion. Fixture packages and lists are
// made up and live under a temporary directory. No test reads the CI
// environment or the real base: the comparison with the base runs in CI in
// the "Border floors — base guard" step of gates.yml.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { makeFloorRepo } from "../../audit/__tests__/floor-base-fixture.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..", "..");
const WORKFLOW = join(REPO_ROOT, ".github", "workflows", "extension-conformance-gate.yml");
const GATES = join(REPO_ROOT, ".github", "workflows", "gates.yml");
const LIST_REL = "scripts/audit/extension-conformance-known-findings.json";
const SCRIPT_REL = "scripts/extensions/conformance-gate.mjs";
const LIST = join(REPO_ROOT, ...LIST_REL.split("/"));
const TIMEOUT = 60_000;

async function gate() {
  try {
    return await import("../conformance-gate.mjs");
  } catch (err) {
    expect.fail(`the conformance check module does not load: ${err?.message ?? err}`);
  }
}

const temps = [];
afterAll(() => {
  for (const t of temps) rmSync(t, { recursive: true, force: true });
});

const AGENT = "@example-org/sample-agent";
const HOST_RUN_KEY = "roles.host-run-code-declared-in-agent::package.json";
const MIGRATIONS_DIR_KEY = "roles.migrations-dir-declared-in-agent::package.json";

/** A made-up agent package; with `tool`, its manifest declares a tool module (one blocking finding); with `migrationsDir`, a migrations directory. */
function agentPackage({ tool, migrationsDir }) {
  const root = mkdtempSync(join(tmpdir(), "conformance-baseline-"));
  temps.push(root);
  const cinatra = { kind: "agent", apiVersion: "cinatra.ai/v1", dependencies: [] };
  if (tool) cinatra.tools = [{ name: "lookup", module: "./cinatra/tools/lookup.json" }];
  if (migrationsDir !== undefined) cinatra.migrationsDir = migrationsDir;
  const files = {
    "package.json": JSON.stringify({ name: AGENT, version: "0.0.1", license: "Apache-2.0", files: ["cinatra"], cinatra }),
    "README.md": "# Sample agent\n",
    "cinatra/oas.json": JSON.stringify({ ok: true }),
  };
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

describe("core's run enforces", () => {
  it("the core workflow sets CONFORMANCE_ENFORCE to \"1\"", () => {
    const text = readFileSync(WORKFLOW, "utf8");
    expect(text).toContain('CONFORMANCE_ENFORCE: "1"');
    expect(text).not.toContain('CONFORMANCE_ENFORCE: "0"');
  });

  it("every entry of the list names the issue that removes it, and an entry that names none is refused", async () => {
    const m = await gate();
    expect(m.parseBaseline, "the check exports parseBaseline").toBeTypeOf("function");
    expect(m.BASELINE_REL).toBe(LIST_REL);
    const list = m.parseBaseline(readFileSync(LIST, "utf8"));
    expect(Object.keys(list).length).toBeGreaterThan(0);
    for (const [pkg, entries] of Object.entries(list)) {
      for (const [key, issue] of Object.entries(entries)) {
        expect(issue, `${pkg}: ${key}`).toMatch(/^[a-z0-9][a-z0-9-]*#[1-9][0-9]*$/);
      }
    }
    expect(() => m.parseBaseline(JSON.stringify({ [AGENT]: { [HOST_RUN_KEY]: "" } }))).toThrow(/names no issue/);
    expect(() => m.parseBaseline(JSON.stringify({ [AGENT]: { [HOST_RUN_KEY]: "soon" } }))).toThrow(/names no issue/);
    expect(() => m.parseBaseline(JSON.stringify({ [AGENT]: [HOST_RUN_KEY] }))).toThrow();
  });
});

describe("the list in the run", () => {
  it("a recorded finding is KNOWN and the package conforms", async () => {
    const m = await gate();
    expect(m.parseBaseline, "the check exports parseBaseline").toBeTypeOf("function");
    const pkg = agentPackage({ tool: true });
    const result = m.runConformanceGate({ packageDir: pkg, sdkRoot: REPO_ROOT, baseline: { [AGENT]: { [HOST_RUN_KEY]: "example#1" } } });
    expect(result.blocking).toEqual([]);
    expect(result.conform).toBe(true);
    expect(result.known.map((f) => `${f.rule}::${f.file}`)).toEqual([HOST_RUN_KEY]);
    expect(result.known[0].detail).toContain("example#1");
  });

  it("a finding the list does not record fails, also when the list records others", async () => {
    const m = await gate();
    expect(m.parseBaseline, "the check exports parseBaseline").toBeTypeOf("function");
    const pkg = agentPackage({ tool: true });
    const other = { "@example-org/other-agent": { [HOST_RUN_KEY]: "example#1" } };
    const result = m.runConformanceGate({ packageDir: pkg, sdkRoot: REPO_ROOT, baseline: other });
    expect(result.conform).toBe(false);
    expect(result.blocking.map((f) => `${f.rule}::${f.file}`)).toEqual([HOST_RUN_KEY]);
    expect(result.known).toEqual([]);
  });

  it("a package recorded for a tool module that also declares cinatra.migrationsDir fails: the recorded tool finding does not cover it", async () => {
    const m = await gate();
    const pkg = agentPackage({ tool: true, migrationsDir: "./migrations" });
    const result = m.runConformanceGate({ packageDir: pkg, sdkRoot: REPO_ROOT, baseline: { [AGENT]: { [HOST_RUN_KEY]: "example#1" } } });
    expect(result.conform).toBe(false);
    expect(result.blocking.map((f) => `${f.rule}::${f.file}`)).toEqual([MIGRATIONS_DIR_KEY]);
    // control: the recorded tool-module finding stays KNOWN
    expect(result.known.map((f) => `${f.rule}::${f.file}`)).toEqual([HOST_RUN_KEY]);
  });

  it("a recorded entry whose finding is gone fails and says to remove the entry; an empty list leaves the package alone", async () => {
    const m = await gate();
    expect(m.parseBaseline, "the check exports parseBaseline").toBeTypeOf("function");
    const pkg = agentPackage({ tool: false });
    const result = m.runConformanceGate({ packageDir: pkg, sdkRoot: REPO_ROOT, baseline: { [AGENT]: { [HOST_RUN_KEY]: "example#1" } } });
    expect(result.conform).toBe(false);
    expect(result.blocking).toHaveLength(1);
    expect(result.blocking[0].rule).toBe("baseline.recorded-finding-gone");
    expect(result.blocking[0].file).toBe("package.json");
    expect(result.blocking[0].detail).toContain("remove the entry from the list");
    // An extension repository's own run reads no list.
    const own = m.runConformanceGate({ packageDir: pkg, sdkRoot: REPO_ROOT, baseline: {} });
    expect(own.conform).toBe(true);
    expect(own.blocking).toEqual([]);
    // --strict ignores the list, its entries included.
    const strict = m.runConformanceGate({ packageDir: pkg, sdkRoot: REPO_ROOT, strict: true, baseline: { [AGENT]: { [HOST_RUN_KEY]: "example#1" } } });
    expect(strict.conform).toBe(true);
  });
});

describe("the list against the base", () => {
  const ONE = { [AGENT]: { [HOST_RUN_KEY]: "example#1" } };
  const TWO = { [AGENT]: { [HOST_RUN_KEY]: "example#1", "roles.ui-import-in-agent-skill-or-workflow::src/view.ts": "example#2" } };
  const NAMES_LIST = `const LIST = "${LIST_REL}";\n`;

  /** A fixture repository: `base` files at origin/main, the head list on top; compared with the base named by the check's own variable. */
  async function compare({ base, headList, ref = "origin/main" }) {
    const m = await gate();
    expect(m.checkBaselineAgainstBase, "the check exports checkBaselineAgainstBase").toBeTypeOf("function");
    const repo = makeFloorRepo({ base, head: { [LIST_REL]: headList } });
    temps.push(repo.root);
    const env = { GITHUB_EVENT_NAME: "", GITHUB_BASE_REF: "", [m.BASELINE_BASE_VAR]: ref };
    return m.checkBaselineAgainstBase({ repoRoot: repo.root, env, headList: m.parseBaseline(JSON.stringify(headList)) });
  }

  it(
    "a list with an entry the base does not hold fails; a shrunk or emptied list passes",
    async () => {
      const grew = await compare({ base: { [LIST_REL]: ONE, [SCRIPT_REL]: NAMES_LIST }, headList: TWO });
      expect(grew.ok, grew.lines.join("\n")).toBe(false);
      expect(grew.status).toBe("grew");
      expect(grew.growth).toEqual([`${AGENT}: roles.ui-import-in-agent-skill-or-workflow::src/view.ts (the base does not hold it)`]);
      const shrunk = await compare({ base: { [LIST_REL]: TWO, [SCRIPT_REL]: NAMES_LIST }, headList: ONE });
      expect(shrunk.ok, shrunk.lines.join("\n")).toBe(true);
      expect(shrunk.status).toBe("held");
      const emptied = await compare({ base: { [LIST_REL]: ONE, [SCRIPT_REL]: NAMES_LIST }, headList: {} });
      expect(emptied.ok, emptied.lines.join("\n")).toBe(true);
    },
    TIMEOUT,
  );

  it(
    "a base with neither the list nor a script that names it is the introducing change; a base whose script names the list but lacks it fails closed; a base that does not resolve fails closed",
    async () => {
      const seed = await compare({ base: { [SCRIPT_REL]: "// the check, naming no list\n" }, headList: TWO });
      expect(seed.ok, seed.lines.join("\n")).toBe(true);
      expect(seed.lines.join("\n")).toContain("the introducing change");
      const noScript = await compare({ base: { "README.md": "x\n" }, headList: TWO });
      expect(noScript.ok, noScript.lines.join("\n")).toBe(true);
      const lost = await compare({ base: { [SCRIPT_REL]: NAMES_LIST }, headList: ONE });
      expect(lost.ok, lost.lines.join("\n")).toBe(false);
      expect(lost.status).toBe("unreadable");
      const nowhere = await compare({ base: { [LIST_REL]: ONE, [SCRIPT_REL]: NAMES_LIST }, headList: ONE, ref: "no-such-base-3828" });
      expect(nowhere.ok, nowhere.lines.join("\n")).toBe(false);
      expect(nowhere.status).toBe("unreadable");
    },
    TIMEOUT,
  );

  it("CI runs the comparison in the Border floors step of gates.yml with that step's base", () => {
    const text = readFileSync(GATES, "utf8");
    const at = text.indexOf("- name: Border floors — base guard");
    expect(at, "the Border floors step is in gates.yml").toBeGreaterThan(-1);
    const step = text.slice(at, text.indexOf("- name:", at + 10));
    expect(step).toContain('export CONFORMANCE_BASELINE_BASE="$base"');
    expect(step).toContain("node scripts/extensions/conformance-gate.mjs --list-against-base || status=1");
  });
});
