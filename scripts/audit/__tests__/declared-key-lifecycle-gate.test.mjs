// Tests for the declared key and lifecycle check (cinatra#6457, stage 1 of the
// check): each key core names directly at metadata.cinatra is listed with the
// lifecycle functions it crosses, each crossing with a test that exists.
// Each form of the stated scope has a case that is found and one that passes.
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
  [PROOF]: `it("the setting holds", () => {});\nit.each([1])("holds for %s", () => {});\nit.skip("skipped", () => {});\nit.todo("to write");\ndescribe.skip("off", () => { it("inside a skipped block", () => {}); });\n`,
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
    expect(r.counts).toEqual({ keys: 1, byHand: 0, crossings: 1, open: 0, tests: 1 });
  });

  const NEW = "src/lib/made-up-new.ts";
  // Each form of the scope: the code that names `newKey`, and fine work of the same form.
  const FORMS = [
    ["a property", `const v = node.metadata.cinatra.newKey;`, `const v = node.metadata.cinatra.knownKey.newKey;`],
    ["an optional property", `const v = node?.metadata?.cinatra?.newKey;`, `const v = node?.metadata?.cinatra?.knownKey?.newKey;`],
    ["a text index", `const v = node["metadata"]["cinatra"]["newKey"];`, `const v = node["metadata"]["cinatra"]["knownKey"]["newKey"];`],
    ["a metadata object of its own", `const v = metadata.cinatra.newKey;`, `const v = metadata.newKey;`],
    ["a const of the block", `function f() { const c = node.metadata.cinatra; return c.newKey; }`, `function f() { const c = node.metadata.cinatra; return c.knownKey; }\nfunction g(c: any) { return c.newKey; }`],
    ["a const of a const", `const a = node.metadata.cinatra;\nconst b = a;\nb.newKey;`, `const a = node.metadata.cinatra;\nconst b = a.knownKey;\nb.newKey;`],
    ["a const inside a block", `if (ok) { const c = node.metadata.cinatra; if (c) use(c.newKey); }`, `const c = other;\nif (ok) { const c = node.metadata.cinatra; use(c.knownKey); }\nc.newKey;`],
    ["a destructuring", `const { newKey } = node.metadata.cinatra;`, `const { knownKey: newKey, ...rest } = node.metadata.cinatra;`],
    ["a destructuring under another name", `const { "newKey": own = 1 } = node.metadata.cinatra;`, `const { "knownKey": own = newKey } = node.metadata.cinatra;`],
    ["a destructuring assignment", `({ newKey } = node.metadata.cinatra);`, `({ knownKey: newKey } = node.metadata.cinatra);`],
    ["a cast with as", `const v = ((node.metadata as any).cinatra as Block).newKey;`, `const v = (node.metadata.cinatra as { newKey: 1 }).knownKey;`],
    ["a cast with angle brackets", `const v = (<any>node.metadata.cinatra).newKey;`, `const v = (<any>node.metadata.cinatra).knownKey;`],
    ["a cast with !", `const v = node.metadata!.cinatra!.newKey;`, `const v = node.metadata!.cinatra!.knownKey!.newKey;`],
    ["a cast with satisfies", `const v = (node.metadata.cinatra satisfies Block).newKey;`, `const v = (node.metadata.cinatra satisfies Block).knownKey;`],
  ];
  it.each(FORMS)("%s that names a key fails when the key is not listed", async (_form, found) => {
    const r = await run({ [NEW]: found });
    expect(r.ok).toBe(false);
    expect(r.text).toContain(`+ newKey, read in ${NEW}`);
    expect(r.text).not.toContain("+ knownKey");
  });
  it.each(FORMS)("fine work with %s passes", async (_form, _found, fine) => {
    expect((await run({ [NEW]: fine })).text).toContain("OK");
  });

  it.each([
    ["a const in a callback", `function f() { const c = node.metadata.cinatra; return rows.map(() => c.newKey); }`],
    ["a const beside a block that declares the name", `function f() { const c = node.metadata.cinatra; return rows.map(() => { { let c = other; } return c.newKey; }); }`],
    ["an empty object fallback", `const { newKey } = metadata?.cinatra ?? ({} as Block);`],
  ])("%s fails without the key and passes with it listed", async (_form, text) => {
    const r = await run({ [NEW]: text });
    expect(r.ok, "declared-key-lifecycle-gate reads this form").toBe(false);
    expect(r.text).toContain(`+ newKey, read in ${NEW}`);
    const listed = list({ knownKey: { crosses: [proof()] }, newKey: { crossesNone: "none" } });
    expect((await run({ [NEW]: text, [LIST]: listed })).text).toContain("OK");
  });

  const OUTER = `const c = node.metadata.cinatra;`;
  const passes = async (text) => expect((await run({ [NEW]: text })).text).toContain("OK");
  const inCallback = (callback) => passes(`function f() { ${OUTER} return rows.map(${callback}); }`);

  // red-first-pin: a const of the same name hides the outer const
  it("a const of the same name hides the outer const", () => inCallback(`() => { const c = other; return c.newKey; }`));
  // red-first-pin: a let of the same name hides the outer const
  it("a let of the same name hides the outer const", () => inCallback(`() => { let c = other; return c.newKey; }`));
  // red-first-pin: a var inside a condition of the same name hides the outer const
  it("a var inside a condition of the same name hides the outer const", () => inCallback(`() => { if (ok) { var c = other; } return c.newKey; }`));
  // red-first-pin: a function declaration of the same name hides the outer const
  it("a function declaration of the same name hides the outer const", () => inCallback(`() => { function c() {} return c.newKey; }`));
  // red-first-pin: a named function expression of the same name hides the outer const
  it("a named function expression of the same name hides the outer const", () => inCallback(`() => use(function c() { return c.newKey; })`));
  // red-first-pin: a class declaration of the same name hides the outer const
  it("a class declaration of the same name hides the outer const", () => inCallback(`() => { class c {} return c.newKey; }`));
  // red-first-pin: a named class expression of the same name hides the outer const
  it("a named class expression of the same name hides the outer const", () => passes(`function f() { ${OUTER} return class c { static newKey = 1; read() { return c.newKey; } }; }`));
  // red-first-pin: an enum of the same name hides the outer const
  it("an enum of the same name hides the outer const", () => inCallback(`() => { enum c { newKey } return c.newKey; }`));
  // red-first-pin: a parameter of the same name hides the outer const
  it("a parameter of the same name hides the outer const", () => inCallback(`c => c.newKey`));
  // red-first-pin: a destructuring of the same name hides the outer const
  it("a destructuring of the same name hides the outer const", () => inCallback(`() => { const { c } = other; return c.newKey; }`));
  // red-first-pin: a catch clause of the same name hides the outer const
  it("a catch clause of the same name hides the outer const", () => inCallback(`() => { try {} catch (c) { return c.newKey; } }`));
  // red-first-pin: an import of the same name is not the const of another function
  it("an import of the same name is not the const of another function", () =>
    passes(`import { c } from "./c";\nfunction f() { ${OUTER} return c.knownKey; }\nfunction g() { return c.newKey; }`));

  it("an enum in a block of the same function hides the const", async () => {
    const text = `function f() { const c = node.metadata.cinatra; if (ok) { enum c { newKey } return c.newKey; } }`;
    expect((await run({ [NEW]: text })).text, "declared-key-lifecycle-gate leaves a local enum alone").toContain("OK");
  });

  it("a TSX file is read, and a test, a fixture, a declaration file and a package's other folders are not", async () => {
    const text = `const v = node.metadata.cinatra.newKey;`;
    expect((await run({ "packages/made-up/src/view.tsx": `${text}\nexport const V = () => <p>{v}</p>;` })).text).toContain("+ newKey, read in packages/made-up/src/view.tsx");
    const r = await run({ "src/lib/__tests__/a.test.ts": text, "src/lib/fixtures/b.ts": text, "src/lib/c.d.ts": text, "packages/made-up/bin/d.ts": text });
    expect(r.text).toContain("OK");
  });

  it.each([
    ["assigned", `node.metadata.cinatra.newKey = 1;\n(node.metadata.cinatra as any)["newKey"] = 1;\n[node.metadata.cinatra.newKey] = [1];`],
    ["deleted", `delete node.metadata.cinatra.newKey;`],
    ["called", `node.metadata.cinatra.newKey();`],
  ])("a key that is only %s is no read", async (_what, text) => {
    expect((await run({ [NEW]: text })).text).toContain("OK");
  });

  it("the block of a manifest or a configuration is another one", async () => {
    expect((await run({ [NEW]: `const a = pkg.cinatra?.newKey;\nconst b = config.cinatra.newKey;` })).text).toContain("OK");
  });

  it("a variable that is assigned again is not read", async () => {
    expect((await run({ [NEW]: `let c = node.metadata.cinatra;\nc = c.knownKey;\nc.newKey;` })).text).toContain("OK");
  });
});

