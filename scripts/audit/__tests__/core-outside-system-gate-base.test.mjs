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

const ALLOW = { categories: { own: "core itself" }, hosts: {}, dependencies: {} };
const host = (h, file, count) => ({ host: h, file, count, issue: "cinatra#1" });
const dep = (name, manifest) => ({ name, manifest, issue: "cinatra#1" });

/** A tree whose source and manifests match `recorded` exactly. */
function treeFor(recorded) {
  const files = { [GATE_REL]: "// the check\n", [ALLOW_REL]: ALLOW, [RECORDED_REL]: recorded };
  const rootDeps = {};
  for (const h of recorded.hosts) {
    files[h.file] = Array.from({ length: h.count }, (_, i) => `export const u${i} = "https://${h.host}/${i}";`).join("\n") + "\n";
  }
  for (const d of recorded.dependencies) {
    if (d.manifest === "package.json") rootDeps[d.name] = "1";
  }
  files["package.json"] = { name: "core", dependencies: rootDeps };
  return files;
}

function run(base, head, env = { ...envWithoutBase(), ...PULL_REQUEST_RUN }) {
  const f = makeFloorRepo({ base, head });
  fixtures.push(f);
  return runCheck({ repoRoot: f.root, env });
}

const BASE = { hosts: [host("x.net", "src/a.ts", 2)], dependencies: [dep("outside-sdk", "package.json")] };

describe("recordedGrowth", () => {
  it("names a new recorded host, a raised count and a new recorded dependency; a shrink is no growth", () => {
    const head = {
      hosts: [host("x.net", "src/a.ts", 3), host("y.net", "src/b.ts", 1)],
      dependencies: [dep("outside-sdk", "package.json"), dep("other-sdk", "package.json")],
    };
    expect(recordedGrowth(BASE, head)).toEqual([
      "dependency other-sdk @ package.json (new)",
      "host x.net @ src/a.ts (2 -> 3)",
      "host y.net @ src/b.ts (0 -> 1)",
    ]);
    expect(recordedGrowth(BASE, { hosts: [host("x.net", "src/a.ts", 1)], dependencies: [] })).toEqual([]);
  });
});

describe("the recorded list against the base", () => {
  it("passes when the list holds or shrinks", () => {
    expect(run(treeFor(BASE), treeFor(BASE)).ok).toBe(true);
    const shrunk = { hosts: [host("x.net", "src/a.ts", 1)], dependencies: [] };
    const r = run(treeFor(BASE), { ...treeFor(shrunk), "src/a.ts": 'export const u = "https://x.net/0";\n' });
    expect(r.ok, r.lines.join("\n")).toBe(true);
    expect(r.lines.join("\n")).toContain("does not grow against");
  });

  it("RED: fails a new recorded host that the head adds with its code", () => {
    const grown = { ...BASE, hosts: [...BASE.hosts, host("y.net", "src/b.ts", 1)] };
    const r = run(treeFor(BASE), treeFor(grown));
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain("GREW against");
    expect(r.lines.join("\n")).toContain("host y.net @ src/b.ts (0 -> 1)");
  });

  it("RED: fails a raised count", () => {
    const grown = { ...BASE, hosts: [host("x.net", "src/a.ts", 3)] };
    const r = run(treeFor(BASE), treeFor(grown));
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain("host x.net @ src/a.ts (2 -> 3)");
  });

  it("RED: fails a new recorded dependency", () => {
    const grown = { ...BASE, dependencies: [...BASE.dependencies, dep("other-sdk", "package.json")] };
    const r = run(treeFor(BASE), treeFor(grown));
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain("dependency other-sdk @ package.json (new)");
  });

  it("compares nothing when the run is no pull request", () => {
    const grown = { ...BASE, hosts: [host("x.net", "src/a.ts", 3)] };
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
});
