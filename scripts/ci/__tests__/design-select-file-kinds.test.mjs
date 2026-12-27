// WHICH CHANGED FILES CAN REACH THE DRAWN APP (cinatra#6443).
//
// The design suite's selection reads every changed file as one of three kinds:
//
//   1. a file that draws nothing: a script under `scripts/`, a test, a CI helper
//      file under `.github/`, the unit-test configuration, a known repository
//      metadata file, or documentation. No design family's import graph
//      reaches it. A change made only of these selects no design family.
//   2. source that the import graph reads: a code or data file under `src/` or
//      `packages/<name>/src/`. A family that reaches it is selected as before.
//      A workspace package file that a family reaches still selects every
//      family; one that no family reaches selects nothing.
//   3. any other file: a kind the selection does not know. It selects every
//      family, because the selection cannot show that it draws nothing.
//
// The graph follows a workspace package import through the package's own
// `exports` map, as the application build resolves it. An import of a
// workspace package that its map does not export is not resolved, and an
// unresolved import selects every family.
//
// The scripts the comparison job itself runs, and the modules they import, run
// every family too.
//
// One `it` for each line of the issue's "Done when", and the two controls:
// a mixed change selects as for its component, and an empty change list
// selects every family. The selection runs over a VIRTUAL repo (the shape of
// design-select.test.mjs).

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  COMPARISON_TOOLING,
  REPO_ROOT,
  buildFamilies,
  discoverSpecFiles,
  scriptPaths,
  selectFamilies,
  wideningRuleFor,
} from "../design-select.mjs";

// The real-repository cases walk every family once (about 35 s).
vi.setConfig({ testTimeout: 180_000 });

// Only "@/*" is a tsconfig alias here: every workspace package import resolves
// through the package's own package.json, never through a tsconfig path.
const TSCONFIG_JSON = JSON.stringify({ compilerOptions: { paths: { "@/*": ["./src/*"] } } });

/** A virtual repo: repo-relative path -> file text. */
const makeIo = (files) => {
  const all = Object.hasOwn(files, "tsconfig.json") ? files : { ...files, "tsconfig.json": TSCONFIG_JSON };
  return {
    read: (rel) => (Object.hasOwn(all, rel) ? all[rel] : null),
    exists: (rel) => Object.hasOwn(all, rel),
    list: (rel) => {
      const children = new Map();
      for (const path of Object.keys(all)) {
        if (!path.startsWith(`${rel}/`)) continue;
        const rest = path.slice(rel.length + 1);
        const slash = rest.indexOf("/");
        const name = slash === -1 ? rest : rest.slice(0, slash);
        if (!children.has(name) || slash !== -1) children.set(name, slash !== -1);
      }
      return [...children].map(([name, directory]) => ({ name, directory }));
    },
  };
};

const REPO = {
  "tests/e2e/design/alpha.spec.ts": `
    import { test } from "@playwright/test";
    test("alpha", async ({ page }) => { await page.goto("/design-fixtures/alpha"); });
  `,
  "tests/e2e/design/beta.spec.ts": `
    import { test } from "@playwright/test";
    test("beta", async ({ page }) => { await page.goto("/design-fixtures/beta"); });
  `,
  "src/app/design-fixtures/alpha/page.tsx": `
    import { Card } from "@cinatra-ai/agents/card";
    import { Widget } from "@/lib/widget";
    export default function Page() { return <><Card /><Widget /></>; }
  `,
  "src/app/design-fixtures/beta/page.tsx": `
    import { Other } from "@/lib/other";
    export default function Page() { return <Other />; }
  `,
  "src/lib/widget.tsx": "export const Widget = () => null;",
  "src/lib/other.tsx": "export const Other = () => null;",
  "src/lib/server-only.ts": "export const notDrawn = 1;",
  "packages/agents/package.json": JSON.stringify({
    name: "@cinatra-ai/agents",
    exports: { ".": "./src/index.ts", "./card": "./src/card.tsx", "./validate": "./src/validate.ts" },
  }),
  "packages/agents/src/index.ts": 'export { validate } from "./validate";',
  // The card reaches back into src/ only through the package's exported subpath.
  "packages/agents/src/card.tsx": 'import { Shared } from "@/lib/card-shared";\nexport const Card = () => <Shared />;',
  "packages/agents/src/validate.ts": "export const validate = () => true;",
  "src/lib/card-shared.tsx": "export const Shared = () => null;",
  "scripts/audit/some-gate.mjs": "export const gate = () => 0;",
  // A script the comparison job runs, and a package module it imports.
  "scripts/ci/sync-dev-extensions.mjs": 'import { sync } from "../../packages/cli/src/sync.mjs";\nsync();',
  "packages/cli/src/sync.mjs": "export const sync = () => 0;",
};

