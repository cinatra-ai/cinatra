import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  isBannedFsSpecifier,
  scanFsImportsInText,
  scanExtensionsForFsImports,
  scanExtensionsForDevDirImports,
  resolvedPaths,
  violationsOf,
  staleAllowlistEntries,
  staleBaselineEntries,
  FS_IMPORT_ALLOWLIST,
  TEST_RUNNER_CONFIG_RE,
  FLOOR_BASE_VAR,
  FLOOR_FILE,
  checkFloorAgainstBase,
} from "../extension-fs-import-ban.mjs";
import { spawnSync } from "node:child_process";
import {
  NO_PULL_REQUEST_RUN,
  PULL_REQUEST_RUN,
  UNREADABLE_BASE_RUN,
  envWithoutBase,
  makeFloorRepo,
} from "./floor-base-fixture.mjs";

describe("isBannedFsSpecifier", () => {
  it("matches node:fs and node:fs/promises", () => {
    expect(isBannedFsSpecifier("node:fs")).toBe(true);
    expect(isBannedFsSpecifier("node:fs/promises")).toBe(true);
  });
  it("matches the bare (non-prefixed) fs specifiers too", () => {
    expect(isBannedFsSpecifier("fs")).toBe(true);
    expect(isBannedFsSpecifier("fs/promises")).toBe(true);
  });
  it("does NOT match an unrelated or fs-like third-party specifier", () => {
    expect(isBannedFsSpecifier("fs-extra")).toBe(false);
    expect(isBannedFsSpecifier("node:path")).toBe(false);
    expect(isBannedFsSpecifier("@cinatra-ai/sdk-extensions")).toBe(false);
  });
});

describe("scanFsImportsInText", () => {
  it("catches from/bare-import/require/dynamic-import forms", () => {
    const text = [
      'import { readFile } from "node:fs/promises";',
      'import "fs";',
      'const x = require("node:fs");',
      'const y = await import("fs/promises");',
    ].join("\n");
    expect(scanFsImportsInText(text)).toEqual(new Set(["node:fs/promises", "fs", "node:fs", "fs/promises"]));
  });

  it("strips comments before scanning (a prose mention is not a real import)", () => {
    const text = '// this package must NOT import "node:fs" directly\nimport path from "node:path";';
    expect(scanFsImportsInText(text).size).toBe(0);
  });
});

describe("scanExtensionsForFsImports (fixture tree)", () => {
  let dir;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "fs-import-ban-fixture-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("a seeded direct-fs logger in extension source is detected (the acceptance-criterion case)", async () => {
    const extDir = path.join(dir, "acme", "seeded-connector");
    await mkdir(path.join(extDir, "src"), { recursive: true });
    await writeFile(
      path.join(extDir, "package.json"),
      JSON.stringify({ name: "@acme/seeded-connector" }),
      "utf8",
    );
    await writeFile(
      path.join(extDir, "src", "index.ts"),
      'import { writeFile } from "node:fs/promises";\nexport async function log() { await writeFile("x", "y"); }\n',
      "utf8",
    );
    const hits = scanExtensionsForFsImports([{ name: "@acme/seeded-connector", dir: extDir }]);
    expect(hits).toEqual({ "@acme/seeded-connector": ["src/index.ts"] });
    expect(violationsOf(hits, new Set())).toEqual(["@acme/seeded-connector::src/index.ts"]);
  });

  it("excludes the author-facing gate scripts, top-level scripts/, and test files", async () => {
    const extDir = path.join(dir, "acme", "clean-connector");
    await mkdir(path.join(extDir, "src", "__tests__"), { recursive: true });
    await mkdir(path.join(extDir, "scripts"), { recursive: true });
    await writeFile(path.join(extDir, "package.json"), JSON.stringify({ name: "@acme/clean-connector" }), "utf8");
    await writeFile(
      path.join(extDir, "extension-kind-gate.mjs"),
      'import { readFileSync } from "node:fs";\n',
      "utf8",
    );
    // cinatra#1796: renderer-binding-gate.mjs is the SAME class — a per-repo,
    // never-published author gate whose job is reading its own package.json +
    // cinatra/oas.json. Locked here so the exclusion cannot silently narrow.
    await writeFile(
      path.join(extDir, "renderer-binding-gate.mjs"),
      'import { readFileSync } from "node:fs";\n',
      "utf8",
    );
    await writeFile(path.join(extDir, "scripts", "seed.mjs"), 'import { readFileSync } from "node:fs";\n', "utf8");
    await writeFile(
      path.join(extDir, "src", "__tests__", "fixture.test.ts"),
      'import { mkdtemp } from "node:fs/promises";\n',
      "utf8",
    );
    await writeFile(path.join(extDir, "src", "index.ts"), 'import path from "node:path";\n', "utf8");
    const hits = scanExtensionsForFsImports([{ name: "@acme/clean-connector", dir: extDir }]);
    expect(hits).toEqual({});
  });

  it("keys by the on-disk dir when package.json has no name", async () => {
    const extDir = path.join(dir, "acme", "unnamed");
    await mkdir(path.join(extDir, "src"), { recursive: true });
    await writeFile(path.join(extDir, "package.json"), "{}", "utf8");
    await writeFile(path.join(extDir, "src", "index.ts"), 'import "node:fs";\n', "utf8");
    const hits = scanExtensionsForFsImports([{ name: null, dir: extDir }]);
    const keys = Object.keys(hits);
    expect(keys).toHaveLength(1);
    expect(keys[0]).toContain("unnamed");
    expect(hits[keys[0]]).toEqual(["src/index.ts"]);
  });
});

