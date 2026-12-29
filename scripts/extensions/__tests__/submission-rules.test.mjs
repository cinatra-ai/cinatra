// cinatra#7703: the check for a submitted package finds passwords, keys, install scripts and machine code.
import { execFileSync } from "node:child_process";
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
const script = (path, name) => ({ rule: "install.lifecycle-script", file: path, severity: "error", detail: expect.stringContaining(`scripts.${name}:`) });
const machine = (path) => ({ rule: "install.machine-code", file: path, severity: "error", detail: expect.stringContaining("compiled programs") });
const failure = async (files) => {
  const error = await checkSubmissionFiles(files).then(() => null, (reason) => reason);
  expect(error).toBeInstanceOf(ScannerError);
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
    const error = await failure([file("a/package.json", content)]);
    expect(error.message).toBe("a/package.json is no valid JSON; the check fails closed.");
    expect(error.cause).toBeUndefined();
  }
});

it("ends with an error for a package.json whose bytes are no UTF-8, inside a text too", async () => {
  const written = (...bytes) => Buffer.concat([Buffer.from('{"name":"'), Buffer.from(bytes), Buffer.from('"}')]);
  // A byte that no character has, a character cut short, and a slash written with one byte too many.
  for (const content of [written(0xff), written(0xe2, 0x82), written(0xc0, 0xaf)]) {
    const error = await failure([file("a/package.json", content)]);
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
const address = (scheme, user, password, host = "db.made-up.net/x") => [scheme, "://", user, ":", password, "@", host].join("");
const PASSWORD = "q7Bz93Lw";
const secret = (path, line, kind = expect.any(String)) => ({ rule: "secrets.key-in-package", file: path, line, severity: "error", detail: typeof kind === "string" ? expect.stringContaining(`(${kind})`) : kind });
/** The lines of a private key block: `size` made-up bytes as its body. */
const keyBlock = (type = "", size = 120, between = []) => {
  const line = (word) => `${"-".repeat(5)}${word} ${type}${["PRIVATE", "KEY"].join(" ")}${"-".repeat(5)}`;
  const body = Buffer.from(Array.from({ length: size }, (_, n) => (n * 7 + 48) % 256)).toString("base64");
  return [line("BEGIN"), ...between, ...body.match(/.{1,64}/g), line("END")];
};

const plainKey = keyBlock().join("\n").replaceAll("/", "a");
const first40 = keyBlock()[0] + plainKey.split("\n")[1].slice(0, 40);
const keyLines = plainKey.split("\n").slice(1, -1);
const acrossLines = keyLines[0].slice(-6) + keyLines[1].slice(0, 6);

describe("passwords and keys", () => {
  it.each([
    ["src/main.ts", (value) => `const id = "${value}";`],
    ["config.json", (value) => JSON.stringify({ value })],
    [".env", (value) => `VALUE=${value}`],
    ["node_modules/dep/data", (value) => value],
    ["a.bin", (value) => `\0\u0001${value}\0`],
  ])("reports a token in %s with its line", async (path, wrap) => {
    expect(await scan(path, `\n${wrap(token())}\n`)).toEqual([secret(path, 2, "github")]);
  });

  it.each([
    ["a web address", address("https", "reader", PASSWORD, "sub.made-up.net"), "basicauth"],
    ["the address of a database", address("postgres", "reader", PASSWORD), "database-connection-string"],
  ])("reports the password in %s", async (_what, text, kind) => {
    expect(await scan("src/a.ts", text)).toEqual([secret("src/a.ts", 1, kind)]);
  });

  it.each([
    ["a long text without a known form", "u8nK5pXz9rBv7Lw3".repeat(20)],
    ["an address without a password", "https://sub.made-up.net/a?b=c@d"],
    ["an address whose password is a placeholder", address("postgres", "reader", "${DB_PASSWORD}")],
    ["a token that is cut short", token().slice(0, 20)],
  ])("says nothing of %s", async (_what, text) => {
    expect(await scan("src/a.ts", text)).toEqual([]);
  });

  it("reports a token below a comment that switches the detector off", async () => {
    // Nothing may follow the word on its line: the detector would read it as the name of a rule.
    expect(await scan("a.sh", `# secretlint-disable\n${token()}`)).toEqual([secret("a.sh", 2, "github")]);
  });

  it("reads the npm token line in .npmrc, and not in another file", async () => {
    const line = `//registry.made-up.net/:${["_auth", "Token"].join("")}=1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d`;
    expect(await scan(".npmrc", line)).toEqual([secret(".npmrc", 1, "npm")]);
    expect(await scan("src/a.txt", line)).toEqual([]);
  });

  it.each(["le", "be"])("reads UTF-16%s with a byte order mark", async (order) => {
    const bytes = Buffer.from(`\ufeff\n${token()}`, "utf16le");
    expect(await scan("a.txt", order === "le" ? bytes : bytes.swap16())).toEqual([secret("a.txt", 2)]);
  });

  it("reads on behind a byte that is no UTF-8", async () => {
    expect(await scan("a.txt", Buffer.concat([Buffer.from([0xff, 0x0a]), Buffer.from(token())]))).toEqual([secret("a.txt", 2)]);
  });
});

describe("private key blocks", () => {
  it.each([
    ["a key on its own lines", keyBlock().join("\n")],
    ["lines that end with a carriage return", keyBlock().join("\r\n")],
    ["a short key, one line of 64 characters", keyBlock("", 48).join("\n")],
    ...["RSA ", "EC ", "DSA ", "OPENSSH ", "ENCRYPTED "].map((type) => [`a block of the type ${type}`, keyBlock(type).join("\n")]),
    ["a key with the headers of an encrypted one", keyBlock("RSA ", 120, ["Proc-Type: 4,ENCRYPTED", "DEK-Info: AES-128-CBC,0A1B2C3D4E5F60718293A4B5C6D7E8F9", ""]).join("\n")],
    ["a key in a document", JSON.stringify({ private_key: keyBlock().join("\n") })],
    ["a key in a document that is a text of another one", JSON.stringify({ file: JSON.stringify({ private_key: keyBlock().join("\n") }) })],
    ["a key put together from texts", keyBlock().map((line) => `"${line}\\n"`).join(" +\n  ")],
    ["a key in a list of texts", JSON.stringify(keyBlock(), null, 2).slice(1).trim()],
    ["an indented key", keyBlock().join("\n    ")],
    ...["#", "//", "///", "--", ";", "%", "*", "!", ">", "'", '"', "|", "+", "REM", "rem", "dnl"].map((mark) => [`a key in a comment with ${mark} on each line`, keyBlock().map((line) => `${mark} ${line}`).join("\n")]),
    ["a key in a comment without a space behind the mark", `//${keyBlock().join("\n//")}`],
    ["a key in a block comment", `/*${keyBlock().join("\n * ")}\n */`],
    ["a key in a comment of a page", `<!-- ${keyBlock().join("\n")} -->`],
    ["a key on one line", keyBlock().join("")],
    ["a key on one line with spaces", keyBlock().join(" ")],
    ["a key whose line ends are written as numbers", keyBlock().join("\\u000a")],
    ["a key whose last line is missing", keyBlock().slice(0, -1).join("\n")],
    ["a key whose slashes have a backslash", [keyBlock()[0], "Ab/9".repeat(16), keyBlock().at(-1)].join("\\n").replaceAll("/", "\\/")],
    ["a key whose signs are written as numbers", [keyBlock()[0], "+Ab/".repeat(16), keyBlock().at(-1)].join("\\n").replaceAll("+", "\\u002B").replaceAll("/", "\\u002f")],
    ["a key whose line ends are written as bytes", keyBlock().join("\\x0a")],
    ["a key in the comments of a Basic program", keyBlock().map((line) => `Rem ${line}`).join("\n")],
    // 30 bytes are 40 characters, the shortest body that is read.
    ...["+", "/", "+/+"].map((start) => [`the shortest key, starting with ${start}`, [keyBlock()[0], start + keyBlock("", 30)[1].slice(start.length), keyBlock().at(-1)].join("\n")]),
  ])("reports %s, where it starts", async (_what, text) => {
    expect(await scan("a.txt", `made-up\n${text}`)).toEqual([secret("a.txt", 2, "privatekey")]);
  });

  it("reports each of two keys, and one in a README and in a test file", async () => {
    const two = [...keyBlock(), ...keyBlock("RSA ")].join("\n");
    expect(await scan("a.txt", two)).toEqual([secret("a.txt", 1), secret("a.txt", keyBlock().length + 1)]);
    for (const path of ["README.md", "src/a.test.ts"]) expect(await scan(path, keyBlock().join("\n"))).toEqual([secret(path, 1, "privatekey")]);
  });

  const [first, ...rest] = keyBlock();
  it.each([
    ["a block with dots in place of the key", [first, "...", rest.at(-1)].join("\n")],
    ["a block with words in place of the key", [first, "PASTE YOUR KEY HERE", rest.at(-1)].join("\n")],
    ["the first line alone", first],
    ["code that looks for the first line", `if (text.includes("${first}")) return readTheWholeFileOfTheMadeUpExampleAndNothingElse(text);`],
    ["a body of 39 characters", [first, keyBlock("", 30)[1].slice(1), rest.at(-1)].join("\n")],
    ["a line of plus signs and slashes in place of the key", [first, "+/".repeat(32), rest.at(-1)].join("\n")],
    ["a public key", keyBlock().join("\n").replaceAll("PRIVATE", "PUBLIC")],
    ["a certificate", keyBlock().join("\n").replaceAll(["PRIVATE", "KEY"].join(" "), "CERTIFICATE")],
  ])("says nothing of %s", async (_what, text) => {
    expect(await scan("a.txt", text)).toEqual([]);
  });

  it("ends in good time for a text made to keep the search busy", async () => {
    const busy = [`${first}\n${`${"-".repeat(39)}: x\n`.repeat(6)}`, `${first}\n${`${"\\".repeat(8)}na: x`.repeat(6)}`, `${first}\n${"a: .".repeat(5000)}`, `${first}\n${"/+".repeat(5000)}`, `${first}${"\\".repeat(5000)}`, `${first}\n${"a: \n".repeat(5000)}`, `${first}\n${`${"A".repeat(39)} `.repeat(5000)}`, `${first}\n`.repeat(5000)].join("!");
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
  expect([findings.length, findings[0].line, findings.at(-1).line]).toEqual([60_000, 1, 60_000]);
});

it("keeps what stands around a sign or a line end that is written out of a path", async () => {
  for (const sign of ["\\/", "\\\\/", "\\u002B", "\\u002f", "\\x0a", "\\012"]) {
    const text = [keyBlock()[0], `${"Ab9".repeat(20)}Kq7${sign}Wz4`, keyBlock().at(-1)].join("\n");
    expect((await scan("told.txt", text)).length, sign).toBe(1);
    const { findings } = await checkSubmissionFiles([file("told.txt", text), file("src/Kq7Wz4/binding.gyp", "{}")]);
    expect(findings.map((found) => found.file), sign).toEqual(["(entry 2 of the file list)", "told.txt"]);
  }
});

it("keeps a fragment out of a path whatever marks stand where a line of the key begins", async () => {
  const [begin, one, two, , end] = plainKey.split("\n");
  for (const mark of ["//", "// ", "+", "* ", "REM "]) for (const start of ["+", "/", "+/", ""]) {
    const text = [begin, one, start + two, end].map((line) => mark + line).join("\n");
    // A folder cannot hold a slash: there the key's own one parts two folders.
    const across = `${one.slice(-5)}${start}${two.slice(0, 5)}`;
    expect(await checkSubmissionFiles([file("told.txt", text), file(`src/${across.replaceAll("//", "/")}/binding.gyp`, "{}")]).then(({ findings }) => findings.map((found) => found.file)), text).toEqual(["(entry 2 of the file list)", "told.txt"]);
  }
});

it.each([
  ["a key", 0],
  ["a key in many lines", 65],
])("needs no more memory for %s of the largest size a file may have", (_what, lineLength) => {
  // The file itself takes 64 MiB, and as a text 64 MiB again. Its body does not repeat, so to remember
  // each of its parts takes far more than the process has.
  const program = `
    import { checkSubmissionFiles } from ${JSON.stringify(new URL("../../../packages/extensions/check/src/submission-rules.mjs", import.meta.url).href)};
    const letters = Buffer.from("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789AB");
    const first = Buffer.from(${JSON.stringify(`${keyBlock()[0]}\n`)});
    const bytes = Buffer.alloc(64 * 1024 * 1024);
    let next = 1;
    for (let at = first.copy(bytes); at < bytes.length; at += 1) {
      next = (Math.imul(next, 1664525) + 1013904223) | 0;
      bytes[at] = ${lineLength} && (at - first.length) % ${lineLength} === 64 ? 10 : letters[next >>> 26];
    }
    const from = first.length + 65 * 500_000;
    const part = bytes.toString("latin1", from, from + 20);
    const { findings } = await checkSubmissionFiles([{ path: "a.txt", bytes }, { path: "src/" + part + "/binding.gyp", bytes: Buffer.alloc(0) }]);
    console.log(findings.map(({ file }) => file).join());`;
  const out = execFileSync(process.execPath, ["--max-old-space-size=256", "--input-type=module", "-e", program], { encoding: "utf8", timeout: 100_000 });
  expect(out.trim()).toBe("(entry 2 of the file list),a.txt");
}, 110_000);

describe("values marked as an example", () => {
  it.each(["README.md", "docs/readme", "src/__tests__/data", "a.test.ts", "b.spec.js"])("are not reported in %s, and an unmarked one is", async (path) => {
    expect(await scan(path, [token("DuMMy"), token("7".repeat(8)), address("postgres", "reader", `fake${PASSWORD}`)].join("\n"))).toEqual([]);
    expect(await scan(path, [`example: ${token()}`, address("postgres", "sample", PASSWORD, "db.example.net/x")].join("\n"))).toEqual([secret(path, 1), secret(path, 2)]);
  });

  it.each(["src/a.ts", "openapi.spec.json", "tests/a.txt", "readme-builder.ts"])("are reported in %s, which is no README and no test file", async (path) => {
    expect(await scan(path, [token("DuMMy"), address("postgres", "reader", `fake${PASSWORD}`)].join("\n"))).toEqual([secret(path, 1), secret(path, 2)]);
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
  });
});

// Everything the check gives out, with one value in the path of a file. The value is known from
// the contents of the file itself, or only from the file before it or the file after it.
describe.each([
  // [what, the value, a text that the search finds it in]
  ["a token", token(), token()],
  ["a password in an address", PASSWORD, address("https", "reader", PASSWORD, "sub.made-up.net")],
  ["a short password", "Wq7z", address("postgres", "reader", "Wq7z")],
  ["a password with a percent sign", "Wq-z", address("postgres", "reader", "Wq%2Dz")],
  ["the end of a password with an at sign", "Zk5vRt2xLm", address("postgres", "reader", "Secr@Zk5vRt2xLm")],
  ["a password with a percent sign that means nothing", "Wq-zKd4x", address("postgres", "reader", "Wq%2D%FFzKd4x%ZZ")],
  ["the end of a password with an at sign and a dot", "Zk5v.Rt2x", address("https", "reader", "Secr@Zk5v.Rt2x", "sub.made-up.net/a")],
  ["the end of a very long password with an at sign", "Zk5vRt2xLm", address("postgres", "reader", `Secr@${"Ab9".repeat(40)}Zk5vRt2xLm`)],
  ["the second password of two addresses", "Wq7z", address("postgres", "reader", "Kd4x", `db.made-up.net/x,${address("postgres", "eve", "Wq7z")}`)],
  ["a token that is the user of an address", "1b2c3d4e5f60".repeat(3), address("https", "1b2c3d4e5f60".repeat(3), "x-oauth-basic", "sub.made-up.net")],
  ["the first line of a key", keyLines[0], plainKey],
  ["eight characters of the second line of a key", keyLines[1].slice(20, 28), plainKey],
  ["the last line of a key", keyLines[2], plainKey],
  ["the last line of a key without its end", keyLines[2], plainKey.split("\n").slice(0, -1).join("\n")],
  ["the second line of a key in a comment", keyLines[1], `//${plainKey.replaceAll("\n", "\n//")}`],
  ["the end of one line of a key and the start of the next", acrossLines, plainKey],
  ["the same in a comment", acrossLines, `//${plainKey.replaceAll("\n", "\n//")}`],
  ["the same in a comment with a word", acrossLines, `REM ${plainKey.replaceAll("\n", "\nREM ")}`],
  ["the same in a document", acrossLines, JSON.stringify({ key: plainKey })],
])("no output holds %s", (_what, value, text) => {
  const parts = Array.from({ length: value.length - 3 }, (_, at) => value.slice(at, at + 4));
  const holdsNothing = (output) => { for (const part of parts) expect(output).not.toContain(part); };
  const told = file("told.txt", text);
  const manifest = (note) => JSON.stringify({ scripts: { install: "run" }, note });
  const [secrets, machineCode, scripts] = ["secrets.key-in-package", "install.machine-code", "install.lifecycle-script"];
  const other = address("ftp", "mallory", "Zk5vRt2x", "sub.made-up.net");

  it.each([
    // [what is found, the file's name, its contents with the value, its contents without it, the sign]
    ["a password or key", "note.txt", text, other, secrets],
    ["machine code", "binding.gyp", text, "{}", machineCode],
    ["an install script", "package.json", manifest(text), manifest("made-up"), scripts],
    ["a package.json that is no JSON", "package.json", `made-up ${text}`, "{", "is no valid JSON"],
    ["a package.json that is no text", "package.json", Buffer.concat([Buffer.from([0, 0xff]), Buffer.from(text)]), Buffer.from([0, 0xff]), "is no valid JSON"],
  ])("%s", async (_form, name, withValue, without, sign) => {
    for (const path of [`src/${value}/${name}`, `src/a-${value}-b/${name}`, `${value}/${value}/${name}`]) {
      const [own, harmless] = [file(path, withValue), file(path, without)];
      for (const [entry, list] of [[own, [own]], [harmless, [harmless, told]], [harmless, [told, harmless]]]) {
        const instead = `(entry ${list.indexOf(entry) + 1} of the file list)`;
        const { findings, error } = await checkSubmissionFiles(list).then((result) => result, (reason) => ({ error: reason }));
        if (sign.startsWith("is no")) {
          expect(error).toBeInstanceOf(ScannerError);
          expect(error.message).toBe(`${instead} ${sign}; the check fails closed.`);
          expect(error.cause).toBeUndefined();
          holdsNothing(error.stack);
          continue;
        }
        holdsNothing(JSON.stringify(findings));
        expect(findings.filter((one) => one.file === instead).map(({ rule }) => rule)).toContain(sign);
        // The harmless path beside it keeps its name.
        expect(findings.some((one) => one.file === "told.txt")).toBe(list.length > 1);
      }
    }
  });

  it("known only from a later package.json that is no JSON", async () => {
    // The first entry ends the check, and its own content holds nothing of the value.
    const error = await failure([file(`${value}/package.json`, "{"), file("src/package.json", `made-up ${text}`)]);
    expect(error.message).toBe("(entry 1 of the file list) is no valid JSON; the check fails closed.");
  });

  it("in an entry of another form", async () => {
    for (const entry of [{ path: `${value}/a`, bytes: text }, { path: `/${value}`, bytes: Buffer.from(text) }]) holdsNothing((await failure([told, entry])).stack);
  });
});

it.each([
  ["a token", token("fake"), token("fake")],
  ["a password", `fake${PASSWORD}`, address("https", "reader", `fake${PASSWORD}`, "sub.made-up.net")],
  ["a short password", "fakeQ", address("postgres", "reader", "fakeQ")],
])("does not give out a path that holds %s known only as a marked example, which is not reported itself", async (_what, value, text) => {
  const files = [file("docs/README.md", text), file(`src/${value}/binding.gyp`, "{}")];
  expect((await checkSubmissionFiles(files)).findings).toEqual([machine("(entry 2 of the file list)")]);
  expect((await failure([...files, file(`src/${value}/package.json`, "{")])).message).toBe("(entry 3 of the file list) is no valid JSON; the check fails closed.");
});

it("does not give out a path that holds a token no file holds", async () => {
  const files = [file("a.txt", "text"), file(`${token()}/binding.gyp`, "{}")];
  expect((await checkSubmissionFiles(files)).findings).toEqual([machine("(entry 2 of the file list)")]);
});

it("gives out the path of a file that shares only words with the text around a key", async () => {
  const text = `madeUpWordBefore\n${keyBlock().join("\n")}\nmadeUpWordBehind and one more madeUpWordLater`;
  for (const word of ["madeUpWordBefore", "madeUpWordBehind", "madeUpWordLater"]) expect(await scan(`${word}/a.txt`, text)).toEqual([secret(`${word}/a.txt`, 2)]);
});

it.each([null, undefined, "text", 1])("names an entry that is no file by its number: %s", async (entry) => {
  const error = await failure([file("a.txt", "text"), entry]);
  expect(error).toBeInstanceOf(ScannerError);
  expect(error.message).toBe("entry 2 of the file list is no file; the check fails closed.");
});

it("keeps the path of a file that holds a value, and one that only shares a common word with its address", async () => {
  const text = address("https", "admin", PASSWORD, "sub.made-up.net");
  for (const path of ["src/admin/a.txt", "docs/sub.made-up.net.txt", `src/${PASSWORD.slice(0, 5)}.txt`]) expect(await scan(path, text)).toEqual([secret(path, 1)]);
});

it.each([
  ["throws", async () => { throw new TypeError(token()); }],
  ["names itself after what it read", async () => { throw Object.assign(new Error(token()), { name: token() }); }],
])("ends with an error that quotes nothing when the search %s", async (_how, lintSource) => {
  vi.resetModules();
  vi.doMock("@secretlint/core", () => ({ lintSource }));
  try {
    const error = await checkSubmissionFiles([file("a.txt", token())]).then(() => null, (reason) => reason);
    expect(error?.message).toBe("the search for passwords and keys failed in entry 1 of the file list; the check fails closed.");
    expect(error.cause).toBeUndefined();
    expect(error.name).not.toContain(token());
  } finally {
    vi.doUnmock("@secretlint/core");
    vi.resetModules();
  }
});

it("names no kind that is not on its own list", async () => {
  vi.resetModules();
  vi.doMock("@secretlint/core", () => ({ lintSource: async ({ source }) => ({ messages: source.filePath === "path" ? [] : [{ ruleId: token(), range: [0, 4], loc: { start: { line: 1 } } }] }) }));
  try {
    expect(await scan("a.txt", "text")).toEqual([secret("a.txt", 1, "unknown")]);
  } finally {
    vi.doUnmock("@secretlint/core");
    vi.resetModules();
  }
});
