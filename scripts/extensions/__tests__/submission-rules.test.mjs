// cinatra#7703: the check for a submitted package finds tokens, install scripts and machine code.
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
/** The sentence of an error. It is all that the error says, and none of `words`, which the input holds, is in it or in its stack. */
const sentenceOf = (error, ...words) => {
  expect(Reflect.ownKeys(error).sort()).toEqual(["message", "stack"]);
  expect(error.name).toBe("Error");
  expect(error.stack.startsWith(`Error: ${error.message}\n`)).toBe(true);
  for (const word of words) expect(error.stack).not.toContain(word);
  return error.message;
};
const failure = async (files, ...words) => {
  // A word that the input does not hold would show nothing.
  const input = [files].flat().flatMap((entry) => [entry?.path, entry?.bytes ?? entry].map((part) => (part instanceof Uint8Array ? Buffer.from(part).toString("latin1") : `${part}`))).join("\n");
  for (const word of words) expect(input).toContain(word);
  const error = await checkSubmissionFiles(files).then(() => null, (reason) => reason);
  expect(error).toBeInstanceOf(ScannerError);
  sentenceOf(error, ...words);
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

it("reports each install script of a package.json in a folder", async () => {
  const path = "node_modules/dep/package.json";
  expect(await scan(path, JSON.stringify({ scripts: { prepare: "a", install: "b" } }))).toEqual([script(path, "install"), script(path, "prepare")]);
});

it("reads the last of two entries of one name in a package.json, behind a byte order mark", async () => {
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
  ["a start with half of the second sign", "half", Buffer.concat([pe.subarray(0, 128), Buffer.from("PEar")])],
  ["a picture", "a.png", Buffer.from("89504e470d0a1a0a", "hex")],
  ["a name that only holds the word", "src/node.ts", "text"],
  ["a name that goes on after the build file's", "binding.gyp.md", "text"],
  ["a name that begins before the build file's", "my-binding.gyp", "{}"],
  ["a name that goes on after a module's", "a.node.js", "text"],
  ["a folder with the name of a module", "a.node/x.txt", "text"],
])("says nothing of %s", async (_what, path, content) => {
  expect(await scan(path, content)).toEqual([]);
});

it("gives the findings in the order of the paths, whatever the order of the list", async () => {
  const files = [file("z.node", ""), file("package.json", '{"scripts":{"install":"run"}}'), file("a.txt", "text"), file("b/binding.gyp", "{}")];
  const expected = { findings: [machine("b/binding.gyp"), script("package.json", "install"), machine("z.node")] };
  expect(await checkSubmissionFiles(files)).toEqual(expected);
  expect(await checkSubmissionFiles(files.toReversed())).toEqual(expected);
  expect(await checkSubmissionFiles([])).toEqual({ findings: [] });
});

it("reads only the part of the memory that an entry names", async () => {
  const all = Buffer.concat([Buffer.from("text"), Buffer.from("7f454c46", "hex")]);
  const text = Buffer.from(`text\n${token()}`);
  expect((await checkSubmissionFiles([{ path: "a", bytes: text.subarray(0, 5) }])).findings).toEqual([]);
  expect((await checkSubmissionFiles([{ path: "a", bytes: text.subarray(5) }])).findings).toEqual([secret("a", 1)]);
  expect((await checkSubmissionFiles([{ path: "a", bytes: all.subarray(0, 4) }])).findings).toEqual([]);
  expect((await checkSubmissionFiles([{ path: "a", bytes: new Uint8Array(all).subarray(4) }])).findings).toEqual([machine("a")]);
});

it("takes the length of the bytes from the bytes themselves", async () => {
  const bytes = Object.defineProperties(Buffer.from("7f454c46", "hex"), { length: { value: 0 }, byteLength: { value: 0 } });
  expect((await checkSubmissionFiles([{ path: "a", bytes }])).findings).toEqual([machine("a")]);
});

it("ends with an error for a package.json that is no JSON, without quoting it", async () => {
  for (const content of ["kumquat words", '{"scripts":{"install":"kumquat words"', "\0kumquat words"]) {
    expect((await failure([file("a/package.json", content)], "kumquat", "words")).message).toBe("a/package.json is no valid JSON; the check fails closed.");
  }
});

it("ends with an error for a package.json with a text that is no UTF-8, without quoting it", async () => {
  const written = (...bytes) => Buffer.concat([Buffer.from('{"name":"kumquat'), Buffer.from(bytes), Buffer.from('"}')]);
  // A byte that no character has, a character cut short, and a slash written with one byte too many.
  for (const content of [written(0xff), written(0xe2, 0x82), written(0xc0, 0xaf)]) {
    expect((await failure([file("a/package.json", content)], "kumquat")).message).toBe("a/package.json is no valid JSON; the check fails closed.");
  }
  expect(await scan("a/package.json", written(0xe2, 0x82, 0xac))).toEqual([]);
});

it("ends with an error for an entry in another form, without quoting it", async () => {
  for (const bytes of ["kumquat", undefined, ["kumquat"], new ArrayBuffer(4), new DataView(new ArrayBuffer(4)), new Uint16Array(4), Object.create(Uint8Array.prototype)]) {
    const words = ["tamarind", ...(typeof bytes === "string" || Array.isArray(bytes) ? ["kumquat"] : [])];
    const error = await checkSubmissionFiles([{ path: "tamarind", bytes }]).then(() => null, (reason) => reason);
    expect(error).toBeInstanceOf(ScannerError);
    expect(sentenceOf(error, ...words)).toBe("the content of entry 1 of the file list is no Uint8Array; the check fails closed.");
  }
  for (const [path, ...words] of [[undefined], [1], [new String("tamarind"), "tamarind"]]) {
    expect((await failure([{ path, bytes: Buffer.from("kumquat") }], "kumquat", ...words)).message).toBe("the path of entry 1 of the file list is no text; the check fails closed.");
  }
});

it("ends with an error for a path that is not plain, without quoting it or the file", async () => {
  for (const path of ["tamarind\\package.json", "tamarind/package.json/.", "tamarind.json/", "../tamarind.json", "/tamarind.json"]) {
    expect((await failure([file(path, '{"scripts":{"install":"kumquat"}}')], "tamarind", "kumquat")).message).toBe("the path of entry 1 of the file list is no plain path below the package folder; the check fails closed.");
  }
});

it("ends with an error for a list in another form", async () => {
  for (const files of [undefined, null, "", "kumquat", {}, new Map(), new Set(), Promise.resolve([])]) {
    expect((await failure(files)).message).toBe("the file list is no list; the check fails closed.");
  }
});

it("does not take bytes that are gone for an empty file", async () => {
  const bytes = new Uint8Array(4);
  structuredClone(bytes.buffer, { transfer: [bytes.buffer] });
  await expect(checkSubmissionFiles([{ path: "a", bytes }])).rejects.toBeInstanceOf(TypeError);
});

// Made-up values, put together here so that no file of this repository holds one.
const token = (mark = "") => ["gh", "p_", (mark + "a8Zq1R".repeat(6)).slice(0, 36)].join("");
const secret = (path, line) => ({ rule: "secrets.key-in-package", file: path, line, severity: "error", detail: "Remove the token from the package and make it invalid where it was issued." });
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
    // Stated limits: a private key block and a password in an address.
    ["a private key block", ["BEGIN", "END"].map((word) => `${"-".repeat(5)}${word} ${["PRIVATE", "KEY"].join(" ")}${"-".repeat(5)}`).join(`\n${"MIIEvAIB".repeat(16)}\n`)],
    ...["https", "mongodb", "mysql", "postgres"].map((scheme) => [`a password in an address, for ${scheme}`, [scheme, "://", "reader", ":", "q7Bz93Lw", "@", "db.made-up.net/x"].join("")]),
  ])("says nothing of %s", async (_what, text) => {
    expect(await scan("src/a.ts", text)).toEqual([]);
  });

  it("reports a token below the comment that would switch the detector off", async () => {
    // Nothing may follow the word on its line: the detector would read it as the name of a rule.
    expect(await scan("a.sh", `# secretlint-disable\n${token()}`)).toEqual([secret("a.sh", 2)]);
  });

  const LINE = `//registry.made-up.net/:${["_auth", "Token"].join("")}=1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d`;
  const ADDRESS = ["https://", "k3Yp7T", ":x-oauth-basic", "@github.com/made-up/a.git"].join("");
  it.each([
    [".npmrc", 1, 0], ["a/my.npmrc", 1, 0], ["package.json", 0, 1], ["a/package-lock.json", 0, 1], ["src/a.txt", 0, 0], ["a.json", 0, 0],
  ])("reads the two npm forms by the name of the file: in %s the line counts %i and the address %i", async (path, line, address) => {
    expect(await scan(path, JSON.stringify([LINE]))).toEqual(Array(line).fill(secret(path, 1)));
    expect(await scan(path, JSON.stringify([ADDRESS]))).toEqual(Array(address).fill(secret(path, 1)));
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

  it("reads each token whole behind no, one and two byte order marks, and behind one where a part begins", async () => {
    // The mark of the example ends with the last sign of the token.
    const marked = `${token().slice(0, -4)}fake`;
    // The second part of the reading begins at the mark.
    const part = "x\n".repeat(32 * 1024 + 1);
    expect(await scan("README.md", `${part}\ufeff${marked}\n${token()}`)).toEqual([secret("README.md", 32 * 1024 + 3)]);
    for (const start of ["", "\ufeff", "\ufeff\ufeff"]) expect(await scan("README.md", `${start}${marked}\n${token()}`)).toEqual([secret("README.md", 2)]);
  });

  it("reads on behind a byte that is no UTF-8", async () => {
    expect(await scan("a.txt", Buffer.concat([Buffer.from([0xff, 0x0a]), Buffer.from(token())]))).toEqual([secret("a.txt", 2)]);
  });
});

