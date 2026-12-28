// Tests for the check that the agent lifecycle never draws or cuts the content
// of an item (cinatra#7909), one for each row of what it reads. The fixtures are
// made-up files and made-up packs (`@example-org/...`); one test runs the check
// over the real tree (the test of record: this file runs in the root suite).
// red-first-expect: lifecycle-content-gate

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { RECORDED_REL, REPO_ROOT, isLifecycleFile, placesIn, recordedGrowth, runCheck } from "../lifecycle-content-gate.mjs";
import { requiredOnlyTree } from "../../ci/required-only-root-suite.mjs";
import { envWithoutBase } from "./floor-base-fixture.mjs";

const roots = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});

function writeFile(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value, null, 2) + "\n");
}
const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "user.email=t@example.invalid", "-c", "user.name=t", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

const flow = (publishRows = []) => ({
  component_type: "Flow",
  id: "f",
  $referenced_components: { write: { component_type: "AgentNode", id: "write", metadata: { cinatra: { publishRows } } } },
});
const TEXT_ROW = { label: "Title", input: "title" };
const LIST_ROW = { kind: "list", label: "Rows", input: "rows", columns: [{ label: "Name", field: "name" }] };
const EMPTY = { note: "fixture", code: [], flows: [] };
const CARD = "packages/agents/src/publish-decision-card-view.tsx";

function makeRoot({ files = {}, recorded = EMPTY, rows = [TEXT_ROW] } = {}) {
  const at = mkdtempSync(join(tmpdir(), "lifecycle-content-"));
  roots.push(at);
  for (const [rel, text] of Object.entries(files)) writeFile(join(at, rel), text);
  writeFile(join(at, RECORDED_REL), recorded);
  const name = "@example-org/plain-agent";
  const base = join(at, "extensions", "example-org", "plain-agent");
  writeFile(join(base, "package.json"), { name, version: "1.0.0", cinatra: { kind: "agent" } });
  writeFile(join(base, "cinatra", "oas.json"), flow(rows));
  git(base, "init", "-q");
  git(base, "add", "-A");
  git(base, "commit", "-qm", "pin");
  const pins = [{ packageName: name, resolvedSha: git(base, "rev-parse", "HEAD") }];
  writeFile(join(at, "cinatra-required-extensions.lock.json"), { packages: pins });
  writeFile(join(at, "cinatra-dev-extensions.lock.json"), { packages: [] });
  writeFile(join(at, "package.json"), { name: "fixture-root", cinatra: { devExtensions: { [name]: "https://example.invalid/x.git" } } });
  return at;
}

const check = (opts) => runCheck({ repoRoot: makeRoot(opts), env: envWithoutBase() });
const text = (r) => r.lines.join("\n");

