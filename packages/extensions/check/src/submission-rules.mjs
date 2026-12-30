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
// - private key blocks as they stand in a file: a line that ends with the opening words of a
//   private key in the PEM form, of any type, or of a PGP private key block; then its header
//   lines (a name, a colon and a value), its body and the line that begins with the closing
//   words of the same type. The body has 40 or more signs of encoded text in all, and nothing
//   else stands on its lines; one or two equals signs can end it, and then the check sum of a
//   PGP key. The line that ends a block can begin the next one. Blanks around a line and blank
//   lines count for nothing. A key is
//   reported in a README and a test file as well, also when it is marked as an example;
// - install scripts: `scripts.preinstall`, `install`, `postinstall` and
//   `prepare` of every package.json, at any depth;
// - machine code: `binding.gyp` and `*.node` by their names, and a compiled
//   program by the first bytes of the file, whatever it is called.
// Nothing beyond these forms is found. Known and not read: a private key in one text with
// written line ends (`\n`), in a list of texts, in a comment or in a patch, one without its
// closing line, a password in an address (`scheme://user:password@host`), and native build
// files other than `binding.gyp`.
//
// A file is read in parts, so that no list of all its lines is held. A part ends at the
// first line end behind 65,536 characters, and is read with at least 4,096 of what follows.
// Two forms go over line ends. The npm line needs only the first sign of the next line. A
// name of a cloud service and its value can have blanks between them: they can be missed
// when the two are further apart than that. No more than 1,000 tokens and keys are
// reported for all files of the list together.
//
// NO TEXT OF A FILE LEAVES THIS MODULE. A finding holds the rule, the path, the line
// and a fixed sentence. The path comes from the list; when the search finds a token
// in the path itself, the number of the entry stands for it. A path is not compared with the
// contents of the files. An error about the list names an entry by its number.
//
// The list is an array of `{ path, bytes }`: `path` is a plain path below the
// package folder (`isPlainPath`) and `bytes` a Uint8Array, as the tarball reader
// of this package gives them, or a Buffer. Nothing is unpacked or run. A list or
// an entry in another form, a failed search and a package.json that is no JSON end
// the check with an error, never with a pass; the error quotes nothing of a file's
// content. The detector compares every match in a part with every other, so a very long
// line with very many of them takes long: the caller sets the time limit.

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
// for private keys, which miss short and encrypted ones (`keyLines` finds them), and without the two
// for passwords in addresses.
const NOT_USED = new Set(["filter-comments", "privatekey", "gcp", "basicauth", "database-connection-string"]);
const DETECTORS = recommendedRules.filter((rule) => !NOT_USED.has(rule.meta.id.replace(/^@secretlint\/secretlint-rule-/, "")));
const CONFIG = { rules: DETECTORS.map((rule) => ({ id: rule.meta.id, rule })) };

const PART = 64 * 1024;
const AHEAD = 4 * 1024;
const MOST = 1000;
const LINE_END = /\r\n|[\r\n\u2028\u2029]/g;

// The type as RFC 7468 writes it: printable signs, with single blanks or hyphens between them.
const KEY_BEGINS = /-{5}BEGIN ((?:[!-,.-~]+[ -])*PRIVATE KEY(?: BLOCK)?)-{5}$/;
const KEY_HEADER = /^[a-z][a-z0-9-]*:/i;
const ENCODED = /^([a-z0-9+/]*)(=*)$/i;
const PGP_CHECK_SUM = /^=[a-z0-9+/]{4}$/i;
const SHORTEST_BODY = 40;
// What may come next in a block, by the last thing read. All else ends it. Only a PGP key has a check sum.
const NEXT = {
  "opening words": { header: "opening words", signs: "signs" },
  signs: { signs: "signs", "=": "one equals sign", "check sum": "check sum" },
  "one equals sign": { "=": "two equals signs", "check sum": "check sum" },
  "two equals signs": { "check sum": "check sum" },
  "check sum": {},
};

/** The place behind the first line end at or behind `from`, else the end of the text. */
function behindLineEnd(text, from) {
  LINE_END.lastIndex = from;
  return LINE_END.exec(text) ? LINE_END.lastIndex : text.length;
}

/** What stands on a line that is not empty, as steps of `NEXT`. */
function stepsOf(read, pgp) {
  const [, signs, equals] = ENCODED.exec(read) ?? [];
  if (signs !== undefined) return [...(signs ? ["signs"] : []), ...equals.slice(0, 3)];
  if (KEY_HEADER.test(read)) return ["header"];
  return [pgp && PGP_CHECK_SUM.test(read) ? "check sum" : "other"];
}

/** Whether a block goes on with a line. Its last thing read moves on, and the signs of its body are counted. */
function goesOn(block, read) {
  return stepsOf(read, block.pgp).every((step) => {
    if (step === "signs") block.signs += read.replaceAll("=", "").length;
    return (block.last = NEXT[block.last][step]);
  });
}

