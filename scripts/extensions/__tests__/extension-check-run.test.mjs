// One run of the extension check and its run states (cinatra#7011).

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { gzipSync } from "node:zlib";
import { createRequire } from "node:module";
import { posix } from "node:path";
import ts from "typescript";
import { builtInRules, checkExtensionFiles, loadTypeScriptParser } from "../../../packages/extensions/check/src/index.mjs";
import { readPackageTarball } from "../../../packages/extensions/check/src/read-tarball.mjs";
import { runExtensionCheck, RUN_TIME_LIMIT_MS } from "../../../packages/extensions/check/src/run-check.mjs";

const STOPPED = "stopped-after-20-seconds";

const fileList = (files) => Object.entries(files).map(([path, text]) => ({ path, bytes: Buffer.from(text) }));
const manifest = (cinatra) => JSON.stringify({ name: "@example-org/sample", version: "0.1.0", cinatra });
const connector = (more = {}) => fileList({ "package.json": manifest({ kind: "connector", ...more }) });
// Every code file of a skill is parsed.
const brokenCode = () => fileList({ "package.json": manifest({ kind: "skill" }), "src/index.ts": "export const = ;\n" });

// Rules that never end, both reached through a rule of the check.
const endlessRule = () => ({
  files: connector({ requestedHostPorts: ["db"] }),
  rules: { ...builtInRules(), hostPortNames: { has: () => { for (;;) { /* never ends */ } } } },
});
const endlessPattern = () => ({
  files: connector({ llmProvider: { abiVersion: 2, provider: `${"a".repeat(40)}!` } }),
  rules: { ...builtInRules(), llmProviderIdPattern: "^(a+)+$" },
});

/** The entry point with a parser of its own, loaded by `load`: the loaded parser is kept per module. */
async function withParser(load) {
  vi.resetModules();
  const rules = await import("../../../packages/extensions/check/src/conformance-rules.mjs");
  const run = await import("../../../packages/extensions/check/src/run-check.mjs");
  rules.setTypeScriptParserLoader(load);
  return run.runExtensionCheck;
}

describe("a run that was able to check", () => {
  it("answers every finding with rule, severity, file and message, in the order of the rules", async () => {
    const files = connector();
    const { findings } = checkExtensionFiles(files);
    const result = await runExtensionCheck(files);
    expect(result).toEqual({
      state: "checked",
      findings: findings.map((f) => ({ rule: f.rule, severity: f.severity === "advisory" ? "warning" : "error", file: f.file, message: f.detail })),
    });
    expect(new Set(result.findings.map((f) => f.severity))).toEqual(new Set(["warning", "error"]));
    for (const finding of result.findings) expect(finding.message).toEqual(expect.stringMatching(/\S/));
  });

  it("states the version the caller gives", async () => {
    const version = { number: 1, digest: "made-up" };
    expect((await runExtensionCheck(connector(), { version })).version).toEqual(version);
    expect(await runExtensionCheck(connector())).not.toHaveProperty("version");
  });

  it("runs the rules for a submission only when asked", async () => {
    const files = fileList({ "package.json": JSON.stringify({ name: "@example-org/sample", scripts: { postinstall: "node made-up.js" }, cinatra: { kind: "connector" } }) });
    const installScripts = async (options) => (await runExtensionCheck(files, options)).findings.filter((f) => f.rule === "install.lifecycle-script");
    expect(await installScripts({})).toEqual([]);
    expect((await installScripts({ submission: true })).map((f) => [f.severity, f.file])).toEqual([["error", "package.json"]]);
  });

  it("takes a function that reads the tarball", async () => {
    const files = connector();
    expect(await runExtensionCheck(async () => files)).toEqual(await runExtensionCheck(files));
  });

  it("answers a list with a path that is no plain path by the findings about the list", async () => {
    const result = await runExtensionCheck(fileList({ "../package.json": "{}" }), { submission: true });
    expect(result.state).toBe("checked");
    expect(result.findings.map((f) => f.rule)).toEqual(["files.unsafe-path"]);
  });
});

