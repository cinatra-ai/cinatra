// Tests for the check that core talks to the marketplace only through a recorded list of
// service functions (cinatra#7998). Every reading runs over a made-up tree in a temporary
// directory: a small client package and files of core that use it. One test runs the check over
// the real tree, and one suite runs the base guard in a git fixture. The check is loaded inside
// each test, so this file loads on a tree from before the check.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { PULL_REQUEST_RUN, envWithoutBase, makeFloorRepo } from "./floor-base-fixture.mjs";

// Before the check exists, each test fails because its module is missing:
// red-first-expect: Cannot find module '/scripts/audit/marketplace-service-functions-gate.mjs'
const load = () => import("../marketplace-service-functions-gate.mjs");
const RECORDED = "scripts/audit/marketplace-service-functions-gate.recorded.json";
const GATE = "scripts/audit/marketplace-service-functions-gate.mjs";
const PKG = "packages/marketplace-mcp-client";
const CLIENT = `${PKG}/src/client.ts`;
const HTTP = `${PKG}/src/http-client.ts`;

const cleanups = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()();
});

// ---------------------------------------------------------------------------
// THE MADE-UP TREE

const client = ({ members = "", submitField = "" } = {}) => `
export interface SubmitInput { name: string; version: string; origin?: { commit: string } | null; needs?: string[]${submitField} }
export interface Client {
  submit(input: SubmitInput): Promise<{ id: string }>;
  listOwn(input?: { limit: number }): Promise<{ status: string }[]>;
  approve(input: { id: string }): Promise<void>;
${members}
}
`;
const http = ({ methods = "", submit = "submit_for_review", more = "" } = {}) => `
import type { Client, SubmitInput } from "./client";
export const MARKETPLACE_URL = "https://marketplace.example.invalid";
export function resolveUrl(override?: string): string { return override ?? MARKETPLACE_URL; }
async function callMarketplaceTool<T>(key: string, args: unknown, token?: string): Promise<T> {
  const connection = await connect(resolveUrl(), token);
  return (await connection.callTool({ name: key, arguments: args })) as T;
}
declare function connect(url: string, token?: string): Promise<{ callTool(input: unknown): Promise<unknown> }>;
export async function readCatalog(input: { query?: string }): Promise<unknown> { return (await fetch(resolveUrl() + "?" + input.query)).json(); }
export function createClient(opts: { token?: string } = {}): Client {
  return {
    submit: (input: SubmitInput) => callMarketplaceTool("${submit}", input, opts.token),
    listOwn: (input) => callMarketplaceTool("list_own", input, opts.token),
    approve: async (input) => { await callMarketplaceTool("approve", input, opts.token); },
${methods}
  };
}
${more}
`;

// The same client with the sending function in a file of its own, which exports it.
const SENDING = /async function callMarketplaceTool[^]*?\n}\ndeclare function connect.*\n/;
const SENDER_APART = {
  [`${PKG}/src/send.ts`]: `import { resolveUrl } from "./http-client";\nexport ${SENDING.exec(http())[0]}`,
  [HTTP]: `import { callMarketplaceTool } from "./send";\n${http().replace(SENDING, "")}`,
};

const ACTIONS = "src/app/review/actions.ts";
const BUTTON = "src/app/review/approve-button.tsx";
const PAGE = "src/app/review/page.tsx";
const SHOWN = "src/app/about/page.tsx";

const BASE = {
  "tsconfig.json": {
    compilerOptions: {
      module: "esnext",
      moduleResolution: "bundler",
      jsx: "react-jsx",
      paths: { "@/*": ["./src/*"], "@example/client": [`./${PKG}/src/index.ts`], "@example/client/http-client": [`./${HTTP}`] },
    },
  },
  [`${PKG}/package.json`]: { name: "@example/client", exports: { ".": "./src/index.ts", "./http-client": "./src/http-client.ts" } },
  [`${PKG}/src/index.ts`]: `export * from "./client";\n`,
  [CLIENT]: client(),
  [HTTP]: http(),
  // What has to leave: an action that approves, its button, and the page that shows the button.
  [ACTIONS]: `
"use server";
import { createClient } from "@example/client/http-client";
export async function approveAction(id: string) { await createClient({}).approve({ id }); }
export async function unrelatedAction() { return 1; }
`,
  [BUTTON]: `
"use client";
import { approveAction } from "./actions";
export function ApproveButton({ id }: { id: string }) { return <button onClick={() => approveAction(id)}>Approve</button>; }
export function Hint() { return <p>Hint</p>; }
`,
  [PAGE]: `
import { ApproveButton } from "./approve-button";
export default function Page() { return <ApproveButton id="1" />; }
`,
  // What stays: a file that submits and reads the state, and one that shows the address.
  "src/lib/submit.ts": `
import { createClient, readCatalog } from "@example/client/http-client";
export async function send() { const c = createClient({}); await c.submit({ name: "a", version: "1" }); await readCatalog({}); return c.listOwn({ limit: 1 }); }
`,
  [SHOWN]: `
import { resolveUrl } from "@example/client/http-client";
export default function About() { return <p>{resolveUrl()}</p>; }
`,
};

