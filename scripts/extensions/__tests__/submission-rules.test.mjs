import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { ScannerError } from "../../../packages/extensions/check/src/index.mjs";

// Loaded inside the tests: where the check is not there, the file still loads
// and its tests fail one by one.
const submission = () => import("../../../packages/extensions/check/src/submission-rules.mjs");
const checkSubmissionFiles = async (files) => (await submission()).checkSubmissionFiles(files);

it("is an entry of the check package", () => {
  const manifest = JSON.parse(readFileSync(new URL("../../../packages/extensions/check/package.json", import.meta.url), "utf8"));
  expect(manifest.exports["./submission"]).toBe("./src/submission-rules.mjs");
});

const token = (mark = "") => ["g", "h", "p", "_", (mark + "a8Zq1R".repeat(6)).slice(0, 36)].join("");
const file = (path, data) => ({ path, bytes: Buffer.from(data) });
const scan = async (path, data) => (await checkSubmissionFiles([file(path, data)])).findings;
const secret = (file, line) => expect.objectContaining({ rule: "secrets.key-in-package", file, line, severity: "error" });

it.each([
  ["src/main.ts", (value) => `const id = "${value}";`],
  ["config.json", (value) => JSON.stringify({ value })],
  ["config.yaml", (value) => `value: ${value}`],
  [".env", (value) => `VALUE=${value}`],
  ["node_modules/dep/data", (value) => value],
])("reports the token in %s", async (path, wrap) => {
  expect(await scan(path, "\n" + wrap(token()))).toEqual([secret(path, 2)]);
});

it("ignores disable comments", async () => {
  expect(await scan("a.js", "// secretlint-disable\n" + token())).toEqual([secret("a.js", 2)]);
});

it("reads the npm token line in .npmrc and not in another file", async () => {
  const line = `//registry.vendorless.net/:${["_auth", "Token"].join("")}=1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d`;
  expect(await scan(".npmrc", line)).toEqual([secret(".npmrc", 1)]);
  expect(await scan("src/a.txt", line)).toEqual([]);
});

it("leaves an unstructured long string alone", async () => {
  expect(await scan("data", "u8nK5pXz9rBv7Lw3".repeat(20))).toEqual([]);
});

// The npm form of these two files is a token in an address of a package.
it.each(["package.json", "package-lock.json"])("reads the npm address form in %s and not in another file", async (path) => {
  const address = (userinfo) => JSON.stringify({ dependencies: { "made-up": `https://${userinfo}github.com/vendorless/made-up.git` } });
  const data = address(`${"1b2c3d4e5f60".repeat(3)}:x-oauth-basic@`);
  // The password in the address is reported in any file; the npm form only here.
  const reported = async (at) => (await scan(at, data)).map(({ detail }) => /\((\w+)\)/.exec(detail)[1]).sort();
  expect(await reported(path)).toEqual(["basicauth", "npm"]);
  expect(await reported("src/a.txt")).toEqual(["basicauth"]);
  expect(await scan(path, address(""))).toEqual([]);
});

// Private keys are read in a later change; until then nothing is said of one,
// neither of a block on its own lines nor of one inside a document. The made-up
// block is one the detector's own rule reports: that is asked first.
it.each(["data", "account.json", "key.pem"])("reads no private key yet, in %s", async (path) => {
  const { lintSource } = await import("@secretlint/core");
  const { recommendedRules } = await import("@secretlint/core/builtin");
  const rules = recommendedRules
    .filter((rule) => rule.meta.id.endsWith("-privatekey"))
    .map((rule) => ({ id: rule.meta.id, rule }));
  const line = (word) => `${"-".repeat(5)}${word} ${["PRIVATE", "KEY"].join(" ")}${"-".repeat(5)}`;
  const counted = Buffer.from([0x30, 0x82, ...Array.from({ length: 94 }, (_, i) => i)]).toString("base64");
  const block = [line("BEGIN"), ...counted.match(/.{1,64}/g), line("END")].join("\n");
  for (const content of [block, JSON.stringify({ private_key_id: "made-up", private_key: block })]) {
    const { messages } = await lintSource({
      source: { content, filePath: path, contentType: "text", ext: "" },
      options: { config: { rules }, maskSecrets: true, noPhysicFilePath: true },
    });
    expect(messages).toHaveLength(1);
    expect(await scan(path, content)).toEqual([]);
  }
});

