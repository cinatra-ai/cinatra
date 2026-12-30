// cinatra#7703: the check for a submitted package finds tokens, keys, install scripts and machine code.
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { RULE_DAYS, ScannerError } from "../../../packages/extensions/check/src/conformance-rules.mjs";

// Loaded inside the tests: where the check is not there, each test fails by its own assertion.
async function checkSubmissionFiles(files, options) {
  const loaded = await import("../../../packages/extensions/check/src/submission-rules.mjs").catch(() => ({}));
  expect(loaded.checkSubmissionFiles, "the check package has the submission check").toBeTypeOf("function");
  return loaded.checkSubmissionFiles(files, options);
}
const file = (path, content) => ({ path, bytes: Buffer.from(content) });
const scan = async (path, content) => (await checkSubmissionFiles([file(path, content)])).findings;
const script = (path, name) => ({ rule: "install.lifecycle-script", file: path, severity: "error", detail: `Remove scripts.${name}: a package runs nothing when it is installed.` });
const machine = (path) => ({ rule: "install.machine-code", file: path, severity: "error", detail: "Remove native build files and compiled programs from the package." });
/** The sentence of an error. Beside it the error holds only the places in the code, and none of `values` anywhere. */
const PLACE = /^ {4}at .*(?::\d+:\d+|<anonymous>|index \d+)\)?$/;
const sentenceOf = (error, ...values) => {
  expect(Reflect.ownKeys(error).sort()).toEqual(["message", "stack"]);
  expect(error.name).toBe("Error");
  expect(error.stack.startsWith(`Error: ${error.message}\n`)).toBe(true);
  for (const line of error.stack.slice(`Error: ${error.message}\n`.length).split("\n")) expect(line).toMatch(PLACE);
  for (const value of values) for (const line of value.split("\n")) expect(error.stack).not.toContain(line);
  return error.message;
};
const failure = async (files, ...values) => {
  const error = await checkSubmissionFiles(files).then(() => null, (reason) => reason);
  expect(error).toBeInstanceOf(ScannerError);
  sentenceOf(error, ...values);
  return error;
};

it("is an entry of the check package, and its rules have their day", () => {
  const manifest = JSON.parse(readFileSync(new URL("../../../packages/extensions/check/package.json", import.meta.url), "utf8"));
  expect(manifest.exports["./submission"]).toBe("./src/submission-rules.mjs");
  expect(Object.values(RULE_DAYS).flat()).toEqual(expect.arrayContaining(["install.lifecycle-script", "install.machine-code", "secrets.key-in-package"]));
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
    const error = await failure([file("a/package.json", content)], "made-up words");
    expect(error.message).toBe("a/package.json is no valid JSON; the check fails closed.");
    expect(error.cause).toBeUndefined();
  }
});

it("ends with an error for a package.json whose bytes are no UTF-8, inside a text too", async () => {
  const written = (...bytes) => Buffer.concat([Buffer.from('{"name":"'), Buffer.from(bytes), Buffer.from('"}')]);
  // A byte that no character has, a character cut short, and a slash written with one byte too many.
  for (const content of [written(0xff), written(0xe2, 0x82), written(0xc0, 0xaf)]) {
    const error = await failure([file("a/package.json", content)], '{"name":"');
    expect(error.message).toBe("a/package.json is no valid JSON; the check fails closed.");
    expect(error.cause).toBeUndefined();
  }
  expect(await scan("a/package.json", written(0xe2, 0x82, 0xac))).toEqual([]);
});

it("ends with an error for an entry in another form", async () => {
  for (const bytes of ["text", undefined, [0x7f], new ArrayBuffer(4), Object.create(Uint8Array.prototype)]) {
    expect((await failure([{ path: "a", bytes }])).message).toBe("the content of entry 1 of the file list is no Uint8Array; the check fails closed.");
  }
  for (const path of [undefined, 1, new String("a")]) {
    expect((await failure([{ path, bytes: Buffer.from("") }])).message).toBe("the path of entry 1 of the file list is no text; the check fails closed.");
  }
});

