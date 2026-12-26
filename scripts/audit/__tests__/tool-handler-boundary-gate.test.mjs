// Tests for the check that every tool call during an agent run passes core's
// MCP server boundary (cinatra#6474). Every fixture case reads a made-up tree:
// a made-up package registers made-up tool handlers on the MCP server, and
// made-up source files in the folders the check reads call them. One test runs
// the check over the real tree (the test of record: this file runs in the root
// suite).
// red-first-expect: tool-handler-boundary-gate

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { RECORDED_REL, REPO_ROOT, SCAN_DIRS, findHandlers, recordedGrowth, runCheck } from "../tool-handler-boundary-gate.mjs";
import { PULL_REQUEST_RUN, envWithoutBase, makeFloorRepo } from "./floor-base-fixture.mjs";

const roots = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});

function writeFile(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value, null, 2) + "\n");
}

const HANDLERS = "packages/example/src/mcp/handlers.ts";
const FACTORY = `${HANDLERS}#createExampleHandlers`;
const EMPTY = { note: "fixture", calls: [] };

/** A made-up package whose tool handlers core registers on its MCP server, as core's own packages do. */
const PACKAGE = {
  "packages/example/package.json": {
    name: "@cinatra-ai/example",
    exports: { ".": "./src/index.ts", "./mcp-handlers": "./src/mcp/handlers.ts" },
  },
  [HANDLERS]: `
export function createExampleHandlers() {
  return {
    example_send: async (request: unknown) => ({ sent: true, request }),
    example_list: async () => ({ items: [] }),
  };
}
export const handlers = createExampleHandlers();
export async function exampleNotifyHandler(input: unknown) {
  return { notified: true, input };
}
`,
  "packages/example/src/mcp/registry.ts": `
import { createExampleHandlers, exampleNotifyHandler } from "./handlers";
type Server = { registerTool(name: string, config: unknown, handler: unknown): void };
export function registerExamplePrimitives(server: Server) {
  const handlers = createExampleHandlers();
  for (const [name, handler] of Object.entries(handlers)) {
    server.registerTool(name, { title: name }, async (input: unknown) => {
      const result = await handler({ primitiveName: name, input });
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    });
  }
  server.registerTool("example_notify", { title: "example_notify" }, exampleNotifyHandler);
}
`,
  "packages/example/src/index.ts": 'export { createExampleHandlers as createExampleToolHandlers } from "./mcp/handlers";\n',
  // A core module that builds one map of every handler, as src/lib/primitive-handlers.ts does.
  "src/lib/all-handlers.ts": `
import { createExampleHandlers } from "@cinatra-ai/example/mcp-handlers";
export async function collectAll() {
  return { ...createExampleHandlers(), extra: async () => null };
}
`,
  // Core's road through the MCP server for an in-process caller.
  "src/lib/extension-self-mcp.ts": `
export async function callHostPrimitive(primitiveName: string, input: unknown): Promise<unknown> {
  return { primitiveName, input };
}
`,
  "packages/mcp-client/src/index.ts": `
export function createInProcessPrimitiveTransport(handlers: Record<string, unknown>) { return { handlers }; }
`,
  "packages/mcp-client/package.json": { name: "@cinatra-ai/mcp-client", exports: { ".": "./src/index.ts" } },
};

/** Each folder the check reads holds one file that calls no tool handler. */
const PLAIN = Object.fromEntries(SCAN_DIRS.map((d) => [`${d}/plain.ts`, "export const plain = (x: number): number => x + 1;\n"]));

function treeFiles({ files = {}, recorded = EMPTY, pkg = PACKAGE } = {}) {
  return { ...pkg, ...PLAIN, ...files, [RECORDED_REL]: recorded };
}

function makeRoot(opts) {
  const at = mkdtempSync(join(tmpdir(), "tool-handler-boundary-"));
  roots.push(at);
  for (const [rel, value] of Object.entries(treeFiles(opts))) writeFile(join(at, rel), value);
  return at;
}

const check = (opts) => runCheck({ repoRoot: makeRoot(opts), env: envWithoutBase() });
const text = (r) => r.lines.join("\n");

