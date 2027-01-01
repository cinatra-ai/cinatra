// Hints for the person who approves a submitted extension. They stand beside the findings of the
// check, never among them: no rule, state or verdict depends on a hint. Only the check service
// runs them (docker/extension-check), never an installation or the check of a kind.
//
// Rights: the host ports that the package asks for, and those of them under `unused`. A right is
// listed under `unused` when its name stands as a whole word in none of the package's own code
// files, so the reader can take it as written: its name stands in none of its code files.
// `logger` and `runtime` are always given and are not reported. For this hint the code files are
// read as text, nothing of them is parsed or run. They are those with a code ending, without
// declaration files, test files and node_modules.
//
// Support address: no_support_address where `bugs` of package.json holds no http or https
// address with a host, no mailto address and no e-mail address, as the text itself or as `url`
// or `email`.
//
// README links: readme_link for the targets of the links, pictures and reference definitions
// that the Markdown library `marked` finds in the README.md at the package root, so what it
// reads as code or HTML gives none. A relative target is looked for among the files and folders
// of the list, with capitals as written, and an address is read for its form only and never
// called. A README of more than 64 KiB is not read.
// The hints have one thread: a README that takes longer than its time, or that the library fails
// on, leaves the answer without `hints`, the others included, so that a README never reads as
// looked at when it was not.
//
// A target is a text of the package. Where the search for tokens and keys of the check finds
// one in the README, no target is quoted, and one readme_link says that there is a link to look
// at; the search runs here, for it has not run over a package that the check could not read. A
// target with an "@" behind a ":" that follows its scheme can hold a password in its address
// and is not quoted either.
//
// Limits of the rights hint: a name in a comment or an unrelated word of the same spelling counts as present. A right
// that is used only through a name put together while running, or read from the manifest, is listed
// although it is used.

import { posix } from "node:path";
import { marked } from "marked";
import { codeHints } from "./code-hints.mjs";
import { CODE_FILE_RE, DECLARATION_FILE_RE, isTestFile, SUBMISSION_RULES } from "./conformance-rules.mjs";
import { builtInRules } from "./constants.mjs";
import { isObject } from "./index.mjs";
import { checkSubmissionFiles } from "./submission-rules.mjs";

const ALWAYS_GIVEN = new Set(["logger", "runtime"]);

const isOwnCode = (path) => {
  const parts = path.split("/");
  return CODE_FILE_RE.test(path) && !DECLARATION_FILE_RE.test(path) && !isTestFile(path) && !parts.includes("node_modules") && !parts.includes("__tests__");
};

/** The names of `asked` that stand as a whole word in none of the code files of `files`. A port name is letters only. */
function namedNowhere(files, asked) {
  const texts = [...files].filter(([path]) => isOwnCode(path)).map(([, bytes]) => Buffer.from(bytes).toString("utf8"));
  return asked.filter((port) => {
    const word = new RegExp(`(?<![\\p{ID_Continue}$])${port}(?![\\p{ID_Continue}$])`, "u");
    return !texts.some((text) => word.test(text));
  });
}

