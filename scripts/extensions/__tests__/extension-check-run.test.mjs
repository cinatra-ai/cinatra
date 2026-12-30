// One run of the extension check and its run states (cinatra#7011).

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { gzipSync } from "node:zlib";
import { createRequire } from "node:module";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHook } from "node:async_hooks";
import { posix } from "node:path";
import vm from "node:vm";
import ts from "typescript";
import { Header } from "tar";
import { applyConnectorKnownFindingsFloor, builtInRules, checkExtensionFiles, isInScope, loadTypeScriptParser, modelFactsOf, partitionAgainstBaseline } from "../../../packages/extensions/check/src/index.mjs";
import { FIXES, formatFindings } from "../../../packages/extensions/check/src/result.mjs";
import { checkSubmissionFiles } from "../../../packages/extensions/check/src/submission-rules.mjs";
import { readPackageTarball, TarballError } from "../../../packages/extensions/check/src/read-tarball.mjs";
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

/** A package tarball of the list `files`, as a packer writes one. */
function packed(files) {
  const entries = files.map(({ path, bytes }) => {
    const header = new Header({ path: `package/${path}`, type: "File", size: bytes.length });
    header.encode();
    return Buffer.concat([header.block, bytes, Buffer.alloc((512 - (bytes.length % 512)) % 512)]);
  });
  return gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));
}

/** The entry point with a parser of its own, loaded by `load`: the loaded parser is kept per module. */
async function withParser(load) {
  vi.resetModules();
  const rules = await import("../../../packages/extensions/check/src/conformance-rules.mjs");
  const run = await import("../../../packages/extensions/check/src/run-check.mjs");
  rules.setTypeScriptParserLoader(load);
  return run.runExtensionCheck;
}

describe("a run that was able to check", () => {
  it("answers the findings of the rules in the result form, each with its fix", async () => {
    const files = connector();
    const result = await runExtensionCheck(files);
    expect(result).toEqual({ state: "checked", findings: formatFindings(checkExtensionFiles(files).findings) });
    expect(new Set(result.findings.map((f) => f.severity))).toEqual(new Set(["warning", "error"]));
    for (const finding of result.findings) {
      expect(finding.message).toEqual(expect.stringMatching(/\S/));
      expect(finding.fix).toBe(FIXES[finding.rule]);
    }
  });

  it("states the version the caller gives", async () => {
    const version = { number: 1, digest: "made-up" };
    expect(await runExtensionCheck(connector(), { version })).toMatchObject({ state: "checked", version });
    const bare = await runExtensionCheck(connector());
    expect(bare.state).toBe("checked");
    expect(bare).not.toHaveProperty("version");
    expect(await runExtensionCheck(undefined, { version })).toMatchObject({ state: "could-not-run", version });
    expect(await runExtensionCheck(() => new Promise(() => {}), { version, timeoutMs: 50 })).toMatchObject({ state: STOPPED, version });
  });

  it("runs the rules for a submission only when asked", async () => {
    const files = fileList({ "package.json": JSON.stringify({ name: "@example-org/sample", scripts: { postinstall: "node made-up.js" }, cinatra: { kind: "connector" } }) });
    const installScripts = async (options) => {
      const result = await runExtensionCheck(files, options);
      expect(result.state).toBe("checked");
      return result.findings.filter((f) => f.rule === "install.lifecycle-script");
    };
    expect(await installScripts({})).toEqual([]);
    expect((await installScripts({ submission: true })).map((f) => [f.severity, f.file])).toEqual([["error", "package.json"]]);
  });

  it("takes a function that reads a packed tarball, with the findings of the list itself", async () => {
    // In the order of their paths, as the reader gives them.
    const files = fileList({
      "README.md": "# Sample\n",
      "package.json": JSON.stringify({ name: "@example-org/sample", scripts: { postinstall: "node made-up.js" }, cinatra: { kind: "connector" } }),
      "src/index.ts": "export const a = 1;\n",
    });
    const direct = await runExtensionCheck(files, { submission: true });
    expect(direct.state).toBe("checked");
    expect(direct.findings.map((f) => f.rule)).toContain("install.lifecycle-script");
    const input = packed(files);
    expect(await runExtensionCheck(() => readPackageTarball(input), { submission: true })).toEqual(direct);
  });

  it("answers a list with a path that is no plain path by the findings about the list", async () => {
    const result = await runExtensionCheck(fileList({ "../package.json": "{}" }), { submission: true });
    expect(result.state).toBe("checked");
    expect(result.findings.map((f) => f.rule)).toEqual(["files.unsafe-path"]);
  });
});