describe("what the check refuses in lifecycle code", () => {
  for (const tag of ["Table", "PaginatedTable", "table", "pre"]) {
    it(`a <${tag}> element, also as a member`, () => {
      const r = check({ files: { [CARD]: `export const C = () => <><${tag}>x</${tag}><Ui.${tag} /></>;\n` } });
      expect(r.ok).toBe(false);
      expect(text(r)).toContain(`+ ${CARD} :: <${tag}> (2 found, 0 listed)`);
    });
  }

  const FILE = "src/lib/lifecycle/a.ts";
  const READERS = ["artifact-representation-text", "artifact-pinned-text", "artifact-content-channel", "artifact-content-substance-reader"];
  const FORMS = {
    "a static import": (p) => `import { r } from "${p}";`,
    "a re-export": (p) => `export * from "${p}";`,
    "a dynamic import": (p) => `export const r = () => import("${p}");`,
    "require()": (p) => `const r = require("${p}");`,
    "import x = require()": (p) => `import r = require("${p}");`,
    "a .ts ending": (p) => `import { r } from "${p}.ts";`,
    "a .tsx ending": (p) => `import { r } from "${p}.tsx";`,
    "a .js ending": (p) => `import { r } from "${p}.js";`,
    "a .jsx ending": (p) => `import { r } from "${p}.jsx";`,
    "a relative path": (p) => `import { r } from "${p.replace("@/lib", "..")}";`,
  };
  const ROWS = READERS.flatMap((reader) => Object.entries(FORMS).map(([form, source]) => [reader, form, source(`@/lib/artifacts/${reader}`)]));
  it.each(ROWS)("an import of %s by %s", (_reader, _form, source) => {
    expect(placesIn(`${source}\n`, FILE), source).toEqual(["import of an item content reader"]);
  });

  it("a type-only import and the SDK's module of the same name are not one; a plain import of a type is one", () => {
    for (const source of [
      'import type { X } from "@/lib/artifacts/artifact-pinned-text";',
      'import { type X } from "@/lib/artifacts/artifact-pinned-text";',
      'export type { X } from "@/lib/artifacts/artifact-pinned-text";',
      'import { CAPS } from "@cinatra-ai/sdk-extensions/artifact-content-channel";',
      'import { CAPS } from "../../../packages/sdk-extensions/src/artifact-content-channel";',
      'import { CAPS } from "@/../packages/sdk-extensions/src/artifact-content-channel";',
    ]) {
      expect(placesIn(`${source}\n`, FILE), source).toEqual([]);
    }
    expect(placesIn('import D, { type X } from "@/lib/artifacts/artifact-pinned-text";\n', FILE)).toEqual(["import of an item content reader"]);
    const plain = check({ files: { [FILE]: 'import { PresentationHint } from "@/lib/artifacts/artifact-pinned-text";\n' } });
    expect(text(plain)).toContain(`+ ${FILE} :: import of an item content reader (1 found, 0 listed)`);
    expect(text(plain)).toContain("An import used only for types has to be written `import type`.");
  });

  it("each place the check reads", () => {
    const names = ["publish-decision", "review", "agent-hitl", "agentic-run", "hitl", "run", "verification", "lifecycle", "a2ui", "schema-field"];
    const places = [
      ...names.map((n) => `packages/agents/src/${n}-x.tsx`),
      "packages/agents/src/result-renderers/a/b.tsx",
      "packages/chat/src/a/b.ts",
      "src/app/agents/[slug]/review/page.tsx",
      "src/app/lifecycle/a/page.tsx",
      FILE,
    ];
    const source = `import { r } from "@/lib/artifacts/${READERS[0]}";\n`;
    const r = check({ files: Object.fromEntries(places.map((place) => [place, source])) });
    for (const place of places) {
      expect(isLifecycleFile(place), place).toBe(true);
      expect(text(r), place).toContain(`+ ${place} :: import of an item content reader (1 found, 0 listed)`);
    }
  });

  it("an import of a run result drawing, except between the drawings of the agents package", () => {
    const file = "packages/agents/src/agentic-run-panel.tsx";
    const r = check({ files: { [file]: 'import { DispatchRenderer } from "./result-renderers";\n' } });
    expect(text(r)).toContain(`+ ${file} :: import of a run result drawing (1 found, 0 listed)`);
    for (const source of ['export * from "./result-renderers";', 'export const d = () => import("./result-renderers");', 'const d = require("./result-renderers");']) {
      expect(placesIn(`${source}\n`, file), source).toEqual(["import of a run result drawing"]);
    }
    expect(placesIn('import { T } from "./table-renderer";\n', "packages/agents/src/result-renderers/index.tsx")).toEqual([]);
    expect(placesIn('import { D } from "../../../agents/src/result-renderers";\n', "packages/chat/src/result-renderers/x.tsx")).toEqual(["import of a run result drawing"]);
  });

  it("a file at any depth under the result renderers", () => {
    const file = "packages/agents/src/result-renderers/cards/detail.tsx";
    const r = check({ files: { [file]: "export const C = () => <Ui.Table />;\n" } });
    expect(text(r)).toContain(`+ ${file} :: <Table> (1 found, 0 listed)`);
  });

  it("a .js and a .jsx file of the chat package", () => {
    for (const file of ["packages/chat/src/message-preview.jsx", "packages/chat/src/message-preview.js"]) {
      const r = check({ files: { [file]: "export const C = () => <pre>x</pre>;\n" } });
      expect(text(r), file).toContain(`+ ${file} :: <pre> (1 found, 0 listed)`);
    }
  });

  it("nothing outside the lifecycle files, in tests or under node_modules", () => {
    for (const file of ["packages/agents/src/version-diff-view.tsx", "src/app/artifacts/[id]/page.tsx", "packages/agents/src/__tests__/review.tsx", "src/lib/lifecycle/a.test.ts"]) {
      expect(isLifecycleFile(file), file).toBe(false);
    }
    const drawn = "export const C = () => <pre>x</pre>;\n";
    const r = check({ files: { "packages/agents/src/version-diff-view.tsx": drawn, "packages/chat/src/node_modules/x/a.tsx": drawn } });
    expect(r.ok, text(r)).toBe(true);
  });
});