// What the marketplace takes of a value: one line of at most 512 bytes, without
// control or format characters and without blanks at its ends.
const VALUE_BYTES = 512;
const NOT_IN_A_VALUE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
// A longer README is not read: the time the library takes grows much faster than the
// text, and a hint is to come well within the time of the thread.
const README_BYTES = 64 * 1024;
const EMAIL = /^[^@\s,:/?]+@[^@\s,:/?]+$/;
const SCHEME = /^[a-z][a-z0-9+.-]+:/i;
// An "@" anywhere behind a ":" that follows the scheme. An address with a password need not be
// well formed: a "/" or a "#" in the password ends the host, and the "//" may be left out.
const mayHoldPassword = (written) => /:[^]*@/.test(written.replace(/^[a-z][a-z0-9+.-]+:/i, ""));
const unescaped = (text) => text.replace(/\\([!-/:-@[-`{-~])/g, "$1").replace(/&amp;/g, "&");

// The library has no footnotes: it reads `[^1]: word` as a definition, and `[^1]` in
// the text as a link to that word. Neither is taken.
const FOOTNOTE_REFERENCE = /\[\^[^\]]*\](?:\[\])?$/;

/** The targets of the links, pictures and definitions of a README, each once. Nothing is made into HTML. */
function targetsOf(readme) {
  const found = new Set();
  // Walked here: `walkTokens` of the library copies its results at each token, which
  // takes many seconds for a long README.
  const open = [marked.lexer(readme)];
  while (open.length > 0) {
    const token = open.pop();
    if (Array.isArray(token)) {
      // Last first, so that the targets come in the order of the text.
      for (let at = token.length - 1; at >= 0; at -= 1) open.push(token[at]);
      continue;
    }
    const linked = (token.type === "link" || token.type === "image") && !FOOTNOTE_REFERENCE.test(token.raw);
    if (linked || (token.type === "def" && !token.tag.startsWith("^"))) found.add(token.href);
    // The parts of a token: its own tokens, the items of a list and the cells of a table.
    for (const part of [token.rows, token.header, token.items, token.tokens]) if (part) open.push(part);
  }
  return [...found];
}

const isWebAddress = (value) => /^https?:\/\/[^/\\?#]/i.test(value) && URL.canParse(value);

/** A mailto address: each one it names is an e-mail address; one that names nobody has at least a query. */
function isMailto(value) {
  const [named, ...query] = value.slice("mailto:".length).split("?");
  if (named === "") return query.join("?") !== "";
  try {
    return named.split(",").every((address) => EMAIL.test(decodeURIComponent(address)));
  } catch {
    return false;
  }
}

// Is the target one that leads nowhere: a file that the package does not hold, or
// an address that is none? A link to a heading has no path and names the root.
function isBroken(target, holds) {
  const written = unescaped(target);
  if (/^https?:/i.test(written)) return !isWebAddress(written);
  if (/^mailto:/i.test(written)) return !isMailto(written);
  if (written.startsWith("//")) return !isWebAddress(`https:${written}`);
  if (SCHEME.test(written)) return false;
  let path = written.split(/[?#]/, 1)[0];
  try {
    path = decodeURIComponent(path);
  } catch {
    // A "%" that starts no code stands for itself.
  }
  return !holds(path);
}

/** A question whether a path of the README names a file or a folder of the list. */
function holding(paths) {
  const folders = new Set(["."]);
  for (const path of paths) {
    for (let at = path.indexOf("/"); at !== -1; at = path.indexOf("/", at + 1)) folders.add(path.slice(0, at));
  }
  return (path) => {
    // A path from "/" is read from the package root.
    const at = posix.normalize(path.replace(/^\/+/, "") || ".");
    if (at.endsWith("/")) return folders.has(at.slice(0, -1));
    return paths.has(at) || folders.has(at);
  };
}

const isTaken = (value) => value === value.trim() && !NOT_IN_A_VALUE.test(value) && Buffer.byteLength(value) <= VALUE_BYTES;

function hasSupportAddress(bugs) {
  const usable = (value) => typeof value === "string" && (EMAIL.test(value) || isWebAddress(value) || (/^mailto:[^?]/i.test(value) && isMailto(value)));
  return usable(bugs) || usable(bugs?.url) || usable(bugs?.email);
}

/** The hints, without the file name where the search for tokens and keys finds one in the name. */
async function withoutSecretNames(hints) {
  // One name on each line, so that a finding says which name it is. A name with a line end is not taken.
  // The list is searched under the name under which the check searches a path.
  const names = [...new Set(hints.flatMap(({ file }) => (file === undefined ? [] : [file])))];
  if (names.length === 0) return hints;
  const { findings } = await checkSubmissionFiles([{ path: ".npmrc", bytes: Buffer.from(names.join("\n")) }]);
  const secret = new Set(findings.filter(({ rule }) => rule === SUBMISSION_RULES.secret).map(({ line }) => names[line - 1]));
  return hints.map(({ file, ...hint }) => (file === undefined || secret.has(file) ? hint : { code: hint.code, file, ...hint }));
}

/** The hints about the support address and the links of the README. */
async function supportHints(files, manifest) {
  const hints = hasSupportAddress(manifest.bugs) ? [] : [{ code: "no_support_address" }];
  const readme = files.get("README.md");
  if (readme === undefined || readme.length > README_BYTES) return hints;
  const holds = holding(new Set(files.keys()));
  const broken = targetsOf(new TextDecoder().decode(readme)).filter((target) => isBroken(target, holds));
  if (broken.length === 0) return hints;
  const link = { code: "readme_link", file: "README.md" };
  // The README as it stands, and each target as the library gives it: without its escapes.
  const given = Buffer.from(broken.map((target) => unescaped(target)).join("\n"));
  const { findings } = await checkSubmissionFiles([{ path: "README.md", bytes: readme }, { path: "targets", bytes: given }]);
  if (findings.some(({ rule }) => rule === SUBMISSION_RULES.secret)) return [...hints, link];
  const quoted = (target) => isTaken(target) && !mayHoldPassword(unescaped(target));
  return [...hints, ...broken.map((target) => (quoted(target) ? { ...link, target } : link))];
}

/**
 * The hints over the files of a package, as `{ path, bytes }`, in the order the answer keeps:
 * rights, support address, README links, code (code-hints.mjs). Of the package's texts only link
 * targets and file names stand in them.
 */
export async function submissionHints(entries) {
  const files = new Map(entries.map(({ path, bytes }) => [path, bytes]));
  // As strict as the check's own reading: a manifest that is no UTF-8 is not read.
  const manifest = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(files.get("package.json")));
  if (!isObject(manifest)) throw new Error("package.json is not a JSON object");
  const declared = manifest.cinatra?.requestedHostPorts;
  // Each known port once, in the order of the SDK's list, not in that of the manifest.
  const asked = Array.isArray(declared) ? [...builtInRules().hostPortNames].filter((port) => !ALWAYS_GIVEN.has(port) && declared.includes(port)) : [];
  const rights = asked.length > 0 ? [{ code: "rights", asked, unused: namedNowhere(files, asked) }] : [];
  return [...rights, ...(await supportHints(files, manifest)), ...(await withoutSecretNames(codeHints(entries)))];
}
