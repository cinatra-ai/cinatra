/**
 * The list of the installed extensions moved from /configuration/extensions to
 * /configuration/extensions/installations (cinatra#8894). The old address is the
 * overview now, so a link that means the list and still names it lands on the
 * wrong page. This test reads every source file for the old address, comments
 * included; a file that means the overview is named here.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "..", "..");
const SKIP_DIRS = new Set(["node_modules", ".next", "__tests__", "dist", ".git"]);
/** The old address itself, with or without a query or a last slash, also in a pattern (\\/); not an address below it. */
const OLD_ADDRESS = /\\?\/configuration\\?\/extensions(?![\w-]|\\?\/[\w$[{])/;

/** Files that mean the overview, with the number of lines that name it. */
const MEANS_THE_OVERVIEW: Record<string, number> = {
  // The card Extensions of the Configuration page: its button.
  "src/app/configuration/page.tsx": 1,
  // The browser walk of the overview, and the route table of the access walk.
  "tests/e2e/extensions-upload/extension-pages.spec.ts": 3,
  "tests/e2e/rbac/rbac-authorization.spec.ts": 1,
};

function filesWithTheOldAddress(): Record<string, number> {
  const found: Record<string, number> = {};
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(full);
      } else if (/\.[cm]?[jt]sx?$/.test(entry.name) && !/\.test\./.test(entry.name)) {
        const lines = readFileSync(full, "utf8").split("\n").filter((line) => OLD_ADDRESS.test(line)).length;
        if (lines > 0) found[path.relative(ROOT, full).split(path.sep).join("/")] = lines;
      }
    }
  };
  for (const root of ["src", "packages", "tests/e2e"]) walk(path.join(ROOT, root));
  return found;
}

describe("the address of the installed extensions", () => {
  it("no file names the old address, but for the ones that mean the overview", () => {
    expect(filesWithTheOldAddress()).toEqual(MEANS_THE_OVERVIEW);
  });

  it("tells the old address from the addresses below it", () => {
    for (const old of ['"/configuration/extensions"', "/configuration/extensions?tab=archived", "/configuration/extensions#x", "/configuration/extensions/", String.raw`/\/configuration\/extensions\/?$/`]) {
      expect(OLD_ADDRESS.test(old)).toBe(true);
    }
    for (const other of ["/configuration/extensions/installations", "/configuration/extensions/upload", String.raw`\/configuration\/extensions\/installations`]) {
      expect(OLD_ADDRESS.test(other)).toBe(false);
    }
  });
});
