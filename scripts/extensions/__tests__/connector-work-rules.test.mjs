import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { runConformanceGate } from "../conformance-gate.mjs";
import { checkExtensionFiles, ScannerError } from "../../../packages/extensions/check/src/index.mjs";

const sdkRoot = fileURLToPath(new URL("../../../", import.meta.url));
const starts = "connector.starts-agent";
const chat = "connector.calls-chat-route";
const id = "@cinatra-ai/host:content-editor-dispatch";
const dispatch = `const dispatch = "${id}";`;
const request = 'fetch("/api/chat");';
const connector = { name: "@example-org/report-connector", cinatra: { kind: "connector" } };

function fixture(code, { exports, serverEntry } = {}) {
  return {
    "package.json": JSON.stringify({
      ...connector, version: "0.1.0", license: "MIT", files: ["src/index.ts", "cinatra", "lib"], exports,
      cinatra: { ...connector.cinatra, serverEntry, apiVersion: "cinatra.ai/v1", sdkAbiRange: "^2" },
    }),
    "README.md": `# Report connector

This connector lets a team save reports in a shared archive and read them back later. Each report includes a title and a summary of the latest changes.

## Capabilities

- Save a report with a title and a summary for the team.
- Open a saved report and review the changes since the last update.
`,
    "cinatra/config.json": JSON.stringify({ formatVersion: 1, access: { scope: { default: "user" } } }),
    "src/index.ts": code,
  };
}

function gate(files) {
  const packageDir = mkdtempSync(join(tmpdir(), "connector-work-"));
  try {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(packageDir, path)), { recursive: true });
      writeFileSync(join(packageDir, path), text);
    }
    const result = runConformanceGate({ packageDir, sdkRoot, strict: true });
    expect(result).toMatchObject({ infra: false, advisory: [], conform: result.blocking.length === 0 });
    return result.blocking;
  } finally {
    rmSync(packageDir, { recursive: true, force: true });
  }
}

function listed(files) {
  return checkExtensionFiles(Object.entries(files).map(([path, text]) => ({ path, bytes: new TextEncoder().encode(text) }))).findings;
}

const refusal = (rule, file) => ({ rule, file, detail: expect.any(String) });

for (const [name, check] of [["gate", gate], ["file list", listed]]) {
  it(`${name} refuses once per rule and accepts a longer path`, () => {
    const reported = check(fixture(`${dispatch} ${request} ${request} use("${id}");`));
    expect(reported).toHaveLength(2);
    expect(reported).toEqual(expect.arrayContaining([refusal(starts, "src/index.ts"), refusal(chat, "src/index.ts")]));
    expect(check(fixture('fetch("/api/chat/undo-candidate");'))).toEqual([]);
  });
}

it("the gate reads unpublished source and published code, leaving repository tooling out", () => {
  const files = { ...fixture("export {};"), "src/private.ts": request, "lib/run.js": request, "tools/run.js": request };
  expect(gate(files)).toEqual([refusal(chat, "lib/run.js"), refusal(chat, "src/private.ts")]);
  expect(listed(files)).toEqual([refusal(chat, "lib/run.js"), refusal(chat, "src/private.ts"), refusal(chat, "tools/run.js")]);
});

it("the gate reads a server entry outside src that is not published", () => {
  const files = { ...fixture("export {};", { exports: { "./register": "./server/register.ts" }, serverEntry: "./register" }),
    "server/register.ts": `export const register = () => ${request}` };
  expect(gate(files)).toContainEqual(refusal(chat, "server/register.ts"));
});

async function scan(files, pkg = connector) {
  const rules = await import("../lib/conformance-rules.mjs");
  expect(rules.connectorWorkFindings).toBeTypeOf("function");
  return rules.connectorWorkFindings(pkg, Object.keys(files), (rel) => files[rel]);
}

const sdk = "@cinatra-ai/sdk-extensions";
/** Every wrapper the chat rule looks through. */
const WRAPPERS = [(x) => `(${x})`, (x) => `${x} as any`, (x) => `<any>${x}`, (x) => `${x} satisfies unknown`, (x) => `${x}!`];

