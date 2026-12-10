// run-step-field-registry-gate tests (cinatra#5851).
//
// The gate module is imported inside each test, so a checkout without it fails
// every case by an assertion rather than failing to load. The fixtures are
// made-up screens written into a temporary directory; none is a file of the
// product. The last block is the TEST OF RECORD: it runs the gate's scan over
// the real tree and holds the committed list against it, and on a pull
// request's run the list against the base.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { NO_PULL_REQUEST_RUN, PULL_REQUEST_RUN } from "./floor-base-fixture.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REAL_ROOT = resolve(HERE, "..", "..", "..");
const RECORD_TIMEOUT = 120_000;
const FIXTURE_TIMEOUT = 60_000;

async function gate() {
  try {
    return await import("../run-step-field-registry-gate.mjs");
  } catch (err) {
    // red-first-expect: run step field registry gate module does not load
    expect.fail(`the run step field registry gate module does not load: ${err?.message ?? err}`);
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
const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
const commitAll = (cwd, msg) => {
  git(cwd, "add", "-A");
  git(cwd, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", msg, "--allow-empty");
  return git(cwd, "rev-parse", "HEAD").trim();
};

/** files: repo-relative path -> text, under a fresh temporary root (no git). */
function makeRoot(files) {
  const root = mkdtempSync(join(tmpdir(), "run-step-field-registry-"));
  temps.push(root);
  for (const [rel, text] of Object.entries(files)) writeFile(join(root, rel), text);
  return root;
}

const NO_BASE = { GITHUB_EVENT_NAME: "", GITHUB_BASE_REF: "", RUN_STEP_FIELD_REGISTRY_BASE: "" };
function run(m, root, args = [], env = {}) {
  const lines = [];
  const out = { log: (l) => lines.push(String(l)), error: (l) => lines.push(String(l)) };
  const status = m.main([...args, "--repo-root", root], { env: { ...NO_BASE, ...env }, out });
  return { status, out: `${lines.join("\n")}\n` };
}
const writeList = (m, root, items) => writeFile(join(root, m.LIST_REL), m.listDocument(items));
const entry = (...items) => ({ issue: "cinatra#5851", count: items.length, items });

// --- made-up screens ------------------------------------------------------

/** A run screen that draws the pending step through the field registry. */
const REGISTRY_SCREEN = `
import { fieldRendererRegistry } from "./field-renderer-registry";

export function PretendRunScreen({ gate }) {
  const entry = fieldRendererRegistry.resolve("__value__", gate.schema, { connectedApps: [] });
  const Renderer = entry?.renderer ?? null;
  return Renderer ? <Renderer schema={gate.schema} /> : null;
}
`;

/** A run screen that mounts the surface renderer and resolves nothing. */
const SURFACE_SCREEN = `
import { A2UiSurfaceRenderer } from "./a2ui-surface-renderer";

export function PretendSurfaceScreen({ frames, onAction }) {
  return <A2UiSurfaceRenderer frames={frames} onAction={onAction} />;
}
`;

/** A screen that mounts core's own lifecycle cards (review, publish) and resolves nothing. */
const LIFECYCLE_SCREEN = `
import { PretendArtifactReviewCard } from "./pretend-review-card";
import { PretendPublishDecisionCard } from "./pretend-publish-card";

export function PretendLifecycleScreen({ pause }) {
  if (pause.kind === "review") return <PretendArtifactReviewCard pause={pause} />;
  return <PretendPublishDecisionCard pause={pause} onConfirm={() => pause.confirm()} />;
}
`;

const SCREEN = "packages/pretend/src/pretend-run-screen.tsx";

describe("the reading", () => {
  it("a made-up screen that draws a step through the registry has an item; one that mounts the surface renderer has none", async () => {
    const m = await gate();
    expect(m.itemsOfSource, "the gate has no itemsOfSource").toBeTypeOf("function");
    expect(m.itemsOfSource("a.tsx", REGISTRY_SCREEN)).toEqual(["PretendRunScreen#1"]);
    expect(m.itemsOfSource("b.tsx", SURFACE_SCREEN)).toEqual([]);
  });

  it("a screen that mounts a lifecycle card and resolves nothing through the registry has no item", async () => {
    const m = await gate();
    expect(m.itemsOfSource("c.tsx", LIFECYCLE_SCREEN)).toEqual([]);
  });

  it("reads every form of reaching the registry the product can write", async () => {
    const m = await gate();
    const forms = {
      renamed: `import { fieldRendererRegistry as reg } from "@cinatra-ai/agents";\nexport function A() { return reg.resolve("f", {}, {}); }`,
      alias: `import { fieldRendererRegistry } from "./field-renderer-registry";\nconst r = fieldRendererRegistry;\nexport function A() { return r.resolve("f", {}, {}); }`,
      fallbackAlias: `import { fieldRendererRegistry } from "./field-renderer-registry";\nexport function A(p) { const r = p.registry ?? fieldRendererRegistry; return r.resolve("f", {}, {}); }`,
      namespace: `import * as agents from "@cinatra-ai/agents";\nexport function A() { return agents.fieldRendererRegistry.resolve("f", {}, {}); }`,
      destructured: `export async function A() { const { fieldRendererRegistry: reg } = await import("./field-renderer-registry"); return reg.resolve("f", {}, {}); }`,
      optional: `import { fieldRendererRegistry } from "./field-renderer-registry";\nexport function A() { return fieldRendererRegistry?.resolve("f", {}, {}); }`,
      element: `import { fieldRendererRegistry } from "./field-renderer-registry";\nexport function A() { return fieldRendererRegistry["resolve"]("f", {}, {}); }`,
      cast: `import { fieldRendererRegistry } from "./field-renderer-registry";\nexport function A() { return (fieldRendererRegistry as any).resolve("f", {}, {}); }`,
    };
    for (const [name, text] of Object.entries(forms)) expect(m.itemsOfSource(`${name}.tsx`, text), name).toEqual(["A#1"]);
    // A hook in a plain .ts module is read as well.
    expect(m.itemsOfSource("use-step.ts", forms.renamed)).toEqual(["A#1"]);
  });

  it("does not count what draws nothing or is another registry", async () => {
    const m = await gate();
    const text = `
import { fieldRendererRegistry } from "./field-renderer-registry";
import { agentUIOverrideRegistry } from "./agent-ui-override-registry";
import { resultRendererRegistry } from "./result-renderers";
export function A(id) {
  fieldRendererRegistry.register({ id, priority: 1, condition: () => true, renderer: () => null });
  const known = fieldRendererRegistry.list().some((e) => e.id === id);
  const view = resultRendererRegistry.resolve(id);
  const override = agentUIOverrideRegistry.resolve("STATE_SNAPSHOT", id);
  const other = somethingElse.resolve(id);
  return [known, view, override, other];
}
`;
    expect(m.itemsOfSource("a.tsx", text)).toEqual([]);
    // The registry's own module declares the registry and calls nothing on it.
    const own = `class Impl { resolve(n, s, c) { return null; } }\nexport const fieldRendererRegistry = new Impl();`;
    expect(m.itemsOfSource("field-renderer-registry.ts", own)).toEqual([]);
  });

  it("names each item by its enclosing scope and ordinal, never by a line", async () => {
    const m = await gate();
    const text = `
import { fieldRendererRegistry } from "./field-renderer-registry";
const atTop = fieldRendererRegistry.resolve("f", {}, {});
export function Panel(props) {
  const picked = (() => fieldRendererRegistry.resolve("f", {}, {}))();
  const onPick = useCallback(() => fieldRendererRegistry.resolve("g", {}, {}), []);
  return props.rows.map((row) => fieldRendererRegistry.resolve(row.name, {}, {}));
}
class Card { render() { return fieldRendererRegistry.resolve("f", {}, {}); } }
`;
    expect(m.itemsOfSource("p.tsx", text)).toEqual(["(module)#1", "Panel.picked#1", "Panel.onPick#1", "Panel#1", "Card.render#1"]);
  });

  it("moving unrelated lines in a recorded file does not change its items", async () => {
    const m = await gate();
    const before = m.itemsOfSource("a.tsx", REGISTRY_SCREEN);
    const moved = `// a new header comment\nimport { useState } from "react";\n\nexport const OTHER = 1;\n${REGISTRY_SCREEN.replace(
      "  const Renderer",
      "  const [open] = useState(false);\n\n\n  const Renderer",
    )}\nexport function Unrelated() { return OTHER; }\n`;
    expect(m.itemsOfSource("a.tsx", moved)).toEqual(before);
  });

  it("reads source files under src/ and packages/*/src/ and leaves out tests, fixtures and declarations", async () => {
    const m = await gate();
    for (const rel of ["src/app/x/page.tsx", "src/components/x.tsx", "packages/agents/src/x.ts", "packages/agents/src/sub/x.jsx"]) expect(m.isScanFile(rel), rel).toBe(true);
    for (const rel of [
      "packages/agents/src/x.test.tsx",
      "packages/agents/src/__tests__/x.tsx",
      "packages/agents/src/__fixtures__/x.tsx",
      "src/lib/x.d.ts",
      "scripts/x.mjs",
      "packages/agents/x.tsx",
      "packages/agents/src/node_modules/y/x.tsx",
      "packages/agents/src/x.css",
    ]) {
      expect(m.isScanFile(rel), rel).toBe(false);
    }
  });
});

describe("the gate over a fixture tree", () => {
  it(
    "a new screen that draws a step through the registry fails as a new item; a surface screen and a lifecycle screen do not",
    async () => {
      const m = await gate();
      const root = makeRoot({
        "packages/pretend/src/pretend-surface-screen.tsx": SURFACE_SCREEN,
        "packages/pretend/src/pretend-lifecycle-screen.tsx": LIFECYCLE_SCREEN,
        "packages/pretend/src/__tests__/pretend.test.tsx": REGISTRY_SCREEN,
      });
      writeList(m, root, {});
      const clean = run(m, root);
      expect(clean.status, clean.out).toBe(0);
      expect(clean.out).toMatch(/OK — 0 registry resolution\(s\) in 0 file\(s\) over 2 file\(s\) read/);

      writeFile(join(root, SCREEN), REGISTRY_SCREEN);
      const added = run(m, root);
      expect(added.status, added.out).toBe(1);
      expect(added.out).toContain(`+ ${SCREEN}: PretendRunScreen#1`);
      // The list never grows by a write.
      const refused = run(m, root, ["--write-baseline"]);
      expect(refused.status, refused.out).toBe(1);
      expect(refused.out).toMatch(/REFUSING --write-baseline/);
    },
    FIXTURE_TIMEOUT,
  );

  it(
    "a second resolution added to a recorded file fails; a recorded item that disappears must be removed",
    async () => {
      const m = await gate();
      const root = makeRoot({ [SCREEN]: REGISTRY_SCREEN });
      writeList(m, root, { [SCREEN]: entry("PretendRunScreen#1") });
      expect(run(m, root).status).toBe(0);

      const second = REGISTRY_SCREEN.replace(
        "  const Renderer",
        `  const again = fieldRendererRegistry.resolve("other", gate.schema, { connectedApps: [] });\n  const Renderer`,
      );
      writeFile(join(root, SCREEN), second);
      const grew = run(m, root);
      expect(grew.status, grew.out).toBe(1);
      expect(grew.out).toContain(`+ ${SCREEN}: PretendRunScreen#2`);

      writeFile(join(root, SCREEN), SURFACE_SCREEN);
      const gone = run(m, root);
      expect(gone.status, gone.out).toBe(1);
      expect(gone.out).toContain(`- ${SCREEN}: PretendRunScreen#1`);
      const shrunk = run(m, root, ["--write-baseline"]);
      expect(shrunk.status, shrunk.out).toBe(0);
      expect(m.parseList(readFileSync(join(root, m.LIST_REL), "utf8"))).toEqual({});
      expect(run(m, root).status).toBe(0);
    },
    FIXTURE_TIMEOUT,
  );

  it("fails closed on a missing or malformed list", async () => {
    const m = await gate();
    const root = makeRoot({ [SCREEN]: REGISTRY_SCREEN });
    const none = run(m, root);
    expect(none.status, none.out).toBe(2);
    expect(none.out).toMatch(/is missing/);
    for (const bad of [
      { items: { [SCREEN]: { count: 1, items: ["PretendRunScreen#1"] } } },
      { items: { [SCREEN]: { issue: "cinatra#5851", count: 2, items: ["PretendRunScreen#1"] } } },
      { items: { [SCREEN]: { issue: "cinatra#5851", count: 1, items: ["PretendRunScreen"] } } },
      { items: { [SCREEN]: { issue: "cinatra#5851", count: 2, items: ["A#1", "A#1"] } } },
    ]) {
      writeFile(join(root, m.LIST_REL), JSON.stringify(bad));
      const r = run(m, root);
      expect(r.status, r.out).toBe(2);
    }
  });
});

describe("the list against the base", () => {
  it(
    "the introducing change seeds the list; a list that holds an item the base does not hold fails; no pull request compares with no base",
    async () => {
      const m = await gate();
      const root = makeRoot({ [SCREEN]: REGISTRY_SCREEN, ".gitignore": "node_modules/\n" });
      git(root, "init", "-q");
      const empty = commitAll(root, "base without the gate");
      git(root, "update-ref", "refs/remotes/origin/main", empty);
      writeList(m, root, { [SCREEN]: entry("PretendRunScreen#1") });
      commitAll(root, "seed");
      const seed = run(m, root, [], { ...PULL_REQUEST_RUN, FLOOR_BASE_FETCH: "0" });
      expect(seed.status, seed.out).toBe(0);
      expect(seed.out).toMatch(/this change introduces the gate/);

      const base = commitAll(root, "base with the list");
      git(root, "update-ref", "refs/remotes/origin/main", base);
      const other = "packages/pretend/src/other-screen.tsx";
      writeFile(join(root, other), REGISTRY_SCREEN);
      writeList(m, root, { [SCREEN]: entry("PretendRunScreen#1"), [other]: entry("PretendRunScreen#1") });
      commitAll(root, "head grows the list");
      const pr = m.checkRecord({ repoRoot: root, env: { ...NO_BASE, ...PULL_REQUEST_RUN, FLOOR_BASE_FETCH: "0" } });
      expect(pr.fresh).toEqual([]);
      expect(pr.stale).toEqual([]);
      expect(pr.guard.ok, pr.guard.lines.join("\n")).toBe(false);
      expect(pr.guard.growth).toEqual([`${other}: PretendRunScreen#1 (the base does not hold it)`]);
      const push = m.checkRecord({ repoRoot: root, env: { ...NO_BASE, ...NO_PULL_REQUEST_RUN } });
      expect(push.guard.status).toBe("no-base");
    },
    FIXTURE_TIMEOUT,
  );
});

// ---------------------------------------------------------------------------
// TEST OF RECORD: the real tree against the committed list and, on a pull
// request's run (GITHUB_BASE_REF, GITHUB_EVENT_NAME), the list against the base.
// ---------------------------------------------------------------------------

describe("test of record", () => {
  it(
    "no screen draws an input the agent asks for through the field registry beyond the committed list, and the list holds no stale item",
    async () => {
      const m = await gate();
      const { fresh, stale, guard } = m.checkRecord({ repoRoot: REAL_ROOT, env: process.env });
      expect(fresh, "a new registry resolution; draw the step through the surface renderer").toEqual([]);
      expect(stale, "a recorded item is gone; shrink the list with --write-baseline").toEqual([]);
      expect(guard.ok, guard.lines.join("\n")).toBe(true);
      if (["pull_request", "pull_request_target"].includes(process.env.GITHUB_EVENT_NAME ?? "")) {
        expect(guard.status, "a pull request's run compares the list with its base").not.toBe("no-base");
      }
    },
    RECORD_TIMEOUT,
  );
});
