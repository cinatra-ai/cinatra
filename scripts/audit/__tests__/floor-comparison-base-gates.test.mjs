// Six ratchet gates that keep a base comparison of their own judge an untouched
// floor against the merge base (cinatra#6857), with the shared floor base guard.
// Each gate is run as CI runs it, the script itself with its base variable, on a
// real git fixture: its exit code and its output are the verdict.
//
// red-first-expect: BASELINE GREW

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { CANONICAL_SOURCES } from "../artifact-review-floor-gate.mjs";
import { readBaseFloor } from "../lib/floor-base-guard.mjs";
import { envWithoutBase, fixtureGit, makeFloorRepo } from "./floor-base-fixture.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const SCRIPTS = join(REPO_ROOT, "scripts");
const FAR_REF = "origin/example-org-absent";

const fixtures = [];
afterEach(() => {
  while (fixtures.length > 0) fixtures.pop().cleanup();
});

/** The gate's script in the checkout; the gate reads the directory it runs in. */
const inPlace = (script) => () => [join(SCRIPTS, "audit", script)];

/** A copy of the scripts in the fixture, for a gate that reads the tree it lies in. */
const copied = (script) => (root) => {
  // `force: false` keeps the floor file the fixture committed.
  cpSync(SCRIPTS, join(root, "scripts"), { recursive: true, force: false, filter: (src) => !src.endsWith("__tests__") });
  // The scripts read the extension rules from their package; a tree from before it holds none.
  const rules = join(REPO_ROOT, "packages", "extensions", "check", "src");
  if (existsSync(rules)) cpSync(rules, join(root, "packages", "extensions", "check", "src"), { recursive: true });
  symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"), "dir");
  return [join(root, "scripts", "audit", script)];
};

const pack = (name, cinatra, rest = {}) => ({ name, version: "0.1.0", ...rest, cinatra });
const RENAME_LINE = "renameSync(from, to);";
const WRITE_LINE = "writeFileSync(join(getSkillsDataRootPath(), name), text);";
const NOTE_TYPE = { type: "@example-org/note-artifact:note", package: "@example-org/note-artifact", mime: "text/html" };

