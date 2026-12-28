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

// ---------------------------------------------------------------------------
// valueExports — what counts as a runtime VALUE export

test("valueExports captures `export { A, B } from`", () => {
  const names = valueExports('export { A, B } from "./x";');
  assert.ok(names.has("A") && names.has("B"));
});

test("valueExports IGNORES `export type { … }` blocks entirely", () => {
  const names = valueExports('export type { HostFooService, BarShape } from "./x";');
  assert.equal(names.size, 0);
});

test("valueExports drops inline `type X` members from a mixed value block", () => {
  const names = valueExports('export { setFoo, type FooShape } from "./x";');
  assert.ok(names.has("setFoo"));
  assert.ok(!names.has("FooShape"));
});

test("valueExports captures `export const|function|class NAME`", () => {
  const names = valueExports(
    "export const HOST_PORT_NAMES = [];\nexport function defineExtension() {}\nexport class Foo {}",
  );
  assert.ok(names.has("HOST_PORT_NAMES"));
  assert.ok(names.has("defineExtension"));
  assert.ok(names.has("Foo"));
});

test("valueExports follows `A as B` re-export (both names tracked — an alias can't launder)", () => {
  const names = valueExports('export { CHAT_USER_CONTEXT_CAPABILITY_ID as X } from "./x";');
  assert.ok(names.has("CHAT_USER_CONTEXT_CAPABILITY_ID"));
  assert.ok(names.has("X"));
});

// ---------------------------------------------------------------------------
// findLeaks — the fence verdict

test("findLeaks flags a capability VALUE re-export", () => {
  const leaks = findLeaks('export { NANGO_SYSTEM_CAPABILITY } from "./nango-system-contract";');
  assert.deepEqual(leaks, ["NANGO_SYSTEM_CAPABILITY"]);
});

test("findLeaks flags the services-map object too", () => {
  const leaks = findLeaks('export { HOST_CONNECTOR_SERVICE_CAPABILITIES } from "./x";');
  assert.deepEqual(leaks, ["HOST_CONNECTOR_SERVICE_CAPABILITIES"]);
});

test("findLeaks is fail-closed for a FUTURE _CAPABILITY id never listed in FENCED_CONSTANTS", () => {
  const leaks = findLeaks('export { SOME_NEW_FUTURE_CAPABILITY } from "./x";');
  assert.deepEqual(leaks, ["SOME_NEW_FUTURE_CAPABILITY"]);
});

test("findLeaks does NOT flag a capability TYPE re-export (public author surface)", () => {
  const leaks = findLeaks('export type { BlogSystemProvider, HostEmailRoutingService } from "./x";');
  assert.deepEqual(leaks, []);
});

test("findLeaks does NOT flag legitimate author value exports", () => {
  const leaks = findLeaks(
    'export { HOST_PORT_NAMES } from "./host-context";\n' +
      'export { defineExtension, SDK_EXTENSIONS_ABI_VERSION } from "./register";',
  );
  assert.deepEqual(leaks, []);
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
    'export { B_CAPABILITY } from "./ids.ts";',
  ]) {
    assert.deepEqual(exportedIds(`${written}\n${added}`), exportedIds(plain), added);
    assert.deepEqual(exportedModules(`${written}\n${added}`), ["ids"], added);
  }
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
    assert.deepEqual(read(`// ${plain}\n/* ${plain} */`), [], plain);
  }
});

test("findLeaks reads an export behind a comment", () => {
  const leaks = findLeaks("export {\n  // the mail id\n  EMAIL_SEND_CAPABILITY,\n} from './x';");
  assert.deepEqual(leaks, ["EMAIL_SEND_CAPABILITY"]);
});

test("findLeaks reads no export inside a comment", () => {
  assert.deepEqual(findLeaks("// Do not export { EMAIL_SEND_CAPABILITY }\nexport const url = 'https://a.example';"), []);
  assert.deepEqual(findLeaks("/** export const x = EMAIL_SEND_CAPABILITY; export * from './nango-system-contract'; */"), []);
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
  const leaks = findLeaks('export * from "../sdk/chat-user-context-contract.ts";');
  assert.equal(leaks.length, 1);
});

test("findLeaks does NOT flag a `export *` from a NON host-bus module", () => {
  const leaks = findLeaks('export * from "./register";\nexport * from "./manifest";');
  assert.deepEqual(leaks, []);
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

test("wrapperAliasLeaks does NOT flag a constant that only the type names", () => {
  assert.deepEqual(wrapperAliasLeaks("export const mailId: typeof EMAIL_SEND_CAPABILITY = pick();"), []);
  assert.deepEqual(wrapperAliasLeaks("export const mailId: () => typeof EMAIL_SEND_CAPABILITY = pick;"), []);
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
  ]) assert.deepEqual(findLeaks(source), [], source);
});

test("wrapperAliasLeaks flags an object-literal that embeds a fenced constant", () => {
  const leaks = wrapperAliasLeaks(
    "export const BUS = { nango: NANGO_SYSTEM_CAPABILITY, n: 1 };",
  );
  assert.equal(leaks.length, 1);
});

test("wrapperAliasLeaks does NOT flag an unrelated value declaration", () => {
  const leaks = wrapperAliasLeaks(
    "export const HOST_PORT_NAMES = ['db', 'settings'];\n" +
      "export const VERSION = '2.2.0';",
  );
  assert.deepEqual(leaks, []);
});

// ---------------------------------------------------------------------------
// Integration — the committed index.ts must be clean; the gate must catch a leak

test("runGate PASSES on the committed public root", () => {
  const r = runGate(REPO_ROOT);
  assert.equal(r.ok, true, `unexpected leaks: ${JSON.stringify(r.leaks)}`);
});

test("the committed index.ts re-exports none of the fenced constants as values", () => {
  const src = readFileSync(resolve(REPO_ROOT, INDEX_REL), "utf8");
  const names = valueExports(src);
  for (const c of FENCED_CONSTANTS) {
    assert.ok(!names.has(c), `fenced constant ${c} is value-exported from the public root`);
  }
});

test("CLI exits 0 on the clean tree", () => {
  const res = spawnSync("node", [GATE], { encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.match(res.stdout, /PASS/);
});

test("CLI exits 1 and names the id when the public entry leaks one", () => {
  // The script reads the entry of the repository it runs in.
  const root = mkdtempSync(join(tmpdir(), "sdk-public-surface-"));
  try {
    execSync("git init -q", { cwd: root });
    mkdirSync(dirname(join(root, INDEX_REL)), { recursive: true });
    writeFileSync(join(root, INDEX_REL), 'export { LLM_TOOLBOX_CAPABILITY } from "./host-connector-services-contract";\n');
    const res = spawnSync("node", [GATE], { cwd: root, encoding: "utf8" });
    assert.equal(res.status, 1, res.stderr || res.stdout);
    assert.match(res.stderr, /- LLM_TOOLBOX_CAPABILITY$/m);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
