// core-pack-pin-gate tests (cinatra#4853).
//
// The fixture trees are temporary git repositories whose locks pin packages of
// the neutral owner `@example-org/…`; no real pack is named. The last block is
// the TEST OF RECORD: it runs the check over the real tree, with the list
// compared with the base branch on a pull request's run, so the root suite
// (`pnpm test:root`, job "Perpetual core invariants") refuses a raised count,
// a stale count, a grown list or a listed file without a reason on every pull
// request.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BASELINE_REL,
  GATE_REL,
  LINK,
  ODD_NAME,
  REPO_ROOT,
  ScannerError,
  checkBaseGuard,
  hasControlChar,
  isCoreTestPath,
  loadPinnedPacks,
  parseFloor,
  runGate,
  scanCorePins,
  writeBaseline,
} from "../core-pack-pin-gate.mjs";
import {
  GENERATED_HEADER,
  absentPinnedPackages,
  readAbsentPinnedPackages,
  readGeneratedFileRule,
  staleCountsExcusingAbsentPins,
} from "../../extensions/generated-readings.mjs";
import { dropContentAtBase, fixtureGit, makeFloorRepo } from "./floor-base-fixture.mjs";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const DEMO = "@example-org/demo-agent";
const OTHER = "@example-org/other-artifact";
const LOCK = {
  packages: [
    { packageName: DEMO, repo: "example-org/demo-agent", resolvedSha: SHA },
    { packageName: OTHER, repo: "example-org/other-artifact", resolvedSha: "f".repeat(40) },
  ],
};
const LOCKS = {
  "cinatra-required-extensions.lock.json": LOCK,
  "cinatra-dev-extensions.lock.json": { packages: [LOCK.packages[0]] },
};

const roots = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});

function writeTree(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), typeof content === "string" ? content : JSON.stringify(content, null, 2));
  }
}

/** A temporary git repository holding the locks and `files`, every file tracked. */
function tree(files, { links = {}, untracked = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), "core-pack-pin-"));
  roots.push(root);
  fixtureGit(root, ["init", "-q"]);
  writeTree(root, { ...LOCKS, ...files });
  for (const [rel, target] of Object.entries(links)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    symlinkSync(target, join(root, rel));
  }
  fixtureGit(root, ["add", "-A"]);
  writeTree(root, untracked);
  return root;
}

const T = "packages/agents/src/__tests__/";
/** A list whose every file has a reason. */
const floor = (files) => {
  const named = Object.keys(files).sort();
  return named.length ? { note: "test", reasons: { "It reads the pack.": named }, files } : { note: "test", files };
};
const F = "docker/wayflow/tests/fixtures/";
const scan = (files, opts) => scanCorePins(tree(files, opts));
/** One file's findings: `{ package: count }`. */
const one = (rel, src) => {
  const out = {};
  for (const [k, n] of Object.entries(scan({ [rel]: src }))) out[k.split(" :: ")[1]] = n;
  return out;
};

