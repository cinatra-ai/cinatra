// core-own-scope-gate tests (cinatra#7871).
//
// The check is imported inside each test, so a checkout without it fails every
// case by an assertion. The fixtures are made-up core files. The last block is
// the TEST OF RECORD: it holds the committed list against the real tree and, on
// a pull request's run, against the base.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { makeFloorRepo } from "./floor-base-fixture.mjs";

const LIST = "scripts/audit/core-own-scope-gate.recorded.json";
const GATE_FILE = "scripts/audit/core-own-scope-gate.mjs";

async function gate() {
  try {
    return await import("../core-own-scope-gate.mjs");
  } catch (err) {
    expect.fail(`the own scope check does not load: ${err?.message ?? err}`);
  }
}

const cleanups = [];
afterEach(() => cleanups.splice(0).forEach((clean) => clean()));

function tree(files) {
  const root = mkdtempSync(join(tmpdir(), "core-own-scope-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

const listOf = (...places) => JSON.stringify({ places: places.map(([file, code, count = 1, reason = "a made-up reason"]) => ({ file, code, count, reason })) });
const CUT = 'name.replace("@cinatra-ai/", "")';
const CUT_FILE = `export const short = (name) => ${CUT};\n`;

function run(m, root, env = {}) {
  const lines = [];
  const out = { log: (line) => lines.push(line), error: (line) => lines.push(line) };
  const code = m.main([], { repoRoot: root, env: { GITHUB_EVENT_NAME: "", GITHUB_BASE_REF: "", ...env }, out });
  return { code, text: lines.join("\n") };
}

describe("the forms the check reads", () => {
  it.each([
    ["a comparison", 'if (scope === "cinatra-ai") go();', 'scope === "cinatra-ai"'],
    ["a comparison with the scope in front of an open name", "if (name !== `@cinatra-ai/${slug}`) go();", "name !== `@cinatra-ai/${slug}`"],
    ["a comparison with a chain", 'const own = name === "@cinatra-ai/" + slug;', 'name === "@cinatra-ai/" + slug'],
    ["a case", 'switch (scope) { case "@cinatra-ai": go(); }', 'case "@cinatra-ai"'],
    ["a text test", 'name.startsWith("@cinatra-ai/")', 'name.startsWith("@cinatra-ai/")'],
    ["a cut", CUT, CUT],
    ["a split", 'name.split("@cinatra-ai/")', 'name.split("@cinatra-ai/")'],
    ["a pattern", 'name.replace(/^@cinatra-ai\\//, "")', "/^@cinatra-ai\\//"],
    ["a pattern with an open name", "/^@cinatra-ai\\/([a-z0-9-]+)$/.exec(name)", "/^@cinatra-ai\\/([a-z0-9-]+)$/"],
    ["a pattern given as text", 'new RegExp("^@cinatra-ai/")', 'new RegExp("^@cinatra-ai/")'],
    ["a list", '["@cinatra-ai", "@acme"].includes(scope)', '["@cinatra-ai", "@acme"].includes(scope)'],
    ["a set in a const", 'const OWN = new Set(["cinatra-ai"]); OWN.has(scope);', "OWN.has(scope)"],
    ["a const", 'const OWN = "@cinatra-ai"; name.startsWith(`${OWN}/`);', "name.startsWith(`${OWN}/`)"],
  ])("finds %s", async (_form, code, place) => {
    expect((await gate()).scanSource("src/lib/made-up.ts", code)).toEqual([place]);
  });

  it.each([
    ["a package name in the scope", 'name === "@cinatra-ai/host"; name.startsWith("@cinatra-ai/host/");'],
    ["a pattern for one package", "/^@cinatra-ai\\/host$/.test(name)"],
    ["a longer scope", '/^@cinatra-ai-labs\\//.test(name); scope === "cinatra-ai-labs";'],
    ["every scope alike", 'name.replace(/^@[^/]+\\//, "")'],
    ["the scope as a default", 'const scope = vendor ? `@${vendor}` : "@cinatra-ai";'],
    ["the scope in a path", 'join(root, "cinatra-ai", slug)'],
    ["a comment", '// name.replace("@cinatra-ai/", "")\nexport {};'],
    ["a parameter with the name of a const", 'const OWN = "@cinatra-ai"; export const f = (OWN, name) => name === OWN;'],
  ])("passes %s", async (_form, code) => {
    expect((await gate()).scanSource("src/lib/made-up.ts", code)).toEqual([]);
  });

  it("follows a scope constant that another core file exports, also under a local name", async () => {
    const m = await gate();
    const root = tree({
      "packages/made-up/src/scope.ts": 'export const OWN_SCOPE = "@cinatra-ai";\n',
      "src/lib/a.ts": 'import { OWN_SCOPE } from "@cinatra-ai/made-up";\nexport const own = (s) => s === OWN_SCOPE;\n',
      "src/lib/b.ts": 'import { OWN_SCOPE as MINE } from "@cinatra-ai/made-up";\nexport const own = (s) => s !== MINE;\n',
    });
    expect(m.scanTree(root)).toEqual({ "src/lib/a.ts: s === OWN_SCOPE": 1, "src/lib/b.ts: s !== MINE": 1 });
  });

  it("reads product code only, and a page also in a folder named test", async () => {
    const m = await gate();
    const root = tree({
      "src/lib/a.ts": CUT_FILE,
      "src/lib/__tests__/a.test.ts": CUT_FILE,
      "src/lib/a.test.ts": CUT_FILE,
      "src/lib/generated/a.ts": CUT_FILE,
      "src/app/test/page.tsx": CUT_FILE,
      "scripts/a.mjs": CUT_FILE,
    });
    expect(Object.keys(m.scanTree(root))).toEqual([`src/app/test/page.tsx: ${CUT}`, `src/lib/a.ts: ${CUT}`]);
  });
});

describe("the recorded list", () => {
  it("fails for a new place and names it, and passes when the place is recorded", async () => {
    const m = await gate();
    const open = run(m, tree({ "src/lib/a.ts": CUT_FILE, [LIST]: listOf() }));
    expect(open.code).toBe(1);
    expect(open.text).toContain(`+ src/lib/a.ts: ${CUT} (0 -> 1)`);
    expect(run(m, tree({ "src/lib/a.ts": CUT_FILE, [LIST]: listOf(["src/lib/a.ts", CUT]) })).code).toBe(0);
  });

  it("fails for a second equal place in a recorded file", async () => {
    const m = await gate();
    const root = tree({ "src/lib/a.ts": `${CUT_FILE}export const again = (name) => ${CUT};\n`, [LIST]: listOf(["src/lib/a.ts", CUT]) });
    expect(run(m, root).text).toContain(`+ src/lib/a.ts: ${CUT} (1 -> 2)`);
  });

  it("fails for a recorded place that is gone", async () => {
    const m = await gate();
    const got = run(m, tree({ "src/lib/a.ts": "export {};\n", [LIST]: listOf(["src/lib/a.ts", CUT]) }));
    expect(got.code).toBe(1);
    expect(got.text).toContain(`- src/lib/a.ts: ${CUT}`);
  });

  it("fails for an entry without a reason", async () => {
    const m = await gate();
    const got = run(m, tree({ "src/lib/a.ts": CUT_FILE, [LIST]: listOf(["src/lib/a.ts", CUT, 1, " "]) }));
    expect(got.code).toBe(2);
    expect(got.text).toContain("an entry without a reason");
  });
});

describe("the list against the base", () => {
  const BASE = { CORE_OWN_SCOPE_BASE: "origin/main" };
  const repo = (base, head) => {
    const made = makeFloorRepo({ base, head });
    cleanups.push(made.cleanup);
    return made.root;
  };

  it("fails when a change records its own new place", async () => {
    const m = await gate();
    const root = repo({ [GATE_FILE]: "", [LIST]: listOf() }, { "src/lib/a.ts": CUT_FILE, [LIST]: listOf(["src/lib/a.ts", CUT]) });
    const got = run(m, root, BASE);
    expect(got.code).toBe(1);
    expect(got.text).toContain("GREW against");
  });

  it("passes when a change removes a place with its entry", async () => {
    const m = await gate();
    const root = repo(
      { [GATE_FILE]: "", "src/lib/a.ts": CUT_FILE, [LIST]: listOf(["src/lib/a.ts", CUT]) },
      { "src/lib/a.ts": "export {};\n", [LIST]: listOf() },
    );
    expect(run(m, root, BASE)).toMatchObject({ code: 0 });
  });

  it("takes the list as it is only when the base has neither the check nor the list", async () => {
    const m = await gate();
    const head = { "src/lib/a.ts": CUT_FILE, [LIST]: listOf(["src/lib/a.ts", CUT]) };
    expect(run(m, repo({ "README.md": "" }, head), BASE).code).toBe(0);
    expect(run(m, repo({ [GATE_FILE]: "" }, head), BASE).code).toBe(1);
  });
});

describe("the tree of record", () => {
  it("holds every place of core on the list, and no more", async () => {
    const m = await gate();
    const lines = [];
    const out = { log: (line) => lines.push(line), error: (line) => lines.push(line) };
    expect(m.main([], { out }), lines.join("\n")).toBe(0);
  }, 120_000);
});