it("ends with an error for a path that is not plain", async () => {
  for (const path of ["src\\package.json", "a/package.json/.", "package.json/", "../package.json", "/package.json"]) {
    expect((await failure([file(path, '{"scripts":{"install":"run"}}')])).message).toBe("the path of entry 1 of the file list is no plain path below the package folder; the check fails closed.");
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

// Made-up values, put together here so that no file of this repository holds one.
const token = (mark = "") => ["gh", "p_", (mark + "a8Zq1R".repeat(6)).slice(0, 36)].join("");
const secret = (path, line) => ({ rule: "secrets.key-in-package", file: path, line, severity: "error", detail: "Remove the token or key from the package and make it invalid where it was issued." });
/** The lines of a private key block: `size` made-up bytes as its body. */
const keyBlock = (type = "", size = 120, between = []) => {
  const line = (word) => `${"-".repeat(5)}${word} ${type}${["PRIVATE", "KEY"].join(" ")}${"-".repeat(5)}`;
  const body = Buffer.from(Array.from({ length: size }, (_, n) => (n * 7 + 48) % 256)).toString("base64");
  return [line("BEGIN"), ...between, ...body.match(/.{1,64}/g), line("END")];
};

const first40 = keyBlock()[0] + keyBlock()[1].slice(0, 40);

describe("tokens", () => {
  it.each([
    ["src/main.ts", (value) => `const id = "${value}";`],
    ["config.json", (value) => JSON.stringify({ value })],
    [".env", (value) => `VALUE=${value}`],
    ["node_modules/dep/data", (value) => value],
    ["a.bin", (value) => `\0\u0001${value}\0`],
  ])("reports a token in %s with its line", async (path, wrap) => {
    expect(await scan(path, `\n${wrap(token())}\n`)).toEqual([secret(path, 2)]);
  });

  it.each([
    ["a long text without a known form", "u8nK5pXz9rBv7Lw3".repeat(20)],
    ["a token that is cut short", token().slice(0, 20)],
    // Stated limits: a password in an address.
    ...["https", "mongodb", "mysql", "postgres"].map((scheme) => [`a password in an address, for ${scheme}`, [scheme, "://", "reader", ":", "q7Bz93Lw", "@", "db.made-up.net/x"].join("")]),
  ])("says nothing of %s", async (_what, text) => {
    expect(await scan("src/a.ts", text)).toEqual([]);
  });

  it("reports a token below a comment that switches the detector off", async () => {
    // Nothing may follow the word on its line: the detector would read it as the name of a rule.
    expect(await scan("a.sh", `# secretlint-disable\n${token()}`)).toEqual([secret("a.sh", 2)]);
  });

  it("reads the npm token line in .npmrc, and not in another file", async () => {
    const line = `//registry.made-up.net/:${["_auth", "Token"].join("")}=1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d`;
    expect(await scan(".npmrc", line)).toEqual([secret(".npmrc", 1)]);
    expect(await scan("src/a.txt", line)).toEqual([]);
  });

  // The rule of the detector looks at the first sign behind the line's name alone.
  it.each([
    ["a variable", "${NPM_TOKEN}", 0], ["a quoted variable", '"${NPM_TOKEN}"', 1], ["a word in place of the token", "YOUR_TOKEN", 1],
    ["nothing and another line", "\nregistry=x", 1], ["nothing", "", 0],
  ])("reads an npm token line with %s: %s gives %i", async (_what, value, count) => {
    expect(await scan(".npmrc", `${["_auth", "Token"].join("")}=${value}`)).toEqual(Array(count).fill(secret(".npmrc", 1)));
  });

  it.each(["le", "be"])("reads UTF-16%s with a byte order mark", async (order) => {
    const bytes = Buffer.from(`\ufeff\n${token()}`, "utf16le");
    expect(await scan("a.txt", order === "le" ? bytes : bytes.swap16())).toEqual([secret("a.txt", 2)]);
  });

  it("reads each token whole behind any number of byte order marks", async () => {
    // The mark of the example ends with the last sign of the token.
    const marked = `${token().slice(0, -4)}fake`;
    for (const start of ["", "\ufeff", "\ufeff\ufeff"]) expect(await scan("README.md", `${start}${marked}\n${token()}`)).toEqual([secret("README.md", 2)]);
  });

  it("reads on behind a byte that is no UTF-8", async () => {
    expect(await scan("a.txt", Buffer.concat([Buffer.from([0xff, 0x0a]), Buffer.from(token())]))).toEqual([secret("a.txt", 2)]);
  });
});

/** Each character of a text as a number. */
const numbers = (text, start, size) => text.replace(/[^]/g, (sign) => start + sign.charCodeAt(0).toString(16).padStart(size, "0"));
/** What stands behind the first line of a key block, written in another way. */
const behind = (write) => (text) => text.replace(/^([^]*?(?:KEY|CERTIFICATE)-{5})([^]*)$/, (_, begin, rest) => begin + write(rest));
const marks = (write) => behind((rest) => rest.replace(/[^A-Za-z0-9]/g, write));
// The same table is read as it stands and in each of these forms.
const WRITINGS = [
  ["as it stands", (text) => text],
  ["in a document", (text) => JSON.stringify({ text })],
  ["in a document that is a text of another one", (text) => JSON.stringify({ file: JSON.stringify({ text }) })],
  ["with each mark as a number", marks((sign) => numbers(sign, "\\u", 4))],
  ["with each mark as a number, in a text of another one", marks((sign) => numbers(sign, "\\\\u", 4).toUpperCase().replaceAll("U", "u"))],
  // Two digits name only the first 256 characters.
  ["with each mark as a byte", marks((sign) => (sign > "\u00ff" ? numbers(sign, "\\u", 4) : numbers(sign, "\\x", 2)))],
  ["with each character as a number", behind((rest) => numbers(rest, "\\u", 4))],
];

describe.each(WRITINGS)("private key blocks, %s", (_form, write) => {
  it.each([
    ["a key on its own lines", keyBlock().join("\n")],
    ["lines that end with a carriage return", keyBlock().join("\r\n")],
    ["a short key, one line of 64 characters", keyBlock("", 48).join("\n")],
    ...["RSA ", "EC ", "DSA ", "OPENSSH ", "ENCRYPTED "].map((type) => [`a block of the type ${type}`, keyBlock(type).join("\n")]),
    ...[["a space", " "], ["nothing", ""], ["a tab", "\t"], ["three spaces", "   "]].map(([what, gap]) => [`a key with the headers of an encrypted one, ${what} behind the colon`, keyBlock("RSA ", 120, [`Proc-Type:${gap}4,ENCRYPTED`, `DEK-Info:${gap}AES-128-CBC,0A1B2C3D4E5F60718293A4B5C6D7E8F9`, ""]).join("\n")]),
    ["a key with a header, whose lines end with the line separator", keyBlock("RSA ", 120, ["Proc-Type: 4,ENCRYPTED", ""]).join("\u2028")],
    ["a key in a list of texts", JSON.stringify(keyBlock(), null, 2).slice(1).trim()],
    ["an indented key", keyBlock().join("\n    ")],
    ...["#", "//", "///", "--", ";", "%", "*", "!", ">", "'", '"', "|", "+", "REM", "rem", "dnl"].map((mark) => [`a key in a comment with ${mark} on each line`, keyBlock().map((line) => `${mark} ${line}`).join("\n")]),
    // An empty line of the block is the mark alone.
    ...["#", "//", "REM", "rem", "dnl"].flatMap((mark) => ["\n", "\r\n"].map((end) => [`an encrypted key in a comment with ${mark}, its lines ended by ${JSON.stringify(end)}`,
      keyBlock("RSA ", 120, ["Proc-Type: 4,ENCRYPTED", "DEK-Info: AES-128-CBC,0A1B2C3D4E5F60718293A4B5C6D7E8F9", ""]).map((line) => `${mark} ${line}`.trimEnd()).join(end)])),
    ["a key behind a comment word alone on its line", keyBlock("", 120, ["REM", "dnl"]).join("\n")],
    ["a key in a comment without a space behind the mark", `//${keyBlock().join("\n//")}`],
    ["a key in a block comment", `/*${keyBlock().join("\n * ")}\n */`],
    ["a key in a comment of a page", `<!-- ${keyBlock().join("\n")} -->`],
    ["a key on one line", keyBlock().join("")],
    ["a key on one line with spaces", keyBlock().join(" ")],
    ["a key whose last line is missing", keyBlock().slice(0, -1).join("\n")],
    ["a key in the comments of a Basic program", keyBlock().map((line) => `Rem ${line}`).join("\n")],
    ["a key behind very many blank lines, signs and headers", [keyBlock()[0], "\n".repeat(300), "\u{1f511} ".repeat(300), ...Array(50).fill(`Made-Up: ${"\u{1f511}".repeat(300)}`), "", ...keyBlock().slice(1)].join("\n")],
    ["a body of 40 slashes and two letters, behind 200 spaces", [keyBlock()[0], `${" ".repeat(200)}${"/".repeat(40)}Ab`, keyBlock().at(-1)].join("\n")],
    ...[["38 slashes", "/".repeat(38)], ["40 slashes", "/".repeat(40)], ["38 plus signs", "+".repeat(38)]].flatMap(([what, signs]) => ['"', "'", '# "', 'b"', '// "', 'REM "', '+ "'].map((start) =>
      [`a quoted body of ${what} and two letters, behind ${start}`, [keyBlock()[0], `${start}${signs}Ab"`, keyBlock().at(-1)].join("\n")])),
    ...["REM", "dnl"].map((word) => [`a body of 38 slashes and ${word}`, [keyBlock()[0], `// ${"/".repeat(38)}${word}`, keyBlock().at(-1)].join("\n")]),
    ["a row of 38 slashes with a word behind it, which is no key (a stated limit)", [keyBlock()[0], `${"/".repeat(38)}made up`].join("\n")],
    ["a key of texts with a letter before the quote", keyBlock().map((line) => `    b"${line}\n"`).join("\n")],
    ["a block of a type with several words", keyBlock(`${"MADE".repeat(9)} UP `).join("\n")],
    // 28, 29 and 30 bytes are 40 characters, the shortest body that is read. The first two end in == and =.
    ...[28, 29].map((size) => [`the shortest key, of ${size} bytes`, keyBlock("", size).join("\n")]),
    ...["+", "/", "+/+", "REM", "dnl"].map((start) => [`the shortest key, starting with ${start}`, [keyBlock()[0], start + keyBlock("", 30)[1].slice(start.length), keyBlock().at(-1)].join("\n")]),
  ])("reports %s, where it starts", async (_what, text) => {
    expect(await scan("a.txt", `made-up\n${write(text)}`)).toEqual([secret("a.txt", 2)]);
  });

  const [first, ...rest] = keyBlock();
  it.each([
    ["a block with dots in place of the key", [first, "...", rest.at(-1)].join("\n")],
    ["a block with words in place of the key", [first, "PASTE YOUR KEY HERE", rest.at(-1)].join("\n")],
    ["the first line alone", first],
    ["a first line with six hyphens on each side", [`-${first}-`, ...rest].join("\n")],
    ["a first line with six hyphens before it", [`-${first}`, ...rest].join("\n")],
    ["a first line with six hyphens behind it", [`${first}-`, ...rest].join("\n")],
    ["a first line in a comment of hyphens without a blank", [`--${first}`, ...rest].join("\n")],
    ["a first line in the removed line of a patch", [`-${first}`, ...rest.map((line) => `-${line}`)].join("\n")],
    ["a block directly behind the last line of another one", `${rest.at(-1)}${first}\n${rest.join("\n")}`],
    ["a first line with four hyphens before it", [first.slice(1), ...rest].join("\n")],
    ["a first line with four hyphens behind it", [first.slice(0, -1), ...rest].join("\n")],
    ["a block with a word behind its first line", [`${first} and so on`, ...rest].join("\n")],
    ["a block with a line of text before its body", [first, "made up", ...rest].join("\n")],
    ["encoded text behind the last line of an empty block", [first, rest.at(-1), rest[0]].join("\n")],
    ["a header whose name reads as a body", [first, `${"Ab1".repeat(14)}: made up`, rest.at(-1)].join("\n")],
    ["a header whose value reads as a body", [first, `Made-Up: ${rest[0]}`, rest.at(-1)].join("\n")],
    ["code that looks for the first line", `if (text.includes("${first}"))\n  readTheWholeFileOfTheMadeUpExample(text);`],
    ...["", "+", "/", "+/+"].map((start) => [`a body of 39 characters, starting with ${start || "a letter"}`, [first, start + keyBlock("", 30)[1].slice(start.length + 1), rest.at(-1)].join("\n")]),
    ["a body of 36 characters, 27 bytes", keyBlock("", 27).join("\n")],
    ["a body of 37 characters with three signs behind it", [first, `${keyBlock("", 30)[1].slice(3)}===`, rest.at(-1)].join("\n")],
    ...["\r", "\t", " ", "\u2028"].map((mark) => [`a body of 39 characters between two of ${JSON.stringify(mark)}`, `${first}${mark}${keyBlock("", 30)[1].slice(1)}${mark}${rest.at(-1)}`]),
    ...["+", "/", "+/"].map((sign) => [`a line of ${sign} in place of the key`, [first, sign.repeat(40), rest.at(-1)].join("\n")]),
    ["a public key", keyBlock().join("\n").replaceAll("PRIVATE", "PUBLIC")],
    ["a certificate", keyBlock().join("\n").replaceAll(["PRIVATE", "KEY"].join(" "), "CERTIFICATE")],
  ])("says nothing of %s", async (_what, text) => {
    expect(await scan("a.txt", write(text))).toEqual([]);
  });
});

describe("private key blocks", () => {
  it.each([
    ...["\\r\\n", "\\t\\n", "\\011", "\\012", "\\015"].map((end) => [`a key whose lines are parted by ${end}`, keyBlock().join(end)]),
    ...[(text) => text, (text) => JSON.stringify({ text })].map((write, at) => [`a key put together from texts${at ? ", in a document" : ""}`, write(keyBlock().map((line) => `"${line}\\n"`).join(" +\n  "))]),
    ["a key whose signs have a backslash", [keyBlock()[0], "+b/9".repeat(16), keyBlock().at(-1)].join("\\n").replace(/[+/]/g, "\\$&")],
  ])("reports %s", async (_what, text) => {
    expect(await scan("a.txt", text)).toEqual([secret("a.txt", 1)]);
  });

  it("counts the lines as the detector does, whatever ends them", async () => {
    for (const end of ["\n", "\r\n", "\r", "\u2028"]) {
      expect(await scan("a.txt", ["made-up", token(), ...keyBlock()].join(end)), JSON.stringify(end)).toEqual([secret("a.txt", 2), secret("a.txt", 3)]);
    }
  });

  it("reports each of two keys, and one in a README and in a test file, also when it is marked as an example", async () => {
    const two = [...keyBlock(), ...keyBlock("RSA ")].join("\n");
    expect(await scan("a.txt", two)).toEqual([secret("a.txt", 1), secret("a.txt", keyBlock().length + 1)]);
    const marked = keyBlock().with(1, `example${keyBlock()[1].slice(7)}`);
    for (const path of ["README.md", "src/a.test.ts"]) {
      for (const block of [keyBlock(), marked]) expect(await scan(path, block.join("\n"))).toEqual([secret(path, 1)]);
    }
  });

  const [first] = keyBlock();
  // The last sign of the written character would be the 40th.
  it.each(["\\n", "\\r", "\\t", "\\011", "\\012", "\\015", "\\\\n"])("says nothing of a body of 39 characters behind a written %s", async (mark) => {
    expect(await scan("a.txt", `${first}${mark}${keyBlock("", 30)[1].slice(1)}${mark}`)).toEqual([]);
  });

  // A comment sign and a body meet at every length. Each line holds nothing but signs, one word with a letter in it and
  // what can stand behind a text, so whether it holds 40 encoded characters in a row is the whole question.
  const signs = ["", "#", "//", "///", "--", ";", "%", "*", "/*", "!", ">", "'", '"', "`", "|", "+", "REM", "rem", "dnl", 'b"', "rb'", '// "', 'REM "', '# b"'];
  it.each(signs.flatMap((sign) => ["", " "].map((blank) => [`${sign}${blank}`])))("reads a line behind the sign '%s' as a body from 40 encoded characters on", async (sign) => {
    const wrong = [];
    for (const mark of ["/", "+"]) for (const word of ["Ab", "REM", "dnl", 'b"', 'Ab"', "9=", "A=="]) for (let count = 36; count <= 41; count += 1) for (const behind of ["", " ", ": x", " type: x", '", type: "x"', " */"]) {
      const line = `${sign}${mark.repeat(count)}${word}${behind}`;
      const found = (await scan("a.txt", `${first}\n${line}`)).length === 1;
      if (found !== /[A-Za-z0-9+/]{38}(?:[A-Za-z0-9+/]{2}|[A-Za-z0-9+/]=|==)/.test(line)) wrong.push(line);
    }
    expect(wrong).toEqual([]);
  });

  // Stated limits: characters that are written in another way.
  it.each(["&#10;", "%0D%0A"])("says nothing of a key whose line ends are written as %s", async (end) => {
    expect(await scan("a.txt", keyBlock().join(end))).toEqual([]);
  });

  it("ends in good time for a text made to keep the search busy", async () => {
    // Header names made of comment words: only a blank behind the word makes it one.
    const words = `${first}\n${`${"rem-".repeat(9)}rem: x\n`.repeat(5)}`.repeat(1500);
    const busy = [words, `${first}\n${`${"-".repeat(39)}: x\n`.repeat(6)}`, `${first}\n${`${"\\".repeat(8)}na: x`.repeat(6)}`, `${first}\n${"a: .".repeat(5000)}`, `${first}\n${"/+".repeat(5000)}`, `${first}${"\\".repeat(200_000)}`, `${first}${"\\u00".repeat(5000)}`, `${first}\n${"a: \n".repeat(5000)}`, `${first}\n${`${"A".repeat(39)} `.repeat(5000)}`, `${first}\n`.repeat(5000)].join("!");
    const started = Date.now();
    expect(await scan("a.txt", busy)).toEqual([]);
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

it("finds each of very many keys in good time, on its line", async () => {
  const text = `${first40}\n`.repeat(60_000);
  const started = Date.now();
  const { findings } = await checkSubmissionFiles([file("a.txt", text)]);
  expect(Date.now() - started).toBeLessThan(5000);
  expect(findings.map(({ line }) => line)).toEqual(Array.from({ length: 60_000 }, (_, at) => at + 1));
});

describe("values marked as an example", () => {
  it.each(["README.md", "docs/readme", "src/__tests__/data", "a.test.ts", "b.spec.js"])("are not reported in %s, and an unmarked one is", async (path) => {
    expect(await scan(path, [token("DuMMy"), token("7".repeat(8))].join("\n"))).toEqual([]);
    expect(await scan(path, `example: ${token()}`)).toEqual([secret(path, 1)]);
  });

  it.each(["src/a.ts", "openapi.spec.json", "tests/a.txt", "readme-builder.ts", "src/__tests__"])("are reported in %s, which is no README and no test file", async (path) => {
    expect(await scan(path, token("DuMMy"))).toEqual([secret(path, 1)]);
  });
});

describe("the road", () => {
  const files = [file("a.txt", token()), file("b.node", ""), file("package.json", '{"scripts":{"install":"run"}}')];
  it("makes each finding an error at a submission and a warning at an install", async () => {
    const severities = async (options) => (await checkSubmissionFiles(files, options)).findings.map(({ severity }) => severity);
    expect(await severities()).toEqual(["error", "error", "error"]);
    expect(await severities({ road: "submission" })).toEqual(["error", "error", "error"]);
    expect(await severities({ road: "install" })).toEqual(["warning", "warning", "warning"]);
  });
  it("is one of the two", async () => {
    const error = await checkSubmissionFiles(files, { road: "other" }).then(() => null, (reason) => reason);
    expect(error).toBeInstanceOf(ScannerError);
    expect(sentenceOf(error)).toBe("the road is neither submission nor install; the check fails closed.");
  });
});

// Two packages that differ only in the value get the same output, so no text of a file is in it. The two values differ
// from their first sign on, apart from what makes them a token or a key block.
const otherCase = (line) => line.replace(/[a-z]/gi, (sign) => (sign === sign.toLowerCase() ? sign.toUpperCase() : sign.toLowerCase()));
describe.each([
  ["a token", token(), token().replaceAll("a8Zq1R", "k3Yp7T")],
  ["a private key", keyBlock().join("\n"), keyBlock().map((line) => (line.startsWith("-") ? line : otherCase(line))).join("\n")],
])("no output holds text of a file with %s", (_what, one, other) => {
  const outcome = (list, value) => checkSubmissionFiles(list).catch((reason) => {
    expect(reason).toBeInstanceOf(ScannerError);
    return sentenceOf(reason, value);
  });
  // The whole output is compared, so text that both packages hold would show as well.
  it.each([
    ["a token or key", (value) => [file("src/a.txt", `made-up\n${value}`)], { findings: [secret("src/a.txt", 2)] }],
    ["machine code", (value) => [file("src/binding.gyp", value)], { findings: [machine("src/binding.gyp"), secret("src/binding.gyp", 1)] }],
    ["an install script", (value) => [file("package.json", JSON.stringify({ scripts: { install: value }, note: value }))], { findings: [script("package.json", "install"), secret("package.json", 1), secret("package.json", 1)] }],
    ["a package.json that is no JSON", (value) => [file("package.json", `made-up ${value}`)], "package.json is no valid JSON; the check fails closed."],
    ["an entry of another form", (value) => [{ path: "a.txt", bytes: value }], "the content of entry 1 of the file list is no Uint8Array; the check fails closed."],
  ])("%s", async (_form, listOf, output) => {
    expect(one).not.toBe(other);
    expect(await outcome(listOf(one), one)).toEqual(output);
    expect(await outcome(listOf(other), other)).toEqual(output);
  });
});

describe("a path that holds a token or key itself", () => {
  const folder = `src/a-${token()}`;
  it("is replaced by the number of its entry in every finding, and the path beside it is not", async () => {
    const files = [file("a.txt", token()), file(`${folder}/b.txt`, token()), file(`${folder}/binding.gyp`, "{}"), file(`${folder}/package.json`, '{"scripts":{"install":"run"}}')];
    const { findings } = await checkSubmissionFiles(files);
    expect(findings).toEqual([
      secret("a.txt", 1), secret("(entry 2 of the file list)", 1), machine("(entry 3 of the file list)"),
      script("(entry 4 of the file list)", "install"),
    ]);
  });
  it.each(["package.json", "b.node", ".npmrc"])("is replaced when it holds an npm token line in front of %s", async (name) => {
    const path = `src/${["_auth", "Token"].join("")}=made-up/${name}`;
    if (name === "package.json") {
      expect((await failure([file(path, "{")], "made-up")).message).toBe("(entry 1 of the file list) is no valid JSON; the check fails closed.");
      expect(await scan(path, '{"scripts":{"install":"run"}}')).toEqual([script("(entry 1 of the file list)", "install")]);
    } else expect(await scan(path, Buffer.from("7f454c46", "hex"))).toEqual([machine("(entry 1 of the file list)")]);
  });
  it("keeps its place in the order of the paths", async () => {
    const files = Array.from({ length: 11 }, (_, at) => file(`${folder}/${String.fromCharCode(97 + at)}.node`, "")).concat(file("z.node", ""), file("a.node", ""));
    const { findings } = await checkSubmissionFiles(files);
    expect(findings.map((finding) => finding.file)).toEqual(["a.node", ...Array.from({ length: 11 }, (_, at) => `(entry ${at + 1} of the file list)`), "z.node"]);
  });
  it("is replaced in an error, also when the value is marked as an example", async () => {
    for (const path of [folder, `src/__tests__/${token("fake")}`]) {
      expect((await failure([file(`${path}/package.json`, "{")], path)).message).toBe("(entry 1 of the file list) is no valid JSON; the check fails closed.");
    }
  });
});

it.each([null, undefined, "text", 1])("names an entry that is no file by its number: %s", async (entry) => {
  const error = await failure([file("a.txt", "text"), entry]);
  expect(error).toBeInstanceOf(ScannerError);
  expect(error.message).toBe("entry 2 of the file list is no file; the check fails closed.");
});

it.each([
  ["throws", async () => { throw new TypeError(token()); }],
  ["names itself after what it read", async () => { throw Object.assign(new Error(token()), { name: token() }); }],
])("ends with an error that quotes nothing when the search %s", async (_how, lintSource) => {
  vi.resetModules();
  vi.doMock("@secretlint/core", () => ({ lintSource }));
  try {
    const error = await checkSubmissionFiles([file("a.txt", token())]).then(() => null, (reason) => reason);
    expect(sentenceOf(error, token())).toBe("the search for tokens and keys failed in entry 1 of the file list; the check fails closed.");
  } finally {
    vi.doUnmock("@secretlint/core");
    vi.resetModules();
  }
});