describe("the lexical rule: a string that contains a pinned pack's name, tree path or pin", () => {
  it("finds a package name, a sub-path and a tree path in any string, and counts each mention (red first)", () => {
    const src = `import { x } from "${DEMO}/src/x";
const m = await vi.importActual("${DEMO}");
readFileSync(new URL("../../../../extensions/example-org/demo-agent/cinatra/oas.json", import.meta.url));
const w = "C:\\\\repo\\\\extensions\\\\example-org\\\\other-artifact\\\\x.json";
const t = \`\${ROOT}/extensions/example-org/demo-agent/\${name}\`;
it("${DEMO} loads", () => {});`;
    expect(one(`${T}demo.test.ts`, src)).toEqual({ [DEMO]: 5, [OTHER]: 1 });
  });

  it("compares without case, at a token boundary only", () => {
    const hits = `const a = "@Example-Org/DEMO-AGENT"; const b = "see extensions/example-org/demo-agent.";`;
    expect(one(`${T}case.test.ts`, hits)).toEqual({ [DEMO]: 2 });
    const misses = `const a = "${DEMO}-extra"; const b = "myextensions/example-org/demo-agent";
const c = "extensions/example-org/demo-agent.json"; const d = "x${DEMO}"; const e = "${DEMO}_v2";`;
    expect(one(`${T}miss.test.ts`, misses)).toEqual({});
  });

  it("finds 7 or more leading hex digits of a pinned commit, not 6, not a longer token, not another commit", () => {
    const src = `const a = "copied at ${SHA.slice(0, 7).toUpperCase()}"; const b = "${SHA}";
const c = "${SHA.slice(0, 6)}"; const d = "${SHA.slice(0, 8)}aa"; const e = "${SHA.slice(1, 9)}"; const g = "v${SHA.slice(0, 8)}";`;
    expect(one(`${T}sha.test.ts`, src)).toEqual({ [DEMO]: 2 });
  });

  it("reads every string value and key of a JSON fixture, after its escapes decode", () => {
    const raw = `{"component_type":"Flow","metadata":{"packageName":"@example-org\\/demo-agent","pin":"\\u0030123456789ab"},
"@example-org/other-artifact":{"source":"extensions\\\\example-org\\\\other-artifact\\\\flow.json"}}`;
    expect(one(`${F}flow.json`, raw)).toEqual({ [DEMO]: 2, [OTHER]: 2 });
  });

  it("exempts only a type-only load's specifier; a value load, a test title and any other string count", () => {
    const typeOnly = {
      importType: `import type { X } from "${DEMO}";`,
      exportType: `export type { X } from "${DEMO}";`,
      importEqualsType: `import type X = require("${DEMO}");`,
      typeofImport: `type M = typeof import("${DEMO}");`,
    };
    const counted = {
      namedTypes: `import { type X } from "${DEMO}";`,
      title: `describe("${DEMO}", () => {});`,
      require: `const m = require("${DEMO}");`,
      // The `vi` is spliced in so that this file's own text holds no mock call:
      // vitest turns every static import of a file whose text shows one into a
      // dynamic import, and a missing module is then reported by a root path
      // (`/scripts/…`) that the red-first check cannot match to the file the
      // change adds. The fixture text is the same.
      mock: `${"vi"}.mock("${DEMO}", () => ({}));`,
    };
    const files = {};
    for (const [k, v] of Object.entries({ ...typeOnly, ...counted })) files[`${T}${k}.test.ts`] = v;
    expect(Object.keys(scan(files))).toEqual(Object.keys(counted).sort().map((k) => `${T}${k}.test.ts :: ${DEMO}`));
  });

  it("exempts exactly the module specifier of a type load; every other string of the same form counts", () => {
    const counted = {
      typeArgument: `type R = import("./neutral").Registry<"${DEMO}">;`,
      typeofAttribute: `type R = typeof import("./neutral", { with: { "resolution-mode": "${DEMO}" } });`,
      importAttribute: `import type { X } from "./neutral" with { type: "${DEMO}" };`,
      exportAttribute: `export type { X } from "./neutral" with { type: "${DEMO}" };`,
      specifierAndArgument: `type R = import("${DEMO}").Registry<"${DEMO}">;`,
    };
    const files = {};
    for (const [k, v] of Object.entries(counted)) files[`${T}${k}.test.ts`] = v;
    const found = scan(files);
    expect(Object.keys(found)).toEqual(Object.keys(counted).sort().map((k) => `${T}${k}.test.ts :: ${DEMO}`));
    expect(found[`${T}specifierAndArgument.test.ts :: ${DEMO}`]).toBe(1);
  });

  it("does not read comments, made-up packs, or segments joined by code (out of scope: the first limit)", () => {
    const src = `// reads extensions/example-org/demo-agent/cinatra/oas.json
/* ${DEMO} */
const a = "@example-org/made-up-agent";
const b = path.join(ROOT, "extensions", "example-org", "demo-agent");
const c = "@example-org/" + "demo-agent";`;
    expect(one(`${T}c.test.ts`, src)).toEqual({});
  });
});

describe("a file the manifest generator writes is not read (cinatra#6727)", () => {
  const GEN = "src/lib/generated/__tests__/maps.test.ts";
  const naming = `const KEYS = ["${DEMO}::detail"];\nexport { KEYS };\n`;

  it("does not read a file under the generated folder whose first line is the generator's header", () => {
    expect(scan({ [GEN]: `${GENERATED_HEADER} \u2014 DO NOT EDIT BY HAND.\n${naming}` })).toEqual({});
  });

  it("still reads a hand-written test that names a pinned pack", () => {
    expect(one(`${T}hand.test.ts`, naming)).toEqual({ [DEMO]: 1 });
    expect(one(GEN, naming)).toEqual({ [DEMO]: 1 });
  });

  it("still reads a file that carries the header anywhere other than its first line", () => {
    expect(one(GEN, `// a hand-written test\n${GENERATED_HEADER}\n${naming}`)).toEqual({ [DEMO]: 1 });
    expect(one(GEN, `${naming}${GENERATED_HEADER}\n`)).toEqual({ [DEMO]: 1 });
    expect(one(GEN, ` ${GENERATED_HEADER}\n${naming}`)).toEqual({ [DEMO]: 1 });
  });

  it("still reads a file outside the generated folder, even when its first line is the header", () => {
    expect(one(`${T}copied.test.ts`, `${GENERATED_HEADER}\n${naming}`)).toEqual({ [DEMO]: 1 });
  });
});

