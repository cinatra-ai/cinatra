// Tests for the check that a call in core reaches an outward tool only through
// the one decision road (cinatra#6424, first stage). Every fixture case reads a
// made-up core tree: made-up anchor files in the places the check reads them,
// made-up tools (`example_*`) and made-up dialogs, routes and actions. One test
// runs the check over the real tree (the test of record: this file runs in the
// root suite).
// red-first-expect: [outward-call-decision-road]

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ANCHORS, GATE_REL, RECORDED_REL, REPO_ROOT, recordedGrowth, runCheck } from "../outward-call-decision-road-gate.mjs";
import { PULL_REQUEST_RUN, envWithoutBase, makeFloorRepo } from "./floor-base-fixture.mjs";

const roots = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});

function writeFile(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value, null, 2) + "\n");
}
const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

// ---------------------------------------------------------------------------
// The made-up core: each anchor in the place the check reads it.

const REGISTRATIONS = `
export const EXAMPLE_TOOL_META: Record<string, { description: string; outward?: object }> = {
  "example_post_publish": { outward: {}, description: "example" },
  "example_mail_send": { outward: {}, description: "example" },
  "example_search": { description: "example" },
};
`;
const BOUNDARY = `
export async function enforceMcpBoundary(req: { primitiveName: string }): Promise<{ allowed: boolean }> {
  const host = await import("@/lib/extension-host-context");
  await host.consumeOutwardRunAction(req);
  return { allowed: true };
}
`;
const HOST_CONTEXT = `
export async function consumeOutwardRunAction(checked: unknown): Promise<unknown> { return checked; }
export async function consumePassthroughOutwardCall(toolName: string, args: unknown): Promise<unknown> {
  return consumeOutwardRunAction({ toolName, args });
}
`;
const REGISTRY = `
import { createExampleHandlers } from "@example-org/example/mcp-handlers";
import { createOtherHandlers } from "@example-org/other/mcp-handlers";
export async function collectAllPrimitiveHandlers() {
  return {
    ...createExampleHandlers(),
    "example_search": async (request: unknown) => createOtherHandlers().example_search(request),
  };
}
`;
const HOST_CAPTURE = `
export async function buildHostSelfPrimitiveHandlers(): Promise<Map<string, { handler: (i: unknown) => unknown }>> { return new Map(); }
`;
const TRANSPORT = `
export function createInProcessPrimitiveTransport(handlers: Record<string, unknown>) {
  return { invoke: async (request: unknown) => ({ ok: true, output: { handlers, request } }) };
}
export async function invokePrimitive(transport: { invoke: (r: unknown) => Promise<unknown> }, request: unknown) {
  return transport.invoke(request);
}
`;
const EXTENSION_DISPATCH = `
export async function dispatchAuthorizedExtensionPrimitive(target: unknown, input: unknown): Promise<unknown> { return { target, input }; }
`;
// The host's own road through the boundary, in the form of callHostPrimitive.
const SELF_MCP = `
import { buildHostSelfPrimitiveHandlers } from "@/lib/mcp-server";
async function getHandlers() {
  return buildHostSelfPrimitiveHandlers();
}
export async function callHostPrimitive(primitiveName: string, input: unknown): Promise<unknown> {
  const handlers = await getHandlers();
  const captured = handlers.get(primitiveName);
  if (!captured) throw new Error("no such tool");
  const { enforceMcpBoundary } = await import("@/lib/authz/mcp-boundary");
  const decision = await enforceMcpBoundary({ primitiveName });
  if (!decision.allowed) throw new Error("refused");
  return captured.handler(input);
}
`;

const EMPTY = { note: "fixture", reaches: [] };

function coreFiles(extra = {}, recorded = EMPTY) {
  return {
    "packages/example/src/mcp/schemas.ts": REGISTRATIONS,
    [ANCHORS.boundary]: BOUNDARY,
    [ANCHORS.hostContext]: HOST_CONTEXT,
    [ANCHORS.registry]: REGISTRY,
    [ANCHORS.hostCapture]: HOST_CAPTURE,
    [ANCHORS.transport]: TRANSPORT,
    [ANCHORS.extensionDispatch]: EXTENSION_DISPATCH,
    "src/lib/extension-self-mcp.ts": SELF_MCP,
    [RECORDED_REL]: recorded,
    ...extra,
  };
}