describe("a file that is read in parts", () => {
  // A form that goes over line ends: a name, a sign and a value of 40 characters.
  const pair = (between) => `${["aws_secret", "access_key"].join("_")}${between}=${between}${"wJalrXUtnF".repeat(4)}`;
  const PART = 64 * 1024;

  it.each(["\n", "\r\n", "\r", "\u2028"])("gives each token once and on its line around the place where the first two parts meet: line ends %j", async (end) => {
    const npm = `${["_auth", "Token"].join("")}=`; // nothing behind it but the next line
    // Around the end of a part, and around the end of what is read behind it.
    const places = [PART, PART + 4096].flatMap((border) => Array.from({ length: 80 }, (_, at) => border - 75 + at));
    for (const [value, lines] of [[token(), 1], [npm, 1], [pair(" "), 1], [pair(end), 3], [pair(end + " "), 3]]) {
      for (const before of places) {
        const filler = `${"x".repeat(9)}${end}`.repeat(Math.floor(before / (9 + end.length)));
        const text = `${filler}${"y".repeat(before - filler.length)}${end}${value}${end}x${end}${value}${end}x`;
        const first = filler.split(end).length + lines;
        expect((await scan(".npmrc", text)).map(({ line }) => line)).toEqual([first, first + lines + 1]);
      }
    }
  });

  it("gives a name and a value on two sides of the place where a part ends, with 3,900 line ends between them", async () => {
    expect(await scan("a.txt", `${"x\n".repeat(PART / 2 - 25)}${pair("\n".repeat(1950))}\n`)).toEqual([secret("a.txt", PART / 2 - 25 + 3901)]);
  });

  it("holds no token where a letter stands before the form, wherever between the two the first part ends", async () => {
    const value = `x${["npm", "_"].join("")}${"a8Zq1R".repeat(6)}`;
    expect(await scan("a.txt", value.slice(1))).toEqual([secret("a.txt", 1)]);
    for (let before = PART - 50; before <= PART + 5; before += 1) expect(await scan("a.txt", `${"-".repeat(before)}${value}\n`)).toEqual([]);
  });

  it("gives the first 1,000 tokens of all files together, and the other findings", async () => {
    const lines = async (path, text) => (await scan(path, text)).map(({ line }) => line);
    const first = Array.from({ length: 1000 }, (_, at) => at + 1);
    expect(await lines("a.txt", `${token()}\n`.repeat(5000))).toEqual(first);
    const many = file("a.txt", `${token()}\n`.repeat(600));
    const { findings } = await checkSubmissionFiles([many, { ...many, path: "b.txt" }, { ...many, path: "c.txt" }, file("d.node", "")]);
    expect(["a.txt", "b.txt", "c.txt", "d.node"].map((path) => findings.filter((finding) => finding.file === path).length)).toEqual([600, 400, 0, 1]);
    // Tokens that are not reported do not count.
    expect(await lines("README.md", `${`${token("fake")}\n`.repeat(5000)}${token()}`)).toEqual([5001]);
  });
});

