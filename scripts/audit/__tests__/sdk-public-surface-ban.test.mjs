import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";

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
// Results are compared whole, and what must be skipped has a name of its own, so a test also fails when too much is read.
const LEAK = "export { LLM_TOOLBOX_CAPABILITY } from './x';";
const LEAKED = ["LLM_TOOLBOX_CAPABILITY"];
const wrapped = (name, id) => `${name} = …${id}… (wrapper/launder of a fenced constant)`;
const starred = (spec, as = "") => `export *${as} from "${spec}" (star re-export of host-bus contract module)`;

// ---------------------------------------------------------------------------
// valueExports — what counts as a runtime VALUE export

test("valueExports captures `export { A, B } from`", () => {
  const names = valueExports('export { A, B } from "./x";');
  assert.deepEqual([...names], ["A", "B"]);
});

test("valueExports IGNORES `export type { … }` blocks entirely", () => {
  const names = valueExports('export type { HostFooService, BarShape } from "./x";\nexport { setFoo } from "./x";');
  assert.deepEqual([...names], ["setFoo"]);
});

test("valueExports drops inline `type X` members from a mixed value block", () => {
  const names = valueExports('export { setFoo, type FooShape } from "./x";');
  assert.deepEqual([...names], ["setFoo"]);
});

test("valueExports captures `export const|let|var|function|class NAME`", () => {
  const names = valueExports(
    "export const HOST_PORT_NAMES = [];\nexport let a = 1;\nexport var b = 2;\nexport function defineExtension() {}\nexport class Foo {}",
  );
  assert.deepEqual([...names].sort(), ["Foo", "HOST_PORT_NAMES", "a", "b", "defineExtension"]);
});

test("valueExports follows `A as B` re-export (both names tracked — an alias can't launder)", () => {
  const names = valueExports('export { CHAT_USER_CONTEXT_CAPABILITY_ID as X } from "./x";');
  assert.deepEqual([...names], ["CHAT_USER_CONTEXT_CAPABILITY_ID", "X"]);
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
    "export type EMAIL_SEND_CAPABILITY = string;",
    "export interface EMAIL_SEND_CAPABILITY {}",
    'export type * from "./nango-system-contract";',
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
    /(?:export|import)\s*(\{[^}]*\})\s*from\s*["'](?:\.\/)?([^"']+?)(?:\.[mc]?[jt]sx?)?["']/g,
  );
  const giving = [...statements].filter((m) => [...valueExports(`export ${m[1]}`)].some((id) => ids.has(id)));
  return [...new Set(giving.map((m) => m[2]))].sort();
};

test("the host-only entry gives the same ids and modules with comments and in several statements", () => {
  const plain = 'export { A_CAPABILITY, B_CAPABILITY } from "./ids";';
  const written = '// export { A_CAPABILITY } from "./old"; export { OLD_CAPABILITY } from "./older";\nexport {\n  // the first id\n  A_CAPABILITY,\n} from "./ids";\nexport { B_CAPABILITY } from "./ids";';
  assert.deepEqual(exportedIds(plain), ["A_CAPABILITY", "B_CAPABILITY"]);
  assert.deepEqual(exportedIds(written), ["A_CAPABILITY", "B_CAPABILITY"]);
  assert.deepEqual(exportedModules(written), ["ids"]);
  for (const added of [
    'export type { T } from "./types";',
    'export { type U } from "./more";',
    'import type { V } from "./other";',
  ]) {
    assert.deepEqual(exportedIds(`${written}\n${added}`), ["A_CAPABILITY", "B_CAPABILITY"], added);
    assert.deepEqual(exportedModules(`${written}\n${added}`), ["ids"], added);
  }
  // Each form as the only source of its id and module.
  for (const extension of ["ts", "tsx", "mts", "js", "mjs"]) {
    const only = `export { C_CAPABILITY } from "./more-ids.${extension}";`;
    assert.deepEqual(exportedIds(only), ["C_CAPABILITY"], only);
    assert.deepEqual(exportedModules(only), ["more-ids"], only);
  }
  const mixed = 'export { type U, C_CAPABILITY } from "./more-ids";';
  assert.deepEqual(exportedIds(mixed), ["C_CAPABILITY"]);
  assert.deepEqual(exportedModules(mixed), ["more-ids"]);
  assert.deepEqual(exportedModules('export { A_CAPABILITY } from "../far/ids"; export { B_CAPABILITY } from "pkg";'), ["../far/ids", "pkg"]);
  assert.deepEqual(exportedModules('import { A_CAPABILITY } from "./ids"; export { A_CAPABILITY };'), ["ids"]);
});

