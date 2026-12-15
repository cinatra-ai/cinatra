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

// The third stage: the rule `mounts`, one exact form. A file imports a component
// plainly (`import { C } from "<module>"`, the module `./…`, `../…` or `@/…`
// naming a file of one of the eight kinds the scan reads), declares the name nowhere else, and
// mounts it as a JSX element; the component is a top-level exported function,
// class or const function whose code resolves through the plain registry import,
// directly or through a same-file top-level helper, every name declared once in
// its file. Every other form is the next stage and gives no item.
// red-first-pin: a function component imported plainly through a relative path and mounted in JSX is an item
// red-first-pin: two mounts in one scope are counted in source order
// red-first-pin: a const arrow component that resolves through a same-file helper is derived
// red-first-pin: a const function expression component that resolves with ?.resolve is derived
// red-first-pin: a class component that mounts a same-file resolving component is derived
// red-first-pin: a specifier ending in .tsx names that file
// red-first-pin: a specifier that names a .ts file is read
// red-first-pin: the @/ path of the src folder is read
// red-first-pin: a parent path is read
// red-first-pin: the derived components of a file are its exported declarations whose own code resolves
// red-first-pin: a renamed scope of a mount inside its file is a re-key
// red-first-pin: a new mount in a recorded file fails, the write mode refuses it
// red-first-pin: a base list from before the rule seeds the mounts once
// red-first-pin: a design fixture that mounts a derived component is an item like any other file
// red-first-pin: a bare import with two candidate files resolves to the first in the fixed order
// red-first-pin: an explicit import of a file whose base name has a dot is an item
// red-first-pin: an explicit .js import never resolves to a double-extension file and gives no item
// red-first-pin: an explicit .js import with only a .ts file beside it is not read and gives no item
// red-first-pin: an import with a dotted name and no file of that name plus an extension gives no item
// red-first-pin: a bare import with a dotted name resolves like any bare import
// red-first-pin: an import of a file of every kind the scan reads names that file, explicit or bare
// red-first-pin: a list without the mounts of the second rule fails closed
// red-first-pin: the first rule's items of the made-up declaring files are unchanged
// red-first-pin: a folder import that needs an index file gives no item (next stage)
// red-first-pin: a folder import with a trailing slash beside a file of the same name gives no item
// red-first-pin: a mount through the specifier . or .. gives no item (next stage)
// red-first-pin: a mount through a .js, .jsx, .mjs or .cjs specifier gives no item (next stage)
// red-first-pin: a mount through a specifier with a query or a hash gives no item (next stage)
// red-first-pin: a file that declares the name as a body var while using it in a parameter default gives no item
// red-first-pin: a parameter with the name of the import gives no item
// red-first-pin: a local constant with the name of the import gives no item
// red-first-pin: a catch binding with the name of the import gives no item
// red-first-pin: a mount through a star re-export gives no item (next stage)
// red-first-pin: a mount through a namespace import gives no item (next stage)
// red-first-pin: a mount of a default import gives no item (next stage)
// red-first-pin: a mount of a renamed import gives no item (next stage)
// red-first-pin: a mount by createElement gives no item (next stage)
// red-first-pin: a mount of a wrapper expression gives no item (next stage)
// red-first-pin: a mount of an overloaded declaration gives no item (next stage)
// red-first-pin: a mount through a lazy import gives no item (next stage)
// red-first-pin: a mount through a dynamic import gives no item (next stage)
// red-first-pin: a mount of a name exported by an export list gives no item (next stage)
// red-first-pin: a component that uses the name of a resolving helper only as a label is not derived
// red-first-pin: a component whose resolving helper is declared a second time in the file is not derived
// red-first-pin: a component in a file that declares the registry's name a second time is not derived
// red-first-pin: a component that reaches the registry in another form is not derived (next stage)
// red-first-pin: a mount of a component that names a resolving one only in a type position gives no item
// red-first-pin: an import used only in type positions is no mount
// red-first-pin: a test file that mounts a derived component gives no item
// red-first-pin: a screen that mounts a mounting screen gives no item (one step)
// red-first-pin: a mount of a plain component of a resolving file gives no item
// red-first-pin: a specifier that leaves the repository root or the src folder names no file
// red-first-pin: a same-file helper is used only by a call of its plain name or a JSX element with its plain name
// red-first-pin: a component that only renders helper.name is not derived, so its mount gives no item
const KIT = "packages/pretend-kit";
const KIT_SRC = `${KIT}/src`;
const DECLARING = `${KIT_SRC}/pretend-wrapper.tsx`;
const NEIGHBOURS = `${KIT_SRC}/pretend-neighbours.tsx`;
const STEP_A = `${KIT_SRC}/pretend-step-a.tsx`;
const CASE = `${KIT_SRC}/pretend-case.tsx`;

/** A made-up declaring file: a function, a const arrow, a const function expression and a class that resolve, and a plain label. */
const DECLARING_TEXT = `
import { fieldRendererRegistry } from "./field-renderer-registry";

function pickPretendEntry(field) {
  return fieldRendererRegistry.resolve(field.name, field.schema, {});
}

export function PretendWrapper({ field }) {
  const e = fieldRendererRegistry.resolve(field.name, field.schema, {});
  return e ? <e.renderer schema={field.schema} /> : <input name={field.name} />;
}

export const PretendArrow = ({ field }) => {
  const e = pickPretendEntry(field);
  return e ? <e.renderer schema={field.schema} /> : null;
};

export const PretendExpr = function ({ field }) {
  return fieldRendererRegistry?.resolve(field.name, field.schema, {}) ? <span /> : null;
};

export class PretendClassCard {
  render() {
    return <PretendWrapper field={this.field} />;
  }
}

export function PretendLabel({ text }) {
  return <span>{text}</span>;
}
`;

/** A made-up file of neighbouring declaration forms around one resolving component (PretendCore): only PretendDirect is derived. */
const NEIGHBOURS_TEXT = `
import { memo, type ComponentProps } from "react";
import { fieldRendererRegistry } from "./field-renderer-registry";

function PretendCore({ field }) {
  const e = fieldRendererRegistry.resolve(field.name, field.schema, {});
  return e ? <e.renderer schema={field.schema} /> : null;
}
export function PretendDirect({ field }) {
  return <PretendCore field={field} />;
}
export function PretendTyped(props: ComponentProps<typeof PretendCore>) {
  return <span>{String(props.field)}</span>;
}
export function PretendOverloaded(field: string): null;
export function PretendOverloaded(field: number): null;
export function PretendOverloaded(field) {
  return <PretendCore field={field} />;
}
export const PretendWrapped = memo(function PretendInner({ field }) {
  return <PretendCore field={field} />;
});
function PretendUnexported({ field }) {
  return <PretendCore field={field} />;
}
export { PretendUnexported as PretendListed };
export default PretendUnexported;
`;

/** A made-up resolving component without JSX (fits a .ts file). */
const plainCard = (name) =>
  `import { fieldRendererRegistry } from "./field-renderer-registry";\nexport function ${name}(field) {\n  return fieldRendererRegistry.resolve(field.name, field.schema, {});\n}\n`;
/** A made-up mounting screen of `name` imported from `from`. */
const mounting = (name, from) => `import { ${name} } from "${from}";\nexport function Case({ f }) {\n  return <${name} field={f} />;\n}\n`;

const KIT_FILES = {
  [`${KIT}/package.json`]: JSON.stringify({ name: "@pretend/kit", exports: { ".": "./src/index.ts", "./wrapper": "./src/pretend-wrapper.tsx" } }),
  [DECLARING]: DECLARING_TEXT,
  [NEIGHBOURS]: NEIGHBOURS_TEXT,
  [`${KIT_SRC}/index.ts`]: `export { PretendWrapper } from "./pretend-wrapper";\n`,
  [`${KIT_SRC}/pretend-star.ts`]: `export * from "./pretend-wrapper";\n`,
  [STEP_A]: `import { PretendWrapper } from "./pretend-wrapper";\nexport function StepA({ f }) {\n  return <PretendWrapper field={f} />;\n}\n`,
};
const KIT_ITEMS = { [DECLARING]: entry("PretendExpr#1", "PretendWrapper#1", "pickPretendEntry#1"), [NEIGHBOURS]: entry("PretendCore#1") };
const mountEntry = (...items) => ({ issue: "cinatra#5649", count: items.length, items });
const KIT_MOUNTS = { [STEP_A]: mountEntry("StepA:PretendWrapper#1") };
const writeBothRules = (m, root, mounts = KIT_MOUNTS) => writeFile(join(root, m.LIST_REL), m.listDocument(KIT_ITEMS, {}, mounts));
const readText = (m, root) => readFileSync(join(root, m.LIST_REL), "utf8");

/** The mount items at `rel` of the kit plus `files`. */
function mountsAt(m, files, rel = CASE) {
  const mounts = m.scanRunStepRegistry(makeRoot({ ...KIT_FILES, ...files })).mounts ?? {};
  return mounts[rel]?.items ?? [];
}

/**
 * Each file of `cases` (path -> text), beside the kit and `extra`, has no mount
 * item. Where the rule exists, the same scan still reads the plain mount of
 * the kit (the control).
 */
