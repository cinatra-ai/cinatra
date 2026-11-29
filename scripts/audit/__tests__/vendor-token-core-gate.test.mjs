// vendor-token-core-gate tests (cinatra#973 — epic cinatra-ai/cinatra#978).
//
// Exercises the token matcher (exact short tokens, substring long tokens,
// camelCase evasion), the import-specifier extraction, the sanctioned-surface
// exclusions, the shrink-only baseline diff, and the live-tree invariants
// (gate green on main; the epic's named defect is ENUMERATED in the floor,
// never exempted; the nango mechanism model is NOT counted).

import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { afterAll, describe, expect, it } from "vitest";
import * as gate from "../vendor-token-core-gate.mjs";
import {
  vendorWords,
  admittedGrowth,
  isExemptFile,
  isSanctionedSpecifier,
  subTokens,
  segmentMatchesToken,
  tokenHits,
  extractImportSpecifiers,
  scanVendorTokens,
  diffGrown,
  diffShrunk,
} from "../vendor-token-core-gate.mjs";

const BASELINE = JSON.parse(
  readFileSync(join(import.meta.dirname, "..", "vendor-token-core-gate.baseline.json"), "utf8"),
).occurrences;

describe("live tree vs committed baseline (the gate is green on main)", () => {
  const current = scanVendorTokens();

  it("no current occurrence exceeds the baseline", () => {
    expect(diffGrown(BASELINE, current)).toEqual([]);
  });

  it("no baseline entry is stale (the committed floor is exact, no headroom)", () => {
    expect(diffShrunk(BASELINE, current)).toEqual([]);
  });

  it("the baseline is a NON-EMPTY residual floor (enumerated, not allowlisted away)", () => {
    expect(Object.keys(BASELINE).length).toBeGreaterThan(0);
  });

  it("the epic #978 named defect (register-host-connector-services.ts) is ENUMERATED in the floor", () => {
    const keys = Object.keys(BASELINE).filter((k) =>
      k.startsWith("src/lib/register-host-connector-services.ts :: import :: "),
    );
    expect(keys.length).toBeGreaterThan(0);
  });

  it("the nango-system mechanism model is NOT counted (nango is not a vendor token)", () => {
    expect(vendorWords()).not.toContain("nango");
    expect(Object.keys(current).some((k) => k.startsWith("src/app/api/nango/"))).toBe(false);
  });
});

describe("segmentMatchesToken — exact short tokens, substring long tokens, camelCase", () => {
  it("short token `wp` matches only as an exact sub-token", () => {
    expect(segmentMatchesToken("wp-drupal-contract.ts", "wp")).toBe(true);
    expect(segmentMatchesToken("swap-helper.ts", "wp")).toBe(false);
    expect(segmentMatchesToken("wpapi.ts", "wp")).toBe(false); // squashed short token is out of scope
  });

  it("long tokens match as a segment substring (squashed evasion is caught)", () => {
    expect(segmentMatchesToken("wordpress-api.ts", "wordpress")).toBe(true);
    expect(segmentMatchesToken("wordpressapi.ts", "wordpress")).toBe(true);
  });

  it("camelCase boundaries are split (`wordpressApi` / `importSkillFromGithub`)", () => {
    expect(subTokens("wordpressApi")).toEqual(["wordpress", "api"]);
    expect(segmentMatchesToken("importSkillFromGithubForm.tsx", "github")).toBe(true);
  });

  it("a non-vendor segment does not match", () => {
    expect(segmentMatchesToken("connector-readiness.server.ts", "wordpress")).toBe(false);
  });
});

// The fixture's vendor words. The real gate reads them from the pinned packs'
// declarations and the bridge (lib/border-words.mjs, border-words.test.mjs).
const FIXTURE_WORDS = ["wordpress", "wp", "drupal", "youtube"];

describe("tokenHits — path/route segments and specifiers", () => {
  it("a Next.js route dir segment is a hit for the file under it", () => {
    const hits = tokenHits("src/app/api/webhooks/wordpress/route.ts", FIXTURE_WORDS);
    expect(hits.get("wordpress")).toBe(1);
  });

  it("multiple tokens in one path are counted per token", () => {
    const hits = tokenHits("src/lib/wp-drupal-contract.ts", FIXTURE_WORDS);
    expect(hits.get("wp")).toBe(1);
    expect(hits.get("drupal")).toBe(1);
  });

  it("a clean path yields no hits", () => {
    expect(tokenHits("src/lib/connector-readiness.server.ts", FIXTURE_WORDS).size).toBe(0);
  });
});

describe("extractImportSpecifiers — static, side-effect, dynamic, require", () => {
  it("extracts every specifier form", () => {
    const src = [
      `import { a } from "@/lib/wordpress-api";`,
      `import "./drupal-side-effect";`,
      `export { b } from "../linkedin-api";`,
      `const c = await import("@/lib/youtube-api");`,
      `const d = require("@/lib/github-api");`,
    ].join("\n");
    expect(extractImportSpecifiers(src)).toEqual([
      "@/lib/wordpress-api",
      "./drupal-side-effect",
      "../linkedin-api",
      "@/lib/youtube-api",
      "@/lib/github-api",
    ]);
  });
});

describe("sanctioned surfaces — exclusions are exact and enumerated", () => {
  it("tests, mocks, and docs are exempt", () => {
    expect(isExemptFile("src/lib/__tests__/wordpress-api.test.ts")).toBe(true);
    expect(isExemptFile("src/lib/wordpress.spec.ts")).toBe(true);
    expect(isExemptFile("packages/google-oauth-connection/README.md")).toBe(true);
  });

  it("sdk-extensions type contracts and the connectors-catalog identity surface are exempt", () => {
    expect(isExemptFile("packages/sdk-extensions/src/google-oauth-connection-contract.ts")).toBe(true);
    expect(isExemptFile("packages/connectors-catalog/src/descriptors.mjs")).toBe(true);
    expect(isExemptFile("packages/agents/src/reserved-workspace-slugs.ts")).toBe(true);
  });

  it("the generator-emitted manifest files are exempt (explicit list, not a dir prefix)", () => {
    expect(isExemptFile("src/lib/generated/extensions.server.ts")).toBe(true);
    // A hand-added file under src/lib/generated/ is NOT exempt.
    expect(isExemptFile("src/lib/generated/wordpress-smuggle.ts")).toBe(false);
  });

  it("ordinary core source is not exempt", () => {
    expect(isExemptFile("src/lib/wordpress-api.ts")).toBe(false);
    expect(isExemptFile("packages/skills/src/github.ts")).toBe(false);
  });

  it("sanctioned specifiers: framework font loader, LLM SDK, brand icons — and nothing vendor-shaped", () => {
    expect(isSanctionedSpecifier("next/font/google")).toBe(true);
    expect(isSanctionedSpecifier("@google/genai")).toBe(true);
    expect(isSanctionedSpecifier("@icons-pack/react-simple-icons/icons/SiWordpress.mjs")).toBe(true);
    expect(isSanctionedSpecifier("@/lib/wordpress-api")).toBe(false);
    expect(isSanctionedSpecifier("@google/genai-extras")).toBe(false); // exact match only
  });
});