const SPECS = ["tests/e2e/design/alpha.spec.ts", "tests/e2e/design/beta.spec.ts"];

const select = (changedFiles, files = REPO) =>
  selectFamilies({ changedFiles, ...buildFamilies({ specFiles: SPECS, io: makeIo(files) }) });

describe("cinatra#6443: a change that cannot reach the drawn app selects no design family", () => {
  it("selects no design family for a change of only scripts and their tests", () => {
    const result = select([
      "scripts/audit/some-gate.mjs",
      "scripts/audit/__tests__/some-gate.test.mjs",
      "scripts/audit/some-gate.recorded.json",
      "scripts/audit/extension-coupling-gates.md",
      "src/lib/__tests__/some-gate.test.ts",
      ".github/actions/some-helper/action.yml",
      "docs/a.md",
    ]);
    expect(result.mode).toBe("none");
    expect(result.specs).toEqual([]);
    expect(result.summary).toMatch(/no UI change in 7 files — skipped/);
  });

  it("selects the families of a changed component as before", () => {
    expect(select(["src/app/design-fixtures/alpha/page.tsx"]).specs).toEqual(["tests/e2e/design/alpha.spec.ts"]);
    // A shared primitive still selects every family.
    expect(select(["src/components/ui/button.tsx"]).mode).toBe("all");
  });

  it("selects the families of a changed module a screen imports as before", () => {
    const result = select(["src/lib/other.tsx"]);
    expect(result.mode).toBe("subset");
    expect(result.specs).toEqual(["tests/e2e/design/beta.spec.ts"]);
  });

  it("selects every family for an unknown file kind, a lock file, a design pin and the selector's own files", () => {
    for (const file of [
      "docker/wayflow/agent_loader.py",
      "public/logo.png",
      "migrations/0001_example.sql",
      "packages/agents/package.json",
      "src/lib/notes.md",
      "pnpm-lock.yaml",
      "tests/e2e/design/conformance-pins.json",
      "tests/e2e/design/conformance-predecessors.json",
      "scripts/ci/design-select.mjs",
      "scripts/ci/__tests__/design-select-file-kinds.test.mjs",
    ]) {
      const result = select([file]);
      expect(result.mode, file).toBe("all");
      expect(result.specs, file).toEqual(SPECS);
      expect(result.summary, file).toContain(file);
    }
  });

  it("names the unknown file kind in the reason it gives", () => {
    expect(select(["docker/wayflow/agent_loader.py"]).summary).toMatch(/a file kind the selection does not know/);
  });
});

describe("cinatra#6443: workspace package source is judged by the import graph", () => {
  it("selects no design family for a workspace package file no family reaches", () => {
    const result = select(["packages/agents/src/validate.ts"]);
    expect(result.mode).toBe("none");
  });

  it("selects every family for a workspace package file a family reaches", () => {
    const result = select(["packages/agents/src/card.tsx"]);
    expect(result.mode).toBe("all");
    expect(result.summary).toContain("packages/agents/src/card.tsx");
  });

  it("follows an exported subpath of a workspace package back into src/", () => {
    const result = select(["src/lib/card-shared.tsx"]);
    expect(result.mode).toBe("subset");
    expect(result.specs).toEqual(["tests/e2e/design/alpha.spec.ts"]);
  });

  it("selects every family when a workspace package import is not in its exports map", () => {
    const broken = {
      ...REPO,
      "src/app/design-fixtures/beta/page.tsx": 'import { X } from "@cinatra-ai/agents/not-exported";\nexport default X;',
    };
    const result = select(["docs/a.md"], broken);
    expect(result.mode).toBe("all");
    expect(result.summary).toMatch(/could not be resolved/);
  });
});

