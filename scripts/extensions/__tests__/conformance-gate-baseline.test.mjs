// Core's own run of the shared extension check enforces (cinatra#3828).
//
// The check's module is imported inside each test, so a checkout without the
// new exports fails each case by an assertion. Fixture packages are made up
// and live under a temporary directory. The last block is the TEST OF RECORD:
// on a pull request's run it compares the committed list with the base
// branch's copy, so the root suite refuses a list that grew once the base
// enforces.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { makeFloorRepo, NO_PULL_REQUEST_RUN, PULL_REQUEST_RUN, UNREADABLE_BASE_RUN } from "../../audit/__tests__/floor-base-fixture.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..", "..");
const WORKFLOW = join(REPO_ROOT, ".github", "workflows", "extension-conformance-gate.yml");
const LIST = join(REPO_ROOT, "scripts", "extensions", "conformance-gate.baseline.json");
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

/** A made-up agent package; with `tool`, its manifest declares a tool module (one blocking finding). */
function agentPackage({ tool }) {
  const root = mkdtempSync(join(tmpdir(), "conformance-baseline-"));
  temps.push(root);
  const cinatra = { kind: "agent", apiVersion: "cinatra.ai/v1", dependencies: [] };
  if (tool) cinatra.tools = [{ name: "lookup", module: "./cinatra/tools/lookup.json" }];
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
  it("the core workflow sets CONFORMANCE_ENFORCE to \"1\"", async () => {
    const m = await gate();
    const text = readFileSync(WORKFLOW, "utf8");
    expect(text).toContain('CONFORMANCE_ENFORCE: "1"');
    expect(text).not.toContain('CONFORMANCE_ENFORCE: "0"');
    expect(m.workflowEnforces, "the check exports workflowEnforces").toBeTypeOf("function");
    expect(m.workflowEnforces(text)).toBe(true);
    expect(m.workflowEnforces('    env:\n      CONFORMANCE_ENFORCE: "0"\n')).toBe(false);
  });

  it("every entry of the list names the issue that removes it, and an entry that names none is refused", async () => {
    const m = await gate();
    expect(m.parseBaseline, "the check exports parseBaseline").toBeTypeOf("function");
    const list = m.parseBaseline(readFileSync(LIST, "utf8"));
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
  const LIST_REL = "scripts/extensions/conformance-gate.baseline.json";
  const WORKFLOW_REL = ".github/workflows/extension-conformance-gate.yml";
  const workflowText = (value) => `jobs:\n  check:\n    env:\n      CONFORMANCE_ENFORCE: "${value}"\n`;
  const ONE = { [AGENT]: { [HOST_RUN_KEY]: "example#1" } };
  const TWO = { [AGENT]: { [HOST_RUN_KEY]: "example#1", "roles.ui-import-in-agent-skill-or-workflow::src/view.ts": "example#2" } };

  async function compare({ baseWorkflow, baseList, headList, env = PULL_REQUEST_RUN }) {
    const m = await gate();
    expect(m.checkBaselineAgainstBase, "the check exports checkBaselineAgainstBase").toBeTypeOf("function");
    const base = { [LIST_REL]: baseList };
    if (baseWorkflow !== undefined) base[WORKFLOW_REL] = workflowText(baseWorkflow);
    const repo = makeFloorRepo({ base, head: { [LIST_REL]: headList } });
    temps.push(repo.root);
    return m.checkBaselineAgainstBase({ repoRoot: repo.root, env: { ...env, FLOOR_BASE_FETCH: "0" }, headList: m.parseBaseline(JSON.stringify(headList)) });
  }

  it(
    "once the base enforces, a list with a new entry fails and a shrunk list passes",
    async () => {
      const grew = await compare({ baseWorkflow: "1", baseList: ONE, headList: TWO });
      expect(grew.ok, grew.lines.join("\n")).toBe(false);
      expect(grew.status).toBe("grew");
      expect(grew.growth).toEqual([`${AGENT}: roles.ui-import-in-agent-skill-or-workflow::src/view.ts (the base does not hold it)`]);
      const shrunk = await compare({ baseWorkflow: "1", baseList: TWO, headList: ONE });
      expect(shrunk.ok, shrunk.lines.join("\n")).toBe(true);
      expect(shrunk.status).toBe("held");
      const emptied = await compare({ baseWorkflow: "1", baseList: ONE, headList: {} });
      expect(emptied.ok, emptied.lines.join("\n")).toBe(true);
    },
    TIMEOUT,
  );

  it(
    "while the base does not enforce, the list may hold new entries; a base without the workflow counts as enforcing; an unreadable base fails closed",
    async () => {
      const seed = await compare({ baseWorkflow: "0", baseList: {}, headList: TWO });
      expect(seed.ok, seed.lines.join("\n")).toBe(true);
      expect(seed.lines.join("\n")).toContain("does not enforce");
      const noWorkflow = await compare({ baseWorkflow: undefined, baseList: {}, headList: ONE });
      expect(noWorkflow.ok, noWorkflow.lines.join("\n")).toBe(false);
      expect(noWorkflow.status).toBe("grew");
      const unreadable = await compare({ baseWorkflow: "1", baseList: ONE, headList: ONE, env: UNREADABLE_BASE_RUN });
      expect(unreadable.ok).toBe(false);
      expect(unreadable.status).toBe("unreadable");
      const push = await compare({ baseWorkflow: "1", baseList: ONE, headList: TWO, env: NO_PULL_REQUEST_RUN });
      expect(push.status).toBe("no-base");
    },
    TIMEOUT,
  );
});

describe("the base on a push run", () => {
  const LIST_REL = "scripts/extensions/conformance-gate.baseline.json";
  const WORKFLOW_REL = ".github/workflows/extension-conformance-gate.yml";
  const ONE = { [AGENT]: { [HOST_RUN_KEY]: "example#1" } };
  const TWO = { [AGENT]: { [HOST_RUN_KEY]: "example#1", "roles.ui-import-in-agent-skill-or-workflow::src/view.ts": "example#2" } };
  const CI_PUSH = { CI: "true", GITHUB_EVENT_NAME: "push", GITHUB_BASE_REF: "", FLOOR_BASE_FETCH: "0" };

  it("the root suite step passes the computed base as CONFORMANCE_BASELINE_BASE", () => {
    const text = readFileSync(join(REPO_ROOT, ".github", "workflows", "build-image.yml"), "utf8");
    const at = text.indexOf("- name: Root Vitest suite (wholesale");
    expect(at, "the root suite step is in build-image.yml").toBeGreaterThan(-1);
    const step = text.slice(at, text.indexOf("- name:", at + 10));
    expect(step).toContain("CONFORMANCE_BASELINE_BASE: ${{ steps.base.outputs.base }}");
  });

  it(
    "a CI push run without a base is refused; with the base it compares and refuses a grown list; a local run without a base is not compared",
    async () => {
      const m = await gate();
      expect(m.checkBaselineAgainstBase, "the check exports checkBaselineAgainstBase").toBeTypeOf("function");
      const repo = makeFloorRepo({ base: { [LIST_REL]: ONE, [WORKFLOW_REL]: 'env:\n  CONFORMANCE_ENFORCE: "1"\n' }, head: { [LIST_REL]: TWO } });
      temps.push(repo.root);
      const headList = m.parseBaseline(JSON.stringify(TWO));
      const bare = await m.checkBaselineAgainstBase({ repoRoot: repo.root, env: CI_PUSH, headList });
      expect(bare.ok, bare.lines.join("\n")).toBe(false);
      expect(bare.lines.join("\n")).toContain("names no base");
      const based = await m.checkBaselineAgainstBase({ repoRoot: repo.root, env: { ...CI_PUSH, CONFORMANCE_BASELINE_BASE: "origin/main" }, headList });
      expect(based.ok, based.lines.join("\n")).toBe(false);
      expect(based.status).toBe("grew");
      const local = await m.checkBaselineAgainstBase({ repoRoot: repo.root, env: { GITHUB_EVENT_NAME: "", GITHUB_BASE_REF: "" }, headList });
      expect(local.status).toBe("no-base");
      expect(local.ok).toBe(true);
    },
    TIMEOUT,
  );
});

describe("test of record", () => {
  it(
    "the committed list does not grow against the base once the base enforces",
    async () => {
      const m = await gate();
      expect(m.checkBaselineAgainstBase, "the check exports checkBaselineAgainstBase").toBeTypeOf("function");
      const guard = await m.checkBaselineAgainstBase({ repoRoot: REPO_ROOT, env: process.env });
      expect(guard.ok, guard.lines.join("\n")).toBe(true);
      if (["pull_request", "pull_request_target"].includes(process.env.GITHUB_EVENT_NAME ?? "")) {
        expect(guard.status, "a pull request's run compares the list with its base").not.toBe("no-base");
      }
      if (process.env.CI) expect(guard.status, "a CI run compares the list with its base").not.toBe("no-base");
    },
    TIMEOUT,
  );
});