function makeRoot(files) {
  const at = mkdtempSync(join(tmpdir(), "outward-call-decision-road-"));
  roots.push(at);
  for (const [rel, value] of Object.entries(files)) if (value !== undefined) writeFile(join(at, rel), value);
  git(at, "init", "-q");
  git(at, "add", "-A");
  return at;
}

const check = (extra, recorded) => runCheck({ repoRoot: makeRoot(coreFiles(extra, recorded)), env: envWithoutBase() });
const text = (r) => r.lines.join("\n");
const added = (r) => r.lines.filter((l) => l.startsWith("  + ")).map((l) => l.slice(4).replace(/ \(line \d+\)$/, ""));

// A made-up dialog: a client component whose button calls the server action beside it.
const DIALOG = `"use client";
import { publishNow } from "./actions";
export function PublishDialog({ text }: { text: string }) {
  return <button onClick={() => publishNow(text)}>Publish</button>;
}
`;
const action = (body, head = "") => `"use server";
import { collectAllPrimitiveHandlers } from "@/lib/primitive-handlers";
import { createExampleHandlers } from "@example-org/example/mcp-handlers";
import { createInProcessPrimitiveTransport, invokePrimitive } from "@cinatra-ai/mcp-client";
import { buildHostSelfPrimitiveHandlers } from "@/lib/mcp-server";
import { dispatchAuthorizedExtensionPrimitive } from "@/lib/extension-authorized-dispatch";
import { callHostPrimitive } from "@/lib/extension-self-mcp";
import { consumePassthroughOutwardCall } from "@/lib/extension-host-context";
import { enforceMcpBoundary } from "@/lib/authz/mcp-boundary";
${head}
export async function publishNow(text: string): Promise<unknown> {
${body}
}
`;
const dialogWith = (body, head, dir = "src/app/example") => ({ [`${dir}/publish-dialog.tsx`]: DIALOG, [`${dir}/actions.ts`]: action(body, head) });

describe("a second dialog that calls an outward tool directly fails", () => {
  it("through the registry, by a string key", () => {
    const r = check(dialogWith(`  const handlers = await collectAllPrimitiveHandlers();
  return handlers["example_post_publish"]({ input: { text } });`));
    expect(r.ok).toBe(false);
    expect(added(r)).toEqual(["src/app/example/actions.ts publishNow [handler map] example_post_publish"]);
    expect(text(r)).toContain("without the one decision road");
  }, 120_000);

  it("whatever the dialog, its component, its action or its file is called", () => {
    const body = `  const handlers = await collectAllPrimitiveHandlers();
  return handlers.example_mail_send({ input: { text } });`;
    const r = check({
      "src/app/settings/zz/thing.tsx": DIALOG.replace("PublishDialog", "Thing"),
      "src/app/settings/zz/actions.ts": action(body).replace("publishNow", "saveThing"),
      "src/components/whatever/panel-helpers.ts": action(body).replace("publishNow", "doIt"),
    });
    expect(added(r).sort()).toEqual([
      "src/app/settings/zz/actions.ts saveThing [handler map] example_mail_send",
      "src/components/whatever/panel-helpers.ts doIt [handler map] example_mail_send",
    ]);
  }, 120_000);

  it("through a handler factory the registry composes, also destructured and through a constant", () => {
    const r = check({
      ...dialogWith(`  return createExampleHandlers().example_post_publish({ input: { text } });`),
      "src/lib/send-a.ts": action(`  const { example_mail_send: send } = createExampleHandlers();
  return send({ input: { text } });`),
      "src/lib/send-b.ts": action(`  const handlers = createExampleHandlers();
  return handlers[TOOL]({ input: { text } });`, `const TOOL = "example_mail_send";`),
    });
    expect(added(r).sort()).toEqual([
      "src/app/example/actions.ts publishNow [handler map] example_post_publish",
      "src/lib/send-a.ts publishNow [handler map] example_mail_send",
      "src/lib/send-b.ts publishNow [handler map] example_mail_send",
    ]);
  }, 120_000);

  it("through the in-process transport, the host capture's map and a same-file helper", () => {
    const r = check({
      "src/lib/send-c.ts": action(`  return invokePrimitive(createInProcessPrimitiveTransport(createExampleHandlers()), { primitiveName: "example_mail_send", input: { text } });`),
      "src/lib/send-d.ts": action(`  const entry = (await buildHostSelfPrimitiveHandlers()).get("example_post_publish");
  return entry!.handler({ text });`),
      "src/lib/send-e.ts": action(`  return call("example_post_publish", { text });`,
        `async function call(name: string, input: unknown) {
  const handlers = await collectAllPrimitiveHandlers();
  return handlers[name]({ input });
}`),
    });
    expect(added(r).sort()).toEqual([
      "src/lib/send-c.ts publishNow [in-process transport] example_mail_send",
      "src/lib/send-d.ts publishNow [handler map] example_post_publish",
      "src/lib/send-e.ts call [handler map] example_post_publish",
    ]);
  }, 120_000);

  it("a name the check cannot fix, and an extension's tool, are read as reaching an outward tool", () => {
    const r = check({
      "src/lib/send-f.ts": action(`  const handlers = await collectAllPrimitiveHandlers();
  return handlers[text]({ input: {} });`),
      "src/lib/send-g.ts": action(`  return dispatchAuthorizedExtensionPrimitive({ name: text }, {});`),
    });
    expect(added(r).sort()).toEqual([
      "src/lib/send-f.ts publishNow [handler map] (any)",
      "src/lib/send-g.ts publishNow [extension dispatch] (any)",
    ]);
  }, 120_000);
});