// Conditional exports (the review of #6445): the graph cannot know which
// condition an edge runs under, so it follows every target any condition or
// fallback can load, and an export form it does not understand selects every
// family.
const CONDITIONAL = {
  ...REPO,
  "src/app/design-fixtures/beta/page.tsx": `
    const { Card } = require("@cinatra-ai/cond/card");
    import { Deep } from "@cinatra-ai/cond/deep";
    import { Fallback } from "@cinatra-ai/cond/fallback";
    export default function Page() { return <><Card /><Deep /><Fallback /></>; }
  `,
  "packages/cond/package.json": JSON.stringify({
    name: "@cinatra-ai/cond",
    exports: {
      "./card": { import: "./src/card.mjs", require: "./src/card.cjs" },
      "./deep": {
        types: "./src/deep.d.ts",
        node: { import: "./src/deep-node.mjs", default: "./src/deep-node.cjs" },
        "react-server": "./src/deep-server.mjs",
        browser: "./src/deep-browser.mjs",
      },
      "./fallback": ["./src/fallback-a.mjs", "./src/fallback-b.mjs"],
      "./odd": null,
      "./types-only": { types: "./src/only.d.ts" },
    },
  }),
  "packages/cond/src/card.mjs": "export const Card = () => null;",
  "packages/cond/src/card.cjs": "module.exports = { Card: () => null };",
  "packages/cond/src/deep.d.ts": "export declare const Deep: () => null;",
  "packages/cond/src/deep-node.mjs": "export const Deep = () => null;",
  "packages/cond/src/deep-node.cjs": "module.exports = { Deep: () => null };",
  "packages/cond/src/deep-server.mjs": "export const Deep = () => null;",
  "packages/cond/src/deep-browser.mjs": "export const Deep = () => null;",
  "packages/cond/src/fallback-a.mjs": "export const Fallback = () => null;",
  "packages/cond/src/fallback-b.mjs": "export const Fallback = () => null;",
  "packages/cond/src/only.d.ts": "export declare const Only: number;",
};

describe("cinatra#6443: a conditional export is followed to every file it can load", () => {
  it("selects the screens of a require() target changed alone", () => {
    const result = select(["packages/cond/src/card.cjs"], CONDITIONAL);
    expect(result.mode).toBe("all");
    expect(result.summary).toContain("packages/cond/src/card.cjs");
    expect(select(["packages/cond/src/card.mjs"], CONDITIONAL).mode).toBe("all");
  });

  it("follows nested conditions and any condition name, but not a types declaration", () => {
    for (const file of [
      "packages/cond/src/deep-node.mjs",
      "packages/cond/src/deep-node.cjs",
      "packages/cond/src/deep-server.mjs",
      "packages/cond/src/deep-browser.mjs",
    ]) {
      expect(select([file], CONDITIONAL).mode, file).toBe("all");
    }
    expect(select(["packages/cond/src/deep.d.ts"], CONDITIONAL).mode).toBe("none");
  });

  it("follows every entry of an array fallback", () => {
    for (const file of ["packages/cond/src/fallback-a.mjs", "packages/cond/src/fallback-b.mjs"]) {
      expect(select([file], CONDITIONAL).mode, file).toBe("all");
    }
  });

  it("selects every family for an export form it does not understand", () => {
    for (const subpath of ["odd", "types-only"]) {
      const repo = {
        ...CONDITIONAL,
        "src/app/design-fixtures/alpha/page.tsx": `import { X } from "@cinatra-ai/cond/${subpath}";\nexport default X;`,
      };
      const result = select(["docs/a.md"], repo);
      expect(result.mode, subpath).toBe("all");
      expect(result.summary, subpath).toMatch(/could not be resolved/);
    }
    const mixed = {
      ...CONDITIONAL,
      "packages/cond/package.json": JSON.stringify({
        name: "@cinatra-ai/cond",
        exports: { "./card": "./src/card.mjs", import: "./src/card.mjs" },
      }),
    };
    expect(select(["docs/a.md"], mixed).mode).toBe("all");
  });
});