async function expectNoMount(cases, extra = {}) {
  const m = await gate();
  const mounts = m.scanRunStepRegistry(makeRoot({ ...KIT_FILES, ...extra, ...cases })).mounts;
  for (const rel of Object.keys(cases)) expect(mounts?.[rel]?.items ?? [], rel).toEqual([]);
  if (mounts) expect(mounts[STEP_A]?.items).toEqual(["StepA:PretendWrapper#1"]);
}

describe("the rule mounts: a plain mount of a component that resolves", () => {
  it("the first rule's items of the made-up declaring files are unchanged", async () => {
    const m = await gate();
    expect(m.itemsOfSource("w.tsx", DECLARING_TEXT)).toEqual(["pickPretendEntry#1", "PretendWrapper#1", "PretendExpr#1"]);
    expect(m.itemsOfSource("n.tsx", NEIGHBOURS_TEXT)).toEqual(["PretendCore#1"]);
  });

  it("a function component imported plainly through a relative path and mounted in JSX is an item", async () => {
    const m = await gate();
    const scan = m.scanRunStepRegistry(makeRoot(KIT_FILES));
    expect(scan.mounts?.[STEP_A], "a plain relative import of an exported function component is read").toEqual(mountEntry("StepA:PretendWrapper#1"));
    expect(Object.keys(scan.mounts)).toEqual([STEP_A]);
  });

  it("two mounts in one scope are counted in source order", async () => {
    const m = await gate();
    const twice = `import { PretendWrapper } from "./pretend-wrapper";\nexport function StepTwo({ f }) {\n  return <div><PretendWrapper field={f} /><PretendWrapper field={f}></PretendWrapper></div>;\n}\n`;
    expect(mountsAt(m, { [CASE]: twice }), "two mounts in one scope are counted").toEqual(["StepTwo:PretendWrapper#1", "StepTwo:PretendWrapper#2"]);
  });

  it("a const arrow component that resolves through a same-file helper is derived", async () => {
    const m = await gate();
    expect(mountsAt(m, { [CASE]: mounting("PretendArrow", "./pretend-wrapper") }), "a mount of a const arrow component that resolves through a same-file helper is read").toEqual([
      "Case:PretendArrow#1",
    ]);
  });

  it("a const function expression component that resolves with ?.resolve is derived", async () => {
    const m = await gate();
    expect(mountsAt(m, { [CASE]: mounting("PretendExpr", "./pretend-wrapper") }), "a mount of a const function expression component that resolves with ?.resolve is read").toEqual([
      "Case:PretendExpr#1",
    ]);
  });

  it("a class component that mounts a same-file resolving component is derived", async () => {
    const m = await gate();
    expect(mountsAt(m, { [CASE]: mounting("PretendClassCard", "./pretend-wrapper") }), "a mount of a class component that mounts a same-file resolving component is read").toEqual([
      "Case:PretendClassCard#1",
    ]);
  });

  it("a specifier ending in .tsx names that file", async () => {
    const m = await gate();
    expect(mountsAt(m, { [CASE]: mounting("PretendWrapper", "./pretend-wrapper.tsx") }), "a specifier with the .tsx ending names that file").toEqual(["Case:PretendWrapper#1"]);
  });

  it("a specifier that names a .ts file is read", async () => {
    const m = await gate();
    const files = { [`${KIT_SRC}/pretend-ts-card.ts`]: plainCard("PretendTsCard"), [CASE]: mounting("PretendTsCard", "./pretend-ts-card") };
    expect(mountsAt(m, files), "a specifier that names a .ts file is read").toEqual(["Case:PretendTsCard#1"]);
  });

  it("the @/ path of the src folder is read", async () => {
    const m = await gate();
    const page = "src/app/pretend/src-page.tsx";
    const files = { "src/components/pretend-src-card.tsx": plainCard("PretendSrcCard"), [page]: mounting("PretendSrcCard", "@/components/pretend-src-card") };
    expect(mountsAt(m, files, page), "a mount through the @/ path is read").toEqual(["Case:PretendSrcCard#1"]);
  });

  it("a parent path is read", async () => {
    const m = await gate();
    const deep = `${KIT_SRC}/deep/pretend-deep.tsx`;
    expect(mountsAt(m, { [deep]: mounting("PretendWrapper", "../pretend-wrapper") }, deep), "a mount through a parent path is read").toEqual(["Case:PretendWrapper#1"]);
  });

  it("the derived components of a file are its exported declarations whose own code resolves, directly or through the same file", async () => {
    const m = await gate();
    const derived = m.derivedComponents ?? (() => null);
    expect(derived("w.tsx", DECLARING_TEXT), "the derived components are the exported declarations whose own code resolves").toEqual([
      "PretendArrow",
      "PretendClassCard",
      "PretendExpr",
      "PretendWrapper",
    ]);
    expect(derived("n.tsx", NEIGHBOURS_TEXT)).toEqual(["PretendDirect"]);
  });

  it("a folder import that needs an index file gives no item (next stage)", () =>
    expectNoMount({ [CASE]: mounting("PretendDirCard", "./pretend-dir") }, { [`${KIT_SRC}/pretend-dir/index.tsx`]: plainCard("PretendDirCard") }));

  it("a folder import with a trailing slash beside a file of the same name gives no item", () =>
    expectNoMount(
      { [CASE]: mounting("PretendCard", "./pretend-card/") },
      { [`${KIT_SRC}/pretend-card.tsx`]: plainCard("PretendCard"), [`${KIT_SRC}/pretend-card/index.tsx`]: plainCard("PretendCard") },
    ));

  it("a mount through the specifier . or .. gives no item (next stage)", () =>
    expectNoMount(
      {
        [`${KIT_SRC}/pretend-dir/inner.tsx`]: mounting("PretendDirCard", "."),
        [`${KIT_SRC}/pretend-dir/inner-slash.tsx`]: mounting("PretendDirCard", "./"),
        [`${KIT_SRC}/pretend-dir/deep/leaf.tsx`]: mounting("PretendDirCard", ".."),
        [`${KIT_SRC}/pretend-dir/deep/leaf-dot.tsx`]: mounting("PretendWrapper", "../../pretend-wrapper/."),
      },
      { [`${KIT_SRC}/pretend-dir/index.tsx`]: plainCard("PretendDirCard") },
    ));

  it("a mount through a .js, .jsx, .mjs or .cjs specifier gives no item (next stage)", () =>
    expectNoMount(Object.fromEntries([".js", ".jsx", ".mjs", ".cjs"].map((ext, i) => [`${KIT_SRC}/pretend-ext-${i}.tsx`, mounting("PretendWrapper", `./pretend-wrapper${ext}`)]))));

  it("a mount through a specifier with a query or a hash gives no item (next stage)", () =>
    expectNoMount({
      [`${KIT_SRC}/pretend-query.tsx`]: mounting("PretendWrapper", "./pretend-wrapper?v=1"),
      [`${KIT_SRC}/pretend-hash.tsx`]: mounting("PretendWrapper", "./pretend-wrapper#part"),
    }));

  it("an explicit .js import never resolves to a double-extension file and gives no item", () =>
    expectNoMount({ [CASE]: mounting("PretendDouble", "./pretend-double.js") }, { [`${KIT_SRC}/pretend-double.js.ts`]: plainCard("PretendDouble") }));

  it("an explicit .js import with only a .ts file beside it is not read and gives no item", () =>
    expectNoMount({ [CASE]: mounting("PretendSibling", "./pretend-sibling.js") }, { [`${KIT_SRC}/pretend-sibling.ts`]: plainCard("PretendSibling") }));

  it("an import with a dotted name and no file of that name plus an extension gives no item", () =>
    expectNoMount({ [CASE]: mounting("PretendStyle", "./pretend-style.css") }, { [`${KIT_SRC}/pretend-style.tsx`]: plainCard("PretendStyle") }));

  it("a bare import with a dotted name resolves like any bare import", async () => {
    const m = await gate();
    const files = {
      [`${KIT_SRC}/pretend-dotted.view.tsx`]: plainCard("PretendDotted"),
      [`${KIT_SRC}/pretend-dotted-css.css.ts`]: plainCard("PretendCss"),
      [`${KIT_SRC}/pretend-dotted-view-mount.tsx`]: mounting("PretendDotted", "./pretend-dotted.view"),
      [`${KIT_SRC}/pretend-dotted-css-mount.tsx`]: mounting("PretendCss", "./pretend-dotted-css.css"),
    };
    const mounts = m.scanRunStepRegistry(makeRoot({ ...KIT_FILES, ...files })).mounts ?? {};
    expect(
      { view: mounts[`${KIT_SRC}/pretend-dotted-view-mount.tsx`]?.items ?? [], css: mounts[`${KIT_SRC}/pretend-dotted-css-mount.tsx`]?.items ?? [] },
      "a bare import with a dotted name is read like any bare import",
    ).toEqual({ view: ["Case:PretendDotted#1"], css: ["Case:PretendCss#1"] });
  });

  it("an explicit import of a file whose base name has a dot is an item", async () => {
    const m = await gate();
    const files = { [`${KIT_SRC}/pretend-dotted.view.tsx`]: plainCard("PretendDotted"), [CASE]: mounting("PretendDotted", "./pretend-dotted.view.tsx") };
    expect(mountsAt(m, files), "an explicit import of a file whose base name has a dot is read").toEqual(["Case:PretendDotted#1"]);
  });

  it("a bare import with two candidate files resolves to the first in the fixed order", async () => {
    const m = await gate();
    // Only card.ts has the component: were the resolution to take card.js, there would be no item.
    const files = {
      [`${KIT_SRC}/pretend-twin.js`]: `export function PretendOther() {\n  return null;\n}\n`,
      [`${KIT_SRC}/pretend-twin.ts`]: plainCard("PretendTwin"),
      [CASE]: mounting("PretendTwin", "./pretend-twin"),
    };
    expect(mountsAt(m, files), "a bare import with two candidate files is read as the first in the fixed order").toEqual(["Case:PretendTwin#1"]);
    // The first in the order is the only one read: the component of the later file is not mounted through it.
    const later = { [`${KIT_SRC}/pretend-twin.js`]: plainCard("PretendLate"), [`${KIT_SRC}/pretend-twin.ts`]: `export function PretendOther() {\n  return null;\n}\n`, [CASE]: mounting("PretendLate", "./pretend-twin") };
    expect(mountsAt(m, later), "a later candidate is not read when an earlier one exists").toEqual([]);
  });

  it("a file that declares the name as a body var while using it in a parameter default gives no item", () =>
    expectNoMount({
      [CASE]: `import { PretendWrapper } from "./pretend-wrapper";\nexport function Case({ f, view = <PretendWrapper field={f} /> }) {\n  var PretendWrapper = null;\n  return view;\n}\n`,
    }));

  it("a parameter with the name of the import gives no item", () =>
    expectNoMount({ [CASE]: `import { PretendWrapper } from "./pretend-wrapper";\nexport function Case({ PretendWrapper, f }) {\n  return <PretendWrapper field={f} />;\n}\n` }));

  it("a local constant with the name of the import gives no item", () =>
    expectNoMount({
      [CASE]: `import { PretendWrapper, PretendLabel } from "./pretend-wrapper";\nexport function Case({ f }) {\n  if (f) {\n    const PretendWrapper = PretendLabel;\n    return <PretendWrapper text="x" />;\n  }\n  return null;\n}\n`,
    }));

  it("a catch binding with the name of the import gives no item", () =>
    expectNoMount({
      [CASE]: `import { PretendWrapper } from "./pretend-wrapper";\nexport function Case({ f }) {\n  try {\n    return f();\n  } catch (PretendWrapper) {\n    return <PretendWrapper field={f} />;\n  }\n}\n`,
    }));

  it("a mount through a star re-export gives no item (next stage)", () => expectNoMount({ [CASE]: mounting("PretendWrapper", "./pretend-star") }));

  it("a mount through a namespace import gives no item (next stage)", () =>
    expectNoMount({ [CASE]: `import * as kit from "./pretend-wrapper";\nexport function Case({ f }) {\n  return <kit.PretendWrapper field={f} />;\n}\n` }));

  it("a mount of a default import gives no item (next stage)", () =>
    expectNoMount({ [CASE]: `import PretendUnexported from "./pretend-neighbours";\nexport function Case({ f }) {\n  return <PretendUnexported field={f} />;\n}\n` }));

  it("a mount of a renamed import gives no item (next stage)", () =>
    expectNoMount({ [CASE]: `import { PretendWrapper as Renamed } from "./pretend-wrapper";\nexport function Case({ f }) {\n  return <Renamed field={f} />;\n}\n` }));

  it("a mount by createElement gives no item (next stage)", () =>
    expectNoMount({
      [CASE]: `import { createElement } from "react";\nimport { PretendWrapper } from "./pretend-wrapper";\nexport function Case(p) {\n  return createElement(PretendWrapper, p);\n}\n`,
    }));

  it("a mount of a wrapper expression gives no item (next stage)", () => expectNoMount({ [CASE]: mounting("PretendWrapped", "./pretend-neighbours") }));

  it("a mount of an overloaded declaration gives no item (next stage)", () => expectNoMount({ [CASE]: mounting("PretendOverloaded", "./pretend-neighbours") }));

  it("a mount through a lazy import gives no item (next stage)", () =>
    expectNoMount({
      [CASE]: `import { lazy } from "react";\nconst Lazy = lazy(() => import("./pretend-wrapper").then((mod) => ({ default: mod.PretendWrapper })));\nexport function Case(p) {\n  return <Lazy field={p.f} />;\n}\n`,
    }));

  it("a mount through a dynamic import gives no item (next stage)", () =>
    expectNoMount({
      [CASE]: `export async function Case(p) {\n  const { PretendWrapper } = await import("./pretend-wrapper");\n  return <PretendWrapper field={p.f} />;\n}\n`,
    }));

  it("a mount of a name exported by an export list gives no item (next stage)", () => expectNoMount({ [CASE]: mounting("PretendListed", "./pretend-neighbours") }));

  it("a component that uses the name of a resolving helper only as a label is not derived", async () => {
    const m = await gate();
    const text =
      `import { fieldRendererRegistry } from "./field-renderer-registry";\nfunction retry(field) {\n  return fieldRendererRegistry.resolve(field.name, field.schema, {});\n}\n` +
      `export function PretendLoopCard({ items }) {\n  retry: for (const i of items) {\n    if (i.skip) continue retry;\n    if (i.stop) break retry;\n  }\n  return <span>{items.length}</span>;\n}\n` +
      `export function PretendRetryCard({ field }) {\n  return <span>{String(retry(field))}</span>;\n}\n`;
    const derived = m.derivedComponents ?? (() => null);
    // The control: the component that calls the helper by its name is derived.
    expect(derived("label.tsx", text) ?? ["PretendRetryCard"]).toEqual(["PretendRetryCard"]);
  });

  it("a same-file helper is used only by a call of its plain name or a JSX element with its plain name", async () => {
    const m = await gate();
    const derived = m.derivedComponents ?? (() => null);
    const head =
      `import { fieldRendererRegistry } from "./field-renderer-registry";\nfunction pretendPick(field) {\n  return fieldRendererRegistry.resolve(field.name, field.schema, {});\n}\n` +
      `function PretendPickCard({ field }) {\n  return fieldRendererRegistry.resolve(field.name, field.schema, {}) ? <span /> : null;\n}\n`;
    const read = (body) => derived("uses.tsx", `${head}export function PretendUser(field) {\n  ${body}\n}\n`);
    // A call of the plain name, also an optional call, and a JSX element of the plain name (self-closing or with a closing tag) are uses.
    const uses = {
      call: "return pretendPick(field);",
      optionalCall: "return pretendPick?.(field);",
      tag: "return <PretendPickCard field={field} />;",
      tagWithClosing: "return <PretendPickCard field={field}></PretendPickCard>;",
    };
    for (const [name, body] of Object.entries(uses)) expect(read(body) ?? ["PretendUser"], name).toEqual(["PretendUser"]);
    // Every other reference is no use.
    const references = {
      propertyRead: "return <span>{pretendPick.name}</span>;",
      propValue: "return <List render={pretendPick} />;",
      componentAsProp: "return <List item={PretendPickCard} />;",
      typeofValue: "return <span>{typeof pretendPick}</span>;",
      array: "return [pretendPick].length;",
      object: "return { pick: pretendPick };",
      construct: "return new pretendPick(field);",
      tagged: "return pretendPick`x`;",
      bind: "return pretendPick.bind(null, field);",
    };
    for (const [name, body] of Object.entries(references)) expect(read(body) ?? [], name).toEqual([]);
  });

  it("a component that only renders helper.name is not derived, so its mount gives no item", () =>
    expectNoMount(
      { [CASE]: mounting("PretendNamed", "./pretend-named") },
      {
        [`${KIT_SRC}/pretend-named.tsx`]:
          `import { fieldRendererRegistry } from "./field-renderer-registry";\nfunction pretendPick(field) {\n  return fieldRendererRegistry.resolve(field.name, field.schema, {});\n}\n` +
          `export function PretendNamed() {\n  return <span>{pretendPick.name}</span>;\n}\n`,
      },
    ));

  it("a component whose resolving helper is declared a second time in the file is not derived", async () => {
    const m = await gate();
    const text =
      `import { fieldRendererRegistry } from "./field-renderer-registry";\nfunction pick(field) {\n  return fieldRendererRegistry.resolve(field.name, field.schema, {});\n}\n` +
      `export function PretendDefaulted({ field, view = pick(field) }) {\n  var pick = null;\n  return <span>{String(view)}</span>;\n}\n`;
    const derived = m.derivedComponents ?? (() => []);
    expect(derived("twice.tsx", text)).toEqual([]);
  });

  it("a component in a file that declares the registry's name a second time is not derived", async () => {
    const m = await gate();
    const text =
      `import { fieldRendererRegistry } from "./field-renderer-registry";\nexport function PretendA({ field }) {\n  return fieldRendererRegistry.resolve(field.name, field.schema, {});\n}\n` +
      `export function PretendB(fieldRendererRegistry) {\n  return fieldRendererRegistry;\n}\n`;
    const derived = m.derivedComponents ?? (() => []);
    expect(derived("shadow.tsx", text)).toEqual([]);
  });

  it("a component that reaches the registry in another form is not derived (next stage)", async () => {
    const m = await gate();
    const derived = m.derivedComponents ?? (() => []);
    const forms = {
      renamed: `import { fieldRendererRegistry as reg } from "./r";\nexport function A(f) { return reg.resolve(f, {}, {}); }`,
      alias: `import { fieldRendererRegistry } from "./r";\nconst r = fieldRendererRegistry;\nexport function A(f) { return r.resolve(f, {}, {}); }`,
      namespace: `import * as agents from "./r";\nexport function A(f) { return agents.fieldRendererRegistry.resolve(f, {}, {}); }`,
      element: `import { fieldRendererRegistry } from "./r";\nexport function A(f) { return fieldRendererRegistry["resolve"](f, {}, {}); }`,
      cast: `import { fieldRendererRegistry } from "./r";\nexport function A(f) { return (fieldRendererRegistry as any).resolve(f, {}, {}); }`,
    };
    for (const [name, text] of Object.entries(forms)) expect(derived(`${name}.tsx`, text), name).toEqual([]);
  });

  it("a mount of a component that names a resolving one only in a type position gives no item", () =>
    expectNoMount({ [CASE]: mounting("PretendTyped", "./pretend-neighbours") }));

  it("an import used only in type positions is no mount", () =>
    expectNoMount({
      [CASE]:
        `import type { ComponentProps } from "react";\nimport type { PretendWrapper } from "./pretend-wrapper";\nimport { type PretendArrow, PretendLabel } from "./pretend-wrapper";\n` +
        `export function Case(props: ComponentProps<typeof PretendWrapper> & ComponentProps<typeof PretendArrow>) {\n  return <PretendLabel text={String(props.field)} />;\n}\n`,
    }));

  it("a design fixture that mounts a derived component is an item like any other file", async () => {
    const m = await gate();
    const fixture = "src/app/design-fixtures/pretend/pretend-fixture.tsx";
    const files = { "src/components/pretend-src-card.tsx": plainCard("PretendSrcCard"), [fixture]: mounting("PretendSrcCard", "@/components/pretend-src-card") };
    expect(mountsAt(m, files, fixture), "a mount in a design fixture is read like any other file").toEqual(["Case:PretendSrcCard#1"]);
  });

  it("an import of a file of every kind the scan reads names that file, explicit or bare", async () => {
    const m = await gate();
    const kinds = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
    const files = {};
    const expected = {};
    kinds.forEach((ext, i) => {
      const name = `PretendKind${i}`;
      files[`${KIT_SRC}/pretend-kind-${i}${ext}`] = plainCard(name);
      for (const [how, spec] of [["explicit", `./pretend-kind-${i}${ext}`], ["bare", `./pretend-kind-${i}`]]) {
        const rel = `${KIT_SRC}/pretend-kind-${how}-${i}.tsx`;
        files[rel] = mounting(name, spec);
        expected[rel] = [`Case:${name}#1`];
      }
    });
    const mounts = m.scanRunStepRegistry(makeRoot({ ...KIT_FILES, ...files })).mounts ?? {};
    const got = Object.fromEntries(Object.keys(expected).map((rel) => [rel, mounts[rel]?.items ?? []]));
    expect(got, "an import of a file of every kind the scan reads is read, explicit or bare").toEqual(expected);
  });

  it("a test file that mounts a derived component gives no item", () =>
    expectNoMount({ [`${KIT_SRC}/__tests__/pretend-step.test.tsx`]: mounting("PretendWrapper", "../pretend-wrapper") }));

  it("a screen that mounts a mounting screen gives no item (one step)", () => expectNoMount({ [CASE]: mounting("StepA", "./pretend-step-a") }));

  it("a mount of a plain component of a resolving file gives no item", () => expectNoMount({ [CASE]: mounting("PretendLabel", "./pretend-wrapper") }));

  it("a specifier that leaves the repository root or the src folder names no file", async () => {
    const m = await gate();
    const root = makeRoot({ "x.tsx": "export {};\n", "src/x.tsx": "export {};\n" });
    const resolve = m.resolveSpecifier ?? (() => null);
    for (const spec of ["../../../x", "@/../x", "@/../../x", "pretend-pkg/x", "#pretend/x"]) expect(resolve("src/a/b.tsx", spec, root), spec).toBeNull();
  });

  it("a renamed scope of a mount inside its file is a re-key, and the write mode rewrites it; the first rule's list is untouched", async () => {
    const m = await gate();
    const root = makeRoot(KIT_FILES);
    writeBothRules(m, root);
    writeFile(join(root, STEP_A), KIT_FILES[STEP_A].replace("StepA", "StepRenamed"));
    const r = run(m, root);
    expect(r.out, "a renamed scope of a mount is a re-key").toContain(`~ [mounts] ${STEP_A}: StepRenamed:PretendWrapper#1 (was ${STEP_A}: StepA:PretendWrapper#1)`);
    expect(r.status, r.out).toBe(1);
    expect(r.out).not.toContain(`+ [mounts]`);
    expect(run(m, root, ["--write-baseline"]).status).toBe(0);
    expect(m.parseMounts(readText(m, root))).toEqual({ [STEP_A]: mountEntry("StepRenamed:PretendWrapper#1") });
    expect(m.parseList(readText(m, root))).toEqual(KIT_ITEMS);
    expect(run(m, root).status).toBe(0);
  });

  it("a new mount in a recorded file fails, the write mode refuses it, and a gone mount shrinks the list", async () => {
    const m = await gate();
    const root = makeRoot(KIT_FILES);
    writeBothRules(m, root);
    const clean = run(m, root);
    expect(clean.status, clean.out).toBe(0);
    writeFile(join(root, STEP_A), `import { PretendWrapper } from "./pretend-wrapper";\nexport function StepA({ f }) {\n  return <><PretendWrapper field={f} /><PretendWrapper field={f} /></>;\n}\n`);
    const grew = run(m, root);
    expect(grew.status, `a new mount in a recorded file fails\n${grew.out}`).toBe(1);
    expect(grew.out).toContain(`+ [mounts] ${STEP_A}: StepA:PretendWrapper#2`);
    expect(run(m, root, ["--write-baseline"]).status).toBe(1);
    writeFile(join(root, STEP_A), `export function StepA() {\n  return null;\n}\n`);
    const gone = run(m, root);
    expect(gone.status, gone.out).toBe(1);
    expect(gone.out).toContain(`- [mounts] ${STEP_A}: StepA:PretendWrapper#1`);
    expect(run(m, root, ["--write-baseline"]).status).toBe(0);
    expect(m.parseMounts(readText(m, root))).toEqual({});
    expect(run(m, root).status).toBe(0);
  });

  it(
    "a base list from before the rule seeds the mounts once; when the base holds them, a new mounting file fails against it",
    async () => {
      const m = await gate();
      const root = makeRoot({ ...KIT_FILES, ".gitignore": "node_modules/\n" });
      writeFile(join(root, m.LIST_REL), JSON.stringify({ note: "before the rule", items: KIT_ITEMS }));
      git(root, "init", "-q");
      const before = commitAll(root, "base before the rule");
      git(root, "update-ref", "refs/remotes/origin/main", before);
      writeBothRules(m, root);
      commitAll(root, "seed the mounts");
      const seed = m.checkRecord({ repoRoot: root, env: { ...NO_BASE, ...PR } });
      expect(seed.guard.lines.join("\n"), "a base list from before the rule seeds the mounts").toMatch(/introduces the rule `mounts`/);
      expect(seed.fresh).toEqual([]);
      expect(seed.guard.ok, seed.guard.lines.join("\n")).toBe(true);
      const base = commitAll(root, "base with the mounts");
      git(root, "update-ref", "refs/remotes/origin/main", base);
      const extra = `${KIT_SRC}/pretend-step-d.tsx`;
      writeFile(join(root, extra), `import { PretendArrow } from "./pretend-wrapper";\nexport function StepD() {\n  return <PretendArrow />;\n}\n`);
      writeBothRules(m, root, { ...KIT_MOUNTS, [extra]: mountEntry("StepD:PretendArrow#1") });
      commitAll(root, "a new mounting file, written into the list by hand");
      const pr = m.checkRecord({ repoRoot: root, env: { ...NO_BASE, ...PR } });
      expect(pr.fresh).toEqual([]);
      expect(pr.guard.ok, pr.guard.lines.join("\n")).toBe(false);
      expect(pr.guard.growth).toEqual([`[mounts] ${extra}: StepD:PretendArrow#1 (the base does not hold it)`]);
    },
    FIXTURE_TIMEOUT,
  );

  it("a list without the mounts of the second rule fails closed", async () => {
    const m = await gate();
    const root = makeRoot(KIT_FILES);
    writeFile(join(root, m.LIST_REL), JSON.stringify({ note: "x", items: KIT_ITEMS }));
    const r = run(m, root);
    expect(r.status, `a list without mounts fails closed\n${r.out}`).toBe(2);
    expect(r.out).toMatch(/no mounts object/);
  });
});

