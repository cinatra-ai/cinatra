// One run of the extension check and its run states (cinatra#7011).

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { gzipSync } from "node:zlib";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { Worker } from "node:worker_threads";
import { Header } from "tar";
import { ScannerError } from "../../../packages/extensions/check/src/conformance-rules.mjs";
import { checkExtensionFiles } from "../../../packages/extensions/check/src/index.mjs";
import { FILE_LIST_LIMITS } from "../../../packages/extensions/check/src/list-limits.mjs";
import { FIXES, formatFindings } from "../../../packages/extensions/check/src/result.mjs";
import { checkSubmissionFiles, SearchError } from "../../../packages/extensions/check/src/submission-rules.mjs";
import { superviseThread } from "../../../packages/extensions/check/src/supervise.mjs";

// Loaded so that, where the run is not there, each test fails by its own assertion.
const load = (part) => part.catch(() => ({}));
const { findingsOf } = await load(import("../../../packages/extensions/check/src/run-findings.mjs"));
const { runExtensionCheck, RUN_TIME_LIMIT_MS } = await load(import("../../../packages/extensions/check/src/run-check.mjs"));
const { superviseRun } = await load(import("../../../packages/extensions/check/src/run-supervisor.mjs"));
beforeEach(() => expect(runExtensionCheck, "the check package has a run").toBeTypeOf("function"));

const STOPPED = "stopped-after-20-seconds";

const fileList = (files) => Object.entries(files).map(([path, text]) => ({ path, bytes: Buffer.from(text) }));
const manifest = (cinatra, more = {}) => JSON.stringify({ name: "@example-org/sample", version: "0.1.0", cinatra, ...more });
const connector = (more = {}) => fileList({ "package.json": manifest({ kind: "connector" }, more) });
const skill = (code) => fileList({ "package.json": manifest({ kind: "skill" }), "src/index.ts": code });
const unreadable = (message, at = {}) => ({ rule: "check.package-unreadable", severity: "error", ...at, message, fix: FIXES["check.package-unreadable"] });
const ROOT = { file: "package.json" };
const NESTED = { file: "vendor/package.json" };

/** A package tarball of the list `files`, as a packer writes one. */
function packed(files) {
  const entries = files.map(({ path, bytes }) => {
    const header = new Header({ path: `package/${path}`, type: "File", size: bytes.length });
    header.encode();
    return Buffer.concat([header.block, bytes, Buffer.alloc((512 - (bytes.length % 512)) % 512)]);
  });
  return gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));
}

describe("a run that was able to check", () => {
  // In the order of their paths, as the reader gives them.
  const files = () => fileList({
    "README.md": "# Sample\n",
    "package.json": manifest({ kind: "connector" }, { scripts: { postinstall: "node made-up.js" } }),
    "src/index.ts": "export const a = 1;\n",
  });

  it("answers the findings of the check and of a submission in the result form, each with its fix", async () => {
    const expected = formatFindings([...checkExtensionFiles(files(), { finished: true }).findings, ...(await checkSubmissionFiles(files())).findings]);
    const result = await runExtensionCheck({ files: files() });
    expect(result).toEqual({ state: "checked", findings: expected });
    expect(result.findings.map((f) => f.rule)).toContain("install.lifecycle-script");
    for (const finding of result.findings) expect(finding.fix).toBe(FIXES[finding.rule]);
  });

  it("answers a packed tarball as it answers the list", async () => {
    const direct = await runExtensionCheck({ files: files() });
    expect(direct.state).toBe("checked");
    expect(await runExtensionCheck({ bytes: packed(files()) })).toEqual(direct);
  });

  it("judges the input as it was at the call", async () => {
    // On shared memory, which the worker would otherwise read as it is by then.
    const bytes = new Uint8Array(new SharedArrayBuffer(8));
    bytes.set(Buffer.from("made-up!"));
    const list = [...connector(), { path: "vendor/made-up.bin", bytes }];
    const before = await runExtensionCheck({ files: list });
    const running = runExtensionCheck({ files: list });
    list[1].bytes.set([0x7f, 0x45, 0x4c, 0x46]);
    expect(before.state).toBe("checked");
    expect(await running).toEqual(before);
    const after = await runExtensionCheck({ files: list });
    expect(after.state).toBe("checked");
    expect(after.findings.map((f) => f.rule)).toContain("install.machine-code");
    expect(before.findings.map((f) => f.rule)).not.toContain("install.machine-code");
  });

  // Reads and searches of single rules: each runs inside the run, and what it cannot read is said.
  const entered = (entry, more = {}) => fileList({ "package.json": manifest({ kind: "connector", serverEntry: "./register.mjs" }), "register.mjs": entry, ...more });
  const keyWords = (word) => `-----${word} ${"PRIVATE"} KEY-----`;
  const rulesOf = async (files) => (await runExtensionCheck({ files })).findings.map((f) => f.rule);

  it("finds a private key", async () => {
    const block = [keyWords("BEGIN"), "Ab1".repeat(30), keyWords("END")].join("\n");
    expect(await rulesOf(entered("export default 1;", { "made-up.txt": block }))).toContain("secrets.key-in-package");
  });

  // A made-up password, put together here, and what other rules would say of it in another letter case and in base64.
  const PASSWORD = ["q7Bz", "93Lw"].join("");
  const CAPITALS = PASSWORD.toUpperCase();
  const ENCODED = Buffer.from(PASSWORD).toString("base64");
  const DETAILS = "Details are left out because the package holds a key or a password. Correct that first and run the check again.";
  const repeating = (text) => fileList({
    "package.json": manifest({ kind: "connector", serverEntry: `./${ENCODED}.mjs` }, { files: ["a.txt"], dependencies: { [CAPITALS]: "1.0.0" }, scripts: { postinstall: "node made-up.js" } }),
    "a.txt": text,
  });
  const ADDRESS = ["postgres", "://reader:", PASSWORD, "@db.made-up.net/x"].join("");
  const pairs = (findings) => findings.map(({ rule, severity }) => `${severity} ${rule}`).sort();

  // A tarball is read in the order of its paths, a list as it is given.
  it.each([
    ["a list of files", (files) => ({ files }), 2],
    ["a tarball", (files) => ({ bytes: packed(files) }), 1],
  ])("says of the other rules only their rule and severity where it found a password: %s", async (_what, input, entry) => {
    const without = (await runExtensionCheck(input(repeating("made up\n")))).findings;
    expect(without.map((finding) => finding.message).join()).toContain(CAPITALS);
    expect(without.map((finding) => finding.severity)).toContain("warning");
    const { findings } = await runExtensionCheck(input(repeating(`made up\n${ADDRESS}\n`)));
    const key = findings.filter((finding) => finding.rule === "secrets.key-in-package");
    expect(key).toEqual([expect.objectContaining({ file: `(entry ${entry} of the file list)`, line: 2, severity: "error" })]);
    const others = findings.filter((finding) => finding.rule !== "secrets.key-in-package");
    // The same rules with the same severities, and of each no more than that.
    expect(pairs(others)).toEqual(pairs(without));
    expect(others).toEqual(others.map(({ rule, severity }) => ({ rule, severity, message: DETAILS, fix: FIXES[rule] })));
    for (const value of [PASSWORD, CAPITALS, ENCODED]) expect(JSON.stringify(findings)).not.toContain(value);
  });

  it("says no more of a package that cannot be read where it had found a password", async () => {
    // A nested package.json that does not parse is found by the rules for a submission, behind their search.
    const broken = (text) => fileList({ "package.json": manifest({ kind: "connector" }, { files: ["vendor"] }), [`${CAPITALS}.txt`]: text, "vendor/package.json": "{" });
    const { findings } = await runExtensionCheck({ files: broken(`${ADDRESS}\n`) });
    expect(findings.map(({ rule }) => rule)).toContain("check.package-unreadable");
    expect(findings).toEqual(findings.map(({ rule, severity }) => ({ rule, severity, message: DETAILS, fix: FIXES[rule] })));
    const clean = (await runExtensionCheck({ files: broken("made up\n") })).findings;
    expect(clean.map((finding) => finding.message).join()).not.toContain(DETAILS);
  });

  it("finds an import that names a file in other capitals", async () => {
    expect(await rulesOf(entered('import "./Helper.mjs";', { "helper.mjs": "export default 1;" }))).toContain("manifest.file-name-case");
  });

  it("says that an imported file does not parse, and never that nothing was found", async () => {
    const result = await runExtensionCheck({ files: entered('import "./a.mjs";', { "a.mjs": "const = 1;" }) });
    expect(result).toEqual({ state: "checked", findings: [unreadable("a.mjs does not parse at line 1.", { file: "a.mjs", line: 1 })] });
  });

  it("answers a list with a path that is no plain path by the findings about the list", async () => {
    const result = await runExtensionCheck({ files: fileList({ "../package.json": "{}" }) });
    expect(result.state).toBe("checked");
    expect(result.findings.map((f) => f.rule)).toEqual(["files.unsafe-path"]);
  });
});

