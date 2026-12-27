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
import { NO_PULL_REQUEST_RUN, PULL_REQUEST_RUN, dropContentAtBase } from "./floor-base-fixture.mjs";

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

  // red-first-pin: core's context selector resolves nothing, so a context card of core's own that mounts it has no item (cinatra#5941)
  it("core's context selector resolves nothing, so a context card of core's own that mounts it has no item (cinatra#5941)", async () => {
    const m = await gate();
    const rel = "packages/agents/src/context-selector-renderer.tsx";
    const text = readFileSync(join(m.REPO_ROOT, rel), "utf8");
    expect(text).toContain("export function ContextSelectorRenderer(");
    expect(m.itemsOfSource(rel, text)).toEqual([]);
    expect([...m.derivedComponents(rel, text)]).toEqual([]);
    const card = `import { ContextSelectorRenderer } from "./context-selector-renderer";\nexport function PretendContextCard({ ask }) { return <ContextSelectorRenderer {...ask} />; }`;
    expect(m.itemsOfSource("packages/agents/src/pretend-context-card.tsx", card)).toEqual([]);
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

  it("a base that holds the list and the gate script but cannot read them fails closed", async () => {
    const m = await gate();
    const gateFile = "scripts/audit/run-step-field-registry-gate.mjs";
    const root = makeRoot({ [SCREEN]: REGISTRY_SCREEN, [gateFile]: "// fixture gate\n" });
    git(root, "init", "-q");
    writeList(m, root, {});
    git(root, "update-ref", "refs/remotes/origin/main", commitAll(root, "base with the gate"));
    writeList(m, root, { [SCREEN]: entry("PretendRunScreen#1") });
    commitAll(root, "head grows the list");
    for (const path of [gateFile, m.LIST_REL]) dropContentAtBase(root, path);
    const { guard } = m.checkRecord({ repoRoot: root, env: { ...NO_BASE, ...PULL_REQUEST_RUN, FLOOR_BASE_FETCH: "0" } });
    expect(guard.ok).toBe(false);
    expect(guard.lines[0]).toContain(`${m.LIST_REL} cannot be read on the base "origin/main"`);
  });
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
// surface renderer is written in the one form, with core's Continue as its
// floor. Made-up screens; Continue's module is the product's path.
// ---------------------------------------------------------------------------

const FLOOR_SRC = "packages/agents/src";
const FLOOR_MODULE = `${FLOOR_SRC}/agent-hitl-screen-card.tsx`;
const FLOOR_IMPORTER = `${FLOOR_SRC}/pretend-other-screen.tsx`;
const FLOOR_FILES = {
  [`${FLOOR_SRC}/a2ui-surface-renderer.tsx`]: `export function A2UiSurfaceRenderer({ frames, floor }) {\n  return <div>{frames.length}{floor ? floor({ held: true, press: () => {} }) : null}</div>;\n}\n`,
  [`${FLOOR_SRC}/pretend-elsewhere.tsx`]: `export function HitlContinueControl() {\n  return <button>Continue</button>;\n}\n`,
};
const FLOOR_IMPORTS = `import { A2UiSurfaceRenderer } from "./a2ui-surface-renderer";\n`;
/** Core's Continue as its module declares it: the check never reads this body. */
const FLOOR_CONTROL = `function HitlContinueControl({ held, onPress }) {\n  return <button type="button" disabled={held} onClick={onPress}>Continue</button>;\n}\n`;
/** A made-up screen that mounts the renderer with `attributes`, after `before` in its body; `control` is the file's own declaration of Continue. */
const floorScreen = (attributes, { imports = FLOOR_IMPORTS, control = FLOOR_CONTROL, before = "", tag = "A2UiSurfaceRenderer" } = {}) =>
  `${imports}${control}export function Case(p) {\n${before}\n  return <${tag} frames={p.frames} onAction={p.send} ${attributes} />;\n}\n`;
/** The findings of the rule at the made-up screen written at `file` (Continue's module by default), each without its file and item. */
function floorsAt(m, text, file = FLOOR_MODULE, moduleText = `export ${FLOOR_CONTROL}`) {
  const extra = file === FLOOR_MODULE ? {} : { [FLOOR_MODULE]: moduleText };
  const scan = m.scanRunStepRegistry(makeRoot({ ...FLOOR_FILES, ...extra, [file]: text }));
  const item = `${file}: Case:A2UiSurfaceRenderer#1`;
  expect(scan.floors?.mounts, "the rule floor reads the mount").toEqual([item]);
  return scan.floors.findings.map((f) => f.replace(`${item}: `, ""));
}

// red-first-expect: two sends: the surface is drawn
describe("the rule floor: a mount of the surface renderer is written in the one form", () => {
  const DISABLED = "disabled={p.busy}";
  const CONTINUE = "<HitlContinueControl held={held} onPress={press} />";
  // The one form, as every mount on main writes it.
  const ONE = `${DISABLED} floor={({ held, press }) => (\n      ${CONTINUE}\n    )}`;
  const good = {
    "the one form, in Continue's module": [ONE],
    "the one form, without parentheses, the element with children": [`${DISABLED} floor={({ held, press }) => <HitlContinueControl held={held}>Go</HitlContinueControl>}`],
    "the one form, Continue imported from its module": [ONE, { file: FLOOR_IMPORTER, imports: `${FLOOR_IMPORTS}import { HitlContinueControl } from "./agent-hitl-screen-card";\n`, control: "" }],
    "the one form, Continue declared with export in its module": [ONE, { control: `export ${FLOOR_CONTROL}` }],
    "the one form, Continue declared as an exported const in its module": [ONE, { control: "export const HitlContinueControl = ({ held, onPress }) => <button disabled={held} onClick={onPress}>Continue</button>;\n" }],
    // Nothing is counted: a sibling helper with a parameter, a local or a named expression of the same name changes nothing.
    "the one form, beside a sibling helper whose parameter has Continue's name": [ONE, { control: `${FLOOR_CONTROL}export function preview(HitlContinueControl) {\n  return HitlContinueControl;\n}\n` }],
    "the one form, beside a sibling helper with a local and a named expression of Continue's name": [
      ONE,
      { control: `${FLOOR_CONTROL}export function preview() {\n  const HitlContinueControl = 1;\n  return [HitlContinueControl, function HitlContinueControl() {}];\n}\n` },
    ],
    "the one form, Continue imported beside a sibling helper whose parameter has its name": [
      ONE,
      { file: FLOOR_IMPORTER, imports: `${FLOOR_IMPORTS}import { HitlContinueControl } from "./agent-hitl-screen-card";\n`, control: "export function preview(HitlContinueControl) {\n  return HitlContinueControl;\n}\n" },
    ],
  };
  for (const [name, [attributes, options]] of Object.entries(good)) {
    it(`passes: ${name}`, async () => {
      expect(floorsAt(await gate(), floorScreen(attributes, options), options?.file)).toEqual([]);
    });
  }

  const REASON = (reason) => new RegExp(`^${reason}; write floor=\\{\\(\\{ held, press \\}\\) => <HitlContinueControl … />\\} written in place on the mount, with disabled=\\{…\\} written on it and no spread$`);
  const SPREAD = REASON("a spread on the mount");
  const NO_DISABLED = REASON("no disabled=\\{…\\} written on the mount");
  const NO_FLOOR = REASON("no floor: the surface would draw its own send control");
  const NOT_IN_PLACE = REASON("its floor is no arrow function written in place");
  const NOT_CONTINUE = REASON("its floor does not return core's Continue element itself");
  const FN = `({ held, press }) => ${CONTINUE}`;
  const bad = {
    "no floor": [DISABLED, NO_FLOOR],
    "a spread before the floor": [`{...p} ${ONE}`, SPREAD],
    "a spread after the floor": [`${ONE} {...p}`, SPREAD],
    "a spread that carries the floor": [`${DISABLED} {...{ floor: () => null }}`, SPREAD],
    "no disabled": [`floor={${FN}}`, NO_DISABLED],
    "a bare disabled": [`disabled floor={${FN}}`, NO_DISABLED],
    "a disabled written as a string": [`disabled="yes" floor={${FN}}`, NO_DISABLED],
    "an undefined floor": [`${DISABLED} floor={undefined}`, NOT_IN_PLACE],
    "a floor handed on from a prop": [`${DISABLED} floor={p.floor}`, NOT_IN_PLACE],
    "a named floor": [`${DISABLED} floor={renderFloor}`, NOT_IN_PLACE, { before: `  const renderFloor = ${FN};` }],
    "a floor from a wrapper call": [`${DISABLED} floor={hideWhileHeld(${FN})}`, NOT_IN_PLACE],
    "a floor through a hook": [`${DISABLED} floor={useCallback(${FN}, [])}`, NOT_IN_PLACE],
    "a floor written as a function expression": [`${DISABLED} floor={function ({ held, press }) { return ${CONTINUE}; }}`, NOT_IN_PLACE],
    "a floor written through a cast": [`${DISABLED} floor={(${FN}) as never}`, NOT_IN_PLACE],
    "a floor that answers later": [`${DISABLED} floor={async ${FN}}`, NOT_IN_PLACE],
    "a floor with a block": [`${DISABLED} floor={({ held, press }) => { return ${CONTINUE}; }}`, NOT_CONTINUE],
    "a floor that draws nothing": [`${DISABLED} floor={() => null}`, NOT_CONTINUE],
    "a floor that hides Continue while held": [`${DISABLED} floor={({ held, press }) => (held ? null : ${CONTINUE})}`, NOT_CONTINUE],
    "a floor that draws Continue behind &&": [`${DISABLED} floor={({ held, press }) => !held && ${CONTINUE}}`, NOT_CONTINUE],
    "a floor that wraps Continue": [`${DISABLED} floor={({ held, press }) => <div>${CONTINUE}</div>}`, NOT_CONTINUE],
    "a floor of a fragment": [`${DISABLED} floor={({ held, press }) => <>${CONTINUE}</>}`, NOT_CONTINUE],
    // Continue is that component of its module, never what a body draws.
    "a component that draws the anchored button": [
      `${DISABLED} floor={() => <OwnContinue />}`,
      NOT_CONTINUE,
      { imports: `${FLOOR_IMPORTS}function OwnContinue() {\n  return <button data-action="submit-hitl-screen">Continue</button>;\n}\n` },
    ],
    "a component cast to a component type": [
      `${DISABLED} floor={() => <OwnContinue />}`,
      NOT_CONTINUE,
      { imports: `${FLOOR_IMPORTS}const OwnContinue = ((p) => <button data-action="submit-hitl-screen" />) satisfies unknown;\n` },
    ],
    "Continue's name declared in another module": [ONE, NOT_CONTINUE, { file: FLOOR_IMPORTER }],
    "Continue's name imported from another module": [ONE, NOT_CONTINUE, { file: FLOOR_IMPORTER, imports: `${FLOOR_IMPORTS}import { HitlContinueControl } from "./pretend-elsewhere";\n`, control: "" }],
    "Continue imported under another name": [
      `${DISABLED} floor={({ held, press }) => <Go held={held} onPress={press} />}`,
      NOT_CONTINUE,
      { file: FLOOR_IMPORTER, imports: `${FLOOR_IMPORTS}import { HitlContinueControl as Go } from "./agent-hitl-screen-card";\n`, control: "" },
    ],
  };
  for (const [name, [attributes, why, options]] of Object.entries(bad)) {
    it(`fails: ${name}`, async () => {
      const found = floorsAt(await gate(), floorScreen(attributes, options), options?.file);
      expect(found, `${name}: one finding`).toHaveLength(1);
      expect(found[0]).toMatch(why);
    });
  }

  it("fails: a mount through a same-file alias without a floor", async () => {
    expect(floorsAt(await gate(), floorScreen(DISABLED, { tag: "Surface", before: "  const Surface = A2UiSurfaceRenderer;" }))[0]).toMatch(NO_FLOOR);
  });

  // Identity is a top-level binding of the name in the one module, in any
  // declaration form, that the module exports by that name in any form.
  const RENDER_BODY = "({ frames, floor }) => <div>{frames.length}{floor ? floor({ held: true, press: () => {} }) : null}</div>";
  const RENDERER_FILE = `${FLOOR_SRC}/a2ui-surface-renderer.tsx`;
  const rendererForms = {
    "export on a function": `export function A2UiSurfaceRenderer(p) {\n  return (${RENDER_BODY})(p);\n}\n`,
    "a function, then export { A2UiSurfaceRenderer }": `function A2UiSurfaceRenderer(p) {\n  return (${RENDER_BODY})(p);\n}\nexport { A2UiSurfaceRenderer };\n`,
    "a const of a call, then export { A2UiSurfaceRenderer as A2UiSurfaceRenderer }": `import { memo } from "react";\nconst A2UiSurfaceRenderer = memo(${RENDER_BODY});\nexport { A2UiSurfaceRenderer as A2UiSurfaceRenderer };\n`,
    "export on a const": `export const A2UiSurfaceRenderer = ${RENDER_BODY};\n`,
    "export on a let": `export let A2UiSurfaceRenderer = ${RENDER_BODY};\n`,
    "export on a var": `export var A2UiSurfaceRenderer = ${RENDER_BODY};\n`,
    "export on a class": `import { Component } from "react";\nexport class A2UiSurfaceRenderer extends Component {\n  render() {\n    return <div />;\n  }\n}\n`,
    // A named function or class expression's own name is no top-level binding.
    "a const of memo(function A2UiSurfaceRenderer …), then export { A2UiSurfaceRenderer }": `import { memo } from "react";\nconst A2UiSurfaceRenderer = memo(function A2UiSurfaceRenderer(p) {\n  return (${RENDER_BODY})(p);\n});\nexport { A2UiSurfaceRenderer };\n`,
    "export on a const of a named class expression": `import { Component } from "react";\nexport const A2UiSurfaceRenderer = class A2UiSurfaceRenderer extends Component {\n  render() {\n    return <div />;\n  }\n};\n`,
  };
  const SCREEN_WITHOUT_FLOOR = `import { A2UiSurfaceRenderer } from "./a2ui-surface-renderer";\nexport function Case(p) {\n  return <A2UiSurfaceRenderer frames={p.frames} disabled={p.busy} />;\n}\n`;
  for (const [form, renderer] of Object.entries(rendererForms)) {
    it(`the renderer declared as ${form} is the renderer: a mount of it without a floor fails`, async () => {
      const m = await gate();
      const scan = m.scanRunStepRegistry(makeRoot({ ...FLOOR_FILES, [RENDERER_FILE]: renderer, [FLOOR_IMPORTER]: SCREEN_WITHOUT_FLOOR }));
      expect(scan.floors.mounts, `${form}: the mount is read`).toEqual([`${FLOOR_IMPORTER}: Case:A2UiSurfaceRenderer#1`]);
      expect(scan.floors.findings, `${form}: the mount fails`).toHaveLength(1);
      expect(scan.floors.findings[0]).toMatch(/: no floor: /);
    });
  }
  const notRenderer = {
    "not exported": `function A2UiSurfaceRenderer(p) {\n  return (${RENDER_BODY})(p);\n}\nexport const other = 1;\n`,
    "exported as default only": `export default function A2UiSurfaceRenderer(p) {\n  return (${RENDER_BODY})(p);\n}\n`,
    "another binding exported under the name": `function Other(p) {\n  return (${RENDER_BODY})(p);\n}\nexport { Other as A2UiSurfaceRenderer };\n`,
    "exported as a type only": `type A2UiSurfaceRenderer = unknown;\nexport type { A2UiSurfaceRenderer };\n`,
    "an exported let without an initializer, assigned later": `export let A2UiSurfaceRenderer;\nA2UiSurfaceRenderer = ${RENDER_BODY};\n`,
    "a var without an initializer, assigned later, then exported": `var A2UiSurfaceRenderer;\nA2UiSurfaceRenderer = ${RENDER_BODY};\nexport { A2UiSurfaceRenderer };\n`,
  };
  for (const [form, renderer] of Object.entries(notRenderer)) {
    it(`a renderer module whose binding is ${form} has no renderer: no mount is read`, async () => {
      const m = await gate();
      const scan = m.scanRunStepRegistry(makeRoot({ ...FLOOR_FILES, [RENDERER_FILE]: renderer, [FLOOR_IMPORTER]: SCREEN_WITHOUT_FLOOR }));
      expect(scan.floors, `${form}: no renderer`).toEqual({ mounts: [], findings: [] });
    });
  }
  const CONTROL_BODY = "({ held, onPress }) => <button disabled={held} onClick={onPress}>Continue</button>";
  // [the imports a form needs, the declaration]
  const continueForms = {
    "a function": ["", `function HitlContinueControl(p) {\n  return (${CONTROL_BODY})(p);\n}\n`],
    "a const of memo(…)": ['import { memo } from "react";\n', `const HitlContinueControl = memo(${CONTROL_BODY});\n`],
    "a let": ["", `let HitlContinueControl = ${CONTROL_BODY};\n`],
    "a var": ["", `var HitlContinueControl = ${CONTROL_BODY};\n`],
    "a class": ['import { Component } from "react";\n', "class HitlContinueControl extends Component {\n  render() {\n    return <button>Continue</button>;\n  }\n}\n"],
    // A named function or class expression's own name is no top-level binding and shadows nothing.
    "a const of memo(function HitlContinueControl …)": ['import { memo } from "react";\n', `const HitlContinueControl = memo(function HitlContinueControl(p) {\n  return (${CONTROL_BODY})(p);\n});\n`],
    "a const of a named class expression": ['import { Component } from "react";\n', "const HitlContinueControl = class HitlContinueControl extends Component {\n  render() {\n    return <button>Continue</button>;\n  }\n};\n"],
  };
  for (const [form, [needs, decl]] of Object.entries(continueForms)) {
    it(`Continue declared as ${form} is Continue in its own module, and imported where the module exports it by name`, async () => {
      const m = await gate();
      expect(floorsAt(m, floorScreen(ONE, { control: `${needs}${decl}` })), `${form}, in its own module`).toEqual([]);
      const importer = floorScreen(ONE, { imports: `${FLOOR_IMPORTS}import { HitlContinueControl } from "./agent-hitl-screen-card";\n`, control: "" });
      for (const exporting of [`${needs}export ${decl}`, `${needs}${decl}export { HitlContinueControl };\n`, `${needs}${decl}export { HitlContinueControl as HitlContinueControl };\n`]) {
        expect(floorsAt(m, importer, FLOOR_IMPORTER, exporting), `${form}, exported: ${exporting}`).toEqual([]);
      }
      const unexported = floorsAt(m, importer, FLOOR_IMPORTER, `${needs}${decl}export const other = 1;\n`);
      expect(unexported, `${form}, not exported: an import of it is no Continue`).toHaveLength(1);
      expect(unexported[0]).toMatch(NOT_CONTINUE);
    });
  }

  it("Continue declared as a let or a var without an initializer and assigned later is no Continue, in its module or imported", async () => {
    const m = await gate();
    const importer = floorScreen(ONE, { imports: `${FLOOR_IMPORTS}import { HitlContinueControl } from "./agent-hitl-screen-card";\n`, control: "" });
    for (const keyword of ["let", "var"]) {
      const split = `${keyword} HitlContinueControl;\nHitlContinueControl = ${CONTROL_BODY};\n`;
      const own = floorsAt(m, floorScreen(ONE, { control: split }));
      expect(own, `a split ${keyword} in Continue's module`).toHaveLength(1);
      expect(own[0]).toMatch(NOT_CONTINUE);
      const imported = floorsAt(m, importer, FLOOR_IMPORTER, `export ${split}`);
      expect(imported, `an exported split ${keyword}, imported`).toHaveLength(1);
      expect(imported[0]).toMatch(NOT_CONTINUE);
    }
  });

  it("the surface renderer is the export of its one module: a component of that name from another module is no mount", async () => {
    const m = await gate();
    expect(m.SURFACE_RENDERER_MODULE).toBe(`${FLOOR_SRC}/a2ui-surface-renderer.tsx`);
    const other = `${FLOOR_SRC}/pretend-other-renderer.tsx`;
    const screen = `import { A2UiSurfaceRenderer } from "./pretend-other-renderer";\nexport function Case(p) {\n  return <A2UiSurfaceRenderer frames={p.frames} />;\n}\n`;
    for (const files of [
      // The renderer's module is there, the screen mounts another module's component of the same name.
      { ...FLOOR_FILES, [other]: FLOOR_FILES[`${FLOOR_SRC}/a2ui-surface-renderer.tsx`], [FLOOR_IMPORTER]: screen },
      // The renderer's module is not there at all.
      { [other]: FLOOR_FILES[`${FLOOR_SRC}/a2ui-surface-renderer.tsx`], [FLOOR_IMPORTER]: screen },
    ]) {
      const scan = m.scanRunStepRegistry(makeRoot(files));
      expect(scan.floors, "a component of the renderer's name from another module is no mount").toEqual({ mounts: [], findings: [] });
    }
    // The same screen, importing from the renderer's module, is a mount and fails.
    const own = m.scanRunStepRegistry(makeRoot({ ...FLOOR_FILES, [FLOOR_IMPORTER]: screen.replace("./pretend-other-renderer", "./a2ui-surface-renderer") }));
    expect(own.floors.mounts).toEqual([`${FLOOR_IMPORTER}: Case:A2UiSurfaceRenderer#1`]);
    expect(own.floors.findings).toHaveLength(1);
  });

  // Continue's identity is its name and its one module; how the module writes the declaration is not read.
  it("names Continue's component and its module once, as the product's mount writes them", async () => {
    const m = await gate();
    expect([m.CONTINUE_COMPONENT, m.CONTINUE_MODULE]).toEqual(["HitlContinueControl", FLOOR_MODULE]);
  });

  it("the command fails on a finding, prints the one form, and the write mode records nothing of it", async () => {
    const m = await gate();
    const root = makeRoot({ ...FLOOR_FILES, [FLOOR_MODULE]: floorScreen(DISABLED) });
    writeList(m, root, {});
    const r = run(m, root);
    expect(r.status, `the command fails on a mount without a floor\n${r.out}`).toBe(1);
    expect(r.out).toContain(`[floor] ${FLOOR_MODULE}: Case:A2UiSurfaceRenderer#1: no floor`);
    expect(r.out).toContain(`write ${m.FLOOR_FORM}.`);
    // The write mode fails on the finding too, and writes nothing.
    const before = readFileSync(join(root, m.LIST_REL), "utf8");
    const write = run(m, root, ["--write-baseline"]);
    expect(write.status, `the write mode fails on a mount not in the one form\n${write.out}`).toBe(1);
    expect(write.out).toContain(`[floor] ${FLOOR_MODULE}: Case:A2UiSurfaceRenderer#1: no floor`);
    expect(readFileSync(join(root, m.LIST_REL), "utf8"), "the write mode writes nothing").toBe(before);
    expect(run(m, root).status, "the list does not carry the finding").toBe(1);
    writeFile(join(root, FLOOR_MODULE), floorScreen(ONE));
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
      components.push({ id: "other-label", component: "Text", text: "Another send" }, { ...components.find((c) => c.id === "submit_btn"), id: "other-send", child: "other-label" });
      const readings = {
        // An option's mark is a button with the role of a radio or a checkbox and no text; the retry of a failed read is the only control.
        "one pick": [choice(), ["radio: ", "radio: "]],
        "several picks": [choice({ selection: "several" }), ["checkbox: ", "checkbox: "]],
        "an empty list": [choice({ rows: [] }), []],
        "a failed read": [choice({ rows: [], read: "failed" }), []],
        "a failed read with a retry": [choice({ rows: [], read: "failed", retryAction: { name: "retry", label: "Ask again" } }), ["button: Ask again"]],
        "a form": [
          translateFormStepToA2Ui("run-f:hitl:step-f", { heading: "Plinth", description: null, fields: [field("name", "shortText", null), field("note", "longText", null), field("keep", "boolean", false)] }),
          ["checkbox: "],
        ],
        "two sends": [twoSends, ["radio: ", "radio: "]],
      };
      const drawn = {};
      const wanted = {};
      for (const [name, [messages, expected]] of Object.entries(readings)) {
        const html = renderToStaticMarkup(
          createElement(A2UiSurfaceRenderer, {
            frames: messages.map((f) => readA2UiFrame(f, "run-f")), onAction: () => {}, disabled: false,
            floor: () => createElement("i", { "data-stand-in-floor": "" }),
          }),
        );
        expect(html, `${name}: the surface is drawn`).toContain('data-a2ui-surface="drawn"');
        expect(html.split("data-stand-in-floor").length - 1, `${name}: the floor is drawn once`).toBe(1);
        // Every button the surface draws, as `<role>: <text>` (`button` when it has no role): an option's mark is listed with its role, and any other button, whatever its role, is a control the reading names.
        drawn[name] = [...html.matchAll(/<button\b([^>]*)>(.*?)<\/button>/gs)].map(([, attributes, body]) => {
          const role = /\srole="([^"]*)"/.exec(attributes)?.[1] ?? "button";
          return `${role}: ${[...`>${body}`.matchAll(/>([^<]*)/g)].map(([, text]) => text).join("")}`;
        });
        wanted[name] = expected;
      }
      expect(drawn, "every button the surface draws: no send of its own").toEqual(wanted);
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
      expect(floors.findings, "a mount of the surface renderer not in the one form of the rule floor").toEqual([]);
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
