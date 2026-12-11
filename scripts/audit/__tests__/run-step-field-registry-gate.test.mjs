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
const MOVED = "packages/pretend/src/pretend-step-screen.tsx";
const OTHER = "packages/pretend/src/pretend-other-screen.tsx";

/** The same screen with its function renamed. */
const RENAMED_SCREEN = REGISTRY_SCREEN.replace("PretendRunScreen", "RenamedRunScreen");

/** A screen with a second resolution in the same function. */
const withSecondCall = (text) =>
  text.replace("  const Renderer", `  const again = fieldRendererRegistry.resolve("other", gate.schema, { connectedApps: [] });\n  const Renderer`);

/** A different made-up screen, far from the others in its text (git reads no rename between them). */
const OTHER_SCREEN = `
import { fieldRendererRegistry } from "./field-renderer-registry";

const LABELS = {
${Array.from({ length: 40 }, (_, i) => `  label${i}: "A made-up label number ${i} for the other pretend screen",`).join("\n")}
};

export function PretendOtherScreen({ field }) {
  const picked = fieldRendererRegistry.resolve(field.name, field.schema, { labels: LABELS });
  return picked ? <picked.renderer schema={field.schema} /> : <p>{LABELS.label0}</p>;
}
`;

const PR = { ...PULL_REQUEST_RUN, FLOOR_BASE_FETCH: "0" };

/** A git fixture: `files` and the list `items` committed as the base, published as origin/main. */
function makeGitRoot(m, files, items) {
  const root = makeRoot({ ...files, ".gitignore": "node_modules/\n" });
  writeList(m, root, items);
  git(root, "init", "-q");
  const base = commitAll(root, "base");
  git(root, "update-ref", "refs/remotes/origin/main", base);
  return root;
}
const readList = (m, root) => m.parseList(readFileSync(join(root, m.LIST_REL), "utf8"));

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