const TYPED = `import type { Client } from "@example/client";\n`;
const USE = `${TYPED}export const go = (c: Client) => c.approve({ id: "1" });`;
const WHY = "Core needs this to submit an extension and show its state";
const ISSUE = "cinatra#7706";
const place = (file, uses) => ({ file, uses, issue: ISSUE });
const RECORD = {
  functions: [
    { name: "submit", service: "submit_for_review", input: ["name", "needs", "origin", "origin.commit", "version"], reason: WHY },
    { name: "listOwn", service: "list_own", input: ["limit"], reason: WHY },
    { name: "readCatalog", input: ["query"], reason: WHY },
    { name: "createClient", input: ["token"], reason: WHY },
    { name: "resolveUrl", input: ["override"], reason: WHY, onlyIn: [SHOWN] },
    { name: "MARKETPLACE_URL", input: [], reason: WHY, onlyIn: [] },
  ],
  leaving: [{ name: "approve", service: "approve", input: ["id"], issue: ISSUE }],
  places: [place(ACTIONS, "approve"), place(BUTTON, `${ACTIONS}#approveAction`), place(PAGE, `${BUTTON}#ApproveButton`)],
};

function tree(files) {
  const root = mkdtempSync(join(tmpdir(), "marketplace-service-functions-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  for (const [rel, content] of Object.entries(files)) {
    if (content === null) continue;
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, typeof content === "string" ? content : JSON.stringify(content, null, 2) + "\n");
  }
  return root;
}
async function check(files = {}, recorded = RECORD) {
  const g = await load();
  const r = g.runCheck({ repoRoot: tree({ ...BASE, [RECORDED]: recorded, ...files }), env: envWithoutBase() });
  return { ok: r.ok, text: r.lines.join("\n"), findings: r.lines.filter((l) => /^ {2}[-+!] /.test(l)) };
}
const findings = async (files, recorded) => (await check(files, recorded)).findings;
async function expectPass(files, recorded) {
  const r = await check(files, recorded);
  expect(r.text).toMatch(/ OK — [^\n]*$/);
  expect(r.ok).toBe(true);
}

// ---------------------------------------------------------------------------

describe("the real tree and the made-up tree", () => {
  it("core on this branch passes", async () => {
    const g = await load();
    // The test of record: with the environment of the run, so a pull request is compared with its base.
    const r = g.runCheck({ env: process.env });
    expect(r.lines.join("\n")).toContain(" OK — ");
    expect(r.ok).toBe(true);
    expect(r.counts.filesRead).toBeGreaterThan(2000);
    if ((process.env.GITHUB_EVENT_NAME ?? "").startsWith("pull_request")) expect(r.lines.join("\n")).not.toContain("no pull request and no base named");
  }, 120_000);

  it("the made-up tree passes, with its three places read", async () => {
    const r = await check();
    expect(r.ok).toBe(true);
    expect(r.text).toContain(" OK — ");
    expect(r.text).toContain("places that have to leave 3");
  });
});

