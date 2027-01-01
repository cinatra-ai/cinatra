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
// - passwords in addresses: `scheme://user:password@host`, for every scheme, the user can
//   be empty. Not reported: a host of this machine or of examples (localhost, 127.x.x.x,
//   the unspecified address, [::1], host.docker.internal, example.com, .net and .org, and names that end in
//   .localhost, .example, .test or .invalid) and the digest of an image (`@sha256:`); a
//   variable or a template in place of the password; a word or a filler that stands for one
//   (`PLACEHOLDERS`); the name of the user once more; and a port with more text behind it.
//   In a README or a test file a password that is marked as an example is not reported
//   either. A port with more text behind it is a number of up to five digits and `,`, `;`, `|`, a bracket or
//   `&name=`. A password with a `/`, `?`, `#`, quote, angle bracket, blank or written line
//   end or tab in it is not read, nor is one with a `;` or `,` behind an `@` of its own.
//   Of a list of hosts the first one counts. A mail address behind an address is told apart
//   from it behind the first four `@` signs of a password only;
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
// list names an entry by its number.
//
// The findings of the other rules of a run can repeat a text of the package. The caller
// hands them in as `others` and gets them back with each found value left out: also inside
// a longer text, as it reads with or without the escapes of a JSON text or of an address,
// and as far as a rule shows it, up to four signs beside a mark at which the rule cut its
// text (`CUT`). A password of fewer than six signs is left out only as a part of its address
// (`user:password@`). Not covered: a value in other letters (upper and lower case), in an
// encoding, cut into pieces otherwise or written with escapes for some of its signs only; a short
// password that stands alone; what was found behind the 1,000th; and a run that ends
// because a file cannot be read, where a finding about the list itself can name a path.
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
// letters, digits, `-` and `_` only, the one for databases does not look at the host, and neither lets a
// caller take what it found out of the findings of other rules.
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

const GOOGLE_KEY = /AIza[0-9A-Za-z_-]{35}|GOCSPX-[0-9A-Za-z_-]{28}/g;
const WORD_SIGN = /[0-9A-Za-z]/;
// A written line end, a tab or another escape before a key ends in a sign that is none of its word.
const WRITTEN_BEFORE = /(?:\\[nrt]|\\u[0-9A-Fa-f]{4}|%[0-9A-Fa-f]{2})$/;

// What follows the `://` of an address with a password. The last `@` before the host ends the password; behind an
// `@` of its own it has no `;` or `,`. A written line end or tab ends every address. A `${...}` in the user is read as
// one piece, with the `:` of its default value. Neither part can run over the next `://`, so a long text costs one pass.
const AFTER_SCHEME = /(?<user>(?:\$\{[^{}\s/?#"'`<>\\]*\}|\$(?!\{)|[^\s/?#:"'`<>\\$])*):(?<password>(?!\\[nrt])[^\s/?#"'`<>][^\s/?#"'`<>@\\]*(?:\\(?![nrt])[^\s/?#"'`<>@\\]*)*(?:@[^\s/?#"'`<>@;,\\]*(?:\\(?![nrt])[^\s/?#"'`<>@;,\\]*)*)*)@(?<host>\[[0-9A-Fa-f:.]{2,45}\]|<[\w-]{1,64}>|[\p{L}\p{N}_.%${}-]{1,255})/uy;
// A host as above, with a port or not, and behind it a sign at which a text goes on with something else. Only behind
// the first four `@` signs of a password, so that the cost stays with the length of the text.
const ADDRESS_ENDS = /^(\[[0-9A-Fa-f:.]{2,45}\]|<[\w-]{1,64}>|[\p{L}\p{N}_.%${}-]{1,255})(?::(?:\d{1,5}|\$\{?\w+\}?))?[\\&|)=:\]]/u;
const READ_AGAIN = 4;
// The sign before `://`: the last one of a scheme, or of a template that stands for one.
const SCHEME_SIGN = /[A-Za-z0-9+.}-]/;
const EXAMPLE_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\]|host\.docker\.internal|sha256|sha512)$|(?:^|\.)(?:localhost|example|invalid|test|example\.(?:com|net|org))$/i;
// What stands for a password in an example: a word, a variable or a template, a filler, the name of a
// constant; and a port with more text behind it, which is no password.
const PLACEHOLDERS = [
  /^(?:password|passwd|pass|pwd|pw|p|secret|token|changeme|change[-_]me|placeholder|example|redacted|x-oauth-basic)$/i,
  /^(?:your|my)[-_]?(?:(?:db|database)[-_]?)?(?:password|passwd|pass|pwd|secret|token)(?:[-_]?here)?$/i,
  /\$\{|\{\{/,
  /^(?:\$\$?(?:env:)?\w+|\$\(.*\)|%\w+%|%[sdv]|%\(\w+\)s|\{.*\}|\[.*\])$/,
  /^(?:[x*.]+|(.)\1{2,})$/i,
  /^[A-Z]+(?:_[A-Z]+)+$/,
  /^\d{1,5}(?:[,;|)\]}]|&[\w.[\]-]*=)/,
];

