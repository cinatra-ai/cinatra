// The design package makes no request to a third party (cinatra#4729).
// A consumer that imports the `index.css` of the package gets
// every style sheet under packages/design/src, so one remote `@import` or one
// remote `url()` in any of them sends the address of each visitor to that host.
// This test reads the real files; the root unit suite carries it.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL("../../../packages/design/src/", import.meta.url));

const stripComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, "");

// A remote reference: a scheme (`https:`, `http:`) or a scheme-relative
// address (`//host/`), in an `@import` or in a `url()`.
const REMOTE = /@import\s+(?:url\(\s*)?["']?\s*(?:https?:)?\/\/|url\(\s*["']?\s*(?:https?:)?\/\//gi;

export function remoteReferences(css) {
  return stripComments(css).match(REMOTE) ?? [];
}

const sheets = readdirSync(SRC, { recursive: true })
  .map(String)
  .filter((name) => name.endsWith(".css"))
  .sort();

describe("the style sheets of the design package", () => {
  it("are found", () => {
    expect(sheets).toContain("fonts.css");
    expect(sheets).toContain("index.css");
  });

  it.each(sheets)("%s names no remote address", (name) => {
    expect(remoteReferences(readFileSync(join(SRC, name), "utf8"))).toEqual([]);
  });

  it("the reader finds a remote import and a remote url, and ignores a comment", () => {
    expect(remoteReferences(`@import url('https://fonts.example/css2?family=A');`)).toHaveLength(1);
    expect(remoteReferences(`@import "//fonts.example/a.css";`)).toHaveLength(1);
    expect(remoteReferences(`@font-face { src: url(https://fonts.example/a.woff2); }`)).toHaveLength(1);
    expect(remoteReferences(`/* @import url('https://fonts.example/a'); */ @import "./tokens.css";`)).toEqual([]);
    expect(remoteReferences(`@font-face { src: url("./a.woff2"); }`)).toEqual([]);
  });
});
