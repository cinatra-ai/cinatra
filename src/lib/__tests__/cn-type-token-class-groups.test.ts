// The application's `cn` knows the design package's type tokens
// (cinatra#886, step 2).
//
// tailwind-merge's default config classifies an unknown `text-*` class as a
// text COLOR. A type token merged next to a color class was therefore dropped:
// `cn("text-badge-xs", "text-red-500")` kept only the color. The SDK's `cn`
// (packages/sdk-ui/src/lib/utils.ts) registered the tokens long ago; the app's
// `cn` (src/lib/utils.ts) merged with the plain `twMerge` until this change.
//
// Two contracts, asserted here:
//   1. Behaviour: a type token survives next to a color class, and still yields
//      to a later class of its own group, in BOTH `cn` implementations.
//   2. Parity: the class-group table in src/lib/utils.ts equals the one in
//      packages/sdk-ui/src/lib/utils.ts (read from its source text, since the
//      app file is a design-registry source and may not import the SDK), and
//      every registered token is a utility the design theme declares.
import { readFileSync } from "node:fs";
import path from "node:path";
import { twMerge } from "tailwind-merge";
import { describe, expect, it } from "vitest";

import { cn, TYPE_TOKEN_CLASS_GROUPS } from "@/lib/utils";
import { cn as sdkCn } from "../../../packages/sdk-ui/src/lib/utils";

const SDK_UTILS_REL = "packages/sdk-ui/src/lib/utils.ts";
const THEME_REL = "packages/design/src/theme.css";

function readRepoFile(rel: string): string {
  return readFileSync(path.join(process.cwd(), rel), "utf8");
}

/** The string literals of one class group's array in the SDK source. */
function sdkGroup(source: string, group: string): string[] {
  const key = group.includes("-") ? `"${group}"` : group;
  const m = new RegExp(`${key}:\\s*\\[([^\\]]*)\\]`).exec(source);
  if (!m) throw new Error(`no class group ${group} in ${SDK_UTILS_REL}`);
  return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
}

/** The app's class-group table, read inside a test: where src/lib/utils.ts
 *  does not export it yet, the file still loads and the test fails by an
 *  assertion that names the export. */
function appGroups(): typeof TYPE_TOKEN_CLASS_GROUPS {
  expect(TYPE_TOKEN_CLASS_GROUPS, "src/lib/utils.ts exports TYPE_TOKEN_CLASS_GROUPS").toBeDefined();
  return TYPE_TOKEN_CLASS_GROUPS;
}

describe("app cn: the type tokens are registered with tailwind-merge", () => {
  it("documents the hazard: the plain twMerge drops a type token next to a color", () => {
    expect(twMerge("text-badge-xs", "text-red-500")).toBe("text-red-500");
  });

  it("keeps a font-size token next to a color class (the Badge className case)", () => {
    expect(cn("text-badge-xs", "text-red-500")).toBe("text-badge-xs text-red-500");
    expect(cn("text-red-500", "text-badge-xs")).toBe("text-red-500 text-badge-xs");
  });

  it("every font-size token survives a color and yields to a later font size, in the app and SDK cn alike", () => {
    for (const token of appGroups()["font-size"]) {
      for (const merge of [cn, sdkCn]) {
        expect(merge(token, "text-muted-foreground")).toBe(`${token} text-muted-foreground`);
        expect(merge(token, "text-xs")).toBe("text-xs");
        expect(merge("text-xs", token)).toBe(token);
      }
    }
  });

  it("every tracking token yields to a later tracking and survives everything else, in the app and SDK cn alike", () => {
    for (const token of appGroups().tracking) {
      for (const merge of [cn, sdkCn]) {
        expect(merge(token, "tracking-tight")).toBe("tracking-tight");
        expect(merge("tracking-tight", token)).toBe(token);
        expect(merge(token, "text-xs uppercase")).toBe(`${token} text-xs uppercase`);
      }
    }
  });
});

describe("app cn: the class-group table mirrors the SDK's", () => {
  const sdkSource = readRepoFile(SDK_UTILS_REL);

  it("registers exactly the font sizes the SDK registers", () => {
    expect(appGroups()["font-size"]).toEqual(sdkGroup(sdkSource, "font-size"));
  });

  it("registers exactly the trackings the SDK registers", () => {
    expect(appGroups().tracking).toEqual(sdkGroup(sdkSource, "tracking"));
  });

  it("registers no group the SDK does not", () => {
    const sdkGroups = [...sdkSource.matchAll(/^\s{6}("?[a-z-]+"?):\s*\[/gm)].map((m) =>
      m[1].replace(/"/g, ""),
    );
    expect(Object.keys(appGroups()).sort()).toEqual(sdkGroups.sort());
  });

  it("every registered token is a utility the design theme declares", () => {
    const theme = readRepoFile(THEME_REL);
    for (const token of [...appGroups()["font-size"], ...appGroups().tracking]) {
      expect(theme, `${THEME_REL} declares --${token}`).toMatch(new RegExp(`^\\s*--${token}:`, "m"));
    }
  });
});
