// The license rule of a package: it names a license, of any type, and the
// terms it points to can be read. Only a MISSING declaration is a finding; an
// unknown identifier, a free name or a short sentence passes. A list of known
// identifiers may sort a license into a class; it never decides acceptance.
//
// `UNLICENSED` and `SEE LICENSE IN <file>` name no license of their own. Each
// counts only when it is the whole declaration; it is never split at AND or OR.
// `<file>` is taken whole and is a plain file name at the top level of the
// package, as npm describes it.

/** Longest declaration in bytes; a longer text belongs in a file. */
const MAX_BYTES = 255;
/** The files that hold the terms of an `UNLICENSED` package (compared without regard to case). */
const TEXT_FILES = ["license", "license.md", "license.txt", "copying"];
/** Files that are never the license text, also when the declaration names them. */
const NEVER_TEXT = /^(?:\.env.*|package\.json|manifest\.json|agent\.json)$/is;
const MAX_TEXT_BYTES = 1024 * 1024;

const IN_FILE = /^SEE[\s\p{Z}\p{Cf}]+LICEN[SC]E[\s\p{Z}\p{Cf}]+IN(?![\p{L}\p{N}])(.*)$/isu;
const UNLICENSED = /^UNLICEN[SC]ED$/i;
/** One of the two whole values as words inside another text. */
const WHOLE_VALUE_INSIDE = /(?<![\p{L}\p{N}])(?:UNLICEN[SC]ED|SEE[\s\p{Z}\p{Cf}]+LICEN[SC]E[\s\p{Z}\p{Cf}]+IN)(?![\p{L}\p{N}])/iu;
/** The name in an SPDX `LicenseRef-` is free: `LicenseRef-Unlicensed` is an identifier. */
const SPDX_REFERENCE = /(?:License|Document|Addition)Ref-[A-Za-z0-9.-]+/gi;
/** Characters that are drawn as nothing and may stand between two letters. */
const INVISIBLE = /[\p{Cf}\x00-\x08\x0E-\x1F\x7F\u034F\u115F\u1160\u180B-\u180F\u3164\uFE00-\uFE0F\uFFA0\u{E0100}-\u{E01EF}]+/gu;
/** A character that a person can see. */
const VISIBLE = /[^\p{Z}\p{C}\p{M}\u115F\u1160\u2800\u3164\uFFA0]/u;
const BLANK = /^[\p{Z}\p{C}]$/u;

function trim(text) {
  const chars = [...text];
  let start = 0;
  let end = chars.length;
  while (start < end && BLANK.test(chars[start])) start += 1;
  while (end > start && BLANK.test(chars[end - 1])) end -= 1;
  return chars.slice(start, end).join("");
}

/**
 * `{ kind: "unlicensed" }`, `{ kind: "see-file", file }` or
 * `{ kind: "unclear", why }` for a declaration that holds one of the two whole
 * values; null for any other value. `why` is "folder" (the file is not a plain
 * name), "no-file" (no file is named) or "mixed" (a whole value inside another
 * text).
 */
export function readLicenseMarker(declaration) {
  if (typeof declaration !== "string") return null;
  const text = trim(declaration);
  const named = IN_FILE.exec(text)?.[1];
  if (named !== undefined) {
    const file = trim(named).replace(/^\.\//, "");
    if (file === "") return { kind: "unclear", why: "no-file" };
    return file === "." || file === ".." || file.includes("/") || file.includes("\\") ? { kind: "unclear", why: "folder" } : { kind: "see-file", file };
  }
  if (UNLICENSED.test(text)) return { kind: "unlicensed" };
  let words = text.replace(SPDX_REFERENCE, "");
  words += `\n${words.replace(INVISIBLE, "")}`;
  return WHOLE_VALUE_INSIDE.test(words) ? { kind: "unclear", why: "mixed" } : null;
}

/** The name an entry of the declaration holds, "" when it names none. */
function licenseName(entry) {
  const name = entry !== null && typeof entry === "object" ? entry.type : entry;
  return typeof name === "string" && VISIBLE.test(name) ? trim(name) : "";
}

/** Whether the bytes hold anything that is not blank, after a byte order mark. */
function hasText(bytes) {
  let at = 0;
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) at = 3;
  else if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)) at = 2;
  for (; at < bytes.length; at += 1) if (bytes[at] > 0x20) return true;
  return false;
}

const UNCLEAR = {
  folder: `The license is unclear: "SEE LICENSE IN <file>" takes a plain file name at the top level of the package, not a name with a folder.`,
  "no-file": `The license is unclear: "SEE LICENSE IN" names no file. Name one file at the top level of the package.`,
  mixed: `The license is unclear: "UNLICENSED" and "SEE LICENSE IN <file>" count only when one of them is the whole "license" text.`,
};

const finding = (rule, detail) => [{ rule, file: "package.json", detail }];

/**
 * The finding about the license declaration, as a list of at most one.
 * `published` are the files of the published package, `readBytes(path)` gives
 * the content of one of them. Whether a finding refuses is the setting of the
 * caller.
 */
export function licenseDeclarationFindings(pkg, published, readBytes) {
  const raw = pkg?.license ?? pkg?.licenses ?? null;
  const names = (Array.isArray(raw) ? raw : [raw]).map(licenseName);
  if (names.every((name) => name === "")) {
    return finding("manifest.license-missing", `The package names no license. Add a "license" field to package.json; every type of license is accepted.`);
  }
  if (Array.isArray(raw)) {
    return finding("manifest.license-list", `The license is a list. Write it as one text in the "license" field, for example "MIT OR ISC".`);
  }
  const [name] = names;
  if (new TextEncoder().encode(name).length > MAX_BYTES) {
    return finding("manifest.license-too-long", `The "license" field is longer than ${MAX_BYTES} bytes. Put the license text in a file of the package and declare "SEE LICENSE IN <file>".`);
  }

  const marker = readLicenseMarker(name);
  if (marker === null) return [];
  if (marker.kind === "unclear") return finding("manifest.license-unclear", UNCLEAR[marker.why]);

  // The terms of UNLICENSED or of the named file, in a file that the package publishes.
  const file = marker.kind === "see-file" ? marker.file : null;
  const candidates = published.filter((path) => (file === null ? TEXT_FILES.includes(path.toLowerCase()) : path === file && !NEVER_TEXT.test(path)));
  const contents = candidates.map((path) => readBytes(path));
  if (contents.some((bytes) => bytes.length <= MAX_TEXT_BYTES && hasText(bytes))) return [];
  if (contents.some((bytes) => bytes.length > MAX_TEXT_BYTES)) {
    return finding("manifest.license-file-too-large", "The file with the license text is larger than 1 MiB. Shorten it, so that the terms can be read.");
  }
  return finding(
    "manifest.license-file-missing",
    file === null
      ? `"license" says "${name}", but the package holds no license text. Add a LICENSE, LICENSE.md, LICENSE.txt or COPYING file at its top level.`
      : `"license" says "${name}", but the package holds no file of that name with text in it at its top level.`,
  );
}