describe("an entry of the list in another form is not read as other bytes", () => {
  const elf = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 0]);
  const whole = () => new Uint8Array(elf).buffer;
  const list = (bytes, path = "made-up.bin") => [...connector(), { path, bytes }];

  it.each([
    ["a DataView", () => new DataView(whole())],
    ["an ArrayBuffer", whole],
    ["a typed array of wider numbers", () => new Uint16Array(whole())],
    ["a text", () => "made-up"],
    ["a list of numbers", () => [...elf]],
    ["nothing", () => null],
  ])("%s", async (_label, make) => {
    for (const submission of [true, false]) {
      expect(await runExtensionCheck(list(make()), { submission })).toEqual({ state: "could-not-run", reason: "the content of made-up.bin is no Uint8Array." });
    }
  });

  it("a part of a larger buffer is read as its own bytes", async () => {
    const bytes = new Uint8Array(new Uint8Array([120, 120, ...elf, 121]).buffer, 2, elf.length);
    const result = await runExtensionCheck(list(bytes), { submission: true });
    expect(result.findings.filter((f) => f.rule === "install.machine-code").map((f) => f.file)).toEqual(["made-up.bin"]);
  });

  it("a path that is no text", async () => {
    expect(await runExtensionCheck(list(elf, 5))).toEqual({ state: "could-not-run", reason: "a path in the file list is no text." });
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
      findings: [{ rule: "check.package-unreadable", severity: "error", message: expect.stringMatching(message), fix: FIXES["check.package-unreadable"] }],
    });
  });

  it("a deeper package.json that only the rules for a submission read", async () => {
    const files = [...connector(), ...fileList({ "vendor/package.json": "{" })];
    const without = await runExtensionCheck(files);
    expect(without.state).toBe("checked");
    expect(without.findings.map((f) => f.rule)).not.toContain("check.package-unreadable");
    const result = await runExtensionCheck(files, { submission: true });
    const own = without.findings;
    expect(own.length).toBeGreaterThan(0);
    expect(result.state).toBe("checked");
    expect(result.findings).toEqual([{ rule: "check.package-unreadable", severity: "error", message: expect.stringMatching(/vendor\/package\.json/), fix: FIXES["check.package-unreadable"] }, ...own]);
  });

  it("a tarball the reader refuses", async () => {
    const result = await runExtensionCheck(() => readPackageTarball(gzipSync(Buffer.from("no archive"))));
    expect(result).toEqual({
      state: "checked",
      findings: [{ rule: "archive.invalid-archive", severity: "error", message: expect.stringMatching(/\S/), fix: FIXES["archive.invalid-archive"] }],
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
    expect(before.state).toBe("checked");
    const result = await runExtensionCheck(make(), { submission: true });
    expect(result.state).toBe("checked");
    expect(result.findings[0]).toEqual({ rule: "check.package-unreadable", severity: "error", message: "A file is nested too deeply to be checked.", fix: FIXES["check.package-unreadable"] });
    // The next run is not touched by it.
    expect(await runExtensionCheck(brokenCode())).toEqual(before);
    const next = await runExtensionCheck(connector());
    expect(next.state).toBe("checked");
    expect(next.findings.map((f) => f.rule)).not.toContain("check.package-unreadable");
  });
});

describe("an export nested too deeply to be resolved", () => {
  it("is never dropped in silence", { timeout: 120_000 }, async () => {
    const nested = (depth) => `{"name":"@example-org/sample","version":"0.1.0","cinatra":{"kind":"skill"},"exports":{"./setup-page":${'{"default":'.repeat(depth)}"./x.mjs"${"}".repeat(depth)}}}`;
    const outcomes = new Set();
    // The depth at which the resolution runs out of stack differs from host to host: all are tried.
    for (let depth = 250; depth <= 20_000; depth += 250) {
      const result = await runExtensionCheck(fileList({ "package.json": nested(depth) }));
      const rules = result.findings.map((f) => f.rule);
      const found = rules.includes("roles.setup-page-export-outside-connector");
      const outcome = found ? "the finding" : rules.includes("check.package-unreadable") ? "unreadable" : `nothing at depth ${depth}`;
      outcomes.add(outcome);
    }
    expect([...outcomes].sort()).toEqual(["the finding", "unreadable"]);
  });
});

