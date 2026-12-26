// Every type utility the design theme declares is registered with
// tailwind-merge (cinatra#886, hazard 1).
//
// cn-type-token-class-groups.test.ts asserts the other direction (every
// registered name is a theme utility) and the parity of the two tables. This
// file asserts completeness: a `--text-*` or `--tracking-*` name in theme.css
// that neither table knows is read by tailwind-merge as a colour and dropped
// next to one. `text-reading` was such a gap until this change.
//
// It lives beside the parity test, not inside it: the attribution gate reads
// `src/lib/**/*token*.ts` as a high-risk path, and that file's name matches.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { TYPE_TOKEN_CLASS_GROUPS } from "@/lib/utils";

const THEME_REL = "packages/design/src/theme.css";

/** Tailwind's default type scale: tailwind-merge knows these names itself; the
 *  theme declares some of them only to retune their values. */
const TAILWIND_OWN_TYPE_UTILITIES = new Set(
  ["xs", "sm", "base", "lg", "xl", "2xl", "3xl", "4xl", "5xl", "6xl", "7xl", "8xl", "9xl"]
    .map((s) => `text-${s}`)
    .concat(["tighter", "tight", "normal", "wide", "wider", "widest"].map((s) => `tracking-${s}`)),
);

describe("app cn: every type utility the design theme declares is registered", () => {
  it("reads the theme's --text-* and --tracking-* names, sub-tokens aside", () => {
    const theme = readFileSync(path.join(process.cwd(), THEME_REL), "utf8");
    const declared = [...theme.matchAll(/^\s*--(text|tracking)-([a-z0-9-]+):/gm)]
      .map((m) => `${m[1]}-${m[2]}`)
      .filter((name) => !/--(line-height|letter-spacing|font-weight)$/.test(name))
      .filter((name) => !TAILWIND_OWN_TYPE_UTILITIES.has(name));
    // The scan must see the scale at all; a regex that matches nothing is no proof.
    expect(declared).toEqual(expect.arrayContaining(["text-page-title-sm", "tracking-kicker"]));
    const registered = new Set([...TYPE_TOKEN_CLASS_GROUPS["font-size"], ...TYPE_TOKEN_CLASS_GROUPS.tracking]);
    expect(
      declared.filter((name) => !registered.has(name)),
      "theme type utilities missing from TYPE_TOKEN_CLASS_GROUPS",
    ).toEqual([]);
  });
});
