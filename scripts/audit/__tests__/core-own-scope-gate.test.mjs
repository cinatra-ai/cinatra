// core-own-scope-gate tests (cinatra#7871).
//
// The check is imported inside each test, so a checkout without it fails every
// case by an assertion. The fixtures are made-up core files. The last block is
// the TEST OF RECORD: it holds the committed list against the real tree.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { PULL_REQUEST_RUN, UNREADABLE_BASE_RUN, envWithoutBase, makeFloorRepo } from "./floor-base-fixture.mjs";

const LIST = "scripts/audit/core-own-scope-gate.recorded.json";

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
const CUT = '"@cinatra-ai/"';
const CUT_FILE = `export const short = (name) => name.replace(${CUT}, "");\n`;

function run(m, root, env = envWithoutBase()) {
  const lines = [];
  const out = { log: (line) => lines.push(line), error: (line) => lines.push(line) };
  const code = m.main([], { repoRoot: root, out, env });
  return { code, text: lines.join("\n") };
}

describe("the pieces the check reads", () => {
  const T = "`";
  // One case per row of the first table of core-own-scope-gate.md.
  it.each([
    ["a string or a template piece that is the bare scope", {
      '"cinatra-ai"': ['"cinatra-ai"'],
      "'@cinatra-ai'": ["'@cinatra-ai'"],
      [`${T}@cinatra-ai${T}`]: [`${T}@cinatra-ai${T}`],
      [`${T}@cinatra-ai\${rest}${T}`]: [`${T}@cinatra-ai\${`],
      [`${T}\${root}cinatra-ai\${rest}${T}`]: ["}cinatra-ai${"],
      [`${T}\${root}@cinatra-ai${T}`]: [`}@cinatra-ai${T}`],
    }],
    ["a string or a template piece that ends in an open name", {
      '"@cinatra-ai/"': ['"@cinatra-ai/"'],
      '"npm:@cinatra-ai/"': ['"npm:@cinatra-ai/"'],
      '"cinatra-ai/"': ['"cinatra-ai/"'],
      [`${T}cinatra-ai/\${slug}${T}`]: [`${T}cinatra-ai/\${`],
      [`${T}@cinatra-ai/\${slug}${T}`]: [`${T}@cinatra-ai/\${`],
      [`${T}\${kind}:@cinatra-ai/\${slug}${T}`]: ["}:@cinatra-ai/${"],
    }],
    ["a regular expression with the bare scope", Object.fromEntries([
      "/^@cinatra-ai$/i", "/cinatra-ai/", "/^scope:(?!cinatra-ai$)[\\w-]+$/", "/^scope:(?=cinatra-ai$)/", "/(?<=scope:)cinatra-ai$/", "/^@(?:cinatra-ai|acme)$/", "/^@?cinatra-ai$/", "/(?<![\\w-])cinatra-ai(?!-)/", "/^@cinatra-ai(?:-labs)?$/",
    ].map((one) => [one, [one]]))],
    ["a regular expression with an open name", Object.fromEntries([
      "/^@cinatra-ai\\//", "/^cinatra-ai\\//", "/^@cinatra-ai\\/([a-z0-9-]+)$/", "/^@cinatra-ai[/]./", "/^@(?:cinatra-ai|acme)\\//", "/^@cinatra-ai\\/(?:agents|[a-z]+)$/",
      "/^@cinatra-ai\\/(?:agents)?/", "/^@cinatra-ai\\/(?!host)\\w+/", "/^(?!@cinatra-ai\\/)/", "/^@cinatra-ai\\/(?:x-){0,2}[a-z]+/",
      "/^@cinatra-ai\\/(?=.{1,20}$)[a-z]+$/", "/^@(?!cinatra-ai\\/)/", "/^scope:(?!@cinatra-ai\\/)/", "/(?<=@cinatra-ai\\/)[a-z]+/", "/(?<=@)cinatra-ai\\/[a-z]+/",
    ].map((one) => [one, [one]]))],
  ])("reports %s", async (_row, cases) => {
    const m = await gate();
    for (const [code, places] of Object.entries(cases)) expect(m.scanSource("src/lib/made-up.ts", `use(${code});`), code).toEqual(places);
  });

  // One case per row of the second table.
  it.each([
    ["a full package name", ['"@cinatra-ai/host"', `${T}@cinatra-ai/host/\${path}${T}`, `${T}\${kind}:@cinatra-ai/host${T}`]],
    ["a regular expression that names packages in full", [
      "/^@cinatra-ai\\/host$/", "/^@cinatra-ai\\/(?:agents|skills)$/", "/^@cinatra-ai\\/(agents|skills)\\/.+/", "/^(?:@cinatra-ai|@acme)\\/host$/",
      "/^(?:@cinatra-ai\\/)?host$/", "/^@cinatra-ai\\/(?=.{1,20}$)(?:agents|skills)$/", "/^@cinatra-ai\\/(?!.*x)host$/", "/(?<=@cinatra-ai\\/)host$/", "/(?<!@cinatra-ai\\/)host$/", "/^@cinatra-ai\\/dynamic:[a-z]+$/", "/^@cinatra-ai[/]host$/",
    ]],
    ["another scope that starts alike", ['"@cinatra-ai-labs/"', '"cinatra-ai-labs"', "/^@cinatra-ai-labs\\//", "/(?<=cinatra-ai)-labs/", '"@not-cinatra-ai"']],
    ["a longer text with the scope in the middle of it", ['"extensions/cinatra-ai/"', '"a package of @cinatra-ai/ is meant"', "/extensions\\/cinatra-ai\\//"]],
    ["what is no string piece", ["/* @cinatra-ai/ */ name", "cinatra - ai"]],
    ["every scope alike", ["/^@[^/]+\\//", '"@"']],
  ])("passes %s", async (_row, cases) => {
    const m = await gate();
    for (const code of cases) expect(m.scanSource("src/lib/made-up.ts", `use(${code});`), code).toEqual([]);
  });

  it("reads the scope wherever it stands and whatever is done with it", async () => {
    const m = await gate();
    const O = '"@cinatra-ai"';
    for (const code of [
      `if (scope === ${O}) go();`, `switch (scope) { case ${O}: go(); }`, `const OWN = ${O}; export { OWN };`, `new Set([${O}]).has(scope);`,
      `const f = (scope = ${O}) => scope;`, `join(root, ${O}, slug);`, `const x = { scope: ${O} };`, `type Own = ${O};`, `const x = { ${O}: 1 };`,
    ]) expect(m.scanSource("src/lib/made-up.ts", code), code).toEqual([O]);
    expect(m.scanSource("src/lib/made-up.tsx", `const x = <Part scope=${O} />;`)).toEqual([O]);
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
    const root = tree({ "src/lib/a.ts": `${CUT_FILE}export const again = (name) => name.split(${CUT});\n`, [LIST]: listOf(["src/lib/a.ts", CUT]) });
    const got = run(m, root);
    expect(got.code).toBe(1);
    expect(got.text).toContain(`+ src/lib/a.ts: ${CUT} (1 -> 2)`);
  });

  it("fails when a recorded piece is written with other spaces", async () => {
    const m = await gate();
    const [one, two] = ['"npm: @cinatra-ai/"', '"npm:  @cinatra-ai/"'];
    const got = run(m, tree({ "src/lib/a.ts": `use(${two});\n`, [LIST]: listOf(["src/lib/a.ts", one]) }));
    expect(got.code).toBe(1);
    expect(got.text).toContain(`+ src/lib/a.ts: ${two} (0 -> 1)`);
    expect(got.text).toContain(`- src/lib/a.ts: ${one}`);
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

describe("the list against the base branch", () => {
  const A = ["src/lib/a.ts", CUT];
  const B = ["src/lib/b.ts", CUT];
  /** A tree whose list holds these places and whose two files write them as often as the list says. */
  function files(places, list = listOf(...places)) {
    const source = (rel) => {
      const count = places.find(([file]) => file === rel)?.[2] ?? (places.some(([file]) => file === rel) ? 1 : 0);
      return `export const cut = [${Array(count).fill(CUT).join(", ")}];\n`;
    };
    return { "src/lib/a.ts": source("src/lib/a.ts"), "src/lib/b.ts": source("src/lib/b.ts"), [LIST]: list };
  }
  /** A pull request's run from a base tree to a head tree. */
  function change(m, base, head, env = PULL_REQUEST_RUN) {
    const repo = makeFloorRepo({ base, head });
    cleanups.push(repo.cleanup);
    return run(m, repo.root, { ...envWithoutBase(), ...env });
  }

  it("fails for a place that the change writes and records at once", async () => {
    const m = await gate();
    const got = change(m, files([A]), files([A, B]));
    expect(got.code, got.text).toBe(1);
    expect(got.text).toContain("GREW");
    expect(got.text).toContain(`src/lib/b.ts: ${CUT} (0 -> 1)`);
  });

  it("fails for a recorded count that the change raises", async () => {
    const m = await gate();
    const got = change(m, files([A]), files([[...A, 2]]));
    expect(got.code, got.text).toBe(1);
    expect(got.text).toContain(`src/lib/a.ts: ${CUT} (1 -> 2)`);
  });

  it("passes a list that stays and a list that shrinks", async () => {
    const m = await gate();
    for (const head of [files([A, B]), files([A])]) {
      const got = change(m, files([A, B]), head);
      expect(got.code, got.text).toBe(0);
    }
  });

  it("ends red when the list on the base cannot be read", async () => {
    const m = await gate();
    for (const [base, env] of [[files([A]), UNREADABLE_BASE_RUN], [files([A], "not json\n"), PULL_REQUEST_RUN], [{ "src/lib/a.ts": "export {};\n" }, PULL_REQUEST_RUN]]) {
      const got = change(m, base, files([A]), env);
      expect(got.code, got.text).toBe(2);
      expect(got.text).toContain("cannot be compared with the base");
    }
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