// cinatra#5374: the development services of an extension live in `cinatra/dev/`.
// Their scripts run inside demo containers, so node:fs is fine there, as long as
// no code outside that directory reaches them.
describe("the cinatra/dev/ directory of an extension (fixture tree)", () => {
  const name = "@acme/demo-connector";
  const BOOTSTRAP = 'import { mkdirSync, readFileSync } from "node:fs";\nexport const run = () => mkdirSync("x");\n';
  const OTHER = "@acme/other";
  let root;
  let dir;
  beforeEach(async () => {
    root = await realpath(await mkdtemp(path.join(os.tmpdir(), "fs-ban-dev-dir-")));
    dir = path.join(root, "demo-connector");
    await put("../other/package.json", JSON.stringify({ name: OTHER }));
    await put("../other/cinatra/dev/bootstrap.mjs", BOOTSTRAP);
    await put("cinatra/dev/services/demo-bootstrap/bootstrap.mjs", BOOTSTRAP);
    await put("package.json", JSON.stringify({ name, cinatra: { devServices: "./cinatra/dev/services/compose.yml" } }));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });
  async function put(file, text) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), text, "utf8");
  }
  const fsHits = () => scanExtensionsForFsImports([{ name, dir }]);
  const reach = () =>
    scanExtensionsForDevDirImports([{ name, dir }, { name: OTHER, dir: path.join(root, "other") }]);

  it("a bootstrap script of a development service may use node:fs", async () => {
    await put("cinatra/dev/services/demo-bootstrap/bootstrap.mjs", BOOTSTRAP);
    await put("src/index.ts", 'import path from "node:path";\n');
    expect(fsHits()).toEqual({});
    expect(reach()).toEqual([]);
  });

  it("the same script outside that directory still fails: one level up, a nested one, a similar name", async () => {
    await put("cinatra/bootstrap.mjs", BOOTSTRAP);
    await put("cinatra/dev-tools/bootstrap.mjs", BOOTSTRAP);
    await put("dev/bootstrap.mjs", BOOTSTRAP);
    await put("src/cinatra/dev/bootstrap.mjs", BOOTSTRAP);
    expect(fsHits()).toEqual({
      [name]: [
        "cinatra/bootstrap.mjs",
        "cinatra/dev-tools/bootstrap.mjs",
        "dev/bootstrap.mjs",
        "src/cinatra/dev/bootstrap.mjs",
      ],
    });
  });

  it("a relative import from the server entry graph into that directory is a finding, in every form", async () => {
    await put("cinatra/dev/services/demo-bootstrap/bootstrap.mjs", BOOTSTRAP);
    await put("src/register.ts", 'import { log } from "./log";\n');
    await put("src/log.ts", 'export { run } from "../cinatra/dev/services/demo-bootstrap/bootstrap.mjs";\n');
    await put("src/lazy.ts", 'const a = await import("../cinatra/dev/x.mjs?raw");\nconst b = require("./../cinatra/dev");\n');
    await put("cinatra/entry.mjs", 'import "./dev/x.mjs";\n');
    expect(reach()).toEqual([
      `${name}::cinatra/entry.mjs -> ./dev/x.mjs`,
      `${name}::src/lazy.ts -> ../cinatra/dev/x.mjs?raw`,
      `${name}::src/lazy.ts -> ./../cinatra/dev`,
      `${name}::src/log.ts -> ../cinatra/dev/services/demo-bootstrap/bootstrap.mjs`,
    ]);
  });

  it("an import of that directory by a package subpath is a finding, also into another extension", async () => {
    await put("src/register.ts", `import { run } from "${name}/cinatra/dev/services/x.mjs";\n`);
    await put("src/other.ts", 'import { run } from "@acme/other/cinatra/dev/x.mjs";\n');
    expect(reach()).toEqual([
      `${name}::src/other.ts -> @acme/other/cinatra/dev/x.mjs`,
      `${name}::src/register.ts -> ${name}/cinatra/dev/services/x.mjs`,
    ]);
  });

  it("a package that is no checked-out extension may have a cinatra/dev folder of its own", async () => {
    await put("src/index.ts", 'import { run } from "third-party/cinatra/dev/x.mjs";\n');
    await put("src/scoped.ts", 'import { run } from "@acme/demo-connector-kit/cinatra/dev/x.mjs";\n');
    expect(reach()).toEqual([]);
  });

  it("a string that is only data is no import", async () => {
    await put(
      "src/index.ts",
      [
        'export const a = Buffer.from("../cinatra/dev/bootstrap.mjs");',
        'export const b = Array.from("../cinatra/dev/x");',
        'export const c = loader.import("../cinatra/dev/x");',
        "export const d = 'copied from \"../cinatra/dev/x\"';",
      ].join("\n"),
    );
    expect(reach()).toEqual([]);
  });

  it("an imports entry that maps a name into that directory is a finding, its own or another extension's", async () => {
    await put(
      "package.json",
      JSON.stringify({
        name,
        imports: {
          "#own": "./cinatra/dev/own.mjs",
          "#bootstrap": { default: "@acme/other/cinatra/dev/bootstrap.mjs" },
          "#fine": "third-party/cinatra/dev/x.mjs",
        },
      }),
    );
    expect(reach()).toEqual([
      `${name}::package.json -> ./cinatra/dev/own.mjs`,
      `${name}::package.json -> @acme/other/cinatra/dev/bootstrap.mjs`,
    ]);
  });

  it("cinatra/dev.ts may be imported when the extension has no such directory", async () => {
    await rm(path.join(dir, "cinatra/dev"), { recursive: true });
    await put("cinatra/dev.ts", "export const x = 1;\n");
    await put("src/index.ts", 'import { x } from "../cinatra/dev";\n');
    expect(reach()).toEqual([]);
  });

  it("an import of the directory itself is a finding, with a trailing slash and with a module file beside it", async () => {
    await put("src/index.ts", 'require("../cinatra/dev/");\n');
    expect(reach()).toEqual([`${name}::src/index.ts -> ../cinatra/dev/`]);
    await put("cinatra/dev.js", "module.exports = 1;\n");
    await put("cinatra/dev/index.js", 'require("fs");\n');
    expect(reach()).toEqual([`${name}::src/index.ts -> ../cinatra/dev/`]);
    await put("src/index.ts", 'import "../cinatra/dev.js";\n');
    expect(reach()).toEqual([]);
  });

  describe("a name that a manifest maps is judged by the file it leads to", () => {
    const manifest = (fields) => put("package.json", JSON.stringify({ name, ...fields }));

    it("serverEntry is an exports key first, as the pack builder reads it", async () => {
      const cinatra = { serverEntry: "./cinatra/dev/register" };
      await manifest({ cinatra, exports: { "./cinatra/dev/register": "./src/register.ts" } });
      expect(reach()).toEqual([]);
      await manifest({ cinatra: { serverEntry: "./register" }, exports: { "./register": { import: "./cinatra/dev/r.mjs" } } });
      expect(reach()).toEqual([`${name}::package.json -> ./cinatra/dev/r.mjs`]);
      await manifest({ cinatra, exports: { ".": "./src/index.ts" } });
      expect(reach()).toEqual([`${name}::package.json -> ./cinatra/dev/register`]);
    });

    it("an import of the extension's own package goes through its exports map", async () => {
      await put("src/a.ts", `import "${name}/cinatra/dev/public";\n`);
      await manifest({ exports: { "./cinatra/dev/public": "./src/public.ts" } });
      expect(reach()).toEqual([]);
      await manifest({ exports: { "./cinatra/dev/*": "./src/dev/*.ts" } });
      expect(reach()).toEqual([]);
      await manifest({ exports: { "./*": "./*.mjs" } });
      expect(reach()).toEqual([`${name}::src/a.ts -> ${name}/cinatra/dev/public`]);
      await manifest({ exports: { "./*": "./*.mjs", "./cinatra/dev/*": null } });
      expect(reach()).toEqual([]);
      await manifest({ exports: { ".": "./src/index.ts" } });
      expect(reach()).toEqual([`${name}::src/a.ts -> ${name}/cinatra/dev/public`]);
    });

    it("resolves names to the same paths as Node", async () => {
      const pkg = {
        name,
        type: "module",
        exports: {
          "./a": "./src/a.mjs",
          "./c": { import: "./src/c.mjs" },
          "./*": "./src/*.mjs",
          "./cinatra/*": "./src/cinatra/*.mjs",
          "./cinatra/dev/*": "./src/dev/*/index.mjs",
          "./cinatra/dev/*.json": "./src/json/*.json",
        },
        imports: { "#a": "./src/a.mjs", "#lib/*": "./cinatra/*", "#lib/dev/*": { default: "./src/lib/*" } },
      };
      await manifest(pkg);
      const names = [
        "./x.mjs", "../cinatra/dev/x.mjs", "../cinatra/dev/", "../cinatra/dev/../y.mjs", "./x.mjs?raw",
        ...["a", "c", "other", "cinatra/x", "cinatra/dev/x", "cinatra/dev/x.json"].map((s) => `${name}/${s}`),
        "#a", "#lib/x.mjs", "#lib/dev/x.mjs",
      ];
      await put(
        "src/probe.mjs",
        `console.log(JSON.stringify(${JSON.stringify(names)}.map((n) => import.meta.resolve(n))));\n`,
      );
      const node = spawnSync(process.execPath, [path.join(dir, "src/probe.mjs")], { encoding: "utf8" });
      expect(node.stderr).toBe("");
      const extension = { name, dir, pkg };
      const ours = names.map((n) => resolvedPaths(n, path.join(dir, "src"), extension, [extension]));
      expect(ours).toEqual(JSON.parse(node.stdout).map((url) => [path.resolve(fileURLToPath(url))]));
    });

    it("a # name goes through the imports map", async () => {
      await put("src/a.ts", 'import "#lib/dev/x.mjs";\n');
      await manifest({ imports: { "#lib/*": "./src/*" } });
      expect(reach()).toEqual([]);
      await manifest({ imports: { "#lib/*": "./cinatra/*" } });
      expect(reach()).toEqual([`${name}::src/a.ts -> #lib/dev/x.mjs`]);
    });
  });

  it("a package.json that publishes that directory as code is a finding; the declared compose file is not", async () => {
    await put(
      "package.json",
      JSON.stringify({
        name,
        main: "cinatra/dev/main.mjs",
        exports: { ".": "./src/index.ts", "./tools": { import: "./cinatra/dev/tools.mjs" } },
        cinatra: { serverEntry: "./cinatra/dev/entry.mjs", devServices: "./cinatra/dev/services/compose.yml" },
      }),
    );
    expect(reach()).toEqual([
      `${name}::package.json -> ./cinatra/dev/entry.mjs`,
      `${name}::package.json -> ./cinatra/dev/tools.mjs`,
      `${name}::package.json -> cinatra/dev/main.mjs`,
    ]);
  });

  it("imports inside that directory, imports of other folders, comments and tests are no finding", async () => {
    await put("cinatra/dev/services/a.mjs", 'import "./b.mjs";\n');
    await put("src/index.ts", '// from "../cinatra/dev/a.mjs"\nimport "../cinatra/dev-fixtures.mjs";\nimport "./dev/x";\n');
    await put("src/__tests__/a.test.ts", 'import "../../cinatra/dev/services/a.mjs";\n');
    expect(reach()).toEqual([]);
  });
});