it.each([
  [`use("${id}");`, starts],
  [dispatch, starts],
  ["use(`" + id + "`);", starts],
  [`const table = { "${id}": true };`, starts],
  [`const table = { ["${id}"]: true };`, starts],
  [`type Id = "${id}";`, starts],
  [`console.log("${id}");`, starts],
  [`import caps from "${sdk}"; caps["contentEditorDispatch" as const];`, starts],
  [`import caps from "${sdk}"; function run({ services: { contentEditorDispatch } = caps }) {}`, starts],
  [`import { contentEditorDispatch } from "${sdk}";`, starts],
  [`export { contentEditorDispatch } from "${sdk}";`, starts],
  [`export * from "${sdk}"; caps.contentEditorDispatch;`, starts],
  [`import SDK = require("${sdk}"); caps.contentEditorDispatch;`, starts],
  [`import type SDK = require("${sdk}/internal"); caps.contentEditorDispatch;`, starts],
  [`import type { Caps } from "${sdk}/internal"; const obj = { contentEditorDispatch: true };`, starts],
  [`import "${sdk}"; const contentEditorDispatch = true;`, starts],
  [`import caps from "${sdk}"; caps["contentEditorDispatch"];`, starts],
  [`import caps from "${sdk}"; console["error"](caps.contentEditorDispatch);`, starts],
  [`import "${sdk}"; const key = \`contentEditorDispatch\`;`, starts],
  [request, chat],
  ['fetch("/api/assistants/chat");', chat],
  ['globalThis.fetch("/api/chat");', chat],
  ['globalThis.fetch("/api/assistants/chat");', chat],
  ['ctx["fetch"]("/api/chat");', chat],
  ['ctx["fetch"](`/api/assistants/chat`);', chat],
  ['console.warn(format(fetch("/api/chat")));', chat],
  ['fetch?.("/api/chat");', chat],
  ['ctx?.fetch("/api/chat");', chat],
  ['ctx?.["fetch"]("/api/chat");', chat],
  ['fetch((("/api/chat" as unknown) as string)!);', chat],
  ...WRAPPERS.flatMap((wrap) => [
    [`fetch(${wrap('"/api/chat"')});`, chat],
    [`ctx[${wrap('"fetch"')}]("/api/chat");`, chat],
    ...["fetch", "ctx.fetch", 'ctx["fetch"]'].map((callee) => [`(${wrap(callee)})("/api/chat");`, chat]),
  ]),
])("reports %s", async (code, rule) => {
  expect(await scan({ "run.ts": code })).toEqual([refusal(rule, "run.ts")]);
});

it.each([
  `// use("${id}")`,
  '/* fetch("/api/chat") */',
  'globalThis.console.log("/api/chat");',
  'console.log("/api/chat");',
  'fetch(url, "/api/chat");',
  'const options = { endpoint: "/api/chat" }; configure(options);',
  'const routes = { "/api/chat": true };',
  'type Route = "/api/assistants/chat";',
  'fetch(base + "/api/chat");',
  'const route = `/api/chat`; fetch(route);',
  ...WRAPPERS.flatMap((wrap) => [
    `fetch(${wrap('"/api/chat/undo-candidate"')});`,
    `ctx[${wrap('"prefetch"')}]("/api/chat");`,
    `(${wrap("prefetch")})("/api/chat");`,
  ]),
  'fetch((base + "/api/chat") as string);',
  'fetch(url as string, "/api/chat" as const);',
  'fetch("/api/chat/undo-candidate");',
  'fetch("/api/chat?key=1");',
  'fetch("/api/assistants/chat#part");',
  'fetch(`/api/chat${suffix}`);',
  'fetch("/api/" + "chat");',
  'fetch("/api/\\x63hat"); // /api/chat',
  `use("Missing ${id}");`,
  'import { contentEditorDispatch } from "@example-org/services";',
  'export { contentEditorDispatch } from "@example-org/services";',
  'const contentEditorDispatch = 1; export { contentEditorDispatch };',
  'import services = require("@example-org/services"); services.contentEditorDispatch;',
  'import services = Example.services; services.contentEditorDispatch;',
  'const obj = { contentEditorDispatch: true };',
  'const contentEditorDispatch = true;',
  'caps["contentEditorDispatch"];',
  `import "${sdk}"; const key = "contentEditorDispatchExtra";`,
  `const caps = await import("${sdk}"); caps.contentEditorDispatch;`,
  `require("${sdk}").contentEditorDispatch;`,
  'const broken = ;',
])("accepts %s alongside a reported file", async (code) => {
  expect(await scan({ "ok.ts": code, "run.ts": request })).toEqual([refusal(chat, "run.ts")]);
});

it("skips declarations, tests, dependencies and non-code files", async () => {
  const files = Object.fromEntries(["run.d.ts", "run.test.ts", "run.spec.js", "src/__tests__/run.ts",
    "lib/node_modules/example/run.js", "run.md", "run.mts"].map((path) => [path, request]));
  expect(await scan(files)).toEqual([refusal(chat, "run.mts")]);
});

it.each([
  ["src/report.test.ts", []],
  ["src/report.test.browser.ts", []],
  ["src/report.spec.node.mjs", []],
  ["src/__tests__/helper.ts", []],
  ["src/latest.browser.ts", [refusal(chat, "src/latest.browser.ts")]],
  ["src/test/helper.ts", [refusal(chat, "src/test/helper.ts")]],
])("both checks agree whether %s is a test file", (path, expected) => {
  const files = { ...fixture("export {};"), [path]: request };
  expect(gate(files)).toEqual(expected);
  expect(listed(files)).toEqual(expected);
});

it("limits both refusals to connectors", async () => {
  const files = { "run.ts": dispatch + request };
  expect(await scan(files)).toHaveLength(2);
  expect(await scan(files, { name: "@example-org/report-agent", cinatra: { kind: "agent" } })).toEqual([]);
});

it("fails closed when a file spelling a chat route cannot be parsed", async () => {
  await expect(scan({ "broken.ts": 'fetch("/api/chat";' })).rejects.toThrow(ScannerError);
});