describe("a factory's result held in a variable, and a helper in an export list", () => {
  it("a factory whose result a variable holds before the transport takes it is a map source", () => {
    const r = check({
      "src/lib/transport-held.ts": `import { createInProcessPrimitiveTransport } from "@cinatra-ai/mcp-client";
import { createLocalHandlers } from "@example-org/local/mcp-handlers";
export function localTransport() {
  const handlers = createLocalHandlers();
  return createInProcessPrimitiveTransport(handlers);
}
`,
      "src/lib/send-j.ts": action(`  return createLocalHandlers().example_post_publish({ input: { text } });`,
        `import { createLocalHandlers } from "@example-org/local/mcp-handlers";`),
    });
    expect(added(r), text(r)).toEqual(["src/lib/send-j.ts publishNow [handler map] example_post_publish"]);
  }, 120_000);

  it("a factory whose result a variable holds before the registry spreads it is a map source", () => {
    const r = check({
      [ANCHORS.registry]: `
import { createHeldHandlers } from "@example-org/held/mcp-handlers";
export async function collectAllPrimitiveHandlers() {
  const held = createHeldHandlers();
  return { ...held };
}
`,
      "src/lib/send-k.ts": action(`  const { example_mail_send } = createHeldHandlers();
  return example_mail_send({ input: { text } });`, `import { createHeldHandlers } from "@example-org/held/mcp-handlers";`),
    });
    expect(added(r), text(r)).toEqual(["src/lib/send-k.ts publishNow [handler map] example_mail_send"]);
  }, 120_000);

  it("a helper exported through an export list can be called with any name, so its call reaches any tool", () => {
    const helper = `async function call(name: string, input: unknown) {
  const handlers = await collectAllPrimitiveHandlers();
  return handlers[name]({ input });
}`;
    const r = check({
      "src/lib/send-l.ts": action(`  return call("example_search", { text });`, `${helper}\nexport { call };`),
      "src/lib/send-m.ts": action(`  return run("example_search", { text });`, `${helper.replace("function call", "function run")}\nexport default run;`),
      "src/lib/read-c.ts": action(`  return call("example_search", { text });`, helper),
    });
    expect(added(r).sort(), text(r)).toEqual([
      "src/lib/send-l.ts call [handler map] (any)",
      "src/lib/send-m.ts run [handler map] (any)",
    ]);
  }, 120_000);
});

