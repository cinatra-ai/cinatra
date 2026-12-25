// Judges the `license` entry of a package.json (cinatra#6986): every type of
// license is welcome, but the entry has to say in a known form which one it is.
//
// A pure function: it reads no file, so it does not know whether the file that
// `SEE LICENSE IN <file>` names is there.

import { LICENSE_EXCEPTION_IDS, OSI_APPROVED_LICENSE_IDS, OTHER_LICENSE_IDS } from "./spdx-ids";

export type LicenseEntryRefusal = "too-long" | "unclear" | "invalid";

export type LicenseEntryVerdict =
  | {
      ok: true;
      /** "open-source" only when every license of the entry is approved by the Open Source Initiative. */
      class: "open-source" | "other";
      /** No choice of the entry is free of a GPL, AGPL, LGPL or MPL-2.0 license. */
      copyleft: boolean;
    }
  | { ok: false; reason: LicenseEntryRefusal };

/** Longest entry, in bytes. A longer text belongs in a file of the package. */
const MAX_BYTES = 255;

const VALID_ENTRY =
  'Write an SPDX expression such as "MIT" or "MIT OR Apache-2.0", "LicenseRef-<name>" for a license that is not on the SPDX list, ' +
  '"SEE LICENSE IN <file>" for a license text in a file at the top level of the package, or "UNLICENSED".';

/** What to tell the author of a refused entry. */
export const LICENSE_ENTRY_REFUSALS: Readonly<Record<LicenseEntryRefusal, string>> = {
  "too-long": `The "license" entry of package.json is longer than ${MAX_BYTES} bytes. ${VALID_ENTRY}`,
  unclear: `The "license" entry of package.json is unclear, because it is not one text. ${VALID_ENTRY}`,
  invalid: `The "license" entry of package.json is not a valid one. ${VALID_ENTRY}`,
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
  return { openSource, copyleft: /^(?:[al]?gpl-|mpl-2\.0)/.test(id) };
}

/** Reads a whole SPDX expression; null when it is not well-formed or names something unknown. */
function readExpression(entry: string): Terms | null {
  // Lower case turns some other letters, such as the Kelvin sign, into ASCII ones.
  if (/[^ -~\s]/.test(entry)) return null;
  const tokens = entry.match(/[()]|[^ \t\r\n()]+/g) ?? [];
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

/** `SEE LICENSE IN <file>`: one file at the top level of the package, `./` in front allowed. */
function namesTopLevelFile(entry: string): boolean {
  const file = /^SEE\s+LICEN[SC]E\s+IN\s+(\S.*)$/i.exec(entry)?.[1].replace(/^\.\//, "");
  return file !== undefined && !["", ".", ".."].includes(file) && !/[/\\]/.test(file);
}

export function judgeLicenseEntry(raw: unknown): LicenseEntryVerdict {
  if (typeof raw !== "string") return { ok: false, reason: "unclear" };
  const entry = raw.trim();
  // A character has at least one byte, so a very long text is never encoded.
  if (entry.length > MAX_BYTES || new TextEncoder().encode(entry).length > MAX_BYTES) {
    return { ok: false, reason: "too-long" };
  }
  if (/^UNLICEN[SC]ED$/i.test(entry) || namesTopLevelFile(entry)) {
    return { ok: true, class: "other", copyleft: false };
  }
  const terms = readExpression(entry);
  if (terms === null) return { ok: false, reason: "invalid" };
  return { ok: true, class: terms.openSource ? "open-source" : "other", copyleft: terms.copyleft };
}