describe("scanVendorTokens — fixture tree", () => {
  const root = mkdtempSync(join(tmpdir(), "vendor-token-gate-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  mkdirSync(join(root, "src/lib"), { recursive: true });
  writeFileSync(join(root, "src/lib/wordpress-api.ts"), "export const wp = 1;\n");
  writeFileSync(
    join(root, "src/lib/generic.ts"),
    [
      `import { wp } from "./wordpress-api";`,
      `// import { dead } from "./drupal-api"; (commented out — must NOT count)`,
      `import Font from "next/font/google";`,
      `export const ok = wp;`,
    ].join("\n") + "\n",
  );
  const files = ["src/lib/wordpress-api.ts", "src/lib/generic.ts"];
  const occ = scanVendorTokens(root, files, FIXTURE_WORDS);

  it("counts the vendor filename and the generic->vendor import edge", () => {
    expect(occ["src/lib/wordpress-api.ts :: path :: wordpress"]).toBe(1);
    expect(occ["src/lib/generic.ts :: import :: ./wordpress-api"]).toBe(1);
  });

  it("does not count commented-out imports or sanctioned specifiers", () => {
    expect(Object.keys(occ).some((k) => k.includes("drupal"))).toBe(false);
    expect(Object.keys(occ).some((k) => k.includes("next/font/google"))).toBe(false);
  });

  it("a worktree-deleted file is not counted (scan reflects the worktree, not the index)", () => {
    const occ2 = scanVendorTokens(root, [...files, "src/lib/youtube-api.ts"], FIXTURE_WORDS);
    expect(Object.keys(occ2).some((k) => k.startsWith("src/lib/youtube-api.ts"))).toBe(false);
  });
});

describe("diffGrown / diffShrunk — the shrink-only ratchet arithmetic", () => {
  it("a new key and a grown count are both NEW", () => {
    const baseline = { "a.ts :: path :: wordpress": 1 };
    const current = { "a.ts :: path :: wordpress": 2, "b.ts :: path :: drupal": 1 };
    expect(diffGrown(baseline, current)).toEqual([
      "a.ts :: path :: wordpress (1 -> 2)",
      "b.ts :: path :: drupal (0 -> 1)",
    ]);
  });

  it("a removed occurrence is STALE (the floor must ratchet down)", () => {
    const baseline = { "a.ts :: path :: wordpress": 1 };
    expect(diffShrunk(baseline, {})).toEqual(["a.ts :: path :: wordpress (1 -> 0)"]);
  });

  it("identical floors diff to empty in both directions", () => {
    const b = { "a.ts :: path :: wordpress": 1 };
    expect(diffGrown(b, { ...b })).toEqual([]);
    expect(diffShrunk(b, { ...b })).toEqual([]);
  });
});

describe("admittedGrowth — the word-born admission (cinatra#4848)", () => {
  it("a NEW key whose file is byte-identical at the base is admitted; a changed file is not", () => {
    const base = { "a.ts :: path :: wordpress": 1 };
    const committed = { ...base, "b.ts :: path :: acme": 1 };
    expect(admittedGrowth(base, committed, { isUnchangedAtBase: (f) => f === "b.ts" })).toEqual([]);
    expect(admittedGrowth(base, committed, { isUnchangedAtBase: () => false })).toEqual(["b.ts :: path :: acme (0 -> 1)"]);
  });

  it("a key already on the floor never grows this way", () => {
    const base = { "a.ts :: path :: wordpress": 1 };
    expect(admittedGrowth(base, { "a.ts :: path :: wordpress": 2 }, { isUnchangedAtBase: () => true })).toEqual([
      "a.ts :: path :: wordpress (1 -> 2)",
    ]);
  });
});

// ---------------------------------------------------------------------------
// The SDK's exported names (cinatra#4875, class `sdk-name-with-extension-word`).
// The gate is read through its namespace so this file loads on a base without
// the class and fails there by assertion. Fixtures use the `@example-org` scope
// and made-up words (`zorb` vendor, `quill` domain).
// ---------------------------------------------------------------------------

const REPO_ROOT_4875 = join(import.meta.dirname, "..", "..", "..");
const SDK_RULE_FILES = ["packages/sdk-extensions/src/border-words.ts", "packages/sdk-extensions/src/host-context.ts"];
const FIXTURE_SDK = "packages/sdk-a";
const REASON = "A fixture name recorded with a reason for the test of this class.";

/** A function of the gate by name; fails by assertion when the gate lacks it. */
function gateFn(name) {
  expect(typeof gate[name], `vendor-token-core-gate exports ${name}`).toBe("function");
  return gate[name];
}

const sdkRoots = [];
afterAll(() => {
  for (const r of sdkRoots) rmSync(r, { recursive: true, force: true });
});

/** The fixture tree's own small tsconfig: the scanner reads module resolution and `paths` from it. */
const FIXTURE_TSCONFIG = {
  compilerOptions: { module: "esnext", moduleResolution: "bundler", allowJs: true, paths: { "@/*": ["./src/*"] } },
};

/**
 * A fixture repository: the SDK rule sources, a bridge, one pinned pack that
 * declares `borderWords`, one SDK package at packages/sdk-a with `exports` and
 * `files`, files at the repository root (`rootFiles`), a root tsconfig.json,
 * and the gate's baseline with `sdkNames`.
 */
function makeSdkTree({ exportsMap, files, rootFiles = {}, sdkNames = {}, borderWords = { vendor: ["zorb"], domain: ["quill"] }, baseline }) {
  const root = mkdtempSync(join(tmpdir(), "vendor-sdk-names-"));
  sdkRoots.push(root);
  const all = {
    "package.json": JSON.stringify({ name: "example-app", cinatra: { devExtensions: { "@example-org/zorb-pack": "0.0.0" } } }),
    "scripts/audit/border-words-bridge.json": JSON.stringify({ note: "fixture", vendor: [], domain: [], packages: [] }),
    "extensions/example-org/zorb-pack/package.json": JSON.stringify({
      name: "@example-org/zorb-pack",
      cinatra: { kind: "connector", borderWords },
    }),
    [`${FIXTURE_SDK}/package.json`]: JSON.stringify({ name: "@example-org/sdk-a", exports: exportsMap }),
    "scripts/audit/vendor-token-core-gate.baseline.json": JSON.stringify(baseline ?? { occurrences: {}, sdkNames }),
    "tsconfig.json": JSON.stringify(FIXTURE_TSCONFIG),
    ...rootFiles,
  };
  for (const [rel, text] of Object.entries(files)) all[`${FIXTURE_SDK}/${rel}`] = text;
  for (const rel of SDK_RULE_FILES) all[rel] = readFileSync(join(REPO_ROOT_4875, rel), "utf8");
  for (const [rel, text] of Object.entries(all)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

const git = (root, ...args) =>
  execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=fixture", "-c", "user.email=fixture@example.org", ...args], { cwd: root, encoding: "utf8" });

describe("sdk-name-with-extension-word — splitting a name and matching a word (cinatra#4875)", () => {
  const words = ["zorb", "quill", "zorbnet", "a2b"];

  it("camelCase, PascalCase, CONSTANT_CASE, kebab-case and acronym runs are split into words", () => {
    const tokens = gateFn("nameTokens");
    expect(tokens("sendZorb")).toEqual(["send", "zorb"]);
    expect(tokens("ZorbSender")).toEqual(["zorb", "sender"]);
    expect(tokens("ZORB_KIND")).toEqual(["zorb", "kind"]);
    expect(tokens("zorb-kind")).toEqual(["zorb", "kind"]);
    expect(tokens("QUILLConnector")).toEqual(["quill", "connector"]);
    expect(tokens("a2bClient")).toEqual(["a", "2", "b", "client"]);
  });

  it("a word matches a whole word, case-insensitively, or a run of words written together", () => {
    const hits = gateFn("nameWordHits");
    expect(hits("sendZorb", words)).toEqual(["zorb"]);
    expect(hits("ZorbSender", words)).toEqual(["zorb"]);
    expect(hits("ZORB_KIND", words)).toEqual(["zorb"]);
    expect(hits("zorb-kind", words)).toEqual(["zorb"]);
    expect(hits("zorbX", words)).toEqual(["zorb"]);
    expect(hits("HostZorbNetService", words)).toEqual(["zorb", "zorbnet"]);
    expect(hits("a2bClient", words)).toEqual(["a2b"]);
  });

  it("a word inside a longer word is not found (whole words only)", () => {
    const hits = gateFn("nameWordHits");
    expect(hits("ZorbaDance", words)).toEqual([]);
    expect(hits("unzorbed", words)).toEqual([]);
    expect(hits("Quilling", words)).toEqual([]);
  });
});

describe("sdk-name-with-extension-word — what a pack can import is read (cinatra#4875)", () => {
  it("a new pack word and an SDK export named with it in a neutral module fail the gate without an edit to the gate code", () => {
    const check = gateFn("checkSdkNames");
    const root = makeSdkTree({
      exportsMap: { ".": "./src/index.ts" },
      files: {
        "src/index.ts": `export * from "./shapes";\n`,
        "src/shapes.ts": `export interface ZorbWidget { id: string }\nexport const neutral = 1;\n`,
      },
    });
    const result = check(root, { env: {}, packages: [FIXTURE_SDK] });
    expect(result.ok).toBe(false);
    expect(result.lines.join("\n")).toContain("sdk-name-with-extension-word");
    expect(result.lines.join("\n")).toContain("@example-org/sdk-a :: ZorbWidget (zorb)");
  });

  it("a recorded name with a reason passes; a recorded name no longer found is stale; an entry without a reason fails", () => {
    const check = gateFn("checkSdkNames");
    const files = { "src/index.ts": `export interface ZorbWidget { id: string }\n` };
    const ok = makeSdkTree({ exportsMap: { ".": "./src/index.ts" }, files, sdkNames: { "@example-org/sdk-a :: ZorbWidget :: zorb": REASON } });
    expect(check(ok, { env: {}, packages: [FIXTURE_SDK] }).ok).toBe(true);

    const stale = makeSdkTree({
      exportsMap: { ".": "./src/index.ts" },
      files,
      sdkNames: { "@example-org/sdk-a :: ZorbWidget :: zorb": REASON, "@example-org/sdk-a :: QuillGone :: quill": REASON },
    });
    const s = check(stale, { env: {}, packages: [FIXTURE_SDK] });
    expect(s.ok).toBe(false);
    expect(s.lines.join("\n")).toContain("- @example-org/sdk-a :: QuillGone");

    const bare = makeSdkTree({ exportsMap: { ".": "./src/index.ts" }, files, sdkNames: { "@example-org/sdk-a :: ZorbWidget :: zorb": "ok" } });
    const b = check(bare, { env: {}, packages: [FIXTURE_SDK] });
    expect(b.ok).toBe(false);
    expect(b.lines.join("\n")).toContain("without a reason");
  });

  it("every top-level form of export a pack can import is read; members of an exported namespace, type, class, enum or const object are not", () => {
    const scan = gateFn("scanSdkExportNames");
    const root = makeSdkTree({
      exportsMap: { ".": "./src/index.ts", "./extra": { types: "./src/extra.d.ts", default: "./src/extra.js" } },
      files: {
        "src/index.ts": [
          `export * from "./star";`,
          `export * as zorbSpace from "./ns-target";`,
          `export { plain as QuillRenamed } from "./plain";`,
          `export type { ZorbOnlyType } from "./types";`,
          `export { default } from "./default-fn";`,
          `export namespace Holder { export const zorbInside = 1; }`,
          `export enum Kinds { ZorbMember = 1 }`,
          `export const table = { zorbKey: 1 };`,
          `export class Service { zorbMethod() {} }`,
          `export class Merged { static zorbMember = 1; }`,
          `export namespace Merged { export const quillMerged = 1; }`,
          `export enum MergedKinds { ZorbValue = 1 }`,
          `export namespace MergedKinds { export const quillExtraKind = 1; }`,
          `export interface Port { sendZorb(): void }`,
          `export function quillOverload(a: string): void;`,
          `export function quillOverload(a: number): void;`,
          `export function quillOverload(a: unknown): void {}`,
          `const literal = 1;`,
          `export { literal as "zorb-kind" };`,
        ].join("\n"),
        "src/star.ts": `export const ZORB_KIND = "k";\n`,
        "src/ns-target.ts": `export const neutralInside = 1;\nexport const QuillInside = 2;\n`,
        "src/plain.ts": `export const plain = 1;\n`,
        "src/types.ts": `export type ZorbOnlyType = string;\n`,
        "src/default-fn.ts": `export default function sendZorb() {}\n`,
        "src/extra.d.ts": `export declare const quillExtra: number;\n`,
        "src/extra.js": `export const quillExtra = 1;\n`,
      },
    });
    const found = scan(root, ["zorb", "quill"], { packages: [FIXTURE_SDK] });
    expect(Object.keys(found).sort()).toEqual(
      [
        "@example-org/sdk-a :: ZORB_KIND",
        "@example-org/sdk-a :: zorbSpace",
        "@example-org/sdk-a :: QuillRenamed",
        "@example-org/sdk-a :: ZorbOnlyType",
        "@example-org/sdk-a :: quillOverload",
        "@example-org/sdk-a :: zorb-kind",
        "@example-org/sdk-a/extra :: quillExtra",
      ].sort(),
    );
  });

  it("form (B): the names come from the types declaration file; a name only the default JavaScript file exports is not read (a stated limit)", () => {
    const scan = gateFn("scanSdkExportNames");
    const root = makeSdkTree({
      exportsMap: { ".": { types: "./src/index.d.mts", default: "./src/index.mjs" } },
      files: {
        "src/index.d.mts": `export declare const ZorbTyped: number;\n`,
        "src/index.mjs": `export const ZorbTyped = 1;\nexport const QuillRuntimeOnly = 2;\n`,
      },
    });
    expect(Object.keys(scan(root, ["zorb", "quill"], { packages: [FIXTURE_SDK] }))).toEqual(["@example-org/sdk-a :: ZorbTyped"]);
  });

  it("an ambient external module declared in a types target is read: its exported names are found under the module's name", () => {
    const scan = gateFn("scanSdkExportNames");
    const root = makeSdkTree({
      exportsMap: { ".": { types: "./src/ambient.d.ts", default: "./src/index.js" } },
      files: {
        "src/ambient.d.ts": [
          `declare module "@example-org/sdk-a/x" {`,
          `  export interface ZorbShape {}`,
          `  export const neutralAmbient: number;`,
          `}`,
        ].join("\n"),
        "src/index.js": `export const neutral = 1;\n`,
      },
    });
    expect(Object.keys(scan(root, ["zorb", "quill"], { packages: [FIXTURE_SDK] }))).toEqual(["@example-org/sdk-a/x :: ZorbShape"]);
  });

  it("a re-export through a path alias of the repository's tsconfig resolves: a neutral one passes, a word-carrying one is found", () => {
    const scan = gateFn("scanSdkExportNames");
    const root = makeSdkTree({
      exportsMap: { ".": "./src/index.ts" },
      files: { "src/index.ts": `export * from "@/components/neutral-panel";\nexport { QuillPanel } from "@/components/quill-panel";\n` },
      rootFiles: {
        "src/components/neutral-panel.ts": `export const NeutralPanel = 1;\n`,
        "src/components/quill-panel.ts": `export const QuillPanel = 1;\n`,
      },
    });
    let found = {};
    expect(() => {
      found = scan(root, ["zorb", "quill"], { packages: [FIXTURE_SDK] });
    }).not.toThrow();
    expect(Object.keys(found)).toEqual(["@example-org/sdk-a :: QuillPanel"]);
  });

  it("both entry forms of the real SDK packages are read: every entry resolves to one existing file", () => {
    const entryPoints = gateFn("sdkEntryPoints");
    for (const dir of ["packages/sdk-extensions", "packages/sdk-ui"]) {
      const entries = entryPoints(REPO_ROOT_4875, dir);
      expect(entries.length).toBeGreaterThan(0);
      for (const e of entries) expect(typeof e.file, `${e.specifier} has one entry file`).toBe("string");
    }
  });

  it("a .tsx string target is form (A); a types-then-default object with a .d.ts types file is form (B)", () => {
    const scan = gateFn("scanSdkExportNames");
    const root = makeSdkTree({
      exportsMap: { ".": "./src/panel.tsx", "./d": { types: "./src/d.d.ts", default: "./src/d.js" } },
      files: {
        "src/panel.tsx": `export const ZorbPanel = 1;\n`,
        "src/d.d.ts": `export declare const QuillDecl: number;\n`,
        "src/d.js": `export const QuillDecl = 1;\n`,
      },
    });
    expect(Object.keys(scan(root, ["zorb", "quill"], { packages: [FIXTURE_SDK] })).sort()).toEqual([
      "@example-org/sdk-a :: ZorbPanel",
      "@example-org/sdk-a/d :: QuillDecl",
    ]);
  });
});

describe("sdk-name-with-extension-word — an export form the rule does not read fails as a scanner error (cinatra#4875)", () => {
  const index = { "src/index.ts": `export const ZorbIndex = 1;\n` };
  const decl = { "src/x.d.mts": `export declare const ZorbX: number;\n`, "src/x.mjs": `export const ZorbX = 1;\n` };
  const cases = [
    ["a root conditions object", { types: "./src/x.d.mts", default: "./src/x.mjs" }, decl, "."],
    ["a root string target", "./src/index.ts", index, "."],
    ["a root mixing conditions and subpaths", { types: "./src/x.d.mts", "./extra": "./src/index.ts" }, { ...decl, ...index }, "."],
    ["another condition name", { ".": "./src/index.ts", "./x": { import: "./src/x.mjs" } }, { ...decl, ...index }, "./x"],
    ["an extra condition beside types and default", { "./x": { types: "./src/x.d.mts", node: "./src/x.mjs", default: "./src/x.mjs" } }, decl, "./x"],
    ["types and default in the other order", { "./x": { default: "./src/x.mjs", types: "./src/x.d.mts" } }, decl, "./x"],
    ["a nested conditions object", { "./x": { types: "./src/x.d.mts", default: { import: "./src/x.mjs" } } }, decl, "./x"],
    ["a types target that is no declaration file", { "./x": { types: "./src/index.ts", default: "./src/x.mjs" } }, { ...decl, ...index }, "./x"],
    ["a missing types file", { "./x": { types: "./src/gone.d.mts", default: "./src/x.mjs" } }, decl, "./x"],
    ["a missing default file", { "./x": { types: "./src/x.d.mts", default: "./src/gone.mjs" } }, decl, "./x"],
    ["a fallback array", { ".": ["./src/missing.ts", "./src/index.ts"] }, index, "."],
    ["a null target", { ".": "./src/index.ts", "./hidden": null }, index, "./hidden"],
    ["a subpath pattern", { ".": "./src/index.ts", "./*": "./src/*.ts" }, index, "./*"],
    ["a folder subpath", { ".": "./src/index.ts", "./lib/": "./src/" }, index, "./lib/"],
    ["an extensionless target", { ".": "./src/index.ts", "./new": "./src/new" }, { ...index, "src/new.ts": `export class ZorbClient {}\n` }, "./new"],
    ["a JavaScript string target", { ".": "./src/index.ts", "./js": "./src/x.mjs" }, { ...decl, ...index }, "./js"],
    ["a declaration-file string target", { ".": "./src/index.ts", "./t": "./src/x.d.mts" }, { ...decl, ...index }, "./t"],
    ["a missing file", { ".": "./src/missing.ts" }, {}, "."],
    ["a target outside the package", { ".": "./src/../../outside.ts" }, index, "."],
  ];
  for (const [title, exportsMap, files, subpath] of cases) {
    it(`${title} fails with "export form not read yet" naming the package and the subpath`, () => {
      const scan = gateFn("scanSdkExportNames");
      const root = makeSdkTree({ exportsMap, files });
      expect(() => scan(root, ["zorb"], { packages: [FIXTURE_SDK] })).toThrow(`export form not read yet: @example-org/sdk-a "${subpath}"`);
    });
  }
});

describe("sdk-name-with-extension-word — fails closed (cinatra#4875)", () => {
  const cases = [
    ["an export from a module that does not resolve", { ".": "./src/index.ts" }, { "src/index.ts": `export * from "./gone";\n` }, `export ... from "./gone"`],
    [
      "an exported name that does not resolve",
      { ".": "./src/index.ts" },
      { "src/index.ts": `export { Nope } from "./real";\n`, "src/real.ts": `export const real = 1;\n` },
      `"Nope" does not resolve`,
    ],
  ];
  for (const [title, exportsMap, files, text] of cases) {
    it(`${title} is a scanner error naming the entry`, () => {
      const scan = gateFn("scanSdkExportNames");
      const root = makeSdkTree({ exportsMap, files });
      expect(() => scan(root, ["zorb"], { packages: [FIXTURE_SDK] })).toThrow(text);
    });
  }
});

describe("sdk-name-with-extension-word — the root tsconfig's ambient types resolve as in the product's typecheck (cinatra#4875)", () => {
  // The root tsconfig.json loads Node's types (`"types": ["node"]`); the
  // fixture configures them the same way, from a fixture @types/node.
  const nodeTypes = {
    "node_modules/@types/node/package.json": JSON.stringify({ name: "@types/node", version: "0.0.0", types: "index.d.ts" }),
    "node_modules/@types/node/index.d.ts": [
      `declare module "buffer" {`,
      `  export interface Buffer { readonly length: number }`,
      `  export const Buffer: { from(text: string): Buffer };`,
      `}`,
      `declare module "node:buffer" {`,
      `  export * from "buffer";`,
      `}`,
    ].join("\n"),
  };
  const withNodeTypes = JSON.stringify({ compilerOptions: { ...FIXTURE_TSCONFIG.compilerOptions, types: ["node"] } });
  const scanBuffer = (alias, rootFiles) => {
    const root = makeSdkTree({
      exportsMap: { ".": "./src/index.ts" },
      files: { "src/index.ts": `export type { Buffer as ${alias} } from "node:buffer";\nexport const neutral = 1;\n` },
      rootFiles,
    });
    return () => gateFn("scanSdkExportNames")(root, ["zorb", "quill"], { packages: [FIXTURE_SDK] });
  };

  it("a neutral re-export from node:buffer resolves through the configured Node types: no scanner error, no finding", () => {
    let found;
    expect(() => {
      found = scanBuffer("OpaqueBinaryValue", { ...nodeTypes, "tsconfig.json": withNodeTypes })();
    }).not.toThrow();
    expect(found).toEqual({});
  });

  it("a word-carrying alias of the same re-export is reported", () => {
    let found;
    expect(() => {
      found = scanBuffer("ZorbBuffer", { ...nodeTypes, "tsconfig.json": withNodeTypes })();
    }).not.toThrow();
    expect(found).toEqual({ "@example-org/sdk-a :: ZorbBuffer": ["zorb"] });
  });

  it("a tsconfig without the types and no such module still gives the scanner error", () => {
    expect(scanBuffer("OpaqueBinaryValue", {})).toThrow(`export ... from "node:buffer"`);
  });

  it("a re-export from a bare package resolvable only through its installed node_modules types is read", () => {
    const root = makeSdkTree({
      exportsMap: { ".": "./src/index.ts" },
      files: { "src/index.ts": `export type { WidgetProps as PanelProps, ZorbWidget } from "@example-org/widgets";\n` },
      rootFiles: {
        "node_modules/@example-org/widgets/package.json": JSON.stringify({ name: "@example-org/widgets", version: "0.0.0", types: "index.d.ts" }),
        "node_modules/@example-org/widgets/index.d.ts": `export interface WidgetProps { id: string }\nexport interface ZorbWidget { id: string }\n`,
      },
    });
    let found;
    expect(() => {
      found = gateFn("scanSdkExportNames")(root, ["zorb", "quill"], { packages: [FIXTURE_SDK] });
    }).not.toThrow();
    expect(found).toEqual({ "@example-org/sdk-a :: ZorbWidget": ["zorb"] });
  });
});

describe("sdk-name-with-extension-word — the record only shrinks against the base (cinatra#4875)", () => {
  const exportsMap = { ".": "./src/index.ts" };

  function committedTree(sdkNames, files, borderWords) {
    const root = makeSdkTree({ exportsMap, files, sdkNames, ...(borderWords ? { borderWords } : {}) });
    git(root, "init", "-q", "-b", "main");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base");
    return root;
  }
  const writeFloor = (root, sdkNames) =>
    writeFileSync(join(root, "scripts/audit/vendor-token-core-gate.baseline.json"), JSON.stringify({ occurrences: {}, sdkNames }));

  it("a new name added to the SDK and to the record in the same change is refused against the base", () => {
    const check = gateFn("checkSdkNames");
    const root = committedTree({}, { "src/index.ts": `export const neutral = 1;\n` });
    writeFileSync(join(root, FIXTURE_SDK, "src/index.ts"), `export const neutral = 1;\nexport const ZorbNew = 2;\n`);
    writeFloor(root, { "@example-org/sdk-a :: ZorbNew :: zorb": REASON });
    const r = check(root, { env: { VENDOR_TOKEN_BASE: "HEAD" }, packages: [FIXTURE_SDK] });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain("+ @example-org/sdk-a :: ZorbNew");
  });

  it("a word a pack newly declares for an unchanged SDK name is refused: the record cannot grow, whatever changed", () => {
    const check = gateFn("checkSdkNames");
    const root = committedTree({}, { "src/index.ts": `export const QuillOld = 1;\n` }, { vendor: ["zorb"], domain: [], reason: undefined });
    writeFileSync(
      join(root, "extensions/example-org/zorb-pack/package.json"),
      JSON.stringify({ name: "@example-org/zorb-pack", cinatra: { kind: "connector", borderWords: { vendor: ["zorb"], domain: ["quill"] } } }),
    );
    writeFloor(root, { "@example-org/sdk-a :: QuillOld :: quill": REASON });
    const r = check(root, { env: { VENDOR_TOKEN_BASE: "HEAD" }, packages: [FIXTURE_SDK] });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain("@example-org/sdk-a :: QuillOld");
  });

  it("the section is never removed: a base with an empty sdkNames and a head without the property fails", () => {
    const check = gateFn("checkSdkNames");
    const root = committedTree({}, { "src/index.ts": `export const neutral = 1;\n` });
    writeFileSync(join(root, "scripts/audit/vendor-token-core-gate.baseline.json"), JSON.stringify({ occurrences: {} }));
    const r = check(root, { env: { VENDOR_TOKEN_BASE: "HEAD" }, packages: [FIXTURE_SDK] });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain('the "sdkNames" section is removed');
  });

  it("a base with an empty sdkNames is no seed: a head that adds a name fails", () => {
    const check = gateFn("checkSdkNames");
    const root = committedTree({}, { "src/index.ts": `export const ZorbAdded = 1;\n` });
    writeFloor(root, { "@example-org/sdk-a :: ZorbAdded :: zorb": REASON });
    const r = check(root, { env: { VENDOR_TOKEN_BASE: "HEAD" }, packages: [FIXTURE_SDK] });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain("@example-org/sdk-a :: ZorbAdded");
  });

  it("a base without the record is the one-time seed; a flag-like base fails closed", () => {
    const check = gateFn("checkSdkNames");
    const root = makeSdkTree({ exportsMap, files: { "src/index.ts": `export const ZorbSeed = 1;\n` }, baseline: { occurrences: {} } });
    git(root, "init", "-q", "-b", "main");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base");
    writeFloor(root, { "@example-org/sdk-a :: ZorbSeed :: zorb": REASON });
    expect(check(root, { env: { VENDOR_TOKEN_BASE: "HEAD" }, packages: [FIXTURE_SDK] }).ok).toBe(true);
    const flag = check(root, { env: { VENDOR_TOKEN_BASE: "--output=x" }, packages: [FIXTURE_SDK] });
    expect(flag.ok).toBe(false);
    expect(flag.lines.join("\n")).toContain("flag-like");
  });
});

describe("sdk-name-with-extension-word — an entry binds the word it was recorded for (cinatra#4875)", () => {
  const exportsMap = { ".": "./src/index.ts" };
  const both = { vendor: ["zorb"], domain: ["quill"] };
  const zorbOnly = { vendor: ["zorb"], domain: [] };
  const writeFloor = (root, sdkNames) =>
    writeFileSync(join(root, "scripts/audit/vendor-token-core-gate.baseline.json"), JSON.stringify({ occurrences: {}, sdkNames }));

  it("a recorded name that gains a newly declared word fails: the new word is not recorded", () => {
    const check = gateFn("checkSdkNames");
    const root = makeSdkTree({
      exportsMap,
      files: { "src/index.ts": `export interface ZorbQuillWidget { id: string }\n` },
      sdkNames: { "@example-org/sdk-a :: ZorbQuillWidget :: zorb": REASON },
      borderWords: both,
    });
    const r = check(root, { env: {}, packages: [FIXTURE_SDK] });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain("+ @example-org/sdk-a :: ZorbQuillWidget (quill)");
    expect(r.lines.join("\n")).not.toContain("stale");
  });

  it("a base entry with one word and a head entry with two fails against the base", () => {
    const check = gateFn("checkSdkNames");
    const root = makeSdkTree({
      exportsMap,
      files: { "src/index.ts": `export const ZorbQuill = 1;\n` },
      sdkNames: { "@example-org/sdk-a :: ZorbQuill :: zorb": REASON },
      borderWords: zorbOnly,
    });
    git(root, "init", "-q", "-b", "main");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base");
    expect(check(root, { env: { VENDOR_TOKEN_BASE: "HEAD" }, packages: [FIXTURE_SDK] }).ok).toBe(true);
    writeFileSync(
      join(root, "extensions/example-org/zorb-pack/package.json"),
      JSON.stringify({ name: "@example-org/zorb-pack", cinatra: { kind: "connector", borderWords: both } }),
    );
    writeFloor(root, { "@example-org/sdk-a :: ZorbQuill :: zorb": REASON, "@example-org/sdk-a :: ZorbQuill :: quill": REASON });
    const r = check(root, { env: { VENDOR_TOKEN_BASE: "HEAD" }, packages: [FIXTURE_SDK] });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain("+ @example-org/sdk-a :: ZorbQuill :: quill");
    expect(r.lines.join("\n")).not.toContain("stale");
    expect(r.lines.join("\n")).not.toContain("+ @example-org/sdk-a :: ZorbQuill (");
  });

  it("a recorded word that no longer matches is stale, and only that word", () => {
    const check = gateFn("checkSdkNames");
    const root = makeSdkTree({
      exportsMap,
      files: { "src/index.ts": `export const ZorbQuill = 1;\n` },
      sdkNames: { "@example-org/sdk-a :: ZorbQuill :: zorb": REASON, "@example-org/sdk-a :: ZorbQuill :: quill": REASON },
      borderWords: zorbOnly,
    });
    const r = check(root, { env: {}, packages: [FIXTURE_SDK] });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain("- @example-org/sdk-a :: ZorbQuill :: quill");
    expect(r.lines.join("\n")).not.toContain("- @example-org/sdk-a :: ZorbQuill :: zorb");
    expect(r.lines.join("\n")).not.toContain("+ @example-org/sdk-a :: ZorbQuill");
  });
});

describe("sdk-name-with-extension-word — the export named default is not read; a named export is read by its exported name (cinatra#4875)", () => {
  const exportsMap = { ".": "./src/index.ts" };
  const api = { "src/api.ts": `export const ZorbMember = 1;\nexport const ZorbImp = 2;\nexport default function ZorbThing() {}\n` };
  const defaults = [
    ["a call", { "src/index.ts": `import { createWidget } from "./make";\nexport default createWidget();\n`, "src/make.ts": `export function createWidget() { return 1; }\n` }],
    ["an object", { "src/index.ts": `export default { zorbKey: 1 };\n` }],
    ["an arrow function", { "src/index.ts": `export default () => 1;\n` }],
    ["an anonymous class", { "src/index.ts": `export default class {}\n` }],
    ["a named function", { "src/index.ts": `export default function ZorbThing() {}\n` }],
    ["a named class", { "src/index.ts": `export default class ZorbThing {}\n` }],
    ["a local identifier", { "src/index.ts": `const ZorbThing = 1;\nexport default ZorbThing;\n` }],
    ["an imported namespace", { "src/index.ts": `import * as ZorbApi from "./api";\nexport default ZorbApi;\n`, ...api }],
    ["an imported identifier", { "src/index.ts": `import { ZorbImp } from "./api";\nexport default ZorbImp;\n`, ...api }],
    ["a local name exported as default", { "src/index.ts": `const ZorbLocal = 1;\nexport { ZorbLocal as default };\n` }],
    ["a re-exported default", { "src/index.ts": `export { default } from "./api";\n`, ...api }],
    ["a named re-export as default", { "src/index.ts": `export { ZorbMember as default } from "./api";\n`, ...api }],
    ["a re-export as default of a name that does not resolve", { "src/index.ts": `export { ZorbNope as default } from "./api";\n`, ...api }],
    ["a re-exported default from a module that does not resolve", { "src/index.ts": `export { default } from "./zorb-missing";\n` }],
  ];
  for (const [title, files] of defaults) {
    it(`a default export of ${title} contributes no name and is no error`, () => {
      const scan = gateFn("scanSdkExportNames");
      const root = makeSdkTree({ exportsMap, files });
      let found;
      expect(() => {
        found = scan(root, ["zorb", "default"], { packages: [FIXTURE_SDK] });
      }).not.toThrow();
      expect(found).toEqual({});
    });
  }

  for (const [title, body] of [
    ["a value", `declare const ZorbEq: { zorbMember: number };\nexport = ZorbEq;\n`],
    ["a namespace", `declare namespace ZorbNs { const zorbValue: number; }\nexport = ZorbNs;\n`],
  ]) {
    it(`\`export =\` of ${title} contributes no name and is no error`, () => {
      const scan = gateFn("scanSdkExportNames");
      const root = makeSdkTree({
        exportsMap: { ".": { types: "./src/index.d.ts", default: "./src/index.js" } },
        files: { "src/index.d.ts": body, "src/index.js": `module.exports = {};\n` },
      });
      let found;
      expect(() => {
        found = scan(root, ["zorb", "default"], { packages: [FIXTURE_SDK] });
      }).not.toThrow();
      expect(found).toEqual({});
    });
  }

  it("a named re-export of another module's default is reported by its exported name", () => {
    const check = gateFn("checkSdkNames");
    const root = makeSdkTree({
      exportsMap,
      files: { "src/index.ts": `export { default as ZorbThing } from "./x";\n`, "src/x.ts": `export default function neutralMaker() {}\n` },
    });
    const r = check(root, { env: {}, packages: [FIXTURE_SDK] });
    expect(r.ok).toBe(false);
    expect(r.found).toEqual({ "@example-org/sdk-a :: ZorbThing": ["zorb"] });
    expect(r.lines.join("\n")).toContain("+ @example-org/sdk-a :: ZorbThing (zorb)");
  });

  it("a renamed export is reported by the exported name a pack imports", () => {
    const check = gateFn("checkSdkNames");
    const root = makeSdkTree({ exportsMap, files: { "src/index.ts": `const Neutral = 1;\nexport { Neutral as ZorbAlias };\n` } });
    const r = check(root, { env: {}, packages: [FIXTURE_SDK] });
    expect(r.ok).toBe(false);
    expect(r.found).toEqual({ "@example-org/sdk-a :: ZorbAlias": ["zorb"] });
    expect(r.lines.join("\n")).toContain("+ @example-org/sdk-a :: ZorbAlias (zorb)");
  });

  it("a renamed export is matched and recorded by the exported name a pack imports", () => {
    const check = gateFn("checkSdkNames");
    const root = makeSdkTree({
      exportsMap,
      files: { "src/index.ts": `const Neutral = 1;\nexport { Neutral as ZorbAlias };\n` },
      sdkNames: { "@example-org/sdk-a :: ZorbAlias :: zorb": REASON },
    });
    const r = check(root, { env: {}, packages: [FIXTURE_SDK] });
    expect(r.lines).toEqual([]);
    expect(r.found).toEqual({ "@example-org/sdk-a :: ZorbAlias": ["zorb"] });
  });

  it("an export renamed to a neutral name is not reported by the name of the declaration it aliases", () => {
    const check = gateFn("checkSdkNames");
    const root = makeSdkTree({
      exportsMap,
      files: {
        "src/index.ts": `const ZorbInner = 1;\nexport { ZorbInner as Neutral };\nexport { ZorbOther as OtherNeutral } from "./other";\n`,
        "src/other.ts": `export const ZorbOther = 1;\n`,
      },
    });
    const r = check(root, { env: {}, packages: [FIXTURE_SDK] });
    expect(r.found).toEqual({});
    expect(r.lines).toEqual([]);
    expect(r.ok).toBe(true);
  });
});

describe("sdk-name-with-extension-word — the real tree (cinatra#4875)", () => {
  it("passes on the real SDK with the record committed, and the record holds the names the issue named", () => {
    const check = gateFn("checkSdkNames");
    const result = check(REPO_ROOT_4875, { env: {} });
    expect(result.lines).toEqual([]);
    expect(result.ok).toBe(true);
    for (const name of ["CrmConnector", "BlogConnector", "CrmPointerWriterProvider"]) {
      expect(Object.keys(result.found)).toContain(`@cinatra-ai/sdk-extensions :: ${name}`);
    }
  });
});

// ---------------------------------------------------------------------------
// Stage 2 (cinatra#4875): the subpath names of the SDK `exports` maps, the KEYS
// of the map, recorded in the baseline's `sdkSubpaths`.
// ---------------------------------------------------------------------------

const SUBPATH_REASON = "A fixture subpath recorded with a reason for the test of this stage.";
const subpathFloor = (sdkSubpaths) => ({ occurrences: {}, sdkNames: {}, sdkSubpaths });
const subpathTree = ({ exportsMap, sdkSubpaths = {}, baseline, borderWords }) =>
  makeSdkTree({
    exportsMap,
    files: { "src/index.ts": `export const neutral = 1;\n` },
    baseline: baseline ?? subpathFloor(sdkSubpaths),
    ...(borderWords ? { borderWords } : {}),
  });
const writeSubpathFloor = (root, doc) => writeFileSync(join(root, "scripts/audit/vendor-token-core-gate.baseline.json"), JSON.stringify(doc));

describe("sdk-name-with-extension-word stage 2 — the subpath names of the exports map are read (cinatra#4875)", () => {
  it("each key is split into segments and words; a word or a run written together within a segment is found; '.' and neutral keys are not", () => {
    const scan = gateFn("scanSdkSubpathNames");
    const root = subpathTree({
      exportsMap: {
        ".": "./src/index.ts",
        "./zorb-contract": "./src/index.ts",
        "./lib/quill_helpers": "./src/index.ts",
        "./widgets/zorbNet": "./src/index.ts",
        "./a2b-panel": "./src/index.ts",
        "./neutral-panel": "./src/index.ts",
        "./zorba-dance": "./src/index.ts",
        "./zorb/net": "./src/index.ts",
      },
    });
    expect(scan(root, ["zorb", "quill", "zorbnet", "a2b"], { packages: [FIXTURE_SDK] })).toEqual({
      "@example-org/sdk-a :: ./a2b-panel": ["a2b"],
      "@example-org/sdk-a :: ./lib/quill_helpers": ["quill"],
      "@example-org/sdk-a :: ./widgets/zorbNet": ["zorb", "zorbnet"],
      "@example-org/sdk-a :: ./zorb-contract": ["zorb"],
      "@example-org/sdk-a :: ./zorb/net": ["zorb"],
    });
  });

  it("a new subpath named with a pack word fails the gate without an edit to the gate code", () => {
    const check = gateFn("checkSdkSubpaths");
    const root = subpathTree({ exportsMap: { ".": "./src/index.ts", "./quill-contract": "./src/index.ts" } });
    const r = check(root, { env: {}, packages: [FIXTURE_SDK] });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain("sdk-name-with-extension-word");
    expect(r.lines.join("\n")).toContain("+ @example-org/sdk-a :: ./quill-contract (quill)");
  });

  it("a recorded subpath with a reason passes; a recorded pair no longer found is stale; an entry without a reason fails", () => {
    const check = gateFn("checkSdkSubpaths");
    const exportsMap = { ".": "./src/index.ts", "./zorb-contract": "./src/index.ts" };
    const ok = subpathTree({ exportsMap, sdkSubpaths: { "@example-org/sdk-a :: ./zorb-contract :: zorb": SUBPATH_REASON } });
    const good = check(ok, { env: {}, packages: [FIXTURE_SDK] });
    expect(good.lines).toEqual([]);
    expect(good.ok).toBe(true);

    const stale = subpathTree({
      exportsMap,
      sdkSubpaths: { "@example-org/sdk-a :: ./zorb-contract :: zorb": SUBPATH_REASON, "@example-org/sdk-a :: ./quill-gone :: quill": SUBPATH_REASON },
    });
    const s = check(stale, { env: {}, packages: [FIXTURE_SDK] });
    expect(s.ok).toBe(false);
    expect(s.lines.join("\n")).toContain('stale "sdkSubpaths"');
    expect(s.lines.join("\n")).toContain("- @example-org/sdk-a :: ./quill-gone :: quill");

    const bare = subpathTree({ exportsMap, sdkSubpaths: { "@example-org/sdk-a :: ./zorb-contract :: zorb": "" } });
    const b = check(bare, { env: {}, packages: [FIXTURE_SDK] });
    expect(b.ok).toBe(false);
    expect(b.lines.join("\n")).toContain("! @example-org/sdk-a :: ./zorb-contract :: zorb");
  });

  it("a recorded subpath that gains a newly declared word fails for that word only", () => {
    const check = gateFn("checkSdkSubpaths");
    const root = subpathTree({
      exportsMap: { ".": "./src/index.ts", "./zorb-quill": "./src/index.ts" },
      sdkSubpaths: { "@example-org/sdk-a :: ./zorb-quill :: zorb": SUBPATH_REASON },
    });
    const r = check(root, { env: {}, packages: [FIXTURE_SDK] });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain("+ @example-org/sdk-a :: ./zorb-quill (quill)");
    expect(r.lines.join("\n")).not.toContain("stale");
  });
});

describe("sdk-name-with-extension-word stage 2 — fails closed (cinatra#4875)", () => {
  for (const [title, exportsMap] of [
    ["a string exports field", "./src/index.ts"],
    ["an array exports field", ["./src/index.ts"]],
    ["no exports field", undefined],
  ]) {
    it(`${title} is a scanner error naming the package`, () => {
      const scan = gateFn("scanSdkSubpathNames");
      const root = subpathTree({ exportsMap });
      expect(() => scan(root, ["zorb"], { packages: [FIXTURE_SDK] })).toThrow("@example-org/sdk-a: the exports field is not an object");
    });
  }

  it("an unreadable manifest is a scanner error", () => {
    const scan = gateFn("scanSdkSubpathNames");
    const root = subpathTree({ exportsMap: { ".": "./src/index.ts" } });
    writeFileSync(join(root, FIXTURE_SDK, "package.json"), "{ not json");
    expect(() => scan(root, ["zorb"], { packages: [FIXTURE_SDK] })).toThrow(`${FIXTURE_SDK}/package.json is unreadable`);
  });
});

describe("sdk-name-with-extension-word stage 2 — the record only shrinks against the base (cinatra#4875)", () => {
  const committed = (exportsMap, baseline) => {
    const root = subpathTree({ exportsMap, baseline });
    git(root, "init", "-q", "-b", "main");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base");
    return root;
  };
  const withZorb = { ".": "./src/index.ts", "./zorb-contract": "./src/index.ts" };

  it("a new subpath added to the record in the same change is refused against the base", () => {
    const check = gateFn("checkSdkSubpaths");
    const root = committed({ ".": "./src/index.ts" }, subpathFloor({}));
    writeFileSync(join(root, FIXTURE_SDK, "package.json"), JSON.stringify({ name: "@example-org/sdk-a", exports: withZorb }));
    writeSubpathFloor(root, subpathFloor({ "@example-org/sdk-a :: ./zorb-contract :: zorb": SUBPATH_REASON }));
    const r = check(root, { env: { VENDOR_TOKEN_BASE: "HEAD" }, packages: [FIXTURE_SDK] });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain("+ @example-org/sdk-a :: ./zorb-contract :: zorb");
  });

  it("the section is never removed: a head without the sdkSubpaths property fails", () => {
    const check = gateFn("checkSdkSubpaths");
    const root = committed({ ".": "./src/index.ts" }, subpathFloor({}));
    writeSubpathFloor(root, { occurrences: {}, sdkNames: {} });
    const r = check(root, { env: { VENDOR_TOKEN_BASE: "HEAD" }, packages: [FIXTURE_SDK] });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain('the "sdkSubpaths" section is removed');
  });

  it("a base without the sdkSubpaths property is the one-time seed; a base with an empty one is no seed", () => {
    const check = gateFn("checkSdkSubpaths");
    const recorded = subpathFloor({ "@example-org/sdk-a :: ./zorb-contract :: zorb": SUBPATH_REASON });
    const seed = committed(withZorb, { occurrences: {}, sdkNames: {} });
    writeSubpathFloor(seed, recorded);
    const s = check(seed, { env: { VENDOR_TOKEN_BASE: "HEAD" }, packages: [FIXTURE_SDK] });
    expect(s.lines).toEqual([]);
    expect(s.ok).toBe(true);

    const noSeed = committed(withZorb, subpathFloor({}));
    writeSubpathFloor(noSeed, recorded);
    const n = check(noSeed, { env: { VENDOR_TOKEN_BASE: "HEAD" }, packages: [FIXTURE_SDK] });
    expect(n.ok).toBe(false);
    expect(n.lines.join("\n")).toContain("+ @example-org/sdk-a :: ./zorb-contract :: zorb");
  });

  it("sdkNames and sdkSubpaths share one list logic: the same section reader takes a section name", () => {
    const read = gateFn("readSectionFloor");
    expect(read({ sdkSubpaths: { a: "b" } }, "sdkSubpaths")).toEqual({ a: "b" });
    expect(() => read({ sdkNames: {} }, "sdkSubpaths")).toThrow('the "sdkSubpaths" section is removed');
  });
});

describe("sdk-name-with-extension-word stage 2 — the real tree (cinatra#4875)", () => {
  it("passes on the real SDK with the record committed, and the record holds the family contract subpaths", () => {
    const check = gateFn("checkSdkSubpaths");
    const result = check(REPO_ROOT_4875, { env: {} });
    expect(result.lines).toEqual([]);
    expect(result.ok).toBe(true);
    for (const subpath of ["./blog-contract", "./social-contract", "./email-contract"]) {
      expect(Object.keys(result.found)).toContain(`@cinatra-ai/sdk-extensions :: ${subpath}`);
    }
  });
});

// ---------------------------------------------------------------------------
// Stage 3 (cinatra#4875, class `sdk-member-with-extension-word`): the member
// names of the exported interfaces and classes, recorded in the baseline's
// `sdkMembers`. (The SDK has no default export, so this stage reads members.)
// ---------------------------------------------------------------------------

const MEMBER_REASON = "A fixture member recorded with a reason for the test of this stage.";
const memberFloor = (sdkMembers) => ({ occurrences: {}, sdkNames: {}, sdkSubpaths: {}, sdkMembers });
const memberTree = ({ files, sdkMembers = {}, baseline }) =>
  makeSdkTree({ exportsMap: { ".": "./src/index.ts" }, files, baseline: baseline ?? memberFloor(sdkMembers) });
const scanMembers = (root, words = ["zorb", "quill", "zorbnet"]) =>
  gateFn("scanSdkMemberNames")(root, words, { packages: [FIXTURE_SDK] });

describe("sdk-member-with-extension-word stage 3 — the member names of exported interfaces and classes are read (cinatra#4875)", () => {
  it("interface property and method signatures and class properties are read, keyed by the exported name and the member", () => {
    const root = memberTree({
      files: {
        "src/index.ts": `export * from "./shapes";\nexport { Inner as Renamed } from "./inner";\n`,
        "src/shapes.ts": [
          "export interface Widget { zorbId: string; sendQuill(): void; neutral: number; zorbNetHost?: string }",
          "export class Holder { quillCount = 0; constructor(a: string) { void a; } }",
          "export interface Merged { first: string }",
          "export interface Merged { zorbSecond: string }",
          "export interface Plain { zorbaDance: string; unzorbed: string }",
          "",
        ].join("\n"),
        "src/inner.ts": `export interface Inner { quillField: string }\n`,
      },
    });
    expect(scanMembers(root)).toEqual({
      "@example-org/sdk-a :: Holder.quillCount": ["quill"],
      "@example-org/sdk-a :: Merged.zorbSecond": ["zorb"],
      "@example-org/sdk-a :: Renamed.quillField": ["quill"],
      "@example-org/sdk-a :: Widget.sendQuill": ["quill"],
      "@example-org/sdk-a :: Widget.zorbId": ["zorb"],
      "@example-org/sdk-a :: Widget.zorbNetHost": ["zorb", "zorbnet"],
    });
  });

  it("the stated limits are not read: inherited members, type-alias object members, nested members, const objects, parameters", () => {
    const root = memberTree({
      files: {
        "src/index.ts": [
          "interface Base { zorbInherited: string }",
          "export interface Child extends Base { plain: string; nested: { quillDeep: string }; call(zorbArg: string): void }",
          "export type Alias = { zorbAlias: string };",
          "export const object = { quillKey: 1 };",
          "",
        ].join("\n"),
      },
    });
    expect(scanMembers(root)).toEqual({});
  });

  it("the export's own name is not matched by this stage (it is stage 1's)", () => {
    const root = memberTree({ files: { "src/index.ts": `export interface ZorbWidget { id: string }\n` } });
    expect(scanMembers(root)).toEqual({});
  });

  it("a new member named with a pack word fails the gate under its own class; a recorded one passes; stale and unreasoned entries fail", () => {
    const check = gateFn("checkSdkMembers");
    const files = { "src/index.ts": `export interface Widget { zorbId: string }\n` };
    const fresh = check(memberTree({ files }), { env: {}, packages: [FIXTURE_SDK] });
    expect(fresh.ok).toBe(false);
    expect(fresh.lines.join("\n")).toContain("sdk-member-with-extension-word");
    expect(fresh.lines.join("\n")).toContain("+ @example-org/sdk-a :: Widget.zorbId (zorb)");

    const good = check(memberTree({ files, sdkMembers: { "@example-org/sdk-a :: Widget.zorbId :: zorb": MEMBER_REASON } }), {
      env: {},
      packages: [FIXTURE_SDK],
    });
    expect(good.lines).toEqual([]);
    expect(good.ok).toBe(true);

    const stale = check(
      memberTree({
        files,
        sdkMembers: { "@example-org/sdk-a :: Widget.zorbId :: zorb": MEMBER_REASON, "@example-org/sdk-a :: Widget.quillGone :: quill": MEMBER_REASON },
      }),
      { env: {}, packages: [FIXTURE_SDK] },
    );
    expect(stale.ok).toBe(false);
    expect(stale.lines.join("\n")).toContain('stale "sdkMembers"');
    expect(stale.lines.join("\n")).toContain("- @example-org/sdk-a :: Widget.quillGone :: quill");

    const bare = check(memberTree({ files, sdkMembers: { "@example-org/sdk-a :: Widget.zorbId :: zorb": "ok" } }), {
      env: {},
      packages: [FIXTURE_SDK],
    });
    expect(bare.ok).toBe(false);
    expect(bare.lines.join("\n")).toContain("! @example-org/sdk-a :: Widget.zorbId :: zorb");
  });
});

describe("sdk-member-with-extension-word stage 3 — a member form the rule does not read fails as a scanner error (cinatra#4875)", () => {
  for (const [title, source, member] of [
    ["an index signature", "export interface W { [key: string]: string }", "IndexSignature"],
    ["a call signature", "export interface W { (a: string): void }", "CallSignature"],
    ["a construct signature", "export interface W { new (a: string): W }", "ConstructSignature"],
    ["a string member name", `export interface W { "zorb-id": string }`, `"zorb-id"`],
    ["a computed member name", `const k = "zorbId";\nexport interface W { [k]: string }`, "[k]"],
    ["a class method", "export class W { zorbRun() {} }", "zorbRun"],
    ["a class accessor", "export class W { get zorbValue() { return 1; } }", "zorbValue"],
    ["a class auto-accessor", "export class W { accessor zorbValue = 1 }", "zorbValue"],
    ["a #private class member", "export class W { #zorbSecret = 1 }", "#zorbSecret"],
    ["a constructor parameter property", "export class W { constructor(private zorbId: string) {} }", "zorbId"],
  ]) {
    it(`${title} is "member form not read yet", naming the export and the member`, () => {
      const root = memberTree({ files: { "src/index.ts": `${source}\n` } });
      expect(() => scanMembers(root)).toThrow(`member form not read yet: @example-org/sdk-a :: W (${member})`);
    });
  }
});

describe("sdk-member-with-extension-word stage 3 — the record only shrinks against the base (cinatra#4875)", () => {
  const files = { "src/index.ts": `export interface Widget { zorbId: string }\n` };
  const recorded = memberFloor({ "@example-org/sdk-a :: Widget.zorbId :: zorb": MEMBER_REASON });
  const committed = (baseline) => {
    const root = memberTree({ files, baseline });
    git(root, "init", "-q", "-b", "main");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base");
    return root;
  };

  it("a member added to the record in the same change is refused against the base", () => {
    const root = committed(memberFloor({}));
    writeSubpathFloor(root, recorded);
    const r = gateFn("checkSdkMembers")(root, { env: { VENDOR_TOKEN_BASE: "HEAD" }, packages: [FIXTURE_SDK] });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain("+ @example-org/sdk-a :: Widget.zorbId :: zorb");
  });

  it("the section is never removed: a head without the sdkMembers property fails", () => {
    const root = committed(memberFloor({}));
    writeSubpathFloor(root, { occurrences: {}, sdkNames: {}, sdkSubpaths: {} });
    const r = gateFn("checkSdkMembers")(root, { env: { VENDOR_TOKEN_BASE: "HEAD" }, packages: [FIXTURE_SDK] });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain('the "sdkMembers" section is removed');
  });

  it("a base without the sdkMembers property is the one-time seed", () => {
    const root = committed({ occurrences: {}, sdkNames: {}, sdkSubpaths: {} });
    writeSubpathFloor(root, recorded);
    const r = gateFn("checkSdkMembers")(root, { env: { VENDOR_TOKEN_BASE: "HEAD" }, packages: [FIXTURE_SDK] });
    expect(r.lines).toEqual([]);
    expect(r.ok).toBe(true);
  });
});

describe("sdk-member-with-extension-word stage 3 — the real tree (cinatra#4875)", () => {
  it("passes on the real SDK with the record committed, and the record holds today's members", () => {
    const result = gateFn("checkSdkMembers")(REPO_ROOT_4875, { env: {} });
    expect(result.lines).toEqual([]);
    expect(result.ok).toBe(true);
    expect(Object.keys(result.found)).toEqual(
      expect.arrayContaining([
        "@cinatra-ai/sdk-extensions :: BlogConnectorProvider.registerBlogConnector",
        "@cinatra-ai/sdk-extensions :: CrmConnector.findContactByEmail",
      ]),
    );
  });
});

// ---------------------------------------------------------------------------
// Stage 4 (cinatra#4875, class `sdk-type-member-with-extension-word`): the
// member names of an exported type alias whose type is directly an object type
// literal, recorded in the baseline's own section `sdkTypeMembers`.
// ---------------------------------------------------------------------------

const TYPE_MEMBER_REASON = "A fixture type member recorded with a reason for the test of this stage.";
const typeMemberFloor = (sdkTypeMembers) => ({ occurrences: {}, sdkNames: {}, sdkSubpaths: {}, sdkMembers: {}, sdkTypeMembers });
const typeMemberTree = ({ files, sdkTypeMembers = {}, baseline }) =>
  makeSdkTree({ exportsMap: { ".": "./src/index.ts" }, files, baseline: baseline ?? typeMemberFloor(sdkTypeMembers) });
const scanTypeMembers = (root, words = ["zorb", "quill", "zorbnet"]) =>
  gateFn("scanSdkTypeMemberNames")(root, words, { packages: [FIXTURE_SDK] });
const checkTypeMembers = (root, env = {}) => gateFn("checkSdkTypeMembers")(root, { env, packages: [FIXTURE_SDK] });

describe("sdk-type-member-with-extension-word stage 4 — the members of an exported object type alias are read (cinatra#4875)", () => {
  it("property and method signatures of a directly literal alias are read, keyed by the exported name and the member", () => {
    const root = typeMemberTree({
      files: {
        "src/index.ts": `export * from "./shapes";\nexport type { Inner as Renamed } from "./inner";\n`,
        "src/shapes.ts": [
          "export type Widget = { zorbId: string; sendQuill(): void; neutral: number; zorbNetHost?: string; readonly quillMode: string };",
          "export type Generic<T> = { zorbValue: T };",
          "",
        ].join("\n"),
        "src/inner.ts": `export type Inner = { quillField: string };\n`,
      },
    });
    expect(scanTypeMembers(root)).toEqual({
      "@example-org/sdk-a :: Generic.zorbValue": ["zorb"],
      "@example-org/sdk-a :: Renamed.quillField": ["quill"],
      "@example-org/sdk-a :: Widget.quillMode": ["quill"],
      "@example-org/sdk-a :: Widget.sendQuill": ["quill"],
      "@example-org/sdk-a :: Widget.zorbId": ["zorb"],
      "@example-org/sdk-a :: Widget.zorbNetHost": ["zorb", "zorbnet"],
    });
  });

  it("a neutral member, a word inside a longer word and the alias's own name are not findings", () => {
    const root = typeMemberTree({
      files: { "src/index.ts": `export type ZorbShape = { id: string; zorbaDance: string; unzorbed(): void };\n` },
    });
    expect(scanTypeMembers(root)).toEqual({});
  });

  it("a string literal name is read by its text; a computed name of a string literal type by its value; an index signature is skipped", () => {
    const root = typeMemberTree({
      files: {
        "src/index.ts": [
          `export const ZORB_SEND = "zorb-send";`,
          `const NEUTRAL = "plain-key";`,
          `export type Map = { "quill-id": string; [ZORB_SEND]: number; [NEUTRAL]: number; [key: string]: unknown };`,
          "",
        ].join("\n"),
      },
    });
    expect(scanTypeMembers(root)).toEqual({
      "@example-org/sdk-a :: Map.quill-id": ["quill"],
      "@example-org/sdk-a :: Map.zorb-send": ["zorb"],
    });
  });

  it("an alias of any other shape is not read and is no error (Next stage)", () => {
    const root = typeMemberTree({
      files: {
        "src/index.ts": [
          "type Hidden = { zorbHidden: string };",
          "export type Union = { zorbA: string } | { quillB: string };",
          "export type Intersection = { zorbC: string } & { quillD: string };",
          "export type Mapped = { [K in 'zorbE']: string };",
          "export type Conditional<T> = T extends string ? { zorbF: string } : { quillG: string };",
          "export type Fn = (zorbArg: { quillH: string }) => { zorbI: string };",
          "export type Ref = Hidden;",
          "export type Applied = Partial<{ zorbJ: string }>;",
          "export type List = { zorbK: string }[];",
          "export type Pair = [{ zorbL: string }];",
          "export type Paren = ({ zorbM: string });",
          "export type Indexed = Hidden['zorbHidden'];",
          "export type Nested = { plain: { zorbDeep: string }; call(quillArg: string): void };",
          "export type WithCallSigInside = { plain: { (): void } };",
          "",
        ].join("\n"),
      },
    });
    expect(scanTypeMembers(root)).toEqual({});
  });

  it("stage 3 is unchanged: its scan still does not read a type alias", () => {
    const root = typeMemberTree({ files: { "src/index.ts": `export type Alias = { zorbAlias: string };\n` } });
    expect(gateFn("scanSdkMemberNames")(root, ["zorb"], { packages: [FIXTURE_SDK] })).toEqual({});
    expect(scanTypeMembers(root, ["zorb"])).toEqual({ "@example-org/sdk-a :: Alias.zorbAlias": ["zorb"] });
  });

  it("a new member named with a pack word fails under its own class and section; a recorded one passes; stale and unreasoned entries fail", () => {
    expect(gateFn("checkSdkTypeMembers")).toBeTypeOf("function");
    expect(gate.SDK_TYPE_MEMBER_CLASS).toBe("sdk-type-member-with-extension-word");
    const files = { "src/index.ts": `export type Widget = { zorbId: string };\n` };
    const fresh = checkTypeMembers(typeMemberTree({ files }));
    expect(fresh.ok).toBe(false);
    expect(fresh.lines.join("\n")).toContain("sdk-type-member-with-extension-word");
    expect(fresh.lines.join("\n")).toContain("+ @example-org/sdk-a :: Widget.zorbId (zorb)");

    // Recorded in `sdkMembers` (stage 3's section) is not recorded for this class.
    const wrongSection = checkTypeMembers(
      typeMemberTree({ files, baseline: { ...typeMemberFloor({}), sdkMembers: { "@example-org/sdk-a :: Widget.zorbId :: zorb": TYPE_MEMBER_REASON } } }),
    );
    expect(wrongSection.ok).toBe(false);

    const good = checkTypeMembers(typeMemberTree({ files, sdkTypeMembers: { "@example-org/sdk-a :: Widget.zorbId :: zorb": TYPE_MEMBER_REASON } }));
    expect(good.lines).toEqual([]);
    expect(good.ok).toBe(true);

    const stale = checkTypeMembers(
      typeMemberTree({
        files,
        sdkTypeMembers: {
          "@example-org/sdk-a :: Widget.zorbId :: zorb": TYPE_MEMBER_REASON,
          "@example-org/sdk-a :: Widget.quillGone :: quill": TYPE_MEMBER_REASON,
        },
      }),
    );
    expect(stale.ok).toBe(false);
    expect(stale.lines.join("\n")).toContain('stale "sdkTypeMembers"');
    expect(stale.lines.join("\n")).toContain("- @example-org/sdk-a :: Widget.quillGone :: quill");

    const bare = checkTypeMembers(typeMemberTree({ files, sdkTypeMembers: { "@example-org/sdk-a :: Widget.zorbId :: zorb": "ok" } }));
    expect(bare.ok).toBe(false);
    expect(bare.lines.join("\n")).toContain("! @example-org/sdk-a :: Widget.zorbId :: zorb");
  });
});

describe("sdk-type-member-with-extension-word stage 4 — a member form the rule does not read fails as a scanner error (cinatra#4875)", () => {
  for (const [title, source, member] of [
    ["a call signature", "export type W = { (a: string): void };", "CallSignature"],
    ["a construct signature", "export type W = { new (a: string): object };", "ConstructSignature"],
    ["a get accessor signature", "export type W = { get zorbValue(): string };", "zorbValue"],
    ["a set accessor signature", "export type W = { set zorbValue(v: string) };", "zorbValue"],
    ["a numeric member name", "export type W = { 42: string };", "42"],
    ["a computed name of no string literal type", "declare const k: string;\nexport type W = { [k]: string };", "[k]"],
    ["a computed unique symbol name", "declare const s: unique symbol;\nexport type W = { [s]: string };", "[s]"],
  ]) {
    it(`${title} is "member form not read yet", naming the export and the member`, () => {
      const root = typeMemberTree({ files: { "src/index.ts": `${source}\n` } });
      expect(() => scanTypeMembers(root)).toThrow(`member form not read yet: @example-org/sdk-a :: W (${member})`);
    });
  }
});

describe("sdk-type-member-with-extension-word stage 4 — the record only shrinks against the base (cinatra#4875)", () => {
  const files = { "src/index.ts": `export type Widget = { zorbId: string };\n` };
  const recorded = typeMemberFloor({ "@example-org/sdk-a :: Widget.zorbId :: zorb": TYPE_MEMBER_REASON });
  const committed = (baseline) => {
    const root = typeMemberTree({ files, baseline });
    git(root, "init", "-q", "-b", "main");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base");
    return root;
  };

  it("a member added to the record in the same change is refused against the base", () => {
    const root = committed(typeMemberFloor({}));
    writeSubpathFloor(root, recorded);
    const r = checkTypeMembers(root, { VENDOR_TOKEN_BASE: "HEAD" });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain("+ @example-org/sdk-a :: Widget.zorbId :: zorb");
  });

  it("the section is never removed: a head without the sdkTypeMembers property fails", () => {
    const root = committed(typeMemberFloor({}));
    writeSubpathFloor(root, { occurrences: {}, sdkNames: {}, sdkSubpaths: {}, sdkMembers: {} });
    const r = checkTypeMembers(root, { VENDOR_TOKEN_BASE: "HEAD" });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain('the "sdkTypeMembers" section is removed');
  });

  it("a base without the sdkTypeMembers property is the one-time seed; a recorded entry may then be removed (shrink)", () => {
    const root = committed({ occurrences: {}, sdkNames: {}, sdkSubpaths: {}, sdkMembers: {} });
    writeSubpathFloor(root, recorded);
    const seeded = checkTypeMembers(root, { VENDOR_TOKEN_BASE: "HEAD" });
    expect(seeded.lines).toEqual([]);
    expect(seeded.ok).toBe(true);

    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "seed");
    writeFileSync(join(root, FIXTURE_SDK, "src/index.ts"), `export type Widget = { id: string };\n`);
    writeSubpathFloor(root, typeMemberFloor({}));
    const shrunk = checkTypeMembers(root, { VENDOR_TOKEN_BASE: "HEAD" });
    expect(shrunk.lines).toEqual([]);
    expect(shrunk.ok).toBe(true);
  });
});

describe("sdk-type-member-with-extension-word stage 4 — the real tree (cinatra#4875)", () => {
  it("passes on the real SDK with the record committed, and the record holds the capability map keys", () => {
    const result = gateFn("checkSdkTypeMembers")(REPO_ROOT_4875, { env: {} });
    expect(result.lines).toEqual([]);
    expect(result.ok).toBe(true);
    expect(Object.keys(result.found)).toEqual(
      expect.arrayContaining([
        "@cinatra-ai/sdk-extensions :: CapabilityContractMap.email-send",
        "@cinatra-ai/sdk-extensions :: CrmContact.apolloPersonId",
      ]),
    );
  });
});

// ---------------------------------------------------------------------------
// Stage 5 (cinatra#4875, class `sdk-union-member-with-extension-word`): the
// member names of the object type literals that are DIRECT operands of an
// exported union type alias, recorded in the baseline's own section
// `sdkUnionMembers`.
// ---------------------------------------------------------------------------

const UNION_MEMBER_REASON = "A fixture union member recorded with a reason for the test of this stage.";
const unionMemberFloor = (sdkUnionMembers) => ({
  occurrences: {},
  sdkNames: {},
  sdkSubpaths: {},
  sdkMembers: {},
  sdkTypeMembers: {},
  sdkUnionMembers,
});
const unionMemberTree = ({ files, sdkUnionMembers = {}, baseline }) =>
  makeSdkTree({ exportsMap: { ".": "./src/index.ts" }, files, baseline: baseline ?? unionMemberFloor(sdkUnionMembers) });
const scanUnionMembers = (root, words = ["zorb", "quill", "zorbnet"]) =>
  gateFn("scanSdkUnionMemberNames")(root, words, { packages: [FIXTURE_SDK] });
const checkUnionMembers = (root, env = {}) => gateFn("checkSdkUnionMembers")(root, { env, packages: [FIXTURE_SDK] });

describe("sdk-union-member-with-extension-word stage 5 — the members of a union's direct object literal operands are read (cinatra#4875)", () => {
  it("property and method signatures of each literal operand are read, keyed by the exported name and the member; a name in two operands is one finding", () => {
    const root = unionMemberTree({
      files: {
        "src/index.ts": `export * from "./shapes";\nexport type { Inner as Renamed } from "./inner";\n`,
        "src/shapes.ts": [
          "export type Result = { ok: true; zorbId: string; sendQuill(): void } | { ok: false; zorbId?: string; zorbNetHost: string };",
          "export type Leading<T> =\n  | { quillValue: T }\n  | { neutral: number };",
          "",
        ].join("\n"),
        "src/inner.ts": `export type Inner = { quillField: string } | null;\n`,
      },
    });
    expect(scanUnionMembers(root)).toEqual({
      "@example-org/sdk-a :: Leading.quillValue": ["quill"],
      "@example-org/sdk-a :: Renamed.quillField": ["quill"],
      "@example-org/sdk-a :: Result.sendQuill": ["quill"],
      "@example-org/sdk-a :: Result.zorbId": ["zorb"],
      "@example-org/sdk-a :: Result.zorbNetHost": ["zorb", "zorbnet"],
    });
  });

  it("a neutral member, a word inside a longer word and the alias's own name are not findings", () => {
    const root = unionMemberTree({
      files: { "src/index.ts": `export type ZorbResult = { id: string; zorbaDance: string } | { unzorbed(): void };\n` },
    });
    expect(scanUnionMembers(root)).toEqual({});
  });

  it("a string literal name is read by its text; a computed name of a string literal type by its value; an index signature is skipped", () => {
    const root = unionMemberTree({
      files: {
        "src/index.ts": [
          `export const ZORB_SEND = "zorb-send";`,
          `export type Map = { "quill-id": string } | { [ZORB_SEND]: number; [key: string]: unknown };`,
          "",
        ].join("\n"),
      },
    });
    expect(scanUnionMembers(root)).toEqual({
      "@example-org/sdk-a :: Map.quill-id": ["quill"],
      "@example-org/sdk-a :: Map.zorb-send": ["zorb"],
    });
  });

  it("operands that are not object literals are not read and are no error (Next stage)", () => {
    const root = unionMemberTree({
      files: {
        "src/index.ts": [
          "type Hidden = { zorbHidden: string; (): void };",
          "export type Mixed = { zorbA: string } | Hidden | string | null | 'quillLiteral' | Partial<{ zorbB: string }> | { [K in 'zorbC']: string } | (() => { zorbD: string }) | { zorbE: string }[] | [{ zorbF: string }];",
          "",
        ].join("\n"),
      },
    });
    expect(scanUnionMembers(root)).toEqual({ "@example-org/sdk-a :: Mixed.zorbA": ["zorb"] });
  });

  it("a parenthesized or nested operand and a literal nested in a member's type are not read, even with a refused form inside (Next stage)", () => {
    const root = unionMemberTree({
      files: {
        "src/index.ts": [
          "export type Paren = ({ zorbP: string; (): void }) | { plain: string };",
          "export type NestedAnd = ({ a: string } & { quillQ: string }) | { b: string };",
          "export type NestedMember = { plain: { zorbDeep: string; (): void } } | { other: string };",
          "",
        ].join("\n"),
      },
    });
    expect(scanUnionMembers(root)).toEqual({});
  });

  it("a directly literal alias stays stage 4's only, and an intersection alias is not read by stage 5", () => {
    const root = unionMemberTree({
      files: {
        "src/index.ts": [
          "export type Alias = { zorbAlias: string };",
          "export type And = { zorbAnd: string } & { quillAnd: string };",
          "export type Or = { zorbOr: string } | { id: string };",
          "",
        ].join("\n"),
      },
    });
    expect(scanUnionMembers(root, ["zorb", "quill"])).toEqual({ "@example-org/sdk-a :: Or.zorbOr": ["zorb"] });
    expect(scanTypeMembers(root, ["zorb", "quill"])).toEqual({ "@example-org/sdk-a :: Alias.zorbAlias": ["zorb"] });
  });

  it("a new member named with a pack word fails under its own class and section; a recorded one passes; stale and unreasoned entries fail", () => {
    expect(gateFn("checkSdkUnionMembers")).toBeTypeOf("function");
    expect(gate.SDK_UNION_MEMBER_CLASS).toBe("sdk-union-member-with-extension-word");
    const files = { "src/index.ts": `export type Result = { zorbId: string } | { ok: false };\n` };
    const fresh = checkUnionMembers(unionMemberTree({ files }));
    expect(fresh.ok).toBe(false);
    expect(fresh.lines.join("\n")).toContain("sdk-union-member-with-extension-word");
    expect(fresh.lines.join("\n")).toContain("+ @example-org/sdk-a :: Result.zorbId (zorb)");

    // Recorded in stage 4's or stage 3's section is not recorded for this class.
    for (const other of ["sdkTypeMembers", "sdkMembers"]) {
      const wrongSection = checkUnionMembers(
        unionMemberTree({ files, baseline: { ...unionMemberFloor({}), [other]: { "@example-org/sdk-a :: Result.zorbId :: zorb": UNION_MEMBER_REASON } } }),
      );
      expect(wrongSection.ok).toBe(false);
    }

    const good = checkUnionMembers(unionMemberTree({ files, sdkUnionMembers: { "@example-org/sdk-a :: Result.zorbId :: zorb": UNION_MEMBER_REASON } }));
    expect(good.lines).toEqual([]);
    expect(good.ok).toBe(true);

    const stale = checkUnionMembers(
      unionMemberTree({
        files,
        sdkUnionMembers: {
          "@example-org/sdk-a :: Result.zorbId :: zorb": UNION_MEMBER_REASON,
          "@example-org/sdk-a :: Result.quillGone :: quill": UNION_MEMBER_REASON,
        },
      }),
    );
    expect(stale.ok).toBe(false);
    expect(stale.lines.join("\n")).toContain('stale "sdkUnionMembers"');
    expect(stale.lines.join("\n")).toContain("- @example-org/sdk-a :: Result.quillGone :: quill");

    const bare = checkUnionMembers(unionMemberTree({ files, sdkUnionMembers: { "@example-org/sdk-a :: Result.zorbId :: zorb": "ok" } }));
    expect(bare.ok).toBe(false);
    expect(bare.lines.join("\n")).toContain("! @example-org/sdk-a :: Result.zorbId :: zorb");
  });
});

describe("sdk-union-member-with-extension-word stage 5 — a member form the rule does not read inside an operand literal fails as a scanner error (cinatra#4875)", () => {
  for (const [title, source, member] of [
    ["a call signature", "export type W = { (a: string): void } | { ok: true };", "CallSignature"],
    ["a get accessor signature", "export type W = { ok: true } | { get zorbValue(): string };", "zorbValue"],
    ["a numeric member name", "export type W = { 42: string } | null;", "42"],
    ["a computed name of no string literal type", "declare const k: string;\nexport type W = { [k]: string } | string;", "[k]"],
  ]) {
    it(`${title} is "member form not read yet", naming the export and the member`, () => {
      const root = unionMemberTree({ files: { "src/index.ts": `${source}\n` } });
      expect(() => scanUnionMembers(root)).toThrow(`member form not read yet: @example-org/sdk-a :: W (${member})`);
    });
  }
});

describe("sdk-union-member-with-extension-word stage 5 — the record only shrinks against the base (cinatra#4875)", () => {
  const files = { "src/index.ts": `export type Result = { zorbId: string } | { ok: false };\n` };
  const recorded = unionMemberFloor({ "@example-org/sdk-a :: Result.zorbId :: zorb": UNION_MEMBER_REASON });
  const baseWithout = { occurrences: {}, sdkNames: {}, sdkSubpaths: {}, sdkMembers: {}, sdkTypeMembers: {} };
  const committed = (baseline) => {
    const root = unionMemberTree({ files, baseline });
    git(root, "init", "-q", "-b", "main");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base");
    return root;
  };

  it("a member added to the record in the same change is refused against the base", () => {
    const root = committed(unionMemberFloor({}));
    writeSubpathFloor(root, recorded);
    const r = checkUnionMembers(root, { VENDOR_TOKEN_BASE: "HEAD" });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain("+ @example-org/sdk-a :: Result.zorbId :: zorb");
  });

  it("the section is never removed: a head without the sdkUnionMembers property fails", () => {
    const root = committed(unionMemberFloor({}));
    writeSubpathFloor(root, baseWithout);
    const r = checkUnionMembers(root, { VENDOR_TOKEN_BASE: "HEAD" });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain('the "sdkUnionMembers" section is removed');
  });

  it("a base without the sdkUnionMembers property is the one-time seed; a recorded entry may then be removed (shrink)", () => {
    const root = committed(baseWithout);
    writeSubpathFloor(root, recorded);
    const seeded = checkUnionMembers(root, { VENDOR_TOKEN_BASE: "HEAD" });
    expect(seeded.lines).toEqual([]);
    expect(seeded.ok).toBe(true);

    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "seed");
    writeFileSync(join(root, FIXTURE_SDK, "src/index.ts"), `export type Result = { id: string } | { ok: false };\n`);
    writeSubpathFloor(root, unionMemberFloor({}));
    const shrunk = checkUnionMembers(root, { VENDOR_TOKEN_BASE: "HEAD" });
    expect(shrunk.lines).toEqual([]);
    expect(shrunk.ok).toBe(true);
  });
});

describe("sdk-union-member-with-extension-word stage 5 — the real tree (cinatra#4875)", () => {
  it("passes on the real SDK with the record committed (seeded empty) and reads the real union aliases", () => {
    const result = gateFn("checkSdkUnionMembers")(REPO_ROOT_4875, { env: {} });
    expect(result.lines).toEqual([]);
    expect(result.ok).toBe(true);
    // The scan reaches the real union aliases: with a probe word list it reads their members.
    expect(Object.keys(gateFn("scanSdkUnionMemberNames")(REPO_ROOT_4875, ["ok"]))).toEqual(
      expect.arrayContaining(["@cinatra-ai/sdk-ui/permissions-panel :: PermissionsPanelResult.ok"]),
    );
  });
});

// ---------------------------------------------------------------------------
// Stage 6 (cinatra#4875, class `sdk-intersection-member-with-extension-word`):
// the member names of the object type literals that are DIRECT operands of an
// exported intersection type alias, recorded in the baseline's own section
// `sdkIntersectionMembers`.
// ---------------------------------------------------------------------------

const INTERSECTION_MEMBER_REASON = "A fixture intersection member recorded with a reason for the test of this stage.";
const intersectionMemberFloor = (sdkIntersectionMembers) => ({
  occurrences: {},
  sdkNames: {},
  sdkSubpaths: {},
  sdkMembers: {},
  sdkTypeMembers: {},
  sdkUnionMembers: {},
  sdkIntersectionMembers,
});
const intersectionMemberTree = ({ files, sdkIntersectionMembers = {}, baseline }) =>
  makeSdkTree({
    exportsMap: { ".": "./src/index.ts" },
    files,
    baseline: baseline ?? intersectionMemberFloor(sdkIntersectionMembers),
  });
const scanIntersectionMembers = (root, words = ["zorb", "quill", "zorbnet"]) =>
  gateFn("scanSdkIntersectionMemberNames")(root, words, { packages: [FIXTURE_SDK] });
const checkIntersectionMembers = (root, env = {}) =>
  gateFn("checkSdkIntersectionMembers")(root, { env, packages: [FIXTURE_SDK] });

describe("sdk-intersection-member-with-extension-word stage 6 — the members of an intersection's direct object literal operands are read (cinatra#4875)", () => {
  it("property and method signatures of each literal operand are read, keyed by the exported name and the member; a name in two operands is one finding", () => {
    const root = intersectionMemberTree({
      files: {
        "src/index.ts": `export * from "./shapes";\nexport type { Inner as Renamed } from "./inner";\n`,
        "src/shapes.ts": [
          "type Base = { id: string };",
          "export type Result = Base & { zorbId: string; sendQuill(): void } & { zorbId?: string; zorbNetHost: string };",
          "export type Leading<T> =\n  & { quillValue: T }\n  & { neutral: number };",
          "",
        ].join("\n"),
        "src/inner.ts": `type Base2 = { id: string };\nexport type Inner = { quillField: string } & Base2;\n`,
      },
    });
    expect(scanIntersectionMembers(root)).toEqual({
      "@example-org/sdk-a :: Leading.quillValue": ["quill"],
      "@example-org/sdk-a :: Renamed.quillField": ["quill"],
      "@example-org/sdk-a :: Result.sendQuill": ["quill"],
      "@example-org/sdk-a :: Result.zorbId": ["zorb"],
      "@example-org/sdk-a :: Result.zorbNetHost": ["zorb", "zorbnet"],
    });
  });

  it("a neutral member, a word inside a longer word and the alias's own name are not findings", () => {
    const root = intersectionMemberTree({
      files: { "src/index.ts": `export type ZorbResult = { id: string; zorbaDance: string } & { unzorbed(): void };\n` },
    });
    expect(scanIntersectionMembers(root)).toEqual({});
  });

  it("a string literal name is read by its text; a computed name of a string literal type by its value; an index signature is skipped", () => {
    const root = intersectionMemberTree({
      files: {
        "src/index.ts": [
          `export const ZORB_SEND = "zorb-send";`,
          `export type Map = { "quill-id": string } & { [ZORB_SEND]: number; [key: string]: unknown };`,
          "",
        ].join("\n"),
      },
    });
    expect(scanIntersectionMembers(root)).toEqual({
      "@example-org/sdk-a :: Map.quill-id": ["quill"],
      "@example-org/sdk-a :: Map.zorb-send": ["zorb"],
    });
  });

  it("a computed key of a unique symbol type (a phantom brand) has no text name and is skipped by this stage only; stages 4 and 5 keep refusing it", () => {
    const root = intersectionMemberTree({
      files: {
        "src/index.ts": [
          "declare const ZorbBrand: unique symbol;",
          "export type ZorbKey = string & { readonly [ZorbBrand]: true; quillTag: string };",
          "",
        ].join("\n"),
      },
    });
    expect(scanIntersectionMembers(root)).toEqual({ "@example-org/sdk-a :: ZorbKey.quillTag": ["quill"] });

    const literal = intersectionMemberTree({
      files: { "src/index.ts": "declare const ZorbBrand: unique symbol;\nexport type W = { readonly [ZorbBrand]: true };\n" },
    });
    expect(() => scanTypeMembers(literal)).toThrow("member form not read yet: @example-org/sdk-a :: W ([ZorbBrand])");
    expect(scanIntersectionMembers(literal)).toEqual({});
    const union = intersectionMemberTree({
      files: { "src/index.ts": "declare const ZorbBrand: unique symbol;\nexport type W = { readonly [ZorbBrand]: true } | null;\n" },
    });
    expect(() => scanUnionMembers(union)).toThrow("member form not read yet: @example-org/sdk-a :: W ([ZorbBrand])");
    expect(scanIntersectionMembers(union)).toEqual({});
  });

  it("operands that are not object literals are not read and are no error (Next stage)", () => {
    const root = intersectionMemberTree({
      files: {
        "src/index.ts": [
          "type Hidden = { zorbHidden: string; (): void };",
          "export type Mixed = { zorbA: string } & Hidden & string & Partial<{ zorbB: string }> & { [K in 'zorbC']: string } & (() => { zorbD: string }) & { zorbE: string }[] & [{ zorbF: string }];",
          "",
        ].join("\n"),
      },
    });
    expect(scanIntersectionMembers(root)).toEqual({ "@example-org/sdk-a :: Mixed.zorbA": ["zorb"] });
  });

  it("a parenthesized or nested operand and a literal nested in a member's type are not read, even with a refused form inside (Next stage)", () => {
    const root = intersectionMemberTree({
      files: {
        "src/index.ts": [
          "export type Paren = ({ zorbP: string; (): void }) & { plain: string };",
          "export type NestedOr = ({ a: string } | { quillQ: string }) & { b: string };",
          "export type NestedMember = { plain: { zorbDeep: string; (): void } } & { other: string };",
          "",
        ].join("\n"),
      },
    });
    expect(scanIntersectionMembers(root)).toEqual({});
  });

  it("a directly literal alias stays stage 4's only, a union alias stage 5's only, and an intersection alias is read by stage 6 only", () => {
    const root = intersectionMemberTree({
      files: {
        "src/index.ts": [
          "export type Alias = { zorbAlias: string };",
          "export type And = { zorbAnd: string } & { quillAnd: string };",
          "export type Or = { zorbOr: string } | { id: string };",
          "",
        ].join("\n"),
      },
    });
    expect(scanIntersectionMembers(root, ["zorb", "quill"])).toEqual({
      "@example-org/sdk-a :: And.quillAnd": ["quill"],
      "@example-org/sdk-a :: And.zorbAnd": ["zorb"],
    });
    expect(scanUnionMembers(root, ["zorb", "quill"])).toEqual({ "@example-org/sdk-a :: Or.zorbOr": ["zorb"] });
    expect(scanTypeMembers(root, ["zorb", "quill"])).toEqual({ "@example-org/sdk-a :: Alias.zorbAlias": ["zorb"] });
  });

  it("a new member named with a pack word fails under its own class and section; a recorded one passes; stale and unreasoned entries fail", () => {
    expect(gateFn("checkSdkIntersectionMembers")).toBeTypeOf("function");
    expect(gate.SDK_INTERSECTION_MEMBER_CLASS).toBe("sdk-intersection-member-with-extension-word");
    const files = { "src/index.ts": `type Base = { id: string };\nexport type Result = Base & { zorbId: string };\n` };
    const fresh = checkIntersectionMembers(intersectionMemberTree({ files }));
    expect(fresh.ok).toBe(false);
    expect(fresh.lines.join("\n")).toContain("sdk-intersection-member-with-extension-word");
    expect(fresh.lines.join("\n")).toContain("+ @example-org/sdk-a :: Result.zorbId (zorb)");

    // Recorded in stage 5's, stage 4's or stage 3's section is not recorded for this class.
    for (const other of ["sdkUnionMembers", "sdkTypeMembers", "sdkMembers"]) {
      const wrongSection = checkIntersectionMembers(
        intersectionMemberTree({
          files,
          baseline: { ...intersectionMemberFloor({}), [other]: { "@example-org/sdk-a :: Result.zorbId :: zorb": INTERSECTION_MEMBER_REASON } },
        }),
      );
      expect(wrongSection.ok).toBe(false);
    }

    const good = checkIntersectionMembers(
      intersectionMemberTree({ files, sdkIntersectionMembers: { "@example-org/sdk-a :: Result.zorbId :: zorb": INTERSECTION_MEMBER_REASON } }),
    );
    expect(good.lines).toEqual([]);
    expect(good.ok).toBe(true);

    const stale = checkIntersectionMembers(
      intersectionMemberTree({
        files,
        sdkIntersectionMembers: {
          "@example-org/sdk-a :: Result.zorbId :: zorb": INTERSECTION_MEMBER_REASON,
          "@example-org/sdk-a :: Result.quillGone :: quill": INTERSECTION_MEMBER_REASON,
        },
      }),
    );
    expect(stale.ok).toBe(false);
    expect(stale.lines.join("\n")).toContain('stale "sdkIntersectionMembers"');
    expect(stale.lines.join("\n")).toContain("- @example-org/sdk-a :: Result.quillGone :: quill");

    const bare = checkIntersectionMembers(
      intersectionMemberTree({ files, sdkIntersectionMembers: { "@example-org/sdk-a :: Result.zorbId :: zorb": "ok" } }),
    );
    expect(bare.ok).toBe(false);
    expect(bare.lines.join("\n")).toContain("! @example-org/sdk-a :: Result.zorbId :: zorb");
  });
});

describe("sdk-intersection-member-with-extension-word stage 6 — a member form the rule does not read inside an operand literal fails as a scanner error (cinatra#4875)", () => {
  for (const [title, source, member] of [
    ["a call signature", "export type W = { (a: string): void } & { ok: true };", "CallSignature"],
    ["a get accessor signature", "export type W = { ok: true } & { get zorbValue(): string };", "zorbValue"],
    ["a numeric member name", "export type W = { 42: string } & object;", "42"],
    ["a computed name of no string literal type", "declare const k: string;\nexport type W = { [k]: string } & object;", "[k]"],
    ["a computed name of a plain (not unique) symbol type", "declare const s: symbol;\nexport type W = { [s]: string } & object;", "[s]"],
  ]) {
    it(`${title} is "member form not read yet", naming the export and the member`, () => {
      const root = intersectionMemberTree({ files: { "src/index.ts": `${source}\n` } });
      expect(() => scanIntersectionMembers(root)).toThrow(`member form not read yet: @example-org/sdk-a :: W (${member})`);
    });
  }
});

describe("sdk-intersection-member-with-extension-word stage 6 — the record only shrinks against the base (cinatra#4875)", () => {
  const files = { "src/index.ts": `type Base = { id: string };\nexport type Result = Base & { zorbId: string };\n` };
  const recorded = intersectionMemberFloor({ "@example-org/sdk-a :: Result.zorbId :: zorb": INTERSECTION_MEMBER_REASON });
  const baseWithout = { occurrences: {}, sdkNames: {}, sdkSubpaths: {}, sdkMembers: {}, sdkTypeMembers: {}, sdkUnionMembers: {} };
  const committed = (baseline) => {
    const root = intersectionMemberTree({ files, baseline });
    git(root, "init", "-q", "-b", "main");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base");
    return root;
  };

  it("a member added to the record in the same change is refused against the base", () => {
    const root = committed(intersectionMemberFloor({}));
    writeSubpathFloor(root, recorded);
    const r = checkIntersectionMembers(root, { VENDOR_TOKEN_BASE: "HEAD" });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain("+ @example-org/sdk-a :: Result.zorbId :: zorb");
  });

  it("the section is never removed: a head without the sdkIntersectionMembers property fails", () => {
    const root = committed(intersectionMemberFloor({}));
    writeSubpathFloor(root, baseWithout);
    const r = checkIntersectionMembers(root, { VENDOR_TOKEN_BASE: "HEAD" });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain('the "sdkIntersectionMembers" section is removed');
  });

  it("a base without the sdkIntersectionMembers property is the one-time seed; a recorded entry may then be removed (shrink)", () => {
    const root = committed(baseWithout);
    writeSubpathFloor(root, recorded);
    const seeded = checkIntersectionMembers(root, { VENDOR_TOKEN_BASE: "HEAD" });
    expect(seeded.lines).toEqual([]);
    expect(seeded.ok).toBe(true);

    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "seed");
    writeFileSync(join(root, FIXTURE_SDK, "src/index.ts"), `type Base = { id: string };\nexport type Result = Base & { id2: string };\n`);
    writeSubpathFloor(root, intersectionMemberFloor({}));
    const shrunk = checkIntersectionMembers(root, { VENDOR_TOKEN_BASE: "HEAD" });
    expect(shrunk.lines).toEqual([]);
    expect(shrunk.ok).toBe(true);
  });
});

describe("sdk-intersection-member-with-extension-word stage 6 — the real tree (cinatra#4875)", () => {
  it("passes on the real SDK with the record committed (seeded empty) and reads the real intersection aliases", () => {
    const result = gateFn("checkSdkIntersectionMembers")(REPO_ROOT_4875, { env: {} });
    expect(result.lines).toEqual([]);
    expect(result.ok).toBe(true);
    // The scan reaches the real intersection aliases: with a probe word list it reads their members.
    expect(Object.keys(gateFn("scanSdkIntersectionMemberNames")(REPO_ROOT_4875, ["integrity"]))).toEqual(
      expect.arrayContaining(["@cinatra-ai/sdk-extensions/artifact-client-bundle :: ClientBundleSignatureFields.integrity"]),
    );
  });
});

// ---------------------------------------------------------------------------
// Stage 7 (cinatra#4875): the member names of an object type literal written
// directly as the type of a member that stage 3 or stage 4 reads, one level.
// ---------------------------------------------------------------------------

const NESTED_MEMBER_REASON = "A fixture nested member recorded with a reason for the test of this stage.";
const nestedMemberFloor = (sdkNestedMembers) => ({
  occurrences: {},
  sdkNames: {},
  sdkSubpaths: {},
  sdkMembers: {},
  sdkTypeMembers: {},
  sdkUnionMembers: {},
  sdkIntersectionMembers: {},
  sdkNestedMembers,
});
const nestedMemberTree = ({ files, sdkNestedMembers = {}, baseline }) =>
  makeSdkTree({ exportsMap: { ".": "./src/index.ts" }, files, baseline: baseline ?? nestedMemberFloor(sdkNestedMembers) });
const scanNestedMembers = (root, words = ["zorb", "quill", "zorbnet"]) =>
  gateFn("scanSdkNestedMemberNames")(root, words, { packages: [FIXTURE_SDK] });
const checkNestedMembers = (root, env = {}) => gateFn("checkSdkNestedMembers")(root, { env, packages: [FIXTURE_SDK] });

describe("sdk-nested-member-with-extension-word stage 7 — the members of an object literal written directly as a member's type are read (cinatra#4875)", () => {
  it("an inner literal under an interface property, a class property and a type-alias property is read, keyed by the export, the member and the inner member", () => {
    const root = nestedMemberTree({
      files: {
        "src/index.ts": `export * from "./shapes";\nexport type { Inner as Renamed } from "./inner";\n`,
        "src/shapes.ts": [
          "export interface Options { plain: string; options: { zorbKey: string; sendQuill(): void }; readonly meta?: { zorbNetHost: string } }",
          'export class Holder { config: { quillMode: string } = { quillMode: "a" }; }',
          "export type Alias = { id: string; settings: { zorbId: number }; 'quoted-key': { quillValue: string } };",
          "",
        ].join("\n"),
        "src/inner.ts": "export interface Inner { inner: { quillField: string } }\n",
      },
    });
    expect(scanNestedMembers(root)).toEqual({
      "@example-org/sdk-a :: Alias.quoted-key.quillValue": ["quill"],
      "@example-org/sdk-a :: Alias.settings.zorbId": ["zorb"],
      "@example-org/sdk-a :: Holder.config.quillMode": ["quill"],
      "@example-org/sdk-a :: Options.meta.zorbNetHost": ["zorb", "zorbnet"],
      "@example-org/sdk-a :: Options.options.sendQuill": ["quill"],
      "@example-org/sdk-a :: Options.options.zorbKey": ["zorb"],
      "@example-org/sdk-a :: Renamed.inner.quillField": ["quill"],
    });
  });

  it("a neutral inner name, a word inside a longer word, and the outer member's and the export's own names are not findings", () => {
    const root = nestedMemberTree({
      files: {
        "src/index.ts": [
          "export interface ZorbOptions { zorbConfig: { id: string; zorbaDance: string; unzorbed(): void } }",
          "export type QuillAlias = { quillMeta: { name: string } };",
          "",
        ].join("\n"),
      },
    });
    expect(scanNestedMembers(root)).toEqual({});
  });

  it("an inner string literal name is read by its text, a computed name of a string literal type by its value; an inner index signature is skipped", () => {
    const root = nestedMemberTree({
      files: {
        "src/index.ts": [
          `export const ZORB_SEND = "zorb-send";`,
          `export interface Caps { caps: { "quill-id": string; [ZORB_SEND]: number; [key: string]: unknown } }`,
          "",
        ].join("\n"),
      },
    });
    expect(scanNestedMembers(root)).toEqual({
      "@example-org/sdk-a :: Caps.caps.quill-id": ["quill"],
      "@example-org/sdk-a :: Caps.caps.zorb-send": ["zorb"],
    });
  });

  it("the literal one step away, a method's return or parameter literal and a literal inside the inner literal are not read and are no error (Next stage)", () => {
    const root = nestedMemberTree({
      files: {
        "src/index.ts": [
          "export interface Away {",
          "  list: { zorbA: string }[];",
          "  generic: Array<{ zorbB: string }>;",
          "  wrapped: Readonly<{ zorbC: string; (): void }>;",
          "  paren: ({ zorbD: string; (): void });",
          "  maybe: { zorbE: string; (): void } | null;",
          "  both: { zorbF: string } & { quillF: string };",
          "  frozen: readonly { zorbG: string }[];",
          "  get(): { zorbH: string; (): void };",
          "  put(arg: { zorbI: string }): void;",
          "  deep: { level: { zorbDeep: string; (): void } };",
          "}",
          "export type AwayAlias = { list: { zorbJ: string }[]; deep: { level: { quillDeep: string } } };",
          "",
        ].join("\n"),
      },
    });
    expect(scanNestedMembers(root)).toEqual({});
  });

  it("member literals inside union and intersection operand literals (stages 5 and 6) are not a source, even with a refused form inside (Next stage)", () => {
    const root = nestedMemberTree({
      files: {
        "src/index.ts": [
          "type Base = { id: string };",
          "export type U = { opts: { zorbU: string; (): void } } | null;",
          "export type I = Base & { opts: { quillI: string; (): void } };",
          "",
        ].join("\n"),
      },
    });
    expect(scanNestedMembers(root)).toEqual({});
  });

  it("stages 3 to 6 are unchanged: their scans still do not read a member's inner literal", () => {
    const root = nestedMemberTree({
      files: {
        "src/index.ts": [
          "export interface A { options: { zorbA: string } }",
          "export type B = { meta: { zorbB: string } };",
          "export type U = { meta: { zorbU: string } } | null;",
          "export type I = { meta: { zorbI: string } } & object;",
          "",
        ].join("\n"),
      },
    });
    expect(scanMembers(root)).toEqual({});
    expect(scanTypeMembers(root)).toEqual({});
    expect(scanUnionMembers(root)).toEqual({});
    expect(scanIntersectionMembers(root)).toEqual({});
    expect(scanNestedMembers(root)).toEqual({
      "@example-org/sdk-a :: A.options.zorbA": ["zorb"],
      "@example-org/sdk-a :: B.meta.zorbB": ["zorb"],
    });
  });

  it("a new inner member named with a pack word fails under its own class and section; a recorded one passes; stale and unreasoned entries fail", () => {
    expect(gate.SDK_NESTED_MEMBER_CLASS).toBe("sdk-nested-member-with-extension-word");
    const files = { "src/index.ts": "export interface A { options: { zorbKey: string } }\n" };
    const fresh = checkNestedMembers(nestedMemberTree({ files }));
    expect(fresh.ok).toBe(false);
    expect(fresh.lines.join("\n")).toContain("sdk-nested-member-with-extension-word");
    expect(fresh.lines.join("\n")).toContain("+ @example-org/sdk-a :: A.options.zorbKey (zorb)");

    // Recorded in the section of an earlier stage is not recorded for this class.
    for (const other of ["sdkIntersectionMembers", "sdkUnionMembers", "sdkTypeMembers", "sdkMembers"]) {
      const wrongSection = checkNestedMembers(
        nestedMemberTree({
          files,
          baseline: { ...nestedMemberFloor({}), [other]: { "@example-org/sdk-a :: A.options.zorbKey :: zorb": NESTED_MEMBER_REASON } },
        }),
      );
      expect(wrongSection.ok).toBe(false);
    }

    const good = checkNestedMembers(
      nestedMemberTree({ files, sdkNestedMembers: { "@example-org/sdk-a :: A.options.zorbKey :: zorb": NESTED_MEMBER_REASON } }),
    );
    expect(good.lines).toEqual([]);
    expect(good.ok).toBe(true);

    const stale = checkNestedMembers(
      nestedMemberTree({
        files,
        sdkNestedMembers: {
          "@example-org/sdk-a :: A.options.zorbKey :: zorb": NESTED_MEMBER_REASON,
          "@example-org/sdk-a :: A.options.quillGone :: quill": NESTED_MEMBER_REASON,
        },
      }),
    );
    expect(stale.ok).toBe(false);
    expect(stale.lines.join("\n")).toContain('stale "sdkNestedMembers"');
    expect(stale.lines.join("\n")).toContain("- @example-org/sdk-a :: A.options.quillGone :: quill");

    const bare = checkNestedMembers(
      nestedMemberTree({ files, sdkNestedMembers: { "@example-org/sdk-a :: A.options.zorbKey :: zorb": "ok" } }),
    );
    expect(bare.ok).toBe(false);
    expect(bare.lines.join("\n")).toContain("! @example-org/sdk-a :: A.options.zorbKey :: zorb");
  });
});

describe("sdk-nested-member-with-extension-word stage 7 — an inner member form the rule does not read fails as a scanner error (cinatra#4875)", () => {
  for (const [title, source, member] of [
    ["a call signature", "export interface W { opts: { (a: string): void } }", "CallSignature"],
    ["a get accessor signature", "export type W = { opts: { get zorbValue(): string } };", "zorbValue"],
    ["a numeric member name", "export interface W { opts: { 42: string } }", "42"],
    ["a computed name of no string literal type", "declare const k: string;\nexport interface W { opts: { [k]: string } }", "[k]"],
    ["a computed name of a unique symbol type", "declare const b: unique symbol;\nexport type W = { opts: { readonly [b]: true } };", "[b]"],
  ]) {
    it(`${title} is "member form not read yet", naming the export, the member and the inner member`, () => {
      const root = nestedMemberTree({ files: { "src/index.ts": `${source}\n` } });
      expect(() => scanNestedMembers(root)).toThrow(`member form not read yet: @example-org/sdk-a :: W.opts (${member})`);
    });
  }
});

describe("sdk-nested-member-with-extension-word stage 7 — the record only shrinks against the base (cinatra#4875)", () => {
  const files = { "src/index.ts": "export interface A { options: { zorbKey: string } }\n" };
  const recorded = nestedMemberFloor({ "@example-org/sdk-a :: A.options.zorbKey :: zorb": NESTED_MEMBER_REASON });
  const baseWithout = { occurrences: {}, sdkNames: {}, sdkSubpaths: {}, sdkMembers: {}, sdkTypeMembers: {}, sdkUnionMembers: {}, sdkIntersectionMembers: {} };
  const committed = (baseline) => {
    const root = nestedMemberTree({ files, baseline });
    git(root, "init", "-q", "-b", "main");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base");
    return root;
  };

  it("an inner member added to the record in the same change is refused against the base", () => {
    const root = committed(nestedMemberFloor({}));
    writeSubpathFloor(root, recorded);
    const r = checkNestedMembers(root, { VENDOR_TOKEN_BASE: "HEAD" });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain("+ @example-org/sdk-a :: A.options.zorbKey :: zorb");
  });

  it("the section is never removed: a head without the sdkNestedMembers property fails", () => {
    const root = committed(nestedMemberFloor({}));
    writeSubpathFloor(root, baseWithout);
    const r = checkNestedMembers(root, { VENDOR_TOKEN_BASE: "HEAD" });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain('the "sdkNestedMembers" section is removed');
  });

  it("a base without the sdkNestedMembers property is the one-time seed; a recorded entry may then be removed (shrink)", () => {
    const root = committed(baseWithout);
    writeSubpathFloor(root, recorded);
    const seeded = checkNestedMembers(root, { VENDOR_TOKEN_BASE: "HEAD" });
    expect(seeded.lines).toEqual([]);
    expect(seeded.ok).toBe(true);

    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "seed");
    writeFileSync(join(root, FIXTURE_SDK, "src/index.ts"), "export interface A { options: { id: string } }\n");
    writeSubpathFloor(root, nestedMemberFloor({}));
    const shrunk = checkNestedMembers(root, { VENDOR_TOKEN_BASE: "HEAD" });
    expect(shrunk.lines).toEqual([]);
    expect(shrunk.ok).toBe(true);
  });
});

