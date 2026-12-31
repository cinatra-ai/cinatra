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
// - private keys: the opening words of a private key, and in the same text behind them the
//   closing words of the same type, before another private key opens. The type is any words
//   that end in "PRIVATE KEY", or in "PRIVATE KEY BLOCK" as for PGP. Between the two stand 40
//   or more signs of the base64 alphabet, letters and digits among them. Only lines that hold
//   nothing but that alphabet and `=` count, and `=` itself does not; a line can stand in quotes
//   of its own, with one joining sign on each side of them, or behind one of the comment marks
//   `#`, `//` and `*`. A written line end (`\n` or `\r`, with one backslash or two) ends a line
//   as well, so a key in one text of a JSON file is read; blanks and written
//   tabs in front of such a line do not count. What stands beside the opening or the
//   closing words counts as a line. Every other line between the two is skipped.
//   Without its closing words a key is reported when the first line behind the opening words
//   that is neither blank nor a header (`Name: value`) holds those 40 signs by itself.
//   A key is reported in a README and a test file as well, also when it is marked as an example;
// - install scripts: `scripts.preinstall`, `install`, `postinstall` and
//   `prepare` of every package.json, at any depth;
// - machine code: `binding.gyp` and `*.node` by their names, and a compiled
//   program by the first bytes of the file, whatever it is called.
// Nothing beyond these forms is found. Known and not read: a key whose slashes or line ends
// are written in another way (`\/`, `\u000a`), a comment mark or quotes around a line inside a
// text with written line ends, a key without its closing words whose first line
// is shorter, a password in an address (`scheme://user:password@host`), and native build files
// other than `binding.gyp`.
//
// A file is read in parts, so that no list of all its lines is held. A part ends at the
// first line end behind 65,536 characters, and is read with at least 4,096 of what follows.
// Two forms go over line ends. The npm line needs only the first sign of the next line. A
// name of a cloud service and its value can have blanks between them: they can be missed
// when the two are further apart than that. No more than 1,000 tokens and keys are
// reported for all files of the list together.
//
// NO TEXT OF A FILE LEAVES THIS MODULE. A finding holds the rule, the path, the line
// and a fixed sentence. The path comes from the list; when the search finds a token in the
// path itself, the number of the entry stands for it. A path is not compared with the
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

/** The search for tokens and keys failed: a fault of the check, not of the package. */
export class SearchError extends ScannerError {}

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
// for private keys, which miss short and encrypted ones (`privateKeyLines` finds them), and without the
// two for passwords in addresses.
const NOT_USED = new Set(["filter-comments", "privatekey", "gcp", "basicauth", "database-connection-string"]);
const DETECTORS = recommendedRules.filter((rule) => !NOT_USED.has(rule.meta.id.replace(/^@secretlint\/secretlint-rule-/, "")));
const CONFIG = { rules: DETECTORS.map((rule) => ({ id: rule.meta.id, rule })) };

const PART = 64 * 1024;
const AHEAD = 4 * 1024;
const MOST = 1000;
const LINE_END = /\r\n|[\r\n\u2028\u2029]/g;

