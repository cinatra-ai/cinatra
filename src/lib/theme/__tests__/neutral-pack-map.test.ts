/**
 * The neutral pack covers every colour, radius and shadow name the application
 * renders (cinatra#4728).
 *
 *   pnpm exec vitest run src/lib/theme/__tests__/neutral-pack-map.test.ts
 *
 * The map `scripts/design/pack-map.json` gives every colour, radius and
 * shadow name of the application its neutral value: mapped from one key of
 * the design system's built pack values (the copy the map's
 * `contract.input` names), derived by a stated rule, or kept at its brand or
 * retro value on purpose. `scripts/design/generate-pack-tokens.mjs` writes the
 * two neutral blocks from the map and that copy (cinatra#5876). This suite
 * reads the pin, the map, the copy and `packages/design/src/tokens.css`
 * inside each test (a missing file fails by an assertion that names it) and
 * holds four things:
 *
 *   1. every pinned colour, radius and shadow name has one map entry, and the
 *      map names no other token;
 *   2. the two neutral blocks of tokens.css declare exactly the map's value
 *      for each name, in both modes, and nothing else;
 *   3. every name resolves under the neutral pack in both modes to a value,
 *      and that value comes from a neutral block, never from a retro default
 *      that fell through, unless the map keeps the name on purpose;
 *   4. no pack block declares a type-scale name: the type scale is one
 *      declaration for every pack (decided 2026-11-17).
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { tokenKind } from "../theme-pack-values";

const ROOT = process.cwd();
const PIN = "scripts/design/baselines/token-names.json";
const MAP = "scripts/design/pack-map.json";
const TOKENS = "packages/design/src/tokens.css";

const NEUTRAL_LIGHT = ':root[data-theme="neutral"]:not([data-mode="dark"])';
const NEUTRAL_DARK = ':root[data-theme="neutral"][data-mode="dark"]';
const MODES = ["light", "dark"] as const;
type Mode = (typeof MODES)[number];

type ModeValue = string | { light: string; dark: string };
type MapEntry = {
  kind: "mapped" | "derived" | "kept";
  from?: string;
  value?: ModeValue;
  inherit?: boolean;
  rule?: string;
  invented?: boolean;
};
type PackMap = {
  contract: { input: string };
  tokens: Record<string, MapEntry>;
};
type PackInput = Record<Mode, Record<string, string>>;

function readJson<T>(rel: string, why: string): T {
  const file = path.join(ROOT, rel);
  expect(existsSync(file), `${rel} must exist: ${why}`).toBe(true);
  return JSON.parse(readFileSync(file, "utf8")) as T;
}

const readPin = () =>
  readJson<{ scopes: Record<string, string[]> }>(PIN, "it pins the token names the application exports");
const readMap = () => readJson<PackMap>(MAP, "it maps the neutral contract onto the application's token names");
const readInput = (map: PackMap) =>
  readJson<PackInput>(map.contract.input, "it holds the design system's built values of the default pack");

/** Top-level rules of a stylesheet, comments stripped first. */
function rules(css: string): { parts: string[]; body: Record<string, string> }[] {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const out: { parts: string[]; body: Record<string, string> }[] = [];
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
        const selector = stripped.slice(selectorStart, bodyStart - 1).trim().replace(/\s+/g, " ");
        const body: Record<string, string> = {};
        for (const decl of stripped.slice(bodyStart, i).replace(/\{[^{}]*\}/g, "").split(";")) {
          const m = /^\s*(--[A-Za-z0-9-]+)\s*:\s*([\s\S]+)$/.exec(decl);
          if (m) body[m[1]!] = m[2]!.replace(/\s+/g, " ").trim();
        }
        out.push({ parts: selector.split(",").map((p) => p.trim()), body });
        selectorStart = i + 1;
      }
    }
  }
  return out;
}

function block(scope: string): Record<string, string> {
  const file = path.join(ROOT, TOKENS);
  expect(existsSync(file), `${TOKENS} must exist`).toBe(true);
  const found = rules(readFileSync(file, "utf8")).filter((r) => r.parts.includes(scope));
  expect(found.length, `${TOKENS} must carry exactly one block whose selector list names ${scope}`).toBe(1);
  return found[0]!.body;
}

/** The colour, radius and shadow names the pin holds (the raw scopes, no type scale). */
function settableNames(): string[] {
  const scopes = readPin().scopes;
  const raw = new Set([...(scopes[":root"] ?? []), ...(scopes[".cinatra"] ?? []), ...(scopes[".dark"] ?? [])]);
  return [...raw].filter((name) => ["colour", "radius", "shadow"].includes(tokenKind(name))).sort();
}

/** The value the map gives a name in one mode, or null for a kept name that inherits `:root`. */
function mapValue(map: PackMap, name: string, mode: Mode): string | null {
  const entry = map.tokens[name]!;
  if (entry.kind === "kept" && entry.inherit) return null;
  if (entry.value !== undefined) return typeof entry.value === "string" ? entry.value : entry.value[mode];
  const source = readInput(map)[mode][entry.from ?? ""];
  expect(source, `${name}: the map names the pack key ${entry.from}, which ${map.contract.input} does not carry in ${mode} mode`).toBeDefined();
  return source!;
}

