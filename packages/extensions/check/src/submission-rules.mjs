// The checks for a package that is submitted (cinatra#7703). No install or
// upload reads this module yet, and `index.mjs` does not import it.
//
// What is read, of the file list the caller gives:
// - tokens with a known form: every file as text (UTF-8, or UTF-16 with a byte order
//   mark), for the forms the recommended rules of secretlint know, on the conditions of
//   each rule. Two npm forms count only in files whose name ends in .npmrc, package.json
//   or package-lock.json; the line `_authToken=` is reported with whatever stands behind
//   it but a `$`, so also with a quoted variable, a word in place of the token, or nothing
//   when another line follows. A comment in a file switches nothing off. In a README or a
//   test file a token that is marked as an example is not reported. A README is any file
//   named readme; a test file is a code file named `*.test.*` or `*.spec.*`, or any file
//   under `__tests__`;
// - private key blocks, in every file, also a README or a test file: the first line
//   `BEGIN ... PRIVATE KEY` directly between exactly five hyphens on each side, with
//   capitals and digits before PRIVATE, and a body behind it. Behind the first line a
//   character can be written with one or more backslashes:
//   `\n`, `\r`, `\t`, `\/`, `\+`, a number as in `\u000a` and `\x0a`, or `\011`, `\012`
//   and `\015`. It is read as the character it stands for. Then the lines are read one by
//   one, the rest of the first line included. The signs at the start of a line do not
//   count: all that is no letter from A to Z and no digit, a comment word (REM or dnl),
//   and one or two letters before a quote, as in `b"`. A line of signs alone is passed
//   over, and so is a header, `Name: value`, both only when no body begins among the
//   signs. The body is 40 characters of encoded text with a letter or a digit in it, one
//   or two `=` at their end included. It begins where the text of the line begins or among
//   the signs before it, as a slash, a plus sign and a comment word can be a part of it:
//   a comment line of slashes and a word that is long enough is reported as well. Any
//   other text ends the reading, and so does the first line of the next block;
// - install scripts: `scripts.preinstall`, `install`, `postinstall` and
//   `prepare` of every package.json, at any depth;
// - machine code: `binding.gyp` and `*.node` by their names, and a compiled
//   program by the first bytes of the file, whatever it is called.
// Nothing beyond these forms is found. Known and not read: a password in an address
// (`scheme://user:password@host`), a first line with more hyphens directly before or
// behind it, as when two blocks stand on one line with nothing between them, in a comment
// whose mark is hyphens without a blank, or in the removed line of a patch, a key block with characters
// that are written in another way (`&#10;`, `%0D%0A`, `<br>`, or a backslash that is
// itself written as a number), one whose lines each stand in a command or a statement of
// their own, one with other text before its body (the name of a line end as in PHP_EOL
// too), one whose headers stand on one line with its body, a header that goes on in the
// next line, SSH2 key blocks with four hyphens, PGP key blocks, the binary key files of a cloud service (.p12), a key
// that is encoded once more as a whole, and native build files other than `binding.gyp`.
// A placeholder, a path or a number that reads as an encoded body is reported.
//
// NO TEXT OF A FILE LEAVES THIS MODULE. A finding holds the rule, the path, the line
// and a fixed sentence. The path comes from the list; when the search finds a token
// or key in the path itself, the number of the entry stands for it. A path is not
// compared with the contents of the files.
// An error about the list names an entry by its number.
//
// The list is an array of `{ path, bytes }`: `path` is a plain path below the
// package folder (`isPlainPath`) and `bytes` a Uint8Array, as the tarball reader
// of this package gives them, or a Buffer. Nothing is unpacked or run. A list or
// an entry in another form, a failed search and a package.json that is no JSON end
// the check with an error, never with a pass; the error quotes nothing of a file's
// content. The detector compares every match in a file with every other, so a file
// with very many of them takes long: the caller sets the time limit.

import { posix } from "node:path";
import { isUint8Array } from "node:util/types";
import { lintSource } from "@secretlint/core";
import { recommendedRules } from "@secretlint/core/builtin";
import { CODE_FILE_RE, isTestFile, ScannerError, SUBMISSION_RULES } from "./conformance-rules.mjs";
import { isPlainPath } from "./list-limits.mjs";