// A script the drawn app starts by path instead of importing it (the next
// stage after #6445's walk): the two written forms the walk reads.
const BY_PATH = {
  ...REPO,
  "src/app/design-fixtures/alpha/page.tsx": `
    import { runSeed } from "@/lib/seed-runner";
    import { renderIsolated } from "@/lib/isolated";
    import { renderBuilt } from "@/lib/built";
    export default function Page() { return null; }
  `,
  "src/lib/seed-runner.ts": `
    import { spawn } from "node:child_process";
    // A comment that names scripts/audit/some-gate.mjs is no edge.
    /* Nor is "scripts/audit/other-gate.mjs" in a block comment. */
    export const runSeed = () => spawn(process.execPath, ["scripts/seed.mjs"]);
  `,
  "src/lib/isolated.ts": `
    import path from "node:path";
    export const renderIsolated = () => path.join(process.cwd(), "scripts", "preview-capture", "isolated-render.mjs");
  `,
  "src/lib/built.ts": "export const renderBuilt = (root) => `${root}/scripts/render/built.mjs`;",
  "src/lib/not-drawn.ts": 'export const run = () => "./scripts/audit/third-gate.mjs";',
  "scripts/seed.mjs": 'import { rows } from "./lib/seed-rows.mjs";\nrows();',
  "scripts/lib/seed-rows.mjs": "export const rows = () => [];",
  "scripts/preview-capture/isolated-render.mjs": "export {};",
  "scripts/render/built.mjs": "export {};",
  "scripts/audit/other-gate.mjs": "export {};",
  "scripts/audit/third-gate.mjs": "export {};",
};

describe("cinatra#6443: a script the drawn app starts by path is reached like an import", () => {
  it("selects the families that start it, for a string literal and for the modules it imports", () => {
    for (const file of ["scripts/seed.mjs", "scripts/lib/seed-rows.mjs"]) {
      const result = select([file], BY_PATH);
      expect(result.mode, file).toBe("subset");
      expect(result.specs, file).toEqual(["tests/e2e/design/alpha.spec.ts"]);
    }
  });

  it("reads the segments of a path.join call and a path led by a template placeholder", () => {
    for (const file of ["scripts/preview-capture/isolated-render.mjs", "scripts/render/built.mjs"]) {
      expect(select([file], BY_PATH).specs, file).toEqual(["tests/e2e/design/alpha.spec.ts"]);
    }
  });

  it("selects nothing for a script named only in a comment or only by a module no family reaches", () => {
    for (const file of ["scripts/audit/some-gate.mjs", "scripts/audit/other-gate.mjs", "scripts/audit/third-gate.mjs"]) {
      expect(select([file], BY_PATH).mode, file).toBe("none");
    }
  });

  // scriptPaths reads the text only; whether the named file exists is decided
  // by the walk, which follows only a path that names a file.
  it("reads only the stated path forms, from the repository root, with a script extension", () => {
    expect(
      scriptPaths(`
        spawn(process.execPath, ["scripts/a.mjs"]);
        run('./scripts/b/c.sh');
        join(root, "scripts", "d", "e.ts");
        const f = \`\${root}/scripts/f.cjs\`;
        const g = "packages/x/scripts/g.mjs";
        const h = "scripts/../src/h.ts";
        const i = "scripts/notes.md";
      `).sort(),
    ).toEqual(["scripts/a.mjs", "scripts/b/c.sh", "scripts/d/e.ts", "scripts/f.cjs"]);
  });
});

// The review of this stage: the script edge only ever ADDS families. A helper
// an app-wide entry imports selects every family; a family that also starts a
// script importing it must not narrow that to the one family.
const ADDS_ONLY = {
  ...BY_PATH,
  "src/proxy.ts": 'import { guard } from "@/lib/shared-guard";\nexport default guard;',
  "src/lib/shared-guard.ts": "export const guard = () => null;",
  "scripts/seed.mjs": 'import { guard } from "../src/lib/shared-guard.ts";\nimport "../config/seed.json";\nguard();',
  "config/seed.json": "{}",
};

describe("cinatra#6443: the script edge can add families but never remove one", () => {
  it("keeps every family for a helper an app-wide entry imports, when a started script imports it too", () => {
    const result = select(["src/lib/shared-guard.ts"], ADDS_ONLY);
    expect(result.mode).toBe("all");
  });

  it("keeps every family for an unknown file kind a started script imports", () => {
    expect(select(["config/seed.json"], ADDS_ONLY).mode).toBe("all");
  });

  it("unites the families of both reaches", () => {
    const repo = {
      ...BY_PATH,
      "scripts/seed.mjs": 'import { Other } from "../src/lib/other.tsx";\nOther();',
    };
    // other.tsx is drawn by beta through an import and by alpha only through the started script.
    expect(select(["src/lib/other.tsx"], repo).specs).toEqual(SPECS);
  });
});

