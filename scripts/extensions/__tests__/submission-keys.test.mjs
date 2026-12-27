import { describe, expect, it } from "vitest";

// Loaded inside the tests: where a module is not there, the file still loads and
// its tests fail one by one.
const submission = () => import("../../../packages/extensions/check/src/submission-rules.mjs");
const keyBlocks = () => import("../../../packages/extensions/check/src/key-blocks.mjs");

const scan = async (path, data) =>
  (await (await submission()).checkSubmissionFiles([{ path, bytes: Buffer.from(data) }])).findings;
const secret = (file, line) => expect.objectContaining({ rule: "secrets.key-in-package", file, line, severity: "error" });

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
  ["a body that ends in one padding sign", block(plain, wrap(encoded(50)))],
  ["a body that ends in two padding signs", block(plain, wrap(encoded(49)))],
  ["a body wrapped over lines of 32", block(plain, wrap(shortest, 32))],
  ["an indented block", block(plain, wrap(body)).replace(/^/gm, "    ")],
  ["a block with CRLF line breaks", block(plain, wrap(body)).replaceAll("\n", "\r\n")],
  ["a block with escaped line breaks", JSON.stringify(block(plain, wrap(body)))],
];
const noKeys = [
  ["a shortened example body", block(plain, tooShort)],
  ["dots in the body", block(plain, `${wrap(body)}\n...`)],
  ["a space inside a line", block(plain, `${body.slice(0, 20)} ${body.slice(20)}`)],
  ["a length that is no multiple of four", block(plain, `${body}A`)],
  ["bits set under the padding", block(plain, `${encoded(49).slice(0, -3)}B==`)],
  ["header lines and no body", block(`RSA ${plain}`, "Proc-Type: 4,ENCRYPTED")],
  ["a header line after the body began", block(plain, `${wrap(body)}\nProc-Type: 4`)],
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

it("names the line of every block, and a line once", async () => {
  const one = block(plain, shortest);
  const flat = JSON.stringify([one, one]);
  expect(await scan("data", `a\n${one}\nb\n${one}\n${flat}`)).toEqual([secret("data", 2), secret("data", 6), secret("data", 9)]);
});

it.each(["account.json", "tests/account.json"])("reports the key inside a service account document in %s", async (path) => {
  const account = (between) => JSON.stringify({ type: "service_account", private_key_id: "made-up", private_key: block(plain, between) });
  expect(await scan(path, account(wrap(body)))).toEqual([secret(path, 1)]);
  expect(await scan(path, account(tooShort))).toEqual([]);
});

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

// Three backslashes or more are a form that is not read.
it.each(["n", "r", "/"])("reports nothing for a key block with %s after three backslashes", async (ending) => {
  const run = "\\".repeat(3);
  const data = block(plain, ending === "/" ? body.replaceAll("/", `${run}/`) : run + ending + shortest);
  expect(data).toContain(run + ending);
  expect(await scan("data", data)).toEqual([]);
});

// The work is counted, not timed: every character is read once, whatever stands
// between, and nothing but `charAt` and `length` is asked of the text.
it.each(["x", "n", "r", "/", "\\"])("reads each character once, also in a long run of backslashes before %j", async (ending) => {
  const { isKeyBody } = await keyBlocks();
  const data = `${shortest}\n${"\\".repeat(200_000)}${ending}\n${shortest}`;
  let reads = 0;
  const text = { length: data.length, charAt: (i) => (reads++, data.charAt(i)) };
  expect(isKeyBody(text)).toBe(false);
  expect(reads).toBe(data.length);
});

// Counted as above: a body read from every one of the first lines would ask for
// many times the characters of the text.
it("reads one body when many first lines stand before one end line", async () => {
  const { keyBlockLines } = await keyBlocks();
  const first = block(plain, "").split("\n")[0];
  const data = `${`${first}\n`.repeat(10_000)}${block(plain, shortest)}`;
  let reads = 0;
  const content = Object.assign(new String(data), { charAt: (i) => (reads++, data.charAt(i)) });
  expect(keyBlockLines(content)).toEqual([10_001]);
  expect(reads).toBeGreaterThan(shortest.length);
  expect(reads).toBeLessThan(2 * shortest.length);
});
