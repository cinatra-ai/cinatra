// The recorded list of the core outside-system check (cinatra#5059) only
// shrinks against the base branch. Each case runs the check in a real git
// fixture (a base commit published as origin/main and a head commit on top),
// as a pull request's run sees it, through scripts/audit/lib/floor-base-guard.mjs.

import { afterEach, describe, expect, it } from "vitest";

import { ALLOW_REL, GATE_REL, RECORDED_REL, recordedGrowth, runCheck } from "../core-outside-system-gate.mjs";
import { NO_PULL_REQUEST_RUN, PULL_REQUEST_RUN, envWithoutBase, makeFloorRepo } from "./floor-base-fixture.mjs";

const fixtures = [];
afterEach(() => {
  while (fixtures.length) fixtures.pop().cleanup();
});

// The host rule's names, written out (the file loads on a tree from before the rule).
const HOST_RULE = "fixed-outside-host-in-call";
const HOST_STAGE = "fixed-outside-host-in-call-stage";
const SCRIPT_RULE = "fixed-outside-host-in-script";
const SHELL_RULE = "fixed-outside-host-in-shell-script";
const ALLOW = { categories: { own: "core itself" }, dependencies: {}, "first-party-endpoint-files": {} };
const dep = (name, manifest) => ({ name, manifest, issue: "cinatra#1" });
const host = (name, file) => ({ name, file, issue: "cinatra#1" });

/**
 * A tree whose root manifest matches `recorded` exactly; each recorded host entry
 * gets a core file with that finding. Without a host rule key the list gets an
 * empty one (pass `hosts: false` for a list from before the host rule). The list names
 * host rule stage 3 unless it sets `[HOST_STAGE]` itself (`undefined` leaves the key out,
 * as on a base from before stage 2).
 */
function treeFor(recorded, { hosts = true } = {}) {
  recorded = { [SCRIPT_RULE]: [], [SHELL_RULE]: [], ...recorded };
  recorded = hosts ? { [HOST_STAGE]: 3, [HOST_RULE]: [], ...recorded } : recorded;
  recorded = { "connected-address-path-stage": 5, "connected-address-path": [], ...recorded };
  const code = {};
  for (const h of [...(recorded[HOST_RULE] ?? []), ...(recorded[SCRIPT_RULE] ?? [])]) {
    code[h.file] = (code[h.file] ?? "") + `const ${h.name} = "https://api.example.com";\nexport const call${h.name} = () => fetch(${h.name});\n`;
  }
  for (const h of recorded[SHELL_RULE] ?? []) {
    code[h.file] = (code[h.file] ?? "") + `https://${h.name}\n`;
  }
  const rootDeps = {};
  for (const d of recorded.dependencies) {
    if (d.manifest === "package.json") rootDeps[d.name] = "1";
  }
  return {
    [GATE_REL]: "// the check\n",
    [ALLOW_REL]: { ...ALLOW, "project-tooling-calls": [], "install-scripts": [] },
    [RECORDED_REL]: recorded,
    "package.json": { name: "core", dependencies: rootDeps },
    ...code,
  };
}

function run(base, head, env = { ...envWithoutBase(), ...PULL_REQUEST_RUN }) {
  const f = makeFloorRepo({ base, head });
  fixtures.push(f);
  return runCheck({ repoRoot: f.root, env });
}

const BASE = { dependencies: [dep("outside-sdk", "package.json"), dep("old-sdk", "package.json")] };

describe("recordedGrowth", () => {
  it("names a new recorded dependency; a shrink or an unchanged list is no growth", () => {
    const head = { dependencies: [dep("outside-sdk", "package.json"), dep("other-sdk", "package.json")] };
    expect(recordedGrowth(BASE, head)).toEqual(["dependency other-sdk @ package.json (new)"]);
    expect(recordedGrowth(BASE, { dependencies: [dep("outside-sdk", "package.json")] })).toEqual([]);
    expect(recordedGrowth(BASE, BASE)).toEqual([]);
  });

  it("names a recorded dependency that moves to another manifest as new", () => {
    const head = { dependencies: [dep("outside-sdk", "packages/p/package.json")] };
    expect(recordedGrowth(BASE, head)).toEqual(["dependency outside-sdk @ packages/p/package.json (new)"]);
  });
});

describe("recordedGrowth: the host rule", () => {
  it("RED: names a new recorded host entry when the base has the host rule key", () => {
    const base = { dependencies: [], [HOST_RULE]: [host("BASE", "src/a.ts")] };
    const head = { dependencies: [], [HOST_RULE]: [host("BASE", "src/a.ts"), host("OTHER", "src/b.ts")] };
    expect(recordedGrowth(base, head)).toEqual([`${HOST_RULE} OTHER @ src/b.ts (new)`]);
    expect(recordedGrowth(base, { dependencies: [], [HOST_RULE]: [] })).toEqual([]);
  });

  it("RED: compares no host entry against a base of a lower host rule stage (the change that introduces the stage)", () => {
    const base = { dependencies: [], [HOST_RULE]: [host("BASE", "src/a.ts")] };
    const head = { dependencies: [], [HOST_STAGE]: 2, [HOST_RULE]: [host("BASE", "src/a.ts"), host("url", "src/b.mjs")] };
    expect(recordedGrowth(base, head)).toEqual([]);
    expect(recordedGrowth({ ...base, [HOST_STAGE]: 2 }, head)).toEqual([`${HOST_RULE} url @ src/b.mjs (new)`]);
  });

  it("compares no host entry against a base without the host rule key (the change that introduces the rule)", () => {
    const head = { dependencies: [], [HOST_RULE]: [host("BASE", "src/a.ts")] };
    expect(recordedGrowth({ dependencies: [] }, head)).toEqual([]);
  });
});

