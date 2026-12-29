// The checks for a package that is submitted (cinatra#7703). No install or
// upload reads this module yet, and `index.mjs` does not import it.
//
// What is read, of the file list the caller gives:
// - passwords and keys: every file as text (UTF-8, or UTF-16 with a byte order
//   mark), for the forms the recommended rules of secretlint know, and for the
//   private key blocks of KEY_BLOCK. Two npm forms count only in the files they
//   belong to (.npmrc, package.json, package-lock.json). A comment in a file
//   switches nothing off. In a README or a test file a match that is marked as an
//   example is not reported; in an address the password has to carry the mark. A
//   key block is reported there too. A README is any file named readme; a test
//   file is a code file named `*.test.*` or `*.spec.*`, or one under `__tests__`;
// - install scripts: `scripts.preinstall`, `install`, `postinstall` and
//   `prepare` of every package.json, at any depth;
// - machine code: `binding.gyp` and `*.node` by their names, and a compiled
//   program by the first bytes of the file, whatever it is called.
// Not read yet: PGP key blocks, which placeholder texts in a key block are
// examples (one that reads as an encoded body is reported), a key that is encoded
// once more as a whole, a key whose headers stand on one line with its body, and
// native build files other than `binding.gyp`.
//
// NOTHING OF A FOUND VALUE LEAVES THIS MODULE. Every content and every path is
// searched first, and of every match its secret texts go into `found`, also of one
// that is not reported (`secretTexts`: of an address its passwords, long user
// names, and all from the first password to its last at sign). Only then is a
// finding written, and a path is given out by `nameOf` alone: when it holds a part
// of a match, the number of the entry stands for it.
// Only letters and digits are compared, PART of them in a row, so the marks around
// the lines of a key do not count. The parts are kept in a table of a fixed size
// (`partTable`), whatever the size of the files. Two parts can share a place in it:
// then a path is held back that holds nothing, never the other way round.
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

// The recommended rules without the filter that lets a comment switch a rule off, and without
// the two for private keys: they miss short and encrypted keys, which KEY_BLOCK reads.
const NOT_USED = new Set(["filter-comments", "privatekey", "gcp"]);
const DETECTORS = recommendedRules.map((rule) => ({ rule, name: rule.meta.id.replace(/^@secretlint\/secretlint-rule-/, "") })).filter(({ name }) => !NOT_USED.has(name));
const CONFIG = { rules: DETECTORS.map(({ rule }) => ({ id: rule.meta.id, rule })) };
const NAMES = new Map(DETECTORS.map(({ rule, name }) => [rule.meta.id, name]));

// The first line of a private key block, up to the start of its encoded body: 40 characters,
// at once, of which a plus sign or a slash can be written with a backslash, as in JSON. Between them any marks may stand that are no letter and no digit (line ends, quotes,
// the marks of a comment), a line end that is written out, and the words that begin a comment
// line. The headers of an encrypted key can stand there too.
const LINE_END = String.raw`\\(?:[nrt]|u000[adAD]|x0[adAD]|01[25])`;
const COMMENT_WORD = String.raw`(?:[Rr][Ee][Mm]|dnl)(?=[ \t])`;
const WRITTEN_SIGN = String.raw`\\{1,7}u002[bBfF]`;
const SIGN = String.raw`(?:\\{0,7}[+/]|${WRITTEN_SIGN})`;
const BETWEEN = `(?:${LINE_END}|${COMMENT_WORD}|[^A-Za-z0-9]){0,200}`;
const HEADER = String.raw`[A-Za-z][A-Za-z-]{0,39}: [^\r\n\\]{1,200}(?=[\r\n\\])`;
const KEY_BLOCK = new RegExp(`-{5}BEGIN (?:[A-Z0-9]{1,20} )?PRIVATE KEY-{5}${BETWEEN}(?:${HEADER}${BETWEEN}){0,5}(?=(?:[A-Za-z0-9]|${SIGN}){40})(?=${SIGN}{0,39}[A-Za-z0-9])`, "g");

