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

/** The lines of a private key of a type: the opening words, header lines, `size` made-up signs, the closing words. */
const keyBlock = (type = "PRIVATE KEY", headers = [], size = 160) => {
  const words = (word) => ["-".repeat(5), word, " ", type, "-".repeat(5)].join("");
  return [words("BEGIN"), ...headers, ...("MIIEb9+/k7Q2".repeat(size).slice(0, size).match(/.{1,64}/g) ?? []), words("END")];
};
const ENCRYPTED = keyBlock("RSA PRIVATE KEY", ["Proc-Type: 4,ENCRYPTED", "DEK-Info: AES-128-CBC,0A1B2C3D4E5F60718293A4B5C6D7E8F9", ""]);
const SHORT = keyBlock("EC PRIVATE KEY", [], 40);
const [FIRST, ...REST] = keyBlock();
const LAST = REST.at(-1);
const [HALF, NEARLY] = ["k7Q2".repeat(5), "k7Q2".repeat(10).slice(1)];

describe("private keys", () => {
  it.each([
    ...["PRIVATE KEY", "ENCRYPTED PRIVATE KEY", "OPENSSH PRIVATE KEY", "X9.42 DH PRIVATE KEY", "Made_up-kind (of 1) PRIVATE KEY"].map((type) => [`a key of the type ${type}`, keyBlock(type)]),
    ["an encrypted key with its headers", ENCRYPTED],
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
    ["a short text and the closing words of another type", [ENCRYPTED[0], HALF, HALF, LAST]],
    ["a short text and the closing words of a type that begins like its own", [FIRST, HALF, HALF, LAST.replace(/-+$/, " BLOCK-----")]],
    ["a key behind its closing words", [FIRST, LAST, REST[0], LAST]],
    ["opening words with another key between them and their closing words", [FIRST, ENCRYPTED[0], HALF, HALF, LAST]],
    ...[[FIRST.slice(1), ...REST], [FIRST.slice(0, -1), ...REST], [FIRST, HALF, HALF, LAST.slice(1)], [FIRST, HALF, HALF, LAST.slice(0, -1)]]
      .map((lines, at) => [`four hyphens in place ${at + 1} of four`, lines]),
    ["a public key", keyBlock("PUBLIC KEY")],
    ["a certificate", keyBlock("CERTIFICATE")],
    ["a PGP public key", keyBlock("PGP PUBLIC KEY BLOCK")],
  ])("says nothing of %s", async (_what, lines) => {
    expect(await scan("a.txt", lines.join("\n"))).toEqual([]);
  });

  // One line of the text between the words: the marks around it never count, and what they hold counts only when it is
  // nothing but the text of a key.
  const signs = (size) => "k7Q2".repeat(10).slice(0, size);
  const MARKS = ["", "#", "//", "*"].flatMap((mark) => (mark ? [mark, `${mark} `, `${mark}\t `] : [mark]));
  const QUOTES = ['"', "'", "`"];
  const FORMS = [(text) => text, ...QUOTES.flatMap((quote) => [(text) => `${quote}${text}${quote}`, (text) => `${quote}${text}${quote},`, (text) => `${quote}${text}\\n${quote} +`]),
    ...["+", ".", ","].flatMap((sign) => [(text) => `${sign} "${text}"`, (text) => `${sign}\t'${text}\\n';`, (text) => `${sign}\`${text}\` ${sign}`])];
  const NOT_FORMS = [...QUOTES.flatMap((quote) => [(text) => `${quote}${text}`, (text) => `${text}${quote}`, (text) => `${text}${quote},`]), (text) => `"${text}'`,
    (text) => `# # ${text}`, (text) => `"# ${text}"`, (text) => `/ ${text}`, (text) => `${text},`, (text) => `${text} #`,
    ...["++", "+ +", "+ .", ";", "\\", "&", "-", "x", "(", '"'].map((sign) => (text) => `${sign} "${text}"`), (text) => `+ "${text}`, (text) => `. ${text}`];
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
  it.each(["\\n", "\\r", "\\r\\n", "\\n\\n", "\\\\n", "\\\\r\\\\n", "\\r\\N"])("count the signs of a quoted line that ends in %j", async (end) => {
    expect(await scan("a.txt", behindQuotes("").replace(`"${signs(40)}"`, `"${signs(40)}${end}"`))).toEqual([secret("a.txt", 1)]);
  });
  it.each(["\\N", "\\R", "\\\\N", "\\\\\\n", "\\t", "\\"])("count nothing in a quoted line that ends in %j", async (end) => {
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
    ["several quoted texts on one line", [FIRST, `"${signs(20)}" + "${signs(20)}"`, LAST].join("\n")],
    ["bare lines with a sign behind them", [FIRST, `${signs(40)}\\`, LAST].join("\n")],
    ["a key without its closing words whose first line has 39 signs", [FIRST, signs(39), signs(40)].join("\n")],
    ["written slashes", JSON.stringify({ key: [FIRST, `/${signs(39)}`, LAST].join("\n") }).replaceAll("/", "\\/")],
    ["line ends that are written as numbers", JSON.stringify({ key: SHORT.join("\n") }).replaceAll("\\n", "\\u000a")],
  ])("do not count with %s: a stated limit", async (_what, text) => {
    expect(await scan("a.txt", text)).toEqual([]);
  });

  // Each form as a package of its own: one that holds a key in it, and one that holds the same without a key.
  const PGP = keyBlock("PGP PRIVATE KEY BLOCK", ["Version: made up 1.0", "Comment:", ""]).toSpliced(-1, 0, "=k7Q2");
  const inJson = (lines, end = "\n") => JSON.stringify({ name: "made up", key: lines.join(end) + end, more: 1 });
  const joined = (lines, sign, end = "") => lines.map((line, at) => `  ${at ? `${sign} ` : ""}"${line}${end}"`).join("\n");
  const cut = (lines) => lines.slice(0, -1);
  const short = (type = "PRIVATE KEY") => [keyBlock(type)[0], signs(39), keyBlock(type).at(-1)];
  const text = (lines) => lines.join("\n");
  it.each([
    ["a PGP private key block", "keys/a.asc", text(PGP), text(short("PGP PRIVATE KEY BLOCK"))],
    ["a PGP private key block in a JSON file", "a.json", inJson(PGP), inJson(keyBlock("PGP PUBLIC KEY BLOCK"))],
    ["a key in a JSON file", "a.json", inJson(keyBlock()), inJson(short())],
    ["a short key in a JSON file", "a.json", inJson(SHORT), inJson(short("EC PRIVATE KEY"))],
    ["an encrypted key in a JSON file", "a.json", inJson(ENCRYPTED), inJson(ENCRYPTED.toSpliced(4, ENCRYPTED.length - 5, signs(39)))],
    ["a key in a JSON file with the other line ends", "a.json", inJson(keyBlock(), "\r\n"), inJson(short(), "\r\n")],
    ["a key in a JSON text in a JSON file", "a.json", JSON.stringify({ all: inJson(keyBlock()) }), JSON.stringify({ all: inJson(short()) })],
    ["a key in one text of a settings file", ".env", `KEY=${keyBlock().join("\\n")}`, `KEY=${short().join("\\n")}`],
    ["a key in one text of code", "a.js", `const key = "${keyBlock().join("\\n")}\\n";`, `const key = "${FIRST}\\n" + body + "\\n${LAST}\\n", mark = "${signs(40)}";`],
    ["a key without its closing words", "a.pem", text(cut(keyBlock())), text([FIRST, "made up, 7 words", signs(40)])],
    ["a key of one line without its closing words", "a.pem", text(cut(SHORT)), text([SHORT[0], signs(39), signs(39)])],
    ["an encrypted key without its closing words", "a.pem", text(cut(ENCRYPTED)), text([...ENCRYPTED.slice(0, 4), "...", signs(40)])],
    ["a PGP private key block without its closing words", "a.asc", text(cut(PGP)), text(cut(keyBlock("PGP PUBLIC KEY BLOCK")))],
    ["a key with the closing words of another type", "a.pem", text([...cut(ENCRYPTED), LAST]), text([ENCRYPTED[0], "...", signs(40), LAST])],
    ["a key without its closing words in a JSON file", "a.json", inJson(cut(keyBlock())), inJson([FIRST, "...", signs(40)])],
    ["a key of one line without its closing words, up to its quote", "a.json", JSON.stringify({ key: text(cut(SHORT)), more: 1 }), JSON.stringify({ key: text([FIRST, signs(39)]), more: signs(40) })],
    ["a key without its closing words in a comment", "a.py", cut(keyBlock()).map((line) => `# ${line}`).join("\n"), text([`# ${FIRST}`, "# is how it begins", `# ${signs(40)}`])],
    ["a key without its closing words in a list of texts", "a.js", `[${cut(keyBlock()).map((line) => `"${line}",`).join("\n")}]`, text([`if (key.startsWith("${FIRST}")) {`, `  "${signs(40)}"`])],
    ["a key in texts that a plus joins in front", "a.js", joined(keyBlock(), "+", "\\n"), joined(short(), "+", "\\n")],
    ["a key in texts that a point joins in front", "a.php", joined(keyBlock(), ".", "\\n"), joined(short(), ".", "\\n")],
    ["a key in texts that a comma parts in front", "a.sql", joined(keyBlock(), ","), joined(short(), ",")],
    ["a key in joined texts, each with the line end in front of it", "a.js", joined(keyBlock().map((line) => `\\n${line}`), "+"), joined(short().map((line) => `\\n${line}`), "+")],
    ["a key without its closing words in joined texts", "a.js", joined(cut(keyBlock()), "+", "\\n"), joined([FIRST, "...", signs(40)], "+", "\\n")],
  ])("are found in a package with %s, no output holds a part of it, and the same without a key is not reported", async (_what, path, key, none) => {
    const packed = (content) => [file("package.json", '{"name":"made-up"}'), file(path, `made up\n${content}\n`)];
    for (const [road, severity] of [["submission", "error"], ["install", "warning"]]) {
      const answer = await checkSubmissionFiles(packed(key), { road });
      expect(answer).toEqual({ findings: [{ ...secret(path, 2), severity }] });
      for (const part of ["MIIE", "k7Q2", "BEGIN", "PRIVATE"]) expect(JSON.stringify(answer)).not.toContain(part);
      expect(await checkSubmissionFiles(packed(none), { road })).toEqual({ findings: [] });
    }
  });

  // Written line ends: each line is trimmed like a line of the file, and one text ends at its own quote.
  const within = (lines) => JSON.stringify({ key: lines.join("\n"), more: 1 });
  const nested = (value) => JSON.stringify({ all: JSON.stringify(value) });
  const OPENS = PGP[0];
  const HEADERS = ["Comment: Alice's backup", 'Comment: the "old" key', "Comment: a `made` up key", "Comment: C:\\"];
  const FORTY = [signs(40), signs(39)];
  it.each([
    // Wrong code: the trim comes before the split.
    ...[" ", "    ", "\t", " \t\t"].flatMap((blank) => [
      [`a whole key whose lines begin with ${JSON.stringify(blank)}`, ...FORTY.map((key) => within([FIRST, `${blank}${key} `, `${blank}${LAST}`]))],
      [`the same in a JSON text in a JSON file, with ${JSON.stringify(blank)}`, ...FORTY.map((key) => nested({ key: [FIRST, `${blank}${key}`, `${blank}${LAST}`].join("\r\n") }))],
      [`an open key with a header, both behind ${JSON.stringify(blank)}`, ...FORTY.map((key) => within([FIRST, `${blank}X-Made: up`, blank, `${blank}${key}`]))],
    ]),
    ["a quoted line with blanks inside its quotes", ...FORTY.map((key) => [FIRST, `"  ${key} ",`, LAST].join("\n"))],
    // Wrong code: the backslash of the closing quote stays on the key.
    ["an open key up to the end of a JSON text in a JSON file", ...FORTY.map((key) => nested({ key: `${FIRST}\n${key}` }))],
    ["the same with the other line ends", ...FORTY.map((key) => nested({ key: `${FIRST}\r\n${key}`, more: signs(40) }))],
    ["the same behind a line end in front of the opening words", ...FORTY.map((key) => nested({ key: `\n${OPENS}\n${HEADERS[0]}\n\n${key}` }))],
    // Wrong code: any quote ends the text.
    ...HEADERS.flatMap((header) => [
      [`an open key behind ${header} in a JSON file`, ...FORTY.map((key) => within([OPENS, header, "", key]))],
      [`an open key behind ${header} in a JSON text in a JSON file`, ...FORTY.map((key) => nested({ key: [OPENS, header, "", key].join("\n") }))],
      [`an open key behind other words and ${header}`, ...FORTY.map((key) => within([`Bob's "own" key: ${OPENS}`, header, "", key]))],
      [`an open key behind ${header} in joined texts`, ...FORTY.map((key) => [OPENS, header, "", key].map((line) => `${JSON.stringify(`${line}\n`)} +`).join("\n"))],
      [`a whole key behind ${header} in one quoted line`, ...FORTY.map((key) => [FIRST, JSON.stringify(`${header}\n${key}\n`), LAST].join("\n"))],
      [`an open key behind ${header} without quotes`, ...FORTY.map((key) => `# Alice's KEY=${[OPENS, header, "", key].join("\\n")}`)],
    ]),
    ["an open key in single quotes, with double quotes in its header", ...FORTY.map((key) => `const key = '${[OPENS, HEADERS[1], "", key].join("\\n")}';`)],
    ["an open key in single quotes, with a written apostrophe in its header", ...FORTY.map((key) => `const key = '${[OPENS, HEADERS[0].replace("'", "\\'"), "", key].join("\\n")}';`)],
    ["a second open key on a line", ...FORTY.map((key) => JSON.stringify([FIRST, `made up ${OPENS}\n${HEADERS[0]}\n\n${key}`]))],
  ])("are read as one text in %s, with 40 signs and not with 39", async (_what, key, none) => {
    expect(await scan("a.txt", key)).toEqual([secret("a.txt", 1)]);
    expect(await scan("a.txt", none)).toEqual([]);
  });

  // Wrong code: only the quote directly before the opening words ends the text, not that of the text around it.
  const quotedLines = (lines, join) => lines.map((line) => `${JSON.stringify(line)}${join}`).join("\n");
  it.each([
    ...['"""', "'''", "KEY='", 'KEY="', '{"key": "'].flatMap((before) => [
      [`a list of texts in a JSON file, behind ${before}`, ...FORTY.map((key) => quotedLines([`K = ${before}${FIRST}\n`, `${key}\n`, `${before}\n`], ","))],
      [`joined texts, behind ${before} and with a header`, ...FORTY.map((key) => quotedLines([`${before}${OPENS}\n${HEADERS[0]}\n`, "\n", `${key}${before.at(-1)}\n`], " +"))],
      [`a list of texts behind ${before} with the closing words of another type`, ...FORTY.map((key) => quotedLines([`${before}${FIRST}\n`, `${key}\n`, ENCRYPTED.at(-1)], ","))],
    ]),
    ["joined texts in single quotes that hold a JSON text", ...FORTY.map((key) => `x = '{"key": "${FIRST}\\n' +\n'${key}"}';`)],
  ])("are read on in the next line when the text around an inner quote ends, in %s", async (_what, key, none) => {
    expect(await scan("a.txt", key)).toEqual([secret("a.txt", 1)]);
    expect(await scan("a.txt", none)).toEqual([]);
  });

  // Wrong code: a header line runs over the end of its text.
  it.each([
    ["a JSON file", JSON.stringify({ key: `${FIRST}\nVersion: 1`, more: `x\n${signs(40)}` })],
    ["a JSON text in a JSON file", nested({ key: `${FIRST}\nVersion: 1`, more: `x\n${signs(40)}` })],
    ["a JSON file, behind other words", JSON.stringify({ key: `Bob's key: ${FIRST}\nVersion: 1`, more: `x\n${signs(40)}` })],
    ["a text that ends in a backslash", JSON.stringify({ key: `${FIRST}\nPath: C:\\`, more: `x\n${signs(40)}` })],
    ["code that goes on", `if (x.startsWith("${FIRST}\\nVersion: 1")) {\n  "${signs(40)}"`],
  ])("do not go on behind the end of a text with a header alone in %s", async (_what, text) => {
    expect(await scan("a.txt", text)).toEqual([]);
  });

  it("do not count behind comment marks or quotes inside a text with written line ends: a stated limit", async () => {
    for (const line of [`# ${signs(40)}`, `'${signs(40)}'`]) expect(await scan("a.txt", within([FIRST, line, LAST]))).toEqual([]);
  });

  it("without closing words are not looked for behind code that only names the opening words", async () => {
    for (const behind of [")) {", "\" || x", "\"], [", "\": 1,", " is the first line."]) {
      expect(await scan("a.js", [`"${FIRST}${behind}`, `"${signs(40)}",`].join("\n"))).toEqual([]);
    }
    for (const behind of ["\"", "\",", "\\n\" +", "\";"]) {
      expect(await scan("a.js", [`"${FIRST}${behind}`, `"${signs(40)}",`].join("\n"))).toEqual([secret("a.js", 1)]);
    }
  });

  it("are searched in one line with ten million written line ends, blanks or backslashes", async () => {
    for (const filler of ["\\n", " ", "\\", "\\n ", "\\t", '" ', "+ ", "' "]) {
      const long = filler.repeat(10_000_000 / filler.length);
      expect(await scan("a.txt", `"${FIRST}${long}?\\n${signs(39)}\\n${LAST}"`)).toEqual([]);
      expect(await scan("a.txt", `"${FIRST}${long}?\\n${signs(40)}\\n${LAST}"`)).toEqual([secret("a.txt", 1)]);
      expect(await scan("a.txt", `"${FIRST}"${long}?`)).toEqual([]);
      expect(await scan("a.txt", `${FIRST}\n"${long}?\n${LAST}`)).toEqual([]);
    }
  }, 60_000);

  it("are searched in one line with ten million signs in front of the opening words, and with very many opening words", async () => {
    const [key, none] = FORTY.map((end) => [OPENS, HEADERS[0], "", end].join("\\n"));
    for (const filler of ['"', "'", "\\", '\\"', "a' ", " "]) {
      const long = filler.repeat(10_000_000 / filler.length);
      expect(await scan("a.txt", `${long} KEY=${none}`)).toEqual([]);
      expect(await scan("a.txt", `${long}\n"${key}"`)).toEqual([secret("a.txt", 2)]);
    }
    expect(await scan("a.txt", `"made up ${OPENS} `.repeat(200_000))).toEqual([]);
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
      expect(await scan("a.txt", text([FIRST, ...REST.slice(0, -1), ENCRYPTED.at(-1)], ENCRYPTED))).toEqual(at(1, second));
      expect(await scan("a.txt", text([FIRST, HALF, HALF, ENCRYPTED.at(-1)], ENCRYPTED))).toEqual(at(4 + more));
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