// The fourth stage: the rule `mounts` also reads a package specifier through the
// package's `exports` (an exact string entry), a named re-export, and a mount
// through a same-file const alias. The list names the forms it was read in
// (`mountForms`); a mount read in a form the base's list does not name is the
// seed of that form on the base comparison.
// red-first-pin: a package whose exports holds conditions gives no item (stated limit)
// red-first-pin: a pattern key of exports gives no item (stated limit)
// red-first-pin: an exports target outside its package folder gives no item
// red-first-pin: a package with main and no exports gives no item (stated limit)
// red-first-pin: a subpath that exports does not name gives no item
// red-first-pin: a package name that two packages carry gives no item
// red-first-pin: a renamed re-export gives no item (stated limit)
// red-first-pin: a re-export in a module the scan does not read is not followed
// red-first-pin: a let alias gives no item (stated limit)
// red-first-pin: an alias whose name the file declares twice gives no item
// red-first-pin: a registry call through a package specifier, a re-export or an alias is an item of the first rule
const STR_FILES = {
  "packages/pretend-str/package.json": JSON.stringify({ name: "@pretend/str", exports: "./src/card.tsx" }),
  "packages/pretend-str/src/card.tsx": plainCard("PretendStrCard"),
};

/** The mount items and their forms at `rel` of the kit plus `files`. */
function formsAt(m, files, rel = CASE) {
  const scan = m.scanRunStepRegistry(makeRoot({ ...KIT_FILES, ...files }));
  return { items: scan.mounts?.[rel]?.items ?? [], forms: scan.mountForms?.[rel] ?? {} };
}

