// cinatra#7703: the check for a submitted package finds install scripts and machine code.
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { RULE_DAYS, ScannerError } from "../../../packages/extensions/check/src/conformance-rules.mjs";

// Loaded inside the tests: where the check is not there, each test fails by its own assertion.
async function checkSubmissionFiles(files) {
  const loaded = await import("../../../packages/extensions/check/src/submission-rules.mjs").catch(() => ({}));
  expect(loaded.checkSubmissionFiles, "the check package has the submission check").toBeTypeOf("function");
  return loaded.checkSubmissionFiles(files);
}
const file = (path, content) => ({ path, bytes: Buffer.from(content) });
const scan = async (path, content) => (await checkSubmissionFiles([file(path, content)])).findings;
const script = (path, name) => ({ rule: "install.lifecycle-script", file: path, severity: "error", detail: expect.stringContaining(`scripts.${name}:`) });
const machine = (path) => ({ rule: "install.machine-code", file: path, severity: "error", detail: expect.stringContaining("compiled programs") });
const failure = async (files) => {
  const error = await checkSubmissionFiles(files).then(() => null, (reason) => reason);
  expect(error).toBeInstanceOf(ScannerError);
  return error;
};

it("is an entry of the check package, and its rules have their day", () => {
  const manifest = JSON.parse(readFileSync(new URL("../../../packages/extensions/check/package.json", import.meta.url), "utf8"));
  expect(manifest.exports["./submission"]).toBe("./src/submission-rules.mjs");
  expect(Object.values(RULE_DAYS).flat()).toEqual(expect.arrayContaining(["install.lifecycle-script", "install.machine-code"]));
});

it.each(["preinstall", "install", "postinstall", "prepare"])("reports scripts.%s", async (name) => {
  expect(await scan("package.json", JSON.stringify({ scripts: { start: "run", [name]: "run" } }))).toEqual([script("package.json", name)]);
});

it("reports each install script of a package.json at any depth", async () => {
  const path = "node_modules/dep/package.json";
  expect(await scan(path, JSON.stringify({ scripts: { prepare: "a", install: "b" } }))).toEqual([script(path, "install"), script(path, "prepare")]);
});

it("reads a package.json as the package manager does", async () => {
  // The last of two entries of one name counts, and a byte order mark is no part of the text.
  expect(await scan("package.json", '\ufeff{"scripts":{"install":"run"},"scripts":{"prepare":"run"}}')).toEqual([script("package.json", "prepare")]);
});

it.each([
  ["other scripts", "package.json", { scripts: { start: "run", prepack: "run", test: "run" } }],
  ["empty commands", "package.json", { scripts: { install: "", prepare: "  " } }],
  ["a command that is no text", "package.json", { scripts: { install: 1, prepare: null } }],
  ["no scripts", "package.json", { name: "made-up" }],
  ["scripts that are no block", "package.json", { scripts: "install" }],
  ["a document without fields", "package.json", null],
  ["a script name in another place", "package.json", { install: "run", other: { install: "run" } }],
  ["another file", "src/my-package.json", { scripts: { install: "run" } }],
])("says nothing of %s", async (_what, path, content) => {
  expect(await scan(path, JSON.stringify(content))).toEqual([]);
});

/** The start of a Windows program whose second sign stands at `at`. */
const windows = (at) => {
  const bytes = Buffer.alloc(at + 4);
  bytes.write("MZ");
  bytes.writeUInt32LE(at, 0x3c);
  bytes.write("PE", at);
  return bytes;
};
const pe = windows(128);

it.each([
  ["binding.gyp", "{}"],
  ["src/binding.gyp", "{}"],
  ["build/addon.node", "text"],
  ["both.node", pe],
  ["docs/readme.md", pe],
  ["far", windows(0x108)],
  ["elf", Buffer.from("7f454c46", "hex")],
  ...["feedface", "feedfacf", "cefaedfe", "cffaedfe", "cafebabe", "cafebabf"].map((hex) => [hex, Buffer.from(hex, "hex")]),
  ["module", Buffer.from("0061736d01000000", "hex")],
])("reports %s once as machine code", async (path, content) => {
  expect(await scan(path, content)).toEqual([machine(path)]);
});