describe("violationsOf / staleAllowlistEntries (self-policing carve-out)", () => {
  it("an allowlisted (extension, file) hit never violates", () => {
    const hits = { "@acme/example-connector": ["src/needs-fs.ts"] };
    const allowlist = new Set(["@acme/example-connector::src/needs-fs.ts"]);
    expect(violationsOf(hits, allowlist)).toEqual([]);
  });

  it("the SAME extension's OTHER file still violates (edge-scoped, not whole-extension)", () => {
    const hits = {
      "@acme/example-connector": ["src/needs-fs.ts", "src/index.ts"],
    };
    const allowlist = new Set(["@acme/example-connector::src/needs-fs.ts"]);
    expect(violationsOf(hits, allowlist)).toEqual(["@acme/example-connector::src/index.ts"]);
  });

  it("a stale allowlist entry (the hit is gone) is flagged, forcing shrink-only carve-outs", () => {
    const hits = {};
    const allowlist = new Set(["@acme/example-connector::src/needs-fs.ts"]);
    expect(staleAllowlistEntries(hits, allowlist)).toEqual([
      "@acme/example-connector::src/needs-fs.ts",
    ]);
  });

  it("the real FS_IMPORT_ALLOWLIST is empty — its one documented residual (openai-skills.ts, cinatra#979) was retired when openai-connector 0.1.9 dropped it (cinatra#1715)", () => {
    expect(FS_IMPORT_ALLOWLIST.size).toBe(0);
  });
});