describe("what the client package offers", () => {
  const NEW_PRICE = { [CLIENT]: client({ members: "  setPrice(input: { id: string; amount: number }): Promise<void>;" }) };

  it("a new function of the client that sets a price fails", async () => {
    expect(await findings({ ...NEW_PRICE, [HTTP]: http({ methods: `    setPrice: (input) => callMarketplaceTool("price_set", input, opts.token),` }) })).toEqual([
      expect.stringMatching(/^ {2}\+ setPrice calls the service price_set \(packages\/marketplace-mcp-client\/src\/http-client\.ts:\d+\)$/),
      "  + setPrice(amount, id)",
    ]);
  });

  it("a new optional function of the client fails", async () => {
    const files = { [CLIENT]: client({ members: "  setPrice?(input: { amount: number }): Promise<void>;" }), [HTTP]: http({ methods: `    setPrice: async (input) => { await fetch(resolveUrl(), { method: "POST", body: String(input.amount) }); },` }) };
    expect(await findings(files)).toEqual(["  + setPrice(amount)"]);
  });

  it.each([
    ["later", "Promise<Prices>"],
    ["later, or not at all", "Promise<Prices | null>"],
    ["or not at all", "Prices | undefined"],
    ["or another object", "Prices | { error: string }"],
  ])("a function of an object that an export returns fails: %s", async (_, type) => {
    const more = `interface Prices { setPrice(input: { amount: number }): void }\nexport declare function openPrices(): ${type};`;
    expect(await findings({ [HTTP]: http({ more }) })).toEqual(["  + openPrices()", "  + setPrice(amount)"]);
  });

  it("a JavaScript file of the package is read", async () => {
    const files = { [`${PKG}/src/price.mjs`]: `import { callMarketplaceTool } from "./send";\nexport const sendPrice = (input) => callMarketplaceTool("price_set", input);`, ...SENDER_APART };
    expect(await findings(files)).toEqual([expect.stringMatching(/^ {2}\+ sendPrice calls the service price_set \(packages\/marketplace-mcp-client\/src\/price\.mjs:2\)$/)]);
  });

  it("a new function passes once it is recorded with a reason, and not without one", async () => {
    const files = { ...NEW_PRICE, [HTTP]: http({ methods: `    setPrice: (input) => callMarketplaceTool("price_set", input, opts.token),` }) };
    const entry = { name: "setPrice", service: "price_set", input: ["amount", "id"] };
    expect((await check(files, { ...RECORD, functions: [...RECORD.functions, { ...entry, reason: WHY }] })).ok).toBe(true);
    expect(await findings(files, { ...RECORD, functions: [...RECORD.functions, entry] })).toEqual([expect.stringContaining("functions setPrice: the reason")]);
  });

  it("a new exported function of the package fails", async () => {
    expect(await findings({ [HTTP]: http({ more: `export async function sendProduct(input: { title: string }) { await fetch(resolveUrl(), { method: "POST", body: input.title }); }` }) })).toEqual(["  + sendProduct(title)"]);
  });

  it("a function that an exported object holds fails", async () => {
    expect(await findings({ [HTTP]: http({ more: `export const products = { describe(input: { title: string }) { return fetch(resolveUrl() + input.title); } };` }) })).toEqual(["  + describe(title)", "  + products()"]);
  });

  it("a new entry of the package is read", async () => {
    expect(
      await findings({
        [`${PKG}/package.json`]: { name: "@example/client", exports: { ".": "./src/index.ts", "./http-client": "./src/http-client.ts", "./price": "./src/price.ts" } },
        [`${PKG}/src/price.ts`]: `export async function setPrice(amount: number) { return amount; }\n`,
      }),
    ).toEqual(["  + setPrice(amount)"]);
  });

  it.each([
    ["a field", "; price?: number", ["price"]],
    ["a field inside another one", "; listing?: { title: string }", ["listing", "listing.title"]],
    ["a field of a list's entries", "; tiers?: Array<{ amount: number }>", ["tiers", "tiers.amount"]],
    ["a field of a mapped type", "; more?: Record<\"price\", number>", ["more", "more.price"]],
    ["a date, without the members of a date", "; until?: Date", ["until"]],
    ["a place that takes any field", "; extra?: Record<string, unknown>", ["extra", "extra.*"]],
    ["a value of no stated type", "; extra?: unknown", ["extra", "extra.*"]],
  ])("a new input on the submission fails: %s", async (_, submitField, fields) => {
    expect(await findings({ [CLIENT]: client({ submitField }) })).toEqual(fields.map((f) => `  + submit takes the new field ${f}`));
  });

  it.each([
    ["from a file of core", `import type { Price } from "../../../src/lib/price";`, "price"],
    ["from a package that TypeScript cannot find", `import type { Price } from "@example/not-there";`, "*"],
  ])("a field that the input takes over by \"extends\" fails: %s", async (_, line, field) => {
    const files = { "src/lib/price.ts": "export interface Price { price: number }", [CLIENT]: line + client().replace("interface SubmitInput", "interface SubmitInput extends Price") };
    expect(await findings(files)).toEqual([`  + submit takes the new field ${field === "*" ? "input.*" : field}`]);
  });

  it("a recorded function that calls another service fails", async () => {
    expect(await findings({ [HTTP]: http({ submit: "submit_with_price" }) })).toEqual([
      expect.stringContaining("+ submit calls the service submit_with_price"),
      "  - submit does not call submit_for_review",
    ]);
  });

  it("a second service in a function of the package that is not offered fails", async () => {
    expect(await findings({ [HTTP]: http({ more: `async function sendPrice() { await callMarketplaceTool("price_set", {}); }\nvoid sendPrice;` }) })).toEqual([expect.stringContaining("+ sendPrice calls the service price_set")]);
  });

  it("a service named by a constant is read", async () => {
    const files = { [HTTP]: http({ more: `const PRICE = "price_set";\nasync function sendPrice() { await callMarketplaceTool(PRICE, {}); }\nvoid sendPrice;` }) };
    expect(await findings(files)).toEqual([expect.stringContaining("+ sendPrice calls the service price_set")]);
  });

  it("a service whose name is not written out fails", async () => {
    const files = { [HTTP]: http({ more: `async function sendAny(key: string) { await callMarketplaceTool(key, {}); }\nvoid sendAny;` }) };
    const r = await check(files);
    expect(r.text).toContain("does not say which service it calls");
    expect(r.findings).toEqual([expect.stringMatching(/http-client\.ts:\d+ sendAny$/)]);
  });

  it.each([
    ["callTool", `(await connect(resolveUrl())).callTool({ name: "price_set" });`],
    ["callTool taken out of the connection", `const { callTool } = await connect(resolveUrl()); await callTool({ name: "price_set" });`],
    ["the sending function under another name", `const send = callMarketplaceTool; await send("price_set", {});`],
    ["the sending function as a short member", `const tools = { callMarketplaceTool }; void tools;`],
    ["the sending function handed on", `await [callMarketplaceTool][0]("price_set", {});`],
  ])("a call that goes round the one sending function fails: %s", async (_, source) => {
    const files = { [HTTP]: http({ more: `async function direct() { ${source} }\nvoid direct;` }) };
    expect(await findings(files)).toEqual([expect.stringMatching(/http-client\.ts:\d+ direct$/)]);
  });

  it.each([
    ["of the whole module", `import * as own from "./send";\nasync function direct() { await own.callMarketplaceTool("price_set", {}); }`, "direct"],
    ["of a module loaded late", `async function direct() { const own = await import("./send"); await own.callMarketplaceTool("price_set", {}); }`, "direct"],
    ["imported under another name", `import { callMarketplaceTool as send } from "./send";\nasync function direct() { await send("price_set", {}); }`, "\\(module\\)"],
  ])("the sending function that another file exports, used round its name, fails: %s", async (_, source, name) => {
    const files = { ...SENDER_APART, [`${PKG}/src/direct.ts`]: `${source}\nvoid direct;` };
    expect(await findings(files)).toEqual([expect.stringMatching(new RegExp(`direct\\.ts:\\d+ ${name}$`))]);
  });
});