/** Follow `var(--x)` through the composed table. Returns the literal and the scope it came from. */
function resolve(
  tables: { scope: string; values: Record<string, string> }[],
  name: string,
  depth = 0,
): { literal: string; scope: string } | null {
  if (depth > 12) return null;
  for (let i = tables.length - 1; i >= 0; i -= 1) {
    const raw = tables[i]!.values[name];
    if (raw === undefined) continue;
    const ref = /^var\(\s*(--[a-z0-9-]+)\s*\)$/i.exec(raw);
    if (!ref) return { literal: raw, scope: tables[i]!.scope };
    const next = resolve(tables, ref[1]!, depth + 1);
    return next ? { literal: next.literal, scope: tables[i]!.scope } : null;
  }
  return null;
}

describe("the neutral pack map covers every colour, radius and shadow name", () => {
  it("every pinned colour, radius and shadow name has one map entry, and the map names no other token", () => {
    const names = settableNames();
    const map = readMap();
    const missing = names.filter((name) => !(name in map.tokens));
    const extra = Object.keys(map.tokens).filter((name) => !names.includes(name));
    expect(missing, `${MAP} gives no neutral value to ${missing.join(", ")}`).toEqual([]);
    expect(extra, `${MAP} names tokens the pin does not hold as colour, radius or shadow: ${extra.join(", ")}`).toEqual([]);
    for (const [name, entry] of Object.entries(map.tokens)) {
      expect(["mapped", "derived", "kept"], `${name}: unknown kind ${entry.kind}`).toContain(entry.kind);
      if (entry.kind !== "mapped") {
        expect(entry.rule, `${name}: a ${entry.kind} entry states its rule`).toBeTruthy();
      }
    }
  });

  for (const mode of MODES) {
    const scope = mode === "light" ? NEUTRAL_LIGHT : NEUTRAL_DARK;

    it(`${mode}: the neutral block declares exactly the map's values and nothing else`, () => {
      const map = readMap();
      const declared = block(scope);
      const expected: Record<string, string> = {};
      for (const name of Object.keys(map.tokens)) {
        const value = mapValue(map, name, mode);
        if (value !== null) expected[name] = value.replace(/\s+/g, " ").trim();
      }
      expect(declared).toEqual(expected);
    });

    it(`${mode}: every name resolves under the neutral pack, from a neutral block unless the map keeps it`, () => {
      const map = readMap();
      const tables = [
        { scope: ":root", values: block(":root") },
        { scope, values: block(scope) },
      ];
      const unresolved: string[] = [];
      const leaked: string[] = [];
      for (const name of settableNames()) {
        const resolved = resolve(tables, name);
        if (!resolved) {
          unresolved.push(name);
          continue;
        }
        const entry = map.tokens[name];
        const kept = entry?.kind === "kept";
        if (resolved.scope !== scope && !kept) leaked.push(`${name} (${resolved.literal} from ${resolved.scope})`);
      }
      expect(unresolved, `under the neutral pack in ${mode} these names resolve to nothing`).toEqual([]);
      expect(leaked, `under the neutral pack in ${mode} these names take a retro default by accident`).toEqual([]);
    });
  }

  it("no pack block declares a type-scale name: the type scale is one declaration for every pack", () => {
    for (const scope of [".cinatra", ".dark", NEUTRAL_LIGHT, NEUTRAL_DARK]) {
      const typeNames = Object.keys(block(scope)).filter((name) => tokenKind(name) === "type");
      expect(typeNames, `${scope} declares type-scale names`).toEqual([]);
    }
  });

  it("`:root` declares no colour: the core carries no palette (cinatra#5613)", () => {
    // A default colour in `:root` is a pack value in disguise: under a pack
    // that forgets a name, the retro value leaks through. So `:root` holds the
    // names every pack shares and no pack re-colours, the radius and the type
    // scale, and nothing else.
    const strays = Object.keys(block(":root")).filter((name) => !["radius", "type"].includes(tokenKind(name)));
    expect(strays, "`:root` declares colour or shadow names").toEqual([]);
  });

  it("no kept name inherits a `:root` value: each is written in the neutral blocks (cinatra#5613)", () => {
    const map = readMap();
    const inheriting = Object.entries(map.tokens)
      .filter(([, entry]) => entry.kind === "kept" && entry.inherit)
      .map(([name]) => name);
    expect(inheriting, `${MAP} keeps these names by inheritance`).toEqual([]);
  });

  it("every pack block declares every colour and shadow name, so no pack inherits another pack's value", () => {
    // Two retro dark gaps predate cinatra#5613 and are not this change's to
    // close: `--logo-color` (the retro logo is drawn burgundy in light only) and
    // `--sidebar-muted` (the retro dark sidebar reads `--muted` through the
    // alias layer). They are listed here so a third gap cannot hide behind them.
    const knownGaps: Record<string, string[]> = { ".dark": ["--logo-color", "--sidebar-muted"] };
    const names = Object.values(readPin().scopes)
      .flat()
      .filter((name) => ["colour", "shadow"].includes(tokenKind(name)));
    for (const scope of [".cinatra", ".dark", NEUTRAL_LIGHT, NEUTRAL_DARK]) {
      const declared = block(scope);
      const missing = names.filter((name) => !(name in declared) && !(knownGaps[scope] ?? []).includes(name));
      expect(missing, `${scope} does not declare`).toEqual([]);
    }
  });

  it("the neutral blocks declare pinned names only", () => {
    const pinned = new Set(Object.values(readPin().scopes).flat());
    for (const scope of [NEUTRAL_LIGHT, NEUTRAL_DARK]) {
      const unpinned = Object.keys(block(scope)).filter((name) => !pinned.has(name));
      expect(unpinned, `${scope} declares names the pin does not hold`).toEqual([]);
    }
  });
});
