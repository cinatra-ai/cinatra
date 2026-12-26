// The pack-token generator (cinatra#5876): it writes the neutral blocks of
// tokens.css from the design system's built pack values and the pack map,
// and its check fails when tokens.css drifts from that input. The tests run
// the functions on the working tree's files and on edited copies, so no file
// on disk changes.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  BLOCKS,
  FONTS_REL,
  MAP_REL,
  TOKENS_REL,
  beginMarker,
  conformance,
  endMarker,
  fontConformance,
  readInputs,
  run,
  structureConformance,
  writeRegions,
} from "../generate-pack-tokens.mjs";

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const read = (rel) => readFileSync(join(REPO_ROOT, rel), "utf8");
const tree = () => ({ css: read(TOKENS_REL), map: JSON.parse(read(MAP_REL)), inputs: readInputs(REPO_ROOT) });
const clone = (value) => JSON.parse(JSON.stringify(value));

/** The declarations of one generated region of a stylesheet, by name. */
function region(css, mode) {
  const b = css.indexOf(beginMarker("shadcn-neutral", mode));
  const e = css.indexOf(endMarker("shadcn-neutral", mode));
  const out = {};
  for (const m of css.slice(b, e).matchAll(/^\s*(--[A-Za-z0-9-]+):\s*([^;]+);/gm)) out[m[1]] = m[2];
  return out;
}

describe("the working tree", () => {
  it("tokens.css is current and konform: `generate-pack-tokens.mjs --check` exits 0", () => {
    const r = spawnSync(process.execPath, ["scripts/design/generate-pack-tokens.mjs", "--check"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
  });

  it("a fresh generation is byte-equal to the committed file", () => {
    const { css, map, inputs } = tree();
    const result = run({ css, map, inputs });
    expect(result.stale).toBe(false);
    expect(result.next).toBe(css);
    expect(result.findings).toEqual([]);
  });

  it("the map names the pack and the version of the input it is written for", () => {
    const { map, inputs } = tree();
    expect(map.contract.pack).toBe(inputs["shadcn-neutral"].meta.pack);
    expect(map.contract.version).toBe(inputs["shadcn-neutral"].meta.version);
    expect(map.contract.values, "the values live in the input only").toBeUndefined();
  });
});

describe("the check fails when tokens.css drifts from the input", () => {
  it("a value edited by hand in a generated region makes the file stale", () => {
    const { css, map, inputs } = tree();
    const edited = css.replace("  --primary: #44657f;\n", "  --primary: #123456;\n");
    expect(edited).not.toBe(css);
    const result = run({ css: edited, map, inputs });
    expect(result.stale).toBe(true);
    expect(region(result.next, "light")["--primary"]).toBe("#44657f");
  });

  it("a new input value is written into the region of its mode only", () => {
    const { css, map, inputs } = tree();
    const next = clone(inputs);
    next["shadcn-neutral"].dark.primary = "#9abcde";
    next["shadcn-neutral"].dark.ring = "#9abcde";
    next["shadcn-neutral"].dark["sidebar-ring"] = "#9abcde";
    next["shadcn-neutral"].dark.info = "#9abcde";
    next["shadcn-neutral"].dark["sidebar-primary"] = "#9abcde";
    next["shadcn-neutral"].dark["indigo-ink"] = "#9abcde";
    // `--accent-text` is `var(--primary)` in the dark region, so it moves too.
    next["shadcn-neutral"].dark["accent-text"] = "#9abcde";
    const result = run({ css, map, inputs: next });
    expect(result.stale).toBe(true);
    expect(result.findings).toEqual([]);
    expect(region(result.next, "dark")["--primary"]).toBe("#9abcde");
    expect(region(result.next, "light")["--primary"]).toBe("#44657f");
  });

  it("an alias that no longer lands on the input value is a finding", () => {
    const { css, map, inputs } = tree();
    const next = clone(inputs);
    // `--surface` is `var(--card)` in the map; the input now gives the two
    // keys different values, so the alias is not konform any more.
    next["shadcn-neutral"].light.surface = "oklch(0.99 0 0)";
    const result = run({ css, map, inputs: next });
    expect(result.findings.some((line) => line.startsWith("shadcn-neutral light --surface:"))).toBe(true);
  });

  it("a map key the input does not hold stops the generation", () => {
    const { css, map, inputs } = tree();
    const next = clone(map);
    next.tokens["--primary"].from = "no-such-key";
    expect(() => run({ css, map: next, inputs })).toThrow(/no-such-key/);
  });

  it("a pack or version that does not match the input is a finding", () => {
    const { css, map, inputs } = tree();
    const next = clone(map);
    next.contract.version = "0.0.1";
    expect(run({ css, map: next, inputs }).findings.join("\n")).toMatch(/contract\.version/);
  });

  it("a missing marker stops the generation", () => {
    const { css, map, inputs } = tree();
    const broken = css.replace(endMarker("shadcn-neutral", "dark"), "");
    expect(() => writeRegions(broken, map, inputs["shadcn-neutral"])).toThrow(/markers/);
  });
});

describe("the hand-written retro blocks are checked against the input too", () => {
  it("a retro value that differs from the design system and is not pending is a finding", () => {
    const { css, inputs } = tree();
    const edited = css.replace("  --primary: #364e81;\n", "  --primary: #364e82;\n");
    expect(edited).not.toBe(css);
    const report = conformance(edited, inputs);
    expect(report.findings.some((line) => line.startsWith("retro light --primary:"))).toBe(true);
  });

  it("a pending difference is reported, not failed; a pending entry that is closed is named for removal", () => {
    const { css, inputs } = tree();
    const pending = { ".dark": { "--radius": "test" }, ".cinatra": { "--primary": "test" } };
    const report = conformance(css, inputs, pending);
    expect(report.findings.some((line) => line.includes(" --radius:"))).toBe(false);
    expect(report.stalePending).toContain(".cinatra --primary");
  });

  it("knows the first selector of every pack block", () => {
    expect(Object.keys(BLOCKS).sort()).toEqual(["retro", "shadcn-neutral"]);
  });
});

describe("the structure keys and the font roles are checked against the input (cinatra#5875)", () => {
  it("the working tree is konform", () => {
    const { css, inputs } = tree();
    expect(structureConformance(css, inputs)).toEqual([]);
    expect(fontConformance(read(FONTS_REL), inputs)).toEqual([]);
  });

  it("a structure keyword that differs from the design system is a finding", () => {
    const { css, inputs } = tree();
    const edited = css.replace("  --table-band: flat;\n", "  --table-band: banded;\n");
    expect(edited).not.toBe(css);
    expect(structureConformance(edited, inputs).some((line) => line.startsWith("shadcn-neutral light --table-band:"))).toBe(true);
  });

  it("the section kicker shows in both packs (owner decision of 2026-12-23)", () => {
    const { inputs } = tree();
    for (const pack of ["retro", "shadcn-neutral"]) {
      for (const mode of ["light", "dark"]) expect(inputs[pack][mode]["kicker-display"], `${pack} ${mode}`).toBe("block");
    }
  });

  it("a face that is not the design system's first family is a finding", () => {
    const { inputs } = tree();
    const edited = read(FONTS_REL).replace("--font-pack-display: var(--font-archivo);", "--font-pack-display: var(--font-inter);");
    expect(fontConformance(edited, inputs).some((line) => line.startsWith("retro light --font-pack-display (font-heading):"))).toBe(true);
  });
});