test("FENCED_CONSTANTS lists each id of the host-only entry once, by name", () => {
  assert.deepEqual([...FENCED_CONSTANTS].sort(), exportedIds(INTERNAL));
  assert.deepEqual(starReexports(INTERNAL), [], "a star export would bring ids that this test does not see");
});

test("each reader sees no export inside a comment and each export behind one", () => {
  const forms = [
    [(t) => [...valueExports(t)], (n) => `export { ${n}_CAPABILITY } from "./x";`, 'export {\n  // why\n  LIVE_CAPABILITY, /* why */\n} from "./x";', ["LIVE_CAPABILITY"]],
    [starReexports, (n) => `export * from "./${n}";`, 'export /* why */ * from "./LIVE"; // why', [{ alias: null, spec: "./LIVE" }]],
    [wrapperAliasLeaks, (n) => `export const ${n} = ${n}_CAPABILITY;`, "export const LIVE = // why; really\n  LIVE_CAPABILITY;", [wrapped("LIVE", "LIVE_CAPABILITY")]],
  ];
  for (const [read, write, commented, live] of forms) {
    assert.deepEqual(read(write("LIVE")), live, write("LIVE"));
    assert.deepEqual(read(commented), live, commented);
    for (const comment of [`// ${write("LINE")}`, `/* ${write("BLOCK")} */`, `/**\n * ${write("DOC")}\n */`]) {
      assert.deepEqual(read(`${comment}\n${write("LIVE")}`), live, comment);
      assert.deepEqual(read(`${write("LIVE")} ${comment}`), live, comment);
    }
  }
});

test("findLeaks reads an export behind a comment and behind a web address on the same line", () => {
  const url = "export const url = 'https://a.example';";
  for (const [source, leak] of [
    ["export {\n  // the mail id\n  EMAIL_SEND_CAPABILITY,\n} from './x';", "EMAIL_SEND_CAPABILITY"],
    [`${url} export { EMAIL_SEND_CAPABILITY } from './x';`, "EMAIL_SEND_CAPABILITY"],
    [`${url} export * from './nango-system-contract';`, starred("./nango-system-contract")],
    [`${url} export const mailId = EMAIL_SEND_CAPABILITY;`, wrapped("mailId", "EMAIL_SEND_CAPABILITY")],
  ]) assert.deepEqual(findLeaks(source), [leak], source);
});

test("findLeaks reads no export inside a comment and goes on behind it", () => {
  for (const source of [
    "// Do not export { EMAIL_SEND_CAPABILITY }",
    "/** export const x = EMAIL_SEND_CAPABILITY; export * from './nango-system-contract'; */",
  ]) assert.deepEqual(findLeaks(`${source}\n${LEAK}`), LEAKED, source);
});

test("findLeaks reads the text in a string like code, as the header says", () => {
  assert.deepEqual(findLeaks('export const help = "export { EMAIL_SEND_CAPABILITY }";'), [
    "EMAIL_SEND_CAPABILITY",
    wrapped("help", "EMAIL_SEND_CAPABILITY"),
  ]);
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
  assert.deepEqual(leaks, [starred("./host-connector-services-contract")]);
});

test("findLeaks flags a namespace `export * as HostBus` from a host-bus contract module", () => {
  const leaks = findLeaks('export * as HostBus from "./nango-system-contract";');
  assert.deepEqual(leaks, [starred("./nango-system-contract", " as HostBus")]);
});

test("findLeaks flags star re-export regardless of relative path depth / extension", () => {
  for (const path of ["./chat-user-context-contract.ts", "../sdk/chat-user-context-contract", "../sdk/chat-user-context-contract.ts"]) {
    assert.deepEqual(findLeaks(`export * from "${path}";`), [starred(path)], path);
  }
});