describe("a new place that uses a function that has to leave", () => {
  const FILE = "src/app/other/new-page.tsx";
  const uses = async (source, file = FILE, more = {}) => (await findings({ [file]: source, ...more })).map((l) => l.trim());

  it.each([
    ["client.approve(...)", USE],
    ["client?.approve(...)", `${TYPED}export const go = (c?: Client) => c?.approve({ id: "1" });`],
    [`client["approve"](...)`, `${TYPED}export const go = (c: Client) => c["approve"]({ id: "1" });`],
    ["const { approve } = client", `${TYPED}export function go(c: Client) { const { approve } = c; return approve({ id: "1" }); }`],
    ["const { approve: decide } = client", `${TYPED}export function go(c: Client) { const { approve: decide } = c; return decide({ id: "1" }); }`],
    ["createClient(...).approve(...)", `import { createClient } from "@example/client/http-client";\nexport const go = async () => { const c = await Promise.resolve(createClient({})); await c.approve({ id: "1" }); };`],
    ["the client from another file, with no type written", `import { made } from "@/lib/made";\nexport const go = () => made().approve({ id: "1" });`],
    ["Pick<Client, ...>", `${TYPED}export const go = (deps: { client: Pick<Client, "approve"> }) => deps.client.approve({ id: "1" });`],
    ["an interface of its own that the client fits", `export interface Approver { approve(input: { id: string }): Promise<void> }\nexport const go = (deps: { client: Approver }) => deps.client.approve({ id: "1" });`],
  ])("the client's function itself: %s", async (_, source) => {
    const made = `import { createClient } from "@example/client/http-client";\nexport const made = () => createClient({});`;
    expect(await uses(source, FILE, { "src/lib/made.ts": made })).toEqual([`+ ${FILE} :: approve`]);
  });

  it.each([
    ["import { approveAction }", `import { approveAction } from "@/app/review/actions";\nexport default () => <form action={approveAction as never} />;`],
    ["import { approveAction as decide }", `import { approveAction as decide } from "../review/actions";\nexport default () => <button onClick={() => decide("1")} />;`],
    ["import * as actions", `import * as actions from "@/app/review/actions";\nexport default () => <button onClick={() => actions.approveAction("1")} />;`],
    ["const { approveAction } = await import(...)", `export async function go() { const { approveAction } = await import("@/app/review/actions"); await approveAction("1"); }`],
    ["require(...).approveAction", `export const go = () => require("@/app/review/actions").approveAction("1");`],
    ["const { approveAction } = require(...)", `const { approveAction } = require("@/app/review/actions");\nexport const go = () => approveAction("1");`],
    ["require(...) as { approveAction(...) }", `const mod = require("@/app/review/actions") as { approveAction(id: string): Promise<void> };\nexport const go = () => mod.approveAction("1");`],
    ["require(...) as typeof import(...)", `const mod = require("@/app/review/actions") as typeof import("@/app/review/actions");\nexport const go = () => mod.approveAction("1");`],
    ["const mod = require(...)", `const mod = require("@/app/review/actions");\nexport const go = () => mod.approveAction("1");`],
    ["let mod; mod = require(...)", `let mod;\ntry { mod = require("@/app/review/actions"); } catch { mod = null; }\nexport const go = () => mod?.approveAction("1");`],
    ["const { approveAction } = mod", `const mod = require("@/app/review/actions");\nconst { approveAction: decide } = mod;\nexport const go = () => decide("1");`],
    ["(require(...) as Actions).approveAction", `interface Actions { approveAction(id: string): Promise<void> }\nexport const go = () => (require("@/app/review/actions") as Actions).approveAction("1");`],
    ["(await import(...)) as Actions | null", `interface Actions { approveAction(id: string): Promise<void> }\nexport async function go() { const mod = (await import("@/app/review/actions")) as unknown as Actions | null; await mod?.approveAction("1"); }`],
    ["await (import(...) as Promise<Actions>)", `interface Actions { approveAction(id: string): Promise<void> }\nexport async function go() { const mod = await (import("@/app/review/actions") as Promise<Actions>); await mod.approveAction("1"); }`],
    ["const mod: Actions = await import(...)", `interface Actions { approveAction(id: string): Promise<void> }\nexport async function go() { const mod: Actions = await import("@/app/review/actions"); await mod.approveAction("1"); }`],
    ["(await import(...)) as { approveAction: ... }", `export async function go() { const mod = (await import("@/app/review/actions")) as unknown as { approveAction: (id: string) => Promise<void> }; await mod.approveAction("1"); }`],
    ["(await import(...)).approveAction", `export async function go() { await (await import("@/app/review/actions")).approveAction("1"); }`],
    ["import(...).then((m) => m.approveAction)", `export const go = () => import("@/app/review/actions").then((m) => m.approveAction("1"));`],
  ])("an action that uses it: %s", async (_, source) => {
    expect(await uses(source)).toEqual([`+ ${FILE} :: ${ACTIONS}#approveAction`]);
  });

  it("a component that uses such an action, in another page", async () => {
    expect(await uses(`import { ApproveButton } from "@/app/review/approve-button";\nexport default () => <ApproveButton id="1" />;`)).toEqual([`+ ${FILE} :: ${BUTTON}#ApproveButton`]);
  });

  it("a component exported as default, also when it is loaded late", async () => {
    const more = { "src/app/other/panel.tsx": `import { approveAction } from "@/app/review/actions";\nfunction Panel() { return <button onClick={() => approveAction("1")} />; }\nexport default Panel;` };
    const panel = `+ src/app/other/panel.tsx :: ${ACTIONS}#approveAction`;
    const use = `+ ${FILE} :: src/app/other/panel.tsx#default`;
    expect(await uses(`import Any from "./panel";\nexport const P = () => <Any />;`, FILE, more)).toEqual([use, panel]);
    expect(await uses(`import { lazy } from "react";\nconst Late = lazy(() => import("./panel"));\nexport const P = () => <Late />;`, FILE, more)).toEqual([use, panel]);
    expect(await uses(`import { lazy } from "react";\nconst Late = lazy(() => { return import("./panel"); });\nexport const P = () => <Late />;`, FILE, more)).toEqual([use, panel]);
  });

  it.each([
    ["export { X } from", `export { approveAction } from "@/app/review/actions";`, "approveAction"],
    ["export { X as Y } from", `export { approveAction as decide } from "@/app/review/actions";`, "decide"],
    ["export * from", `export * from "@/app/review/actions";`, "approveAction"],
  ])("through a file that passes it on: %s", async (_, barrel, name) => {
    const at = "src/lib/barrel.ts";
    expect(await uses(`import { ${name} } from "@/lib/barrel";\nexport const go = () => ${name}("1");`, FILE, { [at]: barrel })).toEqual([`+ ${FILE} :: ${at}#${name}`]);
  });

  it("through a helper of the same file, a wrapped component and an export list", async () => {
    const at = "src/app/other/wrapped.tsx";
    const more = {
      [at]: `import { memo } from "react";\nimport { approveAction } from "@/app/review/actions";\nasync function decide() { await approveAction("1"); }\nconst Inner = memo(function Inner() { return <button onClick={decide} />; });\nexport { Inner as Wrapped };`,
    };
    expect(await uses(`import { Wrapped } from "./wrapped";\nexport const P = () => <Wrapped />;`, FILE, more)).toEqual([`+ ${FILE} :: ${at}#Wrapped`, `+ ${at} :: ${ACTIONS}#approveAction`]);
  });

  it("a page in a folder named test is read", async () => {
    const file = "src/app/test/page.tsx";
    expect(await uses(`import { approveAction } from "@/app/review/actions";\nexport default () => <form action={approveAction as never} />;`, file)).toEqual([`+ ${file} :: ${ACTIONS}#approveAction`]);
  });

  it("a package of core is read", async () => {
    const file = "packages/other/src/go.ts";
    expect(await uses(USE, file)).toEqual([`+ ${file} :: approve`]);
  });
});