describe("a path that stands twice in a list is judged once, with its last content", () => {
  const at = (path, text) => ({ path, bytes: Buffer.from(text) });
  const program = "\u007fELF made-up";
  const valid = () => connector({ scripts: { postinstall: "node made-up.js" } })[0];

  it.each([
    ["a broken and then a valid package.json", at("package.json", "{"), valid(), "install.lifecycle-script"],
    ["a broken and then a sound deeper package.json", at("vendor/package.json", "{"), at("vendor/package.json", "{}"), null],
    ["a program and then a text", at("vendor/made-up.bin", program), at("vendor/made-up.bin", "made-up"), null],
    ["a text and then a program", at("vendor/made-up.bin", "made-up"), at("vendor/made-up.bin", program), "install.machine-code"],
  ])("%s: the answer of the last alone", async (_label, first, last, rule) => {
    const rest = last.path === "package.json" ? [] : connector();
    const alone = await runExtensionCheck({ files: [...rest, last] });
    expect(alone.state).toBe("checked");
    expect(alone.findings.map((f) => f.rule)).not.toContain("check.package-unreadable");
    if (rule !== null) expect(alone.findings.map((f) => f.rule)).toContain(rule);
    expect(await runExtensionCheck({ files: [...rest, first, last] })).toEqual(alone);
  });

  it("a valid and then a broken package.json is the broken one", async () => {
    expect(await runExtensionCheck({ files: [valid(), at("package.json", "{")] })).toEqual({ state: "checked", findings: [unreadable("package.json does not parse as JSON at line 1.", { ...ROOT, line: 1 })] });
  });

  it("both checks are given the same one list", async () => {
    const first = at("package.json", "{");
    const last = valid();
    const given = [];
    const checkFiles = (files) => {
      given.push(files);
      return { findings: [] };
    };
    const checkSubmission = async (files) => checkFiles(files);
    await findingsOf({ files: [first, last] }, { checkFiles, checkSubmission });
    expect(given).toEqual([[last], [last]]);
    expect(given[0]).toBe(given[1]);
  });

  it("a tarball that carries a path twice is refused by the reader", async () => {
    const result = await runExtensionCheck({ bytes: packed([at("package.json", "{"), valid()]) });
    expect(result).toEqual({
      state: "checked",
      findings: [{ rule: "archive.path-conflict", severity: "error", message: 'Entry conflicts with another path. ("package/package.json")', fix: FIXES["archive.path-conflict"] }],
    });
  });
});