// The second stage: a rename keeps its recorded item. The count per file (or
// per renamed pair) is bounded; the names inside a file may change.
// red-first-pin: the same rename plus one added call fails: the count of the file grows
// red-first-pin: a second call added in another scope of a recorded file fails, also with a list edited by hand
// red-first-pin: removing a recorded call shrinks the list and passes
// red-first-pin: a moved file whose count grows fails, and a call moved into a file that had none is a new item
// red-first-pin: a source file that cannot be read is a scanner error, never a pass
describe("a rename keeps its recorded item", () => {
  it(
    "a renamed enclosing function with the count unchanged re-keys its item: the write mode rewrites it and the base comparison accepts it",
    async () => {
      const m = await gate();
      const root = makeGitRoot(m, { [SCREEN]: REGISTRY_SCREEN }, { [SCREEN]: entry("PretendRunScreen#1") });
      writeFile(join(root, SCREEN), RENAMED_SCREEN);
      const before = run(m, root);
      expect(before.status, before.out).toBe(1);
      expect(before.out, "a rename inside the file reads as a re-key, not as a new item").toContain(
        `~ ${SCREEN}: RenamedRunScreen#1 (was ${SCREEN}: PretendRunScreen#1)`,
      );
      expect(before.out).not.toContain(`+ ${SCREEN}`);
      const written = run(m, root, ["--write-baseline"]);
      expect(written.status, written.out).toBe(0);
      expect(readList(m, root)).toEqual({ [SCREEN]: entry("RenamedRunScreen#1") });
      commitAll(root, "rename the function");
      const pr = run(m, root, [], PR);
      expect(pr.status, pr.out).toBe(0);
      expect(pr.out).toMatch(/does not grow against the base "origin\/main"/);
    },
    FIXTURE_TIMEOUT,
  );

  it("a call that moves to another scope of its file (an extracted function) is a re-key; a third call grows the file", async () => {
    const m = await gate();
    const extracted = `
import { fieldRendererRegistry } from "./field-renderer-registry";
function pickEntry(gate) { return fieldRendererRegistry.resolve("__value__", gate.schema, {}); }
export function Panel({ gate }) { const e = pickEntry(gate); return e ? <e.renderer /> : null; }
`;
    expect(m.itemsOfSource("p.tsx", extracted)).toEqual(["pickEntry#1"]);
    const base = { [SCREEN]: entry("Panel#1", "PretendRunScreen#1") };
    const head = { [SCREEN]: entry("PretendRunScreen#1", "pickEntry#1") };
    expect(m.listGrowth(base, head), "a call that changes scope inside its file is a re-key").toEqual([]);
    expect(m.diffWithList(head, base).fresh).toEqual([]);
    const grown = { [SCREEN]: entry("PretendRunScreen#1", "pickEntry#1", "pickEntry#2") };
    expect(m.listGrowth(base, grown)).toEqual([
      `${SCREEN}: pickEntry#1 (the file's count grows from 2 to 3)`,
      `${SCREEN}: pickEntry#2 (the file's count grows from 2 to 3)`,
    ]);
    expect(m.diffWithList(grown, base).fresh).toEqual([`${SCREEN}: pickEntry#1`, `${SCREEN}: pickEntry#2`]);
  });

  it(
    "the same rename plus one added call fails: the count of the file grows",
    async () => {
      const m = await gate();
      const root = makeGitRoot(m, { [SCREEN]: REGISTRY_SCREEN }, { [SCREEN]: entry("PretendRunScreen#1") });
      writeFile(join(root, SCREEN), withSecondCall(RENAMED_SCREEN));
      const grew = run(m, root);
      expect(grew.status, grew.out).toBe(1);
      expect(grew.out).toContain(`+ ${SCREEN}: RenamedRunScreen#2`);
      const refused = run(m, root, ["--write-baseline"]);
      expect(refused.status, refused.out).toBe(1);
      expect(refused.out).toMatch(/REFUSING --write-baseline/);
      // A list edited by hand is refused by the base comparison.
      writeList(m, root, { [SCREEN]: entry("RenamedRunScreen#1", "RenamedRunScreen#2") });
      commitAll(root, "rename and add a call");
      const pr = m.checkRecord({ repoRoot: root, env: { ...NO_BASE, ...PR } });
      expect(pr.fresh).toEqual([]);
      expect(pr.guard.ok, pr.guard.lines.join("\n")).toBe(false);
      expect(pr.guard.growth.some((l) => l.startsWith(`${SCREEN}: RenamedRunScreen#2 (`))).toBe(true);
    },
    FIXTURE_TIMEOUT,
  );

  it(
    "a second call added in another scope of a recorded file fails, also with a list edited by hand",
    async () => {
      const m = await gate();
      const root = makeGitRoot(m, { [SCREEN]: REGISTRY_SCREEN }, { [SCREEN]: entry("PretendRunScreen#1") });
      writeFile(
        join(root, SCREEN),
        `${REGISTRY_SCREEN}\nexport function OtherScope({ gate }) {\n  return fieldRendererRegistry.resolve("x", gate.schema, {});\n}\n`,
      );
      const grew = run(m, root);
      expect(grew.status, grew.out).toBe(1);
      expect(grew.out).toContain(`+ ${SCREEN}: OtherScope#1`);
      expect(run(m, root, ["--write-baseline"]).status).toBe(1);
      writeList(m, root, { [SCREEN]: entry("OtherScope#1", "PretendRunScreen#1") });
      commitAll(root, "a second call");
      const pr = m.checkRecord({ repoRoot: root, env: { ...NO_BASE, ...PR } });
      expect(pr.fresh).toEqual([]);
      expect(pr.guard.ok, pr.guard.lines.join("\n")).toBe(false);
      expect(pr.guard.growth.some((l) => l.startsWith(`${SCREEN}: OtherScope#1 (`))).toBe(true);
    },
    FIXTURE_TIMEOUT,
  );

  it(
    "removing a recorded call shrinks the list and passes",
    async () => {
      const m = await gate();
      const two = withSecondCall(REGISTRY_SCREEN);
      const root = makeGitRoot(m, { [SCREEN]: two }, { [SCREEN]: entry("PretendRunScreen#1", "PretendRunScreen#2") });
      writeFile(join(root, SCREEN), REGISTRY_SCREEN);
      const gone = run(m, root);
      expect(gone.status, gone.out).toBe(1);
      expect(gone.out).toContain(`- ${SCREEN}: PretendRunScreen#2`);
      const shrunk = run(m, root, ["--write-baseline"]);
      expect(shrunk.status, shrunk.out).toBe(0);
      expect(readList(m, root)).toEqual({ [SCREEN]: entry("PretendRunScreen#1") });
      commitAll(root, "remove a call");
      const pr = run(m, root, [], PR);
      expect(pr.status, pr.out).toBe(0);
    },
    FIXTURE_TIMEOUT,
  );

  it(
    "a recorded file moved whole (git mv) with its count unchanged carries its items and its issue to the new path",
    async () => {
      const m = await gate();
      const own = { issue: "cinatra#4242", count: 1, items: ["PretendRunScreen#1"] };
      const root = makeGitRoot(m, { [SCREEN]: REGISTRY_SCREEN }, { [SCREEN]: own });
      git(root, "mv", SCREEN, MOVED);
      const before = run(m, root);
      expect(before.status, before.out).toBe(1);
      expect(before.out, "a whole-file move carries its items, not a new item").toContain(
        `~ ${MOVED}: PretendRunScreen#1 (was ${SCREEN}: PretendRunScreen#1)`,
      );
      expect(before.out).not.toContain(`+ ${MOVED}`);
      const written = run(m, root, ["--write-baseline"]);
      expect(written.status, written.out).toBe(0);
      expect(readList(m, root)).toEqual({ [MOVED]: own });
      commitAll(root, "move the file");
      const pr = run(m, root, [], PR);
      expect(pr.status, pr.out).toBe(0);
      // The same move with the function renamed in it is a move and a re-key.
      const root2 = makeGitRoot(m, { [SCREEN]: REGISTRY_SCREEN }, { [SCREEN]: own });
      git(root2, "mv", SCREEN, MOVED);
      writeFile(join(root2, MOVED), RENAMED_SCREEN);
      git(root2, "add", "-A");
      expect(run(m, root2, ["--write-baseline"]).status).toBe(0);
      expect(readList(m, root2)).toEqual({ [MOVED]: { ...own, items: ["RenamedRunScreen#1"] } });
      commitAll(root2, "move and rename");
      expect(run(m, root2, [], PR).status).toBe(0);
    },
    FIXTURE_TIMEOUT,
  );

  it(
    "a moved file whose count grows fails, and a call moved into a file that had none is a new item",
    async () => {
      const m = await gate();
      // A whole-file move that adds a call: the pair's count grows.
      const moved = makeGitRoot(m, { [SCREEN]: REGISTRY_SCREEN }, { [SCREEN]: entry("PretendRunScreen#1") });
      git(moved, "mv", SCREEN, MOVED);
      writeFile(join(moved, MOVED), withSecondCall(REGISTRY_SCREEN));
      git(moved, "add", "-A");
      const grew = run(m, moved);
      expect(grew.status, grew.out).toBe(1);
      expect(grew.out).toContain(`+ ${MOVED}: PretendRunScreen#2`);
      expect(run(m, moved, ["--write-baseline"]).status).toBe(1);
      writeList(m, moved, { [MOVED]: entry("PretendRunScreen#1", "PretendRunScreen#2") });
      commitAll(moved, "move and add a call");
      const movedPr = m.checkRecord({ repoRoot: moved, env: { ...NO_BASE, ...PR } });
      expect(movedPr.guard.ok, movedPr.guard.lines.join("\n")).toBe(false);
      expect(movedPr.guard.growth.some((l) => l.startsWith(`${MOVED}: PretendRunScreen#2 (`))).toBe(true);

      // A call taken out of a recorded file (kept, or deleted) into a file that had none.
      for (const keepOld of [true, false]) {
        const root = makeGitRoot(m, { [SCREEN]: REGISTRY_SCREEN }, { [SCREEN]: entry("PretendRunScreen#1") });
        if (keepOld) writeFile(join(root, SCREEN), SURFACE_SCREEN);
        else rmSync(join(root, SCREEN));
        writeFile(join(root, OTHER), OTHER_SCREEN);
        git(root, "add", "-A");
        const added = run(m, root);
        expect(added.status, added.out).toBe(1);
        expect(added.out).toContain(`+ ${OTHER}: PretendOtherScreen#1`);
        expect(run(m, root, ["--write-baseline"]).status).toBe(1);
        writeList(m, root, { [OTHER]: entry("PretendOtherScreen#1") });
        commitAll(root, "a call in a new file");
        const pr = m.checkRecord({ repoRoot: root, env: { ...NO_BASE, ...PR } });
        expect(pr.guard.ok, pr.guard.lines.join("\n")).toBe(false);
        expect(pr.guard.growth).toEqual([`${OTHER}: PretendOtherScreen#1 (the base does not hold it)`]);
      }
    },
    FIXTURE_TIMEOUT,
  );

  it(
    "a source file that cannot be read is a scanner error, never a pass",
    async () => {
      const m = await gate();
      const root = makeGitRoot(m, { [SCREEN]: REGISTRY_SCREEN }, { [SCREEN]: entry("PretendRunScreen#1") });
      // git still lists the file; in its place is a folder, which no read can open.
      rmSync(join(root, SCREEN));
      mkdirSync(join(root, SCREEN));
      const r = run(m, root);
      expect(r.status, r.out).toBe(2);
      expect(r.out).toMatch(/SCANNER ERROR — packages\/pretend\/src\/pretend-run-screen\.tsx cannot be read/);
      expect(() => m.checkRecord({ repoRoot: root, env: NO_BASE })).toThrow(/cannot be read/);
    },
    FIXTURE_TIMEOUT,
  );
});

