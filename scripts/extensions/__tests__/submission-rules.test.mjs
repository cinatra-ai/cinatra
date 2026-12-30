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
const secret = (path, line) => ({ rule: "secrets.key-in-package", file: path, line, severity: "error", detail: "Remove the token or key from the package and make it invalid where it was issued." });
// Made-up values, put together here so that no file of this repository holds one.
const token = (mark = "") => ["gh", "p_", (mark + "a8Zq1R".repeat(6)).slice(0, 36)].join("");
const NPM_LINE = `${["_auth", "Token"].join("")}=`;

it("is an entry of the check package, and its rules have their day", () => {
  const manifest = JSON.parse(readFileSync(new URL("../../../packages/extensions/check/package.json", import.meta.url), "utf8"));
  expect(manifest.exports["./submission"]).toBe("./src/submission-rules.mjs");
  expect(Object.values(RULE_DAYS).flat()).toEqual(expect.arrayContaining(["install.lifecycle-script", "install.machine-code", "secrets.key-in-package"]));
});

it.each(["preinstall", "install", "postinstall", "prepare"])("reports scripts.%s of a package.json at the root and in a folder", async (name) => {
  for (const path of ["package.json", "node_modules/dep/package.json"]) {
    expect(await scan(path, JSON.stringify({ scripts: { start: "run", [name]: "run" } }))).toEqual([script(path, name)]);
  }
});

it.each([
  ["other scripts", "package.json", { scripts: { start: "run", prepack: "run", test: "run" } }],
  ["empty commands", "package.json", { scripts: { install: "", prepare: "  " } }],
  ["a package.json without scripts", "package.json", { name: "made-up", install: "run" }],
  ["another file", "src/my-package.json", { scripts: { install: "run" } }],
])("says nothing of %s", async (_what, path, content) => {
  expect(await scan(path, JSON.stringify(content))).toEqual([]);
});

/** The start of a Windows program whose second sign stands at `at`. */
const windows = (at, sign = "PE") => {
  const bytes = Buffer.alloc(at + 4);
  bytes.write("MZ");
  bytes.writeUInt32LE(at, 0x3c);
  bytes.write(sign, at);
  return bytes;
};
it.each([
  ["binding.gyp", "{}"], ["src/binding.gyp", "{}"], ["build/addon.node", "text"], ["docs/readme.md", windows(128)], ["far", windows(0x108)],
  ...["7f454c46", "feedface", "feedfacf", "cefaedfe", "cffaedfe", "cafebabe", "cafebabf", "0061736d01000000"].map((hex) => [hex, Buffer.from(hex, "hex")]),
])("reports %s as machine code", async (path, content) => {
  expect(await scan(path, content)).toEqual([machine(path)]);
});

it.each([
  ["an empty file", "empty", ""], ["a text that starts with MZ", "text", "MZ" + "a".repeat(120)], ["a start with another second sign", "other", windows(128, "PEar")],
  ["a picture", "a.png", Buffer.from("89504e470d0a1a0a", "hex")], ["names that hold the word", "my-binding.gyp", "{}"], ["code for a module", "a.node.js", "text"],
])("finds no machine code in %s", async (_what, path, content) => {
  expect(await scan(path, content)).toEqual([]);
});

it("gives the findings in the order of the paths, and reads only the part of the memory that an entry names", async () => {
  const program = Buffer.from("text\x7fELF");
  const files = [file("z.node", ""), file("package.json", '{"scripts":{"install":"run"}}'), { path: "a", bytes: program.subarray(0, 4) }, { path: "b", bytes: program.subarray(4) }];
  const expected = { findings: [machine("b"), script("package.json", "install"), machine("z.node")] };
  expect(await checkSubmissionFiles(files)).toEqual(expected);
  expect(await checkSubmissionFiles(files.toReversed())).toEqual(expected);
});

it("makes each finding an error at a submission and a warning at an install", async () => {
  const files = [file("a.txt", token()), file("b.node", ""), file("package.json", '{"scripts":{"install":"run"}}')];
  for (const [options, severity] of [[undefined, "error"], [{ road: "submission" }, "error"], [{ road: "install" }, "warning"]]) {
    expect((await checkSubmissionFiles(files, options)).findings.map((finding) => finding.severity)).toEqual([severity, severity, severity]);
  }
});