describe("which files: tracked core tests and JSON fixtures, as git lists them", () => {
  it("selects core test and fixture paths only", () => {
    expect(isCoreTestPath("packages/agents/src/__tests__/a.test.ts")).toBe(true);
    expect(isCoreTestPath("src/lib/thing.spec.tsx")).toBe(true);
    expect(isCoreTestPath(`${F}f.json`)).toBe(true);
    expect(isCoreTestPath("src/lib/thing.ts")).toBe(false);
    // A fixture file beside the code it feeds: its name ends in "fixture" or "fixtures", alone or followed by "data", in any case and whatever stands before it.
    for (const name of ["fixtures.ts", "fixture.json", "conformance-fixtures.ts", "card-fixture.tsx", "a.fixtures.mjs", "card-fixture-data.ts", "a.fixture.oas.json", "card fixtures.ts", "cardFixtures.ts", "cardFixtureData.ts", "card-FIXTURES.ts", "card-FiXtures.ts", "FIXTURE_DATA.json", "fixtures.data.ts", "fixtures.d.ts", "cardFixtures.d.mts"]) {
      expect([name, isCoreTestPath(`packages/chat/src/views/${name}`)]).toEqual([name, true]);
    }
    for (const name of ["fixture-seeder.ts", "dev-fixture-secret.ts", "cardFixturesPanel.tsx", "fixtures.md"]) {
      expect([name, isCoreTestPath(`packages/chat/src/views/${name}`)]).toEqual([name, false]);
    }
    // The word stands between two dots, whatever follows it.
    for (const name of ["card.test.d.ts", "card.spec.d.mts", "card.test.unit.ts", "card.fixture.d.ts"]) expect([name, isCoreTestPath(`src/lib/${name}`)]).toEqual([name, true]);
    for (const name of ["test.ts", "card-test.ts", "cardtest.d.ts"]) expect([name, isCoreTestPath(`src/lib/${name}`)]).toEqual([name, false]);
    // A declaration file of a test folder is TypeScript like any other; one of the product is not a test.
    for (const end of ["d.ts", "d.mts", "d.cts"]) expect([end, isCoreTestPath(`src/lib/__tests__/types.${end}`)]).toEqual([end, true]);
    expect(isCoreTestPath("src/types/css-modules.d.ts")).toBe(false);
    expect(isCoreTestPath("extensions/example-org/demo-agent/__tests__/a.test.ts")).toBe(false);
    expect(isCoreTestPath("docker/wayflow/tests/test_demo.py")).toBe(false);
  });

  it("finds a pinned pack in a fixture file beside the code it feeds", () => {
    expect(scan({ "packages/chat/src/views/fixtures.ts": `export const A = "${DEMO}";\n`, "packages/chat/src/views/view.ts": `export const B = "${DEMO}";\n` })).toEqual({
      [`packages/chat/src/views/fixtures.ts :: ${DEMO}`]: 1,
    });
  });

  it("finds a pinned pack in the declaration file of a test folder", () => {
    expect(scan({ "src/lib/__tests__/support/pack.d.ts": `declare module "${DEMO}" {\n  export const A: string;\n}\n` })).toEqual({
      [`src/lib/__tests__/support/pack.d.ts :: ${DEMO}`]: 1,
    });
  });

  it("reads tracked files only; a tracked symbolic link is a finding by itself, never followed", () => {
    const found = scan(
      { "src/lib/pin.json": { source: `extensions/example-org/demo-agent` } },
      { links: { [`${F}linked.json`]: "../../../../src/lib/pin.json" }, untracked: { [`${T}new.test.ts`]: `import "${DEMO}";` } },
    );
    expect(found).toEqual({ [`${F}linked.json :: ${LINK}`]: 1 });
  });

  it("lists a tracked file whose name holds a newline, and judges its content (names are read as git's NUL-delimited paths)", (ctx) => {
    const rel = `${T}two\nlines.test.ts`; // built at run time: this file's text holds no such name
    const probe = mkdtempSync(join(tmpdir(), "core-pack-pin-name-"));
    roots.push(probe);
    try {
      writeFileSync(join(probe, "a\nb"), "x");
    } catch (e) {
      ctx.skip(`this file system refuses a file name with a newline (${e.code ?? e.message}); the case cannot run here`);
    }
    const found = scan({ [rel]: `const d = "${DEMO}";\nconst o = "${OTHER}/x";\n` });
    expect(found).toEqual({ [`${rel} :: ${ODD_NAME}`]: 1, [`${rel} :: ${DEMO}`]: 1, [`${rel} :: ${OTHER}`]: 1 });
    // A name with a control character and clean content is still a finding by itself.
    expect(scan({ [`${T}tab\there.test.ts`]: `const a = 1;\n` })).toEqual({ [`${T}tab\there.test.ts :: ${ODD_NAME}`]: 1 });
  });

  it("calls a code point below 0x20 or 0x7f a control character, nothing else", () => {
    for (const c of ["\0", "\t", "\n", "\x1f", "\x7f"]) expect(hasControlChar(`a${c}b`), JSON.stringify(c)).toBe(true);
    for (const c of [" ", "~", "\x80", "\u00e4", "\u{1f600}"]) expect(hasControlChar(`a${c}b`), JSON.stringify(c)).toBe(false);
  });

  it("is a link finding even when the link dangles; a listed path missing on disk is a scanner error, not a skip", () => {
    const dangling = scan({}, { links: { [`${F}gone.json`]: "../nowhere.json" } });
    expect(dangling).toEqual({ [`${F}gone.json :: ${LINK}`]: 1 });
    const root = tree({ [`${T}deleted.test.ts`]: "const a = 1;\n", [`${T}kept.test.ts`]: "const b = 2;\n" });
    rmSync(join(root, `${T}deleted.test.ts`));
    expect(() => scanCorePins(root)).toThrow(ScannerError);
    expect(() => scanCorePins(root)).toThrow(/deleted\.test\.ts.*listed by git/);
  });

  it("fails on a test file or a JSON fixture that does not parse, and on a missing lock", () => {
    expect(() => scan({ [`${T}broken.test.ts`]: `const a = ;` })).toThrow(ScannerError);
    expect(() => scan({ [`${F}broken.json`]: `{ component_type: "Flow" }` })).toThrow(ScannerError);
    const root = tree({});
    rmSync(join(root, "cinatra-dev-extensions.lock.json"));
    expect(() => loadPinnedPacks(root)).toThrow(ScannerError);
  });
});

