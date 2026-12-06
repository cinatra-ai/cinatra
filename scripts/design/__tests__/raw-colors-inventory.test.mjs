// The raw-colour inventory (cinatra#5614): the counting method on synthetic
// sources, and the committed baseline against the working tree. The live
// comparison is the ratchet: it fails when a production source gains a colour
// literal, and when the baseline is stale after a cleanup (cinatra#5613).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

// The scanner loads inside beforeAll, not at module level: on the code before
// this change the script ran at import and called process.exit. The first
// test asserts the load, so the file is red for the right reason before the
// fix (red-first-gate) instead of failing to load.
let BASELINE_REL;
let SCAN_ROOTS;
let compareWithBaseline;
let findRawColors;
let inventory;
let isAllowlistedFile;
let isExcludedFromInventory, isStylesheetPath;
let listSourceFiles;
let matchGlob;
let readAllowlist;
let loadError;

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
let allowlist;
const none = { files: [], values: new Set() };

beforeAll(async () => {
  try {
    ({
      BASELINE_REL,
      SCAN_ROOTS,
      compareWithBaseline,
      findRawColors,
      inventory,
      isAllowlistedFile,
      isExcludedFromInventory,
      isStylesheetPath,
      listSourceFiles,
      matchGlob,
      readAllowlist,
    } = await import("../scan-raw-colors.mjs"));
    allowlist = readAllowlist(REPO_ROOT);
  } catch (err) {
    loadError = err;
  }
});

describe("the scanner module", () => {
  it("loads without running its command line", () => {
    expect(loadError?.message, "scan-raw-colors.mjs ran at import (no main guard) or has no exports").toBeUndefined();
    expect(typeof findRawColors).toBe("function");
  });
});

describe("the counting method", () => {
  it("counts a hex colour, a colour function and a raw palette utility once each", () => {
    const src = `const a = "#f1f1ed"; const b = "rgba(15, 23, 42, 0.14)"; const c = cn("bg-slate-100", "text-foreground");`;
    expect(findRawColors(src, none).map((f) => f.literal)).toEqual(["#f1f1ed", "rgba(15, 23, 42, 0.14)", "bg-slate-100"]);
  });
  it("does not count an issue number, an entity or a hex inside a word", () => {
    const src = `it("keeps #4150 and #3035", () => {}); const e = "&#x27;"; const id = "x#abcdef";`;
    expect(findRawColors(src, none)).toEqual([]);
  });
  it("counts a four-digit hex colour that is not all digits, and an eight-digit one", () => {
    expect(findRawColors(`"#f00a" "#15213a80"`, none).map((f) => f.literal)).toEqual(["#f00a", "#15213a80"]);
  });
  it("does not count a colour function that derives from a token", () => {
    const src = `.x { background: color-mix(in srgb, var(--accent) 12%, transparent); border-color: rgb(from var(--line) r g b / 50%); }`;
    expect(findRawColors(src, none)).toEqual([]);
  });
  it("counts an all-digit short hex in a stylesheet, not in a script (Codex round, cinatra#5615)", () => {
    expect(findRawColors(`.x { color: #123; border-color: #1234; }`, none, { stylesheet: true }).map((f) => f.literal)).toEqual(["#123", "#1234"]);
    expect(findRawColors(`it("fixes #123 and #1234", () => {});`, none)).toEqual([]);
  });
  it("matches a colour function to its balanced parenthesis, across lines, and knows color()", () => {
    const src = `.a { color: color(display-p3 1 0 0); }
.b {
  background: rgb(
    15,
    23,
    42
  );
}`;
    expect(findRawColors(src, none).map((f) => `${f.line}:${f.kind}`)).toEqual(["1:color-fn", "3:color-fn"]);
  });
  it("still counts a hex inside a token-derived function, and a nested token keeps the function out", () => {
    const src = `.x { background: color-mix(in srgb, #abcdef 40%, var(--surface)); color: rgb(from var(--x) calc(r * 2) g b); }`;
    expect(findRawColors(src, none).map((f) => f.literal)).toEqual(["#abcdef"]);
  });
  it("does not count a comment inside a template expression", () => {
    expect(findRawColors("const s = `hello ${ /* #abcdef */ ok } ${url // #123456\n}`;", none)).toEqual([]);
  });
  it("does not count a mention in a comment, and does count the same literal in code", () => {
    const src = `// the retro ground is #f1f1ed\n/* bg-slate-100 */\nconst x = "#f1f1ed";`;
    expect(findRawColors(src, none).map((f) => f.line)).toEqual([3]);
  });
  it("leaves an allowlisted value out", () => {
    const list = { files: [], values: new Set(["#fff", "bg-black/5"]) };
    expect(findRawColors(`"#fff" "bg-black/5" "bg-black/20"`, list).map((f) => f.literal)).toEqual(["bg-black/20"]);
  });
  it("reads an escaped utility in a stylesheet selector as the utility it names (cinatra#5613 item 3)", () => {
    const allow = { files: [], values: new Set(["bg-black/50"]) };
    expect(findRawColors(String.raw`.x > .dc\:absolute.dc\:bg-black\/50 { opacity: 1 }`, allow, { stylesheet: true })).toEqual([]);
    expect(findRawColors(String.raw`.dc\:bg-slate-100\/40 { opacity: 1 }`, allow, { stylesheet: true })).toEqual([
      { line: 1, kind: "tailwind-palette", literal: "bg-slate-100/40" },
    ]);
  });
  it("consumes a decimal opacity, escaped or not, so an allowlisted prefix hides nothing (Codex round)", () => {
    const allow = { files: [], values: new Set(["bg-black/50"]) };
    expect(findRawColors(String.raw`.bg-black\/50\.5 { opacity: 1 }`, allow, { stylesheet: true }).map((f) => f.literal)).toEqual(["bg-black/50.5"]);
    expect(findRawColors(`"bg-black/50.5 bg-black/50"`, allow).map((f) => f.literal)).toEqual(["bg-black/50.5"]);
  });
  it("does not count a semantic utility that happens to carry a palette word", () => {
    expect(findRawColors(`cn("bg-indigo-ink", "text-cinatra-red", "border-line-strong")`, none)).toEqual([]);
  });
  it("excludes tests, fixtures, stories and declarations from the walk", () => {
    for (const rel of [
      "src/app/__tests__/a.test.ts",
      "src/components/scope-badge.test.tsx",
      "tests/e2e/design/__screenshots__/x.ts",
      "packages/agents/src/__fixtures__/f.ts",
      "src/x.stories.tsx",
      "packages/sdk-ui/src/index.d.ts",
    ]) expect(isExcludedFromInventory(rel), rel).toBe(true);
    expect(isExcludedFromInventory("src/components/scope-badge.tsx")).toBe(false);
  });
});

