// What core reads of a package's license (cinatra#6986), for the installation and
// for the check of a package alike (cinatra#7704): every type of license is
// welcome, a name nobody knows included. Refused is only an entry that names no
// license, is too long, or hides `UNLICENSED` or `SEE LICENSE IN <file>`, which
// npm defines as whole values, in another text.
//
// Pure functions: none reads a file. The import reads the folder of a package
// (packages/extensions/src/license-files.ts and license-detection.ts) and the
// check its list of files (./license-declaration.mjs); both take the one decision
// below.

import { LICENSE_EXCEPTION_IDS, NOT_OSI_APPROVED_LICENSE_IDS, OSI_APPROVED_LICENSE_IDS } from "./spdx-ids.mjs";

/**
 * `class` is "open-source" only when every license of the entry is approved by the Open Source Initiative.
 * `copyleft`: no choice of the entry is free of a GPL, AGPL, LGPL or MPL-2.0 license; a name that only begins
 * like one, such as `GPL-3`, counts as one. `text` is set when the terms stand in a file of the package: the
 * one `SEE LICENSE IN` names, null for `UNLICENSED`.
 *
 * @typedef {"no-name" | "too-long" | "unclear"} LicenseEntryRefusal
 * @typedef {{ ok: true, class: "open-source" | "other", copyleft: boolean, text?: { file: string | null } } | { ok: false, reason: LicenseEntryRefusal }} LicenseEntryVerdict
 */

/** Longest entry, in bytes. A longer text belongs in a file of the package. */
const MAX_BYTES = 255;

const VALID_ENTRY =
  'Every type of license is accepted: an SPDX expression such as "MIT" or "MIT OR Apache-2.0", the name of another license, ' +
  '"SEE LICENSE IN <file>" for a license text in a file at the top level of the package, or "UNLICENSED".';

/** What to tell the author of a package without an entry, whose license file does not decide it either. */
const NO_LICENSE_ENTRY =
  'package.json names no license. Add a "license" entry with the name of the license, for example "MIT" or "Acme Commercial License".';

/** What to tell the author of a refused entry. */
/** @type {Readonly<Record<LicenseEntryRefusal, string>>} */
export const LICENSE_ENTRY_REFUSALS = {
  "no-name": `The "license" entry of package.json does not name one license as a text. ${VALID_ENTRY}`,
  "too-long": `The "license" entry of package.json is longer than ${MAX_BYTES} bytes. ${VALID_ENTRY}`,
  unclear:
    'The "license" entry of package.json is unclear. Write "UNLICENSED" or "SEE LICENSE IN <file>" alone, without other words, ' +
    `and name the file without a folder. ${VALID_ENTRY}`,
};

// SPDX matches identifiers without regard to case, and always as a whole.
const OPEN_SOURCE = new Set(OSI_APPROVED_LICENSE_IDS.map((id) => id.toLowerCase()));

/** Begins like a GPL, AGPL, LGPL or MPL-2.0 license, listed or not: `GPL-3.0-only`, `GPL-3`, `GPL-v3`. */
const COPYLEFT_NAME = /^(?:[al]?gpl-|mpl-2\.0)/i;

/** @typedef {{ openSource: boolean, copyleft: boolean }} Terms */

/** One name. A name that is not listed is another license, as it is outside an expression. */
/** @param {string | undefined} token @returns {Terms | null} */
function readLicense(token) {
  if (token === undefined || /^(?:AND|OR|WITH|[()])$/.test(token)) return null;
  return { openSource: OPEN_SOURCE.has(token.toLowerCase()), copyleft: COPYLEFT_NAME.test(token) };
}

const WORD = /[()]|[^ \t-\r()]+/g;

/**
 * Reads a whole SPDX expression; null when it is not well-formed. `found` gets
 * the first and last word of each license, its `WITH` exception included.
 */
/**
 * @param {string} entry
 * @param {(first: number, last: number) => void} [found]
 * @returns {Terms | null}
 */