describe("a fault of the package is checked, with one error", () => {
  it.each([
    ["a code file that does not parse", brokenCode(), /src\/index\.ts does not parse/],
    ["no package.json", fileList({ "README.md": "# Sample\n" }), /no package\.json/],
    ["a package.json that does not parse", fileList({ "package.json": "{" }), /package\.json does not parse/],
  ])("%s", async (_label, files, message) => {
    const result = await runExtensionCheck(files, { submission: true });
    expect(result).toEqual({
      state: "checked",
      findings: [{ rule: "check.package-unreadable", severity: "error", file: "", message: expect.stringMatching(message) }],
    });
  });

  it("a deeper package.json that only the rules for a submission read", async () => {
    const files = [...connector(), ...fileList({ "vendor/package.json": "{" })];
    expect((await runExtensionCheck(files)).findings.map((f) => f.rule)).not.toContain("check.package-unreadable");
    const result = await runExtensionCheck(files, { submission: true });
    const own = (await runExtensionCheck(files)).findings;
    expect(own.length).toBeGreaterThan(0);
    expect(result.findings).toEqual([...own, { rule: "check.package-unreadable", severity: "error", file: "", message: expect.stringMatching(/vendor\/package\.json/) }]);
  });

  it("a tarball the reader refuses", async () => {
    const result = await runExtensionCheck(() => readPackageTarball(gzipSync(Buffer.from("no archive"))));
    expect(result).toEqual({
      state: "checked",
      findings: [{ rule: "archive.invalid-archive", severity: "error", file: "", message: expect.stringMatching(/\S/) }],
    });
  });
});

describe("a file nested too deeply to be walked is a fault of the package", () => {
  const depth = 100_000;
  const deepCode = () => fileList({ "package.json": manifest({ kind: "skill" }), "src/index.ts": `export const a = ${"(".repeat(depth)}1${")".repeat(depth)};\n` });
  const deepFlow = () => fileList({ "package.json": manifest({ kind: "agent" }), "cinatra/oas.json": `${'{"a":'.repeat(depth)}1${"}".repeat(depth)}` });

  it.each([
    ["a code file", deepCode],
    ["cinatra/oas.json", deepFlow],
  ])("%s", async (_label, make) => {
    const before = await runExtensionCheck(brokenCode());
    const result = await runExtensionCheck(make(), { submission: true });
    expect(result.state).toBe("checked");
    expect(result.findings.at(-1)).toEqual({ rule: "check.package-unreadable", severity: "error", file: "", message: "A file is nested too deeply to be checked." });
    // The next run is not touched by it.
    expect(await runExtensionCheck(brokenCode())).toEqual(before);
    expect((await runExtensionCheck(connector())).findings.map((f) => f.rule)).not.toContain("check.package-unreadable");
  });
});

describe("a fault of the check is could-not-run, never an empty list", () => {
  it.each([
    ["is missing", () => { throw Object.assign(new Error("made-up"), { code: "MODULE_NOT_FOUND" }); }],
    ["is not a parser", () => ({})],
    ["fails while it parses", () => ({ ...ts, createSourceFile: () => { throw new TypeError("made-up"); } })],
  ])("the parser %s", async (_label, load) => {
    const run = await withParser(load);
    const result = await run(brokenCode());
    expect(result).toEqual({ state: "could-not-run", reason: expect.stringMatching(/\S/) });
    expect(result).not.toHaveProperty("findings");
  });

  it.each([
    ["the files cannot be read", async () => { throw new Error("made-up read error"); }],
    ["the list is no list", "made-up"],
    ["an entry has no bytes", [{ path: "package.json" }]],
  ])("%s", async (_label, files) => {
    const result = await runExtensionCheck(files, { submission: true });
    expect(result).toEqual({ state: "could-not-run", reason: expect.stringMatching(/\S/) });
  });
});