/** A made-up screen that mounts PretendWrapper through `const Sub = <init>`. */
const aliasCase = (init, from = "./pretend-wrapper") =>
  `import { PretendWrapper } from "${from}";\nexport function Case(p) {\n  const Sub = ${init};\n  return <Sub field={p.f} />;\n}\n`;

describe("the rule mounts, stage 4: package specifiers, named re-exports and same-file aliases", () => {
  it("a package subpath that exports names is read", async () => {
    const m = await gate();
    const page = "src/app/pretend/page.tsx";
    const got = formsAt(m, { [page]: mounting("PretendWrapper", "@pretend/kit/wrapper") }, page);
    expect(got, "a mount through a package subpath is read").toEqual({ items: ["Case:PretendWrapper#1"], forms: { "Case:PretendWrapper#1": ["package"] } });
  });

  it("a package whose exports is a plain string is read", async () => {
    const m = await gate();
    const page = "src/app/pretend/str-page.tsx";
    const got = formsAt(m, { ...STR_FILES, [page]: mounting("PretendStrCard", "@pretend/str") }, page);
    expect(got.items, "a mount through a package whose exports is a plain string is read").toEqual(["Case:PretendStrCard#1"]);
  });

  it("a named re-export is followed to the declaring file", async () => {
    const m = await gate();
    const got = formsAt(m, { [CASE]: mounting("PretendWrapper", "./index") });
    expect(got, "a mount through a named re-export is read").toEqual({ items: ["Case:PretendWrapper#1"], forms: { "Case:PretendWrapper#1": ["file", "re-export"] } });
  });

  it("a package entry that re-exports the component is read", async () => {
    const m = await gate();
    const page = "src/app/pretend/entry-page.tsx";
    const got = formsAt(m, { [page]: mounting("PretendWrapper", "@pretend/kit") }, page);
    expect(got, "a mount through a package entry that re-exports is read").toEqual({
      items: ["Case:PretendWrapper#1"],
      // The package entry names its file through `exports`; its re-export names the declaring file by a relative path.
      forms: { "Case:PretendWrapper#1": ["file", "package", "re-export"] },
    });
  });

  it("a chain of named re-exports is followed", async () => {
    const m = await gate();
    const files = { [`${KIT_SRC}/pretend-outer.ts`]: `export { PretendWrapper } from "./index";\n`, [CASE]: mounting("PretendWrapper", "./pretend-outer") };
    expect(formsAt(m, files).items, "a chain of named re-exports is followed").toEqual(["Case:PretendWrapper#1"]);
  });

  it("a mount through a same-file const alias is read: plain, ??, ||, ?: and an alias of an alias", async () => {
    const m = await gate();
    const inits = {
      plain: "PretendWrapper",
      nullish: "p.override ?? PretendWrapper",
      or: "p.override || PretendWrapper",
      conditional: "p.on ? PretendWrapper : p.other",
    };
    const files = Object.fromEntries(Object.entries(inits).map(([k, init]) => [`${KIT_SRC}/pretend-alias-${k}.tsx`, aliasCase(init)]));
    files[`${KIT_SRC}/pretend-alias-chain.tsx`] =
      `import { PretendWrapper } from "./pretend-wrapper";\nexport function Case(p) {\n  const Base = PretendWrapper;\n  const Sub = p.o ?? Base;\n  return <Sub field={p.f} />;\n}\n`;
    const scan = m.scanRunStepRegistry(makeRoot({ ...KIT_FILES, ...files }));
    const got = Object.fromEntries(Object.keys(files).map((rel) => [rel, [scan.mounts?.[rel]?.items ?? [], scan.mountForms?.[rel]?.["Case:PretendWrapper#1"] ?? []]]));
    const want = Object.fromEntries(Object.keys(files).map((rel) => [rel, [["Case:PretendWrapper#1"], ["file", "alias"]]]));
    expect(got, "a mount through a same-file alias is read in every alias form").toEqual(want);
  });

  it("an alias declared in a callback and mounted in a render prop is recorded at the enclosing component", async () => {
    const m = await gate();
    const text =
      `import { PretendWrapper } from "./pretend-wrapper";\nexport function Case({ fields }) {\n  return <div>{fields.map((f) => {\n` +
      `    const Sub = f.picked?.renderer ?? PretendWrapper;\n    return <Ctl key={f.name} render={() => <Sub field={f} />} />;\n  })}</div>;\n}\n`;
    expect(formsAt(m, { [CASE]: text }).items, "an alias in a callback mounted in a render prop is read").toEqual(["Case:PretendWrapper#1"]);
  });

  it("an alias of a component imported through a package subpath is read", async () => {
    const m = await gate();
    const page = "src/app/pretend/alias-page.tsx";
    const got = formsAt(m, { [page]: aliasCase("p.override ?? PretendWrapper", "@pretend/kit/wrapper") }, page);
    expect(got, "an alias of a package import is read").toEqual({ items: ["Case:PretendWrapper#1"], forms: { "Case:PretendWrapper#1": ["package", "alias"] } });
  });

  it("a component that imports the registry through a package specifier is derived, and its mount through a subpath is read", async () => {
    const m = await gate();
    const page = "src/app/pretend/reg-page.tsx";
    const files = {
      "packages/pretend-reg/package.json": JSON.stringify({ name: "@pretend/reg", exports: { "./card": "./src/card.tsx", "./registry": "./src/registry.ts" } }),
      "packages/pretend-reg/src/registry.ts": `export const fieldRendererRegistry = { resolve: () => null };\n`,
      "packages/pretend-reg/src/card.tsx":
        `import { fieldRendererRegistry } from "@pretend/reg/registry";\nexport function PretendRegCard({ field }) {\n  return fieldRendererRegistry.resolve(field.name, field.schema, {}) ? <span /> : null;\n}\n`,
      [page]: mounting("PretendRegCard", "@pretend/reg/card"),
    };
    expect(formsAt(m, files, page).items, "a component that imports the registry through a package specifier is derived and its package mount read").toEqual([
      "Case:PretendRegCard#1",
    ]);
  });

  it("a registry call through a package specifier, a re-export or an alias is an item of the first rule", async () => {
    const m = await gate();
    const call = `export function A(f) {\n  return fieldRendererRegistry.resolve(f.name, f.schema, {});\n}\n`;
    expect(m.itemsOfSource("p.tsx", `import { fieldRendererRegistry } from "@pretend/kit/registry";\n${call}`)).toEqual(["A#1"]);
    expect(m.itemsOfSource("r.tsx", `import { fieldRendererRegistry } from "./index";\n${call}`)).toEqual(["A#1"]);
    expect(
      m.itemsOfSource("a.tsx", `import { fieldRendererRegistry } from "./r";\nconst reg = fieldRendererRegistry;\nexport function A(f) {\n  return reg.resolve(f.name, f.schema, {});\n}\n`),
    ).toEqual(["A#1"]);
  });

  it("the specifier resolution reads the exact exports entry and nothing else", async () => {
    const m = await gate();
    const root = makeRoot({ ...KIT_FILES, ...STR_FILES });
    const resolve = m.resolveSpecifier ?? (() => null);
    const got = {
      sub: resolve("src/a.tsx", "@pretend/kit/wrapper", root),
      entry: resolve("src/a.tsx", "@pretend/kit", root),
      str: resolve("src/a.tsx", "@pretend/str", root),
      strSub: resolve("src/a.tsx", "@pretend/str/card", root),
      unnamed: resolve("src/a.tsx", "@pretend/kit/pretend-wrapper", root),
      dotted: resolve("src/a.tsx", "@pretend/kit/../kit/wrapper", root),
      slash: resolve("src/a.tsx", "@pretend/kit/wrapper/", root),
    };
    expect(got, "the specifier resolution reads the exact exports entry").toEqual({
      sub: DECLARING,
      entry: `${KIT_SRC}/index.ts`,
      str: "packages/pretend-str/src/card.tsx",
      strSub: null,
      unnamed: null,
      dotted: null,
      slash: null,
    });
  });

  it("a package whose exports holds conditions gives no item (stated limit)", () =>
    expectNoMount(
      { "src/app/pretend/cond-page.tsx": mounting("PretendCondCard", "@pretend/cond") },
      {
        "packages/pretend-cond/package.json": JSON.stringify({ name: "@pretend/cond", exports: { import: "./src/card.tsx", default: "./src/card.tsx" } }),
        "packages/pretend-cond/src/card.tsx": plainCard("PretendCondCard"),
      },
    ));

  it("a pattern key of exports gives no item (stated limit)", () =>
    expectNoMount(
      { "src/app/pretend/pat-page.tsx": mounting("PretendPatCard", "@pretend/pat/card") },
      {
        "packages/pretend-pat/package.json": JSON.stringify({ name: "@pretend/pat", exports: { "./*": "./src/*.tsx" } }),
        "packages/pretend-pat/src/card.tsx": plainCard("PretendPatCard"),
      },
    ));

  it("an exports target outside its package folder gives no item", () =>
    expectNoMount(
      { "src/app/pretend/out-page.tsx": mounting("PretendWrapper", "@pretend/leak/wrapper") },
      { "packages/pretend-leak/package.json": JSON.stringify({ name: "@pretend/leak", exports: { "./wrapper": "../pretend-kit/src/pretend-wrapper.tsx" } }) },
    ));

  it("a package with main and no exports gives no item (stated limit)", () =>
    expectNoMount(
      { "src/app/pretend/main-page.tsx": mounting("PretendMainCard", "@pretend/main") },
      {
        "packages/pretend-main/package.json": JSON.stringify({ name: "@pretend/main", main: "./src/card.tsx" }),
        "packages/pretend-main/src/card.tsx": plainCard("PretendMainCard"),
      },
    ));

  it("a subpath that exports does not name gives no item", () =>
    expectNoMount({ "src/app/pretend/unnamed-page.tsx": mounting("PretendWrapper", "@pretend/kit/pretend-wrapper") }));

  it("a package name that two packages carry gives no item", () =>
    expectNoMount(
      { "src/app/pretend/twice-page.tsx": mounting("PretendWrapper", "@pretend/kit/wrapper") },
      { "packages/pretend-kit-copy/package.json": JSON.stringify({ name: "@pretend/kit", exports: { "./wrapper": "./src/pretend-wrapper.tsx" } }) },
    ));

  it("a renamed re-export gives no item (stated limit)", () =>
    expectNoMount({ [CASE]: mounting("PretendWrapper", "./pretend-renamed") }, { [`${KIT_SRC}/pretend-renamed.ts`]: `export { PretendArrow as PretendWrapper } from "./pretend-wrapper";\n` }));

  it("a re-export in a module the scan does not read is not followed", () =>
    expectNoMount(
      { "src/app/pretend/outside-page.tsx": mounting("PretendWrapper", "@pretend/outside") },
      {
        "packages/pretend-outside/package.json": JSON.stringify({ name: "@pretend/outside", exports: { ".": "./index.ts" } }),
        "packages/pretend-outside/index.ts": `export { PretendWrapper } from "../pretend-kit/src/pretend-wrapper";\n`,
      },
    ));

  it("a let alias gives no item (stated limit)", () => expectNoMount({ [CASE]: aliasCase("PretendWrapper").replace("const Sub", "let Sub") }));

  it("an alias whose name the file declares twice gives no item", () =>
    expectNoMount({ [CASE]: `${aliasCase("PretendWrapper")}export function Other() {\n  const Sub = null;\n  return Sub;\n}\n` }));

  it(
    "a mount read in a form the base's list does not name is the seed of that form; a new mount in a form the base reads still fails",
    async () => {
      const m = await gate();
      const root = makeRoot({ ...KIT_FILES, ".gitignore": "node_modules/\n" });
      writeFile(join(root, m.LIST_REL), `${JSON.stringify({ note: "before stage 4", items: KIT_ITEMS, mounts: KIT_MOUNTS }, null, 2)}\n`);
      git(root, "init", "-q");
      const base = commitAll(root, "base read in the form file only");
      git(root, "update-ref", "refs/remotes/origin/main", base);
      const page = "src/app/pretend/pkg-page.tsx";
      writeFile(join(root, page), mounting("PretendWrapper", "@pretend/kit/wrapper"));
      writeBothRules(m, root, { ...KIT_MOUNTS, [page]: mountEntry("Case:PretendWrapper#1") });
      commitAll(root, "a mount through a package subpath, seeded");
      const seed = m.checkRecord({ repoRoot: root, env: { ...NO_BASE, ...PR } });
      const seedLines = seed.guard.lines.join("\n");
      expect(seed.guard.ok, `a mount read in a form the base's list does not name is the seed of that form\n${seedLines}`).toBe(true);
      expect(seedLines).toContain(`[mounts] ${page}: Case:PretendWrapper#1 (read in the form package)`);
      expect(seed.fresh).toEqual([]);
      const extra = `${KIT_SRC}/pretend-step-e.tsx`;
      writeFile(join(root, extra), `import { PretendArrow } from "./pretend-wrapper";\nexport function StepE() {\n  return <PretendArrow />;\n}\n`);
      writeBothRules(m, root, { ...KIT_MOUNTS, [page]: mountEntry("Case:PretendWrapper#1"), [extra]: mountEntry("StepE:PretendArrow#1") });
      commitAll(root, "and a new mount in the form file");
      const pr = m.checkRecord({ repoRoot: root, env: { ...NO_BASE, ...PR } });
      expect(pr.fresh).toEqual([]);
      expect(pr.guard.ok, "a new mount in a form the base reads still fails").toBe(false);
      expect(pr.guard.growth).toEqual([`[mounts] ${extra}: StepE:PretendArrow#1 (the base does not hold it)`]);
    },
    FIXTURE_TIMEOUT,
  );

  it("a list without the forms the check reads fails closed", async () => {
    const m = await gate();
    const root = makeRoot(KIT_FILES);
    writeFile(join(root, m.LIST_REL), JSON.stringify({ note: "x", items: KIT_ITEMS, mounts: KIT_MOUNTS }));
    const none = run(m, root);
    expect(none.status, `a list without the forms the check reads fails closed\n${none.out}`).toBe(2);
    expect(none.out).toMatch(/mountForms/);
    writeBothRules(m, root);
    expect(run(m, root).status).toBe(0);
  });

  it("a list that names fewer forms than the check reads fails closed", async () => {
    const m = await gate();
    const root = makeRoot(KIT_FILES);
    writeFile(join(root, m.LIST_REL), JSON.stringify({ note: "x", items: KIT_ITEMS, mountForms: ["file"], mounts: KIT_MOUNTS }));
    const fewer = run(m, root);
    expect(fewer.status, `a list that names fewer forms than the check reads fails closed\n${fewer.out}`).toBe(2);
    expect(fewer.out).toMatch(/not the forms the check reads/);
  });

  it("a package.json under packages/ that does not parse fails closed", async () => {
    const m = await gate();
    const root = makeRoot({ ...KIT_FILES, "packages/pretend-broken/package.json": "{ not json" });
    writeBothRules(m, root);
    const r = run(m, root);
    expect(r.status, `a package.json that does not parse fails closed\n${r.out}`).toBe(2);
    expect(r.out).toMatch(/packages\/pretend-broken\/package\.json cannot be read/);
  });
});

