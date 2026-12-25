// SPDX license detection.
// Permissive (pass): MIT, Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC, Unlicense, 0BSD
// Copyleft (warn + acknowledge): GPL-2.0, GPL-3.0, AGPL-3.0, LGPL-2.1, LGPL-3.0, MPL-2.0
//   plus prefix variants: GPL-*, AGPL-*, LGPL-*, MPL-2.0*
// Any other declared license (source-available, freeware, commercial, custom
//   text) passes as declared; only a MISSING license is rejected (cinatra#6986).
// An SPDX expression needs the acknowledgement when every choice in it includes
//   a copyleft license. A text that does not parse as one is a custom license.
// UNLICENSED and SEE LICENSE IN <file> need the license text in the package.
// No legal inference. No per-file scanning. Sources checked in this order:
//   1. package.json#license field
//   2. LICENSE / LICENSE.md / COPYING with SPDX-License-Identifier header
//   3. .spdx manifest with SPDX-License-Identifier header

import { lstat, readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  hasVisibleText,
  isUnlicensed,
  licenseFileNamedBy,
  licenseTextFileNames,
  MAX_LICENSE_DECLARATION_LENGTH,
  MAX_PACKAGE_JSON_BYTES,
  PACKAGE_JSON_TOO_LARGE,
  readDeclaredLicense,
} from "@cinatra-ai/extension-types";

// ---------------------------------------------------------------------------
// LicenseDetectionResult — discriminated union for the tiers.
// ---------------------------------------------------------------------------

export type LicenseDetectionResult =
  | { tier: "permissive"; spdxId: string }
  | { tier: "copyleft"; spdxId: string }
  /**
   * Declared, but not a license this list knows: `license` is the text as declared.
   * `unclear`: it is too long, or holds UNLICENSED or SEE LICENSE IN inside another text.
   */
  | { tier: "declared"; license: string; unclear?: true }
  | LicenseRejection;

export type LicenseRejection =
  | { tier: "reject"; reason: "missing" }
  | { tier: "reject"; reason: "manifest-too-large" }
  /** `file` is the file a SEE LICENSE IN declaration names, or null when it names none that may be read. */
  | { tier: "reject"; reason: "text-missing"; license: string; file?: string | null }
  | { tier: "reject"; reason: "text-too-large"; license: string; file: string };

// ---------------------------------------------------------------------------
// Static maps — zero deps; covers all 13 locked SPDX IDs.
// ---------------------------------------------------------------------------

const PERMISSIVE = new Set<string>([
  "MIT",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "ISC",
  "Unlicense",
  "0BSD",
]);

const COPYLEFT_EXACT = new Set<string>([
  "GPL-2.0",
  "GPL-3.0",
  "AGPL-3.0",
  "LGPL-2.1",
  "LGPL-3.0",
  "MPL-2.0",
]);

// Prefix-match for variant suffixes like -only / -or-later (e.g. GPL-3.0-only)
const COPYLEFT_PREFIXES = ["GPL-", "AGPL-", "LGPL-"];

// The operators and parentheses of an SPDX license expression.
const EXPRESSION_RE = /\b(AND|OR|WITH|and|or|with)\b|\(|\)/;
const EXPRESSION_ID_RE = /^(?:DocumentRef-[A-Za-z0-9.-]+:)?[A-Za-z0-9][A-Za-z0-9.-]*\+?$/;

// Starts the header line of a license file; the identifier stands on the same line.
const SPDX_HEADER = "SPDX-License-Identifier:";

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

type Terms = "permissive" | "copyleft" | "other";

// SPDX identifiers are compared without regard to case.
const lower = (ids: Iterable<string>) => new Set([...ids].map((id) => id.toLowerCase()));
const PERMISSIVE_IDS = lower(PERMISSIVE);
const COPYLEFT_IDS = lower(COPYLEFT_EXACT);

