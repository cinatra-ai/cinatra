/**
 * The token names the application exports are pinned (cinatra#4726).
 *
 *   pnpm exec vitest run src/app/__tests__/design-token-names-pinned.test.ts
 *
 * The design package is lent to extension bundles at run time
 * (src/lib/artifacts/host-module-registry.ts), and every utility, extension
 * renderer and embed bundle reads the tokens by NAME. A name that goes away or
 * changes breaks a consumer this repository cannot see. So the complete list of
 * custom-property names the token sources declare today, per scope, is written
 * down in scripts/design/baselines/token-names.json, and this suite reads the
 * sources and compares.
 *
 * The scopes are the four blocks a token lives in: `:root` (the defaults),
 * `.cinatra` and `.dark` (the two palettes) and `@theme inline` (the Tailwind
 * registrations). The sources are every file that declares such a block: the
 * package (`packages/design/src/tokens.css`, `theme.css`) and the host
 * stylesheet (`src/app/globals.css`). The union over the sources is what the
 * application ships, whichever file a declaration sits in.
 *
 * A name missing from the sources fails: nothing may be removed or renamed. A
 * name the sources declare and the pin does not fails too, so a new token is
 * added on purpose, with the pin updated in the same change.
 *
 * Since the move, the package ALONE must declare every pinned name, and the
 * host stylesheet none: it imports the package files and keeps only
 * application rules (scripts/design/check-token-source.mjs holds the same).
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const ROOT = process.cwd();

/** The files that declare token blocks. Read in the order the app composes them. */
const TOKEN_SOURCES = [
  "packages/design/src/tokens.css",
  "packages/design/src/theme.css",
  "src/app/globals.css",
] as const;

/** The blocks a token lives in. */
const TOKEN_SCOPES = [":root", ".cinatra", ".dark", "@theme inline"] as const;
type Scope = (typeof TOKEN_SCOPES)[number];

const PIN_PATH = "scripts/design/baselines/token-names.json";

type Rule = { selector: string; body: string };

/** Every top-level rule of a stylesheet, comments stripped first so a brace
 *  inside one cannot be read as structure. */
function topLevelRules(css: string): Rule[] {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const rules: Rule[] = [];
  let depth = 0;
  let selectorStart = 0;
  let bodyStart = 0;
  for (let i = 0; i < stripped.length; i += 1) {
    const c = stripped[i];
    if (c === "{") {
      if (depth === 0) bodyStart = i + 1;
      depth += 1;
    } else if (c === "}") {
      depth -= 1;
      if (depth === 0) {
        rules.push({
          selector: stripped.slice(selectorStart, bodyStart - 1).trim().replace(/\s+/g, " "),
          body: stripped.slice(bodyStart, i),
        });
        selectorStart = i + 1;
      }
    } else if (c === ";" && depth === 0) {
      selectorStart = i + 1;
    }
  }
  return rules;
}

/** The custom-property names one scope declares in one stylesheet. A rule
 *  counts when any grouped part of its selector is exactly the scope; a nested
 *  block inside the body carries no top-level token. */
function tokenNamesIn(css: string, scope: Scope): Set<string> {
  const names = new Set<string>();
  for (const rule of topLevelRules(css)) {
    const parts = rule.selector.split(",").map((part) => part.trim());
    if (!parts.includes(scope)) continue;
    const flat = rule.body.replace(/\{[^{}]*\}/g, "");
    for (const part of flat.split(";")) {
      const m = /^\s*(--[A-Za-z0-9-]+)\s*:/.exec(part);
      if (m) names.add(m[1]!);
    }
  }
  return names;
}

/** The names every scope declares across the given sources, sorted. */
function exportedTokenNames(sources: readonly string[]): Record<Scope, string[]> {
  const out = {} as Record<Scope, string[]>;
  const texts = sources.map((rel) => readFileSync(path.join(ROOT, rel), "utf8"));
  for (const scope of TOKEN_SCOPES) {
    const union = new Set<string>();
    for (const css of texts) for (const name of tokenNamesIn(css, scope)) union.add(name);
    out[scope] = [...union].sort();
  }
  return out;
}

type Pin = { scopes: Record<Scope, string[]> };

/** The pin, read inside each test: a missing pin file fails the test by an
 *  assertion that names the file, not the suite at load. */
function readPin(): Pin {
  const file = path.join(ROOT, PIN_PATH);
  expect(existsSync(file), `${PIN_PATH} must exist: it pins the token names the application exports`).toBe(true);
  return JSON.parse(readFileSync(file, "utf8")) as Pin;
}

const EXPORTED = exportedTokenNames(TOKEN_SOURCES);
const PACKAGE_ONLY = exportedTokenNames(TOKEN_SOURCES.filter((rel) => rel.startsWith("packages/design/")));
const HOST_ONLY = exportedTokenNames(TOKEN_SOURCES.filter((rel) => rel.startsWith("src/")));

describe("the token names the application exports are the pinned ones", () => {
  for (const scope of TOKEN_SCOPES) {
    it(`${scope}: no pinned name is missing`, () => {
      const have = new Set(EXPORTED[scope]);
      const missing = readPin().scopes[scope].filter((name) => !have.has(name));
      expect(
        missing,
        `${scope} no longer declares ${missing.join(", ")}. A token name is a contract: ` +
          "the design package is lent to extension bundles at run time, so a name is " +
          "never removed or renamed.",
      ).toEqual([]);
    });

    it(`${scope}: every declared name is pinned`, () => {
      const pinned = new Set(readPin().scopes[scope]);
      const unpinned = EXPORTED[scope].filter((name) => !pinned.has(name));
      expect(
        unpinned,
        `${scope} declares ${unpinned.join(", ")} but ${PIN_PATH} does not list it. ` +
          "Add the name to the pin in the same change.",
      ).toEqual([]);
    });
  }

  it("the package alone declares every pinned name (the one token source)", () => {
    for (const scope of TOKEN_SCOPES) {
      const have = new Set(PACKAGE_ONLY[scope]);
      const missing = readPin().scopes[scope].filter((name) => !have.has(name));
      expect(
        missing,
        `${scope}: the design package does not declare ${missing.join(", ")}; the host must not carry it instead`,
      ).toEqual([]);
    }
  });

  it("the host stylesheet declares no token in the four scopes", () => {
    for (const scope of TOKEN_SCOPES) {
      expect(
        HOST_ONLY[scope],
        `src/app/globals.css declares tokens in ${scope}; declare them in packages/design instead`,
      ).toEqual([]);
    }
  });

  it("the pin is sorted and free of duplicates, so a diff reads as a list", () => {
    for (const scope of TOKEN_SCOPES) {
      const list = readPin().scopes[scope];
      expect(list, `${scope} pin is sorted`).toEqual([...list].sort());
      expect(new Set(list).size, `${scope} pin has no duplicate`).toBe(list.length);
    }
  });
});
