import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";

import {
  valueExports,
  starReexports,
  wrapperAliasLeaks,
  findLeaks,
  runGate,
  FENCED_CONSTANTS,
  HOST_BUS_CONTRACT_MODULES,
  INDEX_REL,
} from "../sdk-public-surface-ban.mjs";
import { stripComments } from "../lib/strip-comments.mjs";

const REPO_ROOT = execSync("git rev-parse --show-toplevel", { encoding: "utf8" }).trim();
const GATE = resolve(REPO_ROOT, "scripts/audit/sdk-public-surface-ban.mjs");

// A test that expects "not flagged" also has something that must be found, so it fails when nothing is read.
const LEAK = "export { LLM_TOOLBOX_CAPABILITY } from './x';";
const LEAKED = ["LLM_TOOLBOX_CAPABILITY"];

// ---------------------------------------------------------------------------
// valueExports — what counts as a runtime VALUE export

test("valueExports captures `export { A, B } from`", () => {
  const names = valueExports('export { A, B } from "./x";');
  assert.ok(names.has("A") && names.has("B"));
});

test("valueExports IGNORES `export type { … }` blocks entirely", () => {
  const names = valueExports('export type { HostFooService, BarShape } from "./x";\nexport { setFoo } from "./x";');
  assert.deepEqual([...names], ["setFoo"]);
});

test("valueExports drops inline `type X` members from a mixed value block", () => {
  const names = valueExports('export { setFoo, type FooShape } from "./x";');
  assert.ok(names.has("setFoo"));
  assert.ok(!names.has("FooShape"));
});

test("valueExports captures `export const|let|var|function|class NAME`", () => {
  const names = valueExports(
    "export const HOST_PORT_NAMES = [];\nexport let a = 1;\nexport var b = 2;\nexport function defineExtension() {}\nexport class Foo {}",
  );
  assert.deepEqual([...names].sort(), ["Foo", "HOST_PORT_NAMES", "a", "b", "defineExtension"]);
});

test("valueExports follows `A as B` re-export (both names tracked — an alias can't launder)", () => {
  const names = valueExports('export { CHAT_USER_CONTEXT_CAPABILITY_ID as X } from "./x";');
  assert.ok(names.has("CHAT_USER_CONTEXT_CAPABILITY_ID"));
  assert.ok(names.has("X"));
});

// ---------------------------------------------------------------------------
// findLeaks — the fence verdict

test("findLeaks flags a capability VALUE re-export, also under an alias on either side", () => {
  for (const source of [
    'export { NANGO_SYSTEM_CAPABILITY } from "./nango-system-contract";',
    'export { NANGO_SYSTEM_CAPABILITY as nangoId } from "./nango-system-contract";',
    'export { nangoId as NANGO_SYSTEM_CAPABILITY } from "./nango-system-contract";',
  ]) assert.deepEqual(findLeaks(source), ["NANGO_SYSTEM_CAPABILITY"], source);
});

test("findLeaks flags a declaration that has the name of a capability id", () => {
  for (const source of [
    'export const MY_CAPABILITY = "x";',
    'export let MY_CAPABILITY = "x";',
    'export var MY_CAPABILITY = "x";',
    "export function MY_CAPABILITY() {}",
    "export class MY_CAPABILITY {}",
  ]) assert.deepEqual(findLeaks(source), ["MY_CAPABILITY"], source);
});

test("findLeaks flags the services-map object too", () => {
  const leaks = findLeaks('export { HOST_CONNECTOR_SERVICE_CAPABILITIES } from "./x";');
  assert.deepEqual(leaks, ["HOST_CONNECTOR_SERVICE_CAPABILITIES"]);
});

test("findLeaks is fail-closed for a FUTURE id never listed in FENCED_CONSTANTS", () => {
  const leaks = findLeaks('export { SOME_NEW_FUTURE_CAPABILITY, OTHER_NEW_CAPABILITY_ID } from "./x";');
  assert.deepEqual(leaks, ["OTHER_NEW_CAPABILITY_ID", "SOME_NEW_FUTURE_CAPABILITY"]);
});

test("findLeaks does NOT flag a TYPE re-export, even with the name of an id", () => {
  for (const source of [
    'export type { BlogSystemProvider, EMAIL_SEND_CAPABILITY } from "./x";',
    'export { type EMAIL_SEND_CAPABILITY } from "./x";',
  ]) assert.deepEqual(findLeaks(`${source}\n${LEAK}`), LEAKED, source);
});