describe("cinatra#6443: the other written forms of a path.join call and a template", () => {
  const withRunner = (body) => ({
    ...BY_PATH,
    "src/lib/seed-runner.ts": body,
  });

  it("reads backtick segments and a template placeholder written over several lines", () => {
    const joined = withRunner('import path from "node:path";\nexport const runSeed = () => path.join(root, `scripts`, `seed.mjs`);');
    expect(select(["scripts/seed.mjs"], joined).specs).toEqual(["tests/e2e/design/alpha.spec.ts"]);
    const mixed = withRunner('export const runSeed = () => path.resolve(root, "scripts", `seed.mjs`);');
    expect(select(["scripts/seed.mjs"], mixed).specs).toEqual(["tests/e2e/design/alpha.spec.ts"]);
    const template = withRunner("export const runSeed = () => `${\n  process.cwd()\n}/scripts/seed.mjs`;");
    expect(select(["scripts/seed.mjs"], template).specs).toEqual(["tests/e2e/design/alpha.spec.ts"]);
  });

  it("selects every family for a path.join with a scripts segment it cannot read fully", () => {
    for (const body of [
      "export const runSeed = (name) => path.join(root, \"scripts\", name);",
      "export const runSeed = (name) => path.join(root, \"scripts\", `${name}.mjs`);",
    ]) {
      const result = select(["docs/a.md"], withRunner(body));
      expect(result.mode, body).toBe("all");
      expect(result.summary, body).toMatch(/a script path it cannot read fully/);
    }
  });

  it("does not read a list or a directory join as a script", () => {
    const listed = withRunner('export const DIRS = ["scripts", "docs"];\nexport const dir = path.join(root, "scripts", "lib");\nexport const runSeed = () => null;');
    expect(select(["docs/a.md"], listed).mode).toBe("none");
  });
});

// Export forms the real repository covered alone before (the review of #6445).
describe("cinatra#6443: the other export forms of a workspace package", () => {
  const withPackage = (manifest, files, importer) => ({
    ...REPO,
    "src/app/design-fixtures/beta/page.tsx": `import { X } from "${importer}";\nexport default X;`,
    "packages/forms/package.json": JSON.stringify({ name: "@cinatra-ai/forms", ...manifest }),
    ...files,
  });

  it("follows a top-level string export and a top-level array of fallbacks", () => {
    const one = withPackage({ exports: "./src/main.ts" }, { "packages/forms/src/main.ts": "export const X = 1;" }, "@cinatra-ai/forms");
    expect(select(["packages/forms/src/main.ts"], one).mode).toBe("all");
    const two = withPackage(
      { exports: ["./src/a.ts", "./src/b.ts"] },
      { "packages/forms/src/a.ts": "export const X = 1;", "packages/forms/src/b.ts": "export const X = 1;" },
      "@cinatra-ai/forms",
    );
    for (const file of ["packages/forms/src/a.ts", "packages/forms/src/b.ts"]) expect(select([file], two).mode, file).toBe("all");
  });

  it("follows main when a package has no exports, and a deep import into it", () => {
    const files = { "packages/forms/src/entry.ts": "export const X = 1;", "packages/forms/src/deep/field.ts": "export const X = 1;" };
    expect(select(["packages/forms/src/entry.ts"], withPackage({ main: "./src/entry.ts" }, files, "@cinatra-ai/forms")).mode).toBe("all");
    const deep = withPackage({ main: "./src/entry.ts" }, files, "@cinatra-ai/forms/src/deep/field");
    expect(select(["packages/forms/src/deep/field.ts"], deep).mode).toBe("all");
    expect(select(["packages/forms/src/entry.ts"], deep).mode).toBe("none");
  });
});