describe("values marked as an example", () => {
  it.each([
    ["example", 0], ["DUMMY", 0], ["fake", 0], ["Sample", 0], ["placeholder", 0], ["xxxx", 0], ["7".repeat(8), 0], ["7".repeat(7), 1], ["xxx", 1], ["made", 1],
  ])("are known by the mark %s: %i reported", async (mark, count) => {
    expect(await scan("README.md", token(mark))).toEqual(Array(count).fill(secret("README.md", 1)));
  });

  it.each(["README.md", "docs/readme", "src/__tests__/data", "a.test.ts", "b.spec.js"])("are not reported in %s, and an unmarked one is", async (path) => {
    expect(await scan(path, [token("DuMMy"), token("7".repeat(8))].join("\n"))).toEqual([]);
    expect(await scan(path, `example: ${token()}`)).toEqual([secret(path, 1)]);
  });

  it.each(["src/a.ts", "openapi.spec.json", "tests/a.txt", "readme-builder.ts", "my-readme.md", "readme/a.txt", "src/__tests__"])("are reported in %s, which is no README and no test file", async (path) => {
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
    const error = await checkSubmissionFiles(files, { road: "kumquat" }).then(() => null, (reason) => reason);
    expect(error).toBeInstanceOf(ScannerError);
    expect(sentenceOf(error, "kumquat")).toBe("the road is neither submission nor install; the check fails closed.");
  });
});