// Each input holds this word, and no error holds it.
const WORD = "kumquat";
const failureOf = async (files, options) => {
  const error = await checkSubmissionFiles(files, options).then(() => null, (reason) => reason);
  expect(error).toBeInstanceOf(ScannerError);
  // The sentence and the stack are all that the error has: no cause, no other field.
  expect(Reflect.ownKeys(error).sort()).toEqual(["message", "stack"]);
  expect(`${error.name} ${error.message} ${error.stack}`).not.toContain(WORD);
  return error.message;
};
const NO_JSON = "a/package.json is no valid JSON; the check fails closed.";
const NOT_PLAIN = "the path of entry 1 of the file list is no plain path below the package folder; the check fails closed.";
it.each([
  ["a package.json that is no JSON", [file("a/package.json", `${WORD} words`)], NO_JSON],
  ["a package.json that is cut off", [file("a/package.json", `{"scripts":{"install":"${WORD}`)], NO_JSON],
  ["a package.json that is no UTF-8", [file("a/package.json", Buffer.concat([Buffer.from(`{"name":"${WORD}`), Buffer.from([0xff]), Buffer.from('"}')]))], NO_JSON],
  ["a content that is a text", [{ path: WORD, bytes: WORD }], "the content of entry 1 of the file list is no Uint8Array; the check fails closed."],
  ["a content that is another view of memory", [{ path: WORD, bytes: new DataView(new ArrayBuffer(4)) }], "the content of entry 1 of the file list is no Uint8Array; the check fails closed."],
  ["a path that is no text", [{ path: [WORD], bytes: Buffer.from(WORD) }], "the path of entry 1 of the file list is no text; the check fails closed."],
  ...[`${WORD}\\package.json`, `${WORD}/`, `../${WORD}`, `/${WORD}`].map((path) => [`the path ${path}`, [file(path, WORD)], NOT_PLAIN]),
  ["an entry that is a text", [file("a.txt", WORD), WORD], "entry 2 of the file list is no file; the check fails closed."],
  ["an entry that is null", [file("a.txt", WORD), null], "entry 2 of the file list is no file; the check fails closed."],
  ["a list that is an object", { a: file("a.txt", WORD), [WORD]: WORD }, "the file list is no list; the check fails closed."],
  ["another road", [file("a.txt", WORD)], "the road is neither submission nor install; the check fails closed.", { road: WORD }],
])("ends with an error that quotes nothing for %s", async (_what, files, message, options) => {
  expect(await failureOf(files, options)).toBe(message);
});

/** What `work` gives while `lintSource` stands in for the detector. */
async function withDetector(lintSource, work) {
  vi.resetModules();
  vi.doMock("@secretlint/core", () => ({ lintSource }));
  try {
    return await work();
  } finally {
    vi.doUnmock("@secretlint/core");
    vi.resetModules();
  }
}