describe("sdk-nested-member-with-extension-word stage 7 — the real tree (cinatra#4875)", () => {
  it("passes on the real SDK with the record committed (seeded empty) and reads inner literals under interface and type-alias members", () => {
    const result = gateFn("checkSdkNestedMembers")(REPO_ROOT_4875, { env: {} });
    expect(result.lines).toEqual([]);
    expect(result.ok).toBe(true);
    // The scan reaches the real inner literals: with probe words it reads their members.
    expect(Object.keys(gateFn("scanSdkNestedMemberNames")(REPO_ROOT_4875, ["object", "connector"]))).toEqual(
      expect.arrayContaining([
        "@cinatra-ai/sdk-extensions :: ArtifactRendererProps.artifact.objectType",
        "@cinatra-ai/sdk-extensions :: ExtensionToolboxBuildContext.connectorInstancePin.connectorKey",
      ]),
    );
  });
});

// ---------------------------------------------------------------------------
// Stage 8 (cinatra#4875): the member names of the object type literal that is
// the element of an array written directly as the type of a member that stage
// 3 or stage 4 reads (`{ ... }[]`, `readonly { ... }[]`, `Array<{ ... }>`,
// `ReadonlyArray<{ ... }>`).
// ---------------------------------------------------------------------------

const ARRAY_ELEMENT_REASON = "A fixture array element member recorded with a reason for the test of this stage.";
const arrayElementFloor = (sdkArrayElementMembers) => ({
  ...nestedMemberFloor({}),
  sdkArrayElementMembers,
});
const arrayElementTree = ({ files, sdkArrayElementMembers = {}, baseline }) =>
  makeSdkTree({ exportsMap: { ".": "./src/index.ts" }, files, baseline: baseline ?? arrayElementFloor(sdkArrayElementMembers) });