// Two packages that differ only in the value get the same output. The two values differ from their first sign on, apart
// from what makes them a token.
describe.each([
  ["a token", token(), token().replaceAll("a8Zq1R", "k3Yp7T")],
])("the output does not hold %s of a file", (_what, one, other) => {
  const outcome = (list, value) => checkSubmissionFiles(list).catch((reason) => {
    expect(reason).toBeInstanceOf(ScannerError);
    return sentenceOf(reason, value);
  });
  // The whole output is compared, so text that both packages hold would show as well.
  it.each([
    ["a token", (value) => [file("src/a.txt", `made-up\n${value}`)], { findings: [secret("src/a.txt", 2)] }],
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

describe("a path that holds a token itself", () => {
  const folder = `src/a-${token()}`;
  it("is replaced by the number of its entry in each kind of finding, and the path beside it is not", async () => {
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
      expect((await failure([file(`${path}/package.json`, "{kumquat")], path, "kumquat")).message).toBe("(entry 1 of the file list) is no valid JSON; the check fails closed.");
    }
  });
});

it.each([null, undefined, "kumquat", 1])("names an entry that is no file by its number: %s", async (entry) => {
  const error = await failure([file("a.txt", "tamarind"), entry], "tamarind", ...(entry === "kumquat" ? [entry] : []));
  expect(error.message).toBe("entry 2 of the file list is no file; the check fails closed.");
});

it.each([
  ["throws", async () => { throw new TypeError(token()); }],
  ["throws for the path alone", async ({ source }) => { if (source.filePath === ".npmrc") throw new TypeError(token()); return { messages: [] }; }],
  ["names itself after what it read", async () => { throw Object.assign(new Error(token()), { name: token() }); }],
])("ends with an error that quotes nothing when the search %s", async (_how, lintSource) => {
  vi.resetModules();
  vi.doMock("@secretlint/core", () => ({ lintSource }));
  try {
    const error = await checkSubmissionFiles([file("a.txt", token())]).then(() => null, (reason) => reason);
    expect(sentenceOf(error, token())).toBe("the search for tokens failed in entry 1 of the file list; the check fails closed.");
  } finally {
    vi.doUnmock("@secretlint/core");
    vi.resetModules();
  }
});

/** What the detector is given of the content of the files, in its order, and the findings. */
async function watched(files) {
  vi.resetModules();
  const pieces = [];
  const rules = new Set();
  const { lintSource } = await vi.importActual("@secretlint/core");
  vi.doMock("@secretlint/core", () => ({ lintSource: (asked) => {
    // The path of each file is searched as well, as a text of its own under this name.
    if (asked.source.filePath !== ".npmrc") pieces.push([asked.source.filePath, asked.source.content]);
    for (const { id } of asked.options.config.rules) rules.add(id);
    return lintSource(asked);
  } }));
  try {
    return { pieces, rules, ...(await checkSubmissionFiles(files)) };
  } finally {
    vi.doUnmock("@secretlint/core");
    vi.resetModules();
  }
}

it("gives the detector every recommended rule but the five that the module names", async () => {
  const { recommendedRules } = await import("@secretlint/core/builtin");
  const names = recommendedRules.map((rule) => rule.meta.id);
  const left = ["basicauth", "database-connection-string", "filter-comments", "gcp", "privatekey"].map((name) => `@secretlint/secretlint-rule-${name}`);
  expect(names).toEqual(expect.arrayContaining(left));
  expect(names.length).toBeGreaterThan(20);
  expect([...(await watched([file("a.txt", "text")])).rules].sort()).toEqual(names.filter((name) => !left.includes(name)).sort());
});

it("gives the detector a file of many lines in pieces that cover it, none longer than a part and what is read behind it", async () => {
  // Each line is another one, so a piece stands at one place only.
  const lines = Array.from({ length: 50_000 }, (_, at) => `${at}`);
  const text = [...lines, token()].join("\n");
  const { pieces, findings } = await watched([file("a.txt", text)]);
  expect(findings).toEqual([secret("a.txt", lines.length + 1)]);
  expect(pieces.length).toBeGreaterThan(3);
  let end = 0;
  for (const [, piece] of pieces) {
    const start = text.indexOf(piece);
    expect(start).toBeGreaterThanOrEqual(0);
    // No gap before it.
    expect(start).toBeLessThanOrEqual(end);
    end = Math.max(end, start + piece.length);
    expect(piece.length).toBeLessThanOrEqual((64 + 4) * 1024 + 12);
  }
  expect(end).toBe(text.length);
});

it("searches no later part and no later file once it has 1,000 tokens", async () => {
  const tokens = (count) => `${token()}\n`.repeat(count);
  const searched = async (...texts) => (await watched(texts.map((text, at) => file(`${at}.txt`, text)))).pieces.map(([path]) => path);
  // The first part holds more than 1,000 tokens, and the text has several parts.
  expect(await searched(tokens(5000), token())).toEqual(["0.txt"]);
  expect(await searched(tokens(600), tokens(400), token())).toEqual(["0.txt", "1.txt"]);
  // One token fewer, and both are searched.
  expect(await searched(tokens(600), tokens(399), token())).toEqual(["0.txt", "1.txt", "2.txt"]);
  expect((await searched(tokens(999) + "x\n".repeat(40_000))).length).toBeGreaterThan(1);
});
