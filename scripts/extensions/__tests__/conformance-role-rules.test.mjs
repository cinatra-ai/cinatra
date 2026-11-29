// cinatra#3828, first step: the six kind role rules in the SHARED conformance
// check (the one every extension repository runs through the reusable
// workflow). Each rule reads ONE package: its manifest and its published files.
// Fixture packages carry made-up names on purpose: no rule names an extension.
import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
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
// The agent role rules (cinatra#3828, second step) are read through the module
// object, so a test of a rule this file adds fails on its own assertion.
// red-first-expect: is not a function
import * as agentRoles from "../lib/conformance-rules.mjs";
import * as coreCodeGate from "../../audit/agent-extension-code-gate.mjs";
import * as coreUiImportsGate from "../../audit/agent-extension-ui-imports-gate.mjs";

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

/** The findings of the given rules of the whole shared check over a fixture package. */
function findingsOf(rules, pkg, files = {}) {
  const dir = writeFixture({ "package.json": JSON.stringify(pkg, null, 2), "README.md": "# Made up\n", "src/index.ts": "export {};\n", ...files });
  try {
    const result = runConformanceGate({ packageDir: dir, sdkRoot: REPO_ROOT });
    expect(result.infra).toBe(false);
    return [...result.blocking, ...result.known, ...result.advisory].filter((f) => rules.includes(f.rule));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The findings of the six kind role rules (the agent role rules are read on their own below). */
const roleFindings = (pkg, files = {}) => findingsOf(Object.values(ROLE_RULES), pkg, files);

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
  it("a page file outside the published files is not read", () => {
    const hits = roleFindings(pkgOf("agent", {}, { files: ["cinatra"] }), { "src/setup-page.tsx": page });
    expect(hits).toEqual([]);
  });
  it("a glob `files` entry that publishes the page fails (the published set is npm's own list)", () => {
    const hits = roleFindings(pkgOf("agent", {}, { files: ["src/**/*.tsx"] }), { "src/setup-page.tsx": page });
    expect(hits.map((f) => [f.rule, f.file])).toEqual([[ROLE_RULES.setupPageFiles, "src/setup-page.tsx"]]);
  });
  it("a negated glob that excludes the page passes", () => {
    const hits = roleFindings(pkgOf("agent", {}, { files: ["src", "!src/*-page.tsx"] }), { "src/setup-page.tsx": page });
    expect(hits).toEqual([]);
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
  it("both subpaths count, whatever their value", () => {
    const f = setupPageExportFindings(pkgOf("agent", {}, { exports: { "./settings-page": null, "./setup-page": { import: "./x.js" } } }));
    expect(f.map((x) => x.detail.match(/exports\["[^"]+"\]/)[0])).toEqual(['exports["./settings-page"]', 'exports["./setup-page"]']);
  });
  it.each([
    ["an array", ["./a.js"]],
    ["null", null],
    ["a string", "./src/index.ts"],
  ])("exports as %s declares no subpath key and passes for a non-connector", (_l, exportsValue) => {
    expect(roleFindings(pkgOf("agent", {}, { exports: exportsValue }))).toEqual([]);
    expect(setupPageExportFindings(pkgOf("skill", {}, { exports: exportsValue }))).toEqual([]);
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
// cinatra#3828, second step: the two agent role rules.
// ---------------------------------------------------------------------------

const UI_IMPORT = "roles.ui-import-in-agent-skill-workflow";
const PROGRAM_CODE = "roles.program-code-in-agent";
const NO_SCREEN = ["agent", "skill", "workflow"];
const uiImportHits = (pkg, files) => findingsOf([UI_IMPORT], pkg, files).map((f) => [f.rule, f.file, f.detail.match(/UI package "([^"]+)"/)?.[1]]);
const programCodeHits = (pkg, files) => findingsOf([PROGRAM_CODE], pkg, files).map((f) => [f.rule, f.file]);
const importsFrom = (map) => (rel) => map[rel] ?? [];

describe("rule A: an agent, a skill or a workflow imports no UI package", () => {
  it.each(NO_SCREEN)("a %s that publishes a file importing react fails", (kind) => {
    const hits = uiImportHits(pkgOf(kind), { "src/view.tsx": 'import { useState } from "react";\nexport const v = useState;\n' });
    expect(hits).toEqual([[UI_IMPORT, "src/view.tsx", "react"]]);
  });
  // red-first-pin: a connector that imports react is not read by this rule
  // red-first-pin: an artifact that imports react is not read by this rule
  it.each(["connector", "artifact"])("a %s that imports react is not read by this rule", (kind) => {
    expect(uiImportHits(pkgOf(kind), { "src/view.tsx": 'import React from "react";\nexport default React;\n' })).toEqual([]);
  });
  it("type-only imports, side-effect imports and re-exports count; each file and package once", () => {
    const hits = uiImportHits(pkgOf("skill"), {
      "src/a.ts": 'import type { FC } from "react";\nimport type { ReactNode } from "react";\nexport type X = FC;\n',
      "src/b.mjs": 'import "react-dom/client";\nexport { Button } from "@cinatra-ai/design-primitives";\n',
    });
    expect(hits).toEqual([
      [UI_IMPORT, "src/a.ts", "react"],
      [UI_IMPORT, "src/b.mjs", "@cinatra-ai/design-primitives"],
      [UI_IMPORT, "src/b.mjs", "react-dom/client"],
    ]);
  });
  // red-first-pin: an import inside a comment is not read
  it("an import inside a comment is not read", () => {
    expect(uiImportHits(pkgOf("workflow"), { "src/a.ts": '// import React from "react";\nexport {};\n' })).toEqual([]);
  });
  // red-first-pin: an unpublished file, a test file and a declaration file are not read
  it("an unpublished file, a test file and a declaration file are not read", () => {
    const imp = 'import React from "react";\nexport default React;\n';
    expect(uiImportHits(pkgOf("skill", {}, { files: ["cinatra"] }), { "cinatra/skill.md": "# s\n", "src/view.tsx": imp })).toEqual([]);
    expect(uiImportHits(pkgOf("skill"), { "src/view.test.tsx": imp, "src/types.d.ts": 'import type { FC } from "react";\nexport type X = FC;\n' })).toEqual([]);
  });
  it("a UI package or a subpath of one counts, spelled exactly; other names do not", () => {
    const yes = ["react", "react/jsx-runtime", "react-dom", "react-dom/client", "@cinatra-ai/sdk-ui", "@cinatra-ai/sdk-ui/field-renderer-props", "@cinatra-ai/design-primitives"];
    const no = ["react-native", "reactive", "React", "@cinatra-ai/sdk-ui-extra", "@cinatra-ai/sdk-extensions", "./react", "preact"];
    expect(yes.filter((s) => agentRoles.isUiPackageSpecifier(s))).toEqual(yes);
    expect(no.filter((s) => agentRoles.isUiPackageSpecifier(s))).toEqual([]);
  });
  it("a package of any kind that publishes cinatra/oas.json is an agent", () => {
    const f = agentRoles.uiImportFindings(pkgOf("connector"), ["cinatra/oas.json", "src/v.tsx"], importsFrom({ "src/v.tsx": ["react"] }));
    expect(f.map((x) => [x.rule, x.file])).toEqual([[UI_IMPORT, "src/v.tsx"]]);
    expect(agentRoles.uiImportFindings(pkgOf("connector"), ["src/v.tsx"], importsFrom({ "src/v.tsx": ["react"] }))).toEqual([]);
  });
});

describe("rule A reads an import only where the code has one (a lexical pass, no parser)", () => {
  const react = (rel = "src/a.ts") => [[UI_IMPORT, rel, "react"]];
  const hits = (text, kind = "skill") => uiImportHits(pkgOf(kind), { "src/a.ts": text });

  it("a string that holds an import statement is not an import: single, double and template quotes", () => {
    expect(hits("export const a = 'import React from \"react\"';\n")).toEqual([]);
    expect(hits('export const a = "import React from \\"react\\"";\n')).toEqual([]);
    expect(hits("export const a = `import React from \"react\"`;\n")).toEqual([]);
    expect(hits("export const a = 'export * from \"react-dom\"';\nexport const b = \"require('react')\";\n")).toEqual([]);
  });
  // red-first-pin: an import inside a template substitution is an import
  it("an import inside a template substitution is an import", () => {
    expect(hits('export const a = `x ${ require("react") } y`;\n')).toEqual(react());
    expect(hits('export const a = `x ${ `n ${ require("react") }` } y`;\n')).toEqual(react());
    expect(hits('export const a = `${ { k: 1 }.k }`; import "react";\n')).toEqual(react());
  });
  it("a binding named with a dollar sign is an import", () => {
    expect(hits('import $ from "react";\nexport { $ };\n')).toEqual(react());
    expect(hits('import * as $ from "react";\nexport { $ };\n')).toEqual(react());
    expect(hits('import { a as $b } from "react";\nexport { $b };\n')).toEqual(react());
    expect(hits('import { $ } from "react";\nexport { $ };\n')).toEqual(react());
    expect(hits('import ä, { ö as _x$1 } from "react";\nexport { ä, _x$1 };\n')).toEqual(react());
  });
  // red-first-pin: an import after a regular-expression literal that holds a quote is still an import
  it("an import after a regular-expression literal that holds a quote is still an import", () => {
    expect(hits('export const re = /["\']+/g;\nimport React from "react";\nexport { React };\n')).toEqual(react());
    expect(hits('export const re = /[/"]/;\nimport "react";\n')).toEqual(react());
    expect(hits('const x = a.test(/\'/) ? 1 : 2; const y = require("react");\n')).toEqual(react());
  });
  // red-first-pin: a commented-out import is not an import
  it("a commented-out import is not an import", () => {
    expect(hits('// import React from "react";\n/* import "react-dom"; */\nexport {};\n')).toEqual([]);
    expect(hits('/* a "quote\n import React from "react";\n*/ export {};\n')).toEqual([]);
  });
  // red-first-pin: type-only imports and re-exports are imports
  it("type-only imports and re-exports are imports", () => {
    expect(hits('import type { FC } from "react";\nexport type X = FC;\n')).toEqual(react());
    expect(hits('import { type FC } from "react";\nexport type X = FC;\n')).toEqual(react());
    expect(hits('export type { FC } from "react";\n')).toEqual(react());
    expect(hits('export * as R from "react";\n')).toEqual(react());
  });
  it("require, dynamic import and a side-effect import are imports", () => {
    expect(hits('const r = require("react");\n')).toEqual(react());
    expect(hits('const r = await import("react");\n')).toEqual(react());
    expect(hits('import "react";\n')).toEqual(react());
    expect(hits("const r = require(`react`);\n")).toEqual(react());
  });
  // red-first-pin: a word that only looks like an import is not one
  it("a word that only looks like an import is not one", () => {
    expect(hits('const o = { import: "react", from: "react" };\nconst m = import.meta.url;\n')).toEqual([]);
    expect(hits('import { a } from "./local";\nexport { a };\n')).toEqual([]);
    expect(hits('const x = a / b; const y = "react"; // import "react";\n')).toEqual([]);
  });
  // red-first-expect: is not a function
  it("the reader returns the specifiers of code only, in order", () => {
    const text = [
      "const s = 'import a from \"s1\"';",
      'import b from "m1";',
      "const t = `import c from \"s2\" ${ require(\"m2\") }`;",
      "// import d from \"s3\";",
      'export { e } from "m3";',
      'const u = import("m4");',
    ].join("\n");
    expect(agentRoles.codeImportSpecifiers(text)).toEqual(["m1", "m2", "m3", "m4"]);
  });
  // red-first-expect: is not a function
  it("a stray backtick never hides the rest of the file", () => {
    // An unterminated template (here a backtick in JSX text) is read again with that backtick as plain text.
    expect(agentRoles.codeImportSpecifiers('export const v = <p>a ` b</p>;\nimport React from "react";\n')).toEqual(["react"]);
  });
});

describe("rule B: an agent ships no program code", () => {
  it("an agent that publishes a code file fails, one finding per file", () => {
    const hits = programCodeHits(pkgOf("agent"), { "cinatra/oas.json": "{}", "cinatra/tools/made-up.mjs": "export default () => 1;\n" });
    expect(hits).toEqual([[PROGRAM_CODE, "cinatra/tools/made-up.mjs"], [PROGRAM_CODE, "src/index.ts"]]);
  });
  // red-first-pin: an agent of content only passes: json, md, svg, LICENSE
  it("an agent of content only passes: json, md, svg, LICENSE", () => {
    const hits = programCodeHits(pkgOf("agent", {}, { files: ["cinatra", "logo.svg"] }), {
      "cinatra/oas.json": "{}", "cinatra/skills/a.md": "# a\n", "logo.svg": "<svg/>", LICENSE: "x\n",
    });
    expect(hits).toEqual([]);
  });
  // red-first-pin: an unpublished file (a vendored check script) and a published test file are not read
  it("an unpublished file (a vendored check script) and a published test file are not read", () => {
    const hits = programCodeHits(pkgOf("agent", {}, { files: ["cinatra"] }), {
      "cinatra/oas.json": "{}", "extension-kind-gate.mjs": "export {};\n", "cinatra/flow.test.mjs": "export {};\n",
    });
    expect(hits).toEqual([]);
  });
  it("each cinatra.tools declaration is program code the host runs", () => {
    const pkg = pkgOf("agent", { tools: [{ name: "made_up_tool", module: "./cinatra/tools/made-up.mjs" }, "not-an-object"] }, { files: ["cinatra"] });
    const f = findingsOf([PROGRAM_CODE], pkg, { "cinatra/oas.json": "{}", "cinatra/tools/made-up.mjs": "export default () => 1;\n" });
    expect(f.map((x) => x.file)).toEqual(["cinatra/tools/made-up.mjs", "package.json", "package.json"]);
    expect(f[1].detail).toContain('the tool "made_up_tool" (module "./cinatra/tools/made-up.mjs")');
    expect(f[2].detail).toContain("cinatra.tools[1]");
  });
  it("a cinatra.tools value that is not an array never passes; absent or null declares nothing", () => {
    expect(agentRoles.agentProgramCodeFindings(pkgOf("agent", { tools: { made_up: {} } }), []).map((x) => x.file)).toEqual(["package.json"]);
    expect(agentRoles.agentProgramCodeFindings(pkgOf("agent", { tools: null }), [])).toEqual([]);
    expect(agentRoles.agentProgramCodeFindings(pkgOf("agent"), ["cinatra/oas.json"])).toEqual([]);
  });
  // red-first-pin: a skill with code and tools is not read by this rule
  // red-first-pin: a workflow with code and tools is not read by this rule
  // red-first-pin: a connector with code and tools is not read by this rule
  // red-first-pin: a artifact with code and tools is not read by this rule
  it.each(["skill", "workflow", "connector", "artifact"])("a %s with code and tools is not read by this rule", (kind) => {
    const pkg = pkgOf(kind, { tools: [{ name: "made_up_tool", module: "./src/t.mjs" }] });
    expect(programCodeHits(pkg, { "src/t.mjs": "export default () => 1;\n" })).toEqual([]);
  });
  it("a package of any kind that publishes cinatra/oas.json is an agent", () => {
    expect(agentRoles.agentProgramCodeFindings(pkgOf("skill"), ["cinatra/oas.json", "src/a.ts"]).map((x) => x.file)).toEqual(["src/a.ts"]);
  });
  // red-first-pin: an agent of content only passes both rules whatever its name
  it("an agent of content only passes both rules whatever its name", () => {
    const pkg = pkgOf("agent", {}, { files: ["cinatra"] });
    pkg.name = "zz-any-name-at-all";
    expect(findingsOf([UI_IMPORT, PROGRAM_CODE], pkg, { "cinatra/oas.json": "{}" })).toEqual([]);
  });
});

describe("the agent role rules decide as the core-only checks", () => {
  it("the same UI packages, kinds, definition file and file kinds", () => {
    expect(agentRoles.UI_PACKAGES).toEqual(coreCodeGate.UI_PACKAGES);
    expect(agentRoles.NO_SCREEN_KINDS).toEqual(coreCodeGate.ROLE_KINDS);
    expect([agentRoles.AGENT_DEFINITION_FILE]).toEqual(coreCodeGate.AGENT_DEFINITION_PATHS);
    expect(String(agentRoles.CODE_FILE_RE)).toBe(String(coreUiImportsGate.CODE_FILE_RE));
    expect(String(agentRoles.DECLARATION_FILE_RE)).toBe(String(coreUiImportsGate.DECLARATION_FILE_RE));
    for (const part of ["extensions", "names", "topDirs"]) {
      expect([...(agentRoles.CONTENT_FILES?.[part] ?? [])].sort()).toEqual([...coreCodeGate.CONTENT[part]].sort());
    }
  });
  // red-first-expect: is not a function
  it("the same decisions as the core UI imports check for strings, comments and a dollar-sign binding", () => {
    const ours = (text) => [...new Set(agentRoles.codeImportSpecifiers(text).filter(agentRoles.isUiPackageSpecifier))].sort();
    const cases = [
      "const c = `import x from \"react\"`;",
      "const d = 'export * from \"@cinatra-ai/sdk-ui\"';",
      'const e = "import React from \\"react\\"";',
      '// import "react";',
      '/* import "react-dom"; */',
      'import $ from "react";',
      'import * as $ from "react";',
      'import { a as $b } from "react-dom";',
      'import type { FC } from "react";',
      'export * as dp from "@cinatra-ai/design-primitives";',
      'import json from "react-dom" with { type: "json" };',
      'import md from "react-markdown";\nimport k from "@cinatra-ai/sdk-ui-kit";\nimport r from "./react";',
      'export const re = /["\']+/g;\nimport React from "react";\nexport { React };',
    ];
    for (const text of cases) expect(ours(text), text).toEqual(coreUiImportsGate.uiImportSpecifiers("src/a.tsx", text));
  });
  it("the same content, test-file and code-file decisions over sample paths", () => {
    const paths = ["a.json", "A.MD", "x/y.yaml", "LICENSE", "x/LICENSE", ".github/w.mjs", "src/.github/w.mjs", "a.ts", "a.test.ts", "test/a.ts", "a.spec.mjs", "a.d.ts", "a.d.mts", "a.d.css.ts", "Makefile", ".env", "x.SVG", "noext"];
    expect(paths.map((p) => agentRoles.isContentFile?.(p))).toEqual(paths.map((p) => coreCodeGate.isContent(p)));
    expect(paths.map((p) => agentRoles.isTestFileName?.(p))).toEqual(paths.map((p) => coreCodeGate.isTestFile(p)));
    expect(paths.map((p) => agentRoles.isImportReadFile?.(p))).toEqual(paths.map((p) => coreUiImportsGate.isUiImportFile(p)));
  });
});