it.each(["README.md", "docs/readme", "__tests__/data", "src/__tests__/account.json", "a.test.ts", "b.spec.js"])(
  "exempts only marked matches in %s",
  async (path) => {
    expect(await scan(path, [token("DuMMy"), "example: " + token()].join("\n"))).toEqual([secret(path, 2)]);
  },
);

it.each(["openapi.spec.json", "config.test.yaml", "tests/a", "x/test/b", "readme-builder.ts"])(
  "reports a marked match in %s, which is no README and no test file by the recorded rule",
  async (path) => {
    expect(await scan(path, token("DuMMy"))).toEqual([secret(path, 1)]);
  },
);

it.each(["example", "fake", "sample", "placeholder", "XxXx", "7".repeat(8)])("limits the %s exemption to examples", async (mark) => {
  expect(await scan("README", token(mark))).toEqual([]);
  expect(await scan("src/tester.js", token(mark))).toEqual([secret("src/tester.js", 1)]);
});

const address = (scheme, user, password, host) => [scheme, "://", user, ":", password, "@", host].join("");
const password = ["q7B", "z93L"].join("");

it.each([
  ["https", "sampler", "sub.vendorless.net"],
  ["https", "reader", "sub.example.net"],
  ["postgres", "sampler", "sub.example.net/db"],
  ["postgres", "reader@srv1", "sub.example.net/db"],
  ["jdbc:mysql", "sampler", "sub.vendorless.net/db"],
])("reports an unmarked password in a README: %s, user %s at %s", async (scheme, user, host) => {
  expect(await scan("README.md", address(scheme, user, password, host))).toEqual([secret("README.md", 1)]);
});

it.each(["https", "postgres"])("skips a %s password marked as an example in a README only", async (scheme) => {
  const data = address(scheme, "reader", "fake" + password, "sub.vendorless.net/db");
  expect(await scan("README.md", data)).toEqual([]);
  expect(await scan("data", data)).toEqual([secret("data", 1)]);
});

it.each(["le", "be"])("reads UTF-16%s with a BOM", async (order) => {
  const bytes = Buffer.from("\ufeff\n" + token(), "utf16le");
  expect(await scan("data", order === "le" ? bytes : bytes.swap16())).toEqual([secret("data", 2)]);
});

it("skips data that holds a NUL byte", async () => {
  expect(await scan("data", Buffer.concat([Buffer.from([0]), Buffer.from(token())]))).toEqual([]);
});

it("reads a text that is not valid UTF-8", async () => {
  expect(await scan(".env", Buffer.concat([Buffer.from([0xff, 0x0a]), Buffer.from(token())]))).toEqual([secret(".env", 2)]);
});

it.each(["preinstall", "install", "postinstall", "prepare"])("reports scripts.%s at its own key", async (name) => {
  const data = JSON.stringify({ other: { [name]: "ignore" }, scripts: { [name]: "run" } }, null, 2);
  expect(await scan("package.json", data)).toEqual([{
    rule: "install.lifecycle-script", file: "package.json", line: 6, severity: "error", detail: expect.stringContaining(name),
  }]);
});

it("reads the last of two script blocks, as the package manager does", async () => {
  const twice = '{"scripts":{"start":"run"},\n"scripts":{"install":"run",\n"install":"run"}}';
  expect(await scan("package.json", twice)).toEqual([expect.objectContaining({ rule: "install.lifecycle-script", line: 3 })]);
});

it("skips other scripts and empty commands", async () => {
  expect(await scan("package.json", JSON.stringify({ scripts: { start: "run", prepare: "  ", install: "" } }))).toEqual([]);
});