// ---------------------------------------------------------------------------
// The rule `floor` (cinatra#5943, check 5 of cinatra#5941): every mount of the
// surface renderer hands it core's Continue as its floor. Made-up screens.
// ---------------------------------------------------------------------------

const FLOOR_RENDERER = `${KIT_SRC}/a2ui-surface-renderer.tsx`;
const FLOOR_CONTROL = `${KIT_SRC}/pretend-control.tsx`;
const FLOOR_FILES = {
  [`${KIT}/package.json`]: JSON.stringify({ name: "@pretend/kit", exports: { "./control": "./src/pretend-control.tsx", "./renderer": "./src/a2ui-surface-renderer.tsx" } }),
  [FLOOR_RENDERER]: `export function A2UiSurfaceRenderer({ frames, floor }) {\n  return <div>{frames.length}{floor ? floor({ held: true, press: () => {} }) : null}</div>;\n}\n`,
  // The row draws the control through a same-file component; the plain button carries no anchor.
  [FLOOR_CONTROL]: `
export function PretendContinue({ held, onPress }) {
  return <button type="button" data-action="submit-hitl-screen" disabled={held} onClick={onPress}>Continue</button>;
}
export const PretendContinueRow = (p) => <div><PretendContinue {...p} /></div>;
export function PretendPlainButton({ onPress }) {
  return <button type="button" onClick={onPress}>Continue</button>;
}
`,
  [`${KIT_SRC}/index.ts`]: `export { A2UiSurfaceRenderer } from "./a2ui-surface-renderer";\nexport { PretendContinue } from "./pretend-control";\n`,
};
const FLOOR_IMPORTS = `import { A2UiSurfaceRenderer } from "./a2ui-surface-renderer";\nimport { PretendContinue, PretendContinueRow, PretendPlainButton } from "./pretend-control";\n`;
/** A made-up screen that mounts the renderer with `attributes`, after `before` in its body. */
const floorScreen = (attributes, { imports = FLOOR_IMPORTS, before = "", tag = "A2UiSurfaceRenderer" } = {}) =>
  `${imports}export function Case(p) {\n${before}\n  return <${tag} frames={p.frames} onAction={p.send} ${attributes} />;\n}\n`;