test("findLeaks does NOT flag a `export *` from a NON host-bus module", () => {
  const leaks = findLeaks('export * from "./register";\nexport * from "./manifest";\nexport * from "./nango-system-contract";');
  assert.deepEqual(leaks, [starred("./nango-system-contract")]);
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
  assert.deepEqual(leaks, [wrapped("NANGO_ID", "NANGO_SYSTEM_CAPABILITY")]);
});

test("findLeaks flags a wrapper alias re-publishing a fenced constant value under a fence-evading name", () => {
  const leaks = findLeaks(
    'import { NANGO_SYSTEM_CAPABILITY } from "./nango-system-contract";\n' +
      "export const NANGO_ID = NANGO_SYSTEM_CAPABILITY;",
  );
  assert.deepEqual(leaks, [wrapped("NANGO_ID", "NANGO_SYSTEM_CAPABILITY")]);
});

for (const type of ["string", "Record<string, string>", "() => string", "{ id: string; n: number }", "typeof ids[number]"]) {
  test(`wrapperAliasLeaks reads the value behind the type ${type}`, () => {
    assert.deepEqual(wrapperAliasLeaks(`export const mailId: ${type} = EMAIL_SEND_CAPABILITY;`), [wrapped("mailId", "EMAIL_SEND_CAPABILITY")]);
    assert.deepEqual(wrapperAliasLeaks(`export const mailId: ${type} = other;`), []);
  });
}

test("wrapperAliasLeaks does NOT flag a constant that only the type names, but reads the value behind it", () => {
  for (const type of ["typeof EMAIL_SEND_CAPABILITY", "() => typeof EMAIL_SEND_CAPABILITY"]) {
    assert.deepEqual(wrapperAliasLeaks(`export const mailId: ${type} = pick();`), [], type);
    assert.deepEqual(wrapperAliasLeaks(`export const mailId: ${type} = LLM_TOOLBOX_CAPABILITY;`), [wrapped("mailId", "LLM_TOOLBOX_CAPABILITY")], type);
  }
});

test("wrapperAliasLeaks flags a constant in the default of a type parameter, as the header says", () => {
  assert.deepEqual(wrapperAliasLeaks("export const mailId: <T = typeof EMAIL_SEND_CAPABILITY>() => T = pick;"), [wrapped("mailId", "EMAIL_SEND_CAPABILITY")]);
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
    "export const id = { nango: NANGO_SYSTEM_CAPABILITY, n: 1 };",
    "export const id = () => { return NANGO_SYSTEM_CAPABILITY; };",
    "export let id = NANGO_SYSTEM_CAPABILITY;",
    "export var id = NANGO_SYSTEM_CAPABILITY;",
  ]) assert.deepEqual(wrapperAliasLeaks(source), [wrapped("id", "NANGO_SYSTEM_CAPABILITY")], source);
});

test("wrapperAliasLeaks does NOT flag an unrelated value declaration", () => {
  const leaks = wrapperAliasLeaks(
    "export const HOST_PORT_NAMES = ['db', 'settings'];\n" +
      "export const VERSION = '2.2.0';\nexport const mailId = EMAIL_SEND_CAPABILITY;",
  );
  assert.deepEqual(leaks, [wrapped("mailId", "EMAIL_SEND_CAPABILITY")]);
});

// ---------------------------------------------------------------------------
// Integration — the committed index.ts must be clean; the gate must catch a leak

const COMMITTED = readFileSync(resolve(REPO_ROOT, INDEX_REL), "utf8");
// The entry with everything that must be skipped: ids in comments and in exports of types.
const SKIPPED = `${COMMITTED}
// export { NANGO_SYSTEM_CAPABILITY } from "./nango-system-contract"; export * from "./nango-system-contract";
/* export const x = NANGO_SYSTEM_CAPABILITY; */
export type { NANGO_SYSTEM_CAPABILITY } from "./nango-system-contract";
export { type NANGO_SYSTEM_CAPABILITY } from "./nango-system-contract";
`;

