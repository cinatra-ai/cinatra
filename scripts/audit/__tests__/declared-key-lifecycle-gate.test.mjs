// Tests for the declared key and lifecycle check (cinatra#6457 stage 2): every
// key a flow can declare under metadata.cinatra and core reads is listed with
// the lifecycle functions it crosses, each crossing with a test that exists.
// The made-up cases run the check over a made-up core in a repository of its
// own; one test runs it over the real tree (the test of record: this file runs
// in the root suite, so the recorded list is held there).
// red-first-expect: declared-key-lifecycle-gate

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { envWithoutBase, makeFloorRepo, PULL_REQUEST_RUN } from "./floor-base-fixture.mjs";

async function gate() {
  try {
    return await import("../declared-key-lifecycle-gate.mjs");
  } catch (err) {
    expect.fail(`the declared key check (scripts/audit/declared-key-lifecycle-gate.mjs) does not load: ${err?.message ?? err}`);
  }
}

const LIST = "scripts/audit/declared-key-lifecycle-gate.recorded.json";
const GATE = "scripts/audit/declared-key-lifecycle-gate.mjs";
const READER = "packages/agents/src/made-up-reader.ts";
const PROOF = "src/lib/__tests__/made-up-proof.test.ts";
const proof = (name = "the setting holds") => ({ function: "assigned-skills", tests: [{ file: PROOF, name }] });
const open = { function: "assigned-skills", item: "made-up-item", open: "cinatra#1", note: "not proved yet" };
const list = (keys) => ({ functions: { "assigned-skills": "skills" }, keys });

/** A made-up core that reads the one key `knownKey`, listed with its proof. */
const CORE = {
  [READER]: `export const known = (node: any) => node.metadata?.cinatra?.knownKey;\n`,
  [PROOF]: `it("the setting holds", () => {});\nit.each([1])("holds for %s", () => {});\nit.skip("skipped", () => {});\ndescribe.skip("off", () => { it("inside a skipped block", () => {}); });\n`,
  "docker/wayflow/made_up.py": "",
  "packages/agents/package.json": { name: "@made-up/agents", exports: { ".": "./src/index.ts" } },
  "packages/agents/src/index.ts": `export * from "./made-up-block";\n`,
  "tsconfig.json": { compilerOptions: { paths: { "@/*": ["./src/*"] } } },
  [LIST]: list({ knownKey: { crosses: [proof()] } }),
  [GATE]: "// base\n",
};

const cleanups = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()();
});

async function run(head, { base = CORE, env = envWithoutBase() } = {}) {
  const g = await gate();
  const { root, cleanup } = makeFloorRepo({ base, head });
  cleanups.push(cleanup);
  const r = g.runCheck({ repoRoot: root, env });
  return { ...r, text: r.lines.join("\n") };
}