describe("the address of the marketplace", () => {
  it.each([
    ["the function that gives it", `import { resolveUrl } from "@example/client/http-client";\nexport const go = () => fetch(resolveUrl() + "/price", { method: "POST" });`, "resolveUrl"],
    ["the constant", `import { MARKETPLACE_URL as HOST } from "@example/client/http-client";\nexport const go = () => fetch(HOST + "/price", { method: "POST" });`, "MARKETPLACE_URL"],
  ])("a file that is not recorded for it fails: %s", async (_, source, name) => {
    expect(await findings({ "src/lib/price.ts": source })).toEqual([`  + src/lib/price.ts :: ${name}`]);
  });
});

describe("correct code passes", () => {
  it("the sending function written as an arrow function, and its type", async () => {
    const sender = "async function callMarketplaceTool<T>(key: string, args: unknown, token?: string): Promise<T> {";
    const arrow = "const callMarketplaceTool = async <T,>(key: string, args: unknown, token?: string): Promise<T> => {";
    expect(http()).toContain(sender);
    await expectPass({ [HTTP]: http({ more: "export type Sender = typeof callMarketplaceTool;" }).replace(sender, arrow) });
  });

  it.each([
    ["a new file that submits and reads the state", `import { createClient } from "@example/client/http-client";\nexport async function again() { const c = createClient({}); await c.submit({ name: "a", version: "1" }); return c.listOwn(); }`],
    ["another action of the same file", `import { unrelatedAction } from "@/app/review/actions";\nexport const go = () => unrelatedAction();`],
    ["another component of the same file", `import { Hint } from "@/app/review/approve-button";\nexport const P = () => <Hint />;`],
    ["a type of a function that has to leave", `import type { approveAction } from "@/app/review/actions";\nimport { createClient } from "@example/client/http-client";\nexport type A = ReturnType<typeof approveAction>;\nexport type B = ReturnType<ReturnType<typeof createClient>["approve"]>;`],
    ["the type of an imported action", `import { approveAction } from "@/app/review/actions";\nexport type A = ReturnType<typeof approveAction>;`],
    ["an action imported as a type and passed on", `import type { approveAction } from "@/app/review/actions";\nexport { approveAction };`],
    ["a parameter that hides the imported name", `import { approveAction } from "@/app/review/actions";\nexport type A = typeof approveAction;\nexport const go = (approveAction: () => void) => approveAction();`],
    ["an own function with the same name as an imported one elsewhere", `export function approveAction() { return "an agent run"; }\nexport const go = () => approveAction();`],
    ["an object of another kind with a function of the same name", `const run = { approve() { return "an agent run"; } };\nexport const go = () => run.approve();`],
    ["another object with such a function, beside the client", `import { createClient } from "@example/client/http-client";\ninterface Run { approve(input: { run: number }): Promise<void> }\nexport async function go(run: Run) { await run.approve({ run: 1 }); return createClient({}).listOwn(); }`],
    ["another object with a function named like the action, beside a late import of its file", `export async function go(run: { approveAction(): void }) { const { unrelatedAction } = await import("@/app/review/actions"); run.approveAction(); return unrelatedAction(); }`],
    ["a name that stands only in a text", `export const label = "approve";\n// client.approve({ id })`],
  ])("%s", async (_, source) => {
    await expectPass({ "src/lib/fine.tsx": source });
  });

  it("the sending function in a file of its own, and a JavaScript file in the package", async () => {
    await expectPass({ ...SENDER_APART, [`${PKG}/src/words.mjs`]: `export const words = (text) => text.split(" ");\n` });
  });

  it.each([
    ["another member", `const mod = require("@/app/review/actions") as { unrelatedAction(): Promise<number> };\nexport const go = () => mod.unrelatedAction();`],
    ["a variable of the same name in another function", `export function a() { const mod = require("@/app/review/actions"); return mod.unrelatedAction(); }\nexport function b(mod: { approveAction(): void }) { return mod.approveAction(); }`],
  ])("a loaded module: %s", async (_, source) => {
    await expectPass({ "src/lib/fine.ts": source });
  });

  it("the users of a list that holds such an action", async () => {
    const files = {
      "src/lib/sources.ts": `import { approveAction } from "@/app/review/actions";\nexport const sources = [{ decide: approveAction }];`,
      "src/app/inbox/page.tsx": `import { sources } from "@/lib/sources";\nexport default () => <p>{sources.length}</p>;`,
    };
    await expectPass(files, { ...RECORD, places: [...RECORD.places, place("src/lib/sources.ts", `${ACTIONS}#approveAction`)] });
  });

  it("a test file", async () => {
    await expectPass({ "src/lib/__tests__/a.test.ts": USE, "src/lib/b.test.ts": USE });
  });

  it("a new answer in the client's stand-in for tests", async () => {
    const more = `export function createMockMarketplaceMcpClient(answers: { price?: number } = {}): Client { return answers as never; }`;
    const entry = { name: "createMockMarketplaceMcpClient", input: [], reason: WHY };
    await expectPass({ [HTTP]: http({ more }) }, { ...RECORD, functions: [...RECORD.functions, entry] });
  });
});