describe("the list says what is true", () => {
  it("a listed key stage 1 does not read fails, and passes with the remark", async () => {
    const r = await run({ [READER]: `export const known = 1;\n` });
    expect(r.ok).toBe(false);
    expect(r.text).toContain("- knownKey");
    const byHand = await run({ [READER]: `export const known = 1;\n`, [LIST]: list({ knownKey: { remark: "not read by stage 1", crosses: [proof()] } }) });
    expect(byHand.text).toContain("OK");
    expect(byHand.counts).toMatchObject({ keys: 1, byHand: 1 });
  });

  it.each([
    ["that its file does not hold", "another name"],
    ["that is skipped", "skipped"],
    ["that is still to write", "to write"],
    ["inside a skipped block", "inside a skipped block"],
  ])("a named test %s fails", async (_what, name) => {
    const r = await run({ [LIST]: list({ knownKey: { crosses: [proof(name)] } }) });
    expect(r.ok).toBe(false);
    expect(r.text).toContain(`knownKey x assigned-skills: ${PROOF} has no test named "${name}" that is not marked skip or todo`);
  });

  it.each([
    ["it.skip", `it.skip("off", () => {});`],
    ["it.skip with a table", `it.skip.each([1])("off", () => {});`],
    ["test.todo", `test.todo("off");`],
    ["a describe.skip around it", `describe.skip("block", () => { describe("inner", () => { it("off", () => {}); }); });`],
    ["another title", `it("off, but another", () => {});`],
    ["a title in a comment", `// it("off", () => {});`],
  ])("a named test: %s is not found", async (_what, text) => {
    const g = await gate();
    expect(g.testNames(PROOF, text).has("off")).toBe(false);
  });

  it.each([
    ["it", `it("on", () => {});`],
    ["test", "test(`on`, () => {});"],
    ["a table", `it.each([1])("on", () => {});`],
    ["a describe around it", `describe("skip", () => { it("on", () => { skip(); }); });`],
    ["a skipped test beside it", `it.skip("off", () => {});\nit("on", () => {});`],
  ])("a named test: %s is found", async (_what, text) => {
    const g = await gate();
    expect([...g.testNames(PROOF, text)]).toEqual(["on"]);
  });

  it("a named test of a missing file fails, and of a Python test only the file is looked for", async () => {
    const file = "docker/wayflow/tests/test_made_up.py";
    const head = { [LIST]: list({ knownKey: { crosses: [{ function: "assigned-skills", tests: [{ file, name: "test_the_setting_holds" }] }] } }) };
    expect((await run(head)).text).toContain(`${file} does not exist`);
    expect((await run({ ...head, [file]: "" })).text).toContain("OK");
  });

  it.each([
    ["neither a crossing nor a reason", {}],
    ["an empty reason", { crossesNone: " " }],
    ["another remark", { remark: "later", crossesNone: "none" }],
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

  it("an open item that is removed fails while the key is read or listed by hand, also beside a proof of the same crossing", async () => {
    for (const [was, now] of [
      [{ crosses: [open] }, { crossesNone: "none" }],
      [{ crosses: [proof(), open] }, { crosses: [proof()] }],
      [{ crosses: [closed()] }, { crosses: [proof()] }],
    ]) {
      const r = await run({ [LIST]: list({ knownKey: now }) }, { base: { ...CORE, [LIST]: list({ knownKey: was }) }, env });
      expect(r.ok).toBe(false);
      expect(r.text).toContain("knownKey x assigned-skills (made-up-item) (removed, and the key is still read or listed");
    }
    const byHand = { remark: "not read by stage 1" };
    const r = await run({ [LIST]: list({ knownKey: { ...byHand, crossesNone: "none" } }) }, { base: { ...CORE, [READER]: "export {};\n", [LIST]: list({ knownKey: { ...byHand, crosses: [open] } }) }, env });
    expect(r.text).toContain("(removed, and the key is still read or listed");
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
  it("every key stage 1 reads is listed, with tests that exist (and, on a pull request's run, the open items are held against the base)", async () => {
    const r = spawnSync(process.execPath, [fileURLToPath(new URL("../declared-key-lifecycle-gate.mjs", import.meta.url))], { encoding: "utf8" });
    const text = `${r.stdout}${r.stderr}`;
    // No key and no number of today's list: the check itself holds the list and core's source against each other.
    expect(Number(/OK: (\d+) declared key/.exec(text)?.[1] ?? text), text).toBeGreaterThan(0);
    expect(r.status).toBe(0);
  }, 120_000);
});