describe("the list: per file, a count per pinned package", () => {
  const PIN_TEST = `${T}demo.test.ts`;
  const PIN_SRC = `const d = "${DEMO}";\n`;
  const held = floor({ [PIN_TEST]: { [DEMO]: 1 } });

  describe("a listed file without a reason fails (cinatra#7621)", () => {
    const other = `${T}other.test.ts`;
    const third = `${T}third.test.ts`;
    const tracked = { [PIN_TEST]: PIN_SRC, [other]: `const o = "${OTHER}";\n`, [third]: PIN_SRC };
    const files = { [PIN_TEST]: { [DEMO]: 1 }, [other]: { [OTHER]: 1 }, [third]: { [DEMO]: 1 } };
    const reads = "It reads the pack.";
    const checks = "The name of the pack is what the test checks.";
    it.each([
      ["no reasons at all", undefined, [PIN_TEST, other, third]],
      ["an empty reasons object", {}, [PIN_TEST, other, third]],
      ["a reason for one file of three", { [reads]: [other] }, [PIN_TEST, third]],
      ["one file left over beside two reasons", { [reads]: [PIN_TEST], [checks]: [other] }, [third]],
      ["one reason for all", { [reads]: [PIN_TEST, other, third] }, []],
      ["all files spread over two reasons", { [reads]: [PIN_TEST, third], [checks]: [other] }, []],
    ])("%s", (_name, reasons, unreasoned) => {
      const root = tree({ ...tracked, [BASELINE_REL]: { note: "test", ...(reasons && { reasons }), files } });
      const r = runGate({ root, env: {} });
      expect({ unreasoned: r.unreasoned, ok: r.ok, added: r.added, stale: r.stale }).toEqual({ unreasoned, ok: unreasoned.length === 0, added: [], stale: [] });
      const failed = r.lines.filter((l) => l.includes("has no reason"));
      expect(failed.map((l) => unreasoned.find((f) => l.includes(f)))).toEqual(unreasoned);
    });

    it("the writer adds no reason: it writes the counts of such a list, and the check still fails", () => {
      const root = tree({ [PIN_TEST]: PIN_SRC, [BASELINE_REL]: { note: "test", files: held.files } });
      expect(writeBaseline({ root, env: {} }).ok).toBe(true);
      const written = JSON.parse(readFileSync(join(root, BASELINE_REL), "utf8"));
      expect(written).not.toHaveProperty("reasons");
      expect(written.files).toEqual(held.files);
      const r = runGate({ root, env: {} });
      expect({ ok: r.ok, unreasoned: r.unreasoned, added: r.added, stale: r.stale }).toEqual({ ok: false, unreasoned: [PIN_TEST], added: [], stale: [] });
    });

    it("a listed file without any count fails too, with a reason and without one", () => {
      const empty = { [PIN_TEST]: {} };
      const without = runGate({ root: tree({ [BASELINE_REL]: { note: "test", files: empty } }), env: {} });
      expect({ ok: without.ok, unreasoned: without.unreasoned }).toEqual({ ok: false, unreasoned: [PIN_TEST] });
      const withOne = runGate({ root: tree({ [BASELINE_REL]: { note: "test", reasons: { [reads]: [PIN_TEST] }, files: empty } }), env: {} });
      expect({ ok: withOne.ok, unlisted: withOne.unlisted }).toEqual({ ok: false, unlisted: [PIN_TEST] });
    });

    it("an empty list needs no reason", () => {
      expect(runGate({ root: tree({ [BASELINE_REL]: { note: "test", files: {} } }), env: {} }).ok).toBe(true);
    });
  });

  it("fails a reason for a file the committed list does not hold", () => {
    const other = `${T}other.test.ts`;
    const reasons = { "It reads the pack.": [PIN_TEST, other] };
    // An entry without a count holds nothing either.
    for (const files of [held.files, { ...held.files, [other]: {} }]) {
      const root = tree({ [PIN_TEST]: PIN_SRC, [BASELINE_REL]: { ...held, files, reasons } });
      const r = runGate({ root, env: {} });
      expect(r.ok).toBe(false);
      expect(r.lines.join("\n")).toContain(other);
      expect(r.unlisted).toEqual([other]);
    }
  });

  it("refuses malformed reasons on the check and the write, leaving the list alone", () => {
    const why = "It reads the pack.";
    for (const reasons of [
      null, [], "bad", { " ": [PIN_TEST] }, { [why]: [] }, { [why]: PIN_TEST }, { [why]: [1] },
      { [why]: [PIN_TEST, PIN_TEST] }, { [why]: [PIN_TEST], "It loads the pack.": [PIN_TEST] },
      { [why]: [`${T}other.test.ts`, PIN_TEST] },
    ]) {
      const list = JSON.stringify({ ...held, reasons });
      const root = tree({ [PIN_TEST]: PIN_SRC, [BASELINE_REL]: list });
      expect(runGate({ root, env: {} }).ok, list).toBe(false);
      expect(writeBaseline({ root, env: {} }).ok, list).toBe(false);
      expect(readFileSync(join(root, BASELINE_REL), "utf8")).toBe(list);
    }
  });

  it("passes the counts it holds, also after lines move; fails a new mention; fails a count that fell", () => {
    expect(runGate({ root: tree({ [PIN_TEST]: PIN_SRC, [BASELINE_REL]: held }), env: {} }).ok).toBe(true);
    expect(runGate({ root: tree({ [PIN_TEST]: `\n\n// moved\n${PIN_SRC}`, [BASELINE_REL]: held }), env: {} }).ok).toBe(true);

    const added = runGate({ root: tree({ [PIN_TEST]: `${PIN_SRC}const e = "${DEMO}/x";\n`, [BASELINE_REL]: held }), env: {} });
    expect(added.ok).toBe(false);
    expect(added.added).toEqual([`${PIN_TEST} :: ${DEMO} (1 -> 2)`]);

    const stale = runGate({ root: tree({ [BASELINE_REL]: held }), env: {} });
    expect(stale.ok).toBe(false);
    expect(stale.stale).toEqual([`${PIN_TEST} :: ${DEMO} (1 -> 0)`]);
  });

  it("fails closed on an absent or malformed list", () => {
    expect(runGate({ root: tree({}), env: {} }).ok).toBe(false);
    for (const bad of [{ entries: [] }, floor({ [PIN_TEST]: { [DEMO]: 0 } }), floor({ [PIN_TEST]: [] })]) {
      expect(runGate({ root: tree({ [BASELINE_REL]: bad }), env: {} }).ok, JSON.stringify(bad)).toBe(false);
    }
  });

  describe("compared with the base branch (CORE_PACK_PIN_BASE)", () => {
    const env = { CORE_PACK_PIN_BASE: "origin/main" };
    const repo = (base, head) => {
      const r = makeFloorRepo({ base: { ...LOCKS, ...base }, head });
      roots.push(r.root);
      return r.root;
    };
    const OTHER_TEST = `${T}other.test.ts`;
    const OTHER_SRC = `import { m } from "${OTHER}";\n`;

    it("lets the list shrink against the base", () => {
      const root = repo(
        { [GATE_REL]: "// check", [PIN_TEST]: PIN_SRC, [OTHER_TEST]: OTHER_SRC, [BASELINE_REL]: floor({ [PIN_TEST]: { [DEMO]: 1 }, [OTHER_TEST]: { [OTHER]: 1 } }) },
        { [OTHER_TEST]: "// moved to the pack's own CI\n", [BASELINE_REL]: held },
      );
      const r = runGate({ root, env });
      expect(r.lines.join("\n")).toMatch(/does not grow/);
      expect(r.ok).toBe(true);
    });

    it("refuses a list that grew against the base, even when the tree matches it", () => {
      const root = repo(
        { [GATE_REL]: "// check", [PIN_TEST]: PIN_SRC, [BASELINE_REL]: held },
        { [PIN_TEST]: `${PIN_SRC}${PIN_SRC}`, [BASELINE_REL]: floor({ [PIN_TEST]: { [DEMO]: 2 } }) },
      );
      const r = runGate({ root, env });
      expect(r.ok).toBe(false);
      expect(r.lines.join("\n")).toMatch(/GREW[\s\S]*demo-agent \(1 -> 2\)/);
    });

    it("imposes nothing on the introducing change (the base holds neither the list nor the check)", () => {
      const r = runGate({ root: repo({ [PIN_TEST]: PIN_SRC }, { [GATE_REL]: "// check", [BASELINE_REL]: held }), env });
      expect(r.ok).toBe(true);
      expect(r.lines.join("\n")).toMatch(/introducing change/);
    });

    it("fails closed when the base holds the list and cannot read it, also without the check", () => {
      const root = repo({ [PIN_TEST]: PIN_SRC, [BASELINE_REL]: floor({}) }, { [GATE_REL]: "// check", [BASELINE_REL]: held });
      dropContentAtBase(root, BASELINE_REL);
      const r = runGate({ root, env });
      expect(r.ok).toBe(false);
      expect(r.lines.join("\n")).toContain(`${BASELINE_REL} cannot be read on the base`);
    });

    it("fails closed when the base holds the check but not its list, or does not resolve", () => {
      const root = repo({ [GATE_REL]: "// check", [PIN_TEST]: PIN_SRC }, { [BASELINE_REL]: held });
      expect(runGate({ root, env }).ok).toBe(false);
      expect(runGate({ root, env: { CORE_PACK_PIN_BASE: "origin/nope" } }).ok).toBe(false);
    });
  });
});