function termsOfId(raw: string): Terms {
  const id = raw.toLowerCase();
  if (PERMISSIVE_IDS.has(id)) return "permissive";
  if (COPYLEFT_IDS.has(id)) return "copyleft";
  // Prefix match: GPL-3.0-only, LGPL-2.1-or-later, etc.
  if (COPYLEFT_PREFIXES.some((prefix) => id.startsWith(prefix.toLowerCase()))) return "copyleft";
  // MPL-2.0+ variant (e.g. MPL-2.0-no-copyleft-exception)
  return id.startsWith("mpl-2.0") ? "copyleft" : "other";
}

/** The words and parentheses of a declaration. */
const tokensOf = (text: string) => text.split(/([\s()])/).filter((token) => token.trim() !== "");

/** Does another text hold UNLICENSED or SEE LICENSE IN as words? There they say nothing certain. "Unlicense" is a license of its own. */
function holdsWholeValue(text: string): boolean {
  const words = text
    .toLowerCase()
    .split(/[^\p{L}\p{N}_.-]/u)
    .filter((word) => word !== "")
    .map((word) => word.split(".")[0]);
  return words.some(
    (word, at) =>
      isUnlicensed(word) || (word === "see" && ["license", "licence"].includes(words[at + 1]) && words[at + 2] === "in"),
  );
}

/**
 * The terms of an SPDX expression, or null when the text does not parse as one.
 * AND: copyleft when one side is. OR: copyleft only when every side is.
 */
function termsOfExpression(text: string): Terms | null {
  const tokens = tokensOf(text);
  let at = 0;
  const operator = (name: string) => (tokens[at] === name || tokens[at] === name.toLowerCase()) && ++at > 0;
  const id = (): string | null => {
    const token = tokens[at];
    if (token === undefined || !EXPRESSION_ID_RE.test(token) || /^(?:and|or|with)$/i.test(token)) return null;
    at++;
    return token;
  };
  const unit = (): Terms | null => {
    if (tokens[at] === "(") {
      at++;
      const inner = either();
      return inner !== null && tokens[at++] === ")" ? inner : null;
    }
    const license = id();
    if (license === null || (operator("WITH") && id() === null)) return null;
    return termsOfId(license);
  };
  const chain = (name: string, next: () => Terms | null, join: (all: Terms[]) => Terms) => (): Terms | null => {
    const all: Terms[] = [];
    do {
      const terms = next();
      if (terms === null) return null;
      all.push(terms);
    } while (operator(name));
    return join(all);
  };
  const both = chain("AND", unit, (all) =>
    all.includes("copyleft") ? "copyleft" : all.includes("other") ? "other" : "permissive",
  );
  const either: () => Terms | null = chain("OR", both, (all) =>
    all.includes("permissive") ? "permissive" : all.includes("other") ? "other" : "copyleft",
  );
  const terms = either();
  return terms !== null && at === tokens.length ? terms : null;
}

function classify(spdxId: string): LicenseDetectionResult {
  const plain = spdxId.replace(/\p{Default_Ignorable_Code_Point}/gu, ""); // judged as a person sees it
  const tooLong = spdxId.length > MAX_LICENSE_DECLARATION_LENGTH;
  if (tooLong || holdsWholeValue(plain)) {
    // Never split to find a file. It passes with a warning; a copyleft license in it still asks for the acknowledgement.
    const why = tooLong
      ? `it is longer than ${MAX_LICENSE_DECLARATION_LENGTH} characters`
      : "it holds UNLICENSED or SEE LICENSE IN inside another text";
    console.warn(`[license-detection] The declared license ${JSON.stringify(spdxId.slice(0, 80))} is unclear: ${why}.`);
    const copyleft = tokensOf(plain).some((word) => termsOfId(word) === "copyleft");
    return copyleft ? { tier: "copyleft", spdxId: spdxId.slice(0, MAX_LICENSE_DECLARATION_LENGTH) } : { tier: "declared", license: spdxId, unclear: true };
  }
  const terms = EXPRESSION_RE.test(plain) ? termsOfExpression(plain) : termsOfId(plain);
  return terms === "permissive" || terms === "copyleft"
    ? { tier: terms, spdxId }
    : { tier: "declared", license: spdxId };
}

/** A license text above this size is refused, not accepted unread. */
const MAX_LICENSE_TEXT_BYTES = 1024 * 1024;