// The third stage: the rule `mounts`. A screen that mounts a component whose
// own code resolves through the registry has an item of its own; the
// components are derived from the code, never listed.
// red-first-expect: a screen that mounts a component whose own code resolves through the registry has an item of its own
// red-first-expect: a direct mount of the schema-only floor component is read
// red-first-expect: a new mount in a recorded file fails
// red-first-expect: a base list from before the rule seeds the mounts
// red-first-expect: a list without mounts fails closed
// red-first-expect: a design fixture that mounts a derived component gives no item, while the same mount in a screen does
// red-first-expect: a renamed scope of a mount is a re-key
// red-first-expect: a whole-file move carries its mounts
// red-first-pin: the first rule's items of a made-up wrapper are unchanged
const KIT = "packages/pretend-kit";
const KIT_PACKAGE = JSON.stringify({ name: "@pretend/kit", exports: { ".": "./src/index.ts", "./wrapper": "./src/pretend-wrapper.tsx" } });

/** A made-up wrapper whose own code resolves, its floor (the registry switched off), and a plain label. */
const WRAPPER = `
import { fieldRendererRegistry } from "./field-renderer-registry";

export function PretendWrapper({ field, skipRegistry }) {
  const e = skipRegistry ? null : fieldRendererRegistry.resolve(field.name, field.schema, {});
  return e ? <e.renderer schema={field.schema} /> : <input name={field.name} />;
}

export function PretendFloor(props) {
  return <PretendWrapper {...props} skipRegistry />;
}

export function PretendLabel({ text }) {
  return <span>{text}</span>;
}
`;

