// cinatra#3828: the TypeScript parser the install road's UI imports rule needs is
// loaded on the first install of an agent, a skill or a workflow, never before.
// This file runs on its own (vitest isolates each file), so the module cache shows
// whether anything loaded it.

import { createRequire } from "node:module";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { readKindRoleFindingsFromStore } from "@/lib/extension-kind-role-install-gate";

const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function madeUp(kind: string): string {
  const dir = mkdtempSync(join(tmpdir(), "parser-load-"));
  roots.push(dir);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@made-up/probe", version: "1.0.0", cinatra: { kind } }));
  writeFileSync(join(dir, "view.ts"), "export const v = 1;\n");
  return dir;
}

const parserLoaded = () => Object.keys(createRequire(import.meta.url).cache).some((p) => /[\\/]typescript[\\/]lib[\\/]typescript\.js$/.test(p));

describe("the parser is loaded on first use only (cinatra#3828)", () => {
  it("loading the install gate and judging a connector and an artifact does not load it; judging a skill does", async () => {
    expect(parserLoaded(), "nothing loaded the parser before").toBe(false);
    expect(await readKindRoleFindingsFromStore(madeUp("connector"))).toEqual([]);
    expect(await readKindRoleFindingsFromStore(madeUp("artifact"))).toEqual([]);
    expect(parserLoaded(), "a connector and an artifact need no parser").toBe(false);
    expect(await readKindRoleFindingsFromStore(madeUp("skill"))).toEqual([]);
    expect(parserLoaded(), "a skill's code is parsed").toBe(true);
  });
});
