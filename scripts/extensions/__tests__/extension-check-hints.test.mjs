// The hints of the check service for the person who approves an extension: which of the host
// ports that a package asks for its code does not use. Each package is a tarball.

import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { gzipSync } from "node:zlib";
import { Header } from "tar";
import { buildServerEntryPack } from "../build-server-entry.mjs";

const { readPackageTarball } = await import("../../../packages/extensions/check/src/read-tarball.mjs");
const { submissionHints } = await import("../../../packages/extensions/check/src/submission-hints.mjs").catch(() => ({}));
const { checkWithHints } = await import("../../../docker/extension-check/hints.mjs").catch(() => ({}));
const { checkPackage } = await import("../../../docker/extension-check/imports.mjs");
const { createCheckServer, ANSWER_HINTS_BYTES, ANSWER_HINTS_LIMIT } = await import("../../../docker/extension-check/server.mjs");

function entry(path, bytes) {
  const header = new Header({ path: `package/${path}`, type: "File", size: bytes.length });
  header.encode();
  return Buffer.concat([header.block, bytes, Buffer.alloc((512 - (bytes.length % 512)) % 512)]);
}
const tarball = (files) => gzipSync(Buffer.concat([...Object.entries(files).map(([path, text]) => entry(path, Buffer.from(text))), Buffer.alloc(1024)]));
const manifest = (requestedHostPorts) =>
  JSON.stringify({ name: "@example-org/sample", version: "0.1.0", cinatra: { kind: "connector", requestedHostPorts } });
const packed = (files, ports = ["nango"]) => tarball({ "package.json": manifest(ports), ...files });
const hintsOf = async (bytes) => submissionHints(await readPackageTarball(bytes));

const rights = (asked, unused) => [{ code: "rights", asked, unused }];
/** The ports of `asked` that the code `text` of the file `path` does not use. */
async function unused(text, asked = ["nango"], path = "register.mjs") {
  const hints = await hintsOf(packed({ [path]: text }, asked));
  expect(hints).toEqual(rights(asked, expect.any(Array)));
  return hints[0].unused;
}

