// One run of the extension check and its run states (cinatra#7011).

import { describe, it, expect, vi } from "vitest";
import { gzipSync } from "node:zlib";
import ts from "typescript";
import { builtInRules, checkExtensionFiles } from "../../../packages/extensions/check/src/index.mjs";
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
  /** The entry point with a parser of its own, loaded by `load`: the loaded parser is kept per module. */
  async function withParser(load) {
    vi.resetModules();
    const rules = await import("../../../packages/extensions/check/src/conformance-rules.mjs");
    const run = await import("../../../packages/extensions/check/src/run-check.mjs");
    rules.setTypeScriptParserLoader(load);
    return run.runExtensionCheck;
  }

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
