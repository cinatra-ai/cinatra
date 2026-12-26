// Judges the `license` entry of a package.json (cinatra#6986): every type of
// license is welcome, a name nobody knows included. Refused is only an entry
// that names no license, is too long, or hides `UNLICENSED` or
// `SEE LICENSE IN <file>`, which npm defines as whole values, in another text.
//
// A pure function: it reads no file, so it does not know whether the file that
// `SEE LICENSE IN <file>` names is there.

import { LICENSE_EXCEPTION_IDS, OSI_APPROVED_LICENSE_IDS, OTHER_LICENSE_IDS } from "./spdx-ids";

export type LicenseEntryRefusal = "no-name" | "too-long" | "unclear";

export type LicenseEntryVerdict =
  | {
      ok: true;
      /** "open-source" only when every license of the entry is approved by the Open Source Initiative. */
      class: "open-source" | "other";
      /**
       * An SPDX expression of which no choice is free of a GPL, AGPL, LGPL or MPL-2.0 license,
       * or one name that begins like such a license, listed or not.
       */
      copyleft: boolean;
    }
  | { ok: false; reason: LicenseEntryRefusal };

/** Longest entry, in bytes. A longer text belongs in a file of the package. */
const MAX_BYTES = 255;

const VALID_ENTRY =
  'Every type of license is accepted: an SPDX expression such as "MIT" or "MIT OR Apache-2.0", the name of another license, ' +
  '"SEE LICENSE IN <file>" for a license text in a file at the top level of the package, or "UNLICENSED".';

/** What to tell the author of a refused entry. */
export const LICENSE_ENTRY_REFUSALS: Readonly<Record<LicenseEntryRefusal, string>> = {
  "no-name": `The "license" entry of package.json does not name one license as a text. ${VALID_ENTRY}`,
  "too-long": `The "license" entry of package.json is longer than ${MAX_BYTES} bytes. ${VALID_ENTRY}`,
  unclear:
    'The "license" entry of package.json is unclear. Write "UNLICENSED" or "SEE LICENSE IN <file>" alone, without other words, ' +
    `and name the file without a folder. ${VALID_ENTRY}`,
};

// SPDX matches identifiers without regard to case, and always as a whole.
const lower = (ids: readonly string[]) => new Set(ids.map((id) => id.toLowerCase()));
const OPEN_SOURCE = lower(OSI_APPROVED_LICENSE_IDS);
const OTHER = lower(OTHER_LICENSE_IDS);
const EXCEPTIONS = lower(LICENSE_EXCEPTION_IDS);

type Terms = { openSource: boolean; copyleft: boolean };

function readLicense(token: string | undefined): Terms | null {
  if (token === undefined) return null;
  if (/^LicenseRef-[A-Za-z0-9.-]+$/i.test(token)) return { openSource: false, copyleft: false };
  let id = token.toLowerCase();
  const openSource = OPEN_SOURCE.has(id);
  if (!openSource && !OTHER.has(id)) {
    // `X+`, "or a later version", of a listed license that has no such identifier of its own.
    if (!id.endsWith("+")) return null;
    id = id.slice(0, -1);
    if (id.endsWith("+") || (!OPEN_SOURCE.has(id) && !OTHER.has(id))) return null;
  }
  return { openSource, copyleft: COPYLEFT_NAME.test(id) };
}

/** Reads a whole SPDX expression; null when it is not well-formed or names something unknown. */
function readExpression(entry: string): Terms | null {
  // Lower case turns some other letters, such as the Kelvin sign, into ASCII ones.
  if (/[^!-~\s]/.test(entry)) return null;
  const tokens = entry.match(/[()]|[^ \t-\r()]+/g) ?? [];
  let at = 0;
  const one = (): Terms | null => {
    if (tokens[at] === "(") {
      at += 1;
      const inner = anyOf();
      return tokens[at++] === ")" ? inner : null;
    }
    const license = readLicense(tokens[at++]);
    if (license === null || tokens[at] !== "WITH") return license;
    at += 2;
    return EXCEPTIONS.has((tokens[at - 1] ?? "").toLowerCase()) ? { ...license, openSource: false } : null;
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

const COPYLEFT_NAME = /^(?:[al]?gpl-|mpl-2\.0)/i;

/** One name, no choice and no combination: `GPL-3`, `GPL-v3`, `GPL-3.0-only WITH My-exception`. */
const isCopyleftName = (entry: string) => COPYLEFT_NAME.test(entry) && !/\b(?:AND|OR)\b|[()]/.test(entry);

/** A character that a person can see. */
const VISIBLE = /[^\p{Z}\p{C}\p{M}\u115F\u1160\u2800\u3164\uFFA0]/u;
const BLANK = /^[\p{Z}\p{C}]$/u;
/** Characters that are drawn as nothing and may stand between two letters. */
const INVISIBLE =
  /(?![\t-\r\u0080-\u009F])[\p{Cc}\p{Cf}\uFE00-\uFE0F\u180B-\u180F\u{E0100}-\u{E01EF}\u034F\u115F\u1160\u3164\uFFA0]/gu;

const IN_FILE = /^SEE[\s\p{Z}\p{Cf}]+LICEN[SC]E[\s\p{Z}\p{Cf}]+IN(?![\p{L}\p{N}])([^]*)$/iu;
const WHOLE_VALUE =
  /(?<![\p{L}\p{N}])(?:UNLICEN[SC]ED|SEE[\s\p{Z}\p{Cf}]+LICEN[SC]E[\s\p{Z}\p{Cf}]+IN)(?![\p{L}\p{N}])/iu;

function trimBlanks(text: string): string {
  const letters = [...text];
  let start = 0;
  let end = letters.length;
  while (start < end && BLANK.test(letters[start])) start += 1;
  while (end > start && BLANK.test(letters[end - 1])) end -= 1;
  return letters.slice(start, end).join("");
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
  } else if (!/^UNLICEN[SC]ED$/i.test(entry)) {
    if (holdsWholeValue(entry)) return { ok: false, reason: "unclear" };
    const terms = readExpression(entry);
    if (terms !== null) {
      return { ok: true, class: terms.openSource ? "open-source" : "other", copyleft: terms.copyleft };
    }
  }
  return { ok: true, class: "other", copyleft: isCopyleftName(entry) };
}