describe("the rights hint", () => {
  it("names the ports asked for without logger and runtime, unknown names or repeats, and those not used", async () => {
    const files = { "register.mjs": "export const register = (ctx) => ctx.ui.page();" };
    expect(await hintsOf(packed(files, ["ui", "logger", "nango", "runtime", "made-up", "nango"]))).toEqual(rights(["nango", "ui"], ["nango"]));
  });

  it("is given also where every port is used", async () => {
    expect(await hintsOf(packed({ "register.mjs": "export const register = (c) => c.nango;" }))).toEqual(rights(["nango"], []));
  });

  it.each([[[]], [["logger", "runtime"]], ["nango"], [undefined]])("has nothing where the package asks for %j", async (ports) => {
    const files = { "package.json": manifest(ports), "register.mjs": "export default (" };
    expect(await hintsOf(tarball(files))).toEqual([]);
  });

  it.each([
    ["a member", "export const f = (deps) => deps.nango.get();"],
    ["an optional member", "export const f = (deps) => deps?.nango;"],
    ["a member by a text", 'export const f = (x) => x["nango"];'],
    ["a member by a text without placeholders", "export const f = (x) => x[`nango`];"],
    ["a destructured name", "export const f = (x) => { const { nango } = x; return nango; };"],
    ["a destructured name under another one", "export const f = (x) => { const { nango: n } = x; return n; };"],
    ["a destructured text name", 'export const f = (x) => { const { "nango": n } = x; return n; };'],
    ["a destructured name by a text", 'export const f = (x) => { const { ["nango"]: n } = x; return n; };'],
    ["a destructured parameter", "export const register = ({ nango }) => nango;"],
    ["a name inside a pattern", "export const f = ([{ a: { nango } }]) => nango;"],
    ["a name taken by an assignment", "let nango; export const f = (x) => ({ nango } = x);"],
    ["a name taken by an assignment under another one", "let n; export const f = (x) => ({ nango: n } = x);"],
    ["a name deep in an assignment", "let n; export const f = (x) => ([{ a: { nango: n } }] = x);"],
    ["a name taken by a loop", "let n; export const f = (all) => { for ({ nango: n } of all) n(); };"],
    ["a question for the member", 'export const f = (x) => "nango" in x;'],
    ["a read by Reflect", 'export const f = (x) => Reflect.get(x, "nango");'],
  ])("counts %s as a use", async (_label, text) => {
    expect(await unused(text)).toEqual([]);
  });

  it.each([
    ["a text that only holds the name", 'export const f = (ctx) => ctx.capabilities.resolve("nango-system", "nango");'],
    ["a key of an object", "export const f = () => ({ nango: 1 });"],
    ["a variable of that name", "const nango = () => 1; export const f = () => nango();"],
    ["a type", 'import type { Ctx } from "x"; export type N = Ctx["nango"] | typeof other;'],
    ["a read by number", "export const f = (ctx) => ctx[0];"],
    ["a read by a written name of a value that is not the context", "export const f = (list, i) => [list[i], Object.values(list), Reflect.get(list, i)];"],
    ["a destructured name by a variable, of another value", "export const f = (row, k) => { const { [k]: v } = row; return v; };"],
  ])("does not count %s", async (_label, text) => {
    expect(await unused(text, ["nango"], "register.ts")).toEqual(["nango"]);
  });

  it.each([
    ["ctx", "export const f = (ctx, k) => ctx[k];"],
    ["a name with context in it", "export const f = (hostContext, k) => hostContext[k];"],
    ["host", "export const f = (host, k) => host[k];"],
    ["a property named like it", "export const f = (self, k) => self.ctx[k];"],
    ["a property named by a text", 'export const f = (self, k) => self["ctx"][k];'],
    ["the result of a call named like it", "export const f = (k) => getContext()[k];"],
    ["the first parameter of register", "export function register(c) { const k = c.name; return c[k]; }"],
    ["a variable that takes it", "export const f = (ctx, k) => { const c = ctx; return c[k]; };"],
    ["a variable that takes it by way of another", "export const f = (ctx, k) => { const a = ctx; const b = a; return b[k]; };"],
    ["an assignment", "let c; export const f = (ctx, k) => { c = ctx; return c[k]; };"],
    ["an assignment if unset", "let c; export const f = (ctx, k) => { c ??= ctx; return c[k]; };"],
    ["an assignment to a property", "export class A { set(ctx, k) { this.c = ctx; return this.c[k]; } }"],
    ["a property of an object", "export const f = (ctx, k) => { const deps = { c: ctx }; return deps.c[k]; };"],
    ["a spread into an object", "export const f = (ctx, k) => { const c = { ...ctx, more: 1 }; return c[k]; };"],
    ["a fallback", "export const f = (ctx, other, k) => { const c = other ?? ctx; return c[k]; };"],
    ["a condition", "export const f = (ctx, other, k) => { const c = other ? ctx : other; return c[k]; };"],
    ["what a call gives back", "export const f = (ctx, k) => { const c = wrap(ctx); return c[k]; };"],
    ["what a function of the package returns", "let kept; export const g = (ctx) => { kept = ctx; }; function deps() { return kept; } export const f = (k) => { const d = deps(); return d[k]; };"],
    ["what an arrow of the package returns", "let kept; export const g = (ctx) => { kept = ctx; }; const deps = () => kept; export const f = (k) => deps()[k];"],
    ["an item of a list that holds it", "export const f = (ctx, k) => { for (const c of [ctx]) return c[k]; };"],
    ["an item of a list spread into another", "export const f = (ctx, k) => { for (const c of [...[ctx]]) return c[k]; };"],
    ["what an awaited value holds", "export const f = async (ctx, k) => { const c = await (ctx); return c[k]; };"],
    ["an argument of a function", "function pick(c, k) { return c[k]; } export const f = (ctx) => pick(ctx, 1);"],
    ["an argument of an arrow", "const pick = (c, k) => c[k]; export const f = (ctx) => pick(ctx, 1);"],
    ["an argument of a method", "const tools = { pick(c, k) { return c[k]; } }; export const f = (ctx) => tools.pick(ctx, 1);"],
    ["an argument of a function held by a property", "const tools = { pick: (c, k) => c[k] }; export const f = (ctx) => tools.pick(ctx, 1);"],
    ["an argument of a field function", "class T { pick = (c, k) => c[k]; } export const f = (ctx) => new T().pick(ctx, 1);"],
    ["an argument of a constructor", "class T { constructor(c) { this.all = (k) => c[k]; } } export const f = (ctx) => new T(ctx);"],
    ["a field that takes it", "const ctx = one(); class T { c = ctx; get(k) { return this.c[k]; } }"],
    ["a parameter that defaults to it", "const ctx = one(); export const f = (k, c = ctx) => c[k];"],
    ["a destructured default", "const ctx = one(); export const f = (all, k) => { const { c = ctx } = all; return c[k]; };"],
    ["a name taken out under another one", "export const f = (deps, k) => { const { ctx: c } = deps; return c[k]; };"],
    ["what is left of it", "export const f = (ctx, k) => { const { logger, ...rest } = ctx; return rest[k]; };"],
    ["what is left of it by an assignment", "let a, rest; export const f = (ctx, k) => { ({ a, ...rest } = ctx); return rest[k]; };"],
    ["what is left of an argument", "function g({ a, ...rest }, k) { return rest[k]; } export const f = (ctx) => g(ctx, 1);"],
    ["what is left of register's own parameter", "export function register({ logger, ...ports }, k) { return ports[k]; }"],
    ["a destructured parameter of register by a variable", "const k = one(); export function register({ [k]: v }) { return v; }"],
    ["an item of register's own parameter", "export function register([ports], k) { return ports[k]; }"],
    ["a function exported as register", "async function activate(c, k) { return c[k]; } export { activate as register };"],
    ["a function assigned to exports.register", "exports.register = (c, k) => c[k];"],
    ["a function in brackets assigned to register", "exports.register = ((c, k) => c[k]);"],
    ["a function given to register as a property", "function activate(c, k) { return c[k]; } module.exports = { register: activate };"],
    ["a function given to register by an assignment", "function activate(c, k) { return c[k]; } exports.register = activate;"],
    ["a function given to register by a declaration", "function activate(c, k) { return c[k]; } export const register = activate;"],
    ["a function imported under another name", "import { pick as choose } from './a'; function pick(c, k) { return c[k]; } export const f = (ctx) => choose(ctx, 1);"],
    ["a default function without a name", "import choose from './a'; export default function (c, k) { return c[k]; } export const f = (ctx) => choose(ctx, 1);"],
    ["a default arrow", "import choose from './a'; export default (c, k) => c[k]; export const f = (ctx) => choose(ctx, 1);"],
    ["a default function with a name", "import choose from './a'; export default function pick(c, k) { return c[k]; } export const f = (ctx) => choose(ctx, 1);"],
    ["a function exported as default by its name", "import choose from './a'; const pick = (c, k) => c[k]; export default pick; export const f = (ctx) => choose(ctx, 1);"],
    ["a function assigned to a property", "const t = {}; t.pick = (c, k) => c[k]; export const f = (ctx) => t.pick(ctx, 1);"],
    ["a name taken from a property by an assignment", "let c; export const f = (deps, k) => { ({ ctx: c } = deps); return c[k]; };"],
    ["an item of a list by a declaration", "export const f = (ctx, k) => { const [c] = [ctx]; return c[k]; };"],
    ["an item of a list by an assignment", "let c; export const f = (ctx, k) => { [c] = [ctx]; return c[k]; };"],
    ["an item of a list by its place", "export const f = (ctx, k) => { const all = [ctx]; return all[0][k]; };"],
    ["a list that takes it by place", "export const f = (ctx, k) => { const all = []; all[0] = ctx; return all[0][k]; };"],
    ["what a new object holds", "export const f = (ctx, k) => { const c = new Proxy(ctx, {}); return c[k]; };"],
    ["a private field", "export class T { #c; set(ctx) { this.#c = ctx; } get(k) { return this.#c[k]; } }"],
    ["a private field that takes it at once", "const ctx = one(); export class T { #c = ctx; get(k) { return this.#c[k]; } }"],
    ["a constructor of a class expression", "var Deps = class { constructor(c) { this.c = c; } get(k) { return this.c[k]; } }; export const f = (ctx) => new Deps(ctx);"],
    ["a constructor of a class expression with a name of its own", "var Deps = class _D { constructor(c) { this.c = c; } get(k) { return this.c[k]; } }; export const f = (ctx) => new Deps(ctx);"],
    ["a rest parameter", "function pick(k, ...all) { return all[0][k]; } export const f = (ctx) => pick(1, ctx);"],
    ["a spread argument", "function pick(a, c, k) { return c[k]; } export const f = (ctx) => pick(1, ...[ctx]);"],
    ["what is left of a parameter of a function without a name", "export default ({ logger, ...rest }, k) => rest[k];"],
    ["a function given a name from a member", "function activate(c, k) { return c[k]; } import * as impl from './a'; export const register = impl.activate;"],
    ["a function given to register from a member", "function activate(c, k) { return c[k]; } exports.register = impl.activate;"],
    ["a function renamed by a pattern", "function pick(c, k) { return c[k]; } export async function register(h) { const { pick: choose } = await import('./a'); return choose(h, 1); }"],
    ["a function given a name twice", "function pick(c, k) { return c[k]; } const a = tools.pick; const b = a; export const f = (ctx) => b(ctx, 1);"],
    ["a result under another name of the function", "let kept; export const g = (ctx) => { kept = ctx; }; function deps() { return kept; } const other = deps; export const f = (k) => other()[k];"],
    ["an argument of a base class", "class A { constructor(c) { this.c = c; } get(k) { return this.c[k]; } } class B extends A { constructor(h) { super(h); } } export const f = (ctx) => new B(ctx);"],
    ["an argument of a base class without a constructor of its own", "class A { constructor(c) { this.c = c; } get(k) { return this.c[k]; } } class B extends A {} export const f = (ctx) => new B(ctx);"],
    ["a rest parameter past the declared places", "function pick(...all) { return all[1][k]; } export const register = (h) => pick(1, h);"],
    ["a default in a short pattern of an assignment", "let c; const ctx = one(); export const f = (all, k) => { ({ c = ctx } = all); return c[k]; };"],
    ["the first parameter of bootstrap", "export function bootstrap({ logger, ...p }, k) { return p[k]; }"],
    ["a parameter behind one that only types this", "export function register(this, c, k) { return c[k]; }"],
    ["what a getter gives", "export class A { set(ctx) { this.kept = ctx; } get deps() { return this.kept; } } export const f = (s, k) => s.deps[k];"],
    ["a function passed on by a bundle", "function pick2(c, k) { return c[k]; } __export(ns, { pick: () => pick2 }); export const f = (ctx) => ns.pick(ctx, 1);"],
    ["the first parameter of destroy", "export function destroy(h, k) { return h[k]; }"],
    ["a default inside a pattern of an assignment", "let c; const ctx = one(); export const f = (all, k) => { [c = ctx] = all; return c[k]; };"],
    ["the rest of a list in an assignment", "let c; export const f = (ctx, k) => { [...c] = [ctx]; return c[0][k]; };"],
    ["a name taken short by an assignment", "let c; const ctx = one(); export const f = (k) => { ({ c } = ctx); return c[k]; };"],
    ["a rest parameter behind its own place", "function pick(k, ...all) { return all[1][k]; } export const f = (ctx) => pick(1, 2, ctx);"],
    ["a spread argument behind its own place", "function pick(a, b, c, k) { return c[k]; } export const f = (ctx) => pick(...[1, 2, ctx]);"],
    ["what a class gives its base class itself", "const ctx = one(); class A { constructor(c) { this.c = c; } get(k) { return this.c[k]; } } class B extends A { constructor() { super(ctx); } }"],
    ["every value of it", "export const f = (ctx) => Object.values(ctx);"],
    ["every entry of it", "export const f = (ctx) => Object.entries(ctx);"],
    ["a read by Reflect", "export const f = (ctx, k) => Reflect.get(ctx, k);"],
    ["a descriptor", "export const f = (ctx, k) => Object.getOwnPropertyDescriptor(ctx, k);"],
    ["a destructured name by a variable", "export const f = (ctx, k) => { const { [k]: v } = ctx; return v; };"],
    ["a destructured name by a variable in an assignment", "let v; export const f = (ctx, k) => ({ [k]: v } = ctx);"],
    ["a destructured parameter of a function without a name, by a variable", "const k = one(); export default ({ [k]: v }) => v;"],
    ["a destructured argument by a variable", "const k = one(); function g({ [k]: v }) { return v; } export const f = (ctx) => g(ctx);"],
  ])("counts every port as used for a read by a name that is not written: %s", async (_label, text) => {
    expect(await unused(text, ["nango", "ui"])).toEqual([]);
  });

  it("follows the context through a property of a screen", async () => {
    const text = "const Page = ({ c, k }) => c[k]; export const f = (ctx) => <Page c={ctx} />;";
    expect(await unused(text, ["nango"], "src/page.tsx")).toEqual([]);
  });

  it.each(["src/setup-page.tsx", "src/settings.jsx", "src/a.ts", "src/a.mts", "src/a.cts", "src/a.js", "src/a.cjs", "register.mjs", "test/helper.mjs", "tests/helper.ts"])(
    "reads the code file %s",
    async (path) => {
      expect(await unused("export const f = (x) => x.nango;", ["nango"], path)).toEqual([]);
    },
  );

  it.each([
    ["a type assertion with angle brackets", "src/a.ts", "export const f = (x: unknown) => (<any>x).nango;"],
    ["type arguments beside JSX", "src/page.tsx", "export const f = (x) => <p>{useValue<string[]>(x.nango)}</p>;"],
    ["JSX", "src/a.js", "export const f = (x) => <p>{x.nango}</p>;"],
  ])("parses %s", async (_label, path, text) => {
    expect(await unused(text, ["nango"], path)).toEqual([]);
  });

  it.each(["node_modules/lib/index.js", "src/__tests__/a.mjs", "src/a.test.ts", "src/a.d.ts", "README.md", "cinatra/config.json"])("does not read %s", async (path) => {
    expect(await unused("x.nango;", ["nango"], path)).toEqual(["nango"]);
  });

  it("has no answer where a code file does not parse", async () => {
    await expect(hintsOf(packed({ "a.mjs": "const = ;" }))).rejects.toThrow("A code file does not parse.");
  });

  it("reads a file that is nested far deeper than the call stack", async () => {
    const text = `export const f = (x) => ${"1 + ".repeat(30_000)}x.nango;`;
    expect(await unused(text)).toEqual([]);
  });
});