test("findLeaks does NOT flag legitimate author value exports", () => {
  const leaks = findLeaks(
    'export { HOST_PORT_NAMES } from "./host-context";\n' +
      `export { defineExtension, SDK_EXTENSIONS_ABI_VERSION } from "./register";\n${LEAK}`,
  );
  assert.deepEqual(leaks, LEAKED);
});

// The host-only entry exports exactly the fenced ids, each from the module that defines it.
const INTERNAL = readFileSync(resolve(REPO_ROOT, "packages/sdk-extensions/src/internal.ts"), "utf8");
const exportedIds = (text) => [...valueExports(text)].sort();
// A module counts when its statement brings one of the exported ids; a statement with types only does not.
const exportedModules = (text) => {
  const ids = valueExports(text);
  const statements = stripComments(text).matchAll(
    /(?:export|import)\s*(\{[^}]*\})\s*from\s*["']\.\/([^"']+?)(?:\.[mc]?[jt]sx?)?["']/g,
  );
  const giving = [...statements].filter((m) => [...valueExports(`export ${m[1]}`)].some((id) => ids.has(id)));
  return [...new Set(giving.map((m) => m[2]))].sort();
};

test("the host-only entry gives the same ids and modules with comments and in several statements", () => {
  const plain = 'export { A_CAPABILITY, B_CAPABILITY } from "./ids";';
  const written = '// export { A_CAPABILITY } from "./old";\nexport {\n  // the first id\n  A_CAPABILITY,\n} from "./ids";\nexport { B_CAPABILITY } from "./ids";';
  assert.deepEqual(exportedIds(written), exportedIds(plain));
  assert.deepEqual(exportedIds(written), ["A_CAPABILITY", "B_CAPABILITY"]);
  assert.deepEqual(exportedModules(written), ["ids"]);
  for (const added of [
    'export type { T } from "./types";',
    'export { type U } from "./more";',
    'import type { V } from "./other";',
  ]) {
    assert.deepEqual(exportedIds(`${written}\n${added}`), exportedIds(plain), added);
    assert.deepEqual(exportedModules(`${written}\n${added}`), ["ids"], added);
  }
  // Each form as the only source of its id and module.
  for (const extension of ["ts", "tsx", "mts", "js", "mjs"]) {
    const only = `export { C_CAPABILITY } from "./more-ids.${extension}";`;
    assert.deepEqual(exportedIds(only), ["C_CAPABILITY"], only);
    assert.deepEqual(exportedModules(only), ["more-ids"], only);
  }
  assert.deepEqual(exportedModules('export { type U, C_CAPABILITY } from "./more-ids";'), ["more-ids"]);
  assert.deepEqual(exportedModules('import { A_CAPABILITY } from "./ids"; export { A_CAPABILITY };'), ["ids"]);
});

test("FENCED_CONSTANTS lists each id of the host-only entry once, by name", () => {
  assert.deepEqual([...FENCED_CONSTANTS].sort(), exportedIds(INTERNAL));
});

test("each reader sees no export inside a comment and each export behind one", () => {
  const id = "EMAIL_SEND_CAPABILITY";
  const forms = [
    [(t) => [...valueExports(t)], `export { ${id} } from "./x";`, `export {\n  // why\n  ${id}, /* why */\n} from "./x";`],
    [starReexports, 'export * from "./x";', 'export /* why */ * from "./x"; // why'],
    [wrapperAliasLeaks, `export const x = ${id};`, `export const x = // why; really\n  ${id};`],
  ];
  for (const [read, plain, commented] of forms) {
    assert.equal(read(plain).length, 1, plain);
    assert.deepEqual(read(commented), read(plain), commented);
    assert.deepEqual(read(`// ${plain}\n/* ${plain} */\n${plain}`), read(plain), plain);
  }
});

test("findLeaks reads an export behind a comment", () => {
  const leaks = findLeaks("export {\n  // the mail id\n  EMAIL_SEND_CAPABILITY,\n} from './x';");
  assert.deepEqual(leaks, ["EMAIL_SEND_CAPABILITY"]);
});