function readExpression(entry, found) {
  // Lower case turns some other letters, such as the Kelvin sign, into ASCII ones.
  if (/[^!-~\s]/.test(entry)) return null;
  const tokens = entry.match(WORD) ?? [];
  let at = 0;
  /** @returns {Terms | null} */
  const one = () => {
    if (tokens[at] === "(") {
      at += 1;
      const inner = anyOf();
      return tokens[at++] === ")" ? inner : null;
    }
    const first = at;
    const license = readLicense(tokens[at++]);
    if (license === null) return null;
    if (tokens[at] !== "WITH") {
      found?.(first, first);
      return license;
    }
    at += 2;
    if (readLicense(tokens[at - 1]) === null) return null;
    found?.(first, at - 1);
    return { ...license, openSource: false };
  };
  /** @returns {Terms | null} */
  const allOf = () => {
    let left = one();
    while (left !== null && tokens[at] === "AND") {
      at += 1;
      const right = one();
      left = right && { openSource: left.openSource && right.openSource, copyleft: left.copyleft || right.copyleft };
    }
    return left;
  };
  /** @returns {Terms | null} */
  const anyOf = () => {
    let left = allOf();
    while (left !== null && tokens[at] === "OR") {
      at += 1;
      const right = allOf();
      left = right && { openSource: left.openSource && right.openSource, copyleft: left.copyleft && right.copyleft };
    }
    return left;
  };
  const terms = anyOf();
  return at === tokens.length ? terms : null;
}

const LISTED = new Map([...OSI_APPROVED_LICENSE_IDS, ...NOT_OSI_APPROVED_LICENSE_IDS].map((id) => [id.toLowerCase(), id]));
const EXCEPTIONS = new Set(LICENSE_EXCEPTION_IDS.map((id) => id.toLowerCase()));

/**
 * A declared license cut into plain text and listed licenses, each with the
 * address of its text on spdx.org. The pieces joined are the declared text. An
 * address is built from a listed identifier only; a text that is no expression,
 * or a license or exception that is not listed, stays plain text.
 */
/** @param {string} entry @returns {Array<{ text: string, href?: string }>} */
export function licenseLinkParts(entry) {
  /** @type {Array<{ text: string, href?: string }>} */
  const parts = [];
  let done = 0;
  // A longer text is no entry: it is not cut into words or read.
  if (entry.length <= MAX_BYTES) {
    const words = [...entry.matchAll(WORD)];
    /** @type {Array<[number, number]>} */
    const spans = [];
    if (readExpression(entry, (first, last) => spans.push([first, last])) !== null) {
      for (const [first, last] of spans) {
        // Some identifiers end in "+" themselves; after any other, one "+" means "or later".
        const word = words[first][0].toLowerCase();
        const id = LISTED.get(word) ?? (/[^+]\+$/.test(word) ? LISTED.get(word.slice(0, -1)) : undefined);
        if (id === undefined || (last > first && !EXCEPTIONS.has(words[last][0].toLowerCase()))) continue;
        const start = words[first].index;
        const end = words[last].index + words[last][0].length;
        parts.push({ text: entry.slice(done, start) });
        parts.push({ text: entry.slice(start, end), href: `https://spdx.org/licenses/${id}.html` });
        done = end;
      }
    }
  }
  parts.push({ text: entry.slice(done) });
  return parts;
}

/** A text that is no expression but begins with such a name and offers no choice: `GPL-3 (or later)`. */
/** @param {string} entry */
const isCopyleftText = (entry) => COPYLEFT_NAME.test(entry) && !/(?:^|[\s()])OR(?:[\s()]|$)/.test(entry);

/** A character that a person can see. */
const VISIBLE = /[^\p{Z}\p{C}\p{M}\u115F\u1160\u2800\u3164\uFFA0]/u;
const BLANK = /^[\p{Z}\p{C}]$/u;
/** Characters that are drawn as nothing and may stand between two letters. */
const INVISIBLE =
  /(?![\t-\r\u0080-\u009F])[\p{Cc}\p{Cf}\uFE00-\uFE0F\u180B-\u180F\u{E0100}-\u{E01EF}\u034F\u115F\u1160\u3164\uFFA0]/gu;

const IN_FILE = /^SEE[\s\p{Z}\p{Cf}]+LICEN[SC]E[\s\p{Z}\p{Cf}]+IN(?![\p{L}\p{N}])([^]*)$/iu;
const WHOLE_VALUE =
  /(?<![\p{L}\p{N}])(?:UNLICEN[SC]ED|SEE[\s\p{Z}\p{Cf}]+LICEN[SC]E[\s\p{Z}\p{Cf}]+IN)(?![\p{L}\p{N}])/iu;