// NO-NEW-ROT RATCHET (temporary, shrink-only): a hit tolerated by the
// committed BASELINE (migration debt already fixed upstream, pending a
// lock-pin bump) never violates; a hit OUTSIDE both the baseline and the
// permanent allowlist still fails immediately — the acceptance-criterion
// "a seeded fs-logger fails CI" case.
describe("violationsOf with a baseline (temporary migration-debt ratchet)", () => {
  it("a baselined hit never violates", () => {
    const hits = { "@cinatra-ai/gemini-connector": ["src/index.ts"] };
    const baseline = new Set(["@cinatra-ai/gemini-connector::src/index.ts"]);
    expect(violationsOf(hits, new Set(), baseline)).toEqual([]);
  });

  it("a NEW hit outside both the baseline and the allowlist still fails (seeded-logger acceptance case)", () => {
    const hits = {
      "@cinatra-ai/gemini-connector": ["src/index.ts"],
      "@acme/seeded-connector": ["src/index.ts"],
    };
    const baseline = new Set(["@cinatra-ai/gemini-connector::src/index.ts"]);
    expect(violationsOf(hits, new Set(), baseline)).toEqual(["@acme/seeded-connector::src/index.ts"]);
  });

  it("staleBaselineEntries reports (does not fail on) migrated-away debt", () => {
    const hits = {};
    const baseline = new Set(["@cinatra-ai/gemini-connector::src/index.ts"]);
    expect(staleBaselineEntries(hits, baseline)).toEqual(["@cinatra-ai/gemini-connector::src/index.ts"]);
  });

  it("the real committed baseline is empty (every cinatra#981-migrated connector is pinned at its migrated commit) and stays disjoint from the (now-empty) permanent allowlist", async () => {
    const { readFileSync } = await import("node:fs");
    const { fileURLToPath } = await import("node:url");
    const { dirname, join } = await import("node:path");
    const __dirname = dirname(fileURLToPath(import.meta.url));
    const baselinePath = join(__dirname, "..", "extension-fs-import-ban.baseline.json");
    const doc = JSON.parse(readFileSync(baselinePath, "utf8"));
    const keys = new Set();
    for (const [ext, files] of Object.entries(doc.hits ?? {})) {
      for (const f of files) keys.add(`${ext}::${f}`);
    }
    for (const allowlisted of FS_IMPORT_ALLOWLIST) {
      expect(keys.has(allowlisted)).toBe(false);
    }
    // Every connector pin now sits at or after its migration to the host's
    // capture port, so the baseline holds no hit (cinatra#4905).
    expect(keys).toEqual(new Set());
  });
});

