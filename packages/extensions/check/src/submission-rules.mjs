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
// - two Google forms the detector has no rule for, in the same files and with the same
//   examples: an API key (`AIza` and 35 signs) and the secret of an OAuth client (`GOCSPX-`
//   and 28 signs), not inside a longer word; an escape before it (`\n`, `\u003d`, `%3D`) is no
//   part of its word;
// - passwords in addresses: `scheme://user:password@host`, for every scheme, the user can be empty. Not reported: only
//   the plain forms of an example (`isExampleAddress` below), and in a README or a test file a password that is marked as
//   an example. A password with a `/`, `?`, `#`, quote, angle bracket, blank or written line end or tab in it is not read;
// - private keys: the opening words of a private key, and in the same text behind them the
//   closing words of the same type, before another private key opens. The type is any words
//   that end in "PRIVATE KEY", or in "PRIVATE KEY BLOCK" as for PGP. Between the two stand 40
//   or more signs of the base64 alphabet, letters and digits among them. Only lines that hold
//   nothing but that alphabet and `=` count, and `=` itself does not; a line can stand in quotes
//   of its own or behind one of the comment marks `#`, `//` and `*`. A written line end ends a
//   line too, as in a JSON file: `\n` or `\r`, with one backslash, or with two as in a JSON text
//   inside a JSON file. Blanks around a line do not count. What stands beside the opening or the
//   closing words counts as a line, but not with a quote whose other one stands outside the
//   words. Every other line between the two is skipped.
//   A key is reported in a README and a test file as well, also when it is marked as an example;
// - install scripts: `scripts.preinstall`, `install`, `postinstall` and
//   `prepare` of every package.json, at any depth;
// - machine code: `binding.gyp` and `*.node` by their names, and a compiled
//   program by the first bytes of the file, whatever it is called.
// Nothing beyond these forms is found. Known and not read: other forms of keys, among
// them an AWS access key id that stands alone; a key without its closing words; a slash or
// a line end written in another way (`\/`, `\u000a`); a password in another place of an
// address or of a connection text (`?password=`, `Password=...;`); and native build files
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
// and a fixed sentence. The path comes from the list; when a token, or a value that was
// found in a file, stands in it, the number of the entry stands for it. An error about the
// list names an entry by its number. Where a key or a password was found, a run says
// nothing more of the package: the findings of the other rules lose their details
// (run-findings.mjs), and so does an error that ends the run (`FOUND_BEFORE`).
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

/** Where a package.json that is no JSON stands, beside its error: the error itself holds a sentence and a stack alone. */
export const FAILED_AT = new WeakMap();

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
// two for passwords in addresses (`addresses` finds them): the one for web addresses reads a password of
// letters, digits, `-` and `_` only, and the one for databases does not look at the host.
const NOT_USED = new Set(["filter-comments", "privatekey", "gcp", "basicauth", "database-connection-string"]);
const DETECTORS = recommendedRules.filter((rule) => !NOT_USED.has(rule.meta.id.replace(/^@secretlint\/secretlint-rule-/, "")));
const CONFIG = { rules: DETECTORS.map((rule) => ({ id: rule.meta.id, rule })) };

const PART = 64 * 1024;
const AHEAD = 4 * 1024;
const MOST = 1000;
const LINE_END = /\r\n|[\r\n\u2028\u2029]/g;