describe("a fault of the check is could-not-run, never an empty list", () => {
  it.each([
    ["is missing", () => { throw Object.assign(new Error("made-up"), { code: "MODULE_NOT_FOUND" }); }, /cannot load the TypeScript parser .*MODULE_NOT_FOUND/],
    ["is not a parser", () => ({}), /carries no createSourceFile/],
    ["fails while it parses", () => ({ ...ts, createSourceFile: () => { throw new TypeError("made-up"); } }), /^made-up$/],
  ])("the parser %s", async (_label, load, reason) => {
    const run = await withParser(load);
    const result = await run(brokenCode());
    expect(result).toEqual({ state: "could-not-run", reason: expect.stringMatching(reason) });
    expect(result).not.toHaveProperty("findings");
  });

  it.each([
    ["the files cannot be read", async () => { throw new Error("made-up read error"); }, /^made-up read error$/],
    ["the list is no list", "made-up", /^The files must be given as a list, or by a function that gives one\.$/],
    ["an entry has no bytes", [{ path: "package.json" }], /^the content of package\.json is no Uint8Array\.$/],
  ])("%s", async (_label, files, reason) => {
    const result = await runExtensionCheck(files, { submission: true });
    expect(result).toEqual({ state: "could-not-run", reason: expect.stringMatching(reason) });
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
    const took = performance.now() - started;
    expect(took).toBeGreaterThan(400);
    expect(took).toBeLessThan(5_000);
    expect(result).toEqual({ state: STOPPED, reason: "The check did not finish within 0.5 seconds." });
    // Without the endless part the same files are checked, so it was that part
    // that ran out the time; and the next run is not touched by the stop.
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
    expect(result).toEqual({ state: STOPPED, reason: "The check did not finish within 0.2 seconds." });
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
  const refusal = () => new TarballError("made-up", "made-up refusal");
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
  ])("a parser that %s after the time", async (_label, outcome) => {
    const load = vi.fn(() => {
      late();
      return outcome();
    });
    const run = await withParser(load);
    expect(await run(connector(), { timeoutMs: limit })).toEqual(stopped);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["findings", connector, { state: "checked", findings: expect.arrayContaining([expect.objectContaining({ file: "cinatra/config.json" })]) }],
    ["a refusal of the tarball reader", () => { throw refusal(); }, { state: "checked", findings: [{ rule: "archive.made-up", severity: "error", message: "made-up refusal", fix: expect.any(String) }] }],
    ["another error", () => { throw new Error("made-up"); }, { state: "could-not-run", reason: "made-up" }],
  ])("a run inside the time still answers %s", async (_label, outcome, expected) => {
    const reader = async () => {
      clock += limit - 10_000;
      return outcome();
    };
    expect(await runExtensionCheck(reader, { timeoutMs: limit })).toEqual(expected);
  });
});

