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
// red-first-expect: a rename inside the file reads as a re-key, not as a new item
// red-first-expect: a whole-file move carries its items, not a new item
// red-first-expect: a call that changes scope inside its file is a re-key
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

// The third stage: the rule `mounts`, one form only. A file that imports a
// component by its name from the file that declares it, and mounts that name
// as a JSX element, has an item when the component's own code resolves through
// the registry. Every other form of reaching a component is the next stage and
// gives no item here.
// red-first-expect: a direct mount through a relative import is read
// red-first-expect: two direct mounts in one scope are counted
// red-first-expect: a direct mount of a const arrow component that resolves through a same-file helper is read
// red-first-expect: a direct mount of a class component that mounts a same-file resolving component is read
// red-first-expect: a direct mount through a package subpath that is the declaring file is read
// red-first-expect: a direct mount through the @/ path is read
// red-first-expect: the derived components are the exported declarations whose own code resolves
// red-first-expect: a renamed scope of a mount is a re-key
// red-first-expect: a new mount in a recorded file fails
// red-first-expect: a base list from before the rule seeds the mounts
// red-first-expect: a list without mounts fails closed
// red-first-expect: a direct mount through a package whose exports is a plain string is read
// red-first-expect: a direct mount through a .jsx specifier of a .tsx file is read
// red-first-expect: a direct mount of a const function expression component is read
// red-first-expect: a direct mount through a directory import is read
// red-first-expect: a specifier with a query or a hash names its file
// red-first-expect: a specifier that walks out of the repository root names no file
// red-first-expect: a .js, .mjs, .cjs and .jsx specifier names its .ts, .mts, .cts and .tsx file
// red-first-expect: a name after a dot, a key, an attribute name and a declaration is no use of a resolving helper
// red-first-expect: new.target, import.meta and a namespaced attribute are no use of a resolving helper
// red-first-pin: the first rule's items of the made-up declaring file are unchanged
// red-first-pin: a mount through a named re-export of a package entry gives no item (next stage)
// red-first-pin: a mount through a star re-export gives no item (next stage)
// red-first-pin: a mount through a namespace import gives no item (next stage)
// red-first-pin: a mount of a default import gives no item (next stage)
// red-first-pin: a mount of a renamed import gives no item (next stage)
// red-first-pin: a mount through a same-file alias gives no item (next stage)
// red-first-pin: a mount by createElement gives no item (next stage)
// red-first-pin: a mount through a lazy import gives no item (next stage)
// red-first-pin: a parameter that shadows the import is not a mount of it
// red-first-pin: a local constant that shadows the import is not a mount of it
// red-first-pin: an import used only in type positions is no mount
// red-first-pin: a design fixture that mounts a derived component gives no item
// red-first-pin: a test file that mounts a derived component gives no item
// red-first-pin: a mount of a plain component of a resolving file gives no item
// red-first-pin: a mount of a component that names a resolving one only in a type position gives no item
// red-first-pin: a mount of a component whose parameter has the name of a resolving one gives no item
// red-first-pin: a mount of an overloaded declaration gives no item (next stage)
// red-first-pin: a mount of a wrapper expression gives no item (next stage)
// red-first-pin: a mount of a name exported by an export list gives no item (next stage)
// red-first-pin: a screen that mounts a mounting screen gives no item (one step)
// red-first-pin: a mount of a component that uses the name of a resolving helper only as a loop label gives no item
const KIT = "packages/pretend-kit";
const KIT_SRC = `${KIT}/src`;
const DECLARING = `${KIT_SRC}/pretend-wrapper.tsx`;
const NEIGHBOURS = `${KIT_SRC}/pretend-neighbours.tsx`;
const STEP_A = `${KIT_SRC}/pretend-step-a.tsx`;
const CASE = `${KIT_SRC}/pretend-case.tsx`;

/** A made-up declaring file: a function, a const arrow function and a class that resolve, and a plain label. */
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