describe("a package built by the build of a release", () => {
  const scratch = [];
  afterEach(() => {
    for (const made of scratch.splice(0)) rmSync(made, { recursive: true, force: true });
  });
  const folder = () => {
    const made = mkdtempSync(join(tmpdir(), "hints-test-"));
    scratch.push(made);
    return made;
  };
  const listed = (root, inside = root) =>
    readdirSync(inside, { withFileTypes: true }).flatMap((item) => {
      const path = join(inside, item.name);
      return item.isDirectory() ? listed(root, path) : [[relative(root, path), readFileSync(path, "utf8")]];
    });

  it("is read in the built start file and in the screens, which the build does not bundle", async () => {
    const source = folder();
    const files = {
      "package.json": JSON.stringify({
        name: "@example-org/sample",
        version: "0.1.0",
        type: "module",
        exports: { "./register": "./src/register.ts" },
        cinatra: { kind: "connector", serverEntry: "./register", requestedHostPorts: ["nango", "ui", "mcp", "secrets"] },
      }),
      "src/register.ts": 'import { read } from "./deps";\nexport function register(ctx: { ui: unknown }) { return read(ctx); }\n',
      "src/deps.ts": 'export const read = ({ ui, mcp: tools }: any) => [ui, tools];\n',
      "src/setup-page.tsx": "export default function Page({ ctx }: any) { return <p>{ctx.nango.name}</p>; }\n",
    };
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(source, path)), { recursive: true });
      writeFileSync(join(source, path), text);
    }
    const built = await buildServerEntryPack({ packageDir: source, outDir: join(folder(), "package") });
    expect(built.mode).toBe("bundled");
    const pack = Object.fromEntries(listed(built.packDir));
    expect(pack["register.mjs"]).toContain("mcp: tools");
    expect(await hintsOf(tarball(pack))).toEqual(rights(["secrets", "nango", "mcp", "ui"], ["secrets"]));
    // The start file alone, without the sources beside it.
    const alone = { "package.json": pack["package.json"], "register.mjs": pack["register.mjs"] };
    expect(await hintsOf(tarball(alone))).toEqual(rights(["secrets", "nango", "mcp", "ui"], ["secrets", "nango"]));
  });
});