test("findLeaks reads no export inside a comment and goes on behind it", () => {
  for (const source of [
    "// Do not export { EMAIL_SEND_CAPABILITY }\nexport const url = 'https://a.example';",
    "/** export const x = EMAIL_SEND_CAPABILITY; export * from './nango-system-contract'; */",
  ]) assert.deepEqual(findLeaks(`${source}\n${LEAK}`), LEAKED, source);
});

// ---------------------------------------------------------------------------
// Fail-closed against star / namespace re-export evasion (codex SDK-P2 finding)

test("starReexports captures `export * from` and `export * as ns from`", () => {
  const got = starReexports(
    'export * from "./nango-system-contract";\n' +
      'export * as HostBus from "./host-connector-services-contract";',
  );
  assert.deepEqual(got, [
    { alias: null, spec: "./nango-system-contract" },
    { alias: "HostBus", spec: "./host-connector-services-contract" },
  ]);
});

test("findLeaks flags a bare `export *` from a host-bus contract module", () => {
  const leaks = findLeaks('export * from "./host-connector-services-contract";');
  assert.equal(leaks.length, 1);
  assert.match(leaks[0], /star re-export of host-bus contract module/);
});

test("findLeaks flags a namespace `export * as HostBus` from a host-bus contract module", () => {
  const leaks = findLeaks('export * as HostBus from "./nango-system-contract";');
  assert.equal(leaks.length, 1);
  assert.match(leaks[0], /as HostBus/);
});

test("findLeaks flags star re-export regardless of relative path depth / extension", () => {
  for (const path of ["./chat-user-context-contract.ts", "../sdk/chat-user-context-contract", "../sdk/chat-user-context-contract.ts"]) {
    assert.equal(findLeaks(`export * from "${path}";`).length, 1, path);
  }
});

test("findLeaks does NOT flag a `export *` from a NON host-bus module", () => {
  const leaks = findLeaks('export * from "./register";\nexport * from "./manifest";\nexport * from "./nango-system-contract";');
  assert.equal(leaks.length, 1);
  assert.match(leaks[0], /"\.\/nango-system-contract"/);
});

test("HOST_BUS_CONTRACT_MODULES lists each module of the host-only entry once, by name", () => {
  assert.deepEqual([...HOST_BUS_CONTRACT_MODULES].sort(), exportedModules(INTERNAL));
});

// ---------------------------------------------------------------------------
// Fail-closed against wrapper / launder aliases (codex SDK-P2 finding)

test("wrapperAliasLeaks flags `export const X = <FENCED_CONSTANT>`", () => {
  const leaks = wrapperAliasLeaks(
    "export const NANGO_ID = NANGO_SYSTEM_CAPABILITY;",
  );
  assert.equal(leaks.length, 1);
  assert.match(leaks[0], /NANGO_ID/);
  assert.match(leaks[0], /NANGO_SYSTEM_CAPABILITY/);
});

test("findLeaks flags a wrapper alias re-publishing a fenced constant value under a fence-evading name", () => {
  const leaks = findLeaks(
    'import { NANGO_SYSTEM_CAPABILITY } from "./nango-system-contract";\n' +
      "export const NANGO_ID = NANGO_SYSTEM_CAPABILITY;",
  );
  assert.equal(leaks.length, 1);
  assert.match(leaks[0], /wrapper\/launder/);
});

for (const type of ["string", "Record<string, string>", "() => string", "{ id: string; n: number }", "typeof ids[number]"]) {
  test(`wrapperAliasLeaks reads the value behind the type ${type}`, () => {
    assert.equal(wrapperAliasLeaks(`export const mailId: ${type} = EMAIL_SEND_CAPABILITY;`).length, 1);
    assert.deepEqual(wrapperAliasLeaks(`export const mailId: ${type} = other;`), []);
  });
}

test("wrapperAliasLeaks does NOT flag a constant that only the type names, but reads the value behind it", () => {
  for (const type of ["typeof EMAIL_SEND_CAPABILITY", "() => typeof EMAIL_SEND_CAPABILITY"]) {
    assert.deepEqual(wrapperAliasLeaks(`export const mailId: ${type} = pick();`), [], type);
    assert.equal(wrapperAliasLeaks(`export const mailId: ${type} = EMAIL_SEND_CAPABILITY;`).length, 1, type);
  }
});