describe("the run judges the finished package, as it is submitted", () => {
  const long = `src/${"a".repeat(120)}.js`;
  const unbuilt = () => [
    ...fileList({ "package.json": JSON.stringify({ name: "@example-org/sample", version: "0.1.0", dependencies: { "made-up-library": "1.0.0" }, cinatra: { kind: "connector", serverEntry: "./src/index.ts" } }) }),
    ...fileList({ "src/index.ts": "export const a = 1;\n" }),
  ];
  const finished = ["manifest.library-not-in-package", "manifest.start-file-not-built", "files.path-too-long"];
  const found = async (input) => {
    const result = await runExtensionCheck(input);
    expect(result.state).toBe("checked");
    expect(result.findings.map((f) => f.rule)).not.toContain("check.package-unreadable");
    return result.findings.map((f) => f.rule).filter((rule) => finished.includes(rule)).sort();
  };

  it("in a file list: a missing library, a start file that is not built and a path that is too long", async () => {
    expect(await found({ files: [...unbuilt(), ...fileList({ [long]: "" })] })).toEqual([...finished].sort());
  });

  // A tarball the reader takes holds no path that is too long: its header has no room for one.
  it("in a tarball: a missing library and a start file that is not built", async () => {
    expect(await found({ bytes: packed(unbuilt()) })).toEqual(["manifest.library-not-in-package", "manifest.start-file-not-built"]);
  });
});

describe("a fault of the package is checked, with one error", () => {
  const depth = 100_000;

  it.each([
    ["a code file that does not parse", skill("export const = ;\n"), /src\/index\.ts does not parse/, { file: "src/index.ts", line: 1 }],
    ["no package.json", fileList({ "README.md": "# Sample\n" }), /no package\.json/],
    ["a code file nested too deeply to be walked", skill(`export const a = ${"(".repeat(depth)}1${")".repeat(depth)};\n`), /^A file is nested too deeply to be checked\.$/],
  ])("%s", async (_label, files, message, at = {}) => {
    expect(await runExtensionCheck({ files })).toStrictEqual({ state: "checked", findings: [{ ...unreadable(expect.stringMatching(message)), ...at }] });
  });

  it("a deeper package.json that only the rules for a submission read, without the findings of the others", async () => {
    const files = [...connector(), ...fileList({ "vendor/package.json": "{" })];
    expect(checkExtensionFiles(files).findings.length).toBeGreaterThan(0);
    expect(await runExtensionCheck({ files })).toEqual({ state: "checked", findings: [unreadable("vendor/package.json is no valid JSON.", { ...NESTED, line: 1 })] });
  });

  // The check reads such a byte as a replacement character, the rules for a submission refuse it.
  it("a manifest with a byte that is no UTF-8 quotes no name of it", async () => {
    const bytes = Buffer.from(manifest({ kind: "connector" }, { name: "made-up-name", description: "?" }));
    bytes[bytes.indexOf("?")] = 0xff;
    const files = [{ path: "package.json", bytes }];
    expect(JSON.stringify(checkExtensionFiles(files).findings)).toContain("made-up-name");
    const result = await runExtensionCheck({ files });
    expect(result).toEqual({ state: "checked", findings: [unreadable("package.json is no valid JSON.", ROOT)] });
    expect(JSON.stringify(result)).not.toContain("made-up-name");
  });

  const marked = (text) => Buffer.from(`\ufeff${text}`);
  const wide = (text) => Buffer.from(`\ufeff${text}`, "utf16le");
  const text = manifest({ kind: "connector" }, { name: "made-up-name" });
  it.each([
    ["a manifest behind a byte order mark", [{ path: "package.json", bytes: marked(text) }], "package.json does not parse as JSON.", ROOT],
    ["a manifest in UTF-16, low byte first", [{ path: "package.json", bytes: wide(text) }], "package.json does not parse as JSON.", ROOT],
    ["a manifest in UTF-16, high byte first", [{ path: "package.json", bytes: wide(text).swap16() }], "package.json does not parse as JSON.", ROOT],
    ["a deeper package.json in UTF-16", [...connector(), { path: "vendor/package.json", bytes: wide(text) }], "vendor/package.json is no valid JSON.", NESTED],
  ])("%s is one finding", async (_label, files, message, place) => {
    expect(await runExtensionCheck({ files })).toStrictEqual({ state: "checked", findings: [unreadable(message, place)] });
  });

  it("a list whose manifest is spelled with other capitals has no rule for a submission run over it", async () => {
    const files = fileList({ "Package.json": "{}", "binding.gyp": "made-up" });
    const own = checkExtensionFiles(files);
    expect(own.endedEarly).toBe(true);
    expect(own.findings.length).toBeGreaterThan(0);
    expect(await runExtensionCheck({ files })).toEqual({ state: "checked", findings: formatFindings(own.findings) });
  });

  it("a gzipped text in place of a tarball, without a word of it", async () => {
    const text = Buffer.from("zqXv9QkJ7wPz4TnB".padEnd(600, " made-up words"));
    const result = await runExtensionCheck({ bytes: gzipSync(text) });
    expect(result).toEqual({
      state: "checked",
      findings: [{ rule: "archive.invalid-archive", severity: "error", message: "The gzip tar archive is damaged or incomplete.", fix: FIXES["archive.invalid-archive"] }],
    });
  });

  it("a tarball the reader refuses", async () => {
    const result = await runExtensionCheck({ bytes: gzipSync(Buffer.from("no archive")) });
    expect(result).toEqual({
      state: "checked",
      findings: [{ rule: "archive.invalid-archive", severity: "error", message: "The gzip tar archive is damaged or incomplete.", fix: FIXES["archive.invalid-archive"] }],
    });
  });
});