function decodeText(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes); // a text in an old encoding is a text
  }
}

/** Why a declaration that points at a license text is refused, or null when the package holds that text at its root. */
async function missingText(packageDir: string, license: string): Promise<LicenseRejection | null> {
  const named = licenseFileNamedBy(license);
  const rootNames = await readdir(packageDir).catch(() => [] as string[]);
  const files = named === undefined ? licenseTextFileNames(rootNames) : rootNames.filter((name) => name === named);
  let tooLarge: string | undefined;
  for (const file of files) {
    const info = await lstat(join(packageDir, file));
    if (!info.isFile()) continue; // a symlink is never shipped, so it is no license text
    if (info.size > MAX_LICENSE_TEXT_BYTES) tooLarge = file;
    else if (hasVisibleText(decodeText(await readFile(join(packageDir, file))))) return null;
  }
  if (tooLarge !== undefined) return { tier: "reject", reason: "text-too-large", license, file: tooLarge };
  return { tier: "reject", reason: "text-missing", license, ...(named !== undefined ? { file: named } : {}) };
}

/** The license as declared; a declaration that points at a text needs that text in the package. */
async function classifyDeclared(packageDir: string, license: string): Promise<LicenseDetectionResult> {
  if (licenseFileNamedBy(license) === undefined && !isUnlicensed(license)) return classify(license);
  return (await missingText(packageDir, license)) ?? { tier: "declared", license };
}

async function tryReadFile(filePath: string): Promise<string | null> {
  try {
    // Read the file; truncate to first 10KB to guard against large LICENSE files.
    const content = await readFile(filePath, "utf8");
    if (content.length <= 10 * 1024) return content;
    const head = content.slice(0, 10 * 1024);
    return head.slice(0, head.lastIndexOf("\n") + 1); // never half a line: "MIT AND GPL-3.0" must not read as "MIT"
  } catch {
    return null;
  }
}

/**
 * The license the header line of a license file names, or null when it has
 * none. Every identifier in it must be a known one: a header never declares a
 * custom license, UNLICENSED or SEE LICENSE IN.
 */
function licenseOfHeader(content: string): LicenseDetectionResult | null {
  const line = content.split(/[\r\n]/).find((candidate) => candidate.startsWith(SPDX_HEADER));
  if (line === undefined) return null;
  const spdxId = line.slice(SPDX_HEADER.length).trim();
  const known = tokensOf(spdxId).every((token) => ["(", ")", "and", "or"].includes(token.toLowerCase()) || termsOfId(token) !== "other");
  const terms = known && spdxId.length <= MAX_LICENSE_DECLARATION_LENGTH ? termsOfExpression(spdxId) : null;
  return terms === "permissive" || terms === "copyleft" ? { tier: terms, spdxId } : { tier: "reject", reason: "missing" };
}

// ---------------------------------------------------------------------------
// detectSpdxLicense — main export
// ---------------------------------------------------------------------------

/**
 * Conservative SPDX license detection for an unpacked package directory.
 *
 * Sources checked in order (first hit wins):
 *   1. package.json#license
 *   2. LICENSE / LICENSE.md / COPYING with SPDX-License-Identifier header
 *   3. .spdx manifest with SPDX-License-Identifier header
 *
 * Returns LicenseDetectionResult discriminated by tier:
 *   - permissive: safe to proceed
 *   - copyleft: requires explicit acknowledgement before publish
 *   - declared: any other license, carried as declared; safe to proceed
 *   - reject: no license, or a declaration whose license text is not in the package
 */