describe("the list writer only shrinks (--write-baseline)", () => {
  const PIN_TEST = `${T}demo.test.ts`;
  const PIN_SRC = `const d = "${DEMO}";\n`;
  const OTHER_TEST = `${T}other.test.ts`;
  const OTHER_SRC = `const d = "extensions/example-org/other-artifact";\n`;
  const env = { CORE_PACK_PIN_BASE: "origin/main" };
  const repo = (base, head) => {
    const r = makeFloorRepo({ base: { ...LOCKS, ...base }, head });
    roots.push(r.root);
    return r.root;
  };
  const filesAt = (root) => JSON.parse(readFileSync(join(root, BASELINE_REL), "utf8")).files;

  it("keeps a reason for the files left on the list and drops it with the last one", () => {
    const why = "It reads the pack.";
    const files = { [PIN_TEST]: { [DEMO]: 1 }, [OTHER_TEST]: { [OTHER]: 1 } };
    const root = tree({ [PIN_TEST]: PIN_SRC, [BASELINE_REL]: { files, reasons: { [why]: [PIN_TEST, OTHER_TEST] } } });
    const list = () => JSON.parse(readFileSync(join(root, BASELINE_REL), "utf8"));
    expect(runGate({ root, env: {} }).unlisted).toEqual([]); // the other file is stale, still listed
    expect(writeBaseline({ root, env: {} }).ok).toBe(true);
    expect(list().reasons).toEqual({ [why]: [PIN_TEST] });
    writeTree(root, { [PIN_TEST]: "// moved to the pack's own CI\n" });
    expect(writeBaseline({ root, env: {} }).ok).toBe(true);
    expect(list()).not.toHaveProperty("reasons");
  });

  it("refuses a missing list when the base holds one; writes nothing", () => {
    const root = repo({ [GATE_REL]: "// check", [PIN_TEST]: PIN_SRC, [BASELINE_REL]: floor({ [PIN_TEST]: { [DEMO]: 1 } }) }, { [OTHER_TEST]: OTHER_SRC });
    rmSync(join(root, BASELINE_REL));
    const r = writeBaseline({ root, env });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toMatch(/REFUSED[\s\S]*missing/);
    expect(existsSync(join(root, BASELINE_REL))).toBe(false);
  });

  it("refuses a list that is JSON null or not a list", () => {
    for (const bad of ["null\n", "{}\n", "not json"]) {
      const root = repo({ [GATE_REL]: "// check", [PIN_TEST]: PIN_SRC, [BASELINE_REL]: floor({ [PIN_TEST]: { [DEMO]: 1 } }) }, { [BASELINE_REL]: bad });
      const r = writeBaseline({ root, env });
      expect(r.ok, bad).toBe(false);
      expect(readFileSync(join(root, BASELINE_REL), "utf8")).toBe(bad);
    }
  });

  it("refuses to seed without a base, and names the variable to set", () => {
    const root = tree({ [PIN_TEST]: PIN_SRC });
    const r = writeBaseline({ root, env: {} });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toMatch(/CORE_PACK_PIN_BASE/);
    expect(existsSync(join(root, BASELINE_REL))).toBe(false);
  });

  it("shrinks: lowers a count and drops an entry whose mentions are gone", () => {
    const root = repo(
      { [GATE_REL]: "// check", [PIN_TEST]: `${PIN_SRC}${PIN_SRC}`, [OTHER_TEST]: OTHER_SRC, [BASELINE_REL]: floor({ [PIN_TEST]: { [DEMO]: 2 }, [OTHER_TEST]: { [OTHER]: 1 } }) },
      { [PIN_TEST]: PIN_SRC, [OTHER_TEST]: "// moved to the pack's own CI\n" },
    );
    const r = writeBaseline({ root, env });
    expect(r.ok, r.lines.join("\n")).toBe(true);
    expect(filesAt(root)).toEqual({ [PIN_TEST]: { [DEMO]: 1 } });
  });

  it("refuses growth: a new mention, and a count the head list raised over the base list", () => {
    const root = repo(
      { [GATE_REL]: "// check", [PIN_TEST]: PIN_SRC, [BASELINE_REL]: floor({ [PIN_TEST]: { [DEMO]: 1 } }) },
      { [PIN_TEST]: `${PIN_SRC}${PIN_SRC}`, [OTHER_TEST]: OTHER_SRC, [BASELINE_REL]: floor({ [PIN_TEST]: { [DEMO]: 2 }, [OTHER_TEST]: { [OTHER]: 1 } }) },
    );
    const r = writeBaseline({ root, env });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toMatch(/REFUSED[\s\S]*demo-agent \(1 -> 2\)[\s\S]*other-artifact \(0 -> 1\)/);
    expect(filesAt(root)).toEqual({ [PIN_TEST]: { [DEMO]: 1 } });
    // Without a base, a mention the list does not hold is refused as well.
    const local = tree({ [PIN_TEST]: PIN_SRC, [OTHER_TEST]: OTHER_SRC, [BASELINE_REL]: floor({ [PIN_TEST]: { [DEMO]: 1 } }) });
    expect(writeBaseline({ root: local, env: {} }).ok).toBe(false);
    expect(filesAt(local)).toEqual({ [PIN_TEST]: { [DEMO]: 1 } });
  });

  it("seeds the introducing change: the base holds neither the list nor the check", () => {
    const root = repo({ [PIN_TEST]: PIN_SRC }, { [GATE_REL]: "// check", [OTHER_TEST]: OTHER_SRC });
    const r = writeBaseline({ root, env });
    expect(r.ok, r.lines.join("\n")).toBe(true);
    expect(r.lines.join("\n")).toMatch(/SEEDED/);
    expect(JSON.parse(readFileSync(join(root, BASELINE_REL), "utf8"))).not.toHaveProperty("reasons");
    expect(filesAt(root)).toEqual({ [OTHER_TEST]: { [OTHER]: 1 }, [PIN_TEST]: { [DEMO]: 1 } });
  });
});