describe("a run that was ended inside the parser leaves the next one as it was", () => {
  const skill = (code) => fileList({ "package.json": manifest({ kind: "skill" }), "src/index.ts": code });
  // Valid, and refused by a parser that an ended parse has touched: an arrow where
  // the ended parse had a bracket, and a line that starts with `*`.
  const good = [skill("(a, b) => 1;\n"), skill("const x = (2\n* 3);\n")];
  const goodRuns = async () => Promise.all(good.map((files) => runExtensionCheck(files)));
  /** The answers of the good packages, each checked and none unreadable. */
  const cleanRuns = async () => {
    const results = await goodRuns();
    for (const result of results) {
      expect(result.state).toBe("checked");
      expect(result.findings.map((f) => f.rule)).not.toContain("check.package-unreadable");
    }
    return results;
  };
  const refuses = (parser) => ["(a, b) => 1;\n", "const x = (2\n* 3);\n"].filter((code) => parser.createSourceFile("a.ts", code, parser.ScriptTarget.Latest, true).parseDiagnostics.length > 0);
  const parsersKept = () => {
    const require = createRequire(import.meta.url);
    return Object.keys(require.cache).filter((key) => /[\\/]typescript[\\/]lib[\\/]typescript\.js$/.test(key)).length;
  };

  it.each([
    ["brackets", `(a, b);\n${"(".repeat(100_000)}1${")".repeat(100_000)};\n`],
    ["a type in a comment", `/** @type {${"(".repeat(100_000)}1${")".repeat(100_000)}} */\nlet a;\n`],
  ])("by running out of stack in %s", async (_label, code) => {
    const clean = await cleanRuns();
    const used = loadTypeScriptParser();
    const ended = await runExtensionCheck(skill(code));
    expect(ended.state).toBe("checked");
    expect(ended.findings[0].message).toBe("A file is nested too deeply to be checked.");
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
      // Only the stop by the limit counts: another answer could end a parse too.
      expect(state).toBe(STOPPED);
      if (refuses(used).length > 0) return used;
    }
    return null;
  }

  // Nearly all the time of its parse is spent inside the type in the comment.
  const longType = `/** @type {[${"A, ".repeat(300_000)}A]} */\nlet a;\n`;

  it("by the time limit", { timeout: 60_000 }, async () => {
    const clean = await cleanRuns();
    const used = await stopInParser(longType);
    expect(used).not.toBeNull();
    expect(loadTypeScriptParser()).not.toBe(used);
    expect(await goodRuns()).toEqual(clean);
  });

  it("ten times in a row, and one parser is kept", { timeout: 120_000 }, async () => {
    const clean = await cleanRuns();
    for (let i = 0; i < 10; i += 1) expect(await stopInParser(longType)).not.toBeNull();
    expect(await goodRuns()).toEqual(clean);
    expect(parsersKept()).toBe(1);
  });
});