/** What follows a match up to the last at sign of the same word: in an address the detector can take the end of a password for the host. */
const afterMatch = (text, end) => /^[^\s"'`]*@/.exec(text.slice(end, end + 1000))?.[0] ?? "";

/** What one text holds: `{ kind, line }` for each match, with its `value`, of a key block all that stands before its last line. */
async function search(path, text) {
  const source = { content: text, filePath: path, contentType: "text", ext: "" };
  const { messages } = await lintSource({ source, options: { config: CONFIG, maskSecrets: true, noPhysicFilePath: true } });
  const matches = messages.map(({ ruleId, range: [start, end], loc }) => ({ kind: NAMES.get(ruleId) ?? "unknown", value: text.slice(start, end), rest: afterMatch(text, end), line: loc.start.line }));
  // The lines are counted once, from one key to the next.
  let line = 1;
  let lineEnd = text.indexOf("\n");
  for (const match of text.matchAll(KEY_BLOCK)) {
    for (; lineEnd !== -1 && lineEnd < match.index; lineEnd = text.indexOf("\n", lineEnd + 1)) line += 1;
    const start = match.index + match[0].length;
    const end = text.indexOf("-----", start);
    matches.push({ kind: "privatekey", value: text.slice(start, end === -1 ? undefined : end), line });
  }
  return matches;
}

function decode(bytes) {
  const mark = bytes.length >= 2 ? bytes.readUInt16BE(0) : 0;
  // Not fatal: one stray byte must not leave the rest of a text unread.
  return new TextDecoder(mark === 0xfffe ? "utf-16le" : mark === 0xfeff ? "utf-16be" : "utf-8").decode(bytes);
}

/** The logins in a match that is an address: user and password, as they are written. */
const loginsOf = (value) => [...value.matchAll(/(?::\/\/|,)([^:/\s,]*):([^@/\s]*)@/g)].map(([, user, password]) => ({ user, password }));

/** Whether a match is marked as an example. In an address only the password can carry the mark. */
function isExample({ kind, value }) {
  if (kind === "privatekey") return false;
  const logins = loginsOf(value);
  return (logins.length ? logins.map(({ password }) => password) : [value]).every((text) => /example|dummy|fake|sample|placeholder|xxxx/i.test(text) || /(.)\1{7}/u.test(text));
}
const canHoldExamples = (path) => /^readme(?:\.|$)/i.test(posix.basename(path)) || (isTestFile(path) && CODE_FILE_RE.test(path)) || /(^|\/)__tests__(\/|$)/.test(path);

const PART = 6;
const PLACES = 2 ** 27;
// A run of letters and digits (group 1), or a line end or a sign that is written out, or a comment word: those are no part of a value.
const RUNS = new RegExp(`${WRITTEN_SIGN}|\\\\{0,7}${LINE_END}(?:${COMMENT_WORD})?|\\b${COMMENT_WORD}|([\\p{L}\\p{N}]{1,1000})`, "gu");

/** The place in the table of each part of a text, one after the other. */
function* placesOf(text) {
  let run = "";
  for (const [, more] of text.matchAll(RUNS)) {
    if (more === undefined) continue;
    run = run.slice(1 - PART) + more;
    for (let at = 0; at + PART <= run.length; at += 1) {
      let place = 0;
      for (let next = at; next < at + PART; next += 1) place = Math.imul(place ^ run.charCodeAt(next), 0x01000193) ^ (place >>> 15);
      yield (place >>> 0) % PLACES;
    }
  }
}

/** Remembers the parts of the texts it gets, and tells whether a path holds one. A text without a part is compared as a whole. */
function partTable() {
  const table = new Uint8Array(PLACES / 8);
  const short = new Set();
  return {
    add(text) {
      let whole = true;
      for (const place of placesOf(text)) {
        table[place >> 3] |= 1 << (place & 7);
        whole = false;
      }
      if (whole && text !== "") short.add(text);
    },
    isIn(path) {
      for (const text of short) if (path.includes(text)) return true;
      for (const place of placesOf(path)) if (table[place >> 3] & (1 << (place & 7))) return true;
      return false;
    },
  };
}

/** A text with its percent signs read, each as one byte. */
const percentRead = (text) => text.replace(/(?:%[0-9a-fA-F]{2})+/g, (written) => Buffer.from(written.replaceAll("%", ""), "hex").toString());

/** The texts of a match that no path may hold: the whole match, or of an address each password, also with its percent signs read, and a long user name.
 * A password can hold an at sign, so all from the first password to the last at sign counts too. */
function secretTexts({ kind, value, rest }) {
  if (kind === "privatekey") return [value];
  const logins = loginsOf(value);
  if (logins.length === 0) return [value];
  const [{ user, password }] = logins;
  const word = value + rest;
  const all = word.slice(word.indexOf(`${user}:${password}@`) + user.length + 1, word.lastIndexOf("@"));
  return [all, ...logins.map((login) => login.password)].flatMap((text) => [text, percentRead(text)]).concat(logins.map((login) => login.user).filter((name) => name.length >= 8));
}

function installScripts(path, bytes) {
  let scripts;
  try {
    scripts = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))?.scripts;
  } catch {
    // Bytes that are no UTF-8 end here too. The reason can quote the text, so it is left out.
    throw new ScannerError(`${path} is no valid JSON; the check fails closed.`);
  }
  return INSTALL_SCRIPTS.filter((name) => typeof scripts?.[name] === "string" && scripts[name].trim() !== "");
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

  // First everything is read, and the secret texts of every match are remembered.
  const entries = [];
  const found = partTable();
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
    let inPath;
    try {
      matches = await search(path, decode(bytes));
      inPath = await search("path", path);
    } catch {
      // The reason can quote the text, so it is left out.
      throw new ScannerError(`the search for passwords and keys failed in ${entry}; the check fails closed.`);
    }
    for (const text of [...matches, ...inPath].flatMap(secretTexts)) found.add(text);
    // The values themselves are not kept.
    entries.push({ path, bytes, entry, matches: matches.map((match) => ({ kind: match.kind, line: match.line, example: isExample(match) })) });
  }
  const nameOf = ({ path, entry }) => (found.isIn(path) ? `(${entry})` : path);

  const findings = [];
  for (const file of entries) {
    const { path, bytes, matches } = file;
    const say = (rule, detail, line) => findings.push({ rule, file: nameOf(file), ...(line === undefined ? {} : { line }), severity, detail });
    for (const match of matches) {
      if (match.example && canHoldExamples(path)) continue;
      say(SUBMISSION_RULES.secret, `Remove the password or key from the package (${match.kind}) and make it invalid where it was issued.`, match.line);
    }
    const name = posix.basename(path);
    if (name === "binding.gyp" || name.endsWith(".node") || isProgram(bytes)) {
      say(SUBMISSION_RULES.machineCode, "Remove native build files and compiled programs from the package.");
    }
    if (name !== "package.json") continue;
    for (const script of installScripts(nameOf(file), bytes)) {
      say(SUBMISSION_RULES.installScript, `Remove scripts.${script}: a package runs nothing when it is installed.`);
    }
  }
  findings.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : (a.line ?? 0) - (b.line ?? 0)));
  return { findings };
}
