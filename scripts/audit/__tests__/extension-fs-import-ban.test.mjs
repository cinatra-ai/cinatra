import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  isBannedFsSpecifier,
  scanFsImportsInText,
  scanExtensionsForFsImports,
  findDevFilesInBundles,
  SHARED_BUNDLE_OPTIONS,
  violationsOf,
  staleAllowlistEntries,
  staleBaselineEntries,
  FS_IMPORT_ALLOWLIST,
  TEST_RUNNER_CONFIG_RE,
  FLOOR_BASE_VAR,
  FLOOR_FILE,
  checkFloorAgainstBase,
} from "../extension-fs-import-ban.mjs";
import { buildServerEntryPack, HOST_PROVIDED_PEERS } from "../../extensions/build-server-entry.mjs";
import { readFileSync } from "node:fs";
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
// the bundler takes none of them into the code the host loads.
describe("the cinatra/dev/ folder of an extension (fixture tree)", () => {
  const name = "@acme/demo-connector";
  const SCRIPT = 'import { mkdirSync } from "node:fs";\nexport const run = () => mkdirSync("x");\n';
  let root;
  let dir;
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "fs-ban-dev-folder-"));
    dir = path.join(root, "demo-connector");
    await manifest({ cinatra: { serverEntry: "./register" }, exports: { "./register": "./src/register.ts" } });
    await put("cinatra/dev/bootstrap.mjs", SCRIPT);
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });
  async function put(file, text) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), text, "utf8");
  }
  const manifest = (fields) => put("package.json", JSON.stringify({ name, ...fields }));
  const bundled = () => findDevFilesInBundles([{ name, dir }]);
  const FOUND = [`${name} takes in cinatra/dev/bootstrap.mjs`];

  it("a script there may use node:fs; the same script anywhere else still fails", async () => {
    await put("src/register.ts", "export const register = () => {};\n");
    expect(scanExtensionsForFsImports([{ name, dir }])).toEqual({});
    expect(await bundled()).toEqual([]);
    const elsewhere = ["cinatra/bootstrap.mjs", "cinatra/dev-tools/a.mjs", "dev/a.mjs", "src/cinatra/dev/a.mjs"];
    for (const file of elsewhere) await put(file, SCRIPT);
    expect(scanExtensionsForFsImports([{ name, dir }])).toEqual({ [name]: elsewhere });
  });

  it.each([
    ["an import", 'import "../cinatra/dev/bootstrap.mjs";'],
    ["a re-export in a module the entry imports", 'import "./log";'],
    ["a dynamic import with a type assertion", 'await import("../cinatra/dev/bootstrap.mjs" as const);'],
    ["a folder whose package.json points there", 'require("./helpers");'],
    ["a name computed inside that folder", 'await import("../cinatra/dev/" + process.argv[2]);'],
  ])("the server entry may not take in a file of it: %s", async (_, code) => {
    await put("src/register.ts", `${code}\n`);
    await put("src/log.ts", 'export { run } from "../cinatra/dev/bootstrap.mjs";\n');
    await put("src/helpers/package.json", JSON.stringify({ main: "../../cinatra/dev/bootstrap.mjs" }));
    expect(await bundled()).toEqual(FOUND);
  });

  it.each([
    ["a local function named require", '{ const require = (s: string) => s.length; require("../cinatra/dev/bootstrap.mjs"); }'],
    ["a string that is only data", 'Buffer.from("../cinatra/dev/bootstrap.mjs");'],
    ["a type-only import", 'import type { run } from "../cinatra/dev/bootstrap.mjs";\nexport type R = typeof run;'],
    ["packages, host peers, an image and a stylesheet", 'import "react";\nimport "third-party/cinatra/dev/x";\nimport logo from "./logo.svg";\nimport "./a.css";\nconsole.log(logo);'],
    ["JSX in a .js file", 'import "./view.js";'],
  ])("%s is no finding", async (_, code) => {
    await put("src/register.ts", `${code}\n`);
    await put("src/logo.svg", "<svg/>");
    await put("src/a.css", "a { color: red }");
    await put("src/view.js", "export const View = () => <p />;\n");
    expect(await bundled()).toEqual([]);
  });

  it("without a declared server entry, exports and main are read; without any code entry, nothing is", async () => {
    await put("src/index.ts", 'import "../cinatra/dev/bootstrap.mjs";\n');
    await manifest({ main: "src/index.ts" });
    expect(await bundled()).toEqual(FOUND);
    await manifest({ exports: { "./tools": { node: { import: { default: "./cinatra/dev/bootstrap.mjs" } } } } });
    expect(await bundled()).toEqual(FOUND);
    await manifest({ cinatra: { devServices: "./cinatra/dev/compose.yml" } });
    expect(await bundled()).toEqual([]);
  });

  it.each([
    ["one entry in two formats", { exports: { ".": { import: "./dist/index.mjs", require: "./dist/index.cjs" } } }],
    ["equal file names in two folders", { exports: { "./a": "./a/index.mjs", "./b": "./b/index.mjs" } }],
    ["one file named twice", { main: "a/index.mjs", exports: { ".": "./a/index.mjs", "./x": "./a/../a/index.mjs" } }],
    ["files that are no code", { exports: { "./d": "./data.json", "./n": "./addon.node", "./w": "./m.wasm", "./s": "./a.css" } }],
    ["build outputs the checkout does not have", { main: "build/index.js", exports: { ".": "./build/index.mjs" } }],
    ["conditions several levels deep", { exports: { ".": { node: { import: { default: "./a/index.mjs" } }, default: null } } }],
    ["a declaration file under types", { exports: { ".": { types: "./src/t.d.ts" }, "./m": { types: "./src/t.d.mts" } } }],
    ["a folder and a pattern", { main: "./a", exports: { "./*": "./src/*.ts" } }],
    ["names from the imports map", { main: "src/mapped.ts", imports: { "#own": "./a/index.mjs", "#dep": "third-party" } }],
  ])("a manifest the host accepts does not fail the bundle: %s", async (_, fields) => {
    await put("dist/index.mjs", "export const format = 'esm';\n");
    await put("dist/index.cjs", "exports.format = 'cjs';\n");
    await put("a/index.mjs", "export const a = 1;\n");
    await put("b/index.mjs", "export const b = 1;\n");
    await put("data.json", "{}");
    for (const file of ["addon.node", "m.wasm", "a.css"]) await put(file, "\u0000 no code");
    // Read as an entry, a declaration file would report this re-export.
    for (const file of ["src/t.d.ts", "src/t.d.mts"]) await put(file, 'export * from "../cinatra/dev/bootstrap.mjs";\n');
    await put("src/mapped.ts", 'import { a } from "#own";\nimport dep from "#dep";\nconsole.log(a, dep);\n');
    await manifest(fields);
    expect(await bundled()).toEqual([]);
  });

  it("the server entry is an exports key first, as the pack builder reads it", async () => {
    await put("src/register.ts", "export const register = () => {};\n");
    await manifest({
      cinatra: { serverEntry: "./cinatra/dev/bootstrap.mjs" },
      exports: { "./cinatra/dev/bootstrap.mjs": "./src/register.ts" },
    });
    expect(await bundled()).toEqual([]);
  });

  it("a bundle that fails is a finding with the extension's name and the bundler's first error", async () => {
    await put("src/register.ts", 'import "./missing";\n');
    expect(await bundled()).toEqual([`${name} does not bundle: src/register.ts:1: Could not resolve "./missing"`]);
  });

  // Each path goes through the real pack builder and through the gate.
  const viaExports = (target) => ["./register", { "./register": target }];
  it.each([
    ["the exact file", true, "./src/register.ts"],
    ["the exact file without ./", true, "src/register.ts"],
    ["an exports key", true, ...viaExports("./src/register.ts")],
    ["an exports key with one level of conditions", true, ...viaExports({ types: "./x.d.ts", import: "./src/register.ts" })],
    ["a built file", true, "./built.mjs"],
    ["a link to a file of the package", true, "./src/link.ts"],
    ["a link to a file outside the package", true, "./src/outside.ts"],
    ["an empty string, which declares no entry", true, ""],
    ["a value that is no string, which declares no entry", true, 7],
    ["a name without its file extension", false, "./src/register"],
    ["a name without its file extension, through exports", false, ...viaExports("./src/register")],
    ["a .js name for a .ts file", false, "./src/register.js"],
    ["a file that is not there", false, "./src/none.ts"],
    ["a link to nothing", false, "./src/broken.ts"],
    ["a folder with an index file", false, "./src"],
    ["a folder whose name looks like a code file", false, "./folder.ts"],
    ["a slash at the end", false, "./src/register.ts/"],
    ["a file without any extension", false, "./plain"],
    ["a .jsx file", false, "./src/view.jsx"],
    ["a .json file", false, "./data.json"],
    ["a path out of the package and back", false, "./src/../src/register.ts"],
    ["a path out of the package", false, "../other.ts"],
    ["an absolute path", false, "/src/register.ts"],
    ["two slashes after the dot", false, ".//src/register.ts"],
    ["an exports target without ./", false, ...viaExports("src/register.ts")],
    ["an exports target in a list", false, ...viaExports(["./src/register.ts"])],
    ["an exports target two conditions deep", false, ...viaExports({ node: { import: "./src/register.ts" } })],
    ["an exports target that is null", false, ...viaExports(null)],
  ])("the gate takes a server entry path exactly when the pack builder does: %s", async (_, taken, serverEntry, exports) => {
    const code = "export const register = () => {};\n";
    for (const file of ["src/register.ts", "src/index.ts", "src/view.jsx", "built.mjs", "plain", "../other.ts"]) await put(file, code);
    await put("folder.ts/index.ts", code);
    await put("data.json", "{}");
    await symlink("register.ts", path.join(dir, "src", "link.ts"));
    await symlink("../../other.ts", path.join(dir, "src", "outside.ts"));
    await symlink("nowhere.ts", path.join(dir, "src", "broken.ts"));
    await manifest({ cinatra: { serverEntry }, exports });

    const built = buildServerEntryPack({ packageDir: dir, outDir: path.join(root, "pack") });
    if (taken) await expect(built).resolves.toBeDefined();
    else await expect(built).rejects.toThrow(`cinatra.serverEntry "${serverEntry}"`);
    const refused = [expect.stringContaining(`${name} does not bundle: the pack builder refuses cinatra.serverEntry "${serverEntry}"`)];
    expect(await bundled()).toEqual(taken ? [] : refused);
  });

  it("the bundle shares its options with the pack builder", () => {
    expect(SHARED_BUNDLE_OPTIONS).toBeDefined();
    const builder = readFileSync(
      path.join(import.meta.dirname, "..", "..", "extensions", "build-server-entry.mjs"),
      "utf8",
    );
    const call = builder.slice(builder.indexOf("const result = await esbuild.build({"));
    const option = (key) => /^ *[a-z]+: (.*),$/i.exec(call.split("\n").find((l) => l.startsWith(`    ${key}:`)))[1];
    for (const key of ["bundle", "format", "platform", "target", "conditions"]) {
      expect(JSON.parse(option(key)), key).toEqual(SHARED_BUNDLE_OPTIONS[key]);
    }
    expect(option("external")).toBe("externals");
    expect(builder).toContain("const externals = [...HOST_PROVIDED_PEERS];");
    expect(SHARED_BUNDLE_OPTIONS.external).toEqual([...HOST_PROVIDED_PEERS]);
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