/** Walks from both ends and copies nothing: the text may be far longer than an entry may be. */
/** @param {string} text @returns {string} */
function trimBlanks(text) {
  let start = 0;
  let end = text.length;
  while (start < end) {
    const letter = String.fromCodePoint(text.codePointAt(start) ?? 0);
    if (!BLANK.test(letter)) break;
    start += letter.length;
  }
  while (end > start) {
    // Two code units when they are one letter, else one.
    const pair = String.fromCodePoint(text.codePointAt(end - 2) ?? 0);
    const letter = end - 2 >= start && pair.length === 2 ? pair : text[end - 1];
    if (!BLANK.test(letter)) break;
    end -= letter.length;
  }
  return text.slice(start, end);
}

/** Does another text hold `UNLICENSED` or `SEE LICENSE IN` as words, also with invisible characters in them? */
/** @param {string} entry @returns {boolean} */
function holdsWholeValue(entry) {
  // The name in a `LicenseRef-...` is free: `LicenseRef-Unlicensed` is an identifier.
  const text = entry.replace(/(?:License|Document|Addition)Ref-[A-Za-z0-9.-]+/gi, "");
  return WHOLE_VALUE.test(text) || WHOLE_VALUE.test(text.replace(INVISIBLE, ""));
}

/** The text of a `license` entry as declared: a string, or the `type` of the old object form. */
/** @param {unknown} raw @returns {string | null} */
export function licenseEntryText(raw) {
  const text = raw !== null && typeof raw === "object" && !Array.isArray(raw) ? /** @type {{ type?: unknown }} */ (raw).type : raw;
  return typeof text === "string" && VISIBLE.test(text) ? text : null;
}