describe("the publish card's own road passes", () => {
  it("the passthrough's form: the person's decision is used up in the same function before the handler runs", () => {
    const r = check({
      "src/app/api/example/route.ts": action(`  const tool = text;
  await consumePassthroughOutwardCall(tool, {});
  const handlers = await collectAllPrimitiveHandlers();
  const handler = handlers[tool];
  const run = () => handler({ input: {} });
  return run();`),
    });
    expect(r.ok, text(r)).toBe(true);
    expect(r.counts.reaches).toBe(2); // the made-up route, and the host road of extension-self-mcp.ts
    expect(r.counts.failing).toBe(0);
  }, 120_000);

  it("the boundary's road: callHostPrimitive, or enforceMcpBoundary in the same function", () => {
    const r = check({
      "src/lib/send-h.ts": action(`  return callHostPrimitive("example_post_publish", { text });`),
      "src/lib/send-i.ts": action(`  const decision = await enforceMcpBoundary({ primitiveName: "example_mail_send" });
  if (!decision.allowed) throw new Error("refused");
  return (await collectAllPrimitiveHandlers()).example_mail_send({ input: { text } });`),
    });
    expect(r.ok, text(r)).toBe(true);
  }, 120_000);

  it("a tool that is not outward, a read of the map without a call, and a helper whose names are all not outward pass", () => {
    const r = check({
      "src/lib/read-a.ts": action(`  const handlers = await collectAllPrimitiveHandlers();
  const names = Object.keys(handlers);
  await handlers.example_search({ input: { text } });
  return names;`),
      "src/lib/read-b.ts": action(`  for (const [name, input] of [["example_search", { text }], ["example_list", {}]] as const) await call(name, input);
  return null;`, `async function call(name: string, input: unknown) {
  const handlers = createExampleHandlers();
  return handlers[name]({ input });
}`),
    });
    expect(r.ok, text(r)).toBe(true);
  }, 120_000);

  it("a tool the caller names as a connector's outward tool is read as one", () => {
    const files = coreFiles({ "src/lib/send-c.ts": action(`  return createExampleHandlers().example_connector_send({ input: { text } });`) });
    const alone = runCheck({ repoRoot: makeRoot(files), env: envWithoutBase() });
    expect(alone.ok, text(alone)).toBe(true);
    const named = runCheck({ repoRoot: makeRoot(files), env: envWithoutBase(), connectorTools: ["example_connector_send"] });
    expect(named.ok).toBe(false);
    expect(text(named)).toContain("[handler map] example_connector_send");
  }, 120_000);

  it("tests are not read", () => {
    const r = check({ "src/app/example/__tests__/actions.test.ts": action(`  return createExampleHandlers().example_post_publish({});`) });
    expect(r.ok, text(r)).toBe(true);
  }, 120_000);
});

describe("the anchors fail closed", () => {
  it("a core that states no outward tool is a scanner error, never a pass", () => {
    const none = check({ "packages/example/src/mcp/schemas.ts": "export const EXAMPLE_TOOL_META = {};\n" });
    expect(none.ok).toBe(false);
    expect(text(none)).toContain("scanner error (never a pass): no registration of core states that its tool acts outward");
  }, 120_000);

  it("a decision road that no longer uses the decision up, or a road that moved, is a scanner error, never a pass", () => {
    const noUse = check({ [ANCHORS.boundary]: BOUNDARY.replace("await host.consumeOutwardRunAction(req);", "") });
    expect(noUse.ok).toBe(false);
    expect(text(noUse)).toContain("`enforceMcpBoundary` no longer calls `consumeOutwardRunAction`");
    const moved = check({ [ANCHORS.registry]: "export const nothing = 1;\n" });
    expect(moved.ok).toBe(false);
    expect(text(moved)).toContain("scanner error (never a pass)");
  }, 120_000);
});