const KEY_OPENS = /-{5}BEGIN ((?:(?:(?!-{5}).)*? )?PRIVATE KEY(?: BLOCK)?)-{5}/g;
const COMMENT_MARK = /^(?:#|\/\/|\*)\s*/;
const QUOTE = /["'`]/;
// A line that begins with a quote. In front of it stands at most one sign that joins it to the text before: a plus, a point
// or a comma.
const QUOTED = /^(?:[+.,]\s*)?["'`]/;
// What stands behind the closing quote of such a line: at most one sign that joins it to the next. The next line can go on
// with a key in quotes on the same condition.
const JOINS = /^\s*[,+;.\\]?$/;
// A line end as a text in quotes writes it, also when that text stands in another one.
const WRITTEN_LINE_END = /\\{1,2}[rn]/g;
// Blanks in front of a line whose line end is written; a tab can be written too.
const INDENT = /^(?:\s|\\{1,2}t)+/;
const HEADER = /^[A-Za-z][\w.-]*:(?:\s|$)/;
const KEY_TEXT = /^[A-Za-z0-9+/=]*$/;
const SHORTEST_KEY = 40;

/** The place behind the first line end at or behind `from`, else the end of the text. */
function behindLineEnd(text, from) {
  LINE_END.lastIndex = from;
  return LINE_END.exec(text) ? LINE_END.lastIndex : text.length;
}

/** The number of backslashes directly before a place. */
function slashesBefore(text, at) {
  let first = at;
  while (text[first - 1] === "\\") first -= 1;
  return at - first;
}

/** The quote at a place: its sign and the backslashes before it, one when its text stands in another text. */
const quoteAt = (text, at) => ({ sign: text[at], slashes: slashesBefore(text, at) });

/** The place of the quote that closes a text, else -1. A quote inside the text has other backslashes before it,
 * and an apostrophe in a word closes none. */
function closingQuote(text, from, { sign, slashes }) {
  for (let at = text.indexOf(sign, from); at !== -1; at = text.indexOf(sign, at + 1)) {
    if (sign === "'" && /^\w'\w/.test(text.slice(at - 1, at + 2))) continue;
    if (slashesBefore(text, at) % (2 * slashes + 2) === slashes) return at;
  }
  return -1;
}

/** The quotes of the texts that are open at the end of the start of a line: the outermost one, and the one that stands there
 * itself. An apostrophe in a word opens none. */
function openQuotes(start) {
  const found = QUOTE.test(start.at(-1) ?? "") ? [quoteAt(start, start.length - 1)] : [];
  const quotes = /(?<!\w)'|["`]/g;
  for (let open; (open = quotes.exec(start)); ) {
    const quote = quoteAt(start, open.index);
    const end = closingQuote(start, quotes.lastIndex, quote);
    if (end === -1) return [quote, ...found];
    quotes.lastIndex = end + 1;
  }
  return found;
}

/** The lines of a text whose line ends are written, each without the blanks around it. */
function* writtenLines(text) {
  let from = 0;
  for (const { 0: end, index } of text.matchAll(WRITTEN_LINE_END)) {
    yield text.slice(from, index).replace(INDENT, "").trimEnd();
    from = index + end.length;
  }
  yield text.slice(from).replace(INDENT, "").trimEnd();
}

/** A line without the quotes around it and the joining signs beside them, else the line as it is. */
function withoutQuotes(line) {
  const from = QUOTED.exec(line)?.[0].length;
  if (from === undefined) return line;
  const end = closingQuote(line, from, { sign: line[from - 1], slashes: 0 });
  return end !== -1 && JOINS.test(line.slice(end + 1)) ? line.slice(from, end) : line;
}

/** The lines of a text, each without at most one comment mark and one pair of quotes around it. A line that itself begins
 * with two slashes loses them. One at a time: a text can have very many. */
function* linesOf(text) {
  for (let at = 0, end; at < text.length; at = end) {
    end = behindLineEnd(text, at);
    const line = text.slice(at, end).trim().replace(COMMENT_MARK, "");
    if (line !== "") yield* writtenLines(withoutQuotes(line));
  }
}

/** Whether these lines hold the text of a key. A line with any other sign in it does not count. */
function holdsKey(lines) {
  let [signs, letter, digit] = [0, false, false];
  for (const line of lines) {
    if (!KEY_TEXT.test(line)) continue;
    for (const sign of line) {
      if (sign === "=") continue;
      signs += 1;
      if (/[A-Za-z]/.test(sign)) letter = true;
      else if (/[0-9]/.test(sign)) digit = true;
      if (signs >= SHORTEST_KEY && letter && digit) return true;
    }
  }
  return false;
}

/** The lines behind opening words that have no closing words: those of their own text, up to the first quote that closes
 * it or the text around it, and the next ones when nothing but a joining sign stands behind that quote. */
function* linesBehind(text, quotes) {
  const end = behindLineEnd(text, 0);
  const beside = text.slice(0, end).trim();
  const ends = quotes.map((quote) => closingQuote(beside, 0, quote)).filter((at) => at !== -1);
  const closes = Math.min(beside.length, ...ends);
  yield* writtenLines(ends.length ? beside.slice(0, closes - slashesBefore(beside, closes)) : beside);
  if (JOINS.test(beside.slice(closes + 1))) yield* linesOf(text.slice(end));
}

/** Whether a key begins here: its first line behind blank ones and headers is long enough by itself, up to any quote in it. */
function beginsKey(text, quotes) {
  for (const line of linesBehind(text, quotes)) {
    if (line === "" || HEADER.test(line)) continue;
    const at = line.search(QUOTE);
    return holdsKey([at === -1 ? line : line.slice(0, at - slashesBefore(line, at))]);
  }
  return false;
}

/** The lines on which the first `most` private keys of a text open. */
function privateKeyLines(text, most) {
  const lines = [];
  const opens = text.matchAll(KEY_OPENS);
  let line = 1;
  let start = 0;
  let next = behindLineEnd(text, 0);
  for (let open = opens.next().value, then; open && lines.length < most; open = then) {
    then = opens.next().value;
    const { 0: words, 1: type, index } = open;
    for (; next <= index; line += 1) [start, next] = [next, behindLineEnd(text, next)];
    const key = text.slice(index + words.length, then?.index);
    const closes = key.indexOf(`-----END ${type}-----`);
    if (closes === -1 ? beginsKey(key, openQuotes(text.slice(start, index))) : holdsKey(linesOf(key.slice(0, closes)))) lines.push(line);
    // What stands before these words on the line is not read again for the next ones.
    start = index + words.length;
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
  return [...lines, ...privateKeyLines(text, most - lines.length)].slice(0, most);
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
      throw new SearchError(`the search for tokens and keys failed in ${entry}; the check fails closed.`);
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
