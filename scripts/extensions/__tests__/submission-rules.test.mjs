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

/** The lines of a private key of a type: the opening words, header lines, `size` made-up signs, the closing words. */
const keyBlock = (type = "PRIVATE KEY", headers = [], size = 160) => {
  const words = (word) => ["-".repeat(5), word, " ", type, "-".repeat(5)].join("");
  return [words("BEGIN"), ...headers, ...("MIIEb9+/k7Q2".repeat(size).slice(0, size).match(/.{1,64}/g) ?? []), words("END")];
};
const ENCRYPTED = keyBlock("RSA PRIVATE KEY", ["Proc-Type: 4,ENCRYPTED", "DEK-Info: AES-128-CBC,0A1B2C3D4E5F60718293A4B5C6D7E8F9", ""]);
const SHORT = keyBlock("EC PRIVATE KEY", [], 40);
const PGP = keyBlock("PGP PRIVATE KEY BLOCK", ["Comment: Alice's backup", ""]).toSpliced(-1, 0, "=k7Q2");
const [FIRST, ...REST] = keyBlock();
const LAST = REST.at(-1);
const [HALF, NEARLY] = ["k7Q2".repeat(5), "k7Q2".repeat(10).slice(1)];

describe("private keys", () => {
  it.each([
    ...["PRIVATE KEY", "ENCRYPTED PRIVATE KEY", "OPENSSH PRIVATE KEY", "X9.42 DH PRIVATE KEY", "Made_up-kind (of 1) PRIVATE KEY"].map((type) => [`a key of the type ${type}`, keyBlock(type)]),
    ["an encrypted key with its headers", ENCRYPTED],
    ["a PGP private key block", keyBlock("PGP PRIVATE KEY BLOCK", [], 40)],
    ["a PGP private key block with its headers and its check sum", PGP],
    ["a PGP private key block behind comment marks", PGP.map((line) => `# ${line}`)],
    ["a PGP private key block in a list of texts", PGP.map((line) => `  "${line}",`)],
    ["a key with a header whose name holds other signs", keyBlock("PRIVATE KEY", ["X_Key.Id: made up"])],
    ["a key with a header behind its text", [FIRST, REST[0], "Comment: made up", LAST]],
    ["a key with a header that opens a public key", keyBlock("PRIVATE KEY", [`Comment: ${keyBlock("PUBLIC KEY")[0]}`])],
    ["an indented key", ENCRYPTED.map((line) => `    \t${line}  `)],
    ["a key with blank lines between all its lines", ENCRYPTED.flatMap((line) => [line, "", " "])],
    ["a key with lines of other text between its lines", keyBlock().flatMap((line) => [line, "made up, 7 words"])],
    ["a key in one text of code", [`const key = \`${FIRST}`, ...REST.slice(0, -1), `${LAST}\`;`]],
    ["a key that opens on the line on which a public key opens", [`${keyBlock("PUBLIC KEY")[0]} ${FIRST}`, ...REST]],
    ...["#", "//", "*"].map((mark) => [`a key behind the comment mark ${mark} on each line`, keyBlock().map((line) => `  ${mark} ${line}`)]),
    ["a key in a list of texts", keyBlock().map((line) => `  "${line}",`)],
    ["a key in texts that are put together", keyBlock().map((line) => `'${line}\\r\\n' +`)],
    ["a key in texts of the other kind", keyBlock().map((line) => `\`${line}\\n\`;`)],
    ["40 signs on two lines", [FIRST, HALF, HALF, LAST]],
    ["40 signs beside the words", [`${FIRST}${HALF}`, `${HALF}${LAST}`]],
    ["equals signs on lines of their own", [FIRST, `${REST[0]}=`, "=", "===", LAST]],
    ["40 signs with one digit", [FIRST, `${"kQ".repeat(20).slice(1)}7`, LAST]],
    ["40 signs with one letter", [FIRST, `${"72".repeat(20).slice(1)}k`, LAST]],
  ])("reports %s, where it opens", async (_what, lines) => {
    for (const end of ["\n", "\r\n", "\r", "\u2028"]) {
      expect(await scan("a.txt", ["made up", ...lines, "made up"].join(end))).toEqual([secret("a.txt", 2)]);
      expect(await scan("a.txt", lines.join(end))).toEqual([secret("a.txt", 1)]);
    }
  });

  it.each([
    ["the opening words alone", [FIRST]],
    ["the opening and the closing words alone", [FIRST, LAST]],
    ["dots in place of the text", [FIRST, ".".repeat(64), LAST]],
    ["words in place of the text", [FIRST, "PASTE YOUR KEY 1 HERE ".repeat(4), LAST]],
    ["64 letters in place of the text", [FIRST, "REPLACEME".repeat(8).slice(0, 64), LAST]],
    ["64 digits in place of the text", [FIRST, "7204".repeat(16), LAST]],
    ["39 signs", [FIRST, HALF, HALF.slice(1), LAST]],
    ["39 signs and equals signs", [FIRST, `${NEARLY}==`, "=", LAST]],
    ["39 signs and 64 in lines that hold another sign", [FIRST, NEARLY, ...["-", "_", ":", " "].map((sign) => `${HALF}${sign}${HALF}`), LAST]],
    ["64 equals signs", [FIRST, "=".repeat(64), LAST]],
    ["the closing words of another type", [...ENCRYPTED.slice(0, -1), LAST]],
    ["the closing words of a type that begins like its own", [...REST.slice(0, -1).toSpliced(0, 0, FIRST), LAST.replace(/-+$/, " BLOCK-----")]],
    ["a key behind its closing words", [FIRST, LAST, REST[0], LAST]],
    ["opening words with another key between them and their closing words", [FIRST, ENCRYPTED[0], REST[0], LAST]],
    ...[[FIRST.slice(1), ...REST], [FIRST.slice(0, -1), ...REST], [FIRST, ...REST.slice(0, -1), LAST.slice(1)], [FIRST, ...REST.slice(0, -1), LAST.slice(0, -1)]]
      .map((lines, at) => [`four hyphens in place ${at + 1} of four`, lines]),
    ["a PGP private key block with 39 signs", keyBlock("PGP PRIVATE KEY BLOCK", [], 39)],
    ["dots in place of the text of a PGP private key block", [PGP[0], "...", PGP.at(-1)]],
    ["a PGP private key block with the closing words of a key without the last word", [...PGP.slice(0, -1), keyBlock("PGP PRIVATE KEY").at(-1)]],
    ["a key with the opening words of a PGP private key block before its text", [FIRST, PGP[0], ...REST]],
    ["a PGP public key block", keyBlock("PGP PUBLIC KEY BLOCK")],
    ["a public key", keyBlock("PUBLIC KEY")],
    ["a certificate", keyBlock("CERTIFICATE")],
  ])("says nothing of %s", async (_what, lines) => {
    expect(await scan("a.txt", lines.join("\n"))).toEqual([]);
  });

  // One line of the text between the words: the marks around it never count, and what they hold counts only when it is
  // nothing but the text of a key.
  const signs = (size) => "k7Q2".repeat(10).slice(0, size);
  const MARKS = ["", "#", "//", "*"].flatMap((mark) => (mark ? [mark, `${mark} `, `${mark}\t `] : [mark]));
  const QUOTES = ['"', "'", "`"];
  const FORMS = [(text) => text, ...QUOTES.flatMap((quote) => [(text) => `${quote}${text}${quote}`, (text) => `${quote}${text}${quote},`, (text) => `${quote}${text}\\n${quote} +`])];
  const NOT_FORMS = [...QUOTES.flatMap((quote) => [(text) => `${quote}${text}`, (text) => `${text}${quote}`, (text) => `${text}${quote},`]), (text) => `"${text}'`,
    (text) => `# # ${text}`, (text) => `"# ${text}"`, (text) => `/ ${text}`, (text) => `${text},`, (text) => `${text} #`];
  it.each(MARKS.flatMap((mark) => FORMS.map((form) => [`  ${mark}${form("TEXT")}`, (text) => `  ${mark}${form(text)}`])))("count the signs in a line of the form %j", async (_what, line) => {
    expect(await scan("a.txt", [FIRST, line(signs(40)), LAST].join("\n"))).toEqual([secret("a.txt", 1)]);
    expect(await scan("a.txt", [FIRST, line(signs(39)), LAST].join("\n"))).toEqual([]);
    expect(await scan("a.txt", [FIRST, line(signs(20)), line(signs(20)), LAST].join("\n"))).toEqual([secret("a.txt", 1)]);
  });
  it.each(MARKS.flatMap((mark) => NOT_FORMS.map((form) => [`${mark}${form("TEXT")}`, (text) => `${mark}${form(text)}`])))("count nothing in a line of the form %j", async (_what, line) => {
    expect(await scan("a.txt", [FIRST, line(signs(40)), signs(39), LAST].join("\n"))).toEqual([]);
  });
  it.each([...MARKS, ...QUOTES, '// "'])("count no sign of the mark %j before the closing words, and the text between the two", async (mark) => {
    expect(await scan("a.txt", [FIRST, signs(39), `${mark}${LAST}`].join("\n"))).toEqual([]);
    expect(await scan("a.txt", [FIRST, signs(40), `${mark}${LAST}`].join("\n"))).toEqual([secret("a.txt", 1)]);
    if (MARKS.includes(mark)) expect(await scan("a.txt", [FIRST, signs(39), `${mark}k${LAST}`].join("\n"))).toEqual([secret("a.txt", 1)]);
  });

  // Behind a pair of quotes: at most one of these signs, blanks around it allowed.
  const JOINS = [",", "+", ";", ".", "\\"];
  const behindQuotes = (behind) => [FIRST, `"${signs(40)}"${behind}`, signs(39), LAST].join("\n");
  it.each(["", " \t ", ...JOINS.flatMap((sign) => [sign, ` ${sign}`, `${sign} `, ` \t ${sign} \t `])])("count the signs of a quoted line with %j behind it", async (behind) => {
    expect(await scan("a.txt", behindQuotes(behind))).toEqual([secret("a.txt", 1)]);
  });
  it.each(["\\n", "\\r", "\\r\\n", "\\n\\n", "\\\\n", "\\r\\N"])("count the signs of a quoted line that ends in %j", async (end) => {
    expect(await scan("a.txt", behindQuotes("").replace(`"${signs(40)}"`, `"${signs(40)}${end}"`))).toEqual([secret("a.txt", 1)]);
  });
  it.each(["\\N", "\\R", "\\\\\\n", "\\t", "\\"])("count nothing in a quoted line that ends in %j", async (end) => {
    expect(await scan("a.txt", [FIRST, `"${signs(40)}${end}"`, signs(39), LAST].join("\n"))).toEqual([]);
  });
  it.each([...JOINS.flatMap((one) => JOINS.flatMap((two) => [`${one}${two}`, ` ${one} ${two} `])), ...'&|:-_)]}<>=/*#!?%x7"'])("count nothing in a quoted line with %j behind it", async (behind) => {
    expect(await scan("a.txt", behindQuotes(behind))).toEqual([]);
  });

  it("are found in a text of 21 million line ends, within the time of a test", async () => {
    const blanks = "\n".repeat(7_000_000);
    expect(await scan("a.txt", `${blanks}${FIRST}${blanks}${signs(40)}${blanks}${LAST}`)).toEqual([secret("a.txt", 7_000_001)]);
    expect(await scan("a.txt", `${blanks}${FIRST}${blanks}${signs(39)}${blanks}${LAST}`)).toEqual([]);
  }, 60_000);
  it("are searched in a file whose one line goes on for ten million signs behind the opening words", async () => {
    const opens = FIRST.slice(0, 11);
    expect(await scan("a.js", `x.startsWith("${opens}")${";y=1".repeat(2_500_000)}`)).toEqual([]);
    expect(await scan("a.js", `${opens}${"k ".repeat(5_000_000)}\n${keyBlock().join("\n")}`)).toEqual([secret("a.js", 2)]);
  });

  it("are reported also for short words in quotes between the opening and the closing words: a stated limit", async () => {
    const words = ["alpha1", "beta22", "gamma3", "delta4", "epsil5", "zeta66", "theta7", "kappa8"];
    expect(await scan("a.js", [`const A = "${FIRST}";`, ...words.map((word) => `  "${word}",`), `const B = "${LAST}";`].join("\n"))).toEqual([secret("a.js", 1)]);
  });

  it.each([
    ["40 signs of which a line begins with two slashes, read as a comment mark", [FIRST, `//${signs(38)}`, LAST].join("\n")],
    ["quoted lines with the joining sign in front", [FIRST, `. "${signs(40)}"`, LAST].join("\n")],
    ["bare lines with a sign behind them", [FIRST, `${signs(40)}\\`, LAST].join("\n")],
    ["a key without its closing words", keyBlock().slice(0, -1).join("\n")],
    ["a slash with a backslash before it", JSON.stringify({ key: [FIRST, `/${signs(39)}`, LAST].join("\n") }).replaceAll("/", "\\/")],
    ["line ends that are written as numbers", JSON.stringify({ key: SHORT.join("\n") }).replaceAll("\\n", "\\u000a")],
    ["a written tab before a line", JSON.stringify({ key: [FIRST, `\t${signs(40)}`, LAST].join("\n") })],
    ["a comment mark inside a text with written line ends", JSON.stringify({ key: [FIRST, `# ${signs(40)}`, LAST].join("\n") })],
    ["quotes inside a text with written line ends", JSON.stringify({ key: [FIRST, `'${signs(40)}'`, LAST].join("\n") })],
    ["a line right behind one that itself ends in a backslash", JSON.stringify({ key: [FIRST, "Comment: C:\\", signs(40), LAST].join("\n") })],
    ["several quoted texts on one line", JSON.stringify([FIRST, signs(40), LAST])],
    ["a line whose text begins with the opening words", `"${FIRST}\\n${signs(40)}" +\n"\\n${LAST}"`],
    ["a line whose text goes on into the closing words", `"${FIRST}\\n" +\n"${signs(40)}\\n${LAST}"`],
  ])("do not count with %s: a stated limit", async (_what, text) => {
    expect(await scan("a.txt", text)).toEqual([]);
  });

  // One text with written line ends: each row is one place where such a text stands, given the lines of the key.
  const json = (text) => JSON.stringify({ name: "made up", key: text, more: 1 });
  const PLACES = [
    ["a JSON file", "a.json", (lines) => json(lines.join("\n"))],
    ["a JSON file with a line end behind the key", "a.json", (lines) => json(`${lines.join("\n")}\n`)],
    ["a JSON file with the other line ends", "a.json", (lines) => json(lines.join("\r\n"))],
    ["a JSON file with the old line ends", "a.json", (lines) => json(lines.join("\r"))],
    ["a JSON text in a JSON file", "a.json", (lines) => json(json(lines.join("\n")))],
    ["a JSON text with the other line ends in a JSON file", "a.json", (lines) => json(json(lines.join("\r\n")))],
    ["a settings file without quotes", ".env", (lines) => `KEY=${lines.join("\\n")}`],
    ["a settings file with quotes", ".env", (lines) => `KEY="${lines.join("\\n")}\\n"`],
    ["a YAML file", "a.yaml", (lines) => `key: "${lines.join("\\n")}"`],
    ["a text of code", "src/a.ts", (lines) => `const key = '${lines.join("\\n")}\\n';`],
    ["a comment", "src/a.ts", (lines) => `// ${lines.join("\\n")}`],
    ["a text of code that goes on behind each line", "a.js", (lines) => `const key = "${lines.join("\\n\\\n")}";`],
    ["a text of code with all lines between the words in one quoted text", "a.js", (lines) => `"${lines[0]}\\n" +\n  "${lines.slice(1, -1).join("\\n")}" +\n  "\\n${lines.at(-1)}"`],
    ["a text of code with a line end before each line", "a.js", (lines) => lines.map((line) => `"\\n${line}"`).join(" +\n")],
    ["written and real line ends", "a.txt", (lines) => lines.join("\\n\n")],
  ];
  const packed = (path, content) => [file("package.json", '{"name":"made-up"}'), file(path, `made up\n${content}\n`)];
  it.each(PLACES.flatMap(([place, path, form]) => [["a key", keyBlock()], ["a short key", SHORT], ["an encrypted key", ENCRYPTED], ["a PGP private key block", PGP]]
    .map(([what, lines]) => [`${what} in ${place}`, path, form(lines)])))("with written line ends are found: %s, on both roads, and no output holds a part of it", async (_what, path, content) => {
    for (const [road, severity] of [["submission", "error"], ["install", "warning"]]) {
      const answer = await checkSubmissionFiles(packed(path, content), { road });
      expect(answer).toEqual({ findings: [{ ...secret(path, 2), severity }] });
      for (const part of ["MIIE", "k7Q2", "BEGIN", "PRIVATE"]) expect(JSON.stringify(answer)).not.toContain(part);
    }
  });
  it.each(PLACES.flatMap(([place, path, form]) => [
    ["39 signs", [FIRST, HALF, HALF.slice(1), LAST]], ["dots", [FIRST, "...", LAST]], ["words", [FIRST, "YOUR_PRIVATE_KEY_1 ".repeat(4), LAST]], ["nothing", [FIRST, LAST]],
    ["the text of a public key", keyBlock("PUBLIC KEY")], ["the closing words of another type", [...ENCRYPTED.slice(0, -1), LAST]],
  ].map(([what, lines]) => [`${what} in ${place}`, path, form(lines)])))("with written line ends are not reported for %s", async (_what, path, content) => {
    for (const road of ["submission", "install"]) expect(await checkSubmissionFiles(packed(path, content), { road })).toEqual({ findings: [] });
  });

  // One or two backslashes and a small n or r end a line; no other row of backslashes and no other sign does.
  const ENDS = [1, 2, 3, 4, 5, 6].flatMap((count) => ["n", "r", "N", "R", "t", "f", "x0a", "u000a", "012"].map((sign) => ["\\".repeat(count) + sign, count <= 2 && /[nr]/.test(sign)]));
  it.each([...ENDS, ["\\ n", false], ["%0A", false], ["&#10;", false]])("read %j as a written line end: %s", async (end, counts) => {
    const reported = counts ? [secret("a.txt", 1)] : [];
    expect(await scan("a.txt", `${FIRST}${end}${signs(40)}\\n${LAST}`), "before the text of the key").toEqual(reported);
    expect(await scan("a.txt", `${FIRST}\\n${signs(40)}${end}${LAST}`), "behind the text of the key").toEqual(reported);
    expect(await scan("a.txt", `${FIRST}\\n${signs(20)}${end}${signs(20)}\\n${LAST}`), "in the text of the key").toEqual(reported);
    expect(await scan("a.txt", `${FIRST}${end}${signs(39)}\\n${LAST}`), "before 39 signs").toEqual([]);
  });

  it.each([
    ...[" ", "    ", "\t"].flatMap((blank) => [
      [`with ${JSON.stringify(blank)} around each line`, (key) => `"${[FIRST, key, LAST].join(`${blank}\\n${blank}`)}"`],
      [`with ${JSON.stringify(blank)} inside the quotes of a line`, (key) => [FIRST, `"${blank}${key}${blank}",`, LAST].join("\n")],
    ]),
    ...["Comment: Alice's backup", 'Comment: the "old" key', "Comment: a `made` up key", "Comment: C:\\"].flatMap((header) => [
      [`behind the header ${header} in a JSON file`, (key) => json([FIRST, header, "", key, LAST].join("\n"))],
      [`behind the header ${header} in a JSON text in a JSON file`, (key) => json(json([FIRST, header, "", key, LAST].join("\n")))],
      [`behind the header ${header} and a blank line in one quoted line`, (key) => [FIRST, `${JSON.stringify(`${header}\n\n${key}`)},`, LAST].join("\n")],
    ]),
  ])("are found %s, with 40 signs and not with 39", async (_what, form) => {
    expect(await scan("a.txt", form(signs(40)))).toEqual([secret("a.txt", 1)]);
    expect(await scan("a.txt", form(signs(39)))).toEqual([]);
  });

  it.each([
    ["code that puts a key together", `const key = "${FIRST}\\n" + body + "\\n${LAST}\\n", mark = "${signs(40)}";`],
    ["code that takes the words away", `key.replace("${FIRST}\\n", "").replace("\\n${LAST}", ""); // ${signs(40)}`],
    ["a path of a Windows computer in a JSON text", `${FIRST}\\nC:\\\\\\\\n${signs(40)}\\n${LAST}`],
  ])("are not reported for %s", async (_what, content) => {
    expect(await scan("a.js", content)).toEqual([]);
  });

  it("are two findings when two keys stand in one JSON file, each on its line", async () => {
    expect(await scan("a.json", JSON.stringify({ a: keyBlock().join("\n"), b: PGP.join("\n") }, null, 2))).toEqual([secret("a.json", 2), secret("a.json", 3)]);
  });

  it("are searched in one line with ten million signs of written line ends, blanks, backslashes or quotes, within the time of a test", async () => {
    for (const filler of ["\\n", " ", "\\", "\\\\n ", '" ']) {
      const long = filler.repeat(10_000_000 / filler.length);
      expect(await scan("a.txt", `"${FIRST}${long}?\\n${signs(39)}\\n${LAST}"`)).toEqual([]);
      expect(await scan("a.txt", `"${FIRST}${long}?\\n${signs(40)}\\n${LAST}"`)).toEqual([secret("a.txt", 1)]);
      expect(await scan("a.txt", `${FIRST}\n"${long}?\n${LAST}`)).toEqual([]);
    }
  }, 60_000);

  it("are reported each on its line, beside a token and behind opening words alone, in a README and in a test file, also when they are marked as an example", async () => {
    const marked = keyBlock("PRIVATE KEY", ["Comment: example"]);
    const text = [token(), ...marked, FIRST, ...ENCRYPTED].join("\n");
    for (const path of ["a.txt", "README.md", "src/a.test.ts"]) {
      expect(await scan(path, text)).toEqual([secret(path, 1), secret(path, 2), secret(path, marked.length + 3)]);
    }
  });

  it("are two texts when one stands behind the other, also when a line ends one and opens the next", async () => {
    const at = (...lines) => lines.map((line) => secret("a.txt", line));
    for (const between of ["\n", "`, `", ""]) {
      const more = between === "\n" ? 1 : 0;
      const text = (...blocks) => blocks.map((lines) => lines.join("\n")).join(between);
      const [second, third] = [REST.length + 1 + more, REST.length + ENCRYPTED.length + 2 * more];
      expect(await scan("a.txt", text(keyBlock(), ENCRYPTED, SHORT))).toEqual(at(1, second, third));
      // The first one has the closing words of the second one, and the signs of the two do not count together.
      expect(await scan("a.txt", text([FIRST, ...REST.slice(0, -1), ENCRYPTED.at(-1)], ENCRYPTED))).toEqual(at(second));
      expect(await scan("a.txt", text([FIRST, HALF, LAST], [FIRST, HALF, LAST]))).toEqual([]);
    }
  });

  it("are reported on their line when they are longer than a part of a file, or go over the place where two parts meet", async () => {
    expect(await scan("a.txt", keyBlock("PRIVATE KEY", [], 200_000).join("\n"))).toEqual([secret("a.txt", 1)]);
    expect(await scan("a.txt", ["x\n".repeat(32 * 1024 - 50), ...ENCRYPTED].join("\n"))).toEqual([secret("a.txt", 32 * 1024 - 48)]);
  });

  it("are reported up to 1,000 in all files, the tokens among them", async () => {
    const keys = `${SHORT.join("\n")}\n`.repeat(600);
    const { findings } = await checkSubmissionFiles([file("a.txt", keys + token()), file("b.txt", `${token()}\n${keys}`)]);
    const at = (count, from) => Array.from({ length: count }, (_, n) => from + n * SHORT.length);
    expect(findings).toEqual([...at(600, 1).concat(600 * SHORT.length + 1).map((line) => secret("a.txt", line)), ...[1, ...at(398, 2)].map((line) => secret("b.txt", line))]);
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

// Made-up values, put together here: an address with a password, the two Google forms and a password.
const address = (password, { scheme = "postgres", user = "reader", host = "db.made-up.net/x" } = {}) => [scheme, "://", user, ":", password, "@", host].join("");
const PASSWORD = ["q7Bz", "93Lw"].join("");
const dotted = (...parts) => parts.join(".");
const googleKey = (size = 35) => ["AI", "za", "Sy7_q-Zk".repeat(5).slice(0, size)].join("");
const clientSecret = (size = 28) => ["GOC", "SPX-", "k7_Q-2zR".repeat(4).slice(0, size)].join("");

describe("Google keys", () => {
  it.each([
    ["an API key in code", "src/a.ts", () => `const key = "${googleKey()}";`],
    ["an API key in a settings file", ".env", () => `GOOGLE_API_KEY=${googleKey()}`],
    ["an API key as a setting of an address", "a.txt", () => `https://made-up.net/v1?key=${googleKey()}&x=1`],
    ["the secret of an OAuth client", "a.json", () => JSON.stringify({ client_secret: clientSecret() })],
    ["a key inside a longer name", "a.txt", () => `made-${googleKey()}-up`],
    ["a key behind a written line end", "a.json", () => JSON.stringify({ text: `made up\n${clientSecret()}` })],
    ["a key in a README, without a mark", "README.md", () => googleKey()],
    ["a key behind a JSON escape", "a.json", () => `"https://made-up.net/js?key\\u003d${googleKey()}"`],
    ["a key behind an escape of an address", "a.txt", () => `next=key%3D${googleKey()}`],
  ])("reports %s with its line", async (_what, path, text) => {
    expect(await scan(path, `made up\n${text()}\n`)).toEqual([secret(path, 2)]);
  });

  it.each([
    ["an API key that is one sign short", "a.ts", googleKey(34)],
    ["an API key that goes on by one letter", "a.ts", `${googleKey()}k`],
    ["an API key inside a longer word", "a.ts", `k${googleKey()}`],
    ["a client secret that is one sign short", "a.ts", clientSecret(27)],
    ["a key marked as an example in a README", "README.md", ["AI", "za", "x".repeat(35)].join("")],
    ["a secret marked as an example in a test file", "a.test.ts", ["GOC", "SPX-", "example-".repeat(4).slice(0, 28)].join("")],
  ])("says nothing of %s, and reports the whole key beside it", async (_what, path, not) => {
    expect(await scan(path, `${not}\n${googleKey()}`)).toEqual([secret(path, 2)]);
  });

  it("are reported one by one, and once where one is the password of an address", async () => {
    expect(await scan("a.txt", `${googleKey()} ${clientSecret()}`)).toEqual([secret("a.txt", 1), secret("a.txt", 1)]);
    expect(await scan("a.txt", `made up\n${address(googleKey())}`)).toEqual([secret("a.txt", 2)]);
  });
});

describe("passwords in addresses", () => {
  it.each([
    ...["http", "https", "ftp", "postgresql", "mysql", "jdbc:mysql", "mariadb", "mongodb", "mongodb+srv", "amqps", "git+https"].map((scheme) => [`a ${scheme} address`, address(PASSWORD, { scheme })]),
    ["a database without a user", address(PASSWORD, { scheme: "redis", user: "" })],
    ["a user that is a mail address", address(PASSWORD, { scheme: "smtp", user: "a@made-up.net" })],
    ["a password with escapes of an address", address("Ab9%40x%23q")],
    ["a password with an @ and other signs", address("Ab9@x!q&(7)")],
    ["a password that begins with a dollar sign and goes on", address("$Ab9-x7")],
    ["a password of one sign", address("7")],
    ["a host in brackets", address(PASSWORD, { host: "[2001:db8::7]:5432/x" })],
    ["a host with one name", address(PASSWORD, { host: "db:5432" })],
    ["a host from a variable", address(PASSWORD, { host: "${DB_HOST}/x" })],
    ["a host that is named in angle brackets", address(PASSWORD, { host: "<host>/x" })],
    ["a host in other letters than of English", address(PASSWORD, { host: "bücher.made-up.net" })],
    ["an address in bold type", `**${address(PASSWORD)}**`],
    ["a password of digits that goes on behind an ampersand", address("2024&Secret9")],
    ["a password with a placeholder before its at sign", address("pass@word&1")],
    ["an address with an example address behind a colon", `${address(PASSWORD, { host: "db.made-up.net:5432" })}:ops@example.com`],
    ["a password of many signs", address("k7Q2".repeat(300))],
    ["a user of many signs", address(PASSWORD, { user: "u".repeat(300) })],
    ["an address with an example address behind a semicolon", `${address(PASSWORD, { host: "db.made-up.net" })};owner=ops@example.com`],
    ["an address with an example address behind a comma", `${address(PASSWORD, { host: "db.made-up.net" })},ops@example.com`],
    ...[["a written line end", "\\nADMIN_EMAIL="], ["an ampersand", "&mail="], ["a bar", "|"], ["a bracket", ")"], ["an equals sign", "="]].map(([sign, joint]) =>
      [`an address with an example address behind ${sign}`, `${address(PASSWORD, { host: "db.made-up.net:6379" })}${joint}ops@example.com`]),
    ["an address whose scheme is a template", `\${scheme}://reader:${PASSWORD}@db.made-up.net`],
    ["a host that only begins like this machine", address(PASSWORD, { host: "localhost.made-up.net" })],
    ["a host that only ends like an example", address(PASSWORD, { host: "made-up-example.com" })],
    ["an address in a JSON text", JSON.stringify({ url: address(PASSWORD) })],
    ["an address behind a written line end", JSON.stringify({ text: `made up\n${address(PASSWORD)}` })],
  ])("reports %s", async (_what, text) => {
    for (const path of ["a.txt", "README.md"]) expect(await scan(path, `made up\n${text}\n`)).toEqual([secret(path, 2)]);
  });

  // No row has a password that counts; the line behind it is the nearest one that does.
  it.each([
    ...["localhost", "localhost:5432", "a.localhost", dotted(127, 0, 0, 1), `${dotted(127, 1, 2, 3)}:80`, dotted(0, 0, 0, 0), "[::1]:5432", "host.docker.internal", "example.com", "db.example.org/x", "example.net.", "made.example", "db.test", "x.invalid", "EXAMPLE.COM", "localhost**"]
      .map((host) => [`the host ${host}`, address(PASSWORD, { host })]),
    ...["password", "PASSWORD", "passwd", "pass", "pwd", "pw", "p", "secret", "token", "changeme", "change-me", "change_me", "placeholder", "example", "redacted", "x-oauth-basic",
      "your_password", "your-db-password", "mypassword", "my_secret_here", "${DB_PASSWORD}", "made-${PART}", "{{password}}", "$DB_PASSWORD", "%DB_PASSWORD%", "%s", "%v", "%(password)s", "$env:GITHUB_TOKEN_2", "$$DB_PASS_2", "{password}", "[password]",
      "****", "xxxx", "x", "*", "...", "aaaa", "DB_PASSWORD", "READER_SECRET_KEY"].map((password) => [`the placeholder ${password}`, address(password)]),
    ["a password in angle brackets", address("<password>")],
    ["a password from a call in a template", address("${encodeURIComponent(password)}")],
    ["texts that are put together", `"postgres://" + user + ":" + password + "@made-up.net"`],
    ["the name of the user once more", address("Postgres", { user: "postgres" })],
    ["a user and no password", ["https://", "reader", "@made-up.net/x"].join("")],
    ["a port and a mail address behind it", ["http://", "made-up.net:8080", ";", "a@made-up.net"].join("")],
    ["a port, a written line end and a mail address", ["https://", "made-up.net:443", "\\nsupport@made-up.net"].join("")],
    ["a variable with a default as the user, and no password", "ssh://\${GIT_USER:-git}@made-up.net/a.git"],
    ["variables with defaults as the user and the host", "postgres://\${PGUSER:-postgres}@\${PGHOST:-made-up}:5432/db"],
    ["a variable with a default as the user and a variable as the password", "postgres://\${PGUSER:-app}:$PGPASSWORD@db/x"],
    ["a port and the next setting of an address", ["https://made-up.net/auth?redirect_uri=http://localhost:3000", "&login_hint=ops@made-up.net"].join("")],
    ["a port, an ampersand and a mail address", ["http://made-up.net:8080", "&mail=ops@made-up.net"].join("")],
    ...[["this machine", "redis://:devpass7@localhost"], ["an example host", "postgres://app:devpass7@example.com"]].map(([host, url]) =>
      [`a default of a variable with ${host}`, `URL=\${URL:-${url}}`]),
    ["this machine before a mail address", ["redis://:devpass7@localhost:6379", "|ops@made-up.net"].join("")],
    ["this machine before a mail setting", ["redis://:devpass7@localhost", "&mail=ops@made-up.net"].join("")],
    ["a placeholder before a host and a mail address", ["postgres://app:password@db.made-up.net", "|ops@made-up.net"].join("")],
    ["a variable before a host with a port and a mail address", ["redis://:$PASS@cache:6379", "|ops@made-up.net"].join("")],
    ["the digest of an image", ["docker://", "made-up:3.19@sha256:", "0a1b".repeat(16)].join("")],
    ["no scheme before the slashes", `://reader:${PASSWORD}@made-up.net`],
    // Stated limits.
    ["slashes written with a backslash", address(PASSWORD).replaceAll("/", "\\/")],
    ["a password as a setting of an address", `postgres://db.made-up.net/x?password=${PASSWORD}`],
    ["a password in a connection text", `Server=db.made-up.net;Password=${PASSWORD};`],
  ])("says nothing of %s, and reports the address beside it", async (_what, text) => {
    expect(await scan("a.txt", `${text}\n${address(PASSWORD)}`)).toEqual([secret("a.txt", 2)]);
  });

  const joints = ["\\nADMIN_EMAIL=", "&mail=", "|", ")", "]", ";owner=", "\\t"].map((joint) => ["db.made-up.net", joint]);
  const hosts = ["\${REDIS_HOST}", "$REDIS_HOST", "%REDIS_HOST%", "<redis-host>", "db:\${PORT}", "[2001:db8::7]:6379"].map((host) => [host, "|"]);
  it.each([...joints, ...hosts])("give the password alone to the run where the host %s and a mail address are joined by %j", async (host, joint) => {
    const text = `${address(PASSWORD, { host })}${joint}ops@made-up.net`;
    const answer = await checkSubmissionFiles([file("a.txt", text)], { others: [{ rule: "made.up", severity: "error", file: "package.json", detail: `names ${PASSWORD}` }] });
    expect(answer.findings).toEqual([secret("a.txt", 1)]);
    expect(answer.others?.map((finding) => finding.detail)).toEqual(["names (left out)"]);
  });

  it("give the password behind a user that is a variable with a default, and that password alone", async () => {
    const answer = await checkSubmissionFiles([file("a.txt", address(PASSWORD, { user: "\${PGUSER:-app}" }))], { others: [{ rule: "made.up", severity: "error", file: "package.json", detail: `names ${PASSWORD}` }] });
    expect(answer.findings).toEqual([secret("a.txt", 1)]);
    expect(answer.others?.map((finding) => finding.detail)).toEqual(["names (left out)"]);
  });

  it.each(["README.md", "a.test.ts", "src/__tests__/data"])("says nothing of a password that is marked as an example in %s, only there", async (path) => {
    expect(await scan(path, `${address("fake-7q-word")}\n${address(PASSWORD)}`)).toEqual([secret(path, 2)]);
    expect(await scan("src/a.ts", address("fake-7q-word"))).toEqual([secret("src/a.ts", 1)]);
  });

  it("are reported each on its line, once where the password is a token, and up to 1,000", async () => {
    expect(await scan("a.txt", `${address(PASSWORD)} ${address(`${PASSWORD}2`)}\nmade up\n${address(token(), { scheme: "https" })}`)).toEqual([secret("a.txt", 1), secret("a.txt", 1), secret("a.txt", 3)]);
    expect(await scan("a.txt", `${address(PASSWORD)}\n`.repeat(1_001))).toEqual(Array.from({ length: 1_000 }, (_, at) => secret("a.txt", at + 1)));
  });

  it("are reported beside a token of an npm settings file that is one sign long", async () => {
    const npm = `//registry.npmjs.org/:${NPM_LINE}a`;
    expect(await scan(".npmrc", `${npm}\n${address(PASSWORD)}`)).toEqual([secret(".npmrc", 1), secret(".npmrc", 2)]);
  });

  it("are searched in a long line of slashes, colons and signs, within the time of a test", async () => {
    const long = `x://u:${"a@b|".repeat(200_000)}z@made-up.net ${"x://u:".repeat(500_000)}\n${"x://:".repeat(1)}${"a@".repeat(500_000)}\n${"://".repeat(1_000_000)}\n`;
    expect(await scan("a.txt", `${long}${address(PASSWORD)}`)).toContainEqual(secret("a.txt", 4));
  });
});

describe("a found value in a finding of another rule", () => {
  /** What the findings of another rule read as, behind a package whose one file is `text`. */
  const leftOut = async (path, text, ...told) => {
    const others = told.map((detail) => ({ rule: "made.up", severity: "error", file: "package.json", detail }));
    const answer = await checkSubmissionFiles([file(path, text)], { others });
    expect(answer.findings).toEqual([secret(path, 1)]);
    return answer.others?.map((finding) => finding.detail);
  };

  it.each([
    ["a token", () => token(), () => `names ${token()}, twice ${token()}`, "names (left out), twice (left out)"],
    ["a token inside a longer name", () => token(), () => `names made-${token()}-up`, "names made-(left out)-up"],
    ["a Google key inside a longer word", () => googleKey(), () => `names k${googleKey()}k`, "names k(left out)k"],
    ["a password", () => address(PASSWORD), () => `names a-${PASSWORD}-b`, "names a-(left out)-b"],
    ["a password that is written with escapes of an address", () => address("Ab9%40x%23q"), () => "names Ab9@x#q and Ab9%40x%23q", "names (left out) and (left out)"],
    ["a password that is written plain and named with escapes", () => address("Ab9=x+7q"), () => `names ${encodeURIComponent("Ab9=x+7q")}`, "names (left out)"],
    ["a password with a backslash written for JSON", () => JSON.stringify({ u: address("Ab9\\x7qZ") }), () => `names Ab9\\x7qZ and ${JSON.stringify("Ab9\\x7qZ")}`, `names (left out) and "(left out)"`],
    ["a password with a JSON escape for a sign", () => address("Ab9\\u0041x7q"), () => "names Ab9Ax7q", "names (left out)"],
    ["two values that stand over one another", () => `${address("zz7Qab")} ${address("7Qabyy", { user: "writer" })}`, () => "names zz7Qabyy", "names (left out)"],
    ["a short password, as a part of its address only", () => address("z7Qk9"), () => "z7Qk9 names reader:z7Qk9@made-up.net", "z7Qk9 names (left out)made-up.net"],
    ["a password of one sign without a user", () => address("7", { user: "" }), () => "7 names redis://:7@made-up.net", "7 names redis://(left out)made-up.net"],
  ])("is left out: %s", async (_what, text, told, read) => {
    const answer = await checkSubmissionFiles([file("a.txt", text())], { others: [{ rule: "made.up", severity: "error", file: "package.json", detail: told() }] });
    expect(answer.findings.map((finding) => finding.rule)).toContain("secrets.key-in-package");
    expect(answer.others).toEqual([{ rule: "made.up", severity: "error", file: "package.json", detail: read }]);
  });

  const LONG = "k7Q2x9Zp".repeat(20);
  it.each([
    ["at three dots", () => token(), () => `is "made-${token().slice(0, 30)}...`, 'is "made-(left out)...'],
    ["at the dots of one sign", () => token(), () => `is made-${token().slice(0, 4)}…`, "is made-(left out)…"],
    ["before the count of the rest", () => token(), () => `"made-${token().slice(0, 35)}" and 6 more characters`, '"made-(left out)" and 6 more characters'],
    ["of an address, with the start of its password", () => address(LONG), () => `is "${address(LONG).slice(0, 60)}...`, 'is "postgres://(left out)...'],
    ["with the end of a value behind the cut", () => token(), () => `starts…${token().slice(-20)} ends`, "starts…(left out) ends"],
  ])("is left out as far as a rule shows it %s", async (_what, text, told, read) => {
    expect(await leftOut("a.txt", text(), told())).toEqual([read]);
  });

  it("stays in a text where fewer than four signs stand beside a cut, or no cut at all", async () => {
    expect(await leftOut("a.txt", token(), `${token().slice(0, 3)}...`, `${token().slice(0, 12)} names`)).toEqual([`${token().slice(0, 3)}...`, `${token().slice(0, 12)} names`]);
  });

  it("is left out in time when many lines of a key meet many findings", async () => {
    const lines = Array.from({ length: 60_000 }, (_, at) => `k7Q2x9Zp${String(at).padStart(8, "0")}`);
    const block = keyBlock("PRIVATE KEY", [], 64);
    const others = Array.from({ length: 10_000 }, (_, at) => ({ rule: "made.up", severity: "error", file: "package.json", detail: `A library is not in the package: made-up-${at}` }));
    const answer = await checkSubmissionFiles([file("a.txt", [block[0], ...lines, block.at(-1)].join("\n"))], { others: [...others, { ...others[0], detail: lines.at(-1) }] });
    expect(answer.others?.slice(0, -1)).toEqual(others);
    expect(answer.others?.at(-1).detail).toBe("(left out)");
  });

  it("is left out of every text of a finding but its rule and severity, also a part of a match and a line of a key", async () => {
    const line = "k7Q2".repeat(16);
    const npm = ["//registry.npmjs.org/:", NPM_LINE, "1b2c3d4e-5f60-4a7b"].join("");
    expect(await leftOut(".npmrc", npm, "names 1b2c3d4e-5f60-4a7b")).toEqual(["names (left out)"]);
    expect(await leftOut("a.txt", keyBlock("PRIVATE KEY", [], 64).with(1, line).join("\n"), `names ${line}`)).toEqual(["names (left out)"]);
    const others = [{ rule: PASSWORD, severity: PASSWORD, file: `src/${PASSWORD}`, line: 7, item: PASSWORD, detail: "made up" }];
    expect((await checkSubmissionFiles([file("a.txt", address(PASSWORD))], { others })).others).toEqual([{ rule: PASSWORD, severity: PASSWORD, file: "src/(left out)", line: 7, item: "(left out)", detail: "made up" }]);
  });

  it("stands for no path: a finding and an error name the entry, also for a path that was read before the value", async () => {
    const files = [file(`${PASSWORD}/binding.gyp`, "{}"), file(`${PASSWORD}/package.json`, '{"scripts":{"install":"run"}}'), file("z.txt", address(PASSWORD))];
    expect((await checkSubmissionFiles(files)).findings).toEqual([machine("(entry 1 of the file list)"), script("(entry 2 of the file list)", "install"), secret("z.txt", 1)]);
    const broken = [file(`${PASSWORD}/package.json`, "{"), file("z.txt", address(PASSWORD))];
    await expect(checkSubmissionFiles(broken)).rejects.toThrow(/^\(entry 1 of the file list\) is no valid JSON; the check fails closed\.$/);
  });
});