export async function detectSpdxLicense(packageDir: string): Promise<LicenseDetectionResult> {
  // ---------------------------------------------------------------------------
  // Source 1: package.json#license
  // ---------------------------------------------------------------------------
  const packageJsonPath = join(packageDir, "package.json");
  const packageJsonSize = await stat(packageJsonPath).then((info) => info.size, () => 0);
  if (packageJsonSize > MAX_PACKAGE_JSON_BYTES) return { tier: "reject", reason: "manifest-too-large" };
  const packageJsonContent = await readFile(packageJsonPath, "utf8").catch(() => null);
  if (packageJsonContent) {
    try {
      const declared = readDeclaredLicense(JSON.parse(packageJsonContent));
      if (declared !== "") return await classifyDeclared(packageDir, declared);
      // No license declared — fall through to file sources.
    } catch {
      // Malformed package.json — fall through.
    }
  }

  // ---------------------------------------------------------------------------
  // Source 2: LICENSE / LICENSE.md / COPYING with SPDX header
  // ---------------------------------------------------------------------------
  for (const fileName of ["LICENSE", "LICENSE.md", "COPYING"]) {
    const content = await tryReadFile(join(/* turbopackIgnore: true */ packageDir, fileName));
    if (content) {
      const result = licenseOfHeader(content);
      if (result) return result;
      // File present but no SPDX header — continue to next candidate.
    }
  }

  // ---------------------------------------------------------------------------
  // Source 3: .spdx manifest
  // ---------------------------------------------------------------------------
  const spdxContent = await tryReadFile(join(packageDir, ".spdx"));
  if (spdxContent) {
    const result = licenseOfHeader(spdxContent);
    if (result) return result;
  }

  // No source found.
  return { tier: "reject", reason: "missing" };
}

// ---------------------------------------------------------------------------
// LicenseDetectionRejectedError — thrown when license detection returns reject tier.
// Exported so wiring call sites (mcp/handlers.ts, import-agent-core.ts) can
// catch this specifically without re-running detection.
// ---------------------------------------------------------------------------

export class LicenseDetectionRejectedError extends Error {
  readonly code = "LICENSE_DETECTION_REJECTED";
  readonly reason: LicenseRejection["reason"];
  constructor(rejection: LicenseRejection) {
    super(licenseRejectionMessage(rejection));
    this.name = "LicenseDetectionRejectedError";
    this.reason = rejection.reason;
  }
}

function licenseRejectionMessage(rejection: LicenseRejection): string {
  if (rejection.reason === "missing") {
    return 'The package names no license. Add a "license" field to package.json. Every type of license is accepted: an SPDX identifier such as "MIT", the name of another license, "SEE LICENSE IN <file>" for a text of your own, or "UNLICENSED" with a LICENSE file.';
  }
  if (rejection.reason === "manifest-too-large") {
    return PACKAGE_JSON_TOO_LARGE;
  }
  if (rejection.reason === "text-too-large") {
    return `The license file "${rejection.file}" is larger than 1 MiB. Put the license text in a smaller file.`;
  }
  if (rejection.file === undefined) {
    return `The package declares "${rejection.license}", but holds no license text. Add a LICENSE, LICENSE.md, LICENSE.txt or COPYING file with the terms.`;
  }
  return rejection.file === null
    ? `The package declares "${rejection.license}", which names no license file. Name a file at the top level of the package, without a folder.`
    : `The package declares "${rejection.license}", but the package holds no file "${rejection.file}" with text in it at its top level. Add the file, or correct the name.`;
}

/**
 * Why a road that cannot ask for the copyleft acknowledgement refuses this
 * license, or null when it passes.
 */
export function licenseRefusalWithoutAcknowledgement(license: LicenseDetectionResult): string | null {
  if (license.tier === "reject") return licenseRejectionMessage(license);
  if (license.tier !== "copyleft") return null;
  return `The copyleft license ${license.spdxId} requires an explicit acknowledgement, which cannot be given here. Declare a license that requires none.`;
}

// ---------------------------------------------------------------------------
// LicenseAcknowledgementRequiredError — thrown when copyleft tier detected but
// the caller has not yet passed licenseAcknowledged: true.
// ---------------------------------------------------------------------------

export class LicenseAcknowledgementRequiredError extends Error {
  readonly code = "LICENSE_ACKNOWLEDGEMENT_REQUIRED";
  constructor(public readonly spdxId: string) {
    super(
      `Copyleft license ${spdxId} requires explicit acknowledgement before publishing.`,
    );
    this.name = "LicenseAcknowledgementRequiredError";
  }
}