const KIT_INDEX = `export { PretendWrapper as Wrapper } from "./pretend-wrapper";\nexport * from "./pretend-wrapper";\n`;

const MOUNT_FILES = {
  [`${KIT}/package.json`]: KIT_PACKAGE,
  [`${KIT}/src/pretend-wrapper.tsx`]: WRAPPER,
  [`${KIT}/src/index.ts`]: KIT_INDEX,
  // A relative import, mounted in JSX.
  [`${KIT}/src/pretend-step-a.tsx`]: `import { PretendWrapper } from "./pretend-wrapper";\nexport function StepA({ f }) {\n  return <PretendWrapper field={f} />;\n}\n`,
  // The floor, mounted directly.
  [`${KIT}/src/pretend-step-b.tsx`]: `import { PretendFloor } from "./pretend-wrapper";\nexport function StepB({ f }) {\n  return <PretendFloor field={f} />;\n}\n`,
  // A package import of a renamed re-export.
  "src/app/pretend/page.tsx": `import { Wrapper as W } from "@pretend/kit";\nexport default function PretendPage({ f }) {\n  return <W field={f} />;\n}\n`,
  // A namespace import of a package subpath, through a same-file alias, by createElement.
  [`${KIT}/src/pretend-step-c.tsx`]:
    `import { createElement } from "react";\nimport * as kit from "@pretend/kit/wrapper";\n` +
    `export function StepC(p) {\n  const Sub = p.override ?? kit.PretendWrapper;\n  return createElement(Sub, p);\n}\n`,
  // Not items: a plain component, a type-only import, and a screen that mounts a mounting screen (one step).
  [`${KIT}/src/pretend-plain.tsx`]:
    `import { PretendLabel } from "./pretend-wrapper";\nimport type { PretendWrapper } from "./pretend-wrapper";\nimport { StepA } from "./pretend-step-a";\n` +
    `export function Plain({ f }) {\n  return <div><PretendLabel text="x" /><StepA f={f} /></div>;\n}\n`,
};