it.each([
  ["an empty file", "empty", ""],
  ["a text that starts with MZ", "text", "MZ" + "a".repeat(120)],
  ["a short text that starts with MZ", "short", "MZ"],
  ["a start whose second sign is cut off", "cut", pe.subarray(0, 131)],
  ["a start with another second sign", "other", Buffer.concat([pe.subarray(0, 128), Buffer.from("text")])],
  ["a picture", "a.png", Buffer.from("89504e470d0a1a0a", "hex")],
  ["a name that only holds the word", "src/node.ts", "text"],
  ["a name that goes on after the build file's", "binding.gyp.md", "text"],
])("says nothing of %s", async (_what, path, content) => {
  expect(await scan(path, content)).toEqual([]);
});

it("reads every file and gives the findings in the order of the paths", async () => {
  const files = [file("z.node", ""), file("package.json", '{"scripts":{"install":"run"}}'), file("a.txt", "text"), file("b/binding.gyp", "{}")];
  const expected = { findings: [machine("b/binding.gyp"), script("package.json", "install"), machine("z.node")] };
  expect(await checkSubmissionFiles(files)).toEqual(expected);
  expect(await checkSubmissionFiles(files.toReversed())).toEqual(expected);
  expect(await checkSubmissionFiles([])).toEqual({ findings: [] });
});

it("reads only the part of the memory that an entry names", async () => {
  const all = Buffer.concat([Buffer.from("text"), Buffer.from("7f454c46", "hex")]);
  expect((await checkSubmissionFiles([{ path: "a", bytes: all.subarray(0, 4) }])).findings).toEqual([]);
  expect((await checkSubmissionFiles([{ path: "a", bytes: new Uint8Array(all).subarray(4) }])).findings).toEqual([machine("a")]);
});

it("takes the length of the bytes from the bytes themselves", async () => {
  const bytes = Object.defineProperties(Buffer.from("7f454c46", "hex"), { length: { value: 0 }, byteLength: { value: 0 } });
  expect((await checkSubmissionFiles([{ path: "a", bytes }])).findings).toEqual([machine("a")]);
});

it("ends with an error for a package.json that is no JSON, without quoting it", async () => {
  for (const content of ["made-up words", '{"scripts":{"install":"made-up words"', Buffer.from("\0")]) {
    const error = await failure([file("a/package.json", content)]);
    expect(error.message).toBe("a/package.json is no valid JSON; the check fails closed.");
    expect(error.cause).toBeUndefined();
  }
});

it("ends with an error for a package.json whose bytes are no UTF-8, inside a text too", async () => {
  const written = (...bytes) => Buffer.concat([Buffer.from('{"name":"'), Buffer.from(bytes), Buffer.from('"}')]);
  // A byte that no character has, a character cut short, and a slash written with one byte too many.
  for (const content of [written(0xff), written(0xe2, 0x82), written(0xc0, 0xaf)]) {
    const error = await failure([file("a/package.json", content)]);
    expect(error.message).toBe("a/package.json is no valid JSON; the check fails closed.");
    expect(error.cause).toBeUndefined();
  }
  expect(await scan("a/package.json", written(0xe2, 0x82, 0xac))).toEqual([]);
});

it("ends with an error for an entry in another form", async () => {
  for (const bytes of ["text", undefined, [0x7f], new ArrayBuffer(4), Object.create(Uint8Array.prototype)]) {
    expect((await failure([{ path: "a", bytes }])).message).toBe("the content of a is no Uint8Array; the check fails closed.");
  }
  for (const path of [undefined, 1, new String("a")]) {
    expect((await failure([{ path, bytes: Buffer.from("") }])).message).toBe("a path in the file list is no text; the check fails closed.");
  }
});

it("ends with an error for a path that is not plain", async () => {
  for (const path of ["src\\package.json", "a/package.json/.", "package.json/", "../package.json", "/package.json"]) {
    expect((await failure([file(path, '{"scripts":{"install":"run"}}')])).message).toBe(`${JSON.stringify(path)} is no plain path below the package folder; the check fails closed.`);
  }
});

it("ends with an error for a list in another form", async () => {
  for (const files of [undefined, null, "", {}, new Map(), new Set(), Promise.resolve([])]) {
    expect((await failure(files)).message).toBe("the file list is no list; the check fails closed.");
  }
});

it("does not take bytes that are gone for an empty file", async () => {
  const bytes = new Uint8Array(4);
  structuredClone(bytes.buffer, { transfer: [bytes.buffer] });
  const result = await checkSubmissionFiles([{ path: "a", bytes }]).then((value) => value, (reason) => reason);
  expect(result).toBeInstanceOf(Error);
});