describe("the allowlist", () => {
  it("matches a path, a one-segment glob and a deep glob", () => {
    expect(matchGlob("src/lib/mode.ts", "src/lib/mode.ts")).toBe(true);
    expect(matchGlob("src/lib/theme/**", "src/lib/theme/oklch.ts")).toBe(true);
    expect(matchGlob("src/lib/theme/**", "src/lib/theme/__tests__/x.ts")).toBe(true);
    expect(matchGlob("src/components/svg-icons/**", "src/components/svg-icons.tsx")).toBe(false);
    expect(matchGlob("src/*.ts", "src/lib/mode.ts")).toBe(false);
  });
  it("names a reason for every file entry", () => {
    for (const entry of allowlist.files) {
      expect(entry.reason?.length ?? 0, entry.path).toBeGreaterThan(10);
    }
  });
  it("keeps the token source and the brand out of the inventory", () => {
    for (const rel of ["packages/design/src/tokens.css", "packages/design/src/brand/colors.ts", "src/components/brand-mark.tsx"]) {
      expect(isAllowlistedFile(rel, allowlist), rel).toBe(true);
    }
    expect(isAllowlistedFile("src/app/globals.css", allowlist)).toBe(false);
  });
  it("keeps a file entry only while it hides a literal in a production file (cinatra#5613 item 4)", () => {
    const everything = listSourceFiles(REPO_ROOT, { files: [], values: allowlist.values });
    for (const entry of allowlist.files) {
      const matched = everything.filter((rel) => isAllowlistedFile(rel, { files: [entry] }));
      expect(matched.length, `${entry.path} matches no production file`).toBeGreaterThan(0);
      const hidden = matched.reduce(
        (n, rel) =>
          n +
          findRawColors(readFileSync(join(REPO_ROOT, rel), "utf8"), { files: [], values: allowlist.values }, {
            stylesheet: isStylesheetPath(rel),
          }).length,
        0,
      );
      expect(hidden, `${entry.path} hides no literal`).toBeGreaterThan(0);
    }
  });
  it("lists only values the scanner can report: a hex, a colour function or a palette utility", () => {
    // `#000` reads as an issue number in a script and as a colour in a stylesheet.
    for (const value of allowlist.values) {
      const asStylesheet = findRawColors(`.x { color: ${value}; }`, none, { stylesheet: true }).map((f) => f.literal);
      expect(asStylesheet, value).toEqual([value]);
    }
  });
});

describe("the working tree", () => {
  it("walks src, packages and extensions", () => {
    expect(SCAN_ROOTS).toEqual(["src", "packages", "extensions"]);
    const files = listSourceFiles(REPO_ROOT, allowlist);
    expect(files.some((f) => f.startsWith("src/"))).toBe(true);
    expect(files.some((f) => f.startsWith("packages/"))).toBe(true);
    expect(files.some((f) => f.includes("/__tests__/"))).toBe(false);
  });
});

describe("the committed baseline (shrink-only ratchet)", () => {
  it("equals the inventory of the working tree", () => {
    const baseline = JSON.parse(readFileSync(join(REPO_ROOT, BASELINE_REL), "utf8"));
    const inv = inventory(REPO_ROOT);
    const findings = compareWithBaseline(inv, baseline);
    const grew = findings.filter((f) => f.kind === "grew");
    const shrank = findings.filter((f) => f.kind === "shrank");
    const listed = inv.findings
      .filter((f) => grew.some((g) => g.file === f.file))
      .map((f) => `${f.file}:${f.line} ${f.literal}`)
      .join("\n");
    expect(
      grew,
      `a production source gained a raw colour literal; the inventory may only shrink (cinatra#5613): use a semantic or pack token.\n${listed}`,
    ).toEqual([]);
    expect(
      shrank,
      "the raw-colour inventory shrank; run `node scripts/design/scan-raw-colors.mjs --write` and commit the baseline",
    ).toEqual([]);
  });
});