const MOUNTS_SEEN = {
  [`${KIT}/src/pretend-step-a.tsx`]: ["StepA:PretendWrapper#1"],
  [`${KIT}/src/pretend-step-b.tsx`]: ["StepB:PretendFloor#1"],
  [`${KIT}/src/pretend-step-c.tsx`]: ["StepC:PretendWrapper#1"],
  "src/app/pretend/page.tsx": ["PretendPage:PretendWrapper#1"],
};
const mountEntry = (...items) => ({ issue: "cinatra#5649", count: items.length, items });
const seenMounts = () => Object.fromEntries(Object.entries(MOUNTS_SEEN).map(([k, v]) => [k, mountEntry(...v)]));
const STEP_A = `${KIT}/src/pretend-step-a.tsx`;

describe("the rule mounts", () => {
  it("the first rule's items of a made-up wrapper are unchanged", async () => {
    const m = await gate();
    expect(m.itemsOfSource("w.tsx", WRAPPER)).toEqual(["PretendWrapper#1"]);
  });

  it("each mount of a derived component in another file is an item of the mounting file; nothing else is", async () => {
    const m = await gate();
    const root = makeRoot(MOUNT_FILES);
    const mounts = m.scanRunStepRegistry(root).mounts ?? {};
    const of = (rel) => mounts[rel]?.items ?? [];
    expect(of(STEP_A), "a screen that mounts a component whose own code resolves through the registry has an item of its own").toEqual(
      MOUNTS_SEEN[STEP_A],
    );
    expect(of("src/app/pretend/page.tsx"), "a screen that mounts a component whose own code resolves through the registry has an item of its own").toEqual([
      "PretendPage:PretendWrapper#1",
    ]);
    expect(of(`${KIT}/src/pretend-step-c.tsx`), "a screen that mounts a component whose own code resolves through the registry has an item of its own").toEqual([
      "StepC:PretendWrapper#1",
    ]);
    expect(Object.keys(mounts).sort()).toEqual(Object.keys(MOUNTS_SEEN).sort());
    for (const v of Object.values(mounts)) expect(v.issue).toBe("cinatra#5649");
  });

  it("a direct mount of a made-up floor (the wrapper with the registry switched off) is an item", async () => {
    const m = await gate();
    const mounts = m.scanRunStepRegistry(makeRoot(MOUNT_FILES)).mounts ?? {};
    expect(mounts[`${KIT}/src/pretend-step-b.tsx`]?.items ?? [], "a direct mount of the schema-only floor component is read").toEqual([
      "StepB:PretendFloor#1",
    ]);
  });

  it("a design fixture that mounts a derived component gives no item", async () => {
    const m = await gate();
    const fixture = "src/app/design-fixtures/pretend/pretend-fixture.tsx";
    const root = makeRoot({ ...MOUNT_FILES, [fixture]: MOUNT_FILES["src/app/pretend/page.tsx"] });
    const mounts = m.scanRunStepRegistry(root).mounts ?? {};
    expect(Object.keys(mounts), "a design fixture that mounts a derived component gives no item, while the same mount in a screen does").toContain(
      "src/app/pretend/page.tsx",
    );
    expect(Object.keys(mounts)).not.toContain(fixture);
    // The rule `items` still reads the folder.
    expect(m.isScanFile(fixture)).toBe(true);
    expect(m.isMountScanFile(fixture)).toBe(false);
  });

  it("a renamed scope of a mount inside its file is a re-key, and the write mode rewrites it", async () => {
    const m = await gate();
    const root = makeRoot(MOUNT_FILES);
    writeFile(join(root, m.LIST_REL), m.listDocument({ [`${KIT}/src/pretend-wrapper.tsx`]: entry("PretendWrapper#1") }, {}, seenMounts()));
    writeFile(join(root, STEP_A), MOUNT_FILES[STEP_A].replace("StepA", "StepRenamed"));
    const r = run(m, root);
    expect(r.out, "a renamed scope of a mount is a re-key").toContain(`~ [mounts] ${STEP_A}: StepRenamed:PretendWrapper#1 (was ${STEP_A}: StepA:PretendWrapper#1)`);
    expect(r.status, r.out).toBe(1);
    expect(r.out).not.toContain(`+ [mounts]`);
    expect(run(m, root, ["--write-baseline"]).status).toBe(0);
    expect(m.parseMounts(readFileSync(join(root, m.LIST_REL), "utf8"))[STEP_A]).toEqual(mountEntry("StepRenamed:PretendWrapper#1"));
    expect(run(m, root).status).toBe(0);
  });

  it(
    "a mounting file moved whole (git mv) carries its mounts and their issue",
    async () => {
      const m = await gate();
      const moved = `${KIT}/src/pretend-step-moved.tsx`;
      const root = makeRoot({ ...MOUNT_FILES, ".gitignore": "node_modules/\n" });
      writeFile(join(root, m.LIST_REL), m.listDocument({ [`${KIT}/src/pretend-wrapper.tsx`]: entry("PretendWrapper#1") }, {}, seenMounts()));
      git(root, "init", "-q");
      const base = commitAll(root, "base");
      git(root, "update-ref", "refs/remotes/origin/main", base);
      git(root, "mv", STEP_A, moved);
      const before = run(m, root);
      expect(before.out, "a whole-file move carries its mounts").toContain(`~ [mounts] ${moved}: StepA:PretendWrapper#1 (was ${STEP_A}: StepA:PretendWrapper#1)`);
      expect(before.status, before.out).toBe(1);
      expect(before.out).not.toContain(`+ [mounts]`);
      expect(run(m, root, ["--write-baseline"]).status).toBe(0);
      const after = m.parseMounts(readFileSync(join(root, m.LIST_REL), "utf8"));
      expect(after[moved]).toEqual(mountEntry("StepA:PretendWrapper#1"));
      expect(Object.keys(after)).not.toContain(STEP_A);
      commitAll(root, "move the mounting file");
      const pr = run(m, root, [], PR);
      expect(pr.status, pr.out).toBe(0);
    },
    FIXTURE_TIMEOUT,
  );

  it(
    "a new mount in a recorded file fails, the write mode refuses it, and a gone mount shrinks the list",
    async () => {
      const m = await gate();
      const root = makeRoot(MOUNT_FILES);
      writeFile(join(root, m.LIST_REL), m.listDocument({ [`${KIT}/src/pretend-wrapper.tsx`]: entry("PretendWrapper#1") }, {}, seenMounts()));
      const clean = run(m, root);
      expect(clean.status, clean.out).toBe(0);

      writeFile(join(root, STEP_A), `import { PretendWrapper } from "./pretend-wrapper";\nexport function StepA({ f }) {\n  return <><PretendWrapper field={f} /><PretendWrapper field={f} /></>;\n}\n`);
      const grew = run(m, root);
      expect(grew.status, `a new mount in a recorded file fails\n${grew.out}`).toBe(1);
      expect(grew.out).toContain(`+ [mounts] ${STEP_A}: StepA:PretendWrapper#2`);
      const refused = run(m, root, ["--write-baseline"]);
      expect(refused.status, refused.out).toBe(1);

      writeFile(join(root, STEP_A), `export function StepA() {\n  return null;\n}\n`);
      const gone = run(m, root);
      expect(gone.status, gone.out).toBe(1);
      expect(gone.out).toContain(`- [mounts] ${STEP_A}: StepA:PretendWrapper#1`);
      expect(run(m, root, ["--write-baseline"]).status).toBe(0);
      const left = m.parseMounts(readFileSync(join(root, m.LIST_REL), "utf8"));
      expect(Object.keys(left)).not.toContain(STEP_A);
      expect(run(m, root).status).toBe(0);
    },
    FIXTURE_TIMEOUT,
  );

  it(
    "a base list from before the rule seeds the mounts; once the base holds them, a new mounting file fails against it",
    async () => {
      const m = await gate();
      const items = { [`${KIT}/src/pretend-wrapper.tsx`]: entry("PretendWrapper#1") };
      const root = makeRoot({ ...MOUNT_FILES, ".gitignore": "node_modules/\n" });
      writeFile(join(root, "scripts/audit/run-step-field-registry-gate.baseline.json"), JSON.stringify({ note: "before the rule", items }));
      git(root, "init", "-q");
      const before = commitAll(root, "base before the rule");
      git(root, "update-ref", "refs/remotes/origin/main", before);
      writeFile(join(root, m.LIST_REL), m.listDocument(items, {}, seenMounts()));
      commitAll(root, "seed the mounts");
      const seed = m.checkRecord({ repoRoot: root, env: { ...NO_BASE, ...PR } });
      expect(seed.fresh).toEqual([]);
      expect(seed.guard.ok, seed.guard.lines.join("\n")).toBe(true);
      expect(seed.guard.lines.join("\n"), "a base list from before the rule seeds the mounts").toMatch(/introduces the rule `mounts`/);

      const base = commitAll(root, "base with the mounts");
      git(root, "update-ref", "refs/remotes/origin/main", base);
      const extra = `${KIT}/src/pretend-step-d.tsx`;
      writeFile(join(root, extra), `import { PretendFloor } from "./pretend-wrapper";\nexport function StepD() {\n  return <PretendFloor />;\n}\n`);
      writeFile(join(root, m.LIST_REL), m.listDocument(items, {}, { ...seenMounts(), [extra]: mountEntry("StepD:PretendFloor#1") }));
      commitAll(root, "a new mounting file, written into the list by hand");
      const pr = m.checkRecord({ repoRoot: root, env: { ...NO_BASE, ...PR } });
      expect(pr.fresh).toEqual([]);
      expect(pr.guard.ok, pr.guard.lines.join("\n")).toBe(false);
      expect(pr.guard.growth).toEqual([`[mounts] ${extra}: StepD:PretendFloor#1 (the base does not hold it)`]);
    },
    FIXTURE_TIMEOUT,
  );

  it("a list without mounts fails closed", async () => {
    const m = await gate();
    const root = makeRoot(MOUNT_FILES);
    writeFile(join(root, m.LIST_REL), JSON.stringify({ note: "x", items: { [`${KIT}/src/pretend-wrapper.tsx`]: entry("PretendWrapper#1") } }));
    const r = run(m, root);
    expect(r.status, `a list without mounts fails closed\n${r.out}`).toBe(2);
    expect(r.out).toMatch(/no mounts object/);
  });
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
      const { fresh, rekeyed = [], stale, guard } = m.checkRecord({ repoRoot: REAL_ROOT, env: process.env });
      expect(fresh, "a new registry resolution; draw the step through the surface renderer").toEqual([]);
      expect(rekeyed, "a renamed scope or a moved file; rewrite the list with --write-baseline").toEqual([]);
      expect(stale, "a recorded item is gone; shrink the list with --write-baseline").toEqual([]);
      expect(guard.ok, guard.lines.join("\n")).toBe(true);
      if (["pull_request", "pull_request_target"].includes(process.env.GITHUB_EVENT_NAME ?? "")) {
        expect(guard.status, "a pull request's run compares the list with its base").not.toBe("no-base");
      }
    },
    RECORD_TIMEOUT,
  );
});
