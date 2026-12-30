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

/** The lines of a private key block of a type: the opening words, header lines, a body of `size` made-up signs, the closing words. */
const keyBlock = (type = "PRIVATE KEY", headers = [], size = 160) => {
  const words = (word) => ["-".repeat(5), word, " ", type, "-".repeat(5)].join("");
  return [words("BEGIN"), ...headers, ...("MIIEb9+/k7Q2".repeat(size).slice(0, size).match(/.{1,64}/g) ?? []), words("END")];
};
const ENCRYPTED = keyBlock("RSA PRIVATE KEY", ["Proc-Type: 4,ENCRYPTED", "DEK-Info: AES-128-CBC,0A1B2C3D4E5F60718293A4B5C6D7E8F9", ""]);
const PGP = keyBlock("PGP PRIVATE KEY BLOCK", ["Version: Made Up 1.0", "Comment: https://example.com", ""]).toSpliced(-1, 0, "=aB3+");
const [FIRST, ...REST] = keyBlock();
const LAST = REST.at(-1);

describe("private key blocks", () => {
  it.each([
    ...["PRIVATE KEY", "ENCRYPTED PRIVATE KEY", "RSA PRIVATE KEY", "EC PRIVATE KEY", "DSA PRIVATE KEY", "OPENSSH PRIVATE KEY", "RSA-PSS PRIVATE KEY", "X9.42 DH PRIVATE KEY", "Made_up-kind of-1 PRIVATE KEY"].map((type) => [`a block of the type ${type}`, keyBlock(type)]),
    ["an encrypted key with its headers", ENCRYPTED],
    ["a PGP key with its headers and its check sum", PGP],
    ["a PGP key whose check sum holds a slash", PGP.toSpliced(-2, 1, "=/b3/")],
    ["a key with headers of other names", keyBlock("PRIVATE KEY", ["X509-Info: made up", "hash: SHA256"])],
    ["an indented block", ENCRYPTED.map((line) => `    \t${line}  `)],
    ["a block with blank lines between all its lines", ENCRYPTED.flatMap((line) => [line, "", " "])],
    ["a block in a text of code", [`const key = \`${FIRST}`, ...REST.slice(0, -1), `${LAST}\`;`]],
    ["a body of 40 signs on two lines", [FIRST, "k7Q2".repeat(5), "k7Q2".repeat(5), LAST]],
    ["a body that ends with an equals sign", [FIRST, REST[0], "k7Q=", LAST]],
    ["a body that ends with two equals signs on a line of their own", [FIRST, REST[0], "==", LAST]],
    ["a body whose two equals signs stand on two lines", [FIRST, `${REST[0].slice(2)}=`, "=", LAST]],
    ["a PGP key whose body ends with two equals signs before its check sum", [...PGP.slice(0, -2), "k7==", ...PGP.slice(-2)]],
  ])("reports %s, where it begins", async (_what, lines) => {
    for (const end of ["\n", "\r\n", "\r", "\u2028"]) {
      expect(await scan("a.txt", ["made up", ...lines, "made up"].join(end))).toEqual([secret("a.txt", 2)]);
      expect(await scan("a.txt", lines.join(end))).toEqual([secret("a.txt", 1)]);
    }
  });

  it.each([
    ["the opening words alone", [FIRST]],
    ["a block without a body", [FIRST, LAST]],
    ["a block with dots in place of the body", [FIRST, ".".repeat(64), LAST]],
    ...["-", "_", "*"].map((sign) => [`a block with the sign ${sign} within its body`, [FIRST, `${REST[0]}${sign}${REST[0]}`, LAST]]),
    ["a block with words in place of the body", [FIRST, "PASTE YOUR KEY HERE ".repeat(4), LAST]],
    ["a body of 39 signs", [FIRST, "k7Q2".repeat(5), "k7Q2".repeat(5).slice(1), LAST]],
    ["a body of 39 signs and an equals sign", [FIRST, "k7Q2".repeat(5), `${"k7Q2".repeat(5).slice(1)}=`, LAST]],
    ["a body of 39 signs and two equals signs", [FIRST, `${"k7Q2".repeat(10).slice(1)}==`, LAST]],
    ["a PGP key with a body of 39 signs and a check sum", [PGP[0], "k7Q2".repeat(10).slice(1), "=aB3+", PGP.at(-1)]],
    ...["=aB3", "=aB3+x"].map((sum) => [`a PGP key with the check sum ${sum}`, PGP.toSpliced(-2, 1, sum)]),
    ["a body of 40 equals signs", [FIRST, "=".repeat(40), LAST]],
    ["a body of 20 lines with two equals signs", [FIRST, ...Array(20).fill("=="), LAST]],
    ["three equals signs at the end of the body", [FIRST, `${REST[0]}===`, LAST]],
    ["an equals sign within a line of the body", [FIRST, `${REST[0]}=${REST[0]}`, LAST]],
    ["encoded text behind the end of the body", [FIRST, `${REST[0]}==`, REST[0], LAST]],
    ["the check sum of a PGP key in another key", [FIRST, REST[0], "=aB3+", LAST]],
    ["two check sums of a PGP key", PGP.toSpliced(-1, 0, "=aB3+")],
    ["encoded text behind the check sum of a PGP key", PGP.toSpliced(-1, 0, REST[0])],
    ["a body with a line of other text", [FIRST, REST[0], "made up", ...REST.slice(1)]],
    ["a line of words with a colon in place of a header", [FIRST, "see this: made up", ...REST]],
    ["a header behind the body", [FIRST, REST[0], "Comment: made up", LAST]],
    ["a block that ends with the words of another type", [...ENCRYPTED.slice(0, -1), LAST]],
    ["a block that ends with the words of a type that begins like its own", [...keyBlock().slice(0, -1), PGP.at(-1).replace("PGP ", "")]],
    ...[[FIRST.slice(1), ...REST], [FIRST.slice(0, -1), ...REST], [FIRST, ...REST.slice(0, -1), LAST.slice(0, -1)]].map((lines, at) => [`a block with four hyphens at ${["the start", "the end", "the end of its last line"][at]}`, lines]),
    ["words behind the opening words on their line", [`${FIRST} made up`, ...REST]],
    ["a public key", keyBlock("PUBLIC KEY")],
    ["a PGP public key", keyBlock("PGP PUBLIC KEY BLOCK")],
    ["a certificate", keyBlock("CERTIFICATE")],
    ["encoded text behind an empty block", [FIRST, LAST, REST[0], LAST]],
  ])("says nothing of %s", async (_what, lines) => {
    expect(await scan("a.txt", lines.join("\n"))).toEqual([]);
  });

  // Each line that can stand in a block, and what may come before it and behind it.
  const TEXT = "k7Q2".repeat(10);
  const LINES = { header: "Comment: made up", text: TEXT, "text=": `${TEXT}=`, "text==": `${TEXT}==`, "=": "=", "==": "==", "===": "===", sum: "=aB3+", words: "made up" };
  const MAY_FOLLOW = {
    headers: { header: "headers", text: "body", "text=": "body=", "text==": "body==" },
    body: { text: "body", "text=": "body=", "text==": "body==", "=": "body=", "==": "body==", sum: "sum" },
    "body=": { "=": "body==", sum: "sum" },
    "body==": { sum: "sum" },
    sum: {},
  };
  it.each([["PRIVATE KEY", false], ["PGP PRIVATE KEY BLOCK", true]])("of the type %s are read by one table, for all orders of up to four lines", async (type, pgp) => {
    const [opening, closing] = keyBlock(type, [], 0);
    let orders = [[]];
    for (let length = 1; length <= 4; length += 1) orders = [...orders, ...orders.filter((order) => order.length === length - 1).flatMap((order) => Object.keys(LINES).map((line) => [...order, line]))];
    expect(orders).toHaveLength(1 + 9 + 9 ** 2 + 9 ** 3 + 9 ** 4);
    const isBlock = (order) => !["headers", undefined].includes(order.reduce((at, line) => (line === "sum" && !pgp ? undefined : MAY_FOLLOW[at]?.[line]), "headers"));
    const found = [];
    for (let from = 0; from < orders.length; from += 900) {
      const starts = [];
      const text = orders.slice(from, from + 900).flatMap((order) => [opening, ...order.map((line) => LINES[line]), closing].map((line, at) => (starts.push(at === 0 ? order : null), line)));
      for (const { line } of await scan("a.txt", text.join("\n"))) found.push(starts[line - 1]);
    }
    expect(found).toEqual(orders.filter(isBlock));
  });

  it.each([
    ["without its closing words", keyBlock().slice(0, -1).join("\n")],
    ["in one text with written line ends", JSON.stringify({ key: keyBlock().join("\n") })],
    ["in a list of texts", JSON.stringify(keyBlock(), null, 2)],
    ["in a comment", keyBlock().map((line) => `# ${line}`).join("\n")],
    ["in a patch", keyBlock().map((line) => `+${line}`).join("\n")],
  ])("are not read %s: a stated limit", async (_what, text) => {
    expect(await scan("a.txt", text)).toEqual([]);
  });

  it("are reported each on its line, beside a token and behind a block that has no end, in a README and in a test file, also when they are marked as an example", async () => {
    const marked = keyBlock("PRIVATE KEY", ["Comment: example"]);
    const text = [token(), ...marked, FIRST, ...ENCRYPTED].join("\n");
    for (const path of ["a.txt", "README.md", "src/a.test.ts"]) {
      expect(await scan(path, text)).toEqual([secret(path, 1), secret(path, 2), secret(path, marked.length + 3)]);
    }
  });

  it("are reported each on its line when the line that ends one begins the next", async () => {
    const shared = (...blocks) => blocks.reduce((text, block) => [...text.slice(0, -1), `${text.at(-1)}\`, \`${block[0]}`, ...block.slice(1)]);
    const lines = [1, REST.length + 1, REST.length + ENCRYPTED.length];
    expect(await scan("a.txt", shared([FIRST, ...REST], ENCRYPTED, PGP).join("\n"))).toEqual(lines.map((line) => secret("a.txt", line)));
    // Two files put together, the first one without a line end.
    expect(await scan("a.txt", `${keyBlock().join("\n")}${ENCRYPTED.join("\n")}`)).toEqual(lines.slice(0, 2).map((line) => secret("a.txt", line)));
    // The first one ends with the words of another type, so only the ones behind it are blocks.
    expect(await scan("a.txt", shared([FIRST, ...REST.slice(0, -1), ENCRYPTED.at(-1)], ENCRYPTED, PGP).join("\n"))).toEqual(lines.slice(1).map((line) => secret("a.txt", line)));
    // The one in the middle holds no body.
    expect(await scan("a.txt", shared([FIRST, ...REST], [FIRST, LAST], PGP).join("\n"))).toEqual([1, REST.length + 2].map((line) => secret("a.txt", line)));
  });

  it("are reported on their line when they are longer than a part of a file, or go over the place where two parts meet", async () => {
    expect(await scan("a.txt", keyBlock("PRIVATE KEY", [], 200_000).join("\n"))).toEqual([secret("a.txt", 1)]);
    expect(await scan("a.txt", ["x\n".repeat(32 * 1024 - 50), ...ENCRYPTED].join("\n"))).toEqual([secret("a.txt", 32 * 1024 - 48)]);
  });

  it("are reported up to 1,000 in all files, the tokens among them", async () => {
    const lines = keyBlock("PRIVATE KEY", [], 40);
    const keys = `${lines.join("\n")}\n`.repeat(600);
    const { findings } = await checkSubmissionFiles([file("a.txt", keys + token()), file("b.txt", `${token()}\n${keys}`)]);
    const at = (count, from) => Array.from({ length: count }, (_, n) => from + n * lines.length);
    expect(findings).toEqual([...at(600, 1).concat(600 * lines.length + 1).map((line) => secret("a.txt", line)), ...[1, ...at(398, 2)].map((line) => secret("b.txt", line))]);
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
