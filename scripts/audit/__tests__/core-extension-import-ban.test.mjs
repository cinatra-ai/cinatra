import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import {
  scanCoreExtensionEdges,
  diffEdges,
  baselineGrowth,
  discoverExtensionNames,
} from "../core-extension-import-ban.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, "..", "..", "..");
const GATE = join(REPO_ROOT, "scripts/audit/core-extension-import-ban.mjs");

function runGate(extraEnv = {}) {
  return spawnSync("node", [GATE], { cwd: REPO_ROOT, env: { ...process.env, ...extraEnv }, encoding: "utf8" });
}

describe("core-extension-import-ban gate", () => {
  it("scans ZERO real core->extension edges (the value-import surface is fully retired, shared lexer)", () => {
    const edges = scanCoreExtensionEdges();
    // The nango serverEntry cutover (cinatra#151 Stage 1) retired the last
    // facade cluster; the transport-DI inversion (Stage 3) retired the final
    // 4 hidden transport edges AND adopted the shared lexical stripper in the
    // same PR — the live scan is HONESTLY empty (the blind-spot regression is
    // pinned by the fixture test below).
    const flat = Object.values(edges).flat();
    expect(flat).toEqual([]);
    expect(flat).not.toContain("@cinatra-ai/nango-connector");
    expect(flat).not.toContain("@cinatra-ai/anthropic-connector");
    // The MCP module + primitive-handler registration surfaces resolve through
    // the generated manifest now — no static connector import may reappear.
    expect(edges["src/lib/mcp-server.ts"]).toBeUndefined();
    expect(edges["src/lib/primitive-handlers.ts"]).toBeUndefined();
    // The former transport-DI binder (renamed) names no extension package.
    expect(edges["src/lib/register-host-connector-services.ts"]).toBeUndefined();
  });

  it("BLIND-SPOT REGRESSION (cinatra#151 Stage 3): a line comment containing a literal /* no longer hides following imports", () => {
    const dir = mkdtempSync(join(tmpdir(), "core-ext-gate-lexer-"));
    mkdirSync(join(dir, "lib"), { recursive: true });
    // The exact failure class that hid the transport-DI import cluster: a
    // doc note mentioning `@/lib/*` opens a bogus block comment under the
    // legacy regex stripper, swallowing every following line until the next
    // `*/` anywhere in the file. The shared lexer must still see the import.
    writeFileSync(
      join(dir, "lib", "blind-spot.ts"),
      [
        "// `@/lib/*` is no longer reachable from any connector package itself.",
        'import { register } from "@cinatra-ai/blog-skills/register";',
        "export const x = register; /* trailing block */",
        "",
      ].join("\n"),
    );
    const extNames = new Set(["@cinatra-ai/blog-skills"]);
    const edges = scanCoreExtensionEdges(dir, extNames);
    expect(edges["src/lib/blind-spot.ts"]).toEqual(["@cinatra-ai/blog-skills"]);
  });

  it("diffEdges flags a NEW edge as added and a gone edge as removed", () => {
    const base = { "src/a.ts": ["@cinatra-ai/x-connector"] };
    const cur = { "src/a.ts": ["@cinatra-ai/x-connector", "@cinatra-ai/y-agent"], "src/b.ts": ["@cinatra-ai/z-skill"] };
    const { added, removed } = diffEdges(base, cur);
    expect(added).toEqual(["src/a.ts -> @cinatra-ai/y-agent", "src/b.ts -> @cinatra-ai/z-skill"]);
    expect(removed).toEqual([]);

    const d2 = diffEdges({ "src/a.ts": ["@cinatra-ai/x-connector", "@cinatra-ai/y-agent"] }, { "src/a.ts": ["@cinatra-ai/x-connector"] });
    expect(d2.added).toEqual([]);
    expect(d2.removed).toEqual(["src/a.ts -> @cinatra-ai/y-agent"]);
  });

  it("baselineGrowth catches a committed baseline that GREW vs base (regenerate-to-pass bypass)", () => {
    const baseBaseline = { "src/a.ts": ["@cinatra-ai/x-connector"] };
    const committed = { "src/a.ts": ["@cinatra-ai/x-connector"], "src/new.ts": ["@cinatra-ai/sneaky-agent"] };
    expect(baselineGrowth(baseBaseline, committed)).toEqual(["src/new.ts -> @cinatra-ai/sneaky-agent"]);
    // shrink-only is allowed
    expect(baselineGrowth(committed, baseBaseline)).toEqual([]);
  });

  it("derives extension names from package.json — incl. the `-skill` successors + the un-exempt anthropic-connector", () => {
    const names = discoverExtensionNames();
    // The plural-suffixed assistant-skills pack (the case the old regex
    // missed) was consolidated into singular `-skill` successors by
    // cinatra#2090 S3; discovery must see them all.
    expect(names.has("@cinatra-ai/chat-assistant-core-skill")).toBe(true);
    expect(names.has("@cinatra-ai/hitl-prompt-drive-skill")).toBe(true);
    expect(names.has("@cinatra-ai/blog-writing-skill")).toBe(true); // the singular `-skill` form
    expect(names.has("@cinatra-ai/anthropic-connector")).toBe(true); // un-exempt
  });

  it("baselineGrowth is STRICT subset-only — the un-exempt seed transition (the gate's only growth path) is retired (zero-tolerance, #36)", () => {
    // Before the flip (#36), a NEWLY_UNEXEMPTED_BASELINE_SEED member could seed its
    // pre-existing edges into the baseline (a sanctioned one-PR growth). The
    // the flip (#36) removed the mechanism entirely: baselineGrowth takes NO seed
    // parameter and flags EVERY edge not present in the base — there is no
    // data path that can grow this baseline.
    expect(baselineGrowth.length).toBe(2); // (base, committed) — no seed param
    const base = { "src/a.ts": ["@cinatra-ai/x-connector"] };
    const committed = {
      "src/a.ts": ["@cinatra-ai/x-connector"],
      "src/apis-page.tsx": ["@cinatra-ai/anthropic-connector"], // formerly seedable — now flagged
    };
    expect(baselineGrowth(base, committed)).toEqual([
      "src/apis-page.tsx -> @cinatra-ai/anthropic-connector",
    ]);
    // shrink-only is allowed
    expect(baselineGrowth(committed, base)).toEqual([]);
  });

  it("exempts ONLY the explicit generator-emitted files under lib/generated/ — a hand-added sibling file is counted (smuggling guard, #36)", () => {
    const dir = mkdtempSync(join(tmpdir(), "core-ext-gate-gen-"));
    mkdirSync(join(dir, "lib", "generated"), { recursive: true });
    // Generator-emitted manifest file: exempt (its names are generator data).
    writeFileSync(
      join(dir, "lib", "generated", "extensions.server.ts"),
      'import "@cinatra-ai/blog-skills/register";\n',
    );
    // Hand-added file in the SAME dir: counted (the exemption is the explicit
    // emitted list, never a directory prefix).
    writeFileSync(
      join(dir, "lib", "generated", "hand-added-smuggle.ts"),
      'import "@cinatra-ai/blog-skills/register";\n',
    );
    const extNames = new Set(["@cinatra-ai/blog-skills"]);
    const edges = scanCoreExtensionEdges(dir, extNames);
    expect(edges["src/lib/generated/extensions.server.ts"]).toBeUndefined();
    expect(edges["src/lib/generated/hand-added-smuggle.ts"]).toEqual(["@cinatra-ai/blog-skills"]);
  });

  it("CATCHES a *-skills extension import and does NOT flag the host glue pkg @cinatra-ai/connectors", () => {
    const dir = mkdtempSync(join(tmpdir(), "core-ext-gate-"));
    mkdirSync(join(dir, "lib"), { recursive: true });
    writeFileSync(join(dir, "lib", "feature.ts"), `
      import { register } from "@cinatra-ai/blog-skills/register";
      import { ConnectorsPage } from "@cinatra-ai/connectors/pages"; // host glue — NOT an extension
      import { foo } from "@cinatra-ai/sdk-ui"; // SDK — NOT an extension
    `);
    const extNames = new Set(["@cinatra-ai/blog-skills"]); // host glue + sdk-ui intentionally absent
    const edges = scanCoreExtensionEdges(dir, extNames);
    expect(edges["src/lib/feature.ts"]).toEqual(["@cinatra-ai/blog-skills"]);
  });

  describe("reads core packages under packages/<name>/src (cinatra#4531)", () => {
    const extNames = new Set(["@cinatra-ai/blog-skills"]);
    function scanPackages(files) {
      const root = mkdtempSync(join(tmpdir(), "core-ext-gate-pkgs-"));
      const src = join(root, "src");
      const packages = join(root, "packages");
      mkdirSync(src, { recursive: true });
      for (const [rel, text] of Object.entries(files)) {
        mkdirSync(dirname(join(packages, rel)), { recursive: true });
        writeFileSync(join(packages, rel), text);
      }
      return scanCoreExtensionEdges(src, extNames, packages);
    }

    it.each([
      ["static import", 'import { register } from "@cinatra-ai/blog-skills/register";\n'],
      ["side-effect import", 'import "@cinatra-ai/blog-skills";\n'],
      ["dynamic import", 'export const load = () => import("@cinatra-ai/blog-skills");\n'],
      ["require", 'const x = require("@cinatra-ai/blog-skills");\n'],
      ["re-export", 'export { register } from "@cinatra-ai/blog-skills";\n'],
    ])("reports a %s of an extension package in a core package", (_form, code) => {
      expect(scanPackages({ "chat/src/feature.ts": code })).toEqual({
        "packages/chat/src/feature.ts": ["@cinatra-ai/blog-skills"],
      });
    });

    // red-first-pin: does not report the same import under a test or fixture folder of a core package
    it("does not report the same import under a test or fixture folder of a core package", () => {
      const code = 'import { register } from "@cinatra-ai/blog-skills/register";\n';
      expect(
        scanPackages({
          "chat/src/__tests__/a.ts": code,
          "chat/src/tests/b.ts": code,
          "chat/src/fixtures/c.ts": code,
          "chat/src/__fixtures__/d.ts": code,
          "chat/src/e.test.ts": code,
          "chat/tests/f.ts": code, // outside src/
        }),
      ).toEqual({});
    });

    // red-first-pin: does not report a package that is not an extension, and ignores comments, in a core package
    it("does not report a package that is not an extension, and ignores comments, in a core package", () => {
      expect(
        scanPackages({
          "chat/src/ok.ts":
            '// import "@cinatra-ai/blog-skills";\nimport { x } from "@cinatra-ai/sdk-ui";\n',
        }),
      ).toEqual({});
    });
  });

  it("the committed repo state passes the gate (baseline PINNED EMPTY)", () => {
    const res = runGate();
    expect(res.status, res.stdout + res.stderr).toBe(0);
    expect(res.stdout).toMatch(/zero core->extension import edges/);
    expect(res.stdout).toMatch(/PINNED EMPTY/);
  });

  it("the committed baseline FILE is empty (a re-populated baseline is itself a failure)", () => {
    const doc = JSON.parse(
      readFileSync(join(REPO_ROOT, "scripts/audit/core-extension-import-ban.baseline.json"), "utf8"),
    );
    expect(doc.edges).toEqual({});
    expect(doc.note).toMatch(/PINNED EMPTY/);
  });
});