describe("the record", () => {
  it("an entry whose code is gone fails", async () => {
    expect(await findings({ [PAGE]: `export default function Page() { return null; }` })).toEqual([`  - ${PAGE} :: ${BUTTON}#ApproveButton`]);
    expect(await findings({ [SHOWN]: `export default function About() { return null; }` })).toEqual([`  - ${SHOWN} :: resolveUrl`]);
    expect(await findings({}, { ...RECORD, functions: [...RECORD.functions, { name: "old", input: [], reason: WHY }] })).toEqual(["  - old"]);
    expect(await findings({ [CLIENT]: client().replace("needs?: string[]", "") })).toEqual(["  - submit takes no field needs"]);
  });

  it("a function that has to leave and a place need their issue", async () => {
    expect(await findings({}, { ...RECORD, leaving: [{ ...RECORD.leaving[0], issue: "later" }] })).toEqual(["  ! approve: the issue that removes it is missing"]);
    expect(await findings({}, { ...RECORD, places: [{ file: PAGE, uses: "approve" }] })).toEqual([`  ! ${PAGE} :: approve: the issue that removes it is missing`]);
  });

  it("a function stands on one list only", async () => {
    expect(await findings({}, { ...RECORD, functions: [...RECORD.functions, { ...RECORD.leaving[0], reason: WHY }] })).toEqual(["  ! approve is recorded twice"]);
  });

  it("a record that cannot be read, or is no record, fails", async () => {
    expect((await check({ [RECORDED]: "{" })).text).toContain("cannot be read");
    expect((await check({ [RECORDED]: { functions: [] } })).text).toContain("leaving is not a list of entries");
  });
});