describe("a declared key core reads is on the list", () => {
  it("passes when each key read is listed with a test that exists", async () => {
    const r = await run({});
    expect(r.text).toContain("OK");
    expect(r.counts).toEqual({ keys: 1, crossings: 1, open: 0, tests: 1 });
  });

  const NEW = "src/lib/made-up-new.ts";
  it.each([
    ["a property", { [NEW]: `const v = (oas.metadata as { cinatra?: { newKey?: unknown } } | undefined)?.cinatra?.newKey;` }],
    ["a variable of the value", { [NEW]: `const cinatra = isObject(metadata) && isObject(metadata.cinatra) ? metadata.cinatra : {};\nif (cinatra["newKey"] === true) stop();` }],
    ["a destructuring", { [NEW]: `const { newKey = false, ...rest } = node.metadata?.cinatra ?? {};` }],
    ["an own-key test", { [NEW]: `const c = node.metadata.cinatra;\nif (Object.prototype.hasOwnProperty.call(c, "newKey")) stop();` }],
    ["the in operator", { [NEW]: `const c = node.metadata.cinatra;\nif ("newKey" in c) stop();` }],
    ["a constant key", { [NEW]: `const KEY = "newKey";\nconst v = node.metadata.cinatra[KEY];` }],
    ["a key the caller passes", { [NEW]: `function flag(node: any, key: string) { return node.metadata.cinatra[key]; }\nflag(step, "newKey");` }],
    ["a loop over a list of keys", { [NEW]: `const KEYS = ["newKey"] as const;\nfor (const k of KEYS) use(node.metadata.cinatra[k]);` }],
    ["a function that receives the value", { [NEW]: `function merge(own: any) { const p = own ?? {}; return p.newKey; }\nmerge(node.metadata?.cinatra);` }],
    [
      "a function of another file that receives the value",
      {
        "packages/agents/src/made-up-block.ts": `export function plan(given: any) { return given.newKey; }`,
        [NEW]: `import { plan } from "@made-up/agents";\nplan(node.metadata.cinatra);`,
      },
    ],
    [
      "a function of another file that returns the value",
      {
        "packages/agents/src/made-up-block.ts": `export const blockOf = (node: any) => { const c = node.metadata.cinatra; return isObject(c) ? c : null; };`,
        [NEW]: `import { blockOf as block } from "@made-up/agents";\nconst v = block(step)?.newKey;`,
      },
    ],
    [
      "a default export of another file",
      {
        "packages/agents/src/made-up-block.ts": `export default function blockOf(node: any) { return node.metadata.cinatra; }`,
        [NEW]: `import of from "../../packages/agents/src/made-up-block";\nconst v = of(step).newKey;`,
      },
    ],
    [
      "a function re-exported under another name",
      {
        "src/lib/made-up-block.ts": `export const blockOf = (node: any) => node.metadata.cinatra;`,
        "src/lib/made-up-barrel.ts": `export { blockOf as given } from "./made-up-block";`,
        [NEW]: `import { given } from "@/lib/made-up-barrel";\nconst v = given(step).newKey;`,
      },
    ],
    [
      "a function of a whole-module import",
      { "src/lib/made-up-block.ts": `export const plan = (given: any) => given.newKey;`, [NEW]: `import * as block from "@/lib/made-up-block";\nblock.plan(node.metadata.cinatra);` },
    ],
    [
      "a function of a dynamic import",
      { "src/lib/made-up-block.ts": `export const plan = (given: any) => given.newKey;`, [NEW]: `const { plan } = await import("./made-up-block");\nplan(node.metadata.cinatra);` },
    ],
    ["a comparison in the flow runtime", { "docker/wayflow/made_up.py": `def plan(node):\n    return node["metadata"]["cinatra"]["newKey"] == 1\n` }],
    ["the flow runtime, over several lines", { "docker/wayflow/made_up.py": `def plan(node):\n    meta = (\n        node.get("metadata", {}).get("cinatra", {})  # the block (\n        if isinstance(node, dict)\n        else {}\n    )\n    return "newKey" in meta\n` }],
    ["the compiler's flow schema", { [NEW]: `const nodeSchema = z.object({ metadata: z.object({ cinatra: z.object({ newKey: z.boolean().optional() }).passthrough().optional() }).optional() });` }],
    ["the flow runtime, through a variable", { "docker/wayflow/made_up.py": `def plan(node):\n    meta = node.get("metadata")\n    cin = meta.get("cinatra") if isinstance(meta, dict) else None\n    return cin.get("newKey")\n` }],
    [
      "the flow runtime, through a function",
      { "docker/wayflow/made_up.py": `def _block(node):\n    cin = node["metadata"].get("cinatra")\n    return cin if isinstance(cin, dict) else None\n\n\ndef plan(node):\n    if (_block(node) or {}).get("newKey") is True:\n        return 1\n` },
    ],
  ])("a made-up key read by %s and not listed fails", async (_form, head) => {
    const r = await run(head);
    expect(r.ok).toBe(false);
    expect(r.text).toContain("+ newKey, read in ");
    expect(r.text).not.toContain("+ knownKey");
  });

  it("a value written, a manifest's own block, another document's field and a test file are not such a read", async () => {
    const r = await run({
      [NEW]: `node.metadata.cinatra.newKey = 1;\ndelete node.metadata.cinatra.newKey;\nconst a = pkg.cinatra?.newKey;\nconst b = node.metadata.newKey;\nconst c = config.cinatra.newKey;`,
      "src/lib/__tests__/reads.test.ts": `const v = node.metadata.cinatra.newKey;`,
    });
    expect(r.text).toContain("OK");
  });

  it.each([
    ["a constant index", { [NEW]: `const K = "newKey";\nnode.metadata.cinatra[K] = 1;\ndelete node.metadata.cinatra[K];` }],
    ["a cast", { [NEW]: `(node.metadata.cinatra as any).newKey = 1;\ndelete (node.metadata.cinatra as any)["newKey"];` }],
    ["a destructuring target", { [NEW]: `({ a: node.metadata.cinatra.newKey } = given);\n[node.metadata.cinatra["newKey"]] = list;` }],
    ["the flow runtime", { "docker/wayflow/made_up.py": `def plan(node):\n    cin = node["metadata"].setdefault("cinatra", {})\n    cin["newKey"] = 1\n    del cin["newKey"]\n    node["metadata"]["cinatra"]["newKey"] = 2\n` }],
  ])("a key only written by %s is no read", async (_form, head) => {
    expect((await run(head)).text).toContain("OK");
  });

  it("a function that shares the name of one given the value is not read", async () => {
    const r = await run({
      "packages/agents/src/made-up-block.ts": `export function plan(given: any) { return given.knownKey; }`,
      "src/lib/made-up-other.ts": `export function plan(row: any) { return row.newKey; }\nconst c = node.metadata.cinatra;`,
      "src/lib/made-up-method.ts": `const c = node.metadata.cinatra;\nclass T { plan(row: any) { return row.newKey; } }`,
      [NEW]: `import { plan } from "@made-up/agents";\nplan(node.metadata.cinatra);`,
    });
    expect(r.text).toContain("OK");
  });

  it.each([
    ["a field taken from it", `    llm = meta.get("cinatra").get("newField")\n    return llm.get("newKey")\n`],
    ["a field taken by index", `    llm = (meta.get("cinatra") or {})["newField"]\n    return llm["newKey"]\n`],
    ["a test of its form", `    ok = isinstance(meta.get("cinatra"), dict)\n    other = known(meta.get("cinatra"))\n    return other.get("newKey") if ok else None\n`],
    ["a name of another function", `    cin = meta.get("cinatra")\n    return cin.get("knownKey")\n\n\ndef other(cin):\n    return cin.get("newKey")\n`],
  ])("in the flow runtime %s is not the value", async (_form, body) => {
    const r = await run({ "docker/wayflow/made_up.py": `def plan(meta):\n${body}` });
    expect(r.text).not.toContain("+ newKey");
  });

  it("a helper that reads any object is read for the block alone", async () => {
    const r = await run({ [NEW]: `const text = (o: any, key: string) => o[key];\ntext(node.metadata.cinatra, "knownKey");\ntext(config, "newKey");\nfor (const k of Object.keys(node.metadata.cinatra)) copy(node.metadata.cinatra[k]);` });
    expect(r.text).toContain("OK");
  });
});