/** Runs `use` with the root of a new repository that holds only `entry` as the public entry, or nothing. */
function withEntry(entry, use) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "sdk-public-surface-")));
  try {
    execSync("git init -q", { cwd: root });
    mkdirSync(dirname(join(root, INDEX_REL)), { recursive: true });
    if (entry !== undefined) writeFileSync(join(root, INDEX_REL), entry);
    return use(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("runGate PASSES on the committed public root and finds a leak added before or behind its text", () => {
  assert.deepEqual(runGate(REPO_ROOT), { ok: true, leaks: [] });
  assert.deepEqual(withEntry(SKIPPED, runGate), { ok: true, leaks: [] });
  for (const entry of [`${LEAK}\n${COMMITTED}`, `${COMMITTED}\n${LEAK}`, `${SKIPPED}\n${LEAK}`]) {
    assert.deepEqual(withEntry(entry, runGate), { ok: false, leaks: LEAKED });
  }
});

test("findLeaks names each fenced constant added to the committed index.ts, and nothing else", () => {
  assert.deepEqual(findLeaks(COMMITTED), []);
  assert.deepEqual(
    findLeaks(`${COMMITTED}\nexport { ${FENCED_CONSTANTS.join(", ")} } from "./x";`),
    [...FENCED_CONSTANTS].sort(),
  );
});

// The script reads the entry of the repository it runs in. Its whole output is compared, so a line too many fails.
// GIT_TRACE makes git write to stderr, which must not show up in the output of the script.
const run = (cwd) => {
  const { status, stdout, stderr } = spawnSync("node", [GATE], { cwd, encoding: "utf8", env: { ...process.env, GIT_TRACE: "1" } });
  return { status, stdout, stderr };
};
const PASSED = `[sdk-public-surface-ban] PASS — ${INDEX_REL} re-exports NO host capability-id constant as a value (the host bus addressing scheme stays behind ./internal).\n`;
const failed = (leaks) => `[sdk-public-surface-ban] FAIL — host capability-id constant(s) leaked onto the public author root:
${leaks.map((leak) => `  - ${leak}\n`).join("")}
These are host service-bus addressing constants. The public root (${INDEX_REL})
must stay types-first:
  - a direct VALUE re-export of a capability id → move it to src/internal.ts
    (host imports it via "@cinatra-ai/sdk-extensions/internal"); keep only the
    corresponding \`export type { … }\` on the public root.
  - a \`export *\` / \`export * as ns\` from a host-bus contract module → remove it;
    the root uses explicit named \`export type { … }\` (no star) by convention.
  - a wrapper alias (\`export const X = SOME_*_CAPABILITY\`) → delete it; do not
    re-publish a fenced constant's value under another name.

`;

test("CLI exits 0 on the committed entry, and 1 with each leak that is added to it", () => {
  for (const clean of [run(REPO_ROOT), withEntry(SKIPPED, run)]) {
    assert.deepEqual(clean, { status: 0, stdout: PASSED, stderr: "" });
  }
  assert.deepEqual(withEntry(`${SKIPPED}\n${LEAK}`, run), { status: 1, stdout: "", stderr: failed(LEAKED) });
  const more = "export * from './nango-system-contract';\nexport const mailId = EMAIL_SEND_CAPABILITY;";
  assert.deepEqual(withEntry(`${SKIPPED}\n${LEAK}\n${more}`, run), {
    status: 1,
    stdout: "",
    stderr: failed([...LEAKED, starred("./nango-system-contract"), wrapped("mailId", "EMAIL_SEND_CAPABILITY")]),
  });
});

test("the gate and the CLI, with exit status 2, name the entry when it cannot be read", () => {
  withEntry(undefined, (root) => {
    const error = `cannot read ${INDEX_REL} — ENOENT: no such file or directory, open '${join(root, INDEX_REL)}'`;
    assert.deepEqual(runGate(root), { ok: false, fatal: true, errors: [error] });
    assert.deepEqual(run(root), { status: 2, stdout: "", stderr: `[sdk-public-surface-ban] fatal:\n  ${error}\n` });
  });
});