const LEFT_OUT = "(left out)";
// A rule can show a long text as far as a cut only, or from a cut on, with one of these marks there.
const CUT = /\.\.\.|…|"? and \d+ more characters/g;
// The fewest signs of a value beside a cut that are left out, and the most that are looked for behind one.
const SHOWN = 4;
const SHOWN_BEHIND = 256;
// A shorter password alone can stand in many a word, so only its address part is left out.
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
    for (const part of keyTexts(key.slice(0, closes))) if (part.length >= 16) values.add(part);
  }
  return lines;
}

/** The Google keys of a text that stand in no longer word. */
function* googleKeys(text) {
  for (const { 0: key, index } of text.matchAll(GOOGLE_KEY)) {
    if (WORD_SIGN.test(text.charAt(index - 1)) && !WRITTEN_BEFORE.test(text.slice(Math.max(0, index - 6), index))) continue;
    if (!WORD_SIGN.test(text.charAt(index + key.length))) yield { index, key };
  }
}

const isPlaceholder = (password) => PLACEHOLDERS.some((form) => form.test(password));
// Behind a host can stand the point of a sentence or the brace of a template around the address.
const isExampleHost = (host) => EXAMPLE_HOST.test(host.replace(/[.}]+$/, ""));

/** Whether the password before this host is one that counts. */
const isSecret = (user, password, host) =>
  password !== "" && user.toLowerCase() !== password.toLowerCase() && !isPlaceholder(password) && !isExampleHost(host);

/**
 * The addresses of a text with a password that is none of an example. Read from each `://` on. The last `@` can be that
 * of a mail address behind the address, so each earlier one behind which an address ends is read as its last one too.
 * Where such an address is one of an example (its host, or its password before a host with a point or a port), what
 * follows it is no part of a password.
 */