const scanArrayElements = (root, words = ["zorb", "quill", "zorbnet"]) =>
  gateFn("scanSdkArrayElementMemberNames")(root, words, { packages: [FIXTURE_SDK] });
const checkArrayElements = (root, env = {}) => gateFn("checkSdkArrayElementMembers")(root, { env, packages: [FIXTURE_SDK] });

describe("sdk-array-element-member-with-extension-word stage 8 — the members of an array's element literal written directly as a member's type are read (cinatra#4875)", () => {
  it("each accepted array form under an interface property, a class property and a type-alias property is read, keyed by the export, the member and the inner member", () => {
    const root = arrayElementTree({
      files: {
        "src/index.ts": `export * from "./shapes";\nexport type { Inner as Renamed } from "./inner";\n`,
        "src/shapes.ts": [
          "export interface Lists {",
          "  plain: string;",
          "  items: { zorbKey: string; sendQuill(): void }[];",
          "  rows?: Array<{ zorbNetHost: string }>;",
          "  readonly frozen: ReadonlyArray<{ quillMode: string }>;",
          "  fixed: readonly { zorbFixed: string }[];",
          "}",
          "export class Holder { entries: { quillEntry: string }[] = []; }",
          "export type Alias = { id: string; settings: Array<{ zorbId: number }>; 'quoted-key': { quillValue: string }[]; ro: readonly { quillRo: string }[]; list: ReadonlyArray<{ zorbList: string }> };",
          "",
        ].join("\n"),
        "src/inner.ts": "export interface Inner { inner: Array<{ quillField: string }> }\n",
      },
    });
    expect(scanArrayElements(root)).toEqual({
      "@example-org/sdk-a :: Alias.list[].zorbList": ["zorb"],
      "@example-org/sdk-a :: Alias.quoted-key[].quillValue": ["quill"],
      "@example-org/sdk-a :: Alias.ro[].quillRo": ["quill"],
      "@example-org/sdk-a :: Alias.settings[].zorbId": ["zorb"],
      "@example-org/sdk-a :: Holder.entries[].quillEntry": ["quill"],
      "@example-org/sdk-a :: Lists.fixed[].zorbFixed": ["zorb"],
      "@example-org/sdk-a :: Lists.frozen[].quillMode": ["quill"],
      "@example-org/sdk-a :: Lists.items[].sendQuill": ["quill"],
      "@example-org/sdk-a :: Lists.items[].zorbKey": ["zorb"],
      "@example-org/sdk-a :: Lists.rows[].zorbNetHost": ["zorb", "zorbnet"],
      "@example-org/sdk-a :: Renamed.inner[].quillField": ["quill"],
    });
  });

  it("a neutral inner name, a word inside a longer word, and the outer member's and the export's own names are not findings", () => {
    const root = arrayElementTree({
      files: {
        "src/index.ts": [
          "export interface ZorbLists { zorbItems: { id: string; zorbaDance: string; unzorbed(): void }[] }",
          "export type QuillAlias = { quillRows: Array<{ name: string }> };",
          "",
        ].join("\n"),
      },
    });
    expect(scanArrayElements(root)).toEqual({});
  });

  it("an inner string literal name is read by its text, a computed name of a string literal type by its value; an inner index signature is skipped", () => {
    const root = arrayElementTree({
      files: {
        "src/index.ts": [
          `export const ZORB_SEND = "zorb-send";`,
          `export interface Caps { caps: Array<{ "quill-id": string; [ZORB_SEND]: number; [key: string]: unknown }> }`,
          "",
        ].join("\n"),
      },
    });
    expect(scanArrayElements(root)).toEqual({
      "@example-org/sdk-a :: Caps.caps[].quill-id": ["quill"],
      "@example-org/sdk-a :: Caps.caps[].zorb-send": ["zorb"],
    });
  });

  it("unions, nested arrays, tuples, parenthesized elements, other generics, qualified or aliased Array names, method literals and literals inside the element are not read and are no error (Next stage)", () => {
    const root = arrayElementTree({
      files: {
        "src/index.ts": [
          "type List<T> = T[];",
          "export interface Away {",
          "  maybe: { zorbA: string; (): void }[] | null;",
          "  either: Array<{ zorbB: string; (): void }> | undefined;",
          "  nested: { zorbC: string; (): void }[][];",
          "  nestedGeneric: Array<Array<{ zorbD: string; (): void }>>;",
          "  tuple: [{ zorbE: string; (): void }];",
          "  paren: ({ zorbF: string; (): void })[];",
          "  promised: Promise<{ zorbG: string; (): void }>;",
          "  wrapped: Readonly<{ zorbH: string; (): void }>;",
          "  set: Set<{ zorbI: string; (): void }>;",
          "  qualified: globalThis.Array<{ zorbJ: string; (): void }>;",
          "  aliased: List<{ zorbK: string; (): void }>;",
          "  get(): { zorbL: string; (): void }[];",
          "  put(arg: Array<{ zorbM: string; (): void }>): void;",
          "  deep: { rows: { zorbN: string; (): void }[]; meta: { quillN: string; (): void } }[];",
          "}",
          "export type AwayAlias = { maybe: Array<{ quillO: string; (): void }> | null; deep: Array<{ level: Array<{ zorbP: string; (): void }> }> };",
          "",
        ].join("\n"),
      },
    });
    expect(scanArrayElements(root)).toEqual({});
  });

  it("array members inside union and intersection operand literals (stages 5 and 6) are not a source, even with a refused form inside (Next stage)", () => {
    const root = arrayElementTree({
      files: {
        "src/index.ts": [
          "type Base = { id: string };",
          "export type U = { items: { zorbU: string; (): void }[] } | null;",
          "export type I = Base & { items: Array<{ quillI: string; (): void }> };",
          "",
        ].join("\n"),
      },
    });
    expect(scanArrayElements(root)).toEqual({});
  });

  it("a literal written directly as the member's type stays stage 7's only and is not read twice; stage 7 does not read the array element", () => {
    const root = arrayElementTree({
      files: {
        "src/index.ts": [
          "export interface A { options: { zorbA: string }; items: { zorbItem: string }[] }",
          "export type B = { meta: { zorbB: string }; rows: Array<{ zorbRow: string }> };",
          "",
        ].join("\n"),
      },
    });
    expect(scanNestedMembers(root)).toEqual({
      "@example-org/sdk-a :: A.options.zorbA": ["zorb"],
      "@example-org/sdk-a :: B.meta.zorbB": ["zorb"],
    });
    expect(scanArrayElements(root)).toEqual({
      "@example-org/sdk-a :: A.items[].zorbItem": ["zorb"],
      "@example-org/sdk-a :: B.rows[].zorbRow": ["zorb"],
    });
    expect(scanMembers(root)).toEqual({});
    expect(scanTypeMembers(root)).toEqual({});
  });

  it("a new element member named with a pack word fails under its own class and section; a recorded one passes; stale and unreasoned entries fail", () => {
    expect(gate.SDK_ARRAY_ELEMENT_MEMBER_CLASS).toBe("sdk-array-element-member-with-extension-word");
    const files = { "src/index.ts": "export interface A { items: { zorbKey: string }[] }\n" };
    const fresh = checkArrayElements(arrayElementTree({ files }));
    expect(fresh.ok).toBe(false);
    expect(fresh.lines.join("\n")).toContain("sdk-array-element-member-with-extension-word");
    expect(fresh.lines.join("\n")).toContain("+ @example-org/sdk-a :: A.items[].zorbKey (zorb)");

    // Recorded in the section of an earlier stage is not recorded for this class.
    for (const other of ["sdkNestedMembers", "sdkIntersectionMembers", "sdkUnionMembers", "sdkTypeMembers", "sdkMembers"]) {
      const wrongSection = checkArrayElements(
        arrayElementTree({
          files,
          baseline: { ...arrayElementFloor({}), [other]: { "@example-org/sdk-a :: A.items[].zorbKey :: zorb": ARRAY_ELEMENT_REASON } },
        }),
      );
      expect(wrongSection.ok).toBe(false);
    }

    const good = checkArrayElements(
      arrayElementTree({ files, sdkArrayElementMembers: { "@example-org/sdk-a :: A.items[].zorbKey :: zorb": ARRAY_ELEMENT_REASON } }),
    );
    expect(good.lines).toEqual([]);
    expect(good.ok).toBe(true);

    const stale = checkArrayElements(
      arrayElementTree({
        files,
        sdkArrayElementMembers: {
          "@example-org/sdk-a :: A.items[].zorbKey :: zorb": ARRAY_ELEMENT_REASON,
          "@example-org/sdk-a :: A.items[].quillGone :: quill": ARRAY_ELEMENT_REASON,
        },
      }),
    );
    expect(stale.ok).toBe(false);
    expect(stale.lines.join("\n")).toContain('stale "sdkArrayElementMembers"');
    expect(stale.lines.join("\n")).toContain("- @example-org/sdk-a :: A.items[].quillGone :: quill");

    const bare = checkArrayElements(
      arrayElementTree({ files, sdkArrayElementMembers: { "@example-org/sdk-a :: A.items[].zorbKey :: zorb": "ok" } }),
    );
    expect(bare.ok).toBe(false);
    expect(bare.lines.join("\n")).toContain("! @example-org/sdk-a :: A.items[].zorbKey :: zorb");
  });
});