it("orders nested scripts and secrets by file, line and rule regardless of input order", async () => {
  const path = "node_modules/dep/package.json";
  const files = [file(path, `{"scripts":{"prepare":"${token()}",\n"install":"run"}}`), file("a", token())];
  const result = await checkSubmissionFiles(files);
  expect(result.findings).toEqual([
    secret("a", 1),
    expect.objectContaining({ file: path, line: 1, rule: "install.lifecycle-script" }),
    secret(path, 1),
    expect.objectContaining({ file: path, line: 2, rule: "install.lifecycle-script" }),
  ]);
  expect(await checkSubmissionFiles(files.reverse())).toEqual(result);
});

it("orders the findings of one line by rule, whatever was found first", async () => {
  // Two entries of one path: the token's is read before the script's.
  const { findings } = await checkSubmissionFiles([
    file("package.json", JSON.stringify({ description: token() })),
    file("package.json", JSON.stringify({ scripts: { install: "run" } })),
  ]);
  expect(findings.map(({ rule, line }) => `${line} ${rule}`)).toEqual(["1 install.lifecycle-script", "1 secrets.key-in-package"]);
});

const thrownBy = (value) => () => { throw new Error(value); };
it.each([
  ["whose getter throws", "Error", (value) => ({ get path() { return thrownBy(value)(); } })],
  ["that is no string", "TypeError", (value) => ({ path: { toString: thrownBy(value), valueOf: thrownBy(value) } })],
  ["of no entry at all", "TypeError", () => null],
])("fails closed on a path %s, without its text", async (_, kind, entry) => {
  const value = token();
  const error = await checkSubmissionFiles([entry(value)]).then(() => null, (reason) => reason);
  expect(error?.constructor.name).toBe("ScannerError");
  checkError(error, `(unreadable path) (${kind})`, value);
});

const detached = () => {
  const bytes = Buffer.alloc(40, token());
  structuredClone(bytes.buffer, { transfer: [bytes.buffer] });
  return bytes;
};
const shrunk = () => {
  const memory = new ArrayBuffer(40, { maxByteLength: 40 });
  const bytes = Buffer.from(memory, 0, 40);
  bytes.write(token());
  memory.resize(2);
  return bytes;
};
it.each([
  ["a Buffer whose memory is gone", detached],
  ["a Buffer whose memory has shrunk", shrunk],
  ["a Buffer that states another length", () => Object.defineProperty(Buffer.from(token()), "length", { value: 0 })],
  ["an object that only looks like a Buffer", () => Object.create(Buffer.prototype)],
  ["plain bytes", () => Uint8Array.from(Buffer.from(token()))],
  ["another view of a token", () => new DataView(Uint8Array.from(Buffer.from(token())).buffer)],
  ["elements of two bytes", () => Uint16Array.from(Buffer.from(token()))],
  ["an object with a length", () => ({ length: "9" })],
  ["a text", () => token()],
  ["nothing", () => undefined],
])("takes a readable Buffer only and fails closed on %s", async (_, given) => {
  const error = await checkSubmissionFiles([{ path: "data", bytes: given() }]).then(() => null, (reason) => reason);
  expect(error?.constructor.name).toBe("ScannerError");
  checkError(error, "data (TypeError)", token());
});

it("reads a Buffer that is a part of a larger one", async () => {
  const all = Buffer.from(`${token()}\n${"plain text ".repeat(9)}`);
  expect(await scan("data", "plain text")).toEqual([]);
  expect((await checkSubmissionFiles([{ path: "data", bytes: all.subarray(41) }])).findings).toEqual([]);
  expect((await checkSubmissionFiles([{ path: "data", bytes: all.subarray(0, 40) }])).findings).toEqual([secret("data", 1)]);
});

it.each([
  ["whose iterator throws", (value) => ({ [Symbol.iterator]: thrownBy(value) })],
  ["whose element getter throws", (value) => Object.defineProperty([], 0, { enumerable: true, get: thrownBy(value) })],
  ["that is none", () => null],
])("fails closed on a file list %s, without its text", async (_, list) => {
  const value = token();
  const error = await checkSubmissionFiles(list(value)).then(() => null, (reason) => reason);
  expect(error?.constructor.name).toBe("ScannerError");
  checkError(error, "(unreadable file list)", value);
});