describe("what the check refuses in a flow file", () => {
  it("a row of kind list", () => {
    const r = check({ rows: [TEXT_ROW, LIST_ROW] });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("+ @example-org/plain-agent :: cinatra/oas.json (1 found, 0 listed)");
  });
});

describe("the recorded list only shrinks", () => {
  const entry = { file: CARD, what: "<Table>", count: 1, issue: "cinatra#1" };
  const flowEntry = { pack: "@example-org/plain-agent", file: "cinatra/oas.json", count: 1, issue: "cinatra#1" };

  it("passes on exactly the listed places", () => {
    const r = check({ files: { [CARD]: "export const C = () => <Table />;\n" }, rows: [LIST_ROW], recorded: { ...EMPTY, code: [entry], flows: [flowEntry] } });
    expect(r.ok, text(r)).toBe(true);
  });

  it("fails when a listed place is gone", () => {
    const r = check({ recorded: { ...EMPTY, code: [entry], flows: [flowEntry] } });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain(`- ${CARD} :: <Table> (0 found, 1 listed)`);
    expect(text(r)).toContain("- @example-org/plain-agent :: cinatra/oas.json (0 found, 1 listed)");
  });

  it("fails when a listed place has fewer than listed", () => {
    const r = check({
      files: { [CARD]: "export const C = () => <Table />;\n" },
      rows: [LIST_ROW],
      recorded: { ...EMPTY, code: [{ ...entry, count: 2 }], flows: [{ ...flowEntry, count: 2 }] },
    });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain(`- ${CARD} :: <Table> (1 found, 2 listed)`);
    expect(text(r)).toContain("- @example-org/plain-agent :: cinatra/oas.json (1 found, 2 listed)");
  });

  it("counts a new entry or a higher count against the base as growth", () => {
    const base = { ...EMPTY, code: [entry] };
    expect(recordedGrowth(base, base)).toEqual([]);
    expect(recordedGrowth(base, { ...EMPTY, code: [{ ...entry, count: 2 }], flows: [flowEntry] })).toHaveLength(2);
  });
});

describe("what fails the run beside the places", () => {
  it("growth of the list against the base", () => {
    const at = makeRoot({});
    git(at, "init", "-q");
    git(at, "add", "-A");
    git(at, "commit", "-qm", "base");
    writeFile(join(at, CARD), "export const C = () => <Table />;\n");
    writeFile(join(at, RECORDED_REL), { ...EMPTY, code: [{ file: CARD, what: "<Table>", count: 1, issue: "cinatra#1" }] });
    const r = runCheck({ repoRoot: at, env: { ...envWithoutBase(), LIFECYCLE_CONTENT_BASE: "HEAD" } });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("0 on the base, 1 now");
  });

  it("a pinned pack that is not checked out", () => {
    const at = makeRoot({});
    const name = "@example-org/absent-agent";
    writeFile(join(at, "cinatra-dev-extensions.lock.json"), { packages: [{ packageName: name, resolvedSha: "0".repeat(40) }] });
    writeFile(join(at, "package.json"), {
      name: "fixture-root",
      cinatra: { devExtensions: { "@example-org/plain-agent": "https://example.invalid/x.git", [name]: "https://example.invalid/y.git" } },
    });
    const r = runCheck({ repoRoot: at, env: envWithoutBase() });
    expect(r.ok, text(r)).toBe(false);
    expect(text(r)).toContain(name);
  });
});

describe("the real tree", () => {
  it("passes over core and the pinned agents on disk, all of them in a full tree (the test of record)", () => {
    const requiredOnly = requiredOnlyTree();
    const r = runCheck({ repoRoot: REPO_ROOT, env: process.env, requiredOnly });
    expect(r.ok, text(r)).toBe(true);
    if (!requiredOnly) expect(r.counts.packsRead, text(r)).toBe(r.counts.pinned);
  }, 120_000);
});