/** The findings of the rule at the made-up screen, each without its file and item. */
function floorsAt(m, text) {
  const scan = m.scanRunStepRegistry(makeRoot({ ...FLOOR_FILES, [CASE]: text }));
  const item = `${CASE}: Case:A2UiSurfaceRenderer#1`;
  expect(scan.floors?.mounts, "the rule floor reads the mount").toEqual([item]);
  return scan.floors.findings.map((f) => f.replace(`${item}: `, ""));
}

// red-first-expect: the rule floor reads the mount
// red-first-expect: the command fails on a mount without a floor
describe("the rule floor: a mount of the surface renderer hands it core's Continue", () => {
  const CONTINUE = "<PretendContinue held={held} onPress={press} />";
  const good = {
    "in place": [`floor={({ held, press }) => ${CONTINUE}}`],
    "nested, beside a hint": [`floor={({ held, press }) => (<div><p>Hint</p>{p.wide ? <PretendContinueRow held={held} onPress={press} /> : ${CONTINUE}}</div>)}`],
    "every return of a block": [`floor={function ({ held, press }) { if (p.wide) return <><PretendContinueRow held={held} onPress={press} /></>; return ${CONTINUE}; }}`],
    "a named callback": ["floor={renderFloor}", { before: `  const renderFloor = useCallback(({ held, press }) => ${CONTINUE}, []);`, imports: `import { useCallback } from "react";\n${FLOOR_IMPORTS}` }],
    "a named function": ["floor={renderFloor}", { before: `  function renderFloor({ held, press }) {\n    return ${CONTINUE};\n  }` }],
    "renderer and control through a package": [
      `floor={({ held, press }) => ${CONTINUE}}`,
      { imports: `import { A2UiSurfaceRenderer } from "@pretend/kit/renderer";\nimport { PretendContinue } from "@pretend/kit/control";\n` },
    ],
    "renderer and control through a re-export": [`floor={({ held, press }) => ${CONTINUE}}`, { imports: `import { A2UiSurfaceRenderer, PretendContinue } from "./index";\n` }],
    "a control of the same file": [
      `floor={({ held }) => <OwnContinue held={held} />}`,
      { imports: `${FLOOR_IMPORTS}function OwnContinue({ held }) {\n  return <button data-action={"submit-hitl-screen"} disabled={held}>Continue</button>;\n}\n` },
    ],
    "both arms of an if, and a switch with a default": [
      `floor={({ held, press }) => { if (p.wide) { return ${CONTINUE}; } else { switch (p.size) { case 1: case 2: return <PretendContinueRow held={held} onPress={press} />; default: throw new Error("size"); } } }}`,
    ],
    "a const, in the floor and in the control": [
      `floor={({ held }) => { const row = <div><OwnContinue held={held} /></div>; return row; }}`,
      { imports: `${FLOOR_IMPORTS}function OwnContinue({ held }) {\n  if (!held) return <p><button data-action="submit-hitl-screen">Continue</button></p>;\n  const control = <button data-action="submit-hitl-screen" disabled>Continue</button>;\n  return control;\n}\n` },
    ],
    "a control that is a class": [
      `floor={() => <OwnContinue />}`,
      { imports: `import { Component } from "react";\n${FLOOR_IMPORTS}class OwnContinue extends Component {\n  render() {\n    return <button data-action="submit-hitl-screen">Continue</button>;\n  }\n}\n` },
    ],
    "a read-only replay that draws no control": ["disabled floor={() => null}"],
    "a replay written with true": ["disabled={true} floor={() => null}"],
  };
  for (const [name, [attributes, options]] of Object.entries(good)) {
    it(`passes: ${name}`, async () => {
      expect(floorsAt(await gate(), floorScreen(attributes, options))).toEqual([]);
    });
  }

  const NO_FLOOR = /^no floor: /;
  const UNREAD = /^its floor is no function this check can read/;
  const NO_CONTINUE = /^its floor does not always draw core's Continue/;
  const bad = {
    "no floor": ["", NO_FLOOR],
    "no floor on a disabled surface": ["disabled", NO_FLOOR],
    "a floor only a spread could carry": ["{...p}", /^a spread on the mount: /],
    "an undefined floor": ["floor={undefined}", UNREAD],
    "a floor handed on from a prop": ["floor={p.floor}", UNREAD],
    "a floor that draws nothing": ["floor={() => null}", NO_CONTINUE],
    "a floor that draws nothing while sending": ["disabled={p.sending} floor={() => null}", NO_CONTINUE],
    "another button": ["floor={({ press }) => <PretendPlainButton onPress={press} />}", NO_CONTINUE],
    "Continue hidden while it is held": [`floor={({ held, press }) => (held ? null : ${CONTINUE})}`, NO_CONTINUE],
    "Continue behind a condition": [`floor={({ held, press }) => !held && ${CONTINUE}}`, NO_CONTINUE],
    "one return without Continue": [`floor={({ held, press }) => { if (held) return null; return ${CONTINUE}; }}`, NO_CONTINUE],
    // A path that runs off the function's end draws nothing.
    "an if with nothing after it": [`floor={({ held, press }) => { if (!held) return ${CONTINUE}; }}`, NO_CONTINUE],
    "an else that returns nothing": [`floor={({ held, press }) => { if (!held) return ${CONTINUE}; else p.note(); }}`, NO_CONTINUE],
    "a switch without a default": [`floor={({ held, press }) => { switch (p.size) { case 1: return ${CONTINUE}; } }}`, NO_CONTINUE],
    "a switch whose last clause breaks": [`floor={({ held, press }) => { switch (p.size) { case 1: return ${CONTINUE}; default: break; } }}`, NO_CONTINUE],
    "a switch that may break first": [`floor={({ held, press }) => { switch (p.size) { case 1: if (held) break; return ${CONTINUE}; default: return ${CONTINUE}; } }}`, NO_CONTINUE],
    "a catch that returns nothing": [`floor={({ held, press }) => { try { return ${CONTINUE}; } catch { p.note(); } }}`, NO_CONTINUE],
    "a loop that may not run": [`floor={({ held, press }) => { for (const one of p.many) return ${CONTINUE}; }}`, NO_CONTINUE],
    "a floor that answers later": [`floor={async ({ held, press }) => ${CONTINUE}}`, NO_CONTINUE],
    // A component is core's Continue by what it draws, never by what stands in it.
    ...Object.fromEntries(
      Object.entries({
        "draws it under a condition": `return p.on ? ${"<Anchored />"} : null;`,
        "draws it behind &&": `return <div>{p.on && ${"<Anchored />"}}</div>;`,
        "builds it and draws nothing": `const control = ${"<Anchored />"};\n  p.keep(control);\n  return null;`,
        "builds it in a callback": `const later = () => ${"<Anchored />"};\n  return <i onClick={later} />;`,
        "draws it on one path only": `if (p.on) return ${"<Anchored />"};`,
        "hands it on as a prop": `return <Keeper control={${"<Anchored />"}} />;`,
      }).flatMap(([what, body]) =>
        ['<button data-action="submit-hitl-screen">Continue</button>', "<PretendContinue />"].map((control, i) => [
          `a component that ${what} (${i ? "through core's control" : "the control itself"})`,
          ["floor={() => <Maybe />}", NO_CONTINUE, { imports: `${FLOOR_IMPORTS}function Maybe(p) {\n  ${body.replace("<Anchored />", control)}\n}\n` }],
        ]),
      ),
    ),
  };
  for (const [name, [attributes, why, options]] of Object.entries(bad)) {
    it(`fails: ${name}`, async () => {
      const found = floorsAt(await gate(), floorScreen(attributes, options));
      expect(found).toHaveLength(1);
      expect(found[0]).toMatch(why);
    });
  }

  // A spread on the mount may override `floor` or `disabled`, and a binding
  // assigned again may name another function when it is drawn: both fail.
  // Each clause of a switch runs on into the next, and a class may write its
  // render as a property: both are read.
  const SPREAD = /^a spread on the mount: its floor cannot be read \(write floor and disabled directly on the mount, with no spread\)$/;
  const REASSIGNED = /^its floor renderFloor is assigned again in the file: /;
  const FLOOR_FN = `({ held, press }) => ${CONTINUE}`;
  it("a spread on the mount fails, before or after the floor, a disabled replay too", async () => {
    const m = await gate();
    for (const attributes of [`floor={${FLOOR_FN}} {...p}`, `{...p} floor={${FLOOR_FN}}`, "disabled floor={() => null} {...p.more}", `floor={${FLOOR_FN}} {...{ floor: () => null }}`]) {
      const found = floorsAt(m, floorScreen(attributes));
      expect(found.length === 1 && SPREAD.test(found[0]), `a spread on the mount fails: ${attributes} -> ${JSON.stringify(found)}`).toBe(true);
    }
  });
  it("a floor assigned again fails, whatever the assignment", async () => {
    const m = await gate();
    for (const [declare, assign] of [
      [`let renderFloor = ${FLOOR_FN};`, "if (p.off) renderFloor = () => null;"],
      [`let renderFloor = ${FLOOR_FN};`, "renderFloor ||= () => null;"],
      [`let renderFloor = ${FLOOR_FN};`, "[renderFloor] = p.pair;"],
      [`let renderFloor = ${FLOOR_FN};`, "({ renderFloor } = p);"],
      [`let renderFloor = ${FLOOR_FN};`, "for (renderFloor of p.many);"],
      [`function renderFloor({ held, press }) {\n    return ${CONTINUE};\n  }`, "if (p.off) renderFloor = () => null;"],
    ]) {
      const found = floorsAt(m, floorScreen("floor={renderFloor}", { before: `  ${declare}\n  ${assign}` }));
      expect(found.length === 1 && REASSIGNED.test(found[0]), `a floor assigned again fails: ${assign} -> ${JSON.stringify(found)}`).toBe(true);
    }
  });
  it("a control assigned again is no Continue", async () => {
    const own = `function OwnContinue() {\n  return <button data-action="submit-hitl-screen">Continue</button>;\n}\n`;
    const found = floorsAt(await gate(), floorScreen("floor={() => <OwnContinue />}", { imports: `${FLOOR_IMPORTS}${own}if (globalThis.off) OwnContinue = () => null;\n` }));
    expect(found.length === 1 && NO_CONTINUE.test(found[0]), `a control assigned again is no Continue: ${JSON.stringify(found)}`).toBe(true);
  });
  it("a switch is read clause by clause into the next: a clause that runs on into the default passes, a labelled break out of the switch fails", async () => {
    const m = await gate();
    for (const body of [
      `switch (p.size) { case 1: p.note(); default: return ${CONTINUE}; }`,
      `switch (p.size) { case 1: p.note(); case 2: { p.more(); } default: p.last(); return ${CONTINUE}; }`,
      `switch (p.size) { default: p.note(); case 1: return ${CONTINUE}; }`,
      `switch (p.size) { case 1: for (const one of p.many) { if (one) break; } p.note(); default: return ${CONTINUE}; }`,
    ]) {
      expect(floorsAt(m, floorScreen(`floor={({ held, press }) => { ${body} }}`)), `a clause that runs on into the default passes: ${body}`).toEqual([]);
    }
    for (const body of [
      `switch (p.size) { case 1: return ${CONTINUE}; default: p.note(); }`,
      `out: switch (p.size) { case 1: for (const one of p.many) { if (one) break out; } return ${CONTINUE}; default: return ${CONTINUE}; }`,
      `switch (p.size) { default: return ${CONTINUE}; case 1: p.note(); }`,
    ]) {
      const found = floorsAt(m, floorScreen(`floor={({ held, press }) => { ${body} }}`));
      expect(found.length === 1 && NO_CONTINUE.test(found[0]), `a labelled break out of the switch fails, as a last clause that runs off: ${body} -> ${JSON.stringify(found)}`).toBe(true);
    }
  });
  it("a class's render written as a property is read; a static render is no render", async () => {
    const m = await gate();
    const cls = (member) => ({ imports: `import { Component } from "react";\n${FLOOR_IMPORTS}class OwnContinue extends Component {\n  ${member}\n}\n` });
    for (const member of ['render = () => <button data-action="submit-hitl-screen">Continue</button>;', 'render = function () {\n    return <button data-action="submit-hitl-screen">Continue</button>;\n  };']) {
      expect(floorsAt(m, floorScreen("floor={() => <OwnContinue />}", cls(member))), `a render written as a property passes: ${member}`).toEqual([]);
    }
    for (const member of ['static render() {\n    return <button data-action="submit-hitl-screen">Continue</button>;\n  }', "render = null;"]) {
      const found = floorsAt(m, floorScreen("floor={() => <OwnContinue />}", cls(member)));
      expect(found.length === 1 && NO_CONTINUE.test(found[0]), `a static render is no render, nor a render that is no function: ${member} -> ${JSON.stringify(found)}`).toBe(true);
    }
  });

  it("fails: a mount through a same-file alias without a floor", async () => {
    expect(floorsAt(await gate(), floorScreen("", { tag: "Surface", before: "  const Surface = A2UiSurfaceRenderer;" }))[0]).toMatch(NO_FLOOR);
  });

  it("the command fails on a finding, prints the fix, and the write mode records nothing of it", async () => {
    const m = await gate();
    const root = makeRoot({ ...FLOOR_FILES, [CASE]: floorScreen("") });
    writeList(m, root, {});
    const r = run(m, root);
    expect(r.status, `the command fails on a mount without a floor\n${r.out}`).toBe(1);
    expect(r.out).toContain(`[floor] ${CASE}: Case:A2UiSurfaceRenderer#1: no floor`);
    expect(r.out).toContain("core's Continue control");
    expect(run(m, root, ["--write-baseline"]).status).toBe(0);
    expect(run(m, root).status, "a written list does not carry the finding").toBe(1);
    writeFile(join(root, CASE), floorScreen(good["in place"][0]));
    expect(run(m, root).status).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// The other half of the rule `floor`, by behaviour: the product's own renderer,
// given a floor, draws the floor once and no send of its own.
// ---------------------------------------------------------------------------

// red-first-pin: given a floor, the surface renderer draws it once and no button of its own but a Try again in the alert
describe("the rule floor: the surface renderer beside its host's floor", () => {
  it(
    "given a floor, the surface renderer draws it once and no button of its own but a Try again in the alert",
    async () => {
      const { createElement } = await import("react");
      const { renderToStaticMarkup } = await import("react-dom/server");
      const { A2UiSurfaceRenderer } = await import("../../../packages/agents/src/a2ui-surface-renderer.tsx");
      const { translateChoiceGateToA2Ui, translateFormStepToA2Ui } = await import("../../../packages/agent-ui-protocol/src/a2ui-choice-translator.ts");
      const { readA2UiFrame } = await import("../../../packages/agent-ui-protocol/src/a2ui-messages.ts");
      const choice = (over = {}) =>
        translateChoiceGateToA2Ui({
          surfaceId: "run-f:hitl:step-f", question: "Which plinth?", rows: [{ id: "p-1", title: "Plinth one" }, { id: "p-2", title: "Plinth two" }],
          selection: "one", minSelected: 1, emptyText: "No plinth.", errorText: "Plinths unreadable.", read: "ok", submitAction: { name: "submit", label: "Use it" }, ...over,
        });
      const field = (name, kind, seed) => ({ name, kind, label: name, description: null, required: false, seed });
      const twoSends = structuredClone(choice());
      const { components } = twoSends.find((f) => "updateComponents" in f).updateComponents;
      components.find((c) => c.id === "root").children.push("other-send");
      components.push({ id: "other-label", component: "Text", text: "Another send" }, { ...components.find((c) => c.id === "submit-btn"), id: "other-send", child: "other-label" });
      const readings = {
        "one pick": [choice(), []],
        "several picks": [choice({ selection: "several" }), []],
        "an empty list": [choice({ rows: [] }), []],
        "a failed read": [choice({ rows: [], read: "failed" }), []],
        "a failed read with a retry": [choice({ rows: [], read: "failed", retryAction: { name: "retry", label: "Ask again" } }), ["Ask again"]],
        "a form": [
          translateFormStepToA2Ui("run-f:hitl:step-f", { heading: "Plinth", description: null, fields: [field("name", "shortText", null), field("note", "longText", null), field("keep", "boolean", false)] }),
          [],
        ],
        "two sends": [twoSends, []],
      };
      for (const [name, [messages, expected]] of Object.entries(readings)) {
        const html = renderToStaticMarkup(
          createElement(A2UiSurfaceRenderer, {
            frames: messages.map((f) => readA2UiFrame(f, "run-f")), onAction: () => {}, disabled: false,
            floor: () => createElement("i", { "data-stand-in-floor": "" }),
          }),
        );
        expect(html, `${name}: the surface is drawn`).toContain('data-a2ui-surface="drawn"');
        expect(html.split("data-stand-in-floor").length - 1, `${name}: the floor is drawn once`).toBe(1);
        // An option's mark is a button with a role (radio, checkbox); every other button is a control.
        const controls = [...html.matchAll(/<button\b([^>]*)>(.*?)<\/button>/gs)].filter(([, attributes]) => !/\srole="/.test(attributes)).map(([, , body]) => [...`>${body}`.matchAll(/>([^<]*)/g)].map(([, text]) => text).join(""));
        expect(controls, `${name}: the surface draws no send of its own`).toEqual(expected);
      }
    },
    RECORD_TIMEOUT,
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
      const { fresh, rekeyed = [], stale, guard, floors } = m.checkRecord({ repoRoot: REAL_ROOT, env: process.env });
      expect(floors?.mounts.length ?? 0, "the rule floor finds the product's mount of the surface renderer").toBeGreaterThan(0);
      expect(floors.findings, "a mount of the surface renderer without core's Continue as its floor").toEqual([]);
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