describe("cinatra#6443: what the comparison job runs selects every family", () => {
  it("selects every family for the schema the comparison's provisioning reads at run time", () => {
    const result = select(["tests/e2e/rbac/fixtures/public-schema.sql"]);
    expect(result.mode).toBe("all");
    expect(result.summary).toContain("tests/e2e/rbac/fixtures/public-schema.sql");
  });

  it("selects every family for a script the comparison job runs and for a module it imports", () => {
    for (const file of [
      "scripts/next-build.mjs",
      "scripts/ci/design-build-cache.sh",
      ".github/actions/clone-extensions/action.yml",
      "packages/cli/src/sync.mjs",
    ]) {
      const result = select([file]);
      expect(result.mode, file).toBe("all");
      expect(result.summary, file).toContain(file);
    }
  });

  it("names every script the workflow, its clone action and the build and postinstall commands run", () => {
    const read = (rel) => readFileSync(join(REPO_ROOT, rel), "utf8");
    const named = new Set();
    for (const rel of [".github/workflows/design-visual-verify.yml", ".github/actions/clone-extensions/action.yml"]) {
      for (const match of read(rel).matchAll(/\bscripts\/[A-Za-z0-9_./-]+\.(?:mjs|cjs|js|ts|sh)\b/g)) named.add(match[0]);
    }
    const scripts = JSON.parse(read("package.json")).scripts;
    for (const command of [scripts.build, scripts.postinstall]) {
      for (const match of String(command).matchAll(/\bscripts\/[A-Za-z0-9_./-]+\.(?:mjs|cjs|js|ts|sh)\b/g)) named.add(match[0]);
    }
    expect(named.size).toBeGreaterThan(5);
    for (const script of named) expect(wideningRuleFor(script), script).not.toBe(null);
    for (const script of COMPARISON_TOOLING) expect(named.has(script), script).toBe(true);
  });
});

describe("cinatra#6443: the two controls", () => {
  it("selects for a mixed change of a script and a component as for the component", () => {
    const result = select(["scripts/audit/some-gate.mjs", "src/app/design-fixtures/alpha/page.tsx"]);
    expect(result.mode).toBe("subset");
    expect(result.specs).toEqual(select(["src/app/design-fixtures/alpha/page.tsx"]).specs);
  });

  it("selects every family for an empty change list", () => {
    const result = select([]);
    expect(result.mode).toBe("all");
    expect(result.specs).toEqual(SPECS);
  });
});

// A family that opens a sample page by a path it BUILDS (the review of #6445):
// `${HARNESS_PATH}/upload` names no route literal, so the page is reached only
// because every sample page is a root.
const BUILT_PATH = {
  ...REPO,
  "tests/e2e/design/conformance/gamma.spec.ts": `
    import { test } from "@playwright/test";
    import { HARNESS_PATH } from "./contract";
    test("gamma", async ({ page }) => { await page.goto(\`\${HARNESS_PATH}/upload\`); });
  `,
  "tests/e2e/design/conformance/contract.ts": 'export const HARNESS_PATH = "/design-fixtures/gamma";',
  "src/app/design-fixtures/gamma/page.tsx": "export default function Page() { return null; }",
  "src/app/design-fixtures/gamma/upload/page.tsx": `
    import { UploadBody } from "@cinatra-ai/agents/upload-body";
    export default function Page() { return <UploadBody />; }
  `,
  "src/app/design-fixtures/gamma/upload/__tests__/page.test.tsx": "export {};",
  "packages/agents/package.json": JSON.stringify({
    name: "@cinatra-ai/agents",
    exports: { ".": "./src/index.ts", "./card": "./src/card.tsx", "./upload-body": "./src/upload-body.tsx" },
  }),
  "packages/agents/src/upload-body.tsx": 'import { ImportForm } from "./import-form";\nexport const UploadBody = () => <ImportForm />;',
  "packages/agents/src/import-form.tsx": "export const ImportForm = () => null;",
  "src/proxy.ts": 'import { guard } from "@/lib/route-guard";\nexport default guard;',
  "src/lib/route-guard.ts": "export const guard = () => null;",
};
const BUILT_SPECS = [...SPECS, "tests/e2e/design/conformance/gamma.spec.ts"];
const selectBuilt = (changedFiles) =>
  selectFamilies({ changedFiles, ...buildFamilies({ specFiles: BUILT_SPECS, io: makeIo(BUILT_PATH) }) });