const INSTALL_SCRIPTS = ["preinstall", "install", "postinstall", "prepare"];

// The first four bytes of WebAssembly, ELF, Mach-O and Java class files.
const SIGNATURES = new Set([0x0061736d, 0x7f454c46, 0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0xcafebabf]);

function isProgram(bytes) {
  if (bytes.length >= 4 && SIGNATURES.has(bytes.readUInt32BE(0))) return true;
  // A Windows program: "MZ", and at the place that byte 0x3c names, "PE\0\0".
  if (bytes.length < 64 || bytes.readUInt16BE(0) !== 0x4d5a) return false;
  const offset = bytes.readUInt32LE(0x3c);
  return offset <= bytes.length - 4 && bytes.readUInt32BE(offset) === 0x50450000;
}

// The recommended rules without the filter that lets a comment switch a rule off, without the two
// for private keys (they miss short and encrypted keys, which `search` reads itself) and without
// the two for passwords in addresses.
const NOT_USED = new Set(["filter-comments", "privatekey", "gcp", "basicauth", "database-connection-string"]);
const DETECTORS = recommendedRules.filter((rule) => !NOT_USED.has(rule.meta.id.replace(/^@secretlint\/secretlint-rule-/, "")));
const CONFIG = { rules: DETECTORS.map((rule) => ({ id: rule.meta.id, rule })) };

const KEY_FIRST_LINE = /(?<!-)-{5}BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-{5}/g;
/** A character that is written with backslashes. More than one stands before it in a text of another text. */
const WRITTEN = /(?<!\\)\\+(?:([nrt/+])|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|(01[125]))/g;
const NAMED = { n: "\n", r: "\r", t: "\t" };
const plain = (text) => text.replace(WRITTEN, (_written, name, four, two, octal) =>
  name ? NAMED[name] ?? name : String.fromCharCode(octal ? parseInt(octal, 8) : parseInt(four ?? two, 16)));

