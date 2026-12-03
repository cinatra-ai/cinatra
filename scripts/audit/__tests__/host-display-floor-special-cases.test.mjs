// host-display-floor-gate, the recorded special cases (cinatra#5361, next stage).
//
// The step kind reading (cinatra#5298, #5335) refuses a new renderer-id special
// case and a new host renderer registered outside the kind table against the
// base, and stores no list. Section `specialCases` records today's items, each
// with the issue that removes it, as a list that only shrinks. Every name in
// the made-up modules here is made up.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as gate from "../host-display-floor-gate.mjs";

const SUBMIT = "packages/agents/src/hitl-gate-submit.ts";
const REGISTRY = "packages/example-host/src/register-example.ts";
const MADE_UP = ":example-org-ledger-pick";

/** The special-case items of made-up module texts, or the error's message. */
const itemsOf = (texts, registryFiles = []) => {
  try {
    return gate.specialCaseItems?.((rel) => texts[rel] ?? null, registryFiles)?.sort() ?? "no reading";
  } catch (e) {
    return `error: ${e.message}`;
  }
};

describe("the special cases of made-up modules", () => {
  it("reads a renderer-id special case and a host renderer registered outside the kind table", () => {
    const texts = {
      [SUBMIT]: `export const isPick = (xRenderer: string) => xRenderer.endsWith("${MADE_UP}");\n`,
      [REGISTRY]: [
        "declare const fieldRendererRegistry: { register(x: { id: string }): void };",
        'fieldRendererRegistry.register({ id: "@example-org/ledger-agent:pick" });',
        "",
      ].join("\n"),
    };
    expect(itemsOf(texts, [REGISTRY])).toEqual([
      `host-renderer :: ${REGISTRY} :: "@example-org/ledger-agent:pick"`,
      `id-case :: ${SUBMIT} :: endsWith "${MADE_UP}"`,
      `suffix-case :: ${SUBMIT} :: ${MADE_UP}`,
    ]);
  });

  it("a module that is absent holds no item", () => {
    expect(itemsOf({}, [REGISTRY])).toEqual([]);
  });
});

describe("the recorded list only shrinks", () => {
  const KEY = `suffix-case :: ${SUBMIT} :: ${MADE_UP}`;
  const floor = (specialCases) => {
    const f = Object.fromEntries((gate.SECTIONS ?? []).map((s) => [s, {}]));
    f.specialCases = specialCases;
    return f;
  };

  it("a new special case is refused and a recorded one passes", () => {
    expect(gate.checkFloor(floor({}), floor({ [KEY]: {} })).grown).toEqual([`specialCases :: ${KEY} (0 -> 1)`]);
    expect(gate.checkFloor(floor({ [KEY]: { owner: "cinatra#1" } }), floor({ [KEY]: {} })).grown).toEqual([]);
  });

  it("a removed special case is stale until ratcheted, and the ratchet drops it", () => {
    const committed = floor({ [KEY]: { owner: "cinatra#1" } });
    expect(gate.checkFloor(committed, floor({})).stale).toEqual([`specialCases :: ${KEY} (1 -> 0)`]);
    const { grown, baseline } = gate.composeBaseline(committed, floor({}));
    expect(grown).toEqual([]);
    expect(baseline.specialCases).toEqual({});
  });
});

describe("test of record: the special cases of the real tree", () => {
  const root = String(gate.REPO_ROOT);
  const recorded = JSON.parse(readFileSync(join(root, gate.BASELINE_REL), "utf8")).specialCases ?? { missing: {} };

  it("gives exactly the recorded special cases (no extension needed)", () => {
    const textOf = (rel) => {
      try {
        return readFileSync(join(root, rel), "utf8");
      } catch {
        return null;
      }
    };
    const items = (gate.specialCaseItems?.(textOf, gate.registryFilesAtHead?.(root) ?? []) ?? []).sort();
    expect(items).toEqual(Object.keys(recorded).sort());
  });

  // An owner names the issue that removes the special case, or says that the application keeps it
  // as a generic road ("application generic ..."), the form the list uses for its other sections.
  it("every recorded special case names its removing issue, or is kept as the application's generic road", () => {
    const named = (owner) => /cinatra#\d+/.test(owner) || /^application generic /.test(owner);
    expect(Object.entries(recorded).filter(([, v]) => !named(String(v?.owner ?? ""))).map(([k]) => k)).toEqual([]);
  });
});