describe("a check that cannot read its subject never passes", () => {
  it.each([
    ["the client package is gone", { [`${PKG}/package.json`]: null }, "is not there"],
    ["an entry of the package offers nothing", { [`${PKG}/src/index.ts`]: "" }, "offers nothing"],
    ["the sending function has another name", { [HTTP]: http().replaceAll("callMarketplaceTool", "send") }, "has no function callMarketplaceTool"],
    ["tsconfig.json is gone", { "tsconfig.json": null }, "tsconfig.json cannot be read"],
  ])("%s", async (_, files, reason) => {
    const r = await check(files);
    expect(r.ok).toBe(false);
    expect(r.text).toContain("scanner error (never a pass)");
    expect(r.text).toContain(reason);
  });
});

describe("against the base branch the list of what has to leave only shrinks", () => {
  async function against(base, head, headFiles = {}) {
    const g = await load();
    const repo = makeFloorRepo({ base: { ...BASE, [GATE]: "// the check\n", ...(base ? { [RECORDED]: base } : {}) }, head: { [RECORDED]: head, ...headFiles } });
    cleanups.push(repo.cleanup);
    const r = g.runCheck({ repoRoot: repo.root, env: { ...envWithoutBase(), ...PULL_REQUEST_RUN } });
    return { ok: r.ok, text: r.lines.join("\n") };
  }

  it("an unchanged record passes", async () => {
    const r = await against(RECORD, RECORD);
    expect(r.ok).toBe(true);
    expect(r.text).toContain(" OK — ");
  });

  it("a new place fails, also when the same change records it", async () => {
    const file = "src/lib/again.ts";
    const r = await against(RECORD, { ...RECORD, places: [...RECORD.places, place(file, "approve")] }, { [file]: USE });
    expect(r.ok).toBe(false);
    expect(r.text).toContain(`+ places ${file} :: approve (new)`);
  });

  it("a function cannot move from what has to leave to what stays", async () => {
    const { name, service, input } = RECORD.leaving[0];
    const r = await against(RECORD, { functions: [...RECORD.functions, { name, service, input, reason: WHY }], leaving: [], places: [] });
    expect(r.ok).toBe(false);
    expect(r.text).toContain("+ functions approve (moved from what has to leave)");
  });

  it("a function that has to leave takes no new field, and none is added to the list", async () => {
    const g = await load();
    const [approve] = RECORD.leaving;
    expect(g.recordedGrowth(RECORD, { ...RECORD, leaving: [{ ...approve, input: ["id", "price"] }, { ...approve, name: "reject" }] })).toEqual(["leaving approve takes price (new)", "leaving reject (new)"]);
  });

  it("a function that has to leave calls no other service, also when the same change records it", async () => {
    const [approve] = RECORD.leaving;
    const files = { [HTTP]: http().replace('callMarketplaceTool("approve"', 'callMarketplaceTool("price_set"') };
    const r = await against(RECORD, { ...RECORD, leaving: [{ ...approve, service: "price_set" }] }, files);
    expect(r.ok).toBe(false);
    expect(r.text).toContain("+ leaving approve calls price_set (was approve)");
  });

  it("a function that has to leave does not stay under another name", async () => {
    const files = {
      [CLIENT]: client().replace("approve(", "decide("),
      [HTTP]: http().replace("approve: async", "decide: async"),
      [ACTIONS]: null,
      [BUTTON]: null,
      [PAGE]: null,
    };
    const decide = { name: "decide", service: "approve", input: ["id"], reason: WHY };
    const r = await against(RECORD, { ...RECORD, functions: [...RECORD.functions, decide], leaving: [], places: [] }, files);
    expect(r.ok).toBe(false);
    expect(r.text).toContain("+ functions decide calls approve (a service that has to leave)");
  });

  it("the files recorded for the address only get fewer", async () => {
    const g = await load();
    const withFiles = (onlyIn) => ({ ...RECORD, functions: RECORD.functions.map((e) => (e.name === "resolveUrl" ? { ...e, onlyIn } : e)) });
    expect(g.recordedGrowth(RECORD, withFiles([SHOWN, "src/lib/price.ts"]))).toEqual(["functions resolveUrl in src/lib/price.ts (new)"]);
    expect(g.recordedGrowth(RECORD, withFiles(undefined))).toEqual(["functions resolveUrl (its list of files is gone)"]);
    expect(g.recordedGrowth(RECORD, withFiles([]))).toEqual([]);
  });

  it("a new function that stays, with its reason, is no growth", async () => {
    const g = await load();
    expect(g.recordedGrowth(RECORD, { ...RECORD, functions: [...RECORD.functions, { name: "status", input: [], reason: WHY }] })).toEqual([]);
  });

  it("a base without the record fails while the check is on it", async () => {
    const r = await against(null, RECORD);
    expect(r.ok).toBe(false);
    expect(r.text).toContain("is not on the base");
  });
});