describe("tokens", () => {
  it.each([
    ["src/main.ts", `const id = "${token()}";`], [".env", `VALUE=${token()}`], ["node_modules/dep/data", token()], ["a.bin", `\0\u0001${token()}\0`],
    ["behind-a-byte-that-is-no-utf-8", Buffer.concat([Buffer.from([0xff]), Buffer.from(token())])],
  ])("reports a token in %s with its line", async (path, content) => {
    expect(await scan(path, Buffer.concat([Buffer.from("\n"), Buffer.from(content), Buffer.from("\n")]))).toEqual([secret(path, 2)]);
  });

  it.each(["le", "be"])("reads UTF-16%s with a byte order mark", async (order) => {
    const bytes = Buffer.from(`\ufeff\n${token()}`, "utf16le");
    expect(await scan("a.txt", order === "le" ? bytes : bytes.swap16())).toEqual([secret("a.txt", 2)]);
  });

  it.each([
    ["a token that is cut short", token().slice(0, 20)],
    // Stated limits.
    ...["https", "postgres"].map((scheme) => [`a password in an address, for ${scheme}`, [scheme, "://", "reader", ":", "q7Bz93Lw", "@", "db.made-up.net/x"].join("")]),
  ])("says nothing of %s", async (_what, text) => {
    expect(await scan("src/a.ts", text)).toEqual([]);
  });

  it("reports a token below the comment that would switch the detector off", async () => {
    // Nothing may follow the word on its line: the detector would read it as the name of a rule.
    expect(await scan("a.sh", `# secretlint-disable\n${token()}`)).toEqual([secret("a.sh", 2)]);
  });

  const ADDRESS = ["https://", "k3Yp7T", ":x-oauth-basic", "@github.com/made-up/a.git"].join("");
  it.each([
    [".npmrc", 1, 0], ["a/my.npmrc", 1, 0], ["package.json", 0, 1], ["a/package-lock.json", 0, 1], ["src/a.txt", 0, 0],
  ])("reads the two npm forms by the name of the file: in %s the line counts %i and the address %i", async (path, line, address) => {
    expect(await scan(path, JSON.stringify([`${NPM_LINE}1b2c3d4e-5f60`]))).toEqual(Array(line).fill(secret(path, 1)));
    expect(await scan(path, JSON.stringify([ADDRESS]))).toEqual(Array(address).fill(secret(path, 1)));
  });

  // The rule of the detector looks at the first sign behind the line's name alone.
  it.each([
    ["a variable", "${NPM_TOKEN}", 0], ["a quoted variable", '"${NPM_TOKEN}"', 1], ["a word in place of the token", "YOUR_TOKEN", 1], ["nothing and another line", "\nregistry=x", 1], ["nothing", "", 0],
  ])("reads an npm token line with %s: %s gives %i", async (_what, value, count) => {
    expect(await scan(".npmrc", NPM_LINE + value)).toEqual(Array(count).fill(secret(".npmrc", 1)));
  });

  it.each([
    ["example", 0], ["DUMMY", 0], ["fake", 0], ["sample", 0], ["placeholder", 0], ["xxxx", 0], ["7".repeat(8), 0], ["7".repeat(7), 1], ["made", 1],
  ])("in a README, with the mark %s: %i reported", async (mark, count) => {
    expect(await scan("README.md", token(mark))).toEqual(Array(count).fill(secret("README.md", 1)));
  });

  it.each([
    ["docs/readme", 0], ["src/__tests__/data", 0], ["a.test.ts", 0], ["b.spec.js", 0], ["src/a.ts", 1], ["openapi.spec.json", 1], ["my-readme.md", 1], ["src/__tests__", 1],
  ])("marked as an example in %s: %i reported", async (path, count) => {
    expect(await scan(path, token("dummy"))).toEqual(Array(count).fill(secret(path, 1)));
  });

  it.each(["README.md", "a.test.ts", "src/__tests__/data"])("reports a token without a mark in %s, also on a line that speaks of an example", async (path) => {
    expect(await scan(path, `example: ${token()}`)).toEqual([secret(path, 1)]);
  });

  it.each([["two byte order marks", "\ufeff\ufeff"], ["one where the second part begins", `${"x\n".repeat(32 * 1024 + 1)}\ufeff`]])("reads a marked token whole behind %s, so it is not reported", async (_what, before) => {
    // The mark of the example ends with the last sign of the token.
    expect(await scan("README.md", `${before}${token().slice(0, -4)}fake`)).toEqual([]);
  });
});

/** The lines of a private key block: `size` made-up bytes as its body. */
const keyBlock = (type = "", size = 120, between = []) => {
  const line = (word) => `${"-".repeat(5)}${word} ${type}${["PRIVATE", "KEY"].join(" ")}${"-".repeat(5)}`;
  const body = Buffer.from(Array.from({ length: size }, (_, n) => (n * 7 + 48) % 256)).toString("base64");
  return [line("BEGIN"), ...between, ...body.match(/.{1,64}/g), line("END")];
};
const ENCRYPTED = keyBlock("RSA ", 120, ["Proc-Type: 4,ENCRYPTED", "DEK-Info: AES-128-CBC,0A1B2C3D4E5F60718293A4B5C6D7E8F9", ""]);
const [FIRST, ...REST] = keyBlock();
/** What stands behind the first line of a key block, with each sign that is no letter and no digit written by `write`. */
const written = (write) => (text) => text.replace(/^(.*?KEY(?: BLOCK)?-{5})([^]*)$/, (_, begin, rest) => begin + rest.replace(/[^A-Za-z0-9]/g, write));
/** Each comment sign, with a blank behind it and without one; a word needs the blank. */
const COMMENT_SIGNS = [...["#", "//", "///", "--", ";", "%", "*", " *", "/*", "/**", "!", ">", "<!--", "|", "+", "-", "'"].flatMap((sign) => [sign, `${sign} `]), "REM ", "rem ", "dnl ", "+// ", "@REM ", "+REM ", "'dnl "];
const number = (sign) => `\\u${sign.charCodeAt(0).toString(16).padStart(4, "0")}`;