describe("the recorded list against the base", () => {
  it.each([SCRIPT_RULE, SHELL_RULE])("rejects growth of %s after its introduction", rule => {
    const file = rule === SHELL_RULE ? "scripts/get.sh" : "scripts/get.mjs";
    const head = treeFor({ ...BASE, [rule]: [host(rule === SHELL_RULE ? "api.example.com" : "BASE", file)] });
    const grown = run(treeFor(BASE), head);
    expect(grown.ok).toBe(false);
    expect(grown.lines.join("\n")).toContain(rule + " ");
    expect(grown.lines.join("\n")).toContain("(new)");
    const introduced = run(treeFor({ ...BASE, [rule]: undefined }), head);
    expect(introduced.ok, introduced.lines.join("\n")).toBe(true);
    expect(introduced.lines.join("\n")).toContain(`has no "${rule}" key`);
  });

  it("passes when the list holds", () => {
    const r = run(treeFor(BASE), treeFor(BASE));
    expect(r.ok, r.lines.join("\n")).toBe(true);
  });

  it("passes when a recorded dependency is removed", () => {
    const shrunk = { dependencies: [dep("outside-sdk", "package.json")] };
    const r = run(treeFor(BASE), treeFor(shrunk));
    expect(r.ok, r.lines.join("\n")).toBe(true);
    expect(r.lines.join("\n")).toContain("does not grow against");
  });

  it("RED: fails a new recorded dependency", () => {
    const grown = { dependencies: [...BASE.dependencies, dep("other-sdk", "package.json")] };
    const r = run(treeFor(BASE), treeFor(grown));
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain("GREW against");
    expect(r.lines.join("\n")).toContain("dependency other-sdk @ package.json (new)");
  });

  it("RED: fails a new recorded host entry against a base that has the host rule", () => {
    const base = { ...BASE, [HOST_RULE]: [host("BASE", "src/lib/a.ts")] };
    const grown = { ...BASE, [HOST_RULE]: [host("BASE", "src/lib/a.ts"), host("OTHER", "src/lib/b.ts")] };
    const r = run(treeFor(base), treeFor(grown));
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain(`${HOST_RULE} OTHER @ src/lib/b.ts (new)`);
  });

  it("RED: passes the change that introduces the host rule (the base list has no host rule key) and says so", () => {
    const head = { ...BASE, [HOST_RULE]: [host("BASE", "src/lib/a.ts")] };
    const r = run(treeFor(BASE, { hosts: false }), treeFor(head));
    expect(r.ok, r.lines.join("\n")).toBe(true);
    expect(r.lines.join("\n")).toContain("the change that introduces the host rule");
  });

  it("RED: passes the entries seeded by the change that introduces a host rule stage, and says so", () => {
    const base = { ...BASE, [HOST_STAGE]: undefined, [HOST_RULE]: [host("BASE", "src/lib/a.ts")] };
    const head = { ...BASE, [HOST_RULE]: [host("BASE", "src/lib/a.ts"), host("SEEDED", "src/lib/b.ts")] };
    const r = run(treeFor(base), treeFor(head));
    expect(r.ok, r.lines.join("\n")).toBe(true);
    expect(r.lines.join("\n")).toContain("the change that introduces that stage");
  });

  it("compares nothing when the run is no pull request", () => {
    const grown = { dependencies: [...BASE.dependencies, dep("other-sdk", "package.json")] };
    const r = run(treeFor(BASE), treeFor(grown), { ...envWithoutBase(), ...NO_PULL_REQUEST_RUN });
    expect(r.ok, r.lines.join("\n")).toBe(true);
    expect(r.lines.join("\n")).toContain("is not compared with a base on this run");
  });

  it("passes the change that introduces the check (neither script nor list on the base)", () => {
    const r = run({ "package.json": { name: "core" } }, treeFor(BASE));
    expect(r.ok, r.lines.join("\n")).toBe(true);
    expect(r.lines.join("\n")).toContain("the change that introduces the check");
  });

  it("RED: fails closed when the base holds the check but not its recorded list", () => {
    const base = treeFor(BASE);
    delete base[RECORDED_REL];
    const r = run(base, treeFor(BASE));
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain("cannot be compared with the base");
  });

  it("RED: fails closed when the base's recorded list cannot be read", () => {
    const base = treeFor(BASE);
    base[RECORDED_REL] = "{ not json";
    const r = run(base, treeFor(BASE));
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain("cannot be compared with the base");
  });
});

describe("connected-address-path against the base", () => {
  const key = "connected-address-path";
  const entry = { name: "open", file: "src/a.ts", path: "/kite/view", issue: "cinatra#1" };
  const seeded = () => ({
    ...treeFor({ ...BASE, [key]: [entry] }),
    [entry.file]: 'function open(serverUrl) { return serverUrl + "/kite/view" }',
  });

  it("fails a new recorded path against a base with the key", () => {
    const r = run(treeFor(BASE), seeded());
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain("connected-address-path open @ src/a.ts /kite/view (new)");
  });

  it("seeds paths once on a base without the key", () => {
    const base = treeFor(BASE);
    delete base[RECORDED_REL][key];
    const r = run(base, seeded());
    expect(r.ok, r.lines.join("\n")).toBe(true);
    expect(r.counts.pathRecordedEntries).toBe(1);
  });

  it("requires the path key on the head", () => {
    const head = treeFor(BASE);
    delete head[RECORDED_REL][key];
    expect(run(treeFor(BASE), head).ok).toBe(false);
  });
});