export class PretendClassCard {
  render() {
    return <PretendWrapper field={this.field} />;
  }
}

export function PretendLabel({ text }) {
  return <span>{text}</span>;
}
`;

/**
 * A made-up file of neighbouring forms around one resolving component
 * (PretendCore): only PretendDirect is a derived component of this stage.
 */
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
export function PretendShadowed({ PretendCore }) {
  return <PretendCore />;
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

const KIT_FILES = {
  [`${KIT}/package.json`]: JSON.stringify({ name: "@pretend/kit", exports: { ".": "./src/index.ts", "./wrapper": "./src/pretend-wrapper.tsx" } }),
  [DECLARING]: DECLARING_TEXT,
  [NEIGHBOURS]: NEIGHBOURS_TEXT,
  [`${KIT_SRC}/index.ts`]: `export { PretendWrapper } from "./pretend-wrapper";\n`,
  [`${KIT_SRC}/pretend-star.ts`]: `export * from "./pretend-wrapper";\n`,
  [STEP_A]: `import { PretendWrapper } from "./pretend-wrapper";\nexport function StepA({ f }) {\n  return <PretendWrapper field={f} />;\n}\n`,
};
const KIT_ITEMS = { [DECLARING]: entry("PretendWrapper#1", "pickPretendEntry#1"), [NEIGHBOURS]: entry("PretendCore#1") };
const mountEntry = (...items) => ({ issue: "cinatra#5649", count: items.length, items });
const KIT_MOUNTS = { [STEP_A]: mountEntry("StepA:PretendWrapper#1") };
const writeBothRules = (m, root, mounts = KIT_MOUNTS) => writeFile(join(root, m.LIST_REL), m.listDocument(KIT_ITEMS, {}, mounts));
const readText = (m, root) => readFileSync(join(root, m.LIST_REL), "utf8");

/** The mount items of the made-up file `text` at `rel`, beside the kit. */
function mountsOfCase(m, text, rel = CASE) {
  const mounts = m.scanRunStepRegistry(makeRoot({ ...KIT_FILES, [rel]: text })).mounts ?? {};
  return mounts[rel]?.items ?? [];
}

/**
 * The made-up file `text` at `rel` has no mount item. Where the rule exists,
 * the same scan still reads the direct mount beside it (the control).
 */
async function expectNoMount(text, rel = CASE) {
  const m = await gate();
  const mounts = m.scanRunStepRegistry(makeRoot({ ...KIT_FILES, [rel]: text })).mounts;
  expect(mounts?.[rel]?.items ?? []).toEqual([]);
  if (mounts) expect(mounts[STEP_A]?.items).toEqual(["StepA:PretendWrapper#1"]);
}

describe("the rule mounts: a direct mount of a component that resolves", () => {
  it("the first rule's items of the made-up declaring file are unchanged", async () => {
    const m = await gate();
    expect(m.itemsOfSource("w.tsx", DECLARING_TEXT)).toEqual(["pickPretendEntry#1", "PretendWrapper#1"]);
    expect(m.itemsOfSource("n.tsx", NEIGHBOURS_TEXT)).toEqual(["PretendCore#1"]);
  });

  it("a function component imported by name through a relative path and mounted in JSX is an item", async () => {
    const m = await gate();
    const scan = m.scanRunStepRegistry(makeRoot(KIT_FILES));
    expect(scan.mounts?.[STEP_A], "a direct mount through a relative import is read").toEqual(mountEntry("StepA:PretendWrapper#1"));
    expect(Object.keys(scan.mounts)).toEqual([STEP_A]);
  });

  it("two mounts in one scope are counted in source order", async () => {
    const m = await gate();
    const twice =`import { PretendWrapper } from "./pretend-wrapper";\nexport function StepTwo({ f }) {\n  return <div><PretendWrapper field={f} /><PretendWrapper field={f}></PretendWrapper></div>;\n}\n`;
    expect(mountsOfCase(m, twice), "two direct mounts in one scope are counted").toEqual(["StepTwo:PretendWrapper#1", "StepTwo:PretendWrapper#2"]);
  });

  it("a const arrow component that resolves through a same-file helper is a derived component", async () => {
    const m = await gate();
    const text = `import { PretendArrow } from "./pretend-wrapper";\nexport const StepB = ({ f }) => <PretendArrow field={f} />;\n`;
    expect(mountsOfCase(m, text), "a direct mount of a const arrow component that resolves through a same-file helper is read").toEqual([
      "StepB:PretendArrow#1",
    ]);
  });

  it("a class component that mounts a same-file resolving component is a derived component", async () => {
    const m = await gate();
    const text = `import { PretendClassCard, PretendLabel } from "./pretend-wrapper.tsx";\nexport function StepC() {\n  return <PretendClassCard><PretendLabel text="x" /></PretendClassCard>;\n}\n`;
    expect(mountsOfCase(m, text), "a direct mount of a class component that mounts a same-file resolving component is read").toEqual([
      "StepC:PretendClassCard#1",
    ]);
  });

  it("a package subpath whose exports entry is the declaring file is read", async () => {
    const m = await gate();
    const text = `import { PretendWrapper } from "@pretend/kit/wrapper";\nexport default function PretendPage({ f }) {\n  return <PretendWrapper field={f} />;\n}\n`;
    expect(mountsOfCase(m, text, "src/app/pretend/page.tsx"), "a direct mount through a package subpath that is the declaring file is read").toEqual([
      "PretendPage:PretendWrapper#1",
    ]);
  });

  it("the @/ path of the src folder is read", async () => {
    const m = await gate();
    const card = "src/components/pretend-src-card.tsx";
    const page = "src/app/pretend/src-page.tsx";
    const root = makeRoot({
      ...KIT_FILES,
      [card]: DECLARING_TEXT.replace("PretendWrapper", "PretendSrcCard"),
      [page]: `import { PretendSrcCard } from "@/components/pretend-src-card";\nexport function SrcPage({ f }) {\n  return <PretendSrcCard field={f} />;\n}\n`,
    });
    const mounts = m.scanRunStepRegistry(root).mounts ?? {};
    expect(mounts[page]?.items ?? [], "a direct mount through the @/ path is read").toEqual(["SrcPage:PretendSrcCard#1"]);
  });

  it("a package whose exports is a plain string is read at its root", async () => {
    const m = await gate();
    const page = "src/app/pretend/str-page.tsx";
    const root = makeRoot({
      ...KIT_FILES,
      "packages/pretend-str/package.json": JSON.stringify({ name: "@pretend/str", exports: "./src/Card.tsx" }),
      "packages/pretend-str/src/Card.tsx": DECLARING_TEXT.replace("PretendWrapper", "PretendStrCard"),
      [page]: `import { PretendStrCard } from "@pretend/str";\nexport function StrPage({ f }) {\n  return <PretendStrCard field={f} />;\n}\n`,
    });
    const mounts = m.scanRunStepRegistry(root).mounts ?? {};
    expect(mounts[page]?.items ?? [], "a direct mount through a package whose exports is a plain string is read").toEqual(["StrPage:PretendStrCard#1"]);
  });

  it("a .jsx specifier that names a .tsx file is read", async () => {
    const m = await gate();
    const card = `${KIT_SRC}/pretend-jsx-card.tsx`;
    const text = `import { PretendJsxCard } from "./pretend-jsx-card.jsx";\nexport function JsxPage({ f }) {\n  return <PretendJsxCard field={f} />;\n}\n`;
    const root = makeRoot({ ...KIT_FILES, [card]: DECLARING_TEXT.replace("PretendWrapper", "PretendJsxCard"), [CASE]: text });
    const mounts = m.scanRunStepRegistry(root).mounts ?? {};
    expect(mounts[CASE]?.items ?? [], "a direct mount through a .jsx specifier of a .tsx file is read").toEqual(["JsxPage:PretendJsxCard#1"]);
  });

  it("a const function expression component that resolves is a derived component", async () => {
    const m = await gate();
    const expr = `${KIT_SRC}/pretend-expr.tsx`;
    const declaring = `import { fieldRendererRegistry } from "./field-renderer-registry";\nexport const PretendExpr = function ({ field }) {\n  const e = fieldRendererRegistry.resolve(field.name, field.schema, {});\n  return e ? <e.renderer schema={field.schema} /> : null;\n};\n`;
    const text = `import { PretendExpr } from "./pretend-expr";\nexport function ExprPage({ f }) {\n  return <PretendExpr field={f} />;\n}\n`;
    const root = makeRoot({ ...KIT_FILES, [expr]: declaring, [CASE]: text });
    const mounts = m.scanRunStepRegistry(root).mounts ?? {};
    expect(mounts[CASE]?.items ?? [], "a direct mount of a const function expression component is read").toEqual(["ExprPage:PretendExpr#1"]);
  });

  it("a directory import with a trailing slash, a dot or a parent path names the index file of the directory", async () => {
    const m = await gate();
    const dir = `${KIT_SRC}/pretend-dir`;
    const importer = (from) => `import { PretendDirCard } from "${from}";\nexport function DirPage({ f }) {\n  return <PretendDirCard field={f} />;\n}\n`;
    const importers = {
      [CASE]: importer("./pretend-dir/"),
      [`${dir}/inner-dot.tsx`]: importer("."),
      [`${dir}/inner-slash.tsx`]: importer("./"),
      [`${dir}/deep/leaf-parent.tsx`]: importer(".."),
      [`${dir}/deep/leaf-parent-slash.tsx`]: importer("../"),
    };
    const root = makeRoot({ ...KIT_FILES, [`${dir}/index.tsx`]: DECLARING_TEXT.replace("PretendWrapper", "PretendDirCard"), ...importers });
    const mounts = m.scanRunStepRegistry(root).mounts ?? {};
    for (const rel of Object.keys(importers)) {
      expect(mounts[rel]?.items ?? [], `a direct mount through a directory import is read (${rel})`).toEqual(["DirPage:PretendDirCard#1"]);
    }
  });

  it("a query or a hash after a path is not part of the file's name", async () => {
    const m = await gate();
    const wrapper = `${KIT_SRC}/pretend-wrapper.tsx`;
    const ctx = { packages: new Map(), fileSet: new Set([wrapper]) };
    const resolve = m.resolveSpecifier ?? (() => "unread");
    for (const spec of ["./pretend-wrapper?v=1", "./pretend-wrapper#part", "./pretend-wrapper.tsx?v=1#part", "./pretend-wrapper.js?raw"]) {
      expect(resolve(CASE, spec, ctx), `a specifier with a query or a hash names its file (${spec})`).toBe(wrapper);
    }
    expect(resolve(CASE, "#pretend/internal", ctx), "an imports-map specifier names no read file").toBeNull();
  });

  it("a specifier that walks out of the repository root names no file and does not throw", async () => {
    const m = await gate();
    const ctx = { packages: new Map(), fileSet: new Set(["x.tsx", "index.tsx", `${KIT_SRC}/pretend-wrapper.tsx`]) };
    const resolve = m.resolveSpecifier ?? (() => "unread");
    expect(resolve("src/a.tsx", "../../x", ctx), "a specifier that walks out of the repository root names no file").toBeNull();
    expect(resolve("a.tsx", "..", ctx), "a specifier that walks out of the repository root names no file (..)").toBeNull();
    expect(resolve("a.tsx", "../", ctx), "a specifier that walks out of the repository root names no file (../)").toBeNull();
    expect(resolve("src/a.tsx", "@/../../x", ctx), "a specifier that walks out of the repository root names no file (@/)").toBeNull();
    expect(resolve("src/a.tsx", "../x", ctx), "a specifier that stays inside the root is read").toBe("x.tsx");
    expect(resolve("src/a.tsx", "@/../x", ctx), "a specifier that stays inside the root is read (@/)").toBe("x.tsx");
    expect(resolve("a.tsx", "./", ctx), "a directory import at the root names its index file").toBe("index.tsx");
    expect(resolve("src/a.tsx", "..", ctx), "a parent directory import names its index file").toBe("index.tsx");
  });

  it("a .js, .mjs, .cjs or .jsx specifier names the .ts, .mts, .cts or .tsx file", async () => {
    const m = await gate();
    const files = ["a.ts", "b.mts", "c.cts", "d.tsx"].map((f) => `${KIT_SRC}/${f}`);
    const ctx = { packages: new Map(), fileSet: new Set(files) };
    const resolve = m.resolveSpecifier ?? (() => "unread");
    const got = ["./a.js", "./b.mjs", "./c.cjs", "./d.jsx"].map((spec) => resolve(CASE, spec, ctx));
    expect(got, "a .js, .mjs, .cjs and .jsx specifier names its .ts, .mts, .cts and .tsx file").toEqual(files);
  });

  it("a mount of a component that uses the name of a resolving helper only as a loop label gives no item", async () => {
    const m = await gate();
    const card = `${KIT_SRC}/pretend-label-card.tsx`;
    const declaring =
      `import { fieldRendererRegistry } from "./field-renderer-registry";\nfunction retry(field) {\n  return fieldRendererRegistry.resolve(field.name, field.schema, {});\n}\n` +
      `export function PretendLoopCard({ items }) {\n  retry: for (const i of items) {\n    if (i.skip) continue retry;\n    if (i.stop) break retry;\n  }\n  return <span>{items.length}</span>;\n}\n` +
      `export function PretendRetryCard({ field }) {\n  return <span>{String(retry(field))}</span>;\n}\n`;
    const text = `import { PretendLoopCard, PretendRetryCard } from "./pretend-label-card";\nexport function Case({ f }) {\n  return <><PretendLoopCard items={f} /><PretendRetryCard field={f} /></>;\n}\n`;
    const mounts = m.scanRunStepRegistry(makeRoot({ ...KIT_FILES, [card]: declaring, [CASE]: text })).mounts;
    // The control: a component that calls the helper by its name is still a mount.
    expect(mounts?.[CASE]?.items ?? []).toEqual(mounts ? ["Case:PretendRetryCard#1"] : []);
  });

  it("a name after a dot, a key, an attribute name or a declaration is no use of a resolving helper", async () => {
    const m = await gate();
    const text =
      `import { fieldRendererRegistry } from "./field-renderer-registry";\nfunction pickName(field) {\n  return fieldRendererRegistry.resolve(field.name, field.schema, {});\n}\n` +
      `export function PlainMember({ a }) {\n  return <span>{a.pickName}{a?.pickName}</span>;\n}\n` +
      `export function PlainKeys() {\n  const o = { pickName: 1 };\n  const p = { pickName() { return 1; } };\n  const q = { get pickName() { return 1; } };\n  return <span>{[o, p, q].length}</span>;\n}\n` +
      `export function PlainAttribute() {\n  return <input pickName="x" />;\n}\n` +
      `export function PlainClasses() {\n  const K = class { pickName = 1; };\n  const L = class { pickName() { return 1; } };\n  return <span>{String(K)}{String(L)}</span>;\n}\n` +
      `export function PlainEnum() {\n  enum Mode { pickName = 1 }\n  return <span>{Mode.pickName}</span>;\n}\n` +
      `export function PlainBindings(props) {\n  const { pickName: renamed } = props;\n  const { other: pickName } = props;\n  return <span>{String(renamed)}{String(pickName)}</span>;\n}\n` +
      `export function PlainShadows() {\n  function inner(pickName) {\n    return pickName;\n  }\n  const outer = (pickName) => pickName;\n  return <span>{inner(1)}{outer(2)}</span>;\n}\n` +
      `export function UsesCall({ f }) {\n  return <span>{String(pickName(f))}</span>;\n}\n` +
      `export function UsesShorthand({ f }) {\n  const o = { pickName };\n  return <span>{String(o)}{String(f)}</span>;\n}\n`;
    const derived = m.derivedComponents ?? (() => null);
    expect(derived("names.tsx", text), "a name after a dot, a key, an attribute name and a declaration is no use of a resolving helper").toEqual([
      "UsesCall",
      "UsesShorthand",
    ]);
  });

  it("new.target, import.meta and a namespaced attribute are no use of a resolving helper", async () => {
    const m = await gate();
    const helper = (name) => `function ${name}() {\n  return fieldRendererRegistry.resolve("${name}", {}, {});\n}\n`;
    const text =
      `import { fieldRendererRegistry } from "./field-renderer-registry";\n${["target", "meta", "href", "xlink"].map(helper).join("")}` +
      `export function PlainNew() {\n  return <span>{String(new.target)}</span>;\n}\n` +
      `export function PlainMeta() {\n  return <span>{String(import.meta.url)}</span>;\n}\n` +
      `export function PlainNamespaced() {\n  return <svg><use xlink:href="#a" /></svg>;\n}\n` +
      `export function UsesMeta() {\n  return <span>{String(meta())}</span>;\n}\n`;
    const derived = m.derivedComponents ?? (() => null);
    expect(derived("meta.tsx", text), "new.target, import.meta and a namespaced attribute are no use of a resolving helper").toEqual(["UsesMeta"]);
  });

  it("the derived components of a file are its exported declarations whose own code resolves, directly or through the same file", async () => {
    const m = await gate();
    const derived = m.derivedComponents ?? (() => null);
    expect(derived("w.tsx", DECLARING_TEXT), "the derived components are the exported declarations whose own code resolves").toEqual([
      "PretendArrow",
      "PretendClassCard",
      "PretendWrapper",
    ]);
    expect(derived("n.tsx", NEIGHBOURS_TEXT)).toEqual(["PretendDirect"]);
    expect(derived("plain.tsx", `export function Plain() {\n  return null;\n}\n`)).toEqual([]);
  });

  it("a mount through a named re-export of a package entry gives no item (next stage)", () =>
    expectNoMount(`import { PretendWrapper } from "@pretend/kit";\nexport function Case({ f }) {\n  return <PretendWrapper field={f} />;\n}\n`));

  it("a mount through a star re-export gives no item (next stage)", () =>
    expectNoMount(`import { PretendWrapper } from "./pretend-star";\nexport function Case({ f }) {\n  return <PretendWrapper field={f} />;\n}\n`));

  it("a mount through a namespace import gives no item (next stage)", () =>
    expectNoMount(`import * as kit from "./pretend-wrapper";\nexport function Case({ f }) {\n  return <kit.PretendWrapper field={f} />;\n}\n`));

  it("a mount of a default import gives no item (next stage)", () =>
    expectNoMount(`import PretendUnexported from "./pretend-neighbours";\nexport function Case({ f }) {\n  return <PretendUnexported field={f} />;\n}\n`));

  it("a mount of a renamed import gives no item (next stage)", () =>
    expectNoMount(`import { PretendWrapper as Renamed } from "./pretend-wrapper";\nexport function Case({ f }) {\n  return <Renamed field={f} />;\n}\n`));

  it("a mount through a same-file alias gives no item (next stage)", () =>
    expectNoMount(
      `import { PretendWrapper } from "./pretend-wrapper";\nexport function Case(p) {\n  const Sub = p.override ?? PretendWrapper;\n  return <Sub field={p.f} />;\n}\n`,
    ));

  it("a mount by createElement gives no item (next stage)", () =>
    expectNoMount(
      `import { createElement } from "react";\nimport { PretendWrapper } from "./pretend-wrapper";\nexport function Case(p) {\n  return createElement(PretendWrapper, p);\n}\n`,
    ));

  it("a mount through a lazy import gives no item (next stage)", () =>
    expectNoMount(
      `import { lazy } from "react";\nconst Lazy = lazy(() => import("./pretend-wrapper").then((mod) => ({ default: mod.PretendWrapper })));\nexport function Case(p) {\n  return <Lazy field={p.f} />;\n}\n`,
    ));

  it("a parameter that shadows the import is not a mount of it", () =>
    expectNoMount(`import { PretendWrapper } from "./pretend-wrapper";\nexport function Case({ PretendWrapper, f }) {\n  return <PretendWrapper field={f} />;\n}\n`));

  it("a local constant that shadows the import is not a mount of it", () =>
    expectNoMount(
      `import { PretendWrapper, PretendLabel } from "./pretend-wrapper";\nexport function Case({ f }) {\n  if (f) {\n    const PretendWrapper = PretendLabel;\n    return <PretendWrapper text="x" />;\n  }\n  return null;\n}\n`,
    ));

  it("an import used only in type positions is no mount", () =>
    expectNoMount(
      `import type { ComponentProps } from "react";\nimport type { PretendWrapper } from "./pretend-wrapper";\nimport { type PretendArrow, PretendLabel } from "./pretend-wrapper";\n` +
        `export function Case(props: ComponentProps<typeof PretendWrapper> & ComponentProps<typeof PretendArrow>) {\n  return <PretendLabel text={String(props.field)} />;\n}\n`,
    ));

  it("a design fixture that mounts a derived component gives no item", () =>
    expectNoMount(
      `import { PretendWrapper } from "@pretend/kit/wrapper";\nexport function Fixture({ f }) {\n  return <PretendWrapper field={f} />;\n}\n`,
      "src/app/design-fixtures/pretend/pretend-fixture.tsx",
    ));

  it("a test file that mounts a derived component gives no item", () =>
    expectNoMount(
      `import { PretendWrapper } from "../pretend-wrapper";\nexport function Harness({ f }) {\n  return <PretendWrapper field={f} />;\n}\n`,
      `${KIT_SRC}/__tests__/pretend-step.test.tsx`,
    ));

  it("a mount of a plain component of a resolving file gives no item", () =>
    expectNoMount(`import { PretendLabel } from "./pretend-wrapper";\nexport function Case() {\n  return <PretendLabel text="x" />;\n}\n`));

  it("a mount of a component that names a resolving one only in a type position gives no item", () =>
    expectNoMount(`import { PretendTyped } from "./pretend-neighbours";\nexport function Case({ f }) {\n  return <PretendTyped field={f} />;\n}\n`));

  it("a mount of a component whose parameter has the name of a resolving one gives no item", () =>
    expectNoMount(`import { PretendShadowed, PretendLabel } from "./pretend-neighbours";\nexport function Case() {\n  return <PretendShadowed PretendCore={PretendLabel} />;\n}\n`));

  it("a mount of an overloaded declaration gives no item (next stage)", () =>
    expectNoMount(`import { PretendOverloaded } from "./pretend-neighbours";\nexport function Case() {\n  return <PretendOverloaded field="x" />;\n}\n`));

  it("a mount of a wrapper expression gives no item (next stage)", () =>
    expectNoMount(`import { PretendWrapped } from "./pretend-neighbours";\nexport function Case({ f }) {\n  return <PretendWrapped field={f} />;\n}\n`));

  it("a mount of a name exported by an export list gives no item (next stage)", () =>
    expectNoMount(`import { PretendListed } from "./pretend-neighbours";\nexport function Case({ f }) {\n  return <PretendListed field={f} />;\n}\n`));

  it("a screen that mounts a mounting screen gives no item (one step)", () =>
    expectNoMount(`import { StepA } from "./pretend-step-a";\nexport function Case({ f }) {\n  return <StepA f={f} />;\n}\n`));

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