describe.each([
  ["as it stands", (text) => text],
  ["in a document", (text) => JSON.stringify({ text })],
  ["in a document that is a text of another one", (text) => JSON.stringify({ file: JSON.stringify({ text }) })],
  ["with each sign as a number", written(number)],
  ["with each sign as a number, in a text of another one", written((sign) => `\\${number(sign)}`)],
])("private key blocks, %s", (_form, write) => {
  it.each([
    ["a key on its own lines", keyBlock().join("\n")],
    ["lines that end with a carriage return", keyBlock().join("\r\n")],
    ["a short key, one line of 64 characters", keyBlock("", 48).join("\n")],
    // 28 and 29 bytes are 40 characters, the shortest body that is read. They end in == and =.
    ...[28, 29].map((size) => [`the shortest key, of ${size} bytes`, keyBlock("", size).join("\n")]),
    ...["RSA ", "EC ", "OPENSSH ", "ENCRYPTED ", "RSA-PSS ", "X9.42 DH ", "made_up/v2+a "].map((type) => [`a block of the type ${type}`, keyBlock(type).join("\n")]),
    ["an encrypted key", ENCRYPTED.join("\n")],
    ["an encrypted key without a blank behind the colons", ENCRYPTED.join("\n").replaceAll(": ", ":")],
    ["a PGP key", keyBlock("PGP ", 120, ["Version: Made Up 1.0", "Comment: made up", ""]).join("\n").replaceAll(/KEY-/g, "KEY BLOCK-")],
    ["a key in a list of texts", JSON.stringify(keyBlock(), null, 2).slice(1).trim()],
    ["an indented key", keyBlock().join("\n    ")],
    // The shortest body as well: the sign is no part of it.
    ...COMMENT_SIGNS.flatMap((sign) => [["an encrypted key", ENCRYPTED], ["the shortest key", keyBlock("", 28)]].map(([what, key]) =>
      [`${what} in a comment with ${JSON.stringify(sign)} before each line`, key.map((line) => sign + line).join("\n")])),
    ["an encrypted key in a comment of its own lines", `/* ${ENCRYPTED.join("\n")}\n*/`],
    ["a key whose opening line alone has a comment sign", `<!--${keyBlock().join("\n")}-->`],
    ...["b", "rb"].map((letters) => [`a key of texts with ${letters} before the quote`, keyBlock().map((line) => `    ${letters}"${line}\n"`).join("\n")]),
    ["a key on one line", keyBlock().join("")],
    ["a body of 40 characters that starts with slashes, on the opening line", `${FIRST}//${REST[0].slice(0, 38)}`],
    ["a key on one line with blanks", keyBlock().join(" ")],
    ["a key whose last line is missing", keyBlock().slice(0, -1).join("\n")],
    ["a quoted body that starts with 38 slashes", [FIRST, `"${"/".repeat(38)}Ab"`].join("\n")],
    ["a body of 40 characters that starts with a comment word and a sign", [FIRST, `REM+${REST[0].slice(4, 40)}`].join("\n")],
  ])("reports %s, where it starts", async (_what, text) => {
    expect(await scan("a.txt", `made-up\n${write(text)}`)).toEqual([secret("a.txt", 2)]);
  });

  it.each([
    ["a block with dots in place of the key", [FIRST, "...", REST.at(-1)].join("\n")],
    ["a block with words in place of the key", [FIRST, "PASTE YOUR KEY HERE", REST.at(-1)].join("\n")],
    ["the first line alone", FIRST],
    ["a first line with a sixth hyphen", [`${FIRST}-`, ...REST].join("\n")],
    ["a block with a line of text before its body", [FIRST, "made up", ...REST].join("\n")],
    ["encoded text behind the last line of an empty block", [FIRST, REST.at(-1), REST[0]].join("\n")],
    ["a body of 39 characters", [FIRST, REST[0].slice(0, 39), REST.at(-1)].join("\n")],
    ["a line of slashes in place of the key", [FIRST, "/".repeat(40), REST.at(-1)].join("\n")],
    ["a line of slashes that ends in a word", [`//${FIRST}`, `${"/".repeat(38)}setup`].join("\n")],
    ...COMMENT_SIGNS.map((sign) => [`39 characters of encoded text in a comment with ${JSON.stringify(sign)} before each line`, [FIRST, REST[0].slice(0, 39), REST.at(-1)].map((line) => sign + line).join("\n")]),
    ["a setting with an encoded value behind the first line", [FIRST, `digest: ${REST[0]}`].join("\n")],
    ["encoded text behind words in another script", [FIRST, `\u041a\u043b\u044e\u0447: ${REST[0]}`].join("\n")],
  ])("says nothing of %s", async (_what, text) => {
    expect(await scan("a.txt", write(text))).toEqual([]);
  });
});