describe("cinatra#6443: every design sample page is a root of the reach", () => {
  it("selects every family for each file drawn only on a page opened by a path built from a constant plus a suffix", () => {
    for (const file of [
      "packages/agents/src/upload-body.tsx",
      "packages/agents/src/import-form.tsx",
    ]) {
      const result = selectBuilt([file]);
      expect(result.mode, file).toBe("all");
      expect(result.summary, file).toContain(file);
    }
  });

  it("keeps the attribution of a file a family's own route reaches", () => {
    expect(selectBuilt(["src/lib/other.tsx"]).specs).toEqual(["tests/e2e/design/beta.spec.ts"]);
    // The sample page itself sits below the route the family drives.
    expect(selectBuilt(["src/app/design-fixtures/gamma/upload/page.tsx"]).specs).toEqual([
      "tests/e2e/design/conformance/gamma.spec.ts",
    ]);
  });

  it("selects every family for an app-wide entry Next loads by name, and for what it imports", () => {
    for (const file of ["src/proxy.ts", "src/lib/route-guard.ts"]) {
      expect(selectBuilt([file]).mode, file).toBe("all");
    }
  });

  it("does not root a test file under the sample routes", () => {
    expect(selectBuilt(["src/app/design-fixtures/gamma/upload/__tests__/page.test.tsx"]).mode).toBe("none");
  });
});