describe("the hints of the service", () => {
  const servers = [];
  afterEach(async () => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    }
  });
  /** The whole text of the answer of a server with `options` to the package `bytes`. */
  async function answerOf(bytes, options) {
    const server = createCheckServer({ log: () => {}, ...options });
    servers.push(server);
    await new Promise((done) => server.listen(0, "localhost", done));
    return new Promise((done, failed) => {
      const sent = request({ host: "localhost", port: server.address().port, path: "/check", method: "POST", headers: { "content-length": bytes.length } }, (response) => {
        let text = "";
        response.on("data", (part) => (text += part));
        response.on("end", () => done(text));
      });
      sent.on("error", failed);
      sent.end(bytes);
    });
  }
  const worker = (code) => new URL(`data:text/javascript,${encodeURIComponent(code)}`);
  const sample = () => packed({ "register.mjs": "export const register = () => {};" });
  const checked = { state: "checked", findings: [] };

  it("stand beside the answer, which stays byte for byte as it was", async () => {
    const without = await answerOf(sample(), { run: checkPackage });
    const withHints = await answerOf(sample());
    expect(JSON.parse(without).findings.length).toBeGreaterThan(0);
    expect(without).not.toContain('"hints"');
    expect(withHints).toBe(`${without.slice(0, -1)},"hints":${JSON.stringify(rights(["nango"], ["nango"]))}}`);
  });

  it.each([
    ["fail", "throw new Error('secret text of the package');", "could-not-run"],
    ["end without an answer", "process.exit(0);", "could-not-run"],
    ["do not finish", "for (;;);", "stopped-after-20-seconds"],
  ])("are missing where they %s, and the check counts", async (_label, code, state) => {
    const logged = [];
    const check = async () => checked;
    const answer = await checkWithHints({ bytes: sample() }, { check, worker: worker(code), timeLimitMs: 2_000, log: (line) => logged.push(line) });
    expect(answer).toEqual(checked);
    expect(Object.keys(answer)).toEqual(["state", "findings"]);
    expect(logged).toEqual([`The hints answered ${state}.`]);
  });

  it("are missing from the answer for a package that they cannot read", async () => {
    const bytes = packed({ "register.mjs": "const = ;" });
    const without = await answerOf(bytes, { run: checkPackage });
    expect(JSON.parse(without).state).toBe("checked");
    expect(await answerOf(bytes)).toBe(without);
  });

  const posts = "import { parentPort } from 'node:worker_threads'; parentPort.postMessage([1]);";

  it("have only the time that the check has left", async () => {
    const check = () => new Promise((done) => setTimeout(() => done(checked), 2_000));
    const options = { check, worker: worker(posts), log: () => {} };
    expect(await checkWithHints({ bytes: sample() }, { ...options, timeLimitMs: 2_000 })).toEqual(checked);
    expect(await checkWithHints({ bytes: sample() }, { ...options, timeLimitMs: 6_000 })).toEqual({ ...checked, hints: [1] });
  });

  it("run in a thread with a heap limit of their own", async () => {
    const code = "import { parentPort, resourceLimits } from 'node:worker_threads'; parentPort.postMessage(resourceLimits.maxOldGenerationSizeMb);";
    expect(await checkWithHints({ bytes: sample() }, { check: async () => checked, worker: worker(code) })).toEqual({ ...checked, hints: 512 });
  });

  it("are not looked for where the check did not check", async () => {
    const result = { state: "could-not-run", reason: "because" };
    const logged = [];
    expect(await checkWithHints({ bytes: sample() }, { check: async () => result, worker: worker(posts), log: (line) => logged.push(line) })).toBe(result);
    expect(logged).toEqual([]);
  });

  it.each([
    [0, {}],
    [1, { hintsLeftOut: 1 }],
  ])("are at most as many as the limit, with %i more left out", async (more, left) => {
    expect(ANSWER_HINTS_LIMIT).toBe(100);
    const hints = Array.from({ length: ANSWER_HINTS_LIMIT + more }, (_, index) => ({ code: "rights", index }));
    const answer = JSON.parse(await answerOf(sample(), { run: async () => ({ ...checked, hints }) }));
    const { version, ...rest } = answer;
    expect(rest).toEqual({ ...checked, hints: hints.slice(0, ANSWER_HINTS_LIMIT), ...left });
  });

  it("take at most their bytes, in their order, with the rest counted", async () => {
    expect(ANSWER_HINTS_BYTES).toBe(100_000);
    // Each takes 40,000 bytes with its comma, in letters of two bytes each.
    const hint = (index, letter) => ({ code: "readme_links", index, target: letter.repeat((40_000 - 46) / Buffer.byteLength(letter)) });
    const hints = [hint(0, "\u00e9"), hint(1, "\u00e9"), hint(2, "\u00e9"), { code: "rights" }];
    expect(Buffer.byteLength(JSON.stringify(hints[1])) + 1).toBe(40_000);
    const { version, ...rest } = JSON.parse(await answerOf(sample(), { run: async () => ({ ...checked, hints }) }));
    expect(rest).toEqual({ ...checked, hints: hints.slice(0, 2), hintsLeftOut: 2 });
  });
});