describe("a fault of the caller or of the check is could-not-run, never an empty list", () => {
  const failed = (message) => `The check failed. ${message}`;
  const both = "Give the bytes of a tarball or a list of files.";
  const otherForm = failed("The content of made-up.bin is no Uint8Array.");
  const entry = (bytes, path = "made-up.bin") => ({ files: [...connector(), { path, bytes }] });

  it.each([
    ["no input", null, "The check could not be started. The input must be an object."],
    ["a function in the input", { files: () => [] }, "The check could not be started. () => [] could not be cloned."],
    ["neither bytes nor files", {}, failed(both)],
    ["both", { bytes: Buffer.from("made-up"), files: [] }, failed(both)],
    ["another key", { files: connector(), timeoutMs: 1 }, "The check could not be started. Only bytes or files can be given."],
    ["a symbol key", { files: connector(), [Symbol("made-up")]: 1 }, "The check could not be started. Only bytes or files can be given."],
    ["a hidden key", Object.defineProperty({ files: connector() }, "timeoutMs", { value: 1 }), "The check could not be started. Only bytes or files can be given."],
    ["a number", 5, "The check could not be started. The input must be an object."],
    ["nothing", undefined, "The check could not be started. The input must be an object."],
    ["a getter that throws", { get files() { throw new Error("made-up"); } }, "The check could not be started. made-up"],
    ["bytes that are a text", { bytes: "made-up" }, failed("The archive must be given as bytes.")],
    ["a list that is no list", { files: "made-up" }, failed("The files must be given as a list.")],
    ["an entry that is nothing", { files: [null] }, failed("A path in the file list is no text.")],
    ["a path that is no text", entry(Buffer.from("made-up"), 5), failed("A path in the file list is no text.")],
    ["a DataView as content", entry(new DataView(new ArrayBuffer(4))), otherForm],
    ["a typed array of wider numbers as content", entry(new Uint16Array(4)), otherForm],
    ["a text as content", entry("made-up"), otherForm],
  ])("%s", async (_label, input, reason) => {
    expect(await runExtensionCheck(input)).toEqual({ state: "could-not-run", reason });
  });
});

describe("a fault of one of the check's functions is no finding about the package", () => {
  const input = { files: connector() };
  const fail = (error) => () => {
    throw error;
  };
  const failAsync = (error) => async () => {
    throw error;
  };

  it.each([
    ["the load of the parser", (error) => ({ loadParser: fail(error) })],
    ["the rules of the check", (error) => ({ checkFiles: fail(error) })],
    ["the rules for a submission", (error) => ({ checkSubmission: failAsync(error) })],
  ])("%s: a TypeError and a range error that is not the stack are thrown on", async (_label, checks) => {
    for (const error of [new TypeError("made-up"), new RangeError("made-up")]) {
      await expect(findingsOf(input, checks(error))).rejects.toBe(error);
    }
  });

  it("an error of the load of the parser is thrown on, also the one that reads as a package's", async () => {
    const error = new ScannerError("made-up");
    await expect(findingsOf(input, { loadParser: fail(error) })).rejects.toBe(error);
  });

  it("a search for tokens that failed is thrown on", async () => {
    const error = new SearchError("made-up");
    await expect(findingsOf(input, { checkSubmission: failAsync(error) })).rejects.toBe(error);
  });

  it("the search for tokens throws that class when it fails", async () => {
    vi.resetModules();
    vi.doMock("@secretlint/core", () => ({ lintSource: fail(new Error("made-up")) }));
    try {
      const rules = await import("../../../packages/extensions/check/src/submission-rules.mjs");
      await expect(rules.checkSubmissionFiles(connector())).rejects.toBeInstanceOf(rules.SearchError);
    } finally {
      vi.doUnmock("@secretlint/core");
      vi.resetModules();
    }
  });

  const cannotRead = { rule: "check.package-unreadable", severity: "error", detail: "A file of the package cannot be read." };
  const stackOut = () => new RangeError("Maximum call stack size exceeded");
  const found = () => ({ findings: [{ rule: "made-up", severity: "error", file: "package.json", detail: "quoted-value" }] });

  it.each([
    ["the rules of the check cannot read", { checkFiles: fail(new ScannerError("made-up")) }, cannotRead],
    ["the rules for a submission cannot read", { checkFiles: found, checkSubmission: failAsync(new ScannerError("made-up")) }, cannotRead],
    ["is nested too deeply for the rules for a submission", { checkFiles: found, checkSubmission: failAsync(stackOut()) }, { ...cannotRead, detail: "A file is nested too deeply to be checked." }],
  ])("a package that %s has that one finding and no other of the check", async (_label, checks, finding) => {
    expect(await findingsOf(input, checks)).toEqual([finding]);
  });

  it("the findings about the limits of the file list stay beside it", async () => {
    const files = fileList(Object.fromEntries(Array.from({ length: FILE_LIST_LIMITS.entries + 1 }, (_, at) => [`src/made-up-${at}`, ""])));
    const rules = (await findingsOf({ files }, { checkFiles: fail(new ScannerError("made-up")) })).map((f) => f.rule);
    expect(rules).toEqual(["files.too-many-entries", "check.package-unreadable"]);
  });
});

describe("text of a file that does not parse stays out of the answer", () => {
  const KEY = "zqXv9QkJ7wPz4TnB";
  const agent = manifest({ kind: "agent" });
  it.each([
    ["package.json", { "package.json": `{"name": ${KEY}}` }, "package.json does not parse as JSON."],
    ["package.json, at a line", { "package.json": `{\n"a": "b" ${KEY}}` }, "package.json does not parse as JSON at line 2."],
    ["cinatra/oas.json", { "package.json": agent, "cinatra/oas.json": `{"a": ${KEY}}` }, "not valid JSON."],
    ["cinatra/config.json of a connector", { "package.json": manifest({ kind: "connector" }), "cinatra/config.json": `{"a": ${KEY}}` }, "not valid JSON."],
    ["cinatra/config.json of an agent", { "package.json": agent, "cinatra/config.json": `{"a": ${KEY}}` }, "not valid JSON."],
    ["a code file", { "package.json": manifest({ kind: "skill" }), "src/index.ts": `export const a = 1 ${KEY};\n` }, "src/index.ts does not parse at line 1."],
  ])("%s", async (_label, files, detail) => {
    const result = await runExtensionCheck({ files: fileList(files) });
    expect(result.state).toBe("checked");
    expect(result.findings.filter((f) => /unreadable|invalid/.test(f.rule)).map((f) => f.message)).toContain(detail);
    const answer = JSON.stringify(result);
    for (let at = 0; at + 3 <= KEY.length; at += 1) expect(answer).not.toContain(KEY.slice(at, at + 3));
  });
});