test("wrapperAliasLeaks flags a constant in the default of a type parameter, as the header says", () => {
  assert.equal(wrapperAliasLeaks("export const mailId: <T = typeof EMAIL_SEND_CAPABILITY>() => T = pick;").length, 1);
});

test("the forms that the header calls not read give no leak", () => {
  for (const source of [
    "export const mailId = () => { const a = 1; return EMAIL_SEND_CAPABILITY; };",
    "export function mailId() { return EMAIL_SEND_CAPABILITY; }",
    "export class Mail { id = EMAIL_SEND_CAPABILITY; }",
    "export const x: { a: { b: string } } = EMAIL_SEND_CAPABILITY;",
    "const x = EMAIL_SEND_CAPABILITY; export { x };",
    "export default EMAIL_SEND_CAPABILITY;",
    "export async function EMAIL_SEND_CAPABILITY() {}",
    "export abstract class EMAIL_SEND_CAPABILITY {}",
    "export enum EMAIL_SEND_CAPABILITY {}",
    "export const { x } = { x: EMAIL_SEND_CAPABILITY };",
    "export * from './other';",
  ]) assert.deepEqual(findLeaks(`${source}\n${LEAK}`), LEAKED, source);
});

test("wrapperAliasLeaks flags a fenced constant inside a larger value", () => {
  for (const source of [
    "export const BUS = { nango: NANGO_SYSTEM_CAPABILITY, n: 1 };",
    "export const pick = () => { return NANGO_SYSTEM_CAPABILITY; };",
    "export let id = NANGO_SYSTEM_CAPABILITY;",
    "export var id = NANGO_SYSTEM_CAPABILITY;",
  ]) assert.equal(wrapperAliasLeaks(source).length, 1, source);
});

test("wrapperAliasLeaks does NOT flag an unrelated value declaration", () => {
  const leaks = wrapperAliasLeaks(
    "export const HOST_PORT_NAMES = ['db', 'settings'];\n" +
      "export const VERSION = '2.2.0';\nexport const mailId = EMAIL_SEND_CAPABILITY;",
  );
  assert.equal(leaks.length, 1);
  assert.match(leaks[0], /^mailId /);
});

// ---------------------------------------------------------------------------
// Integration — the committed index.ts must be clean; the gate must catch a leak

const COMMITTED = readFileSync(resolve(REPO_ROOT, INDEX_REL), "utf8");

/** Runs `use` with the root of a new repository that holds only `entry` as the public entry. */
function withEntry(entry, use) {
  const root = mkdtempSync(join(tmpdir(), "sdk-public-surface-"));
  try {
    execSync("git init -q", { cwd: root });
    mkdirSync(dirname(join(root, INDEX_REL)), { recursive: true });
    writeFileSync(join(root, INDEX_REL), entry);
    return use(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("runGate PASSES on the committed public root and finds a leak added before or behind its text", () => {
  assert.deepEqual(runGate(REPO_ROOT), { ok: true, leaks: [] });
  for (const entry of [`${LEAK}\n${COMMITTED}`, `${COMMITTED}\n${LEAK}`]) {
    assert.deepEqual(withEntry(entry, runGate), { ok: false, leaks: LEAKED });
  }
});

test("the committed index.ts re-exports none of the fenced constants as values", () => {
  const fenced = (text) => FENCED_CONSTANTS.filter((id) => valueExports(text).has(id));
  assert.deepEqual(fenced(COMMITTED), []);
  assert.deepEqual(fenced(`${COMMITTED}\nexport { ${FENCED_CONSTANTS.join(", ")} } from "./x";`), [...FENCED_CONSTANTS]);
});

test("CLI exits 0 on the committed entry, and 1 with the id when a leak is added to it", () => {
  // The script reads the entry of the repository it runs in.
  const run = (cwd) => spawnSync("node", [GATE], { cwd, encoding: "utf8" });
  const clean = run(REPO_ROOT);
  assert.equal(clean.status, 0, clean.stderr || clean.stdout);
  assert.match(clean.stdout, /PASS/);
  const leaking = withEntry(`${COMMITTED}\n${LEAK}`, run);
  assert.equal(leaking.status, 1, leaking.stderr || leaking.stdout);
  assert.match(leaking.stderr, /- LLM_TOOLBOX_CAPABILITY$/m);
});