// `files` hold one occurrence, `one` is the floor that lists it, `none` the floor without it.
const GATES = [
  {
    name: "artifact-review-floor-gate",
    envVar: "ARTIFACT_REVIEW_FLOOR_BASE",
    floorPath: "scripts/audit/artifact-review-floor.baseline.json",
    files: {
      ...Object.fromEntries(Object.values(CANONICAL_SOURCES).map((rel) => [rel, readFileSync(join(REPO_ROOT, rel), "utf8")])),
      "extensions/example-org/note-artifact/package.json": pack("@example-org/note-artifact", {
        kind: "artifact",
        artifact: {
          accepts: { connectorRef: { resolvedMimeTypes: ["text/html"] } },
          objectTypes: [{ type: NOTE_TYPE.type, claim: "dedicated" }],
        },
      }),
    },
    one: { floorTypes: [NOTE_TYPE] },
    none: { floorTypes: [] },
    run: (root) => [...inPlace("artifact-review-floor-gate.mjs")(), "--repo-root", root, "--allow-partial-fleet"],
  },
  {
    name: "exdev-rename-gate",
    envVar: "EXDEV_RENAME_BASE",
    floorPath: "scripts/audit/exdev-rename-gate.baseline.json",
    files: { "src/lib/extensions/widget.ts": `${RENAME_LINE}\n` },
    one: { findings: [{ file: "src/lib/extensions/widget.ts", rule: "bare-rename", line: 1, src: RENAME_LINE }] },
    none: { findings: [] },
    run: copied("exdev-rename-gate.mjs"),
  },
  {
    name: "skill-canonicality-gate",
    envVar: "SKILL_CANONICALITY_BASE",
    floorPath: "scripts/audit/skill-canonicality-gate.baseline.json",
    files: { "src/lib/widget.ts": `${WRITE_LINE}\n` },
    one: { findings: [{ file: "src/lib/widget.ts", rule: "data-skills-write", line: 1, src: WRITE_LINE }] },
    none: { findings: [] },
    run: copied("skill-canonicality-gate.mjs"),
  },
  {
    name: "workspace-phantom-deps, first-party class",
    envVar: "WORKSPACE_PHANTOM_DEPS_BASE",
    floorPath: "scripts/audit/workspace-phantom-deps.baseline.json",
    files: {
      "pnpm-workspace.yaml": 'packages:\n  - "packages/*"\n',
      "packages/a/package.json": { name: "@example-org/a", version: "0.0.0" },
      "packages/a/src/index.ts": "export const a = 1;\n",
      "packages/b/package.json": { name: "@example-org/b", version: "0.0.0" },
      "packages/b/src/index.ts": 'import { a } from "@example-org/a";\nexport const b = a;\n',
    },
    one: { phantomDeps: { "@example-org/b": ["@example-org/a"] }, thirdPartyPhantomDeps: {} },
    none: { phantomDeps: {}, thirdPartyPhantomDeps: {} },
    run: inPlace("workspace-phantom-deps.mjs"),
  },
  {
    name: "workspace-phantom-deps, third-party class",
    envVar: "WORKSPACE_PHANTOM_DEPS_BASE",
    floorPath: "scripts/audit/workspace-phantom-deps.baseline.json",
    files: {
      "pnpm-workspace.yaml": 'packages:\n  - "extensions/*/*-connector"\n',
      "extensions/example-org/acme-connector/package.json": { name: "@example-org/acme-connector", version: "0.0.0" },
      "extensions/example-org/acme-connector/src/index.ts": 'import { z } from "zod";\nexport const s = z.string();\n',
    },
    one: { phantomDeps: {}, thirdPartyPhantomDeps: { "@example-org/acme-connector": ["zod"] } },
    none: { phantomDeps: {}, thirdPartyPhantomDeps: {} },
    run: inPlace("workspace-phantom-deps.mjs"),
  },
  {
    name: "host-peer-value-import-ban",
    envVar: "HOST_PEER_BAN_BASE",
    floorPath: "scripts/audit/host-peer-value-import-ban.baseline.json",
    files: {
      "extensions/example-org/acme-connector/package.json": pack("@example-org/acme-connector", {
        kind: "connector",
        serverEntry: "./register.ts",
      }),
      "extensions/example-org/acme-connector/register.ts": 'import { widget } from "@cinatra-ai/sdk-extensions";\nwidget();\n',
    },
    one: { surface: { "@example-org/acme-connector": ["register.ts :: @cinatra-ai/sdk-extensions (widget) L1"] } },
    none: { surface: {} },
    run: copied("host-peer-value-import-ban.mjs"),
  },
  {
    name: "extension-produces-deps-gate, produced-artifact classes",
    envVar: "EXTENSION_PRODUCES_DEPS_BASE",
    floorPath: "scripts/audit/extension-produces-deps-gate.baseline.json",
    files: {
      "tsconfig.json": { compilerOptions: {} },
      "src/app/api/agents/passthrough/route.ts": "const ALLOWED_TOOLS = new Set<string>([]);\n",
      "extensions/example-org/note-agent/package.json": pack("@example-org/note-agent", {
        kind: "agent",
        dependencies: [],
        produces: [{ extension: "@example-org/note-artifact" }],
      }),
      "extensions/example-org/note-artifact/package.json": pack("@example-org/note-artifact", {
        kind: "artifact",
        dependencies: [],
        artifact: { objectTypes: [{ type: NOTE_TYPE.type }] },
      }),
    },
    one: {
      undeclaredProducesDeps: { "@example-org/note-agent": ["@example-org/note-artifact"] },
      unresolvedProducesTargets: {},
      undeclaredToolOwnerDeps: {},
    },
    none: { undeclaredProducesDeps: {}, unresolvedProducesTargets: {}, undeclaredToolOwnerDeps: {} },
    run: inPlace("extension-produces-deps-gate.mjs"),
  },
];