// ---------------------------------------------------------------------------
// THE TEST OF RECORD: the check over the real tree, on every pull request of
// the application (the root suite runs in the job "Perpetual core invariants";
// on a pull request's run GITHUB_BASE_REF names the base the list is compared
// with).
// ---------------------------------------------------------------------------

// The generator writes the files under src/lib/generated/ for the extensions
// present (cinatra#5324); a job with only the required extensions writes them
// again for that set. A count of such a file for an ABSENT pack (named by a
// lock and not on disk, the generator's own presence read) falls there by
// construction and is not a stale count. A generated file is one with the
// generator's place AND header on disk (readGeneratedFileRule); a hand-added or
// gone file under that folder is counted like any other. A pack that no lock names is never
// excused, and with every pinned pack present (the full tree) nothing is set
// aside, so every fallen count still fails. The rule is absentPinnedPackages
// and staleCountsExcusingAbsentPins (scripts/extensions/generated-readings.mjs).

describe("a stale count of a generated file is set aside only for a pack a lock pins and the disk lacks (cinatra#5324)", () => {
  const RETIRED = "@example-org/retired-agent";
  const EXTRA = "@example-org/extra-agent";
  const line = (file, pack) => `${file} :: ${pack} (1 -> 0)`;
  const GEN = "src/lib/generated/x.test.ts";
  const HAND = "src/lib/generated/__tests__/hand-added.test.ts";
  const locks = [{ packages: [{ packageName: DEMO }] }, { packages: [{ packageName: OTHER }] }];
  // The made-up tree's generated files: GEN carries the generator's header, HAND does not.
  const isGen = (file) => file === GEN;
  const staleAfter = (lines, present) => staleCountsExcusingAbsentPins(lines, absentPinnedPackages(locks, present), isGen);

  it("keeps every stale count while every pinned pack is present (the full tree)", () => {
    expect(typeof staleCountsExcusingAbsentPins).toBe("function");
    expect(typeof absentPinnedPackages).toBe("function");
    const lines = [line(GEN, DEMO), line("src/x.test.ts", DEMO)];
    expect(staleAfter(lines, new Set([DEMO, OTHER]))).toEqual(lines);
  });

  it("keeps the count of a pack retired from every lock and from disk, in the full tree", () => {
    expect(typeof staleCountsExcusingAbsentPins).toBe("function");
    expect(staleAfter([line(GEN, RETIRED)], new Set([DEMO, OTHER]))).toEqual([line(GEN, RETIRED)]);
  });

  it("sets aside a generated file's count of a pinned pack missing on disk, never a count outside the generated files", () => {
    expect(typeof staleCountsExcusingAbsentPins).toBe("function");
    expect(staleAfter([line(GEN, DEMO), line("src/x.test.ts", DEMO)], new Set([OTHER]))).toEqual([line("src/x.test.ts", DEMO)]);
  });

  it("keeps the count of a pack on disk that no lock names, and of a retired pack, while another pinned pack is missing", () => {
    expect(typeof absentPinnedPackages).toBe("function");
    expect([...absentPinnedPackages(locks, new Set([OTHER, EXTRA]))]).toEqual([DEMO]);
    expect(staleAfter([line(GEN, EXTRA), line(GEN, RETIRED)], new Set([OTHER, EXTRA]))).toEqual([line(GEN, EXTRA), line(GEN, RETIRED)]);
  });

  it("keeps the count of a hand-added file under the generated folder while a pinned pack is missing", () => {
    expect(typeof staleCountsExcusingAbsentPins).toBe("function");
    expect(staleAfter([line(HAND, DEMO), line(GEN, DEMO)], new Set([OTHER]))).toEqual([line(HAND, DEMO)]);
    expect(() => staleCountsExcusingAbsentPins([line(GEN, DEMO)], new Set([DEMO]))).toThrow("generated-file rule");
  });

  it("reads a file as generated by its place and the generator's header on disk; a hand-added or gone file is not", () => {
    expect(typeof readGeneratedFileRule).toBe("function");
    const root = mkdtempSync(join(tmpdir(), "pack-pin-generated-"));
    try {
      mkdirSync(join(root, "src/lib/generated/__tests__"), { recursive: true });
      writeFileSync(join(root, GEN), `${GENERATED_HEADER}\nexport {};\n`);
      writeFileSync(join(root, HAND), "export {};\n");
      writeFileSync(join(root, "src/x.test.ts"), `${GENERATED_HEADER}\nexport {};\n`);
      const rule = readGeneratedFileRule(root);
      expect([GEN, HAND, "src/x.test.ts", "src/lib/generated/gone.test.ts"].map(rule)).toEqual([true, false, false, false]);
      const lines = [line(GEN, DEMO), line(HAND, DEMO), line("src/lib/generated/gone.test.ts", DEMO)];
      expect(staleCountsExcusingAbsentPins(lines, new Set([DEMO]), rule)).toEqual(lines.slice(1));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses locks that pin no package or an entry without a name", () => {
    expect(typeof absentPinnedPackages).toBe("function");
    expect(() => absentPinnedPackages([{ packages: [] }, {}], new Set())).toThrow("pin no package");
    expect(() => absentPinnedPackages([{ packages: [{}] }], new Set())).toThrow("no package name");
  });
});

describe("test of record: no core test or fixture names a pinned pack beyond the list", () => {
  it("the real tree holds no raised count, no stale count and no listed file without a reason, and the list did not grow", () => {
    const r = runGate({ root: REPO_ROOT, env: process.env });
    const absent = readAbsentPinnedPackages(REPO_ROOT);
    const guard = checkBaseGuard({
      root: REPO_ROOT,
      env: process.env,
      headFloor: parseFloor(readFileSync(join(REPO_ROOT, BASELINE_REL), "utf8")),
    });
    const stale = staleCountsExcusingAbsentPins(r.stale ?? [], absent, readGeneratedFileRule(REPO_ROOT));
    expect({ guard: guard.ok, added: r.added, stale, unlisted: r.unlisted, unreasoned: r.unreasoned }, r.lines.join("\n")).toEqual({ guard: true, added: [], stale: [], unlisted: [], unreasoned: [] });
  }, 120_000);
});
