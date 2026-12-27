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

it("leaves an unstructured long string alone", async () => {
  expect(await scan("data", "u8nK5pXz9rBv7Lw3".repeat(20))).toEqual([]);
});

// A private key block is a key or no key by its encoded body alone. The made-up
// bodies are base64 of counted bytes.
const encoded = (bytes) => Buffer.from(Array.from({ length: bytes }, (_, i) => (i * 37 + 11) % 256)).toString("base64");
const body = encoded(96);
const shortest = encoded(48);
const tooShort = encoded(45);
const wrap = (text, width = 64) => text.match(new RegExp(`.{1,${width}}`, "g")).join("\n");
const plain = ["PRIVATE", "KEY"].join(" ");
const block = (type, between) => {
  const line = (word) => `${"-".repeat(5)}${word} ${type}${"-".repeat(5)}`;
  return [line("BEGIN"), between, line("END")].join("\n");
};
const keys = [
  ["a PKCS#8 key", block(plain, wrap(body))],
  ["an encrypted PKCS#8 key", block(`ENCRYPTED ${plain}`, wrap(body))],
  ["an RSA key", block(`RSA ${plain}`, wrap(body))],
  ["an EC key", block(`EC ${plain}`, wrap(body))],
  ["a DSA key", block(`DSA ${plain}`, wrap(body))],
  ["an OpenSSH key", block(`OPENSSH ${plain}`, wrap(body, 70))],
  ["a key with encryption header lines", block(`RSA ${plain}`, `Proc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,0A1B\n\n${wrap(body)}`)],
  ["the shortest key body", block(plain, shortest)],
  ["a body wrapped over lines of 32", block(plain, wrap(shortest, 32))],
  ["an indented block", block(plain, wrap(body)).replace(/^/gm, "    ")],
  ["a block with CRLF line breaks", block(plain, wrap(body)).replaceAll("\n", "\r\n")],
  ["a block with escaped line breaks", JSON.stringify(block(plain, wrap(body)))],
];
const noKeys = [
  ["a shortened example body", block(plain, tooShort)],
  ["dots in the body", block(plain, `${wrap(body)}\n...`)],
  ["header lines and no body", block(`RSA ${plain}`, "Proc-Type: 4,ENCRYPTED")],
  ["the two lines as constants", `const a = "${block(plain, '", b = "').replaceAll("\n", "")}";`],
  ["the two lines in a sentence", `It starts with ${block(plain, " and ends with ").replaceAll("\n", "")}`],
];

describe.each(["README.md", "tests/key.pem", "docs/setup.md"])("a private key block in %s", (path) => {
  it.each(keys)("reports %s", async (_name, data) => {
    expect(await scan(path, data)).toEqual([secret(path, 1)]);
  });

  it.each(noKeys)("reports nothing for %s", async (_name, data) => {
    expect(await scan(path, data)).toEqual([]);
  });
});

it.each(["account.json", "tests/account.json"])("judges the key block of a service account file in %s the same way", async (path) => {
  const account = (between) => JSON.stringify({ private_key_id: "made-up", private_key: block(plain, between) });
  expect(await scan(path, account(wrap(body)))).toEqual([secret(path, 1), secret(path, 1)]);
  expect(await scan(path, account(tooShort))).toEqual([]);
});

it.each(["README.md", "docs/readme", "__tests__/data", "src/__tests__/account.json", "a.test.ts", "b.spec.js"])(
  "exempts only marked matches in %s",
  async (path) => {
    expect(await scan(path, [token("DuMMy"), "example: " + token()].join("\n"))).toEqual([secret(path, 2)]);
  },
);

it.each(["openapi.spec.json", "config.test.yaml", "tests/a", "x/test/b"])(
  "reports a marked match in %s, which is no test file by the recorded rule",
  async (path) => {
    expect(await scan(path, token("DuMMy"))).toEqual([secret(path, 1)]);
  },
);

// A run of backslashes this long took minutes when each start read it again.
it("reads a key block with a long run of backslashes in linear time", async () => {
  const data = block(plain, "\\".repeat(200_000) + "x");
  const start = performance.now();
  expect(await scan("data", data)).toEqual([]);
  expect(performance.now() - start).toBeLessThan(5000);
});

// Three backslashes or more are a form that is not read: the block stays as it
// is written and is no base64 body. Each ending the reader knows is tried.
it.each([["n", 3], ["r", 3], ["/", 3], ["n", 200_000], ["r", 200_000], ["/", 200_000]])(
  "reports nothing for a key block with %s after %i backslashes",
  async (ending, run) => {
    const backslashes = "\\".repeat(run);
    const data = block(plain, ending === "/" ? body.replaceAll("/", backslashes + "/") : backslashes + ending + shortest);
    expect(data).toContain("\\".repeat(3) + ending);
    expect(await scan("data", data)).toEqual([]);
  },
);

it.each([["\\n"], ["\\r"], ["\\\\n"], ["\\\\r"]])("reads a key body after %j", async (ending) => {
  expect(await scan("data", block(plain, ending + shortest + ending))).toEqual([secret("data", 1)]);
});

it.each([
  ["line breaks", "\n", "\\\\n"],
  ["slashes", "/", "\\\\/"],
])("reads %s written with two backslashes in a key block", async (_, plainForm, writtenForm) => {
  const data = block(plain, wrap(body)).replaceAll(plainForm, writtenForm);
  expect(data).toContain(writtenForm);
  expect(await scan("data", data)).toEqual([secret("data", 1)]);
});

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
