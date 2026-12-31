/**
 * The list of the installed extensions moved from /configuration/extensions to
 * /configuration/extensions/installations (cinatra#8894). The old address is the
 * overview now, so a link that means the list and still names it lands on the
 * wrong page. This test reads every source file under src, packages and tests/e2e, without
 * the unit tests, for the old address, comments included; every reference that means the overview is named here with its exact address.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "..", "..");
const SKIP_DIRS = new Set(["node_modules", ".next", "__tests__", "dist", ".git"]);
/** The old address itself, with or without a query or a last slash, also in a pattern (\\/); not an address below it, nor a group of them. */
const OLD_ADDRESS = /\\?\/configuration\\?\/extensions(?![\w-]|\\?\/(?:[\w$[{]|\((?:\?:)?\w))/;
/** The references of a text to the old address, each with all that follows it in its string: a query, a part put in. */
const referencesIn = (text: string) => text.match(new RegExp(`${OLD_ADDRESS.source}[^\\s"'\`]*`, "g")) ?? [];

const OVERVIEW = "/configuration/extensions";
/** Files that mean the overview, with every reference in them. */
const MEANS_THE_OVERVIEW: Record<string, string[]> = {
  // The card Extensions of the Configuration page: its button.
  "src/app/configuration/page.tsx": [OVERVIEW],
  // The browser walk of the overview, and the route table of the access walk.
  "tests/e2e/extensions-upload/extension-pages.spec.ts": [OVERVIEW, OVERVIEW, OVERVIEW],
  "tests/e2e/rbac/rbac-authorization.spec.ts": [OVERVIEW],
};

function filesWithTheOldAddress(): Record<string, string[]> {
  const found: Record<string, string[]> = {};
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(full);
      } else if (/\.[cm]?[jt]sx?$/.test(entry.name) && !/\.test\./.test(entry.name)) {
        const references = referencesIn(readFileSync(full, "utf8"));
        if (references.length > 0) found[path.relative(ROOT, full).split(path.sep).join("/")] = references;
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

  it("reads a reference with its query, its anchor and what is put into it, and each one of a line", () => {
    expect(referencesIn('a("/configuration/extensions?tab=archived"); b(`/configuration/extensions${query}`); "/configuration/extensions#x"')).toEqual([
      "/configuration/extensions?tab=archived",
      "/configuration/extensions${query}",
      "/configuration/extensions#x",
    ]);
  });

  it("tells the old address from the addresses below it", () => {
    for (const old of ['"/configuration/extensions"', "/configuration/extensions?tab=archived", "/configuration/extensions#x", "/configuration/extensions/", String.raw`/\/configuration\/extensions\/?$/`, String.raw`/\/configuration\/extensions(?:\/|$)/`, String.raw`/\/configuration\/extensions\/(?:[?#].*)?$/`]) {
      expect(OLD_ADDRESS.test(old)).toBe(true);
    }
    for (const other of ["/configuration/extensions/installations", "/configuration/extensions/upload", String.raw`\/configuration\/extensions\/installations`, String.raw`/\/configuration\/extensions\/(installations|submissions)$/`, String.raw`/\/configuration\/extensions\/(?:upload|settings)/`]) {
      expect(OLD_ADDRESS.test(other)).toBe(false);
    }
  });
});