describe("cinatra#6443: THIS repo's sample pages", () => {
  let walked = null;
  const real = () => (walked ??= buildFamilies({ specFiles: discoverSpecFiles() }));
  const pagesBelow = (dir) =>
    readdirSync(join(REPO_ROOT, dir), { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory()
        ? entry.name === "__tests__"
          ? []
          : pagesBelow(`${dir}/${entry.name}`)
        : /^page\.[cm]?[jt]sx?$/.test(entry.name)
          ? [`${dir}/${entry.name}`]
          : [],
    );

  it("reaches every sample page by a family or as a root of the sample reach", () => {
    const { families, samples, unresolved } = real();
    expect(unresolved).toEqual([]);
    const pages = pagesBelow("src/app/design-fixtures");
    expect(pages.length).toBeGreaterThan(10);
    const outside = pages.filter((page) => ![...families.values()].some((files) => files.has(page)) && !samples.has(page));
    expect(outside).toEqual([]);
  });

  it("selects every family for the two package files drawn on the upload sample page", () => {
    const walk = real();
    for (const file of ["packages/agents/src/upload-extension-screen-body.tsx", "packages/agents/src/import-form.tsx"]) {
      const result = selectFamilies({ changedFiles: [file], ...walk });
      expect(result.mode, file).toBe("all");
    }
  });
});

// The suite's own setup: Playwright loads the configuration and the global
// setup files it names by path before every family, in the one job that
// compares them all. What they import runs for every family.
const SETUP = {
  ...REPO,
  "tests/e2e/config/design.config.ts": `
    import { defineConfig } from "@playwright/test";
    import { part } from "../../../src/lib/test-support/part";
    import { repoPath } from "./base";
    // A path named only in a comment is no root: repoPath("tests/e2e/design/old-setup.ts")
    export default defineConfig({
      globalSetup: [
        ...(part ? [repoPath("tests/e2e/design/partition-setup.ts")] : []),
        repoPath('tests/e2e/design/seed-setup.ts'),
        repoPath("tests/e2e/design/missing-setup.ts"),
      ],
    });
  `,
  "tests/e2e/config/base.ts": "export const repoPath = (p) => p;",
  "tests/e2e/design/partition-setup.ts": 'import { preflight } from "../../../scripts/ci/setup-preflight.mjs";\nexport default preflight;',
  "tests/e2e/design/seed-setup.ts": `
    import { Widget } from "@/lib/widget";
    export default async function seed() { const { seed } = await import("@/lib/seed-client"); await seed(Widget); }
  `,
  "tests/e2e/design/old-setup.ts": 'import { old } from "../../../scripts/ci/old-setup.mjs";\nexport default old;',
  "src/lib/test-support/part.ts": "export const part = null;",
  "src/lib/seed-client.ts": "export const seed = async () => {};",
  "scripts/ci/setup-preflight.mjs": "export const preflight = () => {};",
  "scripts/ci/old-setup.mjs": "export const old = () => {};",
};
const selectSetup = (changedFiles) =>
  selectFamilies({ changedFiles, ...buildFamilies({ specFiles: SPECS, io: makeIo(SETUP) }) });

describe("cinatra#6443: what the suite's configuration and global setups run selects every family", () => {
  it("selects every family for a module only the configuration or a global setup imports", () => {
    for (const file of ["src/lib/test-support/part.ts", "scripts/ci/setup-preflight.mjs", "src/lib/seed-client.ts"]) {
      const result = selectSetup([file]);
      expect(result.mode, file).toBe("all");
      expect(result.summary, file).toContain(`${file}: the suite's configuration or a global setup runs it`);
    }
  });

  it("keeps the attribution of a module a family reaches too", () => {
    const result = selectSetup(["src/lib/widget.tsx"]);
    expect(result.mode).toBe("subset");
    expect(result.specs).toEqual(["tests/e2e/design/alpha.spec.ts"]);
  });

  it("does not root a path named only in a comment, nor one naming no file", () => {
    expect(selectSetup(["scripts/ci/old-setup.mjs"]).mode).toBe("none");
    expect(buildFamilies({ specFiles: SPECS, io: makeIo(SETUP) }).unresolved).toEqual([]);
  });

  it("selects nothing more without a configuration, and a script-only change still selects nothing", () => {
    expect(select(["src/lib/test-support/part.ts"]).mode).toBe("none");
    expect(selectSetup(["scripts/audit/some-gate.mjs"]).mode).toBe("none");
  });

  it("roots THIS repo's configuration and both of its global setups", async () => {
    const { setupRoots } = await import("../design-select.mjs");
    expect(setupRoots?.()).toEqual(
      expect.arrayContaining([
        "tests/e2e/config/design.config.ts",
        "tests/e2e/design/partition-setup.ts",
        "tests/e2e/design/seed-setup.ts",
      ]),
    );
    const result = selectFamilies({
      changedFiles: ["scripts/ci/design-partition-preflight.mjs"],
      ...buildFamilies({ specFiles: discoverSpecFiles() }),
    });
    expect(result.mode).toBe("all");
  });
});

// The configuration is read by a character scan: only WHOLE string literals
// count, comments are never code and a glob is never a comment.
const withConfig = (config) => ({ ...SETUP, "tests/e2e/config/design.config.ts": config });
const selectWith = (config, changedFiles) =>
  selectFamilies({ changedFiles, ...buildFamilies({ specFiles: SPECS, io: makeIo(withConfig(config)) }) });

describe("cinatra#6443: the configuration's setup paths are whole string literals outside comments", () => {
  it("does not root a path in a comment after code on the same line", () => {
    const config = 'export default { globalSetup: [], // repoPath("tests/e2e/design/old-setup.ts")\n};';
    expect(selectWith(config, ["scripts/ci/old-setup.mjs"]).mode).toBe("none");
  });

  it("reads a setup between two globs that hold the characters of a block comment", () => {
    const config = `export default {
      testMatch: "**/*.spec.ts",
      globalSetup: [repoPath("tests/e2e/design/partition-setup.ts")],
      testIgnore: "**/conformance/**",
    };`;
    const result = selectWith(config, ["scripts/ci/setup-preflight.mjs"]);
    expect(result.mode).toBe("all");
    expect(result.summary).toContain("scripts/ci/setup-preflight.mjs");
  });

  it("does not root a path quoted inside a longer string", () => {
    const config = `export default { metadata: { note: 'Former setup "tests/e2e/design/old-setup.ts"' } };`;
    expect(selectWith(config, ["scripts/ci/old-setup.mjs"]).mode).toBe("none");
  });

  it("reads past a regular expression literal and a template placeholder", () => {
    const config = `const ignore = /\\/x\\/"'\`/;
      const url = \`http://localhost:\${port + "/x"}\`;
      export default { globalSetup: [\`tests/e2e/design/partition-setup.ts\`] };`;
    expect(selectWith(config, ["scripts/ci/setup-preflight.mjs"]).mode).toBe("all");
  });

  it("selects every family when the configuration cannot be read to its end", () => {
    const result = selectWith('export default { /* an unclosed comment\n globalSetup: [] };', ["scripts/audit/some-gate.mjs"]);
    expect(result.mode).toBe("all");
    expect(result.summary).toContain("tests/e2e/config/design.config.ts");
  });

  it("does not read a path with an escape sequence or a template placeholder (stated limit)", () => {
    const config = `export default { globalSetup: ["tests\\/e2e/design/old-setup.ts", \`tests/e2e/design/\${"old-setup"}.ts\`] };`;
    expect(selectWith(config, ["scripts/ci/old-setup.mjs"]).mode).toBe("none");
  });
});