describe("sdk-array-element-member-with-extension-word stage 8 — an element member form the rule does not read fails as a scanner error (cinatra#4875)", () => {
  for (const [title, source, member] of [
    ["a call signature", "export interface W { opts: { (a: string): void }[] }", "CallSignature"],
    ["a get accessor signature", "export type W = { opts: Array<{ get zorbValue(): string }> };", "zorbValue"],
    ["a numeric member name", "export interface W { opts: readonly { 42: string }[] }", "42"],
    ["a computed name of no string literal type", "declare const k: string;\nexport interface W { opts: ReadonlyArray<{ [k]: string }> }", "[k]"],
    ["a computed name of a unique symbol type", "declare const b: unique symbol;\nexport type W = { opts: { readonly [b]: true }[] };", "[b]"],
  ]) {
    it(`${title} is "member form not read yet", naming the export, the member and the inner member`, () => {
      const root = arrayElementTree({ files: { "src/index.ts": `${source}\n` } });
      expect(() => scanArrayElements(root)).toThrow(`member form not read yet: @example-org/sdk-a :: W.opts[] (${member})`);
    });
  }
});

describe("sdk-array-element-member-with-extension-word stage 8 — the record only shrinks against the base (cinatra#4875)", () => {
  const files = { "src/index.ts": "export interface A { items: Array<{ zorbKey: string }> }\n" };
  const recorded = arrayElementFloor({ "@example-org/sdk-a :: A.items[].zorbKey :: zorb": ARRAY_ELEMENT_REASON });
  const baseWithout = nestedMemberFloor({});
  const committed = (baseline) => {
    const root = arrayElementTree({ files, baseline });
    git(root, "init", "-q", "-b", "main");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base");
    return root;
  };

  it("an element member added to the record in the same change is refused against the base", () => {
    const root = committed(arrayElementFloor({}));
    writeSubpathFloor(root, recorded);
    const r = checkArrayElements(root, { VENDOR_TOKEN_BASE: "HEAD" });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain("+ @example-org/sdk-a :: A.items[].zorbKey :: zorb");
  });

  it("the section is never removed: a head without the sdkArrayElementMembers property fails", () => {
    const root = committed(arrayElementFloor({}));
    writeSubpathFloor(root, baseWithout);
    const r = checkArrayElements(root, { VENDOR_TOKEN_BASE: "HEAD" });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain('the "sdkArrayElementMembers" section is removed');
  });

  it("a base without the sdkArrayElementMembers property is the one-time seed; a recorded entry may then be removed (shrink)", () => {
    const root = committed(baseWithout);
    writeSubpathFloor(root, recorded);
    const seeded = checkArrayElements(root, { VENDOR_TOKEN_BASE: "HEAD" });
    expect(seeded.lines).toEqual([]);
    expect(seeded.ok).toBe(true);

    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "seed");
    writeFileSync(join(root, FIXTURE_SDK, "src/index.ts"), "export interface A { items: Array<{ id: string }> }\n");
    writeSubpathFloor(root, arrayElementFloor({}));
    const shrunk = checkArrayElements(root, { VENDOR_TOKEN_BASE: "HEAD" });
    expect(shrunk.lines).toEqual([]);
    expect(shrunk.ok).toBe(true);
  });
});

