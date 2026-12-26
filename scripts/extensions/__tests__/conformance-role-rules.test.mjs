// cinatra#3828, first step: the six kind role rules in the SHARED conformance
// check (the one every extension repository runs through the reusable
// workflow). Each rule reads ONE package: its manifest and its files.
// Fixture packages carry made-up names on purpose: no rule names an extension.
import { describe, it, expect } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runConformanceGate } from "../conformance-gate.mjs";
import {
  ROLE_RULES,
  artifactDisplayFindings,
  artifactClaimFindings,
  dashboardContributionFindings,
  setupSurfaceFindings,
  setupPageFileFindings,
  setupPageExportFindings,
} from "../lib/conformance-rules.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..", "..", "..");
const KINDS = ["connector", "agent", "artifact", "skill", "workflow"];

function writeFixture(files) {
  const root = mkdtempSync(join(tmpdir(), "conformance-roles-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return root;
}

const pkgOf = (kind, cinatra = {}, extra = {}) => ({
  name: `@example-org/made-up-${kind}`,
  version: "0.0.1",
  license: "Apache-2.0",
  files: ["src", "cinatra"],
  ...extra,
  cinatra: { kind, apiVersion: "cinatra.ai/v1", dependencies: [], ...cinatra },
});

/** The role-rule findings of the whole shared check over a fixture package. */
function allRoleFindings(pkg, files = {}) {
  const dir = writeFixture({ "package.json": JSON.stringify(pkg, null, 2), "README.md": "# Made up\n", "src/index.ts": "export {};\n", ...files });
  try {
    const result = runConformanceGate({ packageDir: dir, sdkRoot: REPO_ROOT });
    expect(result.infra).toBe(false);
    return [...result.blocking, ...result.known, ...result.advisory].filter((f) => f.rule.startsWith("roles."));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The same without the program file rule, which reads an agent's files and has tests of its own (conformance-program-file-in-agent.test.mjs). */
const roleFindings = (pkg, files) => allRoleFindings(pkg, files).filter((f) => f.rule !== "roles.program-file-in-agent");

describe("rule: only an artifact declares a display (cinatra.artifact.ui)", () => {
  it.each(KINDS.filter((k) => k !== "artifact"))("a %s that declares cinatra.artifact.ui fails", (kind) => {
    const hits = roleFindings(pkgOf(kind, { artifact: { ui: { renderers: {} } } }));
    expect(hits.map((f) => [f.rule, f.file])).toEqual([[ROLE_RULES.artifactDisplay, "package.json"]]);
  });
  it("an artifact that declares cinatra.artifact.ui is not a role finding", () => {
    expect(artifactDisplayFindings(pkgOf("artifact", { artifact: { ui: {} } }))).toEqual([]);
  });
  it("absent or null declares nothing", () => {
    expect(artifactDisplayFindings(pkgOf("agent"))).toEqual([]);
    expect(artifactDisplayFindings(pkgOf("agent", { artifact: null }))).toEqual([]);
  });
  it("a block without ui is the claim rule's item, not this one", () => {
    expect(artifactDisplayFindings(pkgOf("agent", { artifact: { accepts: {} } }))).toEqual([]);
  });
  it("a cinatra.artifact that is not an object never passes", () => {
    const f = artifactDisplayFindings(pkgOf("skill", { artifact: "x" }));
    expect(f.map((x) => x.rule)).toEqual([ROLE_RULES.artifactDisplay]);
    expect(f[0].detail).toMatch(/not an object/);
  });
});

describe("rule: only an artifact declares a type claim (cinatra.artifact without ui)", () => {
  it.each(KINDS.filter((k) => k !== "artifact"))("a %s that declares cinatra.artifact fails", (kind) => {
    const hits = roleFindings(pkgOf(kind, { artifact: { accepts: { file: { mimeTypes: ["text/plain"] } } } }));
    expect(hits.map((f) => [f.rule, f.file])).toEqual([[ROLE_RULES.artifactClaim, "package.json"]]);
  });
  it("an empty block counts", () => {
    expect(artifactClaimFindings(pkgOf("connector", { artifact: {} })).map((f) => f.rule)).toEqual([ROLE_RULES.artifactClaim]);
  });
  it("an artifact that declares a type claim passes", () => {
    expect(artifactClaimFindings(pkgOf("artifact", { artifact: { accepts: {} } }))).toEqual([]);
  });
  it("a block with ui is the display rule's item, not this one", () => {
    expect(artifactClaimFindings(pkgOf("agent", { artifact: { ui: {} } }))).toEqual([]);
  });
});

describe("rule: only an artifact declares a dashboard contribution", () => {
  it.each(KINDS.filter((k) => k !== "artifact"))("a %s that declares cinatra.dashboardContribution fails", (kind) => {
    const hits = roleFindings(pkgOf(kind, { dashboardContribution: { portlets: [] } }));
    expect(hits.map((f) => [f.rule, f.file])).toEqual([[ROLE_RULES.dashboardContribution, "package.json"]]);
  });
  it("an artifact that declares one passes; absent or null declares nothing", () => {
    expect(dashboardContributionFindings(pkgOf("artifact", { dashboardContribution: {} }))).toEqual([]);
    expect(dashboardContributionFindings(pkgOf("agent"))).toEqual([]);
    expect(dashboardContributionFindings(pkgOf("agent", { dashboardContribution: null }))).toEqual([]);
  });
  it("a value that is not an object never passes", () => {
    const f = dashboardContributionFindings(pkgOf("workflow", { dashboardContribution: [] }));
    expect(f.map((x) => x.rule)).toEqual([ROLE_RULES.dashboardContribution]);
    expect(f[0].detail).toMatch(/not an object/);
  });
});

describe("rule: only a connector declares a setup surface (cinatra.uiSurface)", () => {
  it.each(KINDS.filter((k) => k !== "connector").flatMap((k) => [[k, "schema-config"], [k, "bundled-react"]]))(
    "a %s that declares uiSurface %s fails",
    (kind, surface) => {
      const hits = roleFindings(pkgOf(kind, { uiSurface: surface }));
      expect(hits.map((f) => [f.rule, f.file])).toEqual([[ROLE_RULES.setupSurface, "package.json"]]);
    },
  );
  it("a connector that declares a setup surface passes; absent or null declares nothing", () => {
    expect(setupSurfaceFindings(pkgOf("connector", { uiSurface: "bundled-react" }))).toEqual([]);
    expect(setupSurfaceFindings(pkgOf("agent"))).toEqual([]);
    expect(setupSurfaceFindings(pkgOf("agent", { uiSurface: null }))).toEqual([]);
  });
  it("another value never passes", () => {
    const f = setupSurfaceFindings(pkgOf("agent", { uiSurface: "other" }));
    expect(f.map((x) => x.rule)).toEqual([ROLE_RULES.setupSurface]);
  });
});

describe("rule: only a connector ships setup page files", () => {
  const page = "export default function P() { return null; }\n";
  it.each(KINDS.filter((k) => k !== "connector"))("a %s that publishes src/setup-page.tsx fails", (kind) => {
    const hits = roleFindings(pkgOf(kind), { "src/setup-page.tsx": page });
    expect(hits.map((f) => [f.rule, f.file])).toEqual([[ROLE_RULES.setupPageFiles, "src/setup-page.tsx"]]);
  });
  it("each exact path counts, and a directory of that name counts", () => {
    const f = setupPageFileFindings(pkgOf("agent"), ["src/settings-page.tsx", "src/skills-settings-page.tsx/index.ts", "src/other.tsx"]);
    expect(f.map((x) => x.file)).toEqual(["src/settings-page.tsx", "src/skills-settings-page.tsx"]);
  });
  it("a connector that ships them passes", () => {
    expect(setupPageFileFindings(pkgOf("connector"), ["src/setup-page.tsx", "src/settings-page.tsx"])).toEqual([]);
  });
  it.each(KINDS.filter((k) => k !== "connector"))("a %s with a page file it does not publish fails: every file of the tree is read", (kind) => {
    const hits = roleFindings(pkgOf(kind, {}, { files: ["cinatra"] }), { "src/setup-page.tsx": page });
    expect(hits.length).toBe(1);
    expect(hits.map((f) => [f.rule, f.file])).toEqual([[ROLE_RULES.setupPageFiles, "src/setup-page.tsx"]]);
  });
  it("a glob `files` entry that publishes the page fails (the published set is npm's own list)", () => {
    const hits = roleFindings(pkgOf("agent", {}, { files: ["src/**/*.tsx"] }), { "src/setup-page.tsx": page });
    expect(hits.map((f) => [f.rule, f.file])).toEqual([[ROLE_RULES.setupPageFiles, "src/setup-page.tsx"]]);
  });
  it("a negated glob that leaves the page out of the published files still fails", () => {
    const hits = roleFindings(pkgOf("agent", {}, { files: ["src", "!src/*-page.tsx"] }), { "src/setup-page.tsx": page });
    expect(hits.length).toBe(1);
    expect(hits.map((f) => [f.rule, f.file])).toEqual([[ROLE_RULES.setupPageFiles, "src/setup-page.tsx"]]);
  });
  it("a symlink at the exact path is not read by this stage", () => {
    const dir = writeFixture({ "package.json": JSON.stringify(pkgOf("agent")), "src/real.tsx": page });
    symlinkSync(join(dir, "src/real.tsx"), join(dir, "src/setup-page.tsx"));
    try {
      const r = runConformanceGate({ packageDir: dir, sdkRoot: REPO_ROOT });
      expect(r.blocking.filter((f) => f.rule === ROLE_RULES.setupPageFiles)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("rule: only a connector has setup page exports", () => {
  it.each(KINDS.filter((k) => k !== "connector"))("a %s that exports ./setup-page fails", (kind) => {
    const hits = roleFindings(pkgOf(kind, {}, { exports: { ".": "./src/index.ts", "./setup-page": "./src/index.ts" } }));
    expect(hits.map((f) => [f.rule, f.file])).toEqual([[ROLE_RULES.setupPageExports, "package.json"]]);
    expect(hits[0].detail).toContain('exports["./setup-page"]');
  });
  it.each(KINDS.filter((k) => k !== "connector"))("a %s that exports ./skills-settings-page fails", (kind) => {
    const hits = roleFindings(pkgOf(kind, {}, { exports: { ".": "./src/index.ts", "./skills-settings-page": "./src/index.ts" } }));
    expect(hits.length).toBe(1);
    expect(hits.map((f) => [f.rule, f.file])).toEqual([[ROLE_RULES.setupPageExports, "package.json"]]);
    expect(hits[0].detail).toContain('exports["./skills-settings-page"]');
  });
  // red-first-pin: a connector that exports the three page subpaths passes every role rule
  it("a connector that exports the three page subpaths passes every role rule", () => {
    const exportsField = { ".": "./src/index.ts", "./setup-page": "./src/index.ts", "./settings-page": "./src/index.ts", "./skills-settings-page": "./src/index.ts" };
    expect(roleFindings(pkgOf("connector", {}, { exports: exportsField }))).toEqual([]);
    expect(setupPageExportFindings(pkgOf("connector", {}, { exports: exportsField }))).toEqual([]);
  });
  it("both subpaths count, whatever their value that resolves to a target", () => {
    const f = setupPageExportFindings(pkgOf("agent", {}, { exports: { "./settings-page": { default: "./y.js" }, "./setup-page": { import: "./x.js" } } }));
    expect(f.map((x) => x.detail.match(/exports\["[^"]+"\]/)[0])).toEqual(['exports["./settings-page"]', 'exports["./setup-page"]']);
  });
  it.each(KINDS.filter((k) => k !== "connector"))("a %s that sets each page subpath to null blocks it: no finding", (kind) => {
    const exportsField = { ".": "./src/index.ts", "./setup-page": null, "./settings-page": null, "./skills-settings-page": null };
    expect(roleFindings(pkgOf(kind, {}, { exports: exportsField })).map((f) => [f.rule, f.file])).toEqual([]);
  });
  it("exports as a string declares no subpath key and passes for a non-connector", () => {
    expect(roleFindings(pkgOf("agent", {}, { exports: "./src/index.ts" }))).toEqual([]);
    expect(setupPageExportFindings(pkgOf("skill", {}, { exports: "./src/index.ts" }))).toEqual([]);
  });
  // red-first-pin: a non-connector whose exports is null or an array declares no subpath key and passes
  it("a non-connector whose exports is null or an array declares no subpath key and passes", () => {
    // An array is the "." subpath alone (its members are fallback targets, an object inside it is a target, never a subpath map).
    for (const kind of KINDS.filter((k) => k !== "connector")) {
      for (const exportsValue of [null, ["./a.js"], [{ "./setup-page": "./a.js" }]]) {
        expect(roleFindings(pkgOf(kind, {}, { exports: exportsValue })), `${kind} ${JSON.stringify(exportsValue)}`).toEqual([]);
      }
    }
  });
  // red-first-pin: a skill with an exports array, a matching server entry and no page files passes every role rule
  it("a skill with an exports array, a matching server entry and no page files passes every role rule", () => {
    for (const kind of ["skill", "workflow", "artifact"]) {
      const pkg = pkgOf(kind, { serverEntry: "./src/index.js" }, { exports: ["./src/index.js"] });
      expect(roleFindings(pkg, { "src/index.js": "export {};\n" }), kind).toEqual([]);
    }
  });
  it("a connector passes; absent, a string, an empty object or conditions only declare nothing", () => {
    expect(setupPageExportFindings(pkgOf("connector", {}, { exports: { "./setup-page": "./a.js" } }))).toEqual([]);
    expect(setupPageExportFindings(pkgOf("agent"))).toEqual([]);
    expect(setupPageExportFindings(pkgOf("agent", {}, { exports: "./src/index.ts" }))).toEqual([]);
    expect(setupPageExportFindings(pkgOf("agent", {}, { exports: {} }))).toEqual([]);
    expect(setupPageExportFindings(pkgOf("agent", {}, { exports: { import: "./a.js", default: "./a.js" } }))).toEqual([]);
    expect(setupPageExportFindings(pkgOf("agent", {}, { exports: { "./register": "./r.js", "./mcp-module": "./m.js" } }))).toEqual([]);
  });
  it.each([
    ["a number", 1],
    ["mixed subpath and condition keys", { ".": "./a.js", import: "./a.js" }],
    ["a pattern that could match", { "./setup-*": "./x/*.js" }],
    ["a pattern with two stars", { "./*/*": "./x/*.js" }],
    ["a folder mapping that could match", { "./": "./src/" }],
  ])("a form not read yet (%s) never passes", (_l, exportsValue) => {
    const f = setupPageExportFindings(pkgOf("skill", {}, { exports: exportsValue }));
    expect(f.map((x) => x.rule)).toEqual([ROLE_RULES.setupPageExports]);
    expect(f[0].detail).toMatch(/form not read yet/);
  });
  it("a pattern that cannot match is no item", () => {
    expect(setupPageExportFindings(pkgOf("agent", {}, { exports: { "./lib/*": "./src/lib/*.js" } }))).toEqual([]);
  });
});

describe("the role rules hold for any name", () => {
  it("the right kind of package passes all six whatever its name", () => {
    const art = pkgOf("artifact", { artifact: { ui: {}, accepts: {} }, dashboardContribution: {} });
    art.name = "zz-any-scope-or-none";
    expect(roleFindings(art)).toEqual([]);
    const con = pkgOf("connector", { uiSurface: "schema-config" }, { exports: { "./setup-page": "./src/setup-page.tsx" } });
    con.name = "@another-org/whatever";
    expect(roleFindings(con, { "src/setup-page.tsx": "export {};\n" })).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// cinatra#3828, second step: an agent declares no host-run code in its manifest.
// The rule reads package.json only: no file, no import statement.
// ---------------------------------------------------------------------------

const HOST_RUN_CODE = "roles.host-run-code-declared-in-agent";
const MIGRATIONS_DIR = "roles.migrations-dir-declared-in-agent";
const migrationsDirHits = (pkg) => roleFindings(pkg).filter((f) => f.rule === MIGRATIONS_DIR);
const hostRunHits = (pkg, files) => roleFindings(pkg, files).filter((f) => f.rule === HOST_RUN_CODE);
const TOOL = { name: "made_up_tool", module: "./cinatra/tools/made-up.mjs" };

describe("rule: an agent declares no host-run code in its manifest", () => {
  it("an agent with a cinatra.tools entry fails", () => {
    const hits = hostRunHits(pkgOf("agent", { tools: [TOOL, "not-an-object"] }));
    expect(hits.map((f) => [f.rule, f.file])).toEqual([[HOST_RUN_CODE, "package.json"], [HOST_RUN_CODE, "package.json"]]);
    expect(hits[0].detail).toContain('the tool "made_up_tool" (module "./cinatra/tools/made-up.mjs")');
    expect(hits[1].detail).toContain("cinatra.tools[1]");
  });
  it("an agent whose cinatra.tools is an object fails", () => {
    expect(hostRunHits(pkgOf("agent", { tools: { made_up_tool: TOOL } })).map((f) => f.file)).toEqual(["package.json"]);
  });
  // red-first-pin: an agent whose cinatra.tools is absent, null or empty passes
  it("an agent whose cinatra.tools is absent, null or empty passes", () => {
    expect(hostRunHits(pkgOf("agent"))).toEqual([]);
    expect(hostRunHits(pkgOf("agent", { tools: null }))).toEqual([]);
    expect(hostRunHits(pkgOf("agent", { tools: [] }))).toEqual([]);
  });
  it("an agent with a cinatra.serverEntry fails, whatever the value", () => {
    for (const serverEntry of ["./src/register.ts", "./register", true, 0, {}, []]) {
      const hits = hostRunHits(pkgOf("agent", { serverEntry }, { files: ["cinatra"] }));
      expect(hits.map((f) => f.file)).toEqual(["package.json"]);
      expect(hits[0].detail).toContain("cinatra.serverEntry");
    }
  });
  // red-first-pin: an agent whose cinatra.serverEntry is null or an empty string passes
  it("an agent whose cinatra.serverEntry is null or an empty string passes", () => {
    expect(hostRunHits(pkgOf("agent", { serverEntry: null }))).toEqual([]);
    expect(hostRunHits(pkgOf("agent", { serverEntry: "" }))).toEqual([]);
  });
  // red-first-pin: an agent without a tools entry and a server entry passes
  it("an agent without a tools entry and a server entry passes", () => {
    expect(hostRunHits(pkgOf("agent", {}, { files: ["cinatra"] }), { "cinatra/oas.json": "{}" })).toEqual([]);
  });
  it("this rule reads the manifest only: a program file an agent publishes is a finding of the program file rule", () => {
    const files = { "src/made-up.ts": "export default () => 1;\n", "cinatra/tools/made-up.mjs": "export default () => 1;\n" };
    expect(hostRunHits(pkgOf("agent"), files)).toEqual([]);
    expect(allRoleFindings(pkgOf("agent"), files).map((f) => [f.rule, f.file])).toEqual([
      ["roles.program-file-in-agent", "cinatra/tools/made-up.mjs"],
      ["roles.program-file-in-agent", "src/index.ts"],
      ["roles.program-file-in-agent", "src/made-up.ts"],
    ]);
  });
  it("an agent with a renderer component fails, and one entry without a component is not counted", () => {
    const renderer = { id: "made-up-agent:review", kind: "made-up", component: { entry: "./src/renderers/review", propsApiVersion: 1 } };
    const hits = hostRunHits(pkgOf("agent", { fieldRenderers: [renderer, { id: "made-up-agent:plain", kind: "made-up" }] }));
    expect(hits.map((f) => f.file)).toEqual(["package.json"]);
    expect(hits[0].detail).toContain('the renderer "made-up-agent:review"');
  });
  // red-first-pin: an agent whose cinatra.fieldRenderers has no component entry passes
  it("an agent whose cinatra.fieldRenderers has no component entry passes", () => {
    expect(hostRunHits(pkgOf("agent", { fieldRenderers: [{ id: "made-up-agent:plain", kind: "made-up" }] }))).toEqual([]);
    expect(hostRunHits(pkgOf("agent", { fieldRenderers: [] }))).toEqual([]);
    expect(hostRunHits(pkgOf("agent", { fieldRenderers: null }))).toEqual([]);
  });
  it("an agent whose cinatra.fieldRenderers is not an array fails", () => {
    expect(hostRunHits(pkgOf("agent", { fieldRenderers: { made_up: {} } })).map((f) => f.file)).toEqual(["package.json"]);
  });
  it("an agent with cinatra.views fails", () => {
    const hits = hostRunHits(pkgOf("agent", { views: { abiVersion: 1, entries: [{ viewType: "made_up", entry: "./src/views/made-up", propsApiVersion: 1 }] } }));
    expect(hits.map((f) => f.file)).toEqual(["package.json"]);
    expect(hits[0].detail).toContain("cinatra.views");
  });
  // red-first-pin: an agent whose cinatra.views is null passes
  it("an agent whose cinatra.views is null passes", () => {
    expect(hostRunHits(pkgOf("agent", { views: null }))).toEqual([]);
  });
  // red-first-pin: a connector with a server entry, a tools entry and a view passes: the rule concerns agents only
  it("a connector with a server entry, a tools entry and a view passes: the rule concerns agents only", () => {
    const con = pkgOf("connector", { serverEntry: "./register", tools: [TOOL], views: { abiVersion: 1, entries: [] } });
    expect(hostRunHits(con)).toEqual([]);
  });
  // red-first-pin: a skill, an artifact and a workflow with a server entry and a tools entry pass
  it("a skill, an artifact and a workflow with a server entry and a tools entry pass", () => {
    for (const kind of ["skill", "artifact", "workflow"]) {
      expect(hostRunHits(pkgOf(kind, { serverEntry: "./register", tools: [TOOL] }))).toEqual([]);
    }
  });
  // red-first-pin: a package with no kind is not judged by this rule
  it("a package with no kind is not judged by this rule", () => {
    const pkg = pkgOf("agent", { serverEntry: "./register", tools: [TOOL] });
    delete pkg.cinatra.kind;
    expect(hostRunHits(pkg)).toEqual([]);
    pkg.cinatra.kind = "Agent";
    expect(hostRunHits(pkg)).toEqual([]);
  });
  it("the rule holds for any name", () => {
    const pkg = pkgOf("agent", { tools: [TOOL] });
    pkg.name = "zz-any-name-at-all";
    expect(hostRunHits(pkg).map((f) => f.file)).toEqual(["package.json"]);
  });
  // cinatra#3828, next stage of the agent rule: `cinatra.migrationsDir` names migration modules the
  // host imports and runs at install (src/lib/extension-install-pipeline.ts), for a package of any
  // kind. The product counts every present value as a declaration (runtime-loader.ts: `!== undefined`).
  it("an agent with a cinatra.migrationsDir fails, whatever the value, under a rule of its own", () => {
    for (const migrationsDir of ["./migrations", "", "  ", null, 0, {}, []]) {
      const hits = migrationsDirHits(pkgOf("agent", { migrationsDir }));
      expect(hits.map((f) => f.file), JSON.stringify(migrationsDir)).toEqual(["package.json"]);
      expect(hits[0].detail).toContain("cinatra.migrationsDir");
    }
  });
  // red-first-pin: a connector, a skill, an artifact and a workflow with a cinatra.migrationsDir pass: the rule concerns agents only
  it("a connector, a skill, an artifact and a workflow with a cinatra.migrationsDir pass: the rule concerns agents only", () => {
    for (const kind of ["connector", "skill", "artifact", "workflow"]) {
      expect(migrationsDirHits(pkgOf(kind, { migrationsDir: "./migrations" })), kind).toEqual([]);
    }
  });
});

// ---------------------------------------------------------------------------
// cinatra#5331: an agent, a skill or a workflow imports no UI package. The
// shared check reads the imports with the TypeScript parser. It is the one
// check of the rule: core runs it over the pinned packs in its conformance
// workflow, and each extension repository runs it on itself.
// ---------------------------------------------------------------------------

const UI_IMPORT = "roles.ui-import-in-agent-skill-or-workflow";
const uiImportHits = (pkg, files) => roleFindings(pkg, files).filter((f) => f.rule === UI_IMPORT);
const SCREEN = 'import React from "react";\nexport const V = () => <div />;\n';

describe("rule: an agent, a skill or a workflow imports no UI package", () => {
  it("an agent that imports a UI package is reported, once per file and package", () => {
    const hits = uiImportHits(pkgOf("agent"), { "src/review.tsx": SCREEN, "src/more.ts": 'export { x } from "react-dom/client";\nimport "react-dom/client";\n' });
    expect(hits.map((f) => [f.rule, f.file])).toEqual([[UI_IMPORT, "src/more.ts"], [UI_IMPORT, "src/review.tsx"]]);
    expect(hits[0].detail).toContain('"react-dom/client"');
    expect(hits[1].detail).toContain('"react"');
  });
  it("a skill and a workflow that import a UI package are reported", () => {
    for (const kind of ["skill", "workflow"]) expect(uiImportHits(pkgOf(kind), { "src/view.tsx": SCREEN }).map((f) => f.file), kind).toEqual(["src/view.tsx"]);
  });
  it("a type-only import is reported, as core's check decides", () => {
    expect(uiImportHits(pkgOf("agent"), { "src/types.ts": 'import type { FC } from "react";\nexport type X = FC;\n' }).map((f) => f.file)).toEqual(["src/types.ts"]);
  });
  it("a package of another kind that holds cinatra/oas.json is an agent, as core's check decides", () => {
    expect(uiImportHits(pkgOf("connector"), { "cinatra/oas.json": "{}", "src/view.tsx": SCREEN }).map((f) => f.file)).toEqual(["src/view.tsx"]);
  });
  it("a skill and a workflow that declare ./dist/register.js importing a UI package are reported, as core's pinned-tree reader reads it", () => {
    for (const kind of ["skill", "workflow"]) {
      const pkg = pkgOf(kind, { serverEntry: "./dist/register.js" }, { files: ["dist", "cinatra"] });
      expect(uiImportHits(pkg, { "dist/register.js": 'import "react";\nexport default function register() {}\n' }).map((f) => f.file), kind).toEqual(["dist/register.js"]);
    }
  });
  it("a code file under build/ of a skill is reported too", () => {
    expect(uiImportHits(pkgOf("skill"), { "build/view.mjs": 'export { createRoot } from "react-dom/client";\n' }).map((f) => f.file)).toEqual(["build/view.mjs"]);
  });
  // red-first-pin: an artifact pack that declares ./dist/register.js importing a UI package is not reported
  it("an artifact pack that declares ./dist/register.js importing a UI package is not reported", () => {
    const pkg = pkgOf("artifact", { serverEntry: "./dist/register.js" }, { files: ["dist", "cinatra"] });
    expect(uiImportHits(pkg, { "dist/register.js": 'import "react";\nexport default function register() {}\n', "build/view.mjs": 'import "react";\n' })).toEqual([]);
  });
  it("a code file outside the published files is read too; a test file and a declaration file are not", () => {
    const files = { "tests/doubles/primitives.tsx": SCREEN, "src/view.test.tsx": SCREEN, "src/types.d.ts": 'import type { FC } from "react";\n' };
    expect(uiImportHits(pkgOf("agent"), files).map((f) => f.file)).toEqual(["tests/doubles/primitives.tsx"]);
  });
  // red-first-pin: an artifact pack that imports a UI package is not reported
  it("an artifact pack that imports a UI package is not reported", () => {
    expect(uiImportHits(pkgOf("artifact"), { "src/view.tsx": SCREEN })).toEqual([]);
  });
  // red-first-pin: a connector's setup page that imports a UI package is not reported
  it("a connector's setup page that imports a UI package is not reported", () => {
    const con = pkgOf("connector", { uiSurface: "bundled-react" }, { exports: { "./setup-page": "./src/setup-page.tsx" } });
    expect(uiImportHits(con, { "src/setup-page.tsx": SCREEN })).toEqual([]);
  });
  // red-first-pin: a dynamic import, a require and an import in a comment or a string are not reported, as core's check decides
  it("a dynamic import, a require and an import in a comment or a string are not reported, as core's check decides", () => {
    const text = 'const a = import("react");\nconst b = require("react-dom");\n// import "react";\nconst c = \'import x from "react"\';\nexport { a, b, c };\n';
    expect(uiImportHits(pkgOf("agent"), { "src/a.js": text })).toEqual([]);
  });
  it("a code file of an agent that does not parse is an error of the check that names it, never a pass", () => {
    const dir = writeFixture({ "package.json": JSON.stringify(pkgOf("agent"), null, 2), "README.md": "# Made up\n", "src/broken.ts": "export const V = () => <div />;\n" });
    try {
      const result = runConformanceGate({ packageDir: dir, sdkRoot: REPO_ROOT });
      expect(result.infra).toBe(true);
      expect(result.message).toMatch(/src\/broken\.ts does not parse/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("the shared rules hold the one copy of the reading, and the UI package names are typed once, there", async () => {
    const rules = await import("../lib/conformance-rules.mjs");
    for (const name of ["uiImportSpecifiers", "isUiImportFile", "isUiSpecifier"]) {
      expect(rules[name], name).toBeTypeOf("function");
    }
    // Before the rules moved into their package they stood at the old path.
    const moved = "packages/extensions/check/src/conformance-rules.mjs";
    const rulesSource = readFileSync(join(REPO_ROOT, existsSync(join(REPO_ROOT, moved)) ? moved : "scripts/extensions/lib/conformance-rules.mjs"), "utf8");
    for (const name of rules.UI_PACKAGES) expect(rulesSource.split(`"${name}"`).length - 1, name).toBe(1);
  });
  it("this rule is the one check of the UI imports: core keeps no copy of it, its list or its test (cinatra#3828)", () => {
    const copy = ["scripts/audit/agent-extension-ui-imports-gate.mjs", "scripts/audit/agent-extension-ui-imports-gate.baseline.json", "scripts/audit/__tests__/agent-extension-ui-imports-gate.test.mjs"];
    expect(copy.filter((p) => existsSync(join(REPO_ROOT, p))), "a copy of the UI imports check in core").toEqual([]);
  });
  it("the shared rules are the one check of an agent's files, steps and declarations: core keeps no copy, no list and no test of it (cinatra#3828)", () => {
    const copy = ["scripts/audit/agent-extension-code-gate.mjs", "scripts/audit/agent-extension-code-gate.baseline.json", "scripts/audit/__tests__/agent-extension-code-gate.test.mjs"];
    expect(copy.filter((p) => existsSync(join(REPO_ROOT, p))), "a copy of the agent check in core").toEqual([]);
  });
});

// cinatra#3968: an extension package of any kind does not import the sharing
// panels. The rule forbids fixed specifiers: the SDK path the panels had, which
// the SDK no longer exports (cinatra#5336), and their module in the application.
const SHARING = "imports.sharing-panels-in-extension";
const PANELS = "@cinatra-ai/sdk-ui/connector-sharing-panels";

function sharingResult(pkg, files = {}, baseline = {}) {
  const dir = writeFixture({ "package.json": JSON.stringify(pkg, null, 2), "README.md": "# Made up\n", "src/index.ts": "export {};\n", ...files });
  try {
    return runConformanceGate({ packageDir: dir, sdkRoot: REPO_ROOT, baseline });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
function sharingHits(pkg, files) {
  const result = sharingResult(pkg, files);
  expect(result.infra, result.message).toBe(false);
  return [...result.blocking, ...result.known, ...result.advisory].filter((f) => f.rule === SHARING);
}

describe("rule: an extension package does not import the sharing panels", () => {
  it("a connector that imports the sharing panels is reported, with the file and the specifier in its key", () => {
    const hits = sharingHits(pkgOf("connector", { uiSurface: "bundled-react" }), { "src/setup-page.tsx": `import { ConnectorSharingPanels } from "${PANELS}";\nexport const P = () => <ConnectorSharingPanels />;\n` });
    expect(hits.map((f) => f.file)).toEqual([`src/setup-page.tsx -> ${PANELS}`]);
    expect(hits[0].detail).toContain(JSON.stringify(PANELS));
  });
  it("a package of every kind that imports the sharing panels is reported", () => {
    for (const kind of KINDS) expect(sharingHits(pkgOf(kind), { "src/view.ts": `export * from "${PANELS}";\n` }).map((f) => f.file), kind).toEqual([`src/view.ts -> ${PANELS}`]);
  });
  it("each parsed form is reported: export-from, import = require, dynamic import, require, module.require, type-only import and type import()", () => {
    const forms = {
      "src/a.ts": `export { CONNECTOR_SHARING_INTRO } from "${PANELS}";\n`,
      "src/b.ts": `import panels = require("${PANELS}");\nexport { panels };\n`,
      "src/c.ts": `export const load = () => import(\`${PANELS}\`);\n`,
      "src/d.cjs": `module.exports = require("${PANELS}");\n`,
      "src/e.cjs": `module.exports = module.require("${PANELS}");\n`,
      "src/f.ts": `import type { ConnectorSharingPanelsProps } from "${PANELS}";\nexport type P = ConnectorSharingPanelsProps;\n`,
      "src/g.ts": `export type P = typeof import("${PANELS}");\n`,
      "dist/h.js": `import "${PANELS}";\n`,
    };
    expect(sharingHits(pkgOf("artifact"), forms).map((f) => f.file)).toEqual(Object.keys(forms).sort().map((rel) => `${rel} -> ${PANELS}`));
  });
  // red-first-pin: an import of another SDK subpath or of the SDK's bare name is not reported
  it("an import of another SDK subpath or of the SDK's bare name is not reported", () => {
    const text = 'import { PermissionsPanel } from "@cinatra-ai/sdk-ui/permissions-panel";\nimport { Main } from "@cinatra-ai/sdk-ui";\nexport { PermissionsPanel, Main };\n';
    expect(sharingHits(pkgOf("connector"), { "src/setup-page.tsx": text })).toEqual([]);
  });
  // red-first-pin: a string, a comment or a template with a substitution that holds the specifier is not reported
  it("a string, a comment or a template with a substitution that holds the specifier is not reported", () => {
    const text = `// import "${PANELS}";\nexport const a = "${PANELS}";\nexport const b = \`\${a}\`;\nexport const c = import(\`${PANELS}\${"x"}\`);\nexport const d = require.resolve("${PANELS}");\n`;
    expect(sharingHits(pkgOf("connector"), { "src/a.ts": text })).toEqual([]);
  });
  // red-first-pin: a test file that imports the sharing panels is not reported
  it("a test file that imports the sharing panels is not reported", () => {
    expect(sharingHits(pkgOf("connector"), { "src/setup.test.tsx": `import "${PANELS}";\n` })).toEqual([]);
  });
  it("a code file that holds the specifier and does not parse is an error of the check that names it, never a pass", () => {
    const result = sharingResult(pkgOf("connector"), { "src/broken.ts": `import "${PANELS}";\nexport const V = () => <div />;\n` });
    expect(result.infra).toBe(true);
    expect(result.message).toMatch(/src\/broken\.ts does not parse/);
  });
  it("a recorded crossing covers its own file and specifier only", () => {
    const pkg = pkgOf("connector");
    const files = { "src/a.ts": `import "${PANELS}";\n`, "src/b.ts": `import "${PANELS}";\n` };
    const result = sharingResult(pkg, files, { [pkg.name]: { [`${SHARING}::src/a.ts -> ${PANELS}`]: "cinatra#3968" } });
    expect(result.infra).toBe(false);
    expect(result.known.filter((f) => f.rule === SHARING).map((f) => f.file)).toEqual([`src/a.ts -> ${PANELS}`]);
    expect(result.blocking.filter((f) => f.rule === SHARING).map((f) => f.file)).toEqual([`src/b.ts -> ${PANELS}`]);
  });
  it("the forbidden specifiers are the fixed SDK path the panels had and their module in the application", async () => {
    const rules = await import("../lib/conformance-rules.mjs");
    expect(rules.SHARING_PANELS_SPECIFIERS).toEqual([PANELS, "@/components/extensions/connector-sharing-panels"]);
  });
  it("an import of the panels' module in the application is reported in the forms only this rule reads", () => {
    const APP = "@/components/extensions/connector-sharing-panels";
    const forms = {
      "src/b.ts": `import panels = require("${APP}");\nexport { panels };\n`,
      "src/e.cjs": `module.exports = module.require("${APP}");\n`,
      "src/g.ts": `export type P = typeof import("${APP}");\n`,
      "dist/h.js": `import "${APP}";\n`,
    };
    expect(sharingHits(pkgOf("connector"), forms).map((f) => f.file)).toEqual(Object.keys(forms).sort().map((rel) => `${rel} -> ${APP}`));
  });
  it("built output that imports the panels' module in the application with an explicit .tsx extension is reported", () => {
    const spec = "@/components/extensions/connector-sharing-panels.tsx";
    const files = { "dist/setup-page.js": `import { ConnectorSharingPanels } from "${spec}";\nexport const P = ConnectorSharingPanels;\n` };
    expect(sharingHits(pkgOf("connector"), files).map((f) => f.file)).toEqual([`dist/setup-page.js -> ${spec}`]);
  });
  it("the old SDK path with a .js extension is reported", () => {
    const spec = `${PANELS}.js`;
    expect(sharingHits(pkgOf("connector"), { "src/view.ts": `export * from "${spec}";\n` }).map((f) => f.file)).toEqual([`src/view.ts -> ${spec}`]);
  });
  it("a folder index form of the panels' module in the application is reported", () => {
    const spec = "@/components/extensions/connector-sharing-panels/index.ts";
    expect(sharingHits(pkgOf("connector"), { "src/view.ts": `export * from "${spec}";\n` }).map((f) => f.file)).toEqual([`src/view.ts -> ${spec}`]);
  });
  // red-first-pin: a module whose name only starts with the panels' name is not reported
  it("a module whose name only starts with the panels' name is not reported", () => {
    const text = `export * from "${PANELS}-extra";\nexport * from "@/components/extensions/connector-sharing-panels-extra.tsx";\n`;
    expect(sharingHits(pkgOf("connector"), { "src/view.ts": text })).toEqual([]);
  });
});

// cinatra#3968, cinatra#5336: an extension package of any kind does not import
// the sharing panels. The panels live in the application and the SDK exports
// them no longer, so beside the rule above the rules that report any other
// undeclared SDK subpath and any host-internal import also hold the property.
const OLD_PANELS = "@cinatra-ai/sdk-ui/connector-sharing-panels";
const NEW_PANELS = "@/components/extensions/connector-sharing-panels";

function importHits(pkg, files) {
  const dir = writeFixture({ "package.json": JSON.stringify(pkg, null, 2), "README.md": "# Made up\n", "src/index.ts": "export {};\n", ...files });
  try {
    const result = runConformanceGate({ packageDir: dir, sdkRoot: REPO_ROOT });
    expect(result.infra, result.message).toBe(false);
    return result.blocking.filter((f) => f.file === "src/view.tsx").map((f) => f.rule);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("property: an extension package does not import the sharing panels", () => {
  it("the SDK's exports map no longer offers the sharing panels", () => {
    const sdkUi = JSON.parse(readFileSync(join(REPO_ROOT, "packages/sdk-ui/package.json"), "utf8"));
    expect(Object.keys(sdkUi.exports)).not.toContain("./connector-sharing-panels");
  });
  it("a package of every kind that imports the panels' old SDK path is blocked by imports.undeclared-sdk-subpath", () => {
    for (const kind of KINDS) {
      const text = `import { ConnectorSharingPanels } from "${OLD_PANELS}";\nexport const P = ConnectorSharingPanels;\n`;
      expect(importHits(pkgOf(kind), { "src/view.tsx": text }), kind).toContain("imports.undeclared-sdk-subpath");
    }
  });
  it("a package of every kind that imports the panels' place in the application is blocked by imports.core-internal", () => {
    for (const kind of KINDS) {
      const text = `import { ConnectorSharingPanels } from "${NEW_PANELS}";\nexport const P = ConnectorSharingPanels;\n`;
      expect(importHits(pkgOf(kind), { "src/view.tsx": text }), kind).toContain("imports.core-internal");
    }
  });
});