describe("the list says what is true", () => {
  it("a listed key core no longer reads fails", async () => {
    const r = await run({ [READER]: `export const known = 1;\n` });
    expect(r.ok).toBe(false);
    expect(r.text).toContain("- knownKey");
  });

  it.each([
    ["that its file does not hold", "another name"],
    ["that is skipped", "skipped"],
    ["inside a skipped block", "inside a skipped block"],
  ])("a named test %s fails", async (_what, name) => {
    const r = await run({ [LIST]: list({ knownKey: { crosses: [proof(name)] } }) });
    expect(r.ok).toBe(false);
    expect(r.text).toContain(`knownKey x assigned-skills: ${PROOF} has no test named "${name}" that always runs`);
  });

  it.each([
    ["skipIf", `it.skipIf(true)("off", () => {});`],
    ["runIf", `it.runIf(false)("off", () => {});`],
    ["todo", `it.todo("off");`],
    ["fails", `it.fails("off", () => {});`],
    ["a skip option", `it("off", { skip: true }, () => {});`],
    ["a skip of its context", `it("off", (ctx) => { if (!ready) ctx.skip(); });`],
    ["a block's skipIf", `describe.skipIf(!ready)("block", () => { it("off", () => {}); });`],
    ["a chosen block", `const block = ready ? describe : describe.skip;\nblock("block", () => { it("off", () => {}); });`],
    ["a chosen test", `const maybe = ready ? it : it.skip;\nmaybe("off", () => {});`],
  ])("a TypeScript test that %s can switch off is no proof", async (_what, text) => {
    const g = await gate();
    expect([...g.testNames(PROOF, `${text}\nit("on", () => {});`)]).toEqual(["on"]);
  });

  it.each([
    ["a skip mark", `@unittest.skip("later")\ndef test_off():\n    pass\n`],
    ["a skipif mark over several lines", `@pytest.mark.skipif(\n    not READY,\n    reason="x",\n)\n@other\ndef test_off():\n    pass\n`],
    ["an expected failure", `@unittest.expectedFailure\ndef test_off():\n    pass\n`],
    ["a mark on its class", `@unittest.skipUnless(READY, "x")\nclass TestOff:\n    def test_off(self):\n        pass\n`],
    ["a mark in its class", `class TestOff:\n    pytestmark = pytest.mark.skip\n\n    def test_off(self):\n        pass\n`],
    ["a skip in its set-up", `class TestOff(Base):\n    def setUp(self):\n        self.skipTest("x")\n\n    def test_off(self):\n        pass\n`],
    ["a skip call", `def test_off():\n    if not READY:\n        pytest.skip("x")\n`],
    ["standing in another function", `def helper():\n    def test_off():\n        pass\n`],
    ["standing in a text", `TEXT = """\ndef test_off():\n    pass\n"""\n`],
  ])("a Python test with %s is no proof", async (_what, text) => {
    const g = await gate();
    expect([...g.testNames("docker/wayflow/tests/test_made_up.py", `${text}\n\ndef test_on():\n    pass\n`)]).toEqual(["test_on"]);
    expect([...g.testNames("docker/wayflow/tests/test_made_up.py", `pytestmark = pytest.mark.skipif(True, reason="x")\n\n\ndef test_on():\n    pass\n`)]).toEqual([]);
  });

  it("a named test of a missing file fails; a parameterized test and a Python test are found by name", async () => {
    const tests = [
      { file: PROOF, name: "holds for %s" },
      { file: "docker/wayflow/tests/test_made_up.py", name: "test_the_setting_holds" },
    ];
    const found = await run({ [LIST]: list({ knownKey: { crosses: [{ function: "assigned-skills", tests }] } }), [tests[1].file]: "class TestT:\n    def test_the_setting_holds(self) -> None:\n        pass\n" });
    expect(found.text).toContain("OK");
    const gone = await run({ [LIST]: list({ knownKey: { crosses: [{ function: "assigned-skills", tests }] } }) });
    expect(gone.text).toContain(`${tests[1].file} does not exist`);
  });

  it.each([
    ["neither a crossing nor a reason", {}],
    ["an empty reason", { crossesNone: " " }],
    ["no crossing in its list", { crosses: [] }],
    ["a function the list does not name", { crosses: [{ ...proof(), function: "made-up" }] }],
    ["an open item without an issue", { crosses: [{ ...open, open: "later" }] }],
    ["an open item without a name", { crosses: [{ ...open, item: undefined }] }],
    ["an open item without a note", { crosses: [{ ...open, note: "" }] }],
    ["a crossing without a test", { crosses: [{ function: "assigned-skills", tests: [] }] }],
  ])("an entry with %s fails", async (_what, entry) => {
    const r = await run({ [LIST]: list({ knownKey: entry }) });
    expect(r.ok).toBe(false);
    expect(r.text).toContain("is not a readable list");
  });
});