describe("a test-runner config is out of scope (the same class as __tests__ and *.test.*)", () => {
  it("recognises the vitest config and workspace file shapes, and nothing else", () => {
    for (const name of [
      "vitest.config.ts",
      "vitest.config.mts",
      "vitest.config.js",
      "vitest.workspace.ts",
    ]) {
      expect(TEST_RUNNER_CONFIG_RE.test(name), name).toBe(true);
    }
    for (const name of ["vitest.setup.ts", "index.ts", "detail.tsx", "server.mjs", "next.config.ts"]) {
      expect(TEST_RUNNER_CONFIG_RE.test(name), name).toBe(false);
    }
  });

  it("does NOT report node:fs in an extension's vitest.config.ts, and STILL reports it in its source", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "fs-ban-cfg-"));
    try {
      const dir = path.join(root, "cinatra-ai", "example-artifact");
      await mkdir(path.join(dir, "src"), { recursive: true });
      await writeFile(
        path.join(dir, "vitest.config.ts"),
        'import { readFileSync } from "node:fs";\nexport default {};\n',
        "utf8",
      );
      const clean = scanExtensionsForFsImports([{ name: "@x/example-artifact", dir }]);
      expect(clean).toEqual({});

      await writeFile(
        path.join(dir, "src", "detail.tsx"),
        'import { readFileSync } from "node:fs";\nexport default function D() { return null; }\n',
        "utf8",
      );
      const dirty = scanExtensionsForFsImports([{ name: "@x/example-artifact", dir }]);
      expect(dirty).toEqual({ "@x/example-artifact": ["src/detail.tsx"] });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

// cinatra#3832: the committed baseline of hits is compared with the copy on the
// base branch, so a pull request cannot add its own hit to the baseline.
describe("extension-fs-import-ban — floor compared with the base", () => {
  const fixtures = [];
  afterEach(() => {
    while (fixtures.length) fixtures.pop().cleanup();
  });
  const floor = (hits) => ({ note: "fixture", hits });
  function repo(baseHits, headHits) {
    const f = makeFloorRepo({ base: { [FLOOR_FILE]: floor(baseHits) }, head: { [FLOOR_FILE]: floor(headHits) } });
    fixtures.push(f);
    return f.root;
  }

  it("a raised floor (a new hit in the baseline) FAILS against the base", () => {
    const root = repo({ "@x/a": ["src/index.ts"] }, { "@x/a": ["src/index.ts"], "@x/b": ["src/log.ts"] });
    const r = checkFloorAgainstBase({ repoRoot: root, env: PULL_REQUEST_RUN });
    expect(r.ok).toBe(false);
    expect(r.growth).toEqual(["@x/b::src/log.ts"]);
  });

  it("a lowered floor (a migrated-away hit removed) PASSES", () => {
    const root = repo({ "@x/a": ["src/index.ts", "src/log.ts"] }, { "@x/a": ["src/index.ts"] });
    expect(checkFloorAgainstBase({ repoRoot: root, env: PULL_REQUEST_RUN })).toMatchObject({ ok: true, status: "held" });
  });

  it("a base that cannot be read on a pull request's run FAILS with its reason", () => {
    const root = repo({}, {});
    const r = checkFloorAgainstBase({ repoRoot: root, env: UNREADABLE_BASE_RUN });
    expect(r.ok).toBe(false);
    expect(r.lines[0]).toMatch(/did not resolve/);
  });

  it("no pull request PASSES with its line", () => {
    const root = repo({}, { "@x/a": ["src/index.ts"] });
    const r = checkFloorAgainstBase({ repoRoot: root, env: NO_PULL_REQUEST_RUN });
    expect(r).toMatchObject({ ok: true, status: "no-base" });
    expect(r.lines[0]).toContain(FLOOR_BASE_VAR);
  });

  it("the gate itself runs the guard: an unreadable base fails it with the reason", () => {
    const res = spawnSync(process.execPath, [path.join(import.meta.dirname, "..", "extension-fs-import-ban.mjs")], {
      cwd: path.join(import.meta.dirname, "..", "..", ".."),
      encoding: "utf8",
      env: { ...envWithoutBase(process.env), ...UNREADABLE_BASE_RUN },
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/cannot be compared with the base: the base "origin\/no-such-base-3832" did not resolve/);
  });
});
