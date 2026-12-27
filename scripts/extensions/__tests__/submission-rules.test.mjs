import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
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
const edge = (word) => ["-".repeat(5), word, " PRIVATE ", "KEY", "-".repeat(5)].join("");
const key = (body) => [edge("BEGIN"), body, edge("END")].join("\n");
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

it("leaves an unstructured long string alone", async () => {
  expect(await scan("data", "u8nK5pXz9rBv7Lw3".repeat(20))).toEqual([]);
});

it.each(["key.pem", "tests/key.pem"])("reports a private key in %s even with repeated characters", async (path) => {
  expect(await scan(path, "\n" + key(["M", "I", "A".repeat(126)].join("")))).toEqual([secret(path, 2)]);
});

// The shortest bodies of real keys: 64 characters, with other beginnings.
const short = (start) => [start, "Ab7q".repeat(16)].join("").slice(0, 64);

it.each(["M:C4", "M:Hc"])("reports a short private key that begins with %s", async (mark) => {
  const body = short(mark.replace(":", ""));
  for (const path of ["README.md", "tests/key.pem", "key.pem"]) {
    expect(await scan(path, key(body))).toEqual([secret(path, 1)]);
  }
});

it("reports a private key after header lines and one written with escaped line breaks", async () => {
  const headers = ["Proc-Type: 4,ENCRYPTED", "DEK-Info: AES-128-CBC,0A1B", "", short("abcd")].join("\n");
  expect(await scan("key.pem", key(headers))).toEqual([secret("key.pem", 1)]);
  expect(await scan("a.js", JSON.stringify(key(short("MC4C"))))).toEqual([secret("a.js", 1)]);
});

it("skips a shortened private key in a README and reports it elsewhere", async () => {
  const data = key(short("MIIE") + "...");
  expect(await scan("README.md", data)).toEqual([]);
  expect(await scan("docs/setup.md", data)).toEqual([secret("docs/setup.md", 1)]);
});

it("reports a key whose body is wrapped over short lines", async () => {
  const body = short("MC4C");
  const data = key([body.slice(0, 32), body.slice(32)].join("\n"));
  for (const path of ["README.md", "tests/key.pem", "key.pem"]) {
    expect(await scan(path, data)).toEqual([secret(path, 1)]);
  }
  expect(await scan("a.js", JSON.stringify(data))).toEqual([secret("a.js", 1)]);
});

it.each([
  ["two constants", `const a = "${edge("BEGIN")}", b = "${edge("END")}";`],
  ["a sentence", `A key starts with ${edge("BEGIN")} and ends with ${edge("END")}`],
  ["a form hint", key("...")],
])("reports nothing where no key body stands between the two lines: %s", async (_name, data) => {
  expect(await scan("src/main.ts", data)).toEqual([]);
});

const cutOff = (mark) => ["M", "I", "Ab7".repeat(14), mark, "Ab7".repeat(14)].join("");

it.each([
  ["a body shorter than any key", "MIshort" + "Ab7".repeat(5)],
  ["dots in its body", cutOff("...")],
  ["a placeholder in its body", cutOff("<value>")],
])("exempts a private key example with %s in a README only", async (_name, body) => {
  expect(await scan("README.md", key(body))).toEqual([]);
  expect(await scan("docs/setup.md", key(body))).toEqual([secret("docs/setup.md", 1)]);
});

it.each(["README.md", "docs/readme", "__tests__/data", "tests/a", "x/test/b", "a.test.ts", "b.spec.js"])(
  "exempts only marked matches in %s",
  async (path) => {
    expect(await scan(path, [token("DuMMy"), "example: " + token()].join("\n"))).toEqual([secret(path, 2)]);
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
  ["https", "reader", "127.0.0.1"],
  ["postgres", "sampler", "sub.example.net/db"],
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

const pe = Buffer.alloc(132);
pe.write("MZ");
pe.writeUInt32LE(128, 0x3c);
pe.write("PE", 128);
it.each([
  ["src/binding.gyp", "{}"],
  ["addon.NoDe", "text"],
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