describe.each(GATES)("$name, run as a script", (gate) => {
  /** The base commit holds `point` as the floor, the change `head` (default: untouched), and the base then moves to `main`. */
  function repoOf({ point, head = point, main = point }) {
    const floor = (value) => (value === undefined ? {} : { [gate.floorPath]: value });
    const fixture = makeFloorRepo({ base: { ...gate.files, ...floor(point) }, head: { "other.txt": "1\n", ...floor(head) } });
    fixtures.push(fixture);
    const { root } = fixture;
    if (main !== point) {
      const change = fixtureGit(root, ["rev-parse", "HEAD"]).trim();
      fixtureGit(root, ["checkout", "-q", "--detach", "HEAD~1"]);
      writeFileSync(join(root, gate.floorPath), typeof main === "string" ? main : JSON.stringify(main));
      fixtureGit(root, ["commit", "-q", "-am", "main moves on"]);
      fixtureGit(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
      fixtureGit(root, ["checkout", "-q", "--detach", change]);
    }
    return root;
  }

  function run(root, base = "origin/main") {
    const r = spawnSync(process.execPath, gate.run(root), {
      cwd: root,
      encoding: "utf8",
      env: { ...envWithoutBase(), [gate.envVar]: base },
    });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  }

  it("passes an untouched floor after the base lowered it", () => {
    const r = run(repoOf({ point: gate.one, main: gate.none }));
    expect(r.out).not.toMatch(/GREW/i);
    expect(r.status, r.out).toBe(0);
  });

  it("passes a floor the base holds, and one the base has no file for", () => {
    for (const root of [repoOf({ point: gate.one }), repoOf({ head: gate.one })]) {
      const r = run(root);
      expect(r.status, r.out).toBe(0);
    }
  });

  it("fails a floor the change itself raises", () => {
    const r = run(repoOf({ point: gate.none, head: gate.one }));
    expect(r.status, r.out).toBe(1);
    expect(r.out).toMatch(/BASELINE GREW/i);
  });

  it("compares a floor the change edits with the lowered base, not with the merge base", () => {
    // The merge base lists the occurrence as well, so only the base's own copy shows the growth.
    const r = run(repoOf({ point: gate.one, head: { note: "an edited floor", ...gate.one }, main: gate.none }));
    expect(r.status, r.out).toBe(1);
    expect(r.out).toMatch(/BASELINE GREW/i);
  });

  it.each([FAR_REF, "0".repeat(40), "--output=x"])("fails closed on the base %s, which does not resolve", (base) => {
    const r = run(repoOf({ point: gate.one }), base);
    expect([1, 2], r.out).toContain(r.status);
    expect(r.out).toMatch(/not resolve|cannot be read|flag-like/);
  });

  describe.each([
    ["zero bytes", ""],
    ["null", "null"],
    ["an array", "[]"],
    ["not JSON", "not json"],
  ])("a base floor of %s", (_name, content) => {
    const failsClosed = (r) => {
      expect([1, 2], r.out).toContain(r.status);
      expect(r.out).toMatch(/the floor \S+ on the base "origin\/main" is/);
    };

    it("fails closed when it is the copy compared", () => {
      failsClosed(run(repoOf({ point: content, head: gate.one })));
      failsClosed(run(repoOf({ point: gate.one, head: { note: "an edited floor", ...gate.one }, main: content })));
    });

    it("is not read when the untouched floor is compared with the merge base", () => {
      const r = run(repoOf({ point: gate.one, main: content }));
      expect(r.status, r.out).toBe(0);
    });
  });
});

describe("extension-produces-deps-gate, a base branch that removed the floor file", () => {
  it("keeps the gate's own bootstrap", () => {
    const gate = GATES.find((g) => g.envVar === "EXTENSION_PRODUCES_DEPS_BASE");
    const fixture = makeFloorRepo({ base: gate.files, head: { [gate.floorPath]: gate.one } });
    fixtures.push(fixture);
    const { root } = fixture;
    // The floor lands on the base, the change leaves it, and the base then removes it.
    fixtureGit(root, ["checkout", "-q", "-b", "moved"]);
    fixtureGit(root, ["rm", "-q", gate.floorPath]);
    fixtureGit(root, ["commit", "-q", "-m", "main removes the floor"]);
    fixtureGit(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    fixtureGit(root, ["checkout", "-q", "--detach", "HEAD~1"]);
    const r = spawnSync(process.execPath, gate.run(root), {
      cwd: root,
      encoding: "utf8",
      env: { ...envWithoutBase(), [gate.envVar]: "origin/main" },
    });
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
    expect(r.stdout).toMatch(/gate bootstrap: 1 grandfathered entries/);
  });
});

describe('readBaseFloor with the shape "object"', () => {
  const read = (content) => {
    const fixture = makeFloorRepo({ base: { "floor.json": content }, head: { "other.txt": "1\n" } });
    fixtures.push(fixture);
    return readBaseFloor(fixture.root, "origin/main", "floor.json", "object");
  };

  it("answers the value for an object, its sections unread", () => {
    expect(read("{}")).toEqual({ value: {} });
    expect(read('{"surface":{"a":["b"]}}')).toEqual({ value: { surface: { a: ["b"] } } });
  });

  it.each(["null", "false", "0", '""', "[]"])("answers a problem for %s", (content) => {
    expect(read(content)).toEqual({ problem: expect.stringMatching(/is not an object$/) });
  });
});