describe("sdk-array-element-member-with-extension-word stage 8 — the real tree (cinatra#4875)", () => {
  it("passes on the real SDK with the record committed (seeded empty) and reads element literals of both array forms", () => {
    const result = gateFn("checkSdkArrayElementMembers")(REPO_ROOT_4875, { env: {} });
    expect(result.lines).toEqual([]);
    expect(result.ok).toBe(true);
    // The scan reaches the real element literals: with probe words it reads their members.
    expect(Object.keys(gateFn("scanSdkArrayElementMemberNames")(REPO_ROOT_4875, ["label", "name"]))).toEqual(
      expect.arrayContaining([
        "@cinatra-ai/sdk-extensions :: LlmProviderSurface.serviceTierOptions[].label",
        "@cinatra-ai/sdk-ui/access/scope :: FlatAccessAvailableScopes.teams[].name",
      ]),
    );
  });
});

// ---------------------------------------------------------------------------
// Stage 9 (cinatra#4875): the member names of the object type literal written
// directly as the type of a parameter of a method signature, or of a property
// whose type is directly a function type, that stage 3 or stage 4 reads.
// ---------------------------------------------------------------------------

const PARAMETER_REASON = "A fixture parameter member recorded with a reason for the test of this stage.";
const parameterFloor = (sdkParameterMembers) => ({
  ...arrayElementFloor({}),
  sdkParameterMembers,
});
const parameterTree = ({ files, sdkParameterMembers = {}, baseline }) =>
  makeSdkTree({ exportsMap: { ".": "./src/index.ts" }, files, baseline: baseline ?? parameterFloor(sdkParameterMembers) });