describe("on a pull request's run the open items only shrink", () => {
  const env = { ...envWithoutBase(), ...PULL_REQUEST_RUN };
  const OPEN = { ...CORE, [LIST]: list({ knownKey: { crosses: [open] } }) };

  const NEW_PROOF = { [PROOF]: `${CORE[PROOF]}it("the item holds too", () => {});\n` };
  const closed = (name) => ({ ...proof(name), item: open.item });

  it("a new open item fails", async () => {
    const r = await run({ [LIST]: list({ knownKey: { crosses: [open] } }) }, { env });
    expect(r.ok).toBe(false);
    expect(r.text).toContain("knownKey x assigned-skills (made-up-item) (a new open item");
  });

  it("an open item that is removed fails while core reads the key, also beside a proof of the same crossing", async () => {
    for (const [was, now] of [
      [{ crosses: [open] }, { crossesNone: "none" }],
      [{ crosses: [proof(), open] }, { crosses: [proof()] }],
      [{ crosses: [closed()] }, { crosses: [proof()] }],
    ]) {
      const r = await run({ [LIST]: list({ knownKey: now }) }, { base: { ...CORE, [LIST]: list({ knownKey: was }) }, env });
      expect(r.ok).toBe(false);
      expect(r.text).toContain("knownKey x assigned-skills (made-up-item) (removed, and core still reads the key");
    }
  });

  it("an open item closes only with a test the base's list does not name", async () => {
    const base = { ...CORE, [LIST]: list({ knownKey: { crosses: [proof(), open] } }) };
    const old = await run({ [LIST]: list({ knownKey: { crosses: [proof(), closed()] } }) }, { base, env });
    expect(old.ok).toBe(false);
    expect(old.text).toContain("knownKey x assigned-skills (made-up-item) (closed without a new test");
    const fresh = await run({ ...NEW_PROOF, [LIST]: list({ knownKey: { crosses: [proof(), closed("the item holds too")] } }) }, { base, env });
    expect(fresh.text).toContain("OK");
  });

  it("an unchanged open item passes, and one whose key core stopped reading leaves", async () => {
    expect((await run({ [READER]: `${CORE[READER]}// same\n` }, { base: OPEN, env })).text).toContain("OK");
    expect((await run({ [LIST]: list({}), [READER]: "export {};\n" }, { base: OPEN, env })).text).toContain("OK");
  });
});

describe("the real tree", () => {
  it("every key a flow declares and core reads is listed, with tests that exist (and, on a pull request's run, the open items are held against the base)", async () => {
    // In a process of its own: the reading of core's source is twice as fast outside the test runner.
    const r = spawnSync(process.execPath, [fileURLToPath(new URL("../declared-key-lifecycle-gate.mjs", import.meta.url))], { encoding: "utf8" });
    expect(`${r.stdout}${r.stderr}`).toMatch(/OK: [2-9]\d declared key/);
    expect(r.status).toBe(0);
  }, 120_000);
});