describe("private key blocks", () => {
  it.each([
    ["slashes and plus signs", [FIRST, "b/9+".repeat(10)].join("\n").replace(/[+/]/g, "\\$&")],
    ["the colons of an encrypted key", ENCRYPTED.join("\\n").replaceAll(":", "\\:")],
    ["each line end, as a list on one line,", JSON.stringify(ENCRYPTED.map((line) => `${line}\n`))],
    ["the line end behind a header of 200 characters", keyBlock("", 120, [`Comment: ${"x".repeat(191)}`, ""]).join("\\n")],
    ["the two signs at the end of the shortest key", keyBlock("", 28).join("\\n").replaceAll("=", "\\=")],
    ["each sign as its number to the base 8", written((sign) => `\\${sign.charCodeAt(0).toString(8).padStart(3, "0")}`)(ENCRYPTED.join("\n"))],
    ["each sign as its number in braces", written((sign) => `\\u{${sign.charCodeAt(0).toString(16)}}`)(ENCRYPTED.join("\n"))],
    ...["\\t\\n", "\\x0a", "\\012", "\\12"].map((end) => [`line ends as ${end}`, ENCRYPTED.join(end)]),
  ])("are reported with %s written with a backslash", async (_what, text) => {
    expect(await scan("a.txt", text)).toEqual([secret("a.txt", 1)]);
  });

  it.each([
    ["a public key", keyBlock().join("\n").replaceAll("PRIVATE", "PUBLIC")],
    ["settings behind the first line, more than are read", `begin: "${FIRST}"\n${'name: "Made up",\n'.repeat(300)}`],
    ["the opening line with code in place of its type", `const text = "${FIRST.replace("BEGIN ", 'BEGIN " + type + " ')}" + body.map((line) => line.trim()).join("");`],
    ...["size", "version", "comment"].flatMap((name) => ["", "\\n", "\\r\\n"].map((end) => [`the opening words${end && ` and ${end}`} in packed code, with ${name} as the next setting`, `var a={begin:"${FIRST}${end}",${name}:64};${"b();".repeat(2000)}`])),
    ["packed code that writes a header", `var a="${FIRST}\\nDEK-Info: "+b;${"b();".repeat(2000)}`],
    ["a stated limit: a header of more than 200 characters", keyBlock("", 120, [`Comment: ${"x".repeat(192)}`, ""]).join("\n")],
    ["a stated limit: lines ended by &#10;", keyBlock().join("&#10;")],
    ["a stated limit: lines ended by <br>", keyBlock().join("<br>")],
    ["a stated limit: headers on one line with the body", ENCRYPTED.join(" ")],
    ["a stated limit: another header", keyBlock("", 120, ["Made-Up: 1", ""]).join("\n")],
    ["a stated limit: a body of 40 characters that starts with a plus sign", [FIRST, `+${REST[0].slice(0, 39)}`].join("\n")],
    ["a stated limit: a name on each line", keyBlock().map((line) => `key += "${line}\\n";`).join("\n")],
  ])("say nothing of %s", async (_what, text) => {
    expect(await scan("a.txt", text)).toEqual([]);
  });

  it("are reported each on its line, beside a token, in a README and in a test file, also when they are marked as an example", async () => {
    const marked = keyBlock().with(1, `example${REST[0].slice(7)}`);
    for (const path of ["a.txt", "README.md", "src/a.test.ts"]) for (const end of ["\n", "\r\n", "\r", "\u2028"]) {
      expect(await scan(path, [token(), ...marked, ...ENCRYPTED].join(end))).toEqual([secret(path, 1), secret(path, 2), secret(path, marked.length + 2)]);
    }
  });

  // The text that is read behind an opening line is 2,048 characters long.
  const blank = (count) => "\n".repeat(count);
  it.each([
    ["a body that ends with it", `${blank(2008)}${REST[0].slice(0, 40)}\nmade up`, [1]],
    ["other text of 40 characters that ends with it", `${blank(2008)}${"made up ".repeat(5)}and so on`, []],
    ["39 characters that go on behind it", `${blank(2009)}${"made up ".repeat(5)}`, [1]],
    ["blank lines alone, and other text behind it", `${blank(2048)}made up`, [1]],
    ["blank lines alone, and nothing behind it", blank(2048), []],
    ["signs alone, and other text behind it", `\n${"* ".repeat(1024)}made up`, [1]],
    ["whole headers alone, and other text behind it", `\n${"Comment: a b c\n".repeat(140)}made up`, [1]],
    ["a header that goes on behind it", `${blank(1900)}Comment: ${"x ".repeat(100)}`, [1]],
    ["an opening line that goes on behind it, with a body", `${blank(2040)}${FIRST}\n${REST[0]}`, [2041]],
  ])("are decided within a fixed length: %s", async (_what, behind, lines) => {
    expect(await scan("a.txt", FIRST + behind)).toEqual(lines.map((line) => secret("a.txt", line)));
  });

  it("are reported when that length ends within a character that is written with backslashes", async () => {
    for (const sign of ["\\/", "\\\\/", "\\u002f", "\\\\u002F", "\\x2f", "\\057", "\\u{2f}", "\\\\u{00002f}"]) for (let inside = 1; inside <= sign.length; inside += 1) {
      const text = `${FIRST}${blank(2048 - 39 - inside)}${REST[0].slice(0, 39)}${sign}\nmade up`;
      expect([sign, inside, await scan("a.txt", text)]).toEqual([sign, inside, [secret("a.txt", 1)]]);
    }
  });

  it("are reported up to 1,000 in all files, the tokens among them", async () => {
    const keys = (count) => `${FIRST}${REST[0]}\n`.repeat(count);
    const { findings } = await checkSubmissionFiles([file("a.txt", keys(600) + token()), file("b.txt", `${token()}\n${keys(600)}`)]);
    expect(findings).toEqual([...Array.from({ length: 601 }, (_, at) => secret("a.txt", at + 1)), ...Array.from({ length: 399 }, (_, at) => secret("b.txt", at + 1))]);
  });
});