const scanParameters = (root, words = ["zorb", "quill", "zorbnet"]) =>
  gateFn("scanSdkParameterMemberNames")(root, words, { packages: [FIXTURE_SDK] });
const checkParameters = (root, env = {}) => gateFn("checkSdkParameterMembers")(root, { env, packages: [FIXTURE_SDK] });

describe("sdk-parameter-member-with-extension-word stage 9 — the members of a parameter's object literal type are read (cinatra#4875)", () => {
  it("a parameter literal under an interface method, a type-alias method, an interface, class and alias function-typed property and a destructured parameter is read, keyed by the export, the member, the parameter position and the inner member", () => {
    const root = parameterTree({
      files: {
        "src/index.ts": `export * from "./shapes";\nexport type { Inner as Renamed } from "./inner";\n`,
        "src/shapes.ts": [
          "export interface Mailer {",
          "  plain: string;",
          "  send(msg: string, opts?: { zorbKey: string; sendQuill(): void }): void;",
          "  findReply(opts: { recipientZorb: string; 'quoted-key': string }): Promise<void>;",
          "  readonly onEvent: (event: { zorbNetHost: string }) => void;",
          "  maybe?: (a: number, { quillMode }: { quillMode: string }) => void;",
          "}",
          "export class Holder { handler: (input: { quillEntry: string }) => void = () => {}; }",
          "export type Alias = { id: string; build(input: string, opts?: { zorbId: number }): void; run: (cfg: { quillRun: string }) => void };",
          "",
        ].join("\n"),
        "src/inner.ts": "export interface Inner { inner(arg: { quillField: string }): void }\n",
      },
    });
    expect(scanParameters(root)).toEqual({
      "@example-org/sdk-a :: Alias.build(#1).zorbId": ["zorb"],
      "@example-org/sdk-a :: Alias.run(#0).quillRun": ["quill"],
      "@example-org/sdk-a :: Holder.handler(#0).quillEntry": ["quill"],
      "@example-org/sdk-a :: Mailer.findReply(#0).recipientZorb": ["zorb"],
      "@example-org/sdk-a :: Mailer.maybe(#1).quillMode": ["quill"],
      "@example-org/sdk-a :: Mailer.onEvent(#0).zorbNetHost": ["zorb", "zorbnet"],
      "@example-org/sdk-a :: Mailer.send(#1).sendQuill": ["quill"],
      "@example-org/sdk-a :: Mailer.send(#1).zorbKey": ["zorb"],
      "@example-org/sdk-a :: Renamed.inner(#0).quillField": ["quill"],
    });
  });

  it("each declared signature of an overload set is read; a key found in several is one finding; a renamed parameter keeps its key", () => {
    const root = parameterTree({
      files: {
        "src/index.ts": [
          "export interface O {",
          "  get(opts: { zorbA: string }): void;",
          "  get(renamed: { zorbA: string; quillB: string }): void;",
          "  get(first: string, second: { zorbC: string }): void;",
          "}",
          "",
        ].join("\n"),
      },
    });
    expect(scanParameters(root)).toEqual({
      "@example-org/sdk-a :: O.get(#0).quillB": ["quill"],
      "@example-org/sdk-a :: O.get(#0).zorbA": ["zorb"],
      "@example-org/sdk-a :: O.get(#1).zorbC": ["zorb"],
    });
  });

  it("a neutral inner name, a word inside a longer word, the parameter's, the method's and the export's own names are not findings", () => {
    const root = parameterTree({
      files: {
        "src/index.ts": [
          "export interface ZorbService { sendZorb(zorbOpts: { id: string; zorbaDance: string; unzorbed(): void }): void }",
          "export type QuillAlias = { quillRun: (quillArg: { name: string }) => void };",
          "",
        ].join("\n"),
      },
    });
    expect(scanParameters(root)).toEqual({});
  });

  it("an inner string literal name is read by its text, a computed name of a string literal type by its value; an inner index signature is skipped", () => {
    const root = parameterTree({
      files: {
        "src/index.ts": [
          `export const ZORB_SEND = "zorb-send";`,
          `export interface Caps { set(caps: { "quill-id": string; [ZORB_SEND]: number; [key: string]: unknown }): void }`,
          "",
        ].join("\n"),
      },
    });
    expect(scanParameters(root)).toEqual({
      "@example-org/sdk-a :: Caps.set(#0).quill-id": ["quill"],
      "@example-org/sdk-a :: Caps.set(#0).zorb-send": ["zorb"],
    });
  });

  it("return types, arrays, unions and generics of literals, parenthesized and nested function types, literals inside the parameter literal, an unannotated pattern and parameter names are not read and are no error (Next stage)", () => {
    const root = parameterTree({
      files: {
        "src/index.ts": [
          "export interface Away {",
          "  ret(): { zorbA: string; (): void };",
          "  retPromise(): Promise<{ zorbB: string; (): void }>;",
          "  retArray(): Promise<Array<{ zorbC: string; (): void }>>;",
          "  arr(rows: { zorbD: string; (): void }[]): void;",
          "  arrGeneric(rows: Array<{ zorbE: string; (): void }>): void;",
          "  union(opts: { zorbF: string; (): void } | null): void;",
          "  partial(opts: Partial<{ zorbG: string; (): void }>): void;",
          "  paren(opts: ({ zorbH: string; (): void })): void;",
          "  deep(opts: { inner: { zorbI: string; (): void }; rows: { quillI: string; (): void }[] }): void;",
          "  callback(cb: (event: { zorbJ: string; (): void }) => void): void;",
          "  zorbParam(zorbName: string): void;",
          "  unannotated({ zorbN }): void;",
          "  parenFn: ((opts: { zorbK: string; (): void }) => void);",
          "  fnUnion: ((opts: { zorbL: string; (): void }) => void) | undefined;",
          "  fnReturn: () => { zorbM: string; (): void };",
          "  plainLiteral: { zorbOuter: string };",
          "}",
          "export type AwayAlias = { ret(): { quillO: string; (): void }; arr(rows: Array<{ quillP: string; (): void }>): void };",
          "",
        ].join("\n"),
      },
    });
    expect(scanParameters(root)).toEqual({});
  });

  it("methods and function-typed properties inside union and intersection operand literals (stages 5 and 6) are not a source, even with a refused form inside (Next stage)", () => {
    const root = parameterTree({
      files: {
        "src/index.ts": [
          "type Base = { id: string };",
          "export type U = { send(opts: { zorbU: string; (): void }): void } | null;",
          "export type I = Base & { run: (opts: { quillI: string; (): void }) => void };",
          "",
        ].join("\n"),
      },
    });
    expect(scanParameters(root)).toEqual({});
  });

  it("class methods stay refused by stage 3's reader; stages 7 and 8 do not read a parameter literal", () => {
    const klass = parameterTree({ files: { "src/index.ts": "export class K { send(opts: { zorbA: string }): void {} }\n" } });
    expect(() => scanParameters(klass)).toThrow("member form not read yet: @example-org/sdk-a :: K (send)");

    const root = parameterTree({
      files: { "src/index.ts": "export interface A { send(opts: { zorbA: string }): void; run: (opts: { zorbB: string }) => void }\n" },
    });
    expect(scanNestedMembers(root)).toEqual({});
    expect(scanArrayElements(root)).toEqual({});
    expect(scanParameters(root)).toEqual({
      "@example-org/sdk-a :: A.run(#0).zorbB": ["zorb"],
      "@example-org/sdk-a :: A.send(#0).zorbA": ["zorb"],
    });
  });

  it("a new parameter member named with a pack word fails under its own class and section; a recorded one passes; stale and unreasoned entries fail", () => {
    expect(gate.SDK_PARAMETER_MEMBER_CLASS).toBe("sdk-parameter-member-with-extension-word");
    const files = { "src/index.ts": "export interface A { send(opts: { zorbKey: string }): void }\n" };
    const fresh = checkParameters(parameterTree({ files }));
    expect(fresh.ok).toBe(false);
    expect(fresh.lines.join("\n")).toContain("sdk-parameter-member-with-extension-word");
    expect(fresh.lines.join("\n")).toContain("+ @example-org/sdk-a :: A.send(#0).zorbKey (zorb)");

    // Recorded in the section of an earlier stage is not recorded for this class.
    for (const other of [
      "sdkArrayElementMembers",
      "sdkNestedMembers",
      "sdkIntersectionMembers",
      "sdkUnionMembers",
      "sdkTypeMembers",
      "sdkMembers",
    ]) {
      const wrongSection = checkParameters(
        parameterTree({
          files,
          baseline: { ...parameterFloor({}), [other]: { "@example-org/sdk-a :: A.send(#0).zorbKey :: zorb": PARAMETER_REASON } },
        }),
      );
      expect(wrongSection.ok).toBe(false);
    }

    const good = checkParameters(
      parameterTree({ files, sdkParameterMembers: { "@example-org/sdk-a :: A.send(#0).zorbKey :: zorb": PARAMETER_REASON } }),
    );
    expect(good.lines).toEqual([]);
    expect(good.ok).toBe(true);

    const stale = checkParameters(
      parameterTree({
        files,
        sdkParameterMembers: {
          "@example-org/sdk-a :: A.send(#0).zorbKey :: zorb": PARAMETER_REASON,
          "@example-org/sdk-a :: A.send(#0).quillGone :: quill": PARAMETER_REASON,
        },
      }),
    );
    expect(stale.ok).toBe(false);
    expect(stale.lines.join("\n")).toContain('stale "sdkParameterMembers"');
    expect(stale.lines.join("\n")).toContain("- @example-org/sdk-a :: A.send(#0).quillGone :: quill");

    const bare = checkParameters(
      parameterTree({ files, sdkParameterMembers: { "@example-org/sdk-a :: A.send(#0).zorbKey :: zorb": "ok" } }),
    );
    expect(bare.ok).toBe(false);
    expect(bare.lines.join("\n")).toContain("! @example-org/sdk-a :: A.send(#0).zorbKey :: zorb");
  });
});

describe("sdk-parameter-member-with-extension-word stage 9 — a parameter member form the rule does not read fails as a scanner error (cinatra#4875)", () => {
  for (const [title, source, label, member] of [
    ["a call signature", "export interface W { m(opts: { (a: string): void }): void }", "W.m(opts)", "CallSignature"],
    ["a get accessor signature", "export type W = { m(opts: { get zorbValue(): string }): void };", "W.m(opts)", "zorbValue"],
    ["a numeric member name", "export interface W { m: (opts: { 42: string }) => void }", "W.m(opts)", "42"],
    ["a computed name of no string literal type", "declare const k: string;\nexport interface W { m(opts: { [k]: string }): void }", "W.m(opts)", "[k]"],
    ["a computed name of a unique symbol type", "declare const b: unique symbol;\nexport type W = { m(opts: { readonly [b]: true }): void };", "W.m(opts)", "[b]"],
    ["a form inside a destructured parameter", "export interface W { m(a: string, { x }: { x: string; (): void }): void }", "W.m(#1)", "CallSignature"],
  ]) {
    it(`${title} is "member form not read yet", naming the export, the method, the parameter and the inner member`, () => {
      const root = parameterTree({ files: { "src/index.ts": `${source}\n` } });
      expect(() => scanParameters(root)).toThrow(`member form not read yet: @example-org/sdk-a :: ${label} (${member})`);
    });
  }
});

describe("sdk-parameter-member-with-extension-word stage 9 — the record only shrinks against the base (cinatra#4875)", () => {
  const files = { "src/index.ts": "export interface A { send(opts: { zorbKey: string }): void }\n" };
  const recorded = parameterFloor({ "@example-org/sdk-a :: A.send(#0).zorbKey :: zorb": PARAMETER_REASON });
  const baseWithout = arrayElementFloor({});
  const committed = (baseline) => {
    const root = parameterTree({ files, baseline });
    git(root, "init", "-q", "-b", "main");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base");
    return root;
  };

  it("a parameter member added to the record in the same change is refused against the base", () => {
    const root = committed(parameterFloor({}));
    writeSubpathFloor(root, recorded);
    const r = checkParameters(root, { VENDOR_TOKEN_BASE: "HEAD" });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain("+ @example-org/sdk-a :: A.send(#0).zorbKey :: zorb");
  });

  it("the section is never removed: a head without the sdkParameterMembers property fails", () => {
    const root = committed(parameterFloor({}));
    writeSubpathFloor(root, baseWithout);
    const r = checkParameters(root, { VENDOR_TOKEN_BASE: "HEAD" });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain('the "sdkParameterMembers" section is removed');
  });

  it("a base without the sdkParameterMembers property is the one-time seed; a recorded entry may then be removed (shrink)", () => {
    const root = committed(baseWithout);
    writeSubpathFloor(root, recorded);
    const seeded = checkParameters(root, { VENDOR_TOKEN_BASE: "HEAD" });
    expect(seeded.lines).toEqual([]);
    expect(seeded.ok).toBe(true);

    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "seed");
    writeFileSync(join(root, FIXTURE_SDK, "src/index.ts"), "export interface A { send(opts: { id: string }): void }\n");
    writeSubpathFloor(root, parameterFloor({}));
    const shrunk = checkParameters(root, { VENDOR_TOKEN_BASE: "HEAD" });
    expect(shrunk.lines).toEqual([]);
    expect(shrunk.ok).toBe(true);
  });
});

describe("sdk-parameter-member-with-extension-word stage 9 — the real tree (cinatra#4875)", () => {
  it("passes on the real SDK with the record committed (seeded from main) and records the reviewer's hit", () => {
    const result = gateFn("checkSdkParameterMembers")(REPO_ROOT_4875, { env: {} });
    expect(result.lines).toEqual([]);
    expect(result.ok).toBe(true);
    expect(Object.keys(result.found)).toEqual(
      expect.arrayContaining([
        "@cinatra-ai/sdk-extensions :: EmailConnector.findReply(#0).recipientEmail",
        "@cinatra-ai/sdk-extensions/email-contract :: EmailConnector.findReply(#0).recipientEmail",
      ]),
    );
    const recorded = JSON.parse(readFileSync(join(REPO_ROOT_4875, "scripts/audit/vendor-token-core-gate.baseline.json"), "utf8"))
      .sdkParameterMembers;
    expect(Object.keys(recorded)).toHaveLength(12);
  });
});

// ---------------------------------------------------------------------------
// Stage 10, the last round (cinatra#4875): return literals, literals nested in
// a parameter literal, union-literal properties and parameter names, each its
// own class and section.
// ---------------------------------------------------------------------------

const LAST_ROUND_REASON = "A fixture last-round entry recorded with a reason for the test of this stage.";
const LAST_ROUND_SECTIONS = ["sdkReturnMembers", "sdkParameterNestedMembers", "sdkUnionLiteralMembers", "sdkParameterNames"];
const lastRoundFloor = (sections = {}) => ({
  ...parameterFloor({}),
  ...Object.fromEntries(LAST_ROUND_SECTIONS.map((s) => [s, {}])),
  ...sections,
});
const lastRoundTree = ({ files, sections, baseline }) =>
  makeSdkTree({ exportsMap: { ".": "./src/index.ts" }, files, baseline: baseline ?? lastRoundFloor(sections) });