const DIRECT = `import { createExampleHandlers } from "@cinatra-ai/example/mcp-handlers";

export async function send(input: unknown) {
  return createExampleHandlers().example_send({ primitiveName: "example_send", input });
}
`;
const THROUGH_SERVER = `import { callHostPrimitive } from "@/lib/extension-self-mcp";

export async function send(input: unknown) {
  return callHostPrimitive("example_send", input);
}
`;

describe("the tool handlers the check takes from core's registrations", () => {
  it("finds the factory a registration file imports, a handler registered by its name, and the maps derived from them", () => {
    const { known, registrations } = findHandlers(makeRoot());
    expect(registrations).toEqual(["packages/example/src/mcp/registry.ts"]);
    expect(known.get(FACTORY)?.kind).toBe("factory");
    expect(known.get(`${HANDLERS}#exampleNotifyHandler`)?.kind).toBe("fn");
    expect(known.get(`${HANDLERS}#handlers`)?.kind).toBe("map");
    expect(known.get("src/lib/all-handlers.ts#collectAll")?.kind).toBe("factory");
    // A function the registration's handler only calls is a service, not a handler: none here, so nothing else.
    expect([...known.keys()].sort()).toEqual([FACTORY, `${HANDLERS}#exampleNotifyHandler`, `${HANDLERS}#handlers`, "src/lib/all-handlers.ts#collectAll"].sort());
  });
});