describe("what a worker does, in one answer", () => {
  afterEach(() => vi.restoreAllMocks());

  const worker = (code) => new URL(`data:text/javascript,${encodeURIComponent(`import { parentPort } from "node:worker_threads";\n${code}`)}`);
  // Far above what a worker that answers needs: the test waits for the answer itself.
  const run = (code, limits = {}, input = { files: [] }) => superviseRun(input, { timeoutMs: 60_000, heapMb: 64, worker: worker(code), ...limits });
  const couldNotRun = (reason) => ({ state: "could-not-run", reason });
  const stopped = { state: STOPPED, reason: "The check did not finish within 0.2 seconds." };

  it("is, for a real run, a limit of 20 seconds and a heap of 512 MB", async () => {
    expect(RUN_TIME_LIMIT_MS).toBe(20_000);
    const set = vi.spyOn(globalThis, "setTimeout");
    const terminate = Worker.prototype.terminate;
    let limits;
    // A clock that stands still: the timer then gets the whole limit.
    vi.spyOn(performance, "now").mockReturnValue(5000);
    vi.spyOn(Worker.prototype, "terminate").mockImplementation(function () {
      limits = this.resourceLimits;
      return terminate.call(this);
    });
    expect((await runExtensionCheck({ files: connector() })).state).toBe("checked");
    expect(set.mock.calls.map(([, ms]) => ms)).toContain(20_000);
    expect(limits.maxOldGenerationSizeMb).toBe(512);
  });

  it("an answer that cannot be read", async () => {
    const on = EventEmitter.prototype.on;
    vi.spyOn(Worker.prototype, "on").mockImplementation(function (event, listener) {
      if (event === "messageerror") setImmediate(() => this.emit("messageerror", new Error("made-up")));
      return on.call(this, event, listener);
    });
    expect(await run("setInterval(() => {}, 1000);")).toEqual(couldNotRun("The answer of the check could not be read. made-up"));
  });

  it.each([
    ["an endless loop", "for (;;) {}"],
    ["work that waits without end", "setInterval(() => {}, 1000); await new Promise(() => {});"],
  ])("%s is stopped, and the worker ended", { timeout: 60_000 }, async (_label, code) => {
    const ended = vi.spyOn(Worker.prototype, "terminate");
    expect(await run(code, { timeoutMs: 200 })).toEqual(stopped);
    expect(ended).toHaveBeenCalledTimes(1);
    await ended.mock.results[0].value;
  });

  // By the judged time: this passes also without the timer.
  it("a real run past its limit is stopped, by the clock alone if the timer does not fire first", async () => {
    expect((await superviseRun({ files: connector() }, { timeoutMs: 1, heapMb: 512 })).state).toBe(STOPPED);
  });

  // A heap flag of the process replaces the limit of the worker, so the run has a
  // process of its own, with no flag but the ones given here.
  it("running out of memory", { timeout: 90_000 }, () => {
    const supervisor = new URL("../../../packages/extensions/check/src/run-supervisor.mjs", import.meta.url).href;
    const eats = "data:text/javascript,const kept = []; while (kept.length < 768) kept.push(new Array(131072).fill(kept.length));";
    const code = `const { superviseRun } = await import(${JSON.stringify(supervisor)});
      console.log(JSON.stringify(await superviseRun({ files: [] }, { timeoutMs: 60000, heapMb: 32, worker: new URL(${JSON.stringify(eats)}) })));`;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", code], { env: { ...process.env, NODE_OPTIONS: "" }, encoding: "utf8", timeout: 80_000 });
    expect(JSON.parse(child.stdout)).toEqual(couldNotRun(expect.stringMatching(/^The check ran out of memory\. /)));
  });

  it.each([
    ["an error", 'throw new Error("made-up");', "The check failed. made-up"],
    ["a long message", 'throw new Error("x".repeat(2000));', `The check failed. ${"x".repeat(500)}`],
    ["a blank message", 'throw new Error(" ");', "The check failed."],
    ["a message that is no text", "throw { message: 5 };", "The check failed."],
    ["a thrown nothing", "throw null;", "The check failed."],
    ["an exit without an answer", "process.exit(0);", "The check ended without an answer."],
    ["an end without an answer", "", "The check ended without an answer."],
  ])("%s", async (_label, code, reason) => {
    const set = vi.spyOn(globalThis, "setTimeout");
    const clear = vi.spyOn(globalThis, "clearTimeout");
    const ended = vi.spyOn(Worker.prototype, "terminate");
    expect(await run(code)).toEqual(couldNotRun(reason));
    expect(clear).toHaveBeenCalledWith(set.mock.results.at(-1).value);
    expect(ended).toHaveBeenCalledTimes(1);
  });

  // The timer is left out, so that what the worker brought is taken first: the
  // order in which callbacks run must not decide. This thread is busy until the
  // time is up, and the worker says in shared memory that it has posted.
  describe("when this thread is busy past the time limit", () => {
    const LIMIT = 500;
    const posted = "const { parentPort, workerData } = require('node:worker_threads'); const flag = workerData.files; const say = () => { Atomics.store(flag, 0, 1); Atomics.notify(flag, 0); };";
    const source = (act) => `data:text/javascript,import { createRequire } from 'node:module'; const require = createRequire('file:///'); ${posted} ${act}`;
    const late = async (act, extra) => {
      // A clock that stands still until this thread moves it, however slow the runner.
      const spend = injectedClock();
      const flag = new Int32Array(new SharedArrayBuffer(8));
      const set = vi.spyOn(globalThis, "setTimeout").mockImplementationOnce(() => undefined);
      const answer = superviseRun({ files: flag }, { timeoutMs: LIMIT, heapMb: 64, worker: new URL(source(act)) });
      expect(set.mock.calls[0][1]).toBe(LIMIT);
      Atomics.wait(flag, 1, 0, 0);
      expect(Atomics.wait(flag, 0, 0, 20_000)).not.toBe("timed-out");
      expect(Atomics.load(flag, 0)).toBe(1);
      // Long enough for the thread to end where it does; then past the limit.
      Atomics.wait(flag, 1, 0, 200);
      spend(LIMIT + 200);
      extra?.();
      return answer;
    };
    const overdue = { state: STOPPED, reason: "The check did not finish within 0.5 seconds." };

    it.each([
      ["a message", "parentPort.postMessage([]); say(); setInterval(() => {}, 1000);"],
      ["a message and a second one", "parentPort.postMessage([]); parentPort.postMessage(['late']); say(); setInterval(() => {}, 1000);"],
      ["an error", "say(); throw new Error('made-up');"],
      ["an end without an answer", "say();"],
    ])("%s of the worker is stopped", async (_label, act) => {
      expect(await late(act)).toEqual(overdue);
    });

    it("an answer that cannot be read is stopped", async () => {
      const on = EventEmitter.prototype.on;
      const spy = vi.spyOn(Worker.prototype, "on").mockImplementation(function (event, listener) {
        return on.call(this, event, listener);
      });
      expect(await late("say(); setInterval(() => {}, 1000);", () => spy.mock.contexts[0].emit("messageerror", new Error("made-up")))).toEqual(overdue);
    });
  });

  // An injected clock. It runs on while the worker is ended: it is read when the answer is taken.
  const injectedClock = () => {
    let now = 5000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const spend = (ms) => (now += ms);
    const terminate = Worker.prototype.terminate;
    vi.spyOn(Worker.prototype, "terminate").mockImplementation(function () {
      spend(10_000);
      return terminate.call(this);
    });
    return spend;
  };
  // The constructor reads this while it copies it, so the construction takes `ms`.
  const slowToConstruct = (spend, ms, then = () => 0) => ({ files: { get slow() {
    spend(ms);
    return then();
  } } });
  const inTime = (input, code) => superviseRun(input, { timeoutMs: 1000, heapMb: 64, worker: worker(code) });
  const answers = "parentPort.postMessage([]); setInterval(() => {}, 1000);";
  const tooLate = { state: STOPPED, reason: "The check did not finish within 1 seconds." };
  const checked = { state: "checked", findings: [] };
  const timers = (set) => set.mock.calls.filter(([fn]) => fn.name === "judge").map(([, ms]) => ms);
  // The timer of the run is held, and the test fires it. Other timers run as they do.
  const heldTimer = () => {
    const set = globalThis.setTimeout;
    const held = { delays: [], fire: null };
    vi.spyOn(globalThis, "setTimeout").mockImplementation((callback, ms, ...rest) => {
      if (callback.name !== "judge") return set(callback, ms, ...rest);
      held.delays.push(ms);
      held.fire = callback;
      return {};
    });
    return held;
  };

  // A limit of a minute, so that what is left for the worker to answer in is long in real time too.
  const overMinute = { state: STOPPED, reason: "The check did not finish within 60 seconds." };

  it.each([
    ["taken just before the limit", 0, 59_999, checked],
    ["taken exactly at the limit", 0, 60_000, overMinute],
    ["just in time after a slow construction", 40_000, 19_999, checked],
    ["in time only if a slow construction did not count", 40_000, 30_000, overMinute],
  ])("an answer %s", async (_label, build, after, expected) => {
    const spend = injectedClock();
    const on = EventEmitter.prototype.on;
    vi.spyOn(Worker.prototype, "on").mockImplementation(function (event, listener) {
      return on.call(this, event, event !== "message" ? listener : (value) => {
        spend(after);
        listener(value);
      });
    });
    expect(await run(answers, { timeoutMs: 60_000 }, slowToConstruct(spend, build))).toEqual(expected);
  });

  it("the timer gets what is left of the time after the construction, rounded up", async () => {
    const spend = injectedClock();
    const timer = heldTimer();
    const answer = inTime(slowToConstruct(spend, 699.1), "setInterval(() => {}, 1000);");
    expect(timer.delays).toEqual([301]);
    spend(301);
    timer.fire();
    expect(await answer).toEqual(tooLate);
  });

  // A timer can fire before its time: the clock decides.
  it("a timer that fires early does not stop: it is set for the rest, and an answer brought then is checked", async () => {
    const spend = injectedClock();
    const timer = heldTimer();
    const answer = inTime({ files: [] }, answers);
    spend(999.1);
    timer.fire();
    expect(timer.delays).toEqual([1000, 1]);
    expect(await answer).toEqual(checked);
  });

  it("a timer that fires at the deadline stops the run", async () => {
    const spend = injectedClock();
    const timer = heldTimer();
    const answer = inTime({ files: [] }, "setInterval(() => {}, 1000);");
    spend(1000);
    timer.fire();
    expect(timer.delays).toEqual([1000]);
    expect(await answer).toEqual(tooLate);
  });

  it.each([
    ["all of the time", 1000],
    ["more than the time", 1500],
  ])("a construction that takes %s is stopped at once, and the worker ended", async (_label, build) => {
    const spend = injectedClock();
    const set = vi.spyOn(globalThis, "setTimeout");
    expect(await inTime(slowToConstruct(spend, build), answers)).toEqual(tooLate);
    expect(timers(set)).toEqual([]);
    expect(Worker.prototype.terminate).toHaveBeenCalledTimes(1);
  });

  it("a construction that fails after the time is up is stopped", async () => {
    const spend = injectedClock();
    const input = slowToConstruct(spend, 1000, () => {
      throw new Error("made-up");
    });
    expect(await inTime(input, answers)).toEqual(tooLate);
  });

  it("a failure taken just before the limit, whatever reading it costs", async () => {
    const spend = injectedClock();
    const on = EventEmitter.prototype.on;
    const slow = { get message() {
      spend(10_000);
      return "made-up";
    } };
    vi.spyOn(Worker.prototype, "on").mockImplementation(function (event, listener) {
      if (event === "messageerror") {
        setImmediate(() => {
          spend(59_999);
          this.emit("messageerror", slow);
        });
      }
      return on.call(this, event, listener);
    });
    expect(await run("setInterval(() => {}, 1000);", { timeoutMs: 60_000 })).toEqual(couldNotRun("The answer of the check could not be read. made-up"));
  });

  // What the worker really gets: the length of each content and of the memory under it, and every byte of it.
  const report = "data:text/javascript,import { createHash } from 'node:crypto'; import { parentPort, workerData } from 'node:worker_threads'; const of = (b) => [b.byteLength, b.buffer.byteLength, b.buffer.constructor.name, createHash('sha256').update(b).digest('hex')]; parentPort.postMessage(workerData.files ? workerData.files.map((f) => of(f.bytes)) : [of(workerData.bytes)]);";
  const received = async (input) => (await superviseRun(input, { timeoutMs: 60_000, heapMb: 64, worker: new URL(report) })).findings;
  // Memory in which no stretch near another holds the same bytes, so that a copy from a wrong place shows.
  const filled = (size, Memory = ArrayBuffer) => {
    const memory = new Memory(size);
    Buffer.from(memory).fill(Buffer.from(Array.from({ length: 251 }, (_, at) => at)));
    return memory;
  };
  const slice = (Memory = ArrayBuffer, start = 100) => new Uint8Array(filled(1 << 20, Memory), start, 10);
  const overLimit = () => new Uint8Array(filled(FILE_LIST_LIMITS.totalBytes + 5000));
  const copied = (bytes) => [bytes.length, bytes.length, "ArrayBuffer", createHash("sha256").update(bytes).digest("hex")];
  // The bytes of `slice()` and of `slice(…, 7000)`, written down apart from them.
  const tenFrom = (start) => copied(Uint8Array.from({ length: 10 }, (_, at) => (start + at) % 251));
  const ten = tenFrom(100);

  it.each([
    ["an archive over the limit, only as far as the reader needs to refuse it", () => ({ bytes: overLimit() }), [copied(overLimit().subarray(0, FILE_LIST_LIMITS.totalBytes + 1))]],
    ["a slice of a large buffer, without the rest of it", () => ({ bytes: slice() }), [ten]],
    ["bytes on shared memory, as a copy", () => ({ bytes: slice(SharedArrayBuffer) }), [ten]],
    ["slices as the contents of a file list", () => ({ files: [{ path: "a", bytes: slice() }, { path: "b", bytes: slice(SharedArrayBuffer, 7000) }] }), [ten, tenFrom(7000)]],
  ])("the worker gets %s", async (_label, input, expected) => {
    expect(await received(input())).toEqual(expected);
  });

  it.each([
    ["a subarray of its own, which gives the memory under it", (view) => ({ subarray: { value: () => view.buffer } })],
    ["a constructor of its own, which makes other views", () => ({ constructor: { value: { [Symbol.species]: function () {
      return new Uint8Array(1);
    } } } })],
    ["a memory, a start and a length of its own", () => ({ buffer: { value: new ArrayBuffer(3) }, byteOffset: { value: 0 }, length: { value: 3 } })],
  ])("a view with %s is copied by what it is, and stays with the caller", async (_label, own) => {
    const view = slice();
    const memory = Reflect.get(Uint8Array.prototype, "buffer", view);
    Object.defineProperties(view, own(view));
    expect(await received({ bytes: view })).toEqual([ten]);
    expect(memory.detached).toBe(false);
  });

  // The list is read by index, its length, each entry and each property once.
  const entry = () => ({ path: "a", bytes: slice() });
  const other = () => [{ path: "b", bytes: new Uint8Array(3) }];
  const own = (value) => ({ value });
  const List = class extends Array {
    map() {
      return this;
    }
  };

  it.each([
    ["a map of its own, which gives the list itself", () => Object.defineProperty([entry()], "map", own(function () {
      return this;
    }))],
    ["a map of a subclass", () => Object.assign(new List(1), [entry()])],
    ["a map of its own, which gives another list", () => Object.defineProperty([entry()], "map", own(other))],
    ["a constructor of its own, which makes another list", () => Object.defineProperty([entry()], "constructor", own({ [Symbol.species]: function () {
      return { 0: null };
    } }))],
    ["an iterator of its own", () => Object.defineProperty([entry()], Symbol.iterator, own(() => other()[Symbol.iterator]()))],
  ])("a list with %s is read by index", async (_label, list) => {
    expect(await received({ files: list() })).toEqual([ten]);
  });

  it("the list and each entry are read once, and what was read first counts", async () => {
    const reads = {};
    // Answers `first` the first time it is read, and `later` from then on.
    const changing = (name, first, later) => () => ((reads[name] = (reads[name] ?? 0) + 1) === 1 ? first : later);
    const item = Object.defineProperties({}, {
      path: { get: changing("path", "a", "b") },
      bytes: { get: changing("bytes", slice(), new Uint8Array(3)) },
    });
    const list = Object.defineProperty([null], 0, { get: changing("entry", item, null) });
    const length = changing("length", 1, 0);
    const files = new Proxy(list, { get: (target, name) => (name === "length" ? length() : Reflect.get(target, name)) });
    const names = "data:text/javascript,import { parentPort, workerData } from 'node:worker_threads'; parentPort.postMessage(workerData.files.map((f) => [f.path, [...f.bytes]]));";
    expect((await superviseRun({ files }, { timeoutMs: 60_000, heapMb: 64, worker: new URL(names) })).findings).toEqual([["a", [100, 101, 102, 103, 104, 105, 106, 107, 108, 109]]]);
    expect(reads).toEqual({ length: 1, entry: 1, path: 1, bytes: 1 });
  });

  // Behind a refused entry stands one that must not be read: reading it would end the run another way.
  const unread = { get path() {
    throw new Error("read behind a refusal");
  }, get bytes() {
    throw new Error("read behind a refusal");
  } };
  const noText = "A path in the file list is no text.";

  it.each([
    ["no object", null, noText],
    ["a plain value", "made-up", noText],
    ["a function", Object.assign(() => {}, { path: "a", bytes: new Uint8Array(1) }), noText],
    ["a numeric path, whose content is not read", { path: 5, get bytes() {
      throw new Error("read behind a path that is no text");
    } }, noText],
    ["a content of the wrong kind", { path: "made-up.bin", bytes: new Uint16Array(4) }, "The content of made-up.bin is no Uint8Array."],
  ])("the reading of a list ends at its first fault: %s", async (_label, refused, message) => {
    expect(await runExtensionCheck({ files: [...connector(), refused, unread] })).toEqual(couldNotRun(`The check failed. ${message}`));
  });

  // A proxy of a list can answer anything for its length.
  const reading = (length, read) => new Proxy([...connector(), ...connector()], { get: (target, name) => {
    read.push(name);
    return name === "length" ? length : Reflect.get(target, name);
  } });
  let asked = 0;
  const shrinking = { valueOf: () => (asked++ === 0 ? 2 : 0) };

  it.each([
    ["an object that gives 2 and then 0", shrinking],
    ["a text", "2"],
    ["no whole number", 1.5],
    ["below zero", -1],
    ["not a number", Number.NaN],
    ["without end", Infinity],
    ["beyond the safe numbers", 2 ** 53],
    ["a big whole number", 2n],
    ["nothing", undefined],
  ])("a list whose length is %s is refused before an entry is read", async (_label, length) => {
    const read = [];
    expect(await runExtensionCheck({ files: reading(length, read) })).toEqual(couldNotRun("The check could not be started. The length of the file list is no count."));
    expect(read).toEqual(["length"]);
    expect(asked).toBe(0);
  });

  it("nothing of a list is read behind an entry that is refused", async () => {
    const read = [];
    const files = new Proxy([null, entry()], { get: (target, name) => {
      read.push(name);
      return Reflect.get(target, name);
    } });
    expect(await superviseRun({ files }, { timeoutMs: 60_000, heapMb: 512 })).toEqual(couldNotRun("The check failed. A path in the file list is no text."));
    expect(read).toEqual(["length", "0"]);
  });

  // Such a view has the length 0, and would else be judged as an empty file.
  const leftOutOfBounds = () => {
    const buffer = new ArrayBuffer(8, { maxByteLength: 16 });
    const view = new Uint8Array(buffer, 0, 8);
    buffer.resize(4);
    return view;
  };
  const detached = () => {
    const view = new Uint8Array(8);
    view.buffer.transfer();
    return view;
  };

  it.each([
    ["a file left out of bounds by a shrunk buffer", () => ({ files: [{ path: "package.json", bytes: leftOutOfBounds() }] })],
    ["a tarball left out of bounds by a shrunk buffer", () => ({ bytes: leftOutOfBounds() })],
    ["a file whose memory was moved away", () => ({ files: [{ path: "package.json", bytes: detached() }] })],
  ])("%s is could-not-run, not an empty one", async (_label, input) => {
    expect(await runExtensionCheck(input())).toEqual(couldNotRun(expect.stringMatching(/^The check could not be started\. /)));
  });

  it("the copies are moved to the worker, not cloned once more", async () => {
    const push = Array.prototype.push;
    const listed = [];
    let answer;
    Array.prototype.push = function (...values) {
      if (values[0] instanceof ArrayBuffer) listed[listed.length] = values[0];
      return push.apply(this, values);
    };
    try {
      answer = received({ files: [{ path: "a", bytes: slice() }, { path: "b", bytes: slice(ArrayBuffer, 7000) }] });
    } finally {
      Array.prototype.push = push;
    }
    expect(listed.map((memory) => memory.detached)).toEqual([true, true]);
    expect(await answer).toEqual([ten, tenFrom(7000)]);
  });

  it("the answer does not wait for the worker to end", async () => {
    const terminate = Worker.prototype.terminate;
    vi.spyOn(Worker.prototype, "terminate").mockImplementation(function () {
      terminate.call(this);
      return new Promise(() => {});
    });
    expect(await run(answers)).toEqual(checked);
  });

  it("an archive over the limit is the reader's one finding", async () => {
    expect(await runExtensionCheck({ bytes: overLimit() })).toEqual({
      state: "checked",
      findings: [{ rule: "archive.input-too-large", severity: "error", message: "Compressed archive exceeds the size limit.", fix: FIXES["archive.input-too-large"] }],
    });
  });

  it("the first answer counts and the later ones are dropped", async () => {
    const ended = vi.spyOn(Worker.prototype, "terminate");
    expect(await run('parentPort.postMessage([]); parentPort.postMessage(["late"]); setInterval(() => {}, 1000);')).toEqual({ state: "checked", findings: [] });
    await ended.mock.results[0].value;
    expect(ended).toHaveBeenCalledTimes(1);
  });
});