const lastRoundScan = (fn) => (root, words = ["zorb", "quill", "zorbnet"]) => gateFn(fn)(root, words, { packages: [FIXTURE_SDK] });
const scanReturns = lastRoundScan("scanSdkReturnMemberNames");
const scanParamNested = lastRoundScan("scanSdkParameterNestedMemberNames");
const scanUnionLiterals = lastRoundScan("scanSdkUnionLiteralMemberNames");
const scanParamNames = lastRoundScan("scanSdkParameterNames");
const oneFile = (text) => lastRoundTree({ files: { "src/index.ts": text } });

describe("sdk-return-member-with-extension-word stage 10 — the members of the literals a return type reaches by the exact grammar are read (cinatra#4875)", () => {
  it("each accepted shape (a literal, Promise, Array, ReadonlyArray, T[], a literal-null-undefined union, Record, and their nestings) under every signature source is read", () => {
    const root = oneFile(
      [
        "export interface R {",
        "  lit(): { zorbA: string };",
        "  prom(): Promise<{ zorbB: string }>;",
        "  promArr(): Promise<Array<{ zorbC: string }>>;",
        "  promBrackets(): Promise<{ zorbD: string }[]>;",
        "  promRo(): Promise<ReadonlyArray<{ zorbE: string }>>;",
        "  arr(): Array<{ zorbF: string }>;",
        "  brackets(): { zorbG: string }[];",
        "  promUnion(): Promise<{ zorbH: string } | null>;",
        "  union(): { zorbI: string } | { quillI: string; zorbI: string } | undefined;",
        "  promRecord(): Promise<Record<string, { zorbJ: string } | null>>;",
        "  record(): Record<string, { zorbK: string }>;",
        "  readonly fn: () => Promise<{ zorbL: string }>;",
        "}",
        "export class C { handler: () => { quillM: string } = () => ({ quillM: '' }); }",
        "export type T = { get(): Promise<{ 'quill-n': string }>; run: () => Array<{ zorbO: string }> };",
        "",
      ].join("\n"),
    );
    expect(scanReturns(root)).toEqual({
      "@example-org/sdk-a :: C.handler().quillM": ["quill"],
      "@example-org/sdk-a :: R.arr().zorbF": ["zorb"],
      "@example-org/sdk-a :: R.brackets().zorbG": ["zorb"],
      "@example-org/sdk-a :: R.fn().zorbL": ["zorb"],
      "@example-org/sdk-a :: R.lit().zorbA": ["zorb"],
      "@example-org/sdk-a :: R.prom().zorbB": ["zorb"],
      "@example-org/sdk-a :: R.promArr().zorbC": ["zorb"],
      "@example-org/sdk-a :: R.promBrackets().zorbD": ["zorb"],
      "@example-org/sdk-a :: R.promRecord().zorbJ": ["zorb"],
      "@example-org/sdk-a :: R.promRo().zorbE": ["zorb"],
      "@example-org/sdk-a :: R.promUnion().zorbH": ["zorb"],
      "@example-org/sdk-a :: R.record().zorbK": ["zorb"],
      "@example-org/sdk-a :: R.union().quillI": ["quill"],
      "@example-org/sdk-a :: R.union().zorbI": ["zorb"],
      "@example-org/sdk-a :: T.get().quill-n": ["quill"],
      "@example-org/sdk-a :: T.run().zorbO": ["zorb"],
    });
  });

  it("a neutral member, a word inside a longer word and the method's and export's own names are not findings", () => {
    const root = oneFile("export interface ZorbSvc { getZorb(): Promise<{ id: string; zorbaDance: string; unzorbed(): void }> }\n");
    expect(scanReturns(root)).toEqual({});
  });

  it("every other return shape is not read and is no error, even with a refused form inside (Next stage)", () => {
    const bad = "zorbX: string; (): void";
    const root = oneFile(
      [
        "type B = { id: string };",
        "export interface Away {",
        `  mixed(): { ${bad} } | string;`,
        `  ref(): { ${bad} } | B;`,
        `  arrUnion(): Array<{ ${bad} } | null>;`,
        `  promProm(): Promise<Promise<{ ${bad} }>>;`,
        `  ro(): Readonly<{ ${bad} }>;`,
        `  partial(): Promise<Partial<{ ${bad} }>>;`,
        `  nested(): { ${bad} }[][];`,
        `  nestedGeneric(): Promise<Array<Array<{ ${bad} }>>>;`,
        `  roOp(): readonly { ${bad} }[];`,
        `  paren(): ({ ${bad} });`,
        `  inter(): { ${bad} } & B;`,
        `  recordArr(): Record<string, Array<{ ${bad} }>>;`,
        `  map(): Map<string, { ${bad} }>;`,
        `  qualified(): globalThis.Promise<{ ${bad} }>;`,
        `  fn(): () => { ${bad} };`,
        "  deep(): { inner: { quillDeep: string; (): void } };",
        "}",
        "",
      ].join("\n"),
    );
    expect(scanReturns(root)).toEqual({});
  });

  it("a return literal is read by this class only; a parameter literal is not read here, nor a return literal by stages 7 to 9", () => {
    const root = oneFile("export interface A { send(opts: { zorbP: string }): Promise<{ zorbR: string }>; field: { zorbF: string } }\n");
    expect(scanReturns(root)).toEqual({ "@example-org/sdk-a :: A.send().zorbR": ["zorb"] });
    expect(scanParameters(root)).toEqual({ "@example-org/sdk-a :: A.send(#0).zorbP": ["zorb"] });
    expect(scanNestedMembers(root)).toEqual({ "@example-org/sdk-a :: A.field.zorbF": ["zorb"] });
    expect(scanArrayElements(root)).toEqual({});
    expect(scanParamNested(root)).toEqual({});
    expect(scanUnionLiterals(root)).toEqual({});
  });

  for (const [title, source, member] of [
    ["a call signature", "export interface W { m(): Promise<{ (a: string): void }> }", "CallSignature"],
    ["a get accessor signature", "export type W = { m(): { get zorbValue(): string } | null };", "zorbValue"],
    ["a numeric member name", "export interface W { m: () => Array<{ 42: string }> }", "42"],
  ]) {
    it(`${title} inside a reached literal is "member form not read yet", naming the export and the method`, () => {
      expect(() => scanReturns(oneFile(`${source}\n`))).toThrow(`member form not read yet: @example-org/sdk-a :: W.m() (${member})`);
    });
  }
});

describe("sdk-parameter-nested-member-with-extension-word stage 10 — a literal one level inside a parameter literal is read (cinatra#4875)", () => {
  it("a property signature whose type is directly a literal, optional or not, under a method, a function-typed property and a destructured parameter, is read", () => {
    const root = oneFile(
      [
        "export interface N {",
        "  send(a: string, opts: { endUser?: { zorbMail: string; 'quill-x': string }; id: string }): void;",
        "  run: (cfg: { inner: { zorbNetHost: string } }) => void;",
        "  pick({ x }: { x: { quillPick: string } }): void;",
        "}",
        "",
      ].join("\n"),
    );
    expect(scanParamNested(root)).toEqual({
      "@example-org/sdk-a :: N.pick(#0).x.quillPick": ["quill"],
      "@example-org/sdk-a :: N.run(#0).inner.zorbNetHost": ["zorb", "zorbnet"],
      "@example-org/sdk-a :: N.send(#1).endUser.quill-x": ["quill"],
      "@example-org/sdk-a :: N.send(#1).endUser.zorbMail": ["zorb"],
    });
  });

  it("a neutral field and the outer member's own name are not findings; stage 9 keeps the first level only", () => {
    const root = oneFile("export interface N { send(opts: { zorbUser: { id: string } }): void }\n");
    expect(scanParamNested(root)).toEqual({});
    expect(scanParameters(root)).toEqual({ "@example-org/sdk-a :: N.send(#0).zorbUser": ["zorb"] });
  });

  it("an array, union or generic of a literal, a method's literal, a second level and a literal in a return literal are not read and are no error (Next stage)", () => {
    const bad = "zorbX: string; (): void";
    const root = oneFile(
      [
        "export interface N {",
        `  send(opts: { rows: { ${bad} }[]; maybe: { ${bad} } | null; part: Partial<{ ${bad} }>; m(a: { ${bad} }): void; two: { three: { ${bad} } } }): void;`,
        `  get(): { inner: { ${bad} } };`,
        "}",
        "",
      ].join("\n"),
    );
    expect(scanParamNested(root)).toEqual({});
  });

  it('a refused form inside the nested literal is "member form not read yet", naming the export, the method, the parameter and the member', () => {
    const root = oneFile("export interface W { m(opts: { inner: { (): void } }): void }\n");
    expect(() => scanParamNested(root)).toThrow("member form not read yet: @example-org/sdk-a :: W.m(opts).inner (CallSignature)");
  });
});

describe("sdk-union-literal-member-with-extension-word stage 10 — the literal operands of a union-typed property are read (cinatra#4875)", () => {
  it("a union of literals with null or undefined under an interface, a class and a type-alias property is read; a name in two operands is one finding", () => {
    const root = oneFile(
      [
        "export interface U { end_user?: { display_name?: string | null; zorbMail?: string | null; [k: string]: unknown } | null }",
        "export class K { meta: { quillMeta: string } | undefined = undefined; }",
        "export type T = { pair: { zorbA: string } | { zorbA: string; quillB: string } | null | undefined };",
        "",
      ].join("\n"),
    );
    expect(scanUnionLiterals(root)).toEqual({
      "@example-org/sdk-a :: K.meta.quillMeta": ["quill"],
      "@example-org/sdk-a :: T.pair.quillB": ["quill"],
      "@example-org/sdk-a :: T.pair.zorbA": ["zorb"],
      "@example-org/sdk-a :: U.end_user.zorbMail": ["zorb"],
    });
  });

  it("a union with another operand, a direct literal, an array, a union alias and a method return are not read here and are no error (Next stage)", () => {
    const bad = "zorbX: string; (): void";
    const root = oneFile(
      [
        "type B = { id: string };",
        `export interface U { s: { ${bad} } | string; r: { ${bad} } | B; a: { ${bad} }[] | null; n: null | undefined; m(): { zorbM: string } | null }`,
        `export type Alias = { ${bad} } | null;`,
        "export interface D { direct: { zorbD: string } }",
        "",
      ].join("\n"),
    );
    expect(scanUnionLiterals(root)).toEqual({});
    expect(scanNestedMembers(root)).toEqual({ "@example-org/sdk-a :: D.direct.zorbD": ["zorb"] });
    expect(scanReturns(root)).toEqual({ "@example-org/sdk-a :: U.m().zorbM": ["zorb"] });
  });

  it("stage 7 does not read a union-typed property; stage 5 does not read a property union", () => {
    const root = oneFile("export interface U { x: { zorbX: string } | null }\nexport type V = { y: { zorbY: string } | null };\n");
    expect(scanNestedMembers(root)).toEqual({});
    expect(gateFn("scanSdkUnionMemberNames")(root, ["zorb"], { packages: [FIXTURE_SDK] })).toEqual({});
    expect(scanUnionLiterals(root)).toEqual({
      "@example-org/sdk-a :: U.x.zorbX": ["zorb"],
      "@example-org/sdk-a :: V.y.zorbY": ["zorb"],
    });
  });

  it('a refused form inside a literal operand is "member form not read yet", naming the export and the member', () => {
    expect(() => scanUnionLiterals(oneFile("export interface W { x: { (): void } | null }\n"))).toThrow(
      "member form not read yet: @example-org/sdk-a :: W.x (CallSignature)",
    );
  });
});

describe("sdk-parameter-name-with-extension-word stage 10 — the names of the parameters of stage 9's signatures are read (cinatra#4875)", () => {
  it("a plain identifier parameter of a method, a function-typed property, a class property and an alias method is read; an overload set gives one finding", () => {
    const root = oneFile(
      [
        "export interface P {",
        "  get(zorbInstanceId: string): void;",
        "  get(zorbInstanceId: number, quillMode?: string): void;",
        "  run: (zorbNetHost: string) => void;",
        "}",
        "export class K { handler: (quillEntry: string) => void = () => {}; }",
        "export type T = { build(...zorbRest: string[]): void };",
        "",
      ].join("\n"),
    );
    expect(scanParamNames(root)).toEqual({
      "@example-org/sdk-a :: K.handler(quillEntry)": ["quill"],
      "@example-org/sdk-a :: P.get(quillMode)": ["quill"],
      "@example-org/sdk-a :: P.get(zorbInstanceId)": ["zorb"],
      "@example-org/sdk-a :: P.run(zorbNetHost)": ["zorb", "zorbnet"],
      "@example-org/sdk-a :: T.build(zorbRest)": ["zorb"],
    });
  });

  it("a destructuring pattern, a type parameter, a nested callback's parameter, a parameter literal's members and the method's own name are not read", () => {
    const root = oneFile(
      [
        "export interface ZorbSvc {",
        "  sendZorb({ zorbA }: { zorbA: string }, [quillB]: string[]): void;",
        "  gen<ZorbT>(id: ZorbT): void;",
        "  on(cb: (zorbEvent: string) => void): void;",
        "  idx: { [zorbKey: string]: string };",
        "}",
        "",
      ].join("\n"),
    );
    expect(scanParamNames(root)).toEqual({});
    expect(scanParameters(root)).toEqual({ "@example-org/sdk-a :: ZorbSvc.sendZorb(#0).zorbA": ["zorb"] });
  });
});

describe("stage 10 — each reading's own class and section: new, recorded, wrong section, stale, unreasoned (cinatra#4875)", () => {
  const READINGS = [
    ["sdkReturnMembers", "SDK_RETURN_MEMBER_CLASS", "sdk-return-member-with-extension-word", "checkSdkReturnMembers",
      "export interface A { get(): Promise<{ zorbKey: string }> }\n", "export interface A { get(): Promise<{ id: string }> }\n", "@example-org/sdk-a :: A.get().zorbKey"],
    ["sdkParameterNestedMembers", "SDK_PARAMETER_NESTED_MEMBER_CLASS", "sdk-parameter-nested-member-with-extension-word", "checkSdkParameterNestedMembers",
      "export interface A { send(opts: { inner: { zorbKey: string } }): void }\n", "export interface A { send(opts: { inner: { id: string } }): void }\n", "@example-org/sdk-a :: A.send(#0).inner.zorbKey"],
    ["sdkUnionLiteralMembers", "SDK_UNION_LITERAL_MEMBER_CLASS", "sdk-union-literal-member-with-extension-word", "checkSdkUnionLiteralMembers",
      "export interface A { x: { zorbKey: string } | null }\n", "export interface A { x: { id: string } | null }\n", "@example-org/sdk-a :: A.x.zorbKey"],
    ["sdkParameterNames", "SDK_PARAMETER_NAME_CLASS", "sdk-parameter-name-with-extension-word", "checkSdkParameterNames",
      "export interface A { send(zorbKey: string): void }\n", "export interface A { send(id: string): void }\n", "@example-org/sdk-a :: A.send(zorbKey)"],
  ];

  for (const [section, constName, className, checkName, source, neutral, key] of READINGS) {
    const check = (root, env = {}) => gateFn(checkName)(root, { env, packages: [FIXTURE_SDK] });
    const files = { "src/index.ts": source };
    const entry = `${key} :: zorb`;

    it(`${section}: a new finding fails under ${className}; a recorded one passes; stale and unreasoned entries fail`, () => {
      expect(gate[constName]).toBe(className);
      const fresh = check(lastRoundTree({ files }));
      expect(fresh.ok).toBe(false);
      expect(fresh.lines.join("\n")).toContain(className);
      expect(fresh.lines.join("\n")).toContain(`+ ${key} (zorb)`);

      for (const other of [...LAST_ROUND_SECTIONS.filter((s) => s !== section), "sdkParameterMembers", "sdkNestedMembers"]) {
        expect(check(lastRoundTree({ files, sections: { [other]: { [entry]: LAST_ROUND_REASON } } })).ok).toBe(false);
      }

      const good = check(lastRoundTree({ files, sections: { [section]: { [entry]: LAST_ROUND_REASON } } }));
      expect(good.lines).toEqual([]);
      expect(good.ok).toBe(true);

      const stale = check(lastRoundTree({ files: { "src/index.ts": neutral }, sections: { [section]: { [entry]: LAST_ROUND_REASON } } }));
      expect(stale.ok).toBe(false);
      expect(stale.lines.join("\n")).toContain(`stale "${section}"`);
      expect(stale.lines.join("\n")).toContain(`- ${entry}`);

      const bare = check(lastRoundTree({ files, sections: { [section]: { [entry]: "ok" } } }));
      expect(bare.ok).toBe(false);
      expect(bare.lines.join("\n")).toContain(`! ${entry}`);
    });

    it(`${section}: the record only shrinks against the base, is never removed, and is seeded once`, () => {
      const committed = (baseline) => {
        const root = lastRoundTree({ files, baseline });
        git(root, "init", "-q", "-b", "main");
        git(root, "add", "-A");
        git(root, "commit", "-q", "-m", "base");
        return root;
      };
      const recorded = lastRoundFloor({ [section]: { [entry]: LAST_ROUND_REASON } });
      const without = lastRoundFloor();
      delete without[section];

      const grown = committed(lastRoundFloor());
      writeSubpathFloor(grown, recorded);
      const g = check(grown, { VENDOR_TOKEN_BASE: "HEAD" });
      expect(g.ok).toBe(false);
      expect(g.lines.join("\n")).toContain(`+ ${entry}`);

      const removed = committed(lastRoundFloor());
      writeSubpathFloor(removed, without);
      const r = check(removed, { VENDOR_TOKEN_BASE: "HEAD" });
      expect(r.ok).toBe(false);
      expect(r.lines.join("\n")).toContain(`the "${section}" section is removed`);

      const seed = committed(without);
      writeSubpathFloor(seed, recorded);
      const s = check(seed, { VENDOR_TOKEN_BASE: "HEAD" });
      expect(s.lines).toEqual([]);
      expect(s.ok).toBe(true);
      git(seed, "add", "-A");
      git(seed, "commit", "-q", "-m", "seed");
      writeFileSync(join(seed, FIXTURE_SDK, "src/index.ts"), neutral);
      writeSubpathFloor(seed, lastRoundFloor());
      const shrunk = check(seed, { VENDOR_TOKEN_BASE: "HEAD" });
      expect(shrunk.lines).toEqual([]);
      expect(shrunk.ok).toBe(true);
    });
  }
});

describe("stage 10 — the real tree (cinatra#4875)", () => {
  it("passes on the real SDK with each section committed (seeded from main) and reads the surveyed findings", () => {
    const recordedDoc = JSON.parse(readFileSync(join(REPO_ROOT_4875, "scripts/audit/vendor-token-core-gate.baseline.json"), "utf8"));
    for (const [checkName, section, keys, count] of [
      ["checkSdkReturnMembers", "sdkReturnMembers", [
        "@cinatra-ai/sdk-extensions :: HostWordPressContentService.createDraft().wordpressPostId",
        "@cinatra-ai/sdk-extensions :: HostLinkedInConnectionService.listDestinations().linkedinAccountId",
        "@cinatra-ai/sdk-extensions :: EmailConnector.listFromAddresses().email",
        "@cinatra-ai/sdk-extensions :: HostNangoPort.getPrimarySavedConnection().email",
        "@cinatra-ai/sdk-extensions :: HostNangoPort.getPrimarySavedConnections().email",
        "@cinatra-ai/sdk-extensions :: GoogleOAuthConnectionProvider.getStatus().accountEmail",
      ], 12],
      ["checkSdkParameterNestedMembers", "sdkParameterNestedMembers", ["@cinatra-ai/sdk-extensions :: NangoSystemSurface.importNangoConnection(#0).endUser.email"], 1],
      ["checkSdkUnionLiteralMembers", "sdkUnionLiteralMembers", ["@cinatra-ai/sdk-extensions :: NangoConnectionDetails.end_user.email"], 1],
      ["checkSdkParameterNames", "sdkParameterNames", ["@cinatra-ai/sdk-extensions :: BlogSystemProvider.getWordPressContentConverter(wordpressInstanceId)"], 1],
    ]) {
      const result = gateFn(checkName)(REPO_ROOT_4875, { env: {} });
      expect(result.lines).toEqual([]);
      expect(result.ok).toBe(true);
      expect(Object.keys(result.found)).toEqual(expect.arrayContaining(keys));
      expect(Object.keys(recordedDoc[section])).toHaveLength(count);
    }
  });
});