/** @param {unknown} raw @returns {LicenseEntryVerdict} */
export function judgeLicenseEntry(raw) {
  const text = licenseEntryText(raw);
  if (text === null) return { ok: false, reason: "no-name" };
  const entry = trimBlanks(text);
  // A character has at least one byte, so a very long text is never encoded.
  if (entry.length > MAX_BYTES || new TextEncoder().encode(entry).length > MAX_BYTES) {
    return { ok: false, reason: "too-long" };
  }
  const named = IN_FILE.exec(entry);
  if (named !== null) {
    // One file at the top level of the package, `./` in front allowed.
    const file = trimBlanks(named[1]).replace(/^\.\//, "");
    if (["", ".", ".."].includes(file) || /[/\\]/.test(file)) return { ok: false, reason: "unclear" };
    return { ok: true, class: "other", copyleft: false, text: { file } };
  }
  if (/^UNLICEN[SC]ED$/i.test(entry)) return { ok: true, class: "other", copyleft: false, text: { file: null } };
  if (holdsWholeValue(entry)) return { ok: false, reason: "unclear" };
  const terms = readExpression(entry);
  if (terms === null) return { ok: true, class: "other", copyleft: isCopyleftText(entry) };
  return { ok: true, class: terms.openSource ? "open-source" : "other", copyleft: terms.copyleft };
}

// ---------------------------------------------------------------------------
// The license files of a package: only a regular file at the top level counts.
// ---------------------------------------------------------------------------

/** The files that count as the text of an `UNLICENSED` package, in any letter case. */
const TEXT_FILES = Object.freeze(["license", "license.md", "license.txt", "copying"]);

/**
 * Names that never hold a license text, in any letter case, even when the entry
 * names them: a file of that name does not reach the installed package as it is.
 */
const RESERVED_NAMES = [
  /^package\.json$/i, // written anew by every publish
  /^manifest\.json$/i, // the envelope of an exported archive
  /^agent\.json$/i, // the old definition file, which is not shipped
  /^\.env/i, // never published
  /^\.cinatra/i, // the marker files that the app writes into a package folder
  /^\.gitignore$/i, // renamed at the installation from a registry
];

/** @param {string} name @returns {boolean} */
export function isReservedName(name) {
  return RESERVED_NAMES.some((reserved) => reserved.test(name));
}

/** One byte that is not blank, after a leading byte order mark. The text is not decoded. */
/** @param {Uint8Array} bytes @returns {boolean} */
function holdsText(bytes) {
  const marks = [[0xef, 0xbb, 0xbf], [0xff, 0xfe], [0xfe, 0xff]];
  const mark = marks.find((candidate) => candidate.every((byte, at) => bytes[at] === byte));
  return bytes.subarray(mark?.length ?? 0).some((byte) => byte > 0x20);
}

/** What to tell the author whose entry points at a license text that is not there. @param {string | null} file */
function noTextMessage(file) {
  if (file !== null && isReservedName(file)) {
    return `package.json declares "SEE LICENSE IN ${file}", but a file with that name cannot hold the license text: ` +
      "publishing or installing the package replaces it or leaves it out. " +
      "Put the text in another file, for example LICENSE.txt, and name that file.";
  }
  return file === null
    ? 'package.json declares "UNLICENSED", but the package holds no license text. ' +
        "Add a LICENSE, LICENSE.md, LICENSE.txt or COPYING file with the terms to the top level of the package."
    : `package.json declares "SEE LICENSE IN ${file}", but the top level of the package holds no such file with text in it. ` +
        "Add the file with the license text (a link does not count), or correct the name.";
}

// ---------------------------------------------------------------------------
// The SPDX-License-Identifier header of a license file, which the installation reads for a
// package without a "license" entry. It covers all 13 locked SPDX IDs.
// ---------------------------------------------------------------------------

const PERMISSIVE = new Set([
  "MIT",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "ISC",
  "Unlicense",
  "0BSD",
]);

const COPYLEFT_EXACT = new Set([
  "GPL-2.0",
  "GPL-3.0",
  "AGPL-3.0",
  "LGPL-2.1",
  "LGPL-3.0",
  "MPL-2.0",
]);

// Prefix-match for variant suffixes like -only / -or-later (e.g. GPL-3.0-only)
const COPYLEFT_PREFIXES = ["GPL-", "AGPL-", "LGPL-"];

// Recognizes multi-license SPDX expressions (AND / OR / WITH / parentheses).
// Anything matching → tier: reject / reason: multi-license.
const MULTI_LICENSE_RE = /\b(AND|OR|WITH)\b|\(|\)/;

// SPDX-License-Identifier header line in a text file.
const SPDX_HEADER_RE = /^SPDX-License-Identifier:\s*(.+)$/m;

/**
 * @typedef {{ tier: "permissive" | "copyleft", spdxId: string } | { tier: "reject", reason: "multi-license" | "unknown", message?: string }} LicenseHeaderVerdict
 * @param {string} raw
 * @returns {LicenseHeaderVerdict}
 */
function classify(raw) {
  const spdxId = raw.trim();
  if (MULTI_LICENSE_RE.test(spdxId)) {
    return { tier: "reject", reason: "multi-license" };
  }
  if (PERMISSIVE.has(spdxId)) {
    return { tier: "permissive", spdxId };
  }
  if (COPYLEFT_EXACT.has(spdxId)) {
    return { tier: "copyleft", spdxId };
  }
  // Prefix match: GPL-3.0-only, LGPL-2.1-or-later, etc.
  for (const prefix of COPYLEFT_PREFIXES) {
    if (spdxId.startsWith(prefix)) {
      return { tier: "copyleft", spdxId };
    }
  }
  // MPL-2.0+ variant (e.g. MPL-2.0-no-copyleft-exception)
  if (/^MPL-2\.0/.test(spdxId)) {
    return { tier: "copyleft", spdxId };
  }
  return { tier: "reject", reason: "unknown" };
}

/** The files read for a header, in this order; the first that has one decides. */
export const LICENSE_HEADER_FILES = Object.freeze(["LICENSE", "LICENSE.md", "COPYING", ".spdx"]);

/** How much of such a file is read. */
const LICENSE_HEADER_READ = 10 * 1024;

/** What the header of a license file says, or null without one. @param {string} content @returns {LicenseHeaderVerdict | null} */
function extractSpdxFromContent(content) {
  const match = SPDX_HEADER_RE.exec(content);
  if (!match) return null;
  const result = classify(match[1]);
  return result.tier === "reject" ? { ...result, message: NO_LICENSE_ENTRY } : result;
}

// ---------------------------------------------------------------------------
// The decision of the import of an agent file, which the check takes too.
// ---------------------------------------------------------------------------

/**
 * The names of a folder that are license files, in their order: the usual ones, the `.spdx`
 * manifest and the one that `SEE LICENSE IN <file>` names.
 *
 * @param {string[]} names
 * @param {unknown} licenseEntry
 * @returns {string[]}
 */
export function licenseFileNames(names, licenseEntry) {
  const verdict = judgeLicenseEntry(licenseEntry);
  const named = verdict.ok ? verdict.text?.file : undefined;
  return [...names].sort().filter((name) => name === ".spdx" || TEXT_FILES.includes(name.toLowerCase()) || (name === named && !isReservedName(name)));
}

/**
 * @typedef {LicenseEntryRefusal | "unknown" | "missing" | "ambiguous" | "multi-license" | "no-text" | "unreadable"} LicenseRejectReason
 * @typedef {{ tier: "permissive", spdxId: string } | { tier: "copyleft", spdxId: string } | { tier: "other", spdxId: string } | { tier: "reject", reason: LicenseRejectReason, message?: string }} LicenseDetectionResult
 */

/** @param {LicenseRejectReason} reason @param {string} message @returns {LicenseDetectionResult} */
const rejected = (reason, message) => ({ tier: "reject", reason, message });

/**
 * The license of a package, decided from its package.json and the files at its top level. It reads
 * nothing itself: it yields each read it needs, as the name of the read and the file it asks about,
 * and takes the answer back. So the import, which reads a folder, and the check, which reads a list
 * of files, take one decision from the same reads in the same order.
 *
 * @returns {Generator<[LicenseRead, string], LicenseDetectionResult, any>}
 */
function* decision() {
  // Read whole: a cut manifest does not parse, and its entry would go unjudged.
  const entry = (yield ["manifest", ""])?.license;
  if (entry !== undefined && entry !== null && entry !== "") {
    const verdict = judgeLicenseEntry(entry);
    if (!verdict.ok) return rejected(verdict.reason, LICENSE_ENTRY_REFUSALS[verdict.reason]);
    if (verdict.text) {
      const { file } = verdict.text;
      /** @type {string[]} */
      const found = [];
      for (const name of licenseFileNames(yield ["names", ""], entry)) {
        if (yield ["isFile", name]) found.push(name);
      }
      // Every file that counts is read: one that cannot be read is refused also beside a good one.
      let holds = false;
      for (const name of found) {
        const counts = file === null ? TEXT_FILES.includes(name.toLowerCase()) : name === file;
        if (counts && holdsText(yield ["bytes", name])) holds = true;
      }
      if (!holds) return rejected("no-text", noTextMessage(file));
    }
    const spdxId = (licenseEntryText(entry) ?? "").trim();
    if (verdict.copyleft) return { tier: "copyleft", spdxId };
    return { tier: verdict.class === "open-source" ? "permissive" : "other", spdxId };
  }
  // The entry is absent, null or empty: the header of a license file decides. The first file with one does.
  for (const name of LICENSE_HEADER_FILES) {
    if (!(yield ["isFile", name])) continue;
    // A byte order mark stays, as in every other reading of the file.
    const content = new TextDecoder("utf-8", { ignoreBOM: true }).decode(yield ["bytes", name]).slice(0, LICENSE_HEADER_READ);
    const found = content ? extractSpdxFromContent(content) : null;
    if (found) return found;
  }
  return rejected("missing", NO_LICENSE_ENTRY);
}

/**
 * The reads of a package: its package.json (null without one), the names at its top level, whether
 * one of them is a regular file (a link is none), and the bytes of one. A read that cannot tell throws.
 *
 * @typedef {"manifest" | "names" | "isFile" | "bytes"} LicenseRead
 * @typedef {Record<LicenseRead, (name: string) => any>} LicenseReader
 */

/** The decision from a reader that answers at once. @param {LicenseReader} reader @returns {LicenseDetectionResult} */
export function decideLicense(reader) {
  const steps = decision();
  let step = steps.next();
  while (!step.done) step = steps.next(reader[step.value[0]](step.value[1]));
  return step.value;
}

/** The decision from a reader that answers later. @param {LicenseReader} reader @returns {Promise<LicenseDetectionResult>} */
export async function decideLicenseAsync(reader) {
  const steps = decision();
  let step = steps.next();
  while (!step.done) step = steps.next(await reader[step.value[0]](step.value[1]));
  return step.value;
}