const LINE_END = /\r\n|[\r\n\u2028\u2029]/;
/** The signs at the start of a line that are no part of its text. */
const OWN_SIGNS = /^(?:(?:rem|dnl)(?=\s|$)|[a-z]{1,2}(?=\\*["'`])|[^a-z0-9]+)+/i;
/** 40 characters of encoded text with a letter or a digit in it, one or two `=` at their end included. */
const BODY = /(?=[+/]{0,39}[a-z0-9])[a-z0-9+/]{38}(?:==|[a-z0-9+/][a-z0-9+/=])/i;

/** Whether the body of a key stands behind a first line, as stated above. */
function hasKeyBody(behind) {
  const read = plain(behind);
  // A sixth hyphen: what stands before it is no first line.
  if (read.startsWith("-")) return false;
  for (const line of read.split(LINE_END)) {
    const start = OWN_SIGNS.exec(line)?.[0].length ?? 0;
    const text = line.slice(start);
    // A slash, a plus sign and a comment word can be the start of a body as well, so a body may begin among the signs.
    const body = line.search(BODY);
    if (body !== -1 && body < start) return true;
    if (/^[a-z][a-z0-9-]*:/i.test(text)) continue;
    if (body === start) return true;
    if (text !== "") return false;
  }
  return false;
}

/** What one text holds: `{ line, example }` for each match. No text of a match is given out. */
async function search(path, text) {
  const source = { content: text, filePath: path, contentType: "text", ext: "" };
  const { messages } = await lintSource({ source, options: { config: CONFIG, maskSecrets: true, noPhysicFilePath: true } });
  const matches = messages.map(({ range: [start, end], loc }) => ({ line: loc.start.line, example: isExample(text.slice(start, end)) }));
  // The lines are counted once, from one key to the next, with the line ends the detector counts.
  let line = 1;
  const lineEnds = text.matchAll(/\r\n|[\r\n\u2028\u2029]/g);
  let lineEnd = lineEnds.next();
  const firstLines = [...text.matchAll(KEY_FIRST_LINE)];
  for (const [at, { 0: firstLine, index }] of firstLines.entries()) {
    // Only up to the next first line, so that no part of a text is read twice.
    if (!hasKeyBody(text.slice(index + firstLine.length, firstLines[at + 1]?.index))) continue;
    for (; !lineEnd.done && lineEnd.value.index < index; lineEnd = lineEnds.next()) line += 1;
    matches.push({ line, example: false });
  }
  return matches;
}

function decode(bytes) {
  const mark = bytes.length >= 2 ? bytes.readUInt16BE(0) : 0;
  // Not fatal: one stray byte must not leave the rest of a text unread.
  const text = new TextDecoder(mark === 0xfffe ? "utf-16le" : mark === 0xfeff ? "utf-16be" : "utf-8").decode(bytes);
  // The decoder drops one byte order mark. The detector would drop a second one and count from behind it.
  return text.replace(/^\ufeff+/, "");
}

/** Whether a token is marked as an example. */
const isExample = (value) => /example|dummy|fake|sample|placeholder|xxxx/i.test(value) || /(.)\1{7}/u.test(value);
const canHoldExamples = (path) => /^readme(?:\.|$)/i.test(posix.basename(path)) || (isTestFile(path) && CODE_FILE_RE.test(path)) || /(^|\/)__tests__\//.test(path);

function installScripts(name, bytes) {
  let scripts;
  try {
    scripts = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))?.scripts;
  } catch {
    // Bytes that are no UTF-8 end here too. The reason can quote the text, so it is left out.
    throw new ScannerError(`${name} is no valid JSON; the check fails closed.`);
  }
  return INSTALL_SCRIPTS.filter((script) => typeof scripts?.[script] === "string" && scripts[script].trim() !== "");
}

/**
 * The findings for a submitted package, in the order of its paths. On the road
 * `submission` each is an error; on the road `install`, which refuses nothing new,
 * each is a warning.
 */
export async function checkSubmissionFiles(files, { road = "submission" } = {}) {
  if (road !== "submission" && road !== "install") throw new ScannerError("the road is neither submission nor install; the check fails closed.");
  const severity = road === "submission" ? "error" : "warning";
  if (!Array.isArray(files)) throw new ScannerError("the file list is no list; the check fails closed.");

  const found = [];
  for (const [index, listed] of files.entries()) {
    const entry = `entry ${index + 1} of the file list`;
    if (typeof listed !== "object" || listed === null) throw new ScannerError(`${entry} is no file; the check fails closed.`);
    const { path, bytes: given } = listed;
    if (typeof path !== "string") throw new ScannerError(`the path of ${entry} is no text; the check fails closed.`);
    if (!isPlainPath(path)) throw new ScannerError(`the path of ${entry} is no plain path below the package folder; the check fails closed.`);
    if (!isUint8Array(given)) throw new ScannerError(`the content of ${entry} is no Uint8Array; the check fails closed.`);
    // Copied once, and only the copy is read from here on.
    const bytes = Buffer.from(new Uint8Array(given).buffer);
    let matches;
    let file;
    try {
      matches = await search(path, decode(bytes));
      // Under the name that the npm token line asks for. The other npm form holds `//`, as no plain path does.
      file = (await search(".npmrc", path)).length ? `(${entry})` : path;
    } catch {
      // The reason can quote the text, so it is left out.
      throw new ScannerError(`the search for tokens and keys failed in ${entry}; the check fails closed.`);
    }
    const say = (rule, detail, line) => found.push({ path, finding: { rule, file, ...(line === undefined ? {} : { line }), severity, detail } });
    for (const { line, example } of matches) {
      if (example && canHoldExamples(path)) continue;
      say(SUBMISSION_RULES.secret, "Remove the token or key from the package and make it invalid where it was issued.", line);
    }
    const name = posix.basename(path);
    if (name === "binding.gyp" || name.endsWith(".node") || isProgram(bytes)) {
      say(SUBMISSION_RULES.machineCode, "Remove native build files and compiled programs from the package.");
    }
    if (name !== "package.json") continue;
    for (const script of installScripts(file, bytes)) {
      say(SUBMISSION_RULES.installScript, `Remove scripts.${script}: a package runs nothing when it is installed.`);
    }
  }
  // By the path of the list, also where the number of the entry stands in its place.
  found.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : (a.finding.line ?? 0) - (b.finding.line ?? 0)));
  return { findings: found.map(({ finding }) => finding) };
}