describe("the list", () => {
  const REACH = { file: "src/app/example/actions.ts", unit: "publishNow", road: "handler map", tool: "example_post_publish", issue: "cinatra#1" };
  const BODY = `  const handlers = await collectAllPrimitiveHandlers();
  return handlers["example_post_publish"]({ input: { text } });`;

  it("a recorded known case passes; a listed case that is gone fails until its entry is removed (the list only shrinks)", () => {
    const known = check(dialogWith(BODY), { ...EMPTY, reaches: [REACH] });
    expect(known.ok, text(known)).toBe(true);
    const gone = check({}, { ...EMPTY, reaches: [REACH] });
    expect(gone.ok).toBe(false);
    expect(text(gone)).toContain("- src/app/example/actions.ts publishNow [handler map] example_post_publish");
  }, 120_000);

  it("each call site counts: a further unguarded call in a listed function fails, and a count only shrinks", () => {
    const TWICE = `  const handlers = await collectAllPrimitiveHandlers();
  await handlers["example_post_publish"]({ input: { text } });
  return handlers.example_post_publish({ input: { text } });`;
    const grown = check(dialogWith(TWICE), { ...EMPTY, reaches: [REACH] });
    expect(grown.ok, text(grown)).toBe(false);
    expect(text(grown)).toContain("more calls that reach the outward tool without the one decision road than its entry records");
    expect(text(grown)).toContain("src/app/example/actions.ts publishNow [handler map] example_post_publish: 2 calls, recorded 1");
    const counted = check(dialogWith(TWICE), { ...EMPTY, reaches: [{ ...REACH, count: 2 }] });
    expect(counted.ok, text(counted)).toBe(true);
    const shrunk = check(dialogWith(BODY), { ...EMPTY, reaches: [{ ...REACH, count: 2 }] });
    expect(shrunk.ok).toBe(false);
    expect(text(shrunk)).toContain("fewer such calls than its entry records");
    expect(recordedGrowth({ reaches: [REACH] }, { reaches: [{ ...REACH, count: 2 }] })).toEqual([
      "src/app/example/actions.ts publishNow [handler map] example_post_publish (count 1 -> 2)",
    ]);
    const bad = check({}, { ...EMPTY, reaches: [{ ...REACH, count: 0 }] });
    expect(text(bad)).toContain("reaches[0] has a count that is no whole number of 1 or more");
  }, 120_000);

  it("an entry without its issue makes the list not well formed", () => {
    const { issue, ...noIssue } = REACH;
    const r = check({}, { ...EMPTY, reaches: [noIssue] });
    expect(issue).toBe("cinatra#1");
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("reaches[0] names no issue");
  }, 120_000);

  it("against the base branch a new entry fails, a removed one passes", () => {
    const run = (base, head, extra = {}) => {
      const f = makeFloorRepo({ base: { ...coreFiles({}, base), [GATE_REL]: "// the check\n" }, head: coreFiles(extra, head) });
      roots.push(f.root);
      return runCheck({ repoRoot: f.root, env: { ...envWithoutBase(), ...PULL_REQUEST_RUN } });
    };
    const grown = run(EMPTY, { ...EMPTY, reaches: [REACH] }, dialogWith(BODY));
    expect(grown.ok).toBe(false);
    expect(text(grown)).toContain("src/app/example/actions.ts publishNow [handler map] example_post_publish (new)");
    const held = run({ ...EMPTY, reaches: [REACH] }, { ...EMPTY, reaches: [REACH] }, dialogWith(BODY));
    expect(held.ok, text(held)).toBe(true);
    const removed = run({ ...EMPTY, reaches: [REACH] }, EMPTY);
    expect(removed.ok, text(removed)).toBe(true);
    expect(recordedGrowth({ reaches: [REACH] }, { reaches: [] })).toEqual([]);
  }, 120_000);
});

describe("the real tree", () => {
  it("the check passes over core (the test of record)", () => {
    const r = runCheck({ repoRoot: REPO_ROOT, env: process.env });
    expect(r.ok, text(r)).toBe(true);
    expect(r.counts.filesRead).toBeGreaterThan(1000);
    expect(r.counts.outwardTools).toBeGreaterThan(0);
    // The host's own roads through the boundary and the passthrough's form are read and pass.
    const passing = r.reaches.filter((x) => x.passes).map((x) => `${x.file} ${x.unit}`);
    expect(passing).toContain("src/lib/extension-self-mcp.ts callHostPrimitive");
    expect(passing).toContain("src/lib/extension-self-mcp.ts callDeclaredStepPrimitive");
    expect(passing).toContain("src/app/api/agents/passthrough/route.ts handlePassthrough");
  }, 300_000);
});