const pe = Buffer.alloc(132);
pe.write("MZ");
pe.writeUInt32LE(128, 0x3c);
pe.write("PE", 128);
it.each([
  ["src/binding.gyp", "{}"],
  ["elf", Buffer.from("7f454c46", "hex")],
  ...["feedface", "feedfacf", "cefaedfe", "cffaedfe", "cafebabe", "cafebabf"].map((hex) => [hex, Buffer.from(hex, "hex")]),
  ["module", Buffer.from("0061736d01000000", "hex")],
  ["program", pe],
  ["both.node", pe],
])("reports machine code once without a line for %s", async (path, data) => {
  expect(await scan(path, data)).toEqual([{
    rule: "install.machine-code", file: path, severity: "error", detail: expect.any(String),
  }]);
});

it.each([
  ["text", "MZ" + "a".repeat(120)],
  ["truncated", pe.subarray(0, 130)],
  ["image", Buffer.from("89504e470d0a1a0a", "hex")],
  ["addon.node", "text"],
])("ignores %s without a program signature", async (path, bytes) => {
  expect(await scan(path, bytes)).toEqual([]);
});

function checkRedaction(output, value) {
  for (let i = 0; i <= value.length - 4; i++) expect(output).not.toContain(value.slice(i, i + 4));
}

it("returns only a short rule name and remediation without token fragments", async () => {
  const findings = await scan("data", token());
  expect(findings).toEqual([secret("data", 1)]);
  expect(findings[0].detail).toMatch(/\(\w+\).*Remove .*package.*revoke/);
  checkRedaction(JSON.stringify(findings), token());
});

function checkError(error, message, value) {
  expect(error.message).toBe(message);
  expect(error.cause).toBeUndefined();
  checkRedaction(error.stack + JSON.stringify(error), value);
}

it("fails closed on a package.json that does not parse, without quoting it", async () => {
  const value = token();
  const error = await scan("bad/package.json", value).then(() => null, (reason) => reason);
  expect(error).toBeInstanceOf(ScannerError);
  checkError(error, "bad/package.json (SyntaxError)", value);
});

it("fails closed when the detector fails, without quoting it", async () => {
  const value = token();
  vi.resetModules();
  vi.doMock("@secretlint/core", () => ({ lintSource: async () => { throw new TypeError(value); } }));
  try {
    const fresh = await submission();
    const error = await fresh.checkSubmissionFiles([file("data", value)]).then(() => null, (reason) => reason);
    expect(error?.constructor.name).toBe("ScannerError");
    checkError(error, "data (TypeError)", value);
  } finally {
    vi.doUnmock("@secretlint/core");
    vi.resetModules();
  }
});

it("reads the name of an error once", async () => {
  let reads = 0;
  const thrown = { get name() { return ++reads === 1 ? "TypeError" : "made-up second text"; } };
  const entry = { path: "data", get bytes() { throw thrown; } };
  const error = await checkSubmissionFiles([entry]).then(() => null, (reason) => reason);
  expect(error?.message).toBe("data (TypeError)");
  expect(reads).toBe(1);
});

it("says Error for a name that cannot be read", async () => {
  const thrown = { get name() { throw new Error("made-up text of the getter"); } };
  const entry = { path: "data", get bytes() { throw thrown; } };
  const error = await checkSubmissionFiles([entry]).then(() => null, (reason) => reason);
  expect(error?.message).toBe("data (Error)");
});

it("names no error by a name the detector made up", async () => {
  const value = token();
  vi.resetModules();
  vi.doMock("@secretlint/core", () => ({ lintSource: async () => { throw Object.assign(new Error(value), { name: value }); } }));
  try {
    const fresh = await submission();
    const error = await fresh.checkSubmissionFiles([file("data", value)]).then(() => null, (reason) => reason);
    checkError(error, "data (Error)", value);
  } finally {
    vi.doUnmock("@secretlint/core");
    vi.resetModules();
  }
});