describe("the check over a tree", () => {
  it("a made-up source file that calls a tool handler directly fails, and the message says what to do", () => {
    // red-first-expect: tool-handler-boundary-gate
    const r = check({ files: { "packages/agents/src/made-up-direct.ts": DIRECT } });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain(`+ packages/agents/src/made-up-direct.ts:4 :: ${FACTORY} :: calls`);
    expect(text(r)).toContain("imports a tool handler and calls it");
    expect(text(r)).toContain("Call the tool through core's MCP server");
  });

  it("a made-up source file that calls a tool through core's MCP server passes", () => {
    const r = check({ files: { "src/lib/authz/made-up-through-server.ts": THROUGH_SERVER } });
    expect(r.ok, text(r)).toBe(true);
    expect(r.counts.items).toBe(0);
  });

  it("reading only the tool names of a handler map passes", () => {
    const names = `import { collectAll } from "@/lib/all-handlers";
export async function toolNames() {
  const all = await collectAll();
  return Object.keys(all);
}
`;
    const r = check({ files: { "packages/agents/src/made-up-names.ts": names } });
    expect(r.ok, text(r)).toBe(true);
  });

  it("finds every ordinary form of a direct call, in each folder the check reads", () => {
    // red-first-expect: tool-handler-boundary-gate
    const forms = {
      // a member read into a variable, then called
      "packages/agents/src/a.ts": `import { createExampleHandlers } from "@cinatra-ai/example/mcp-handlers";
export async function a(input: unknown) {
  const tools = createExampleHandlers() as Record<string, (r: unknown) => Promise<unknown>>;
  const send = tools["example_send"];
  return send({ input });
}
`,
      // the value of a loop over the map's entries
      "packages/mcp-server/src/b.ts": `import { createExampleHandlers } from "../../example/src/mcp/handlers";
export async function b() {
  for (const [, handler] of Object.entries(createExampleHandlers())) await handler({});
}
`,
      // a namespace import and the module's own map
      "src/lib/authz/c.ts": `import * as example from "@cinatra-ai/example/mcp-handlers";
export async function c() {
  return example.handlers.example_list({});
}
`,
      // a renamed re-export of the package's main entry, handed to an in-process transport
      "packages/agents/src/d.ts": `import { createInProcessPrimitiveTransport } from "@cinatra-ai/mcp-client";
import { createExampleToolHandlers } from "@cinatra-ai/example";
export const transport = createInProcessPrimitiveTransport(createExampleToolHandlers());
`,
      // a derived map factory, through await and a same-file variable
      "packages/agents/src/e.ts": `import { collectAll } from "@/lib/all-handlers";
export async function e(tool: string, input: unknown) {
  const handlers = await collectAll();
  return handlers[tool](input);
}
`,
      // a handler registered by its name
      "packages/agents/src/f.ts": `import { exampleNotifyHandler } from "@cinatra-ai/example/mcp-handlers";
export const f = () => exampleNotifyHandler({});
`,
    };
    const r = check({ files: forms });
    expect(r.ok).toBe(false);
    const t = text(r);
    expect(t).toContain(`+ packages/agents/src/a.ts:5 :: ${FACTORY} :: calls`);
    expect(t).toContain(`+ packages/mcp-server/src/b.ts:3 :: ${FACTORY} :: calls`);
    expect(t).toContain(`+ src/lib/authz/c.ts:3 :: ${HANDLERS}#handlers :: calls`);
    expect(t).toContain(`+ packages/agents/src/d.ts:3 :: ${FACTORY} :: hands`);
    expect(t).toContain("+ packages/agents/src/e.ts:4 :: src/lib/all-handlers.ts#collectAll :: calls");
    expect(t).toContain(`+ packages/agents/src/f.ts:2 :: ${HANDLERS}#exampleNotifyHandler :: calls`);
    expect(r.counts.items).toBe(6);
  });

  it("a registration file in a folder the check reads is the boundary itself; a file outside those folders is not read", () => {
    const registry = PACKAGE["packages/example/src/mcp/registry.ts"].replace('from "./handlers"', 'from "@cinatra-ai/example/mcp-handlers"');
    const r = check({ files: { "packages/agents/src/mcp/registry.ts": registry, "src/lib/elsewhere.ts": DIRECT } });
    expect(r.ok, text(r)).toBe(true);
  });

  it("a recorded known case passes, also when its line moved; a listed case that is gone fails until its entry is removed", () => {
    // red-first-expect: tool-handler-boundary-gate
    const entry = { file: "packages/agents/src/made-up-direct.ts", line: 4, handler: FACTORY, use: "calls" };
    const known = check({ files: { "packages/agents/src/made-up-direct.ts": DIRECT }, recorded: { ...EMPTY, calls: [entry] } });
    expect(known.ok, text(known)).toBe(true);
    const moved = check({ files: { "packages/agents/src/made-up-direct.ts": `// a line above\n${DIRECT}` }, recorded: { ...EMPTY, calls: [entry] } });
    expect(moved.ok, text(moved)).toBe(true);
    const twice = check({ files: { "packages/agents/src/made-up-direct.ts": `${DIRECT}export const again = () => createExampleHandlers().example_list({});\n` }, recorded: { ...EMPTY, calls: [entry] } });
    expect(twice.ok).toBe(false);
    expect(text(twice)).toContain(`+ packages/agents/src/made-up-direct.ts:6 :: ${FACTORY} :: calls`);
    const gone = check({ recorded: { ...EMPTY, calls: [entry] } });
    expect(gone.ok).toBe(false);
    expect(text(gone)).toContain(`- packages/agents/src/made-up-direct.ts :: ${FACTORY} :: calls (recorded at line 4)`);
  });

  it("an entry without its line, or with another use, makes the list not well formed", () => {
    const r = check({ recorded: { ...EMPTY, calls: [{ file: "x.ts", handler: FACTORY, use: "reads" }] } });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain('calls[0] use "reads" is not "calls" or "hands"');
    expect(text(r)).toContain("calls[0] needs its line");
  });

  it("a tree where no file registers a tool is a scanner error, never a pass", () => {
    const pkg = { ...PACKAGE, "packages/example/src/mcp/registry.ts": "export const none = 1;\n" };
    const r = check({ pkg });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("scanner error (never a pass)");
  });

  it("against the base branch a new entry fails, a removed one passes", () => {
    // red-first-expect: tool-handler-boundary-gate
    const entry = { file: "packages/agents/src/made-up-direct.ts", line: 4, handler: FACTORY, use: "calls" };
    const run = (base, head, headFiles) => {
      const f = makeFloorRepo({
        base: { ...treeFiles({ recorded: base, files: { "packages/agents/src/made-up-direct.ts": DIRECT } }), "scripts/audit/tool-handler-boundary-gate.mjs": "// the check\n" },
        head: treeFiles({ recorded: head, files: headFiles }),
      });
      roots.push(f.root);
      return runCheck({ repoRoot: f.root, env: { ...envWithoutBase(), ...PULL_REQUEST_RUN } });
    };
    const grown = run(EMPTY, { ...EMPTY, calls: [entry] }, { "packages/agents/src/made-up-direct.ts": DIRECT });
    expect(grown.ok).toBe(false);
    expect(text(grown)).toContain(`calls packages/agents/src/made-up-direct.ts :: ${FACTORY} :: calls (new)`);
    const same = run({ ...EMPTY, calls: [entry] }, { ...EMPTY, calls: [entry] }, { "packages/agents/src/made-up-direct.ts": DIRECT });
    expect(same.ok, text(same)).toBe(true);
    const removed = run({ ...EMPTY, calls: [entry] }, EMPTY, { "packages/agents/src/made-up-direct.ts": THROUGH_SERVER });
    expect(removed.ok, text(removed)).toBe(true);
  }, 60_000);

  it("a moved line is no growth against the base", () => {
    const entry = { file: "packages/agents/src/x.ts", line: 4, handler: FACTORY, use: "calls" };
    expect(recordedGrowth({ ...EMPTY, calls: [entry] }, { ...EMPTY, calls: [{ ...entry, line: 9 }] })).toEqual([]);
    expect(recordedGrowth({ ...EMPTY, calls: [entry] }, { ...EMPTY, calls: [entry, { ...entry, line: 9 }] })).toEqual([`calls packages/agents/src/x.ts :: ${FACTORY} :: calls (new)`]);
  });
});