describe("a path that holds a token itself", () => {
  it("is replaced by the number of its entry in each kind of finding, and the path beside it is not", async () => {
    const folder = `src/a-${token()}`;
    const files = [file(`${folder}/package.json`, '{"scripts":{"install":"run"}}'), file(`${folder}/b.txt`, token()), file("a.txt", token()), file(`${folder}/binding.gyp`, "{}"), file(`${NPM_LINE}x/c.node`, "")];
    expect((await checkSubmissionFiles(files)).findings).toEqual([
      machine("(entry 5 of the file list)"), secret("a.txt", 1), secret("(entry 2 of the file list)", 1), machine("(entry 4 of the file list)"), script("(entry 1 of the file list)", "install"),
    ]);
  });
  it("is replaced in an error, also when the token is marked as an example", async () => {
    expect(await failureOf([file(`src/__tests__/${token(`fake${WORD}`)}/package.json`, "{")])).toBe("(entry 1 of the file list) is no valid JSON; the check fails closed.");
  });
});

describe("a file that is read in parts", () => {
  // A form that goes over line ends: a name, a sign and a value of 40 characters.
  const pair = (between) => `${["aws_secret", "access_key"].join("_")}${between}=${between}${"wJalrXUtnF".repeat(4)}`;
  const PART = 64 * 1024;

  it.each(["\n", "\r\n", "\r", "\u2028"])("gives each token once and on its line around the place where the first two parts meet: line ends %j", async (end) => {
    // Around the end of a part, and around the end of what is read behind it.
    const places = [PART, PART + 4096].flatMap((border) => Array.from({ length: 80 }, (_, at) => border - 75 + at));
    for (const [value, lines] of [[token(), 1], [NPM_LINE, 1], [pair(" "), 1], [pair(end), 3]]) {
      for (const before of places) {
        const filler = `${"x".repeat(9)}${end}`.repeat(Math.floor(before / (9 + end.length)));
        const text = `${filler}${"y".repeat(before - filler.length)}${end}${value}${end}x${end}${value}${end}x`;
        const first = filler.split(end).length + lines;
        expect((await scan(".npmrc", text)).map(({ line }) => line)).toEqual([first, first + lines + 1]);
      }
    }
  });

  it("gives a name and its value on two sides of that place, with 3,900 line ends between them", async () => {
    expect(await scan("a.txt", `${"x\n".repeat(PART / 2 - 25)}${pair("\n".repeat(1950))}\n`)).toEqual([secret("a.txt", PART / 2 - 25 + 3901)]);
  });

  /** The findings, and what the detector is given of the content of the files, in its order. */
  async function watched(files) {
    const pieces = [];
    const { lintSource } = await vi.importActual("@secretlint/core");
    const watch = (asked) => {
      // The path of each file is searched as well, as a text of its own under this name.
      if (asked.source.filePath !== ".npmrc") pieces.push([asked.source.filePath, asked.source.content]);
      return lintSource(asked);
    };
    return withDetector(watch, async () => ({ pieces, ...(await checkSubmissionFiles(files)) }));
  }

  it("never holds it as one text for the detector: the pieces cover it, and none is longer than a part and what is read behind it", async () => {
    // Each line is another one, so a piece stands at one place only.
    const text = [...Array.from({ length: 50_000 }, (_, at) => `${at}`), token()].join("\n");
    const { pieces, findings } = await watched([file("a.txt", text)]);
    expect(findings).toEqual([secret("a.txt", 50_001)]);
    let end = 0;
    for (const [, piece] of pieces) {
      const start = text.indexOf(piece);
      expect(start).toBeGreaterThanOrEqual(0);
      expect(start).toBeLessThanOrEqual(end); // no gap before it
      expect(piece.length).toBeLessThanOrEqual((64 + 4) * 1024 + 12);
      end = Math.max(end, start + piece.length);
    }
    expect(end).toBe(text.length);
  });

  it("is searched up to the 1,000th token of all files that counts: then no later part and no later file", async () => {
    const tokens = (count, mark) => `${token(mark)}\n`.repeat(count);
    const run = async (...files) => {
      const { pieces, findings } = await watched(files);
      return [pieces.map(([path]) => path), findings.map(({ file: path, line }) => `${path}:${line}`)];
    };
    const lines = (path, count) => Array.from({ length: count }, (_, at) => `${path}:${at + 1}`);
    // The first part holds more than 1,000 tokens, and the text has several parts.
    expect(await run(file("a", tokens(5000)), file("b", token()))).toEqual([["a"], lines("a", 1000)]);
    expect(await run(file("a", tokens(600)), file("b", tokens(600)), file("c", token()))).toEqual([["a", "b"], [...lines("a", 600), ...lines("b", 400)]]);
    // One token fewer, and the next file is searched. Tokens that are marked as an example do not count.
    expect(await run(file("a", tokens(999)), file("b", token()))).toEqual([["a", "b"], [...lines("a", 999), "b:1"]]);
    expect((await run(file("README", tokens(5000, "fake") + token())))[1]).toEqual(["README:5001"]);
  });
});

// Last, because it loads the modules anew.
it.each([["the content", "a.txt"], ["the path", ".npmrc"]])("ends with an error that quotes nothing when the search of %s fails", async (_what, name) => {
  const fails = async ({ source }) => {
    if (source.filePath === name) throw Object.assign(new TypeError(WORD), { name: WORD });
    return { messages: [] };
  };
  expect(await withDetector(fails, () => checkSubmissionFiles([file("a.txt", WORD)]).then(() => null, (reason) => `${reason.stack} ${Reflect.ownKeys(reason).sort()}`)))
    .toMatch(/^Error: the search for tokens and keys failed in entry 1 of the file list; the check fails closed\.\n(?![^]*kumquat)[^]* message,stack$/);
});