const KEY_OPENS = /-{5}BEGIN ((?:(?:(?!-{5}).)*? )?PRIVATE KEY(?: BLOCK)?)-{5}/g;
const COMMENT_MARK = /^(?:#|\/\/|\*)\s*/;
// Behind the quotes of a line stands at most one sign that joins it to the next text: a comma, a plus, a semicolon, a point
// or a backslash.
const BEHIND_QUOTES = /^\s*[,+;.\\]?$/;
// A line end written in a text: one or two backslashes, not the last ones of a longer row, and a small n or r.
const WRITTEN_END = /(?<!\\)\\{1,2}[nr]/g;
const KEY_TEXT = /^[A-Za-z0-9+/=]*$/;
const SHORTEST_KEY = 40;

const GOOGLE_KEY = /(?=(AIza[0-9A-Za-z_-]{35}|GOCSPX-[0-9A-Za-z_-]{28}))/g;
const WORD_SIGN = /[0-9A-Za-z]/;
// A written line end, a tab or another escape before a key ends in a sign that is none of its word.
const WRITTEN_BEFORE = /(?:\\[nrt]|\\x[0-9A-Fa-f]{2}|\\u[0-9A-Fa-f]{4}|%[0-9A-Fa-f]{2})$/;

// What follows the `://` of an address with a password: a name, which can hold `$env:NAME` or `${...}` with at most one
// more `${...}` inside, a `:`, the password up to the
// last `@`, and the host up to the next blank, quote, angle bracket, backslash, `/`, `?` or `#`. A written line end or tab ends
// every part; two backslashes are one written backslash. No part can run over the next `://`, so a long text costs one pass.
const AFTER_SCHEME = /(?<user>(?:\$env:\w+(?!\w)|\$\{(?:[^{}\s"'`<>\\]|\$\{[^{}\s"'`<>\\]*\})*\}|\$(?!\{|env:\w)|\\\\|\\(?![nrt\\])|[^\s/?#:"'`<>\\$])*):(?<password>[^\s/?#"'`<>\\]*(?:(?:\\\\|\\(?![nrt\\]))[^\s/?#"'`<>\\]*)*)@(?<host>[^\s/?#"'`<>\\@]*)/uy;
// The sign before `://`: the last one of a scheme, or of a template that stands for one.
const SCHEME_SIGN = /[A-Za-z0-9+.}-]/;

// An address with a password is reported unless it has one of the plain forms of an example below, and no `@` in its
// password: what looks like one of these forms can be a part of a password, with a mail address or a second host behind it.
// The host is this machine (`localhost`, `127.x.x.x`, the unspecified address, `[::1]`, `[::]`, `host.docker.internal`),
// a reserved example name (`example.com`, `.net`, `.org` and names below them, or one that ends in `.example`, `.test`,
// `.invalid` or `.localhost`) or the digest of an image, with or without a port (digits or a variable) and with closing
// punctuation behind it.
const EXAMPLE_HOST =
  /^(?:(?:[\p{L}\p{M}\p{N}_-]+\.)+(?:test|invalid|example)|(?:[\p{L}\p{M}\p{N}_-]+\.)*(?:localhost|example\.(?:com|net|org))|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1?\]|host\.docker\.internal|sha(?:256|512):[0-9a-f]{32,128})(?::(?:\d{1,5}|\$(?:env:)?\w+|\$\{(?:[^{}]|\$\{[^{}]*\})*\}|%\w+%|\$\(\w+\)|\{\w+\}|\{\{\w+\}\}))?[.,;:!)\]}*~|]*$/iu;
// Or the password is, from its first sign to its last, a word for one, a variable or a template, a filler or the name of
// a constant.
const EXAMPLE_PASSWORD = [
  /^(?:password|passwd|pass|pwd|pw|p|secret|token|changeme|change[-_]me|placeholder|example|redacted|x-oauth-basic)$/i,
  /^(?:your|my)[-_]?(?:(?:db|database)[-_]?)?(?:password|passwd|pass|pwd|secret|token)(?:[-_]?here)?$/i,
  /^(?:\$\{(?:[^{}]|\$\{[^{}]*\})*\}|\{\{[^{}]*\}\}|\{[^{}]*\}|\[[^[\]]*\]|\$\([^()]*\)|\$\$?(?:env:)?(?:[A-Za-z_]\w*|\d)|%\w+%|%[sdv]|%\(\w+\)s)$/,
  /^(?:[x*.]+|(.)\1{2,})$/iu,
  /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/,
];
// Or it is empty or the name of the user.
const isExampleAddress = (user, password, host) =>
  !password.includes("@") &&
  (password === "" || password.toLowerCase() === user.toLowerCase() || EXAMPLE_PASSWORD.some((form) => form.test(password)) || EXAMPLE_HOST.test(host));

// A shorter password can stand in many a word, so a path is not searched for it.
const SHORTEST_ALONE = 6;
// The match of a detector can contain the name of a setting or an address beside the value.
const BETWEEN_PARTS = [/[\s"'`=:,;()<>[\]{}]+/, /[\s"'`=:,;()<>[\]{}/@]+/];
const tellsAValue = (part) => part.length >= 32 || (part.length >= 8 && /\d/.test(part) && /[A-Za-z]/.test(part));

/** The place behind the first line end at or behind `from`, else the end of the text. */
function behindLineEnd(text, from) {
  LINE_END.lastIndex = from;
  return LINE_END.exec(text) ? LINE_END.lastIndex : text.length;
}

/** The parts of a text between its written line ends, one at a time, so that no list of them is held. */
function* writtenLines(text) {
  let from = 0;
  for (const { 0: end, index } of text.matchAll(WRITTEN_END)) {
    yield text.slice(from, index).trim();
    from = index + end.length;
  }
  yield text.slice(from).trim();
}

/** What one line of a file holds behind at most one comment mark, bare or in one pair of quotes, parted at its written line
 * ends. A line that itself begins with two slashes loses them. */
function lineTexts(line) {
  let text = line.trim().replace(COMMENT_MARK, "");
  const quote = /^["'`]/.test(text) ? text.lastIndexOf(text[0]) : 0;
  if (quote > 0 && BEHIND_QUOTES.test(text.slice(quote + 1))) text = text.slice(1, quote);
  return text.includes("\\") ? writtenLines(text) : [text.trim()];
}

/** The texts between the opening and the closing words that can be a part of a key. */
function* keyTexts(text) {
  for (let at = 0, end; at < text.length; at = end) {
    end = behindLineEnd(text, at);
    for (const part of lineTexts(text.slice(at, end))) if (KEY_TEXT.test(part)) yield part;
  }
}

/** Whether the text between the opening and the closing words is that of a key. */
function holdsKey(text) {
  let [signs, letter, digit] = [0, false, false];
  for (const part of keyTexts(text)) {
    for (const sign of part) {
      if (sign === "=") continue;
      signs += 1;
      if (/[A-Za-z]/.test(sign)) letter = true;
      else if (/[0-9]/.test(sign)) digit = true;
      if (signs >= SHORTEST_KEY && letter && digit) return true;
    }
  }
  return false;
}

/** The lines on which the first `most` private keys of a text open. The lines of each key go to `values`. */
function privateKeyLines(text, most, values) {
  const lines = [];
  const opens = text.matchAll(KEY_OPENS);
  let line = 1;
  let next = behindLineEnd(text, 0);
  for (let open = opens.next().value, then; open && lines.length < most; open = then) {
    then = opens.next().value;
    const { 0: words, 1: type, index } = open;
    for (; next <= index; line += 1) next = behindLineEnd(text, next);
    const key = text.slice(index + words.length, then?.index);
    const closes = key.indexOf(`-----END ${type}-----`);
    if (closes === -1 || !holdsKey(key.slice(0, closes))) continue;
    lines.push(line);
    for (const part of keyTexts(key.slice(0, closes))) if (part.length >= SHORTEST_ALONE) values.add(part);
  }
  return lines;
}

/** The Google keys of a text that stand in no longer word. */
function* googleKeys(text) {
  // Where the last key ends. Each place is tried, so that the start of no key does not hide one that begins in it.
  let behind = 0;
  for (const { 1: key, index } of text.matchAll(GOOGLE_KEY)) {
    if (index < behind) continue;
    if (WORD_SIGN.test(text.charAt(index - 1)) && !WRITTEN_BEFORE.test(text.slice(Math.max(0, index - 6), index))) continue;
    if (WORD_SIGN.test(text.charAt(index + key.length))) continue;
    behind = index + key.length;
    yield { index, key };
  }
}

/** The addresses of a text with a password that has none of the forms of an example. Read from each `://` on. */
function* addresses(text) {
  for (let at = text.indexOf("://"); at !== -1; at = text.indexOf("://", at + 3)) {
    if (!SCHEME_SIGN.test(text.charAt(at - 1))) continue;
    AFTER_SCHEME.lastIndex = at + 3;
    const { user, password, host } = AFTER_SCHEME.exec(text)?.groups ?? {};
    if (password !== undefined && !isExampleAddress(user, password, host)) yield { index: at, user, password };
  }
}

/**
 * The lines of the first `most` Google keys and of the first `most` addresses with a password. `matched` has the
 * places the detector matched in this text: a password that stands in one of them is reported once.
 */
function formLines(text, most, matched, values, skip) {
  const places = [];
  for (const { index, key } of googleKeys(text)) {
    if (places.length >= most) break;
    if (skip(key)) continue;
    values.add(key);
    matched.push([index, index + key.length]);
    places.push(index);
  }
  const keys = places.length;
  for (const { index, user, password } of addresses(text)) {
    if (places.length - keys >= most) break;
    // As for the other forms of an example, only a password without an `@` can be marked as one.
    if (!password.includes("@") && skip(password)) continue;
    if (password.length >= SHORTEST_ALONE) values.add(password);
    const behind = index + 3 + user.length + password.length + 2;
    if (!matched.some(([from, to]) => from < behind && to > index + 3)) places.push(index);
  }
  let line = 1;
  let next = behindLineEnd(text, 0);
  return places.sort((a, b) => a - b).map((place) => {
    for (; next <= place; line += 1) next = behindLineEnd(text, next);
    return line;
  }).slice(0, most);
}

/** A value as it is written and as it reads with or without the escapes of a JSON text or of an address. */
function writtenForms(value) {
  const plain = [value];
  for (const read of [() => JSON.parse(`"${value}"`), () => decodeURIComponent(value)]) {
    try {
      plain.push(read());
    } catch {
      // No escapes of this kind: the value stays as it is written.
    }
  }
  return plain.flatMap((text) => [text, JSON.stringify(text).slice(1, -1), encodeURIComponent(text.toWellFormed())]);
}

/** Whether a value that was found stands in a path. */
function standsIn(values) {
  const starts = new Map();
  for (const form of new Set([...values].flatMap(writtenForms))) {
    if (form.length < 3) continue;
    const start = form.slice(0, 3);
    (starts.get(start) ?? starts.set(start, []).get(start)).push(form);
  }
  return (path) => {
    for (let at = 0; at + 3 <= path.length; at += 1) {
      if (starts.get(path.slice(at, at + 3))?.some((form) => path.startsWith(form, at))) return true;
    }
    return false;
  };
}

// Read sign by sign: a pattern for the end of a text takes the square of a long run of blanks that does not end it.
const AROUND_A_VALUE = /[\s"'`]/;
function bare(text) {
  let [from, to] = [0, text.length];
  while (from < to && AROUND_A_VALUE.test(text.charAt(from))) from += 1;
  while (to > from && AROUND_A_VALUE.test(text.charAt(to - 1))) to -= 1;
  return text.slice(from, to);
}

/**
 * The lines of the first `most` tokens, keys and passwords in a text, without those that `skip` leaves out.
 * What is found goes to `values`; no text of a match leaves this module.
 */
async function search(path, text, most, values, skip = () => false) {
  const lines = [];
  const matched = [];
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
      const value = part.slice(from, to);
      if (before.has(match) || skip(value)) continue;
      lines.push(line + loc.start.line - 1);
      // A match that goes on over a line end, as an npm setting without a value does, covers its first line only.
      const ends = value.search(LINE_END);
      matched.push([start + from, start + (ends === -1 ? to : from + ends)]);
      values.add(value);
      // A match can hold blanks and quotes around its value, and a comment of a settings file behind it.
      for (const part of [value, value.split(/[#;]/, 1)[0]]) values.add(bare(part));
      for (const between of BETWEEN_PARTS) for (const piece of value.split(between)) if (tellsAValue(piece)) values.add(piece);
    }
    before = seen;
    for (let at = start; (at = behindLineEnd(text, at)) <= end; line += 1) if (at === text.length) break;
  }
  const keys = privateKeyLines(text, most - lines.length, values);
  return [...lines, ...keys, ...formLines(text, most - lines.length - keys.length, matched, values, skip)].slice(0, most);
}

function decode(bytes) {
  const mark = bytes.length >= 2 ? bytes.readUInt16BE(0) : 0;
  // Not fatal: one stray byte must not leave the rest of a text unread.
  return new TextDecoder(mark === 0xfffe ? "utf-16le" : mark === 0xfeff ? "utf-16be" : "utf-8").decode(bytes);
}

/** Whether a token is marked as an example. */
const isExample = (value) => /example|dummy|fake|sample|placeholder|xxxx/i.test(value) || /(.)\1{7}/u.test(value);
const canHoldExamples = (path) => /^readme(?:\.|$)/i.test(posix.basename(path)) || (isTestFile(path) && CODE_FILE_RE.test(path)) || /(^|\/)__tests__\//.test(path);

/** The install scripts that a package.json names, or where it is no JSON. */
function installScripts(bytes) {
  let scripts;
  try {
    scripts = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))?.scripts;
  } catch (error) {
    // Bytes that are no UTF-8 end here too. The reason can quote the text, so it is left out: only the line is kept.
    const at = /\(line (\d+) column \d+\)$/.exec(error.message)?.[1];
    return { broken: at ? { line: Number(at) } : {} };
  }
  return { named: INSTALL_SCRIPTS.filter((script) => typeof scripts?.[script] === "string" && scripts[script].trim() !== "") };
}

/** The errors of runs that had found a key or a password: nothing of the package is said with them. */
export const FOUND_BEFORE = new WeakSet();

/**
 * The findings for a submitted package, in the order of its paths. On the road
 * `submission` each is an error; on the road `install`, which refuses nothing new,
 * each is a warning.
 */
export async function checkSubmissionFiles(files, options) {
  const found = [];
  try {
    return await searchFiles(files, found, options);
  } catch (error) {
    if (found.some(({ finding }) => finding.rule === SUBMISSION_RULES.secret)) FOUND_BEFORE.add(error);
    throw error;
  }
}

async function searchFiles(files, found, { road = "submission" } = {}) {
  if (road !== "submission" && road !== "install") throw new ScannerError("the road is neither submission nor install; the check fails closed.");
  const severity = road === "submission" ? "error" : "warning";
  if (!Array.isArray(files)) throw new ScannerError("the file list is no list; the check fails closed.");

  const values = new Set();
  let unread;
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
      lines = await search(path, decode(bytes), left, values, (value) => canHoldExamples(path) && isExample(value));
      // Under the name that the npm token line asks for. The other npm form holds `//`, as no plain path does.
      file = (await search(".npmrc", path, MOST, values)).length ? `(${entry})` : path;
    } catch {
      // The reason can quote the text, so it is left out.
      throw new SearchError(`the search for tokens and keys failed in ${entry}; the check fails closed.`);
    }
    const finding = (rule, detail, line) => (line === undefined ? { rule, file, severity, detail } : { rule, file, line, severity, detail });
    const say = (told) => found.push({ path, entry, finding: told });
    left -= lines.length;
    for (const line of lines) say(finding(SUBMISSION_RULES.secret, "Remove the token or key from the package and make it invalid where it was issued.", line));
    const name = posix.basename(path);
    if (name === "binding.gyp" || name.endsWith(".node") || isProgram(bytes)) {
      say(finding(SUBMISSION_RULES.machineCode, "Remove native build files and compiled programs from the package."));
    }
    if (name !== "package.json") continue;
    const { named = [], broken } = installScripts(bytes);
    // Thrown behind the last file, when every value is known that the error must not name.
    if (broken) unread ??= { file, entry, ...broken };
    for (const script of named) {
      say(finding(SUBMISSION_RULES.installScript, `Remove scripts.${script}: a package runs nothing when it is installed.`));
    }
  }
  // A value can stand in a path, also in one that was read before the file that contains it.
  const holds = standsIn(values);
  const unnamed = (path, entry) => (holds(path) ? `(${entry})` : path);
  if (unread) {
    const file = unnamed(unread.file, unread.entry);
    const failed = new ScannerError(`${file} is no valid JSON; the check fails closed.`);
    FAILED_AT.set(failed, { file, ...(unread.line ? { line: unread.line } : {}) });
    throw failed;
  }
  // By the path of the list, also where the number of the entry stands in its place.
  found.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : (a.finding.line ?? 0) - (b.finding.line ?? 0)));
  return { findings: found.map(({ entry, finding }) => ({ ...finding, file: unnamed(finding.file, entry) })) };
}