describe("a run past its time is stopped, never an empty list", () => {
  it.each([
    ["a rule that never ends", endlessRule],
    ["a pattern that backtracks without end", endlessPattern],
  ])("%s", async (_label, make) => {
    const { files, rules } = make();
    const started = performance.now();
    const result = await runExtensionCheck(files, { rules, timeoutMs: 500 });
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(result).toEqual({ state: STOPPED, reason: expect.stringMatching(/\S/) });
    // The next run is not touched by the stop.
    expect((await runExtensionCheck(files)).state).toBe("checked");
  });

  it("the limit is 20 seconds when the caller names none", { timeout: 60_000 }, async () => {
    expect(RUN_TIME_LIMIT_MS).toBe(20_000);
    const { files, rules } = endlessPattern();
    const started = performance.now();
    expect(await runExtensionCheck(files, { rules })).toEqual({ state: STOPPED, reason: "The check did not finish within 20 seconds." });
    expect(performance.now() - started).toBeGreaterThan(19_000);
  });

  it("a reading of the files that does not end", async () => {
    const result = await runExtensionCheck(() => new Promise(() => {}), { timeoutMs: 200 });
    expect(result).toEqual({ state: STOPPED, reason: expect.stringMatching(/\S/) });
  });
});

describe("an outcome that arrives after the time is stopped, whatever it is", () => {
  // The clock of the run is moved by hand, so no test depends on how fast the host is.
  let clock = 0;
  beforeEach(() => {
    clock = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  // The clock is the test's, but the timer and the stop of the rules are real and
  // get the time that is left by that clock: the limit is far above what they need.
  const limit = 60_000;
  const late = () => {
    clock += limit + 100;
  };
  const refusal = () => Object.assign(new Error("made-up refusal"), { name: "TarballError", code: "made-up" });
  const stopped = { state: STOPPED, reason: "The check did not finish within 60 seconds." };

  const readers = [
    ["a list", () => connector()],
    ["a refusal of the tarball reader", () => { throw refusal(); }],
    ["a range error", () => { throw new RangeError("made-up"); }],
    ["another error", () => { throw new Error("made-up"); }],
  ];

  it.each(readers)("a reader that works past the time and then gives %s", async (_label, outcome) => {
    const reader = async () => {
      late();
      return outcome();
    };
    expect(await runExtensionCheck(reader, { timeoutMs: limit })).toEqual(stopped);
  });

  it.each(readers)("a reader whose answer comes late, before the timer fires, with %s", async (_label, outcome) => {
    const reader = () =>
      new Promise((resolve, reject) => {
        setImmediate(() => {
          late();
          try {
            resolve(outcome());
          } catch (error) {
            reject(error);
          }
        });
      });
    expect(await runExtensionCheck(reader, { timeoutMs: limit })).toEqual(stopped);
  });

  it.each([
    ["while time is left", 150, [50]],
    ["until the time is up", 300, []],
  ])("a reader that works %s and then waits without end is waited for only as long as is left", async (_label, worked, waits) => {
    const timer = vi.spyOn(globalThis, "setTimeout");
    const reader = () => {
      clock += worked;
      return new Promise(() => {});
    };
    expect(await runExtensionCheck(reader, { timeoutMs: 200 })).toEqual({ state: STOPPED, reason: "The check did not finish within 0.2 seconds." });
    expect(timer.mock.calls.map(([, ms]) => ms)).toEqual(waits);
  });

  it.each([
    ["ends", () => true],
    ["ends with a range error", () => { throw new RangeError("made-up"); }],
    ["ends with another error", () => { throw new Error("made-up"); }],
  ])("a rule that %s just after the time", async (_label, outcome) => {
    const rules = { ...builtInRules(), hostPortNames: { has: () => { late(); return outcome(); } } };
    expect(await runExtensionCheck(connector({ requestedHostPorts: ["db"] }), { rules, timeoutMs: limit })).toEqual(stopped);
  });

  // Only the rules for a submission read a deeper package.json, so the read of it
  // is the moment inside them at which the clock is moved.
  it.each([
    ["ends", () => {}],
    ["fails", () => { throw new Error("made-up"); }],
  ])("the rules for a submission: one that %s just after the time", async (_label, outcome) => {
    const marker = '{"name":"read-by-the-submission-rules"}';
    const parse = JSON.parse;
    let reached = false;
    vi.spyOn(JSON, "parse").mockImplementation((text, ...rest) => {
      if (text === marker) {
        reached = true;
        late();
        outcome();
      }
      return parse(text, ...rest);
    });
    const files = [...connector(), ...fileList({ "vendor/package.json": marker })];
    expect(await runExtensionCheck(files, { submission: true, timeoutMs: limit })).toEqual(stopped);
    expect(reached).toBe(true);
  });

  it.each([
    ["loads", () => ts],
    ["fails to load", () => { throw new Error("made-up"); }],
  ])("a parser that %s after the time, and the files are not read", async (_label, outcome) => {
    const run = await withParser(() => {
      late();
      return outcome();
    });
    const reader = vi.fn(async () => connector());
    expect(await run(reader, { timeoutMs: limit })).toEqual(stopped);
    expect(reader).not.toHaveBeenCalled();
  });

  it.each([
    ["findings", connector, "checked"],
    ["a refusal of the tarball reader", () => { throw refusal(); }, "checked"],
    ["another error", () => { throw new Error("made-up"); }, "could-not-run"],
  ])("a run inside the time still answers %s", async (_label, outcome, state) => {
    const reader = async () => {
      clock += limit - 10_000;
      return outcome();
    };
    expect((await runExtensionCheck(reader, { timeoutMs: limit })).state).toBe(state);
  });
});

describe("a run that was ended inside the parser leaves the next one as it was", () => {
  const skill = (code) => fileList({ "package.json": manifest({ kind: "skill" }), "src/index.ts": code });
  // Valid, and refused by a parser that an ended parse has touched: an arrow where
  // the ended parse had a bracket, and a line that starts with `*`.
  const good = [skill("(a, b) => 1;\n"), skill("const x = (2\n* 3);\n")];
  const goodRuns = async () => Promise.all(good.map((files) => runExtensionCheck(files)));
  const refuses = (parser) => ["(a, b) => 1;\n", "const x = (2\n* 3);\n"].filter((code) => parser.createSourceFile("a.ts", code, parser.ScriptTarget.Latest, true).parseDiagnostics.length > 0);
  const parsersKept = () => {
    const require = createRequire(import.meta.url);
    return Object.keys(require.cache).filter((key) => key.endsWith(`${posix.sep}typescript${posix.sep}lib${posix.sep}typescript.js`)).length;
  };

  it.each([
    ["brackets", `(a, b);\n${"(".repeat(100_000)}1${")".repeat(100_000)};\n`],
    ["a type in a comment", `/** @type {${"(".repeat(100_000)}1${")".repeat(100_000)}} */\nlet a;\n`],
  ])("by running out of stack in %s", async (_label, code) => {
    const clean = await goodRuns();
    for (const result of clean) expect(result.findings.map((f) => f.rule)).not.toContain("check.package-unreadable");
    const used = loadTypeScriptParser();
    expect((await runExtensionCheck(skill(code))).findings.at(-1).message).toMatch(/nested too deeply/);
    // The next runs first: a parse of our own on the old parser would repair a part of it.
    expect(await goodRuns()).toEqual(clean);
    // The ended parse did touch the parser of that run.
    expect(refuses(used)).not.toEqual([]);
  });

  /** Runs `code` with limits that double until one ends it inside the parser; gives the parser it touched. */
  async function stopInParser(code) {
    for (let timeoutMs = 5; timeoutMs <= 10_000; timeoutMs *= 2) {
      const used = loadTypeScriptParser();
      const { state } = await runExtensionCheck(skill(code), { timeoutMs });
      if (state === "checked") break;
      if (refuses(used).length > 0) return used;
    }
    return null;
  }

  // Nearly all the time of its parse is spent inside the type in the comment.
  const longType = `/** @type {[${"A, ".repeat(300_000)}A]} */\nlet a;\n`;

  it("by the time limit", { timeout: 60_000 }, async () => {
    const clean = await goodRuns();
    const used = await stopInParser(longType);
    expect(used).not.toBeNull();
    expect(loadTypeScriptParser()).not.toBe(used);
    expect(await goodRuns()).toEqual(clean);
  });

  it("ten times in a row, and one parser is kept", { timeout: 120_000 }, async () => {
    const clean = await goodRuns();
    for (let i = 0; i < 10; i += 1) expect(await stopInParser(longType)).not.toBeNull();
    expect(await goodRuns()).toEqual(clean);
    expect(parsersKept()).toBe(1);
  });

  it("a parser dropped while the files are read is loaded again before the rules", async () => {
    vi.resetModules();
    const rules = await import("../../../packages/extensions/check/src/conformance-rules.mjs");
    const run = await import("../../../packages/extensions/check/src/run-check.mjs");
    let loads = 0;
    rules.setTypeScriptParserLoader(() => {
      loads += 1;
      if (loads > 1) throw new Error("made-up");
      return ts;
    });
    const result = await run.runExtensionCheck(async () => {
      rules.forgetTypeScriptParser();
      return good[0];
    });
    expect(result).toEqual({ state: "could-not-run", reason: expect.stringMatching(/cannot load the TypeScript parser/) });
  });
});

describe("a limit that no timer and no stop can take is could-not-run", () => {
  it.each([Number.NaN, Infinity, -Infinity, 0, -1, 2_147_483_648, 4_294_967_296, "200", null])("%s", async (timeoutMs) => {
    const reader = vi.fn(async () => connector());
    const result = await runExtensionCheck(reader, { timeoutMs });
    expect(result).toEqual({ state: "could-not-run", reason: expect.stringMatching(/timeoutMs/) });
    expect(reader).not.toHaveBeenCalled();
  });

  it("the largest limit a timer takes is a limit", async () => {
    expect((await runExtensionCheck(async () => connector(), { timeoutMs: 2_147_483_647 })).state).toBe("checked");
  });
});

describe("what is not a fault of the package is not called one", () => {
  afterEach(() => vi.restoreAllMocks());
  const allocation = () => new RangeError("Array buffer allocation failed");

  it.each([
    ["a range error of a rule that is not the stack running out", () => [connector({ requestedHostPorts: ["db"] }), { rules: { ...builtInRules(), hostPortNames: { has: () => { throw allocation(); } } } }]],
    ["a range error from the bytes of the list", () => [[{ path: "package.json", get bytes() { throw allocation(); } }], {}]],
    ["a range error of the reader", () => [async () => { throw allocation(); }, {}]],
  ])("%s", async (_label, make) => {
    expect(await runExtensionCheck(...make())).toEqual({ state: "could-not-run", reason: "Array buffer allocation failed" });
  });

  const unreadableValue = (key) => Object.defineProperty({}, key, { get: () => { throw new Error("made-up"); } });

  it.each([
    ["the reader rejects with a value whose name cannot be read", () => [async () => Promise.reject(unreadableValue("name")), {}]],
    ["a rule throws a value whose code cannot be read", () => [connector({ requestedHostPorts: ["db"] }), { rules: { ...builtInRules(), hostPortNames: { has: () => { throw unreadableValue("code"); } } } }]],
  ])("%s", async (_label, make) => {
    expect((await runExtensionCheck(...make())).state).toBe("could-not-run");
  });

  it("an error that cannot be written as text", async () => {
    const result = await runExtensionCheck(() => Promise.reject(Object.create(null)));
    expect(result).toEqual({ state: "could-not-run", reason: expect.stringMatching(/\S/) });
  });

  it("the stack running out in the rules for a submission keeps the findings of the other rules", async () => {
    const files = [...connector(), ...fileList({ "vendor/read-by-the-submission-rules": "" })];
    const own = (await runExtensionCheck(files)).findings;
    expect(own.length).toBeGreaterThan(0);
    const basename = posix.basename;
    vi.spyOn(posix, "basename").mockImplementation((path, ...rest) => {
      if (path === "vendor/read-by-the-submission-rules") throw new RangeError("Maximum call stack size exceeded");
      return basename(path, ...rest);
    });
    expect((await runExtensionCheck(files, { submission: true })).findings).toEqual([...own, { rule: "check.package-unreadable", severity: "error", file: "", message: "A file is nested too deeply to be checked." }]);
  });

  it("the timer of a reader that answers is taken down", async () => {
    const set = vi.spyOn(globalThis, "setTimeout");
    const clear = vi.spyOn(globalThis, "clearTimeout");
    await runExtensionCheck(async () => connector());
    expect(set).toHaveBeenCalledTimes(1);
    expect(clear).toHaveBeenCalledWith(set.mock.results[0].value);
  });
});