/** The lines on which the first `most` private key blocks of a text begin. */
function keyLines(text, most) {
  const lines = [];
  /** The block whose closing line has not come yet. */
  let block = null;
  for (let at = 0, line = 1; at < text.length && lines.length < most; line += 1) {
    const next = behindLineEnd(text, at);
    const read = text.slice(at, next).trim();
    at = next;
    if (read === "") continue;
    if (block && !goesOn(block, read)) {
      if (block.signs >= SHORTEST_BODY && read.startsWith(block.ends)) lines.push(block.line);
      block = null;
    }
    const begins = KEY_BEGINS.exec(read);
    if (begins) block = { line, ends: `-----END ${begins[1]}-----`, pgp: begins[1].endsWith(" BLOCK"), signs: 0, last: "opening words" };
  }
  return lines;
}

/** The lines of the first `most` tokens and keys in a text, without the tokens that `skip` leaves out. No text of a match is given out. */
async function search(path, text, most, skip = () => false) {
  const lines = [];
  let line = 1;
  let before = new Set();
  for (let start = 0, end; start < text.length && lines.length < most; start = end) {
    end = behindLineEnd(text, start + PART);
    // The detector would drop a byte order mark at the start and count from behind it.
    const part = text.slice(start, behindLineEnd(text, end + AHEAD)).replace(/^\ufeff+/, (marks) => " ".repeat(marks.length));
    const source = { content: part, filePath: path, contentType: "text", ext: "" };
    const { messages } = await lintSource({ source, options: { config: CONFIG, maskSecrets: true, noPhysicFilePath: true } });
    const seen = new Set();
    for (const { ruleId, range: [from, to], loc } of messages) {
      // The part before has read the start of this one as well. Its last match can end earlier than the same one here.
      const match = `${start + from} ${ruleId}`;
      seen.add(match);
      if (!before.has(match) && !skip(part.slice(from, to))) lines.push(line + loc.start.line - 1);
    }
    before = seen;
    for (let at = start; (at = behindLineEnd(text, at)) <= end; line += 1) if (at === text.length) break;
  }
  return [...lines, ...keyLines(text, most - lines.length)].slice(0, most);
}

function decode(bytes) {
  const mark = bytes.length >= 2 ? bytes.readUInt16BE(0) : 0;
  // Not fatal: one stray byte must not leave the rest of a text unread.
  return new TextDecoder(mark === 0xfffe ? "utf-16le" : mark === 0xfeff ? "utf-16be" : "utf-8").decode(bytes);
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
  let left = MOST;
  for (const [index, listed] of files.entries()) {
    const entry = `entry ${index + 1} of the file list`;
    if (typeof listed !== "object" || listed === null) throw new ScannerError(`${entry} is no file; the check fails closed.`);
    const { path, bytes: given } = listed;
    if (typeof path !== "string") throw new ScannerError(`the path of ${entry} is no text; the check fails closed.`);
    if (!isPlainPath(path)) throw new ScannerError(`the path of ${entry} is no plain path below the package folder; the check fails closed.`);
    if (!isUint8Array(given)) throw new ScannerError(`the content of ${entry} is no Uint8Array; the check fails closed.`);
    // Copied once, and only the copy is read from here on.
    const bytes = Buffer.from(new Uint8Array(given).buffer);
    let lines;
    let file;
    try {
      lines = await search(path, decode(bytes), left, (value) => canHoldExamples(path) && isExample(value));
      // Under the name that the npm token line asks for. The other npm form holds `//`, as no plain path does.
      file = (await search(".npmrc", path, 1)).length ? `(${entry})` : path;
    } catch {
      // The reason can quote the text, so it is left out.
      throw new ScannerError(`the search for tokens and keys failed in ${entry}; the check fails closed.`);
    }
    const finding = (rule, detail, line) => (line === undefined ? { rule, file, severity, detail } : { rule, file, line, severity, detail });
    const say = (told) => found.push({ path, finding: told });
    left -= lines.length;
    for (const line of lines) say(finding(SUBMISSION_RULES.secret, "Remove the token or key from the package and make it invalid where it was issued.", line));
    const name = posix.basename(path);
    if (name === "binding.gyp" || name.endsWith(".node") || isProgram(bytes)) {
      say(finding(SUBMISSION_RULES.machineCode, "Remove native build files and compiled programs from the package."));
    }
    if (name !== "package.json") continue;
    for (const script of installScripts(file, bytes)) {
      say(finding(SUBMISSION_RULES.installScript, `Remove scripts.${script}: a package runs nothing when it is installed.`));
    }
  }
  // By the path of the list, also where the number of the entry stands in its place.
  found.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : (a.finding.line ?? 0) - (b.finding.line ?? 0)));
  return { findings: found.map(({ finding }) => finding) };
}