function* addresses(text) {
  for (let at = text.indexOf("://"); at !== -1; at = text.indexOf("://", at + 3)) {
    if (!SCHEME_SIGN.test(text.charAt(at - 1))) continue;
    AFTER_SCHEME.lastIndex = at + 3;
    const found = AFTER_SCHEME.exec(text);
    if (!found) continue;
    const { user, password, host } = found.groups;
    const secrets = [];
    const read = (secret, behind) => {
      if (isSecret(user, secret, behind)) secrets.push({ password: secret, userinfo: `${user}:${secret}@` });
    };
    let ended = false;
    for (let sign = password.indexOf("@"), times = 0; sign !== -1 && times < READ_AGAIN; sign = password.indexOf("@", sign + 1), times += 1) {
      const ends = ADDRESS_ENDS.exec(password.slice(sign + 1, sign + 320));
      if (!ends) continue;
      const shorter = password.slice(0, sign);
      ended = isExampleHost(ends[1]) || (isPlaceholder(shorter) && (ends[1].includes(".") || ends[0].includes(":", ends[1].length)));
      if (ended) break;
      read(shorter, ends[1]);
    }
    if (!ended) read(password, host);
    if (secrets.length) yield { index: at, secrets };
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
  for (const { index, secrets } of addresses(text)) {
    if (places.length - keys >= most) break;
    const counted = secrets.filter(({ password }) => !skip(password));
    if (!counted.length) continue;
    for (const { password, userinfo } of counted) {
      values.add(userinfo);
      if (password.length >= SHORTEST_ALONE) values.add(password);
    }
    const [first, behind] = [index + 3, index + 3 + counted[0].userinfo.length];
    if (!matched.some(([from, to]) => from < behind && to > first)) places.push(index);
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

/** The forms of the values, by their first and by their last signs. */
function formsOf(values) {
  const starts = new Map();
  const ends = new Map();
  const add = (map, key, form) => (map.get(key) ?? map.set(key, []).get(key)).push(form);
  for (const form of new Set([...values].flatMap(writtenForms))) {
    if (form.length < 3) continue;
    add(starts, form.slice(0, SHOWN), form);
    add(ends, form.slice(-SHOWN), form);
  }
  return { starts, ends };
}

/**
 * The text without the forms: each run of signs that one of them covers becomes one mark. A text is read once, however
 * many forms there are.
 */
function leaveOut(text, { starts, ends }) {
  const taken = new Uint8Array(text.length);
  const cuts = [...text.matchAll(CUT)];
  for (let at = 0; at < text.length; at += 1) {
    // A form of three signs is its own key.
    for (const form of [...(starts.get(text.slice(at, at + 3)) ?? []), ...(starts.get(text.slice(at, at + SHOWN)) ?? [])]) {
      let size = 0;
      while (size < form.length && text[at + size] === form[size]) size += 1;
      // Whole, or as far as a cut.
      const end = size === form.length ? at + size : cuts.findLast(({ index }) => index >= at + SHOWN && index <= at + size)?.index;
      if (end !== undefined) taken.fill(1, at, end);
    }
  }
  // Behind this mark stands the end of a long text.
  for (const { 0: mark, index } of cuts) {
    if (mark !== "…") continue;
    const from = index + 1;
    for (let end = from + SHOWN; end <= Math.min(text.length, from + SHOWN_BEHIND); end += 1) {
      for (const form of ends.get(text.slice(end - SHOWN, end)) ?? []) if (form.endsWith(text.slice(from, end))) taken.fill(1, from, end);
    }
  }
  if (!taken.includes(1)) return text;
  let out = "";
  for (let at = 0; at < text.length; at += 1) {
    if (!taken[at]) out += text[at];
    else if (!taken[at - 1]) out += LEFT_OUT;
  }
  return out;
}

/** A finding of another rule with no found value in any of its texts. */
const withoutForms = (finding, forms) =>
  Object.fromEntries(Object.entries(finding).map(([key, value]) =>
    [key, typeof value === "string" && key !== "rule" && key !== "severity" ? leaveOut(value, forms) : value]));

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
      matched.push([start + from, start + to]);
      values.add(value);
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

/**
 * The findings for a submitted package, in the order of its paths. On the road
 * `submission` each is an error; on the road `install`, which refuses nothing new,
 * each is a warning. With `others`, the findings of other rules, the answer has
 * them too, with each value that was found left out.
 */
export async function checkSubmissionFiles(files, { road = "submission", others } = {}) {
  if (road !== "submission" && road !== "install") throw new ScannerError("the road is neither submission nor install; the check fails closed.");
  const severity = road === "submission" ? "error" : "warning";
  if (!Array.isArray(files)) throw new ScannerError("the file list is no list; the check fails closed.");

  const found = [];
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
  const forms = formsOf(values);
  const unnamed = (path, entry) => (leaveOut(path, forms) === path ? path : `(${entry})`);
  if (unread) {
    const file = unnamed(unread.file, unread.entry);
    const failed = new ScannerError(`${file} is no valid JSON; the check fails closed.`);
    FAILED_AT.set(failed, { file, ...(unread.line ? { line: unread.line } : {}) });
    throw failed;
  }
  // By the path of the list, also where the number of the entry stands in its place.
  found.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : (a.finding.line ?? 0) - (b.finding.line ?? 0)));
  const findings = found.map(({ entry, finding }) => ({ ...finding, file: unnamed(finding.file, entry) }));
  return { findings, ...(others ? { others: others.map((finding) => withoutForms(finding, forms)) } : {}) };
}