describe("what the caller passes as the list is not the package's fault", () => {
  const noList = "The files must be given as a list, or by a function that gives one.";
  const looping = () => [{ path: "package.json", get bytes() { return this.bytes; } }];

  it.each([
    ["no list", undefined, noList],
    ["an object", {}, noList],
    ["a reader that gives nothing", async () => undefined, noList],
    ["a reader that gives a text", async () => "made-up", noList],
    ["an entry that is nothing", [null], "Cannot read properties of null (reading 'path')"],
    ["a stack that runs out while the list is copied", looping(), "Maximum call stack size exceeded"],
    ["an error of the reader that is only named like a refusal", async () => { throw Object.assign(new Error("made-up"), { name: "TarballError" }); }, "made-up"],
  ])("%s", async (_label, files, reason) => {
    expect(await runExtensionCheck(files)).toEqual({ state: "could-not-run", reason });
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

  it("the stack running out in the rules for a submission keeps the findings of the other rules", async () => {
    const files = [...connector(), ...fileList({ "vendor/read-by-the-submission-rules": "" })];
    const without = await runExtensionCheck(files);
    expect(without.state).toBe("checked");
    const own = without.findings;
    expect(own.length).toBeGreaterThan(0);
    const basename = posix.basename;
    vi.spyOn(posix, "basename").mockImplementation((path, ...rest) => {
      if (path === "vendor/read-by-the-submission-rules") throw new RangeError("Maximum call stack size exceeded");
      return basename(path, ...rest);
    });
    const result = await runExtensionCheck(files, { submission: true });
    expect(result.state).toBe("checked");
    expect(result.findings).toEqual([{ rule: "check.package-unreadable", severity: "error", message: "A file is nested too deeply to be checked.", fix: FIXES["check.package-unreadable"] }, ...own]);
  });

  it("the timer of a reader that answers is taken down", async () => {
    const set = vi.spyOn(globalThis, "setTimeout");
    const clear = vi.spyOn(globalThis, "clearTimeout");
    expect((await runExtensionCheck(async () => connector())).state).toBe("checked");
    expect(set).toHaveBeenCalledTimes(1);
    expect(clear).toHaveBeenCalledWith(set.mock.results[0].value);
  });
});

describe("a value of a package file that is no text is read as empty", () => {
  // Such an object cannot be turned into a text or a key.
  const NO_TEXT = () => ({ toString: 1, valueOf: 1 });
  const files = (pkg, more = {}) => fileList({ "package.json": JSON.stringify(pkg), ...Object.fromEntries(Object.entries(more).map(([path, value]) => [path, typeof value === "string" ? value : JSON.stringify(value)])) });
  const named = (cinatra, more = {}) => ({ name: "@example-org/sample", version: "0.1.0", cinatra, ...more });
  const assistant = { assistant: { abiVersion: 1 } };
  const dependency = (kind) => [{ packageName: "@example-org/other", edgeType: "runtime", requirement: "required", versionConstraint: { kind, range: "^1.0.0" } }];

  it.each([
    ["the name of an agent with a flow", (value) => files(named({ kind: "agent" }, { name: value }), { "cinatra/oas.json": {} }), "manifest.license-missing"],
    ["the name of an artifact with a type claim", (value) => files(named({ kind: "artifact", artifact: { objectTypes: [] } }, { name: value })), "manifest.artifact-descriptor-invalid"],
    ["the name of an artifact with a display and no exports", (value) => files(named({ kind: "artifact", artifact: { ui: { abiVersion: 1, renderers: { detail: { entry: "./src/view.ts" } } } } }, { name: value }), { "src/view.ts": "export const a = 1;\n" }), "manifest.artifact-ui-exports-missing"],
    ["the kind of a version constraint", (value) => files(named({ kind: "connector", dependencies: dependency(value) })), "manifest.dependencies-malformed"],
    ["a requested host port of an assistant", (value) => files(named({ kind: "connector", requestedHostPorts: [value] }), { "cinatra/config.json": assistant }), "manifest.requested-host-ports-unknown"],
  ])("%s", async (_label, make, rule) => {
    const where = async (value) => {
      const result = await runExtensionCheck(make(value), { submission: true });
      expect(result.state).toBe("checked");
      return result.findings.map((f) => `${f.rule} ${f.file}`);
    };
    // Every finding that an empty text gets, and no other.
    const empty = await where("");
    expect(empty).toContain(`${rule} package.json`);
    expect(empty.length).toBeGreaterThan(1);
    expect(await where(NO_TEXT())).toEqual(empty);
  });

  const hard = (rule) => [{ rule, severity: "error", file: "package.json", detail: "d" }];

  it("the name in the known findings of a connector", () => {
    const rule = "env-ban.direct-process-env-access";
    const out = applyConnectorKnownFindingsFloor(named({ kind: "connector" }, { name: NO_TEXT() }), hard(rule), { [`:package.json:${rule}`]: "made-up" });
    expect(out.floored.map((f) => f.floorKey)).toEqual([`:package.json:${rule}`]);
    expect(out.findings).toEqual([]);
  });

  it("the name a recorded baseline is asked for", () => {
    const out = partitionAgainstBaseline(NO_TEXT(), hard("made-up"), { "": { "made-up::package.json": "made-up" } }, false, "b");
    expect(out.known).toHaveLength(1);
    expect(out.blocking).toEqual([]);
  });

  it("a declared library of a model", () => {
    const pkg = named({ kind: "connector", llmProvider: {}, serverExternalPackages: [NO_TEXT(), "made-up"] }, { dependencies: { "": "1", "made-up": "1" } });
    expect(modelFactsOf(pkg, [], () => "").libraries).toEqual(["made-up"]);
  });

  it("an entry of the files field", () => {
    expect(isInScope("src/a.ts", [NO_TEXT(), null, "src"])).toBe(true);
    expect(isInScope("src/a.ts", [NO_TEXT()])).toBe(false);
  });

  // A fixed sweep: each place of these packages gets each of these values once.
  const full = (kind, exported) => ({
    "package.json": named(
      {
        kind, sdkAbiRange: "^2.26.0", apiVersion: "1", serverEntry: "./src/index.ts", logo: "cinatra/logo.svg", uiSurface: "schema-config", requestedHostPorts: ["db"],
        dependencies: dependency("semver-range"), tools: [{ name: "t", module: "./src/index.ts" }], fieldRenderers: [{ id: "a", component: "./src/index.ts" }],
        views: { abiVersion: 1, entries: [{ viewType: "example.view", entry: "./src/index.ts", propsApiVersion: 1 }] },
        llmProvider: { abiVersion: 2, provider: "x", defaultCapable: true, wizardEligible: true, capabilities: { media_input: {}, function_tools: {}, native_mcp: { status: "native" } } },
        llmRequirements: [{ preferredProvider: "x" }], webhooks: [{ id: "a", handler: "./src/index", factory: "x" }], category: { is: "x", label: "X", needsProvider: true },
        connectionKeys: ["a"], settingsOwner: "person", signInMethods: [{ id: "a" }], outsideSystem: { name: "x" },
        configSchema: { fields: [{ kind: "select", key: "b", label: "B", options: [{ value: "a", label: "A" }] }] },
        artifact: {
          objectTypes: [{ type: "@example-org/sample:thing", claim: "dedicated", dispositions: { projection: "raw" }, schema: { type: "object", "x-cinatra-record-address": "a" } }],
          ui: { abiVersion: 1, sdkAbiRange: "^2.26.0", renderers: { detail: { entry: "./src/index.ts", propsApiVersion: 1 } }, registryItems: [{ name: "a", entry: "./src/index.ts", type: "registry:ui", description: "d" }] },
        },
      },
      { license: "Apache-2.0", files: ["src"], ...(exported ? { exports: { ".": "./src/index.ts" } } : {}), dependencies: { a: "1" }, peerDependencies: { b: "1" }, scripts: { test: "x" } },
    ),
    "cinatra/config.json": { formatVersion: 1, access: { scope: { default: "workspace" } }, assistant: { abiVersion: 1, preferredTag: "a" } },
    "cinatra/oas.json": { component_type: "Flow", id: "f", name: "F", inputs: [{ title: "a" }], start_node: { $component_ref: "s" }, metadata: { cinatra: { produces: ["x"], contextSlots: [{ slotId: "a" }] } }, $referenced_components: { s: { component_type: "StartNode", metadata: { cinatra: { required: ["b"], hidden: ["c"] } } }, a: { component_type: "ApiNode", url: "x", data: { tool: "x", input: { name: "x" } } } } },
  });
  const places = (value, path = []) => (value === null || typeof value !== "object" ? [] : Object.entries(value).flatMap(([key, inner]) => [[...path, key], ...places(inner, [...path, key])]));
  // The places inside the files; a file that is no object is a fault of the package.
  const inside = (docs) => places(docs).filter((path) => path.length > 1);
  const VALUES = [NO_TEXT, () => null, () => 1, () => [NO_TEXT()]];
  const texts = { "README.md": "# Sample\n", "src/index.ts": "export const a = 1;\n" };

  it.each([
    ["agent", true],
    ["artifact", true],
    ["artifact", false],
    ["connector", true],
    ["skill", true],
  ])("every place of a %s package (exports: %s) is checked without a throw and answered with findings", { timeout: 60_000 }, async (kind, exported) => {
    const base = full(kind, exported);
    const thrown = [];
    // Which finding the rules give differs from place to place; only that there is one is claimed.
    const unanswered = [];
    const compiled = { path: "vendor/made-up.node", bytes: Buffer.from("made-up") };
    for (const path of inside(base)) {
      for (const make of VALUES) {
        const docs = structuredClone(base);
        const holder = path.slice(0, -1).reduce((at, key) => at[key], docs);
        holder[path.at(-1)] = make();
        const list = [...files(docs["package.json"], { ...texts, "cinatra/config.json": docs["cinatra/config.json"], "cinatra/oas.json": docs["cinatra/oas.json"] }), compiled];
        try {
          const rules = checkExtensionFiles(list).findings.map((f) => f.rule);
          const submitted = (await checkSubmissionFiles(list)).findings.map((f) => f.rule);
          if (rules.length === 0 || !submitted.includes("install.machine-code")) unanswered.push(path.join("."));
        } catch (error) {
          thrown.push(`${path.join(".")} = ${JSON.stringify(make())}: ${error.message}`);
        }
      }
    }
    expect(thrown).toEqual([]);
    expect(unanswered).toEqual([]);
  });
});

describe("the part of a run that the limit can end", () => {
  afterEach(() => vi.restoreAllMocks());

  it("makes no promise, so that its end leaves no rejection without a handler", async () => {
    let made = 0;
    let runs = 0;
    const hook = createHook({ init: (_id, type) => { if (type === "PROMISE") made += 1; } });
    const run = vm.Script.prototype.runInContext;
    vi.spyOn(vm.Script.prototype, "runInContext").mockImplementation(function (...args) {
      runs += 1;
      hook.enable();
      try {
        return run.apply(this, args);
      } finally {
        hook.disable();
      }
    });
    // A file that only the rules for a submission refuse.
    const files = [...connector(), ...fileList({ "vendor/package.json": "{" })];
    const result = await runExtensionCheck(files, { submission: true });
    expect(result.findings[0].message).toMatch(/vendor\/package\.json/);
    expect([runs, made]).toEqual([1, 0]);
  });
});

describe("what the tarball reader calls a damaged archive", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ["an ArrayBuffer", () => new ArrayBuffer(8)],
    ["a text", () => "made-up"],
    ["nothing", () => undefined],
  ])("is not %s given for the bytes", async (_label, make) => {
    await expect(readPackageTarball(make())).rejects.toThrow(TypeError);
    expect(await runExtensionCheck(() => readPackageTarball(make()))).toEqual({ state: "could-not-run", reason: "The archive must be given as bytes." });
  });

  it("is not an allocation that fails while it reads", async () => {
    const input = gzipSync(Buffer.alloc(1024, 1));
    const toString = Buffer.prototype.toString;
    vi.spyOn(Buffer.prototype, "toString").mockImplementation(function (...args) {
      if (this.length === 512 && this[0] === 1) throw new RangeError("Array buffer allocation failed");
      return toString.apply(this, args);
    });
    expect(await runExtensionCheck(() => readPackageTarball(input))).toEqual({ state: "could-not-run", reason: "Array buffer allocation failed" });
  });

  it.each([
    ["no gzip data", () => Buffer.from("made-up")],
    ["cut short", () => gzipSync(Buffer.alloc(1024)).subarray(0, 8)],
  ])("is compressed data that is %s", async (_label, make) => {
    const result = await runExtensionCheck(() => readPackageTarball(make()));
    expect(result.state).toBe("checked");
    expect(result.findings.map((f) => f.rule)).toEqual(["archive.invalid-archive"]);
  });
});