describe("a thread that gives its answer in parts", () => {
  /** What the supervisor says of a thread that brings these events in this order, and the parts it handed on. */
  async function heard(events) {
    const thread = Object.assign(new EventEmitter(), { terminate() {} });
    const parts = [];
    const answer = superviseThread(() => () => thread, { timeoutMs: 10_000, onPart: (part) => void parts.push(part) });
    for (const [name, value] of events) thread.emit(name, value);
    return { parts, state: (await answer).state };
  }

  // Messages and a failure come over two channels, so the failure can be here first. Every message is here before the exit.
  // red-first-expect: to deeply equal { parts: [ 'first' ]
  it("is heard to its last part when it fails right after it", async () => {
    expect(await heard([["error", new Error("made up")], ["message", { part: "first" }], ["exit", 1]])).toEqual({ parts: ["first"], state: "could-not-run" });
  });

  // red-first-expect: to deeply equal { parts: [ 'first' ]
  it("has the message without a part as its answer", async () => {
    expect(await heard([["message", { part: "first" }], ["message", null], ["message", { part: "late" }], ["exit", 0]])).toEqual({ parts: ["first"], state: "checked" });
  });

  // red-first-pin: is stopped when a part comes after its time, and the part is not handed on
  it("is stopped when a part comes after its time, and the part is not handed on", async () => {
    const thread = Object.assign(new EventEmitter(), { terminate() {} });
    const parts = [];
    const answer = superviseThread(() => () => thread, { timeoutMs: 10_000, onPart: (part) => void parts.push(part) });
    const clock = vi.spyOn(performance, "now").mockReturnValue(performance.now() + 20_000);
    thread.emit("message", { part: "late" });
    clock.mockRestore();
    expect({ parts, state: (await answer).state }).toEqual({ parts: [], state: "stopped-after-20-seconds" });
  });
});
