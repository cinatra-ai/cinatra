// Judges the `license` entry of a package.json (cinatra#6986): every type of
// license is welcome, a name nobody knows included. Refused is only an entry
// that names no license, is too long, or hides `UNLICENSED` or
// `SEE LICENSE IN <file>`, which npm defines as whole values, in another text.
//
// A pure function: it reads no file. Whether the license text is there is read
// by ./license-files.ts.

import { LICENSE_EXCEPTION_IDS, NOT_OSI_APPROVED_LICENSE_IDS, OSI_APPROVED_LICENSE_IDS } from "./spdx-ids";

export type LicenseEntryRefusal = "no-name" | "too-long" | "unclear";

export type LicenseEntryVerdict =
  | {
      ok: true;
      /** "open-source" only when every license of the entry is approved by the Open Source Initiative. */
      class: "open-source" | "other";
      /**
       * No choice of the entry is free of a GPL, AGPL, LGPL or MPL-2.0 license.
       * A name that only begins like one, such as `GPL-3`, counts as one.
       */
      copyleft: boolean;
      /** Set when the terms stand in a file of the package: the one `SEE LICENSE IN` names, null for `UNLICENSED`. */
      text?: { file: string | null };
    }
  | { ok: false; reason: LicenseEntryRefusal };

/** Longest entry, in bytes. A longer text belongs in a file of the package. */
const MAX_BYTES = 255;

const VALID_ENTRY =
  'Every type of license is accepted: an SPDX expression such as "MIT" or "MIT OR Apache-2.0", the name of another license, ' +
  '"SEE LICENSE IN <file>" for a license text in a file at the top level of the package, or "UNLICENSED".';

/** What to tell the author of a package without an entry, whose license file does not decide it either. */
export const NO_LICENSE_ENTRY =
  'package.json names no license. Add a "license" entry with the name of the license, for example "MIT" or "Acme Commercial License".';

/** What to tell the author of a refused entry. */
export const LICENSE_ENTRY_REFUSALS: Readonly<Record<LicenseEntryRefusal, string>> = {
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

type Terms = { openSource: boolean; copyleft: boolean };

/** One name. A name that is not listed is another license, as it is outside an expression. */
function readLicense(token: string | undefined): Terms | null {
  if (token === undefined || /^(?:AND|OR|WITH|[()])$/.test(token)) return null;
  return { openSource: OPEN_SOURCE.has(token.toLowerCase()), copyleft: COPYLEFT_NAME.test(token) };
}

const WORD = /[()]|[^ \t-\r()]+/g;

/**
 * Reads a whole SPDX expression; null when it is not well-formed. `found` gets
 * the first and last word of each license, its `WITH` exception included.
 */
function readExpression(entry: string, found?: (first: number, last: number) => void): Terms | null {
  // Lower case turns some other letters, such as the Kelvin sign, into ASCII ones.
  if (/[^!-~\s]/.test(entry)) return null;
  const tokens = entry.match(WORD) ?? [];
  let at = 0;
  const one = (): Terms | null => {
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
  const allOf = (): Terms | null => {
    let left = one();
    while (left !== null && tokens[at] === "AND") {
      at += 1;
      const right = one();
      left = right && { openSource: left.openSource && right.openSource, copyleft: left.copyleft || right.copyleft };
    }
    return left;
  };
  const anyOf = (): Terms | null => {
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
export function licenseLinkParts(entry: string): Array<{ text: string; href?: string }> {
  const parts: Array<{ text: string; href?: string }> = [];
  let done = 0;
  // A longer text is no entry: it is not cut into words or read.
  if (entry.length <= MAX_BYTES) {
    const words = [...entry.matchAll(WORD)];
    const spans: Array<[number, number]> = [];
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
const isCopyleftText = (entry: string) => COPYLEFT_NAME.test(entry) && !/(?:^|[\s()])OR(?:[\s()]|$)/.test(entry);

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
function trimBlanks(text: string): string {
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
function holdsWholeValue(entry: string): boolean {
  // The name in a `LicenseRef-...` is free: `LicenseRef-Unlicensed` is an identifier.
  const text = entry.replace(/(?:License|Document|Addition)Ref-[A-Za-z0-9.-]+/gi, "");
  return WHOLE_VALUE.test(text) || WHOLE_VALUE.test(text.replace(INVISIBLE, ""));
}

/** The text of a `license` entry as declared: a string, or the `type` of the old object form. */
export function licenseEntryText(raw: unknown): string | null {
  const text = raw !== null && typeof raw === "object" && !Array.isArray(raw) ? (raw as { type?: unknown }).type : raw;
  return typeof text === "string" && VISIBLE.test(text) ? text : null;
}

export function judgeLicenseEntry(raw: unknown): LicenseEntryVerdict {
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