describe("the forms a review named (typed registration, aliases, destructuring, test-only files)", () => {
  it("a registration in the typed form `server.registerTool<Input>(...)` is read: its factory's direct call fails", () => {
    // red-first-expect: tool-handler-boundary-gate
    const typed = {
      "packages/typed/package.json": { name: "@cinatra-ai/typed", exports: { ".": "./src/handlers.ts" } },
      "packages/typed/src/handlers.ts": `
export function createTypedHandlers() {
  return { typed_send: async (request: { id: string }) => ({ sent: true, request }) };
}
`,
      "packages/typed/src/registry.ts": `
import { createTypedHandlers } from "./handlers";
type Server = { registerTool<I>(name: string, config: unknown, handler: (input: I) => unknown): void };
export function registerTypedPrimitives(server: Server) {
  for (const [name, handler] of Object.entries(createTypedHandlers())) {
    server.registerTool<{ id: string }>(name, { title: name }, async (input) => handler(input));
  }
}
`,
      "packages/agents/src/made-up-typed.ts": `import { createTypedHandlers } from "@cinatra-ai/typed";
export const typed = () => createTypedHandlers().typed_send({ id: "1" });
`,
    };
    const r = check({ files: typed });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("+ packages/agents/src/made-up-typed.ts:2 :: packages/typed/src/handlers.ts#createTypedHandlers :: calls");
  });

  it("an export pattern whose target has two `*` is resolved with every `*` replaced (Node package exports)", () => {
    // red-first-expect: tool-handler-boundary-gate
    const multi = {
      "packages/multi/package.json": { name: "@cinatra-ai/multi", exports: { "./feature/*": "./src/*/handlers/*.ts" } },
      "packages/multi/src/billing/handlers/billing.ts": `
export function createBillingHandlers() {
  return { billing_send: async (request: unknown) => ({ sent: true, request }) };
}
`,
      "packages/multi/src/billing/registry.ts": `
import { createBillingHandlers } from "./handlers/billing";
type Server = { registerTool(name: string, config: unknown, handler: unknown): void };
export function registerBillingPrimitives(server: Server) {
  for (const [name, handler] of Object.entries(createBillingHandlers())) {
    server.registerTool(name, { title: name }, async (input: unknown) => handler(input));
  }
}
`,
      "packages/agents/src/made-up-multi.ts": `import { createBillingHandlers } from "@cinatra-ai/multi/feature/billing";
export const send = () => createBillingHandlers().billing_send({ id: "1" });
`,
    };
    const r = check({ files: multi });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("+ packages/agents/src/made-up-multi.ts:2 :: packages/multi/src/billing/handlers/billing.ts#createBillingHandlers :: calls");
  });

  it("a same-file alias of a factory is followed (`const make = createExampleHandlers; make().tool(...)`)", () => {
    // red-first-expect: tool-handler-boundary-gate
    const alias = `import { createExampleHandlers } from "@cinatra-ai/example/mcp-handlers";
const make = createExampleHandlers;
export async function g(input: unknown) {
  const build = make;
  return build().example_send({ input });
}
export const transport = (t: (h: unknown) => unknown) => t(make());
`;
    const r = check({ files: { "packages/mcp-server/src/made-up-alias.ts": alias } });
    expect(r.ok).toBe(false);
    const t = text(r);
    // A top-level alias is a derived factory of its own name (as a top-level map is), taken from the original.
    const ALIAS = "packages/mcp-server/src/made-up-alias.ts#make";
    expect(t).toContain(`+ packages/mcp-server/src/made-up-alias.ts:5 :: ${ALIAS} :: calls`);
    expect(t).toContain(`+ packages/mcp-server/src/made-up-alias.ts:7 :: ${ALIAS} :: hands`);
    expect(r.counts.items).toBe(2);
  });

  it("a name destructured from a handler map is followed (a member, a renamed member, the rest)", () => {
    // red-first-expect: tool-handler-boundary-gate
    const destructured = `import { createExampleHandlers } from "@cinatra-ai/example/mcp-handlers";
export async function h(input: unknown) {
  const { example_send } = createExampleHandlers();
  return example_send({ input });
}
export async function i() {
  const { example_list: list, ...rest } = createExampleHandlers();
  await list({});
  return rest.example_send({});
}
`;
    const r = check({ files: { "src/lib/authz/made-up-destructured.ts": destructured } });
    expect(r.ok).toBe(false);
    const t = text(r);
    expect(t).toContain(`+ src/lib/authz/made-up-destructured.ts:4 :: ${FACTORY} :: calls`);
    expect(t).toContain(`+ src/lib/authz/made-up-destructured.ts:8 :: ${FACTORY} :: calls`);
    expect(t).toContain(`+ src/lib/authz/made-up-destructured.ts:9 :: ${FACTORY} :: calls`);
    expect(r.counts.items).toBe(3);
  });

  it("a destructured value that is not a member of a handler map is no item", () => {
    const plain = `import { createExampleHandlers } from "@cinatra-ai/example/mcp-handlers";
export async function j() {
  const { length } = Object.keys(createExampleHandlers());
  const { sent } = (await createExampleHandlers().example_list({})) as { sent?: () => void };
  return [length, sent];
}
`;
    const r = check({ files: { "packages/agents/src/made-up-plain-destructure.ts": plain } });
    expect(r.ok).toBe(false);
    // only the one direct call of example_list; neither destructured name is an item
    expect(r.counts.items).toBe(1);
    expect(text(r)).toContain(`+ packages/agents/src/made-up-plain-destructure.ts:4 :: ${FACTORY} :: calls`);
  });

  it("test-only files are not read: fixture, test and mock folders, and *.test.* / *.spec.* files", () => {
    // red-first-expect: tool-handler-boundary-gate
    const r = check({
      files: {
        "packages/agents/src/fixtures/made-up.ts": DIRECT,
        "packages/agents/src/fixture/made-up.ts": DIRECT,
        "packages/mcp-server/src/tests/made-up.ts": DIRECT,
        "packages/mcp-server/src/test/made-up.ts": DIRECT,
        "src/lib/authz/mocks/made-up.ts": DIRECT,
        "src/lib/authz/mock/made-up.ts": DIRECT,
        "src/lib/authz/__stubs__/made-up.ts": DIRECT,
        "packages/agents/src/made-up.spec.ts": DIRECT,
        "packages/agents/src/made-up.test.mts": DIRECT,
      },
    });
    expect(r.ok, text(r)).toBe(true);
    expect(r.counts.items).toBe(0);
  });
});

describe("the real tree", () => {
  it("the check passes over core's folders that run an agent's tool calls (the test of record)", () => {
    const r = runCheck({ repoRoot: REPO_ROOT, env: process.env });
    expect(r.ok, text(r)).toBe(true);
    expect(r.counts.registrations).toBeGreaterThan(0);
    expect(r.counts.handlers).toBeGreaterThan(0);
    expect(r.counts.filesRead).toBeGreaterThan(0);
  }, 120_000);
});