describe("what of the check package only the run module does", () => {
  const src = fileURLToPath(new URL("../../../packages/extensions/check/src/", import.meta.url));

  /** Whether `code` reaches the module cache of a loader, and whether it names `node:vm`. */
  function uses(code) {
    const sf = ts.createSourceFile("source.mjs", code, ts.ScriptTarget.Latest, true);
    const names = new Set(["require"]);
    const found = { cache: false, vm: false };
    const made = (node) => ts.isCallExpression(node) && node.expression.getText(sf) === "createRequire";
    // `require`, `module.require`, what `createRequire` gives and a name that holds it.
    const loader = (node) => made(node) || (ts.isIdentifier(node) && names.has(node.text)) || (ts.isPropertyAccessExpression(node) && node.name.text === "require");
    const visit = (node) => {
      if (ts.isVariableDeclaration(node) && node.initializer) {
        if (ts.isIdentifier(node.name) && loader(node.initializer)) names.add(node.name.text);
        const taken = ts.isObjectBindingPattern(node.name) ? node.name.elements.map((e) => (e.propertyName ?? e.name).getText(sf)) : [];
        if (taken.includes("cache") && loader(node.initializer)) found.cache = true;
      }
      if (ts.isPropertyAccessExpression(node) && node.name.text === "cache" && loader(node.expression)) found.cache = true;
      if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text === "cache" && loader(node.expression)) found.cache = true;
      if (ts.isStringLiteralLike(node) && /^(node:)?vm$/.test(node.text)) found.vm = true;
      ts.forEachChild(node, visit);
    };
    visit(sf);
    return found;
  }

  it("is to reach the loader's module cache and to load node:vm, in no other source", () => {
    const sources = readdirSync(src, { recursive: true }).map(String).filter((rel) => /\.[cm]?[jt]s$/.test(rel));
    expect(sources.length).toBeGreaterThan(10);
    const having = (what) => sources.filter((rel) => uses(readFileSync(join(src, rel), "utf8"))[what]);
    expect(having("cache")).toEqual(["run-check.mjs"]);
    expect(having("vm")).toEqual(["run-check.mjs"]);
  });

  it.each([
    "createRequire(import.meta.url).cache;",
    'createRequire(import.meta.url)["cache"];',
    'delete require.cache["a"];',
    "module.require.cache;",
    "const load = createRequire(import.meta.url);\ndelete load.cache[key];",
    "const { cache } = require;",
  ])("is seen: the cache in %j", (code) => {
    expect(uses(code).cache).toBe(true);
  });

  it.each(['import vm from "node:vm";', 'export * from "vm";', 'require("node:vm");', 'await import("vm");'])("is seen: node:vm in %j", (code) => {
    expect(uses(code).vm).toBe(true);
  });
});
