// SPDX license detection.
//
// The `license` entry of package.json is judged by `judgeLicenseEntry`
// (./license-entry.ts): every type of license passes, a name nobody knows
// included. The rules below are for a package WITHOUT that entry,
// whose SPDX-License-Identifier header is read:
// Permissive (pass): MIT, Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC, Unlicense, 0BSD
// Copyleft (warn + acknowledge): GPL-2.0, GPL-3.0, AGPL-3.0, LGPL-2.1, LGPL-3.0, MPL-2.0
//   plus prefix variants: GPL-*, AGPL-*, LGPL-*, MPL-2.0*
// Unknown / missing / ambiguous / multi-license → reject
// No legal inference. No per-file scanning. Sources checked in this order:
//   1. package.json#license field
//   2. LICENSE / LICENSE.md / COPYING with SPDX-License-Identifier header
//   3. .spdx manifest with SPDX-License-Identifier header

import { join } from "node:path";
import { judgeLicenseEntry, LICENSE_ENTRY_REFUSALS, licenseEntryText, NO_LICENSE_ENTRY, type LicenseEntryRefusal } from "./license-entry";
import {
  holdsLicenseText,
  isRegularFile,
  isReservedName,
  LicenseFileUnreadableError,
  readLicenseFile,
  readPackageManifest,
} from "./license-files";

export { licenseEntryText };

// ---------------------------------------------------------------------------
// LicenseDetectionResult — discriminated union for the tiers.
// ---------------------------------------------------------------------------

export type LicenseRejectReason = "unknown" | "missing" | "ambiguous" | "multi-license" | "no-text" | "unreadable" | LicenseEntryRefusal;

export type LicenseDetectionResult =
  | { tier: "permissive"; spdxId: string }
  | { tier: "copyleft"; spdxId: string }
  | { tier: "other"; spdxId: string }
  | { tier: "reject"; reason: LicenseRejectReason; message?: string };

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

// Recognizes multi-license SPDX expressions (AND / OR / WITH / parentheses).
// Anything matching → tier: reject / reason: multi-license.
const MULTI_LICENSE_RE = /\b(AND|OR|WITH)\b|\(|\)/;

// SPDX-License-Identifier header line in a text file.
const SPDX_HEADER_RE = /^SPDX-License-Identifier:\s*(.+)$/m;

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function classify(raw: string): LicenseDetectionResult {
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

async function tryReadFile(packageDir: string, fileName: string): Promise<string | null> {
  // A link is not read: the publishers ship none.
  if (!(await isRegularFile(join(/* turbopackIgnore: true */ packageDir, fileName)))) return null;
  // Truncate to first 10KB to guard against large LICENSE files.
  return (await readLicenseFile(packageDir, fileName)).toString("utf8").slice(0, 10 * 1024);
}

function noTextMessage(file: string | null): string {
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

function extractSpdxFromContent(content: string): LicenseDetectionResult | null {
  const match = SPDX_HEADER_RE.exec(content);
  if (!match) return null;
  const result = classify(match[1]);
  return result.tier === "reject" ? { ...result, message: NO_LICENSE_ENTRY } : result;
}

/**
 * The verdict of the header of one license text, whatever the file is called; null
 * without a header. For a publisher that judges exactly the file it ships. A byte
 * order mark is left out of the judging.
 */
export function judgeLicenseHeader(content: string): LicenseDetectionResult | null {
  return extractSpdxFromContent(content.replace(/^\uFEFF+/, ""));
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
 *   - permissive: open source, no acknowledgement asked
 *   - copyleft: requires explicit acknowledgement before publish; an expression
 *     only when none of its choices is free of a copyleft license
 *   - other: declared, not open source (source-available, commercial, own text)
 *   - reject: no license, an entry that `judgeLicenseEntry` refuses, or a file
 *     among the sources that is there and cannot be read
 */
export async function detectSpdxLicense(packageDir: string): Promise<LicenseDetectionResult> {
  try {
    return await detectFromSources(packageDir);
  } catch (error) {
    if (error instanceof LicenseFileUnreadableError) return { tier: "reject", reason: "unreadable", message: error.message };
    throw error;
  }
}

async function detectFromSources(packageDir: string): Promise<LicenseDetectionResult> {
  // ---------------------------------------------------------------------------
  // Source 1: package.json#license
  // ---------------------------------------------------------------------------
  // Read whole: a cut manifest does not parse, and its entry would go unjudged.
  const entry = (await readPackageManifest(packageDir))?.license;
  if (entry !== undefined && entry !== null && entry !== "") {
    const verdict = judgeLicenseEntry(entry);
    if (!verdict.ok) {
      return { tier: "reject", reason: verdict.reason, message: LICENSE_ENTRY_REFUSALS[verdict.reason] };
    }
    if (verdict.text && !(await holdsLicenseText(packageDir, entry, verdict.text.file))) {
      return { tier: "reject", reason: "no-text", message: noTextMessage(verdict.text.file) };
    }
    const spdxId = (licenseEntryText(entry) ?? "").trim();
    if (verdict.copyleft) return { tier: "copyleft", spdxId };
    return { tier: verdict.class === "open-source" ? "permissive" : "other", spdxId };
  }
  // license field absent, null or empty — fall through to file sources.

  // ---------------------------------------------------------------------------
  // Source 2: LICENSE / LICENSE.md / COPYING with SPDX header
  // ---------------------------------------------------------------------------
  for (const fileName of ["LICENSE", "LICENSE.md", "COPYING"]) {
    const content = await tryReadFile(packageDir, fileName);
    if (content) {
      const result = extractSpdxFromContent(content);
      if (result) return result;
      // File present but no SPDX header — continue to next candidate.
    }
  }

  // ---------------------------------------------------------------------------
  // Source 3: .spdx manifest
  // ---------------------------------------------------------------------------
  const spdxContent = await tryReadFile(packageDir, ".spdx");
  if (spdxContent) {
    const result = extractSpdxFromContent(spdxContent);
    if (result) return result;
  }

  // No source found.
  return { tier: "reject", reason: "missing", message: NO_LICENSE_ENTRY };
}

// ---------------------------------------------------------------------------
// LicenseDetectionRejectedError — thrown when license detection returns reject tier.
// Exported so wiring call sites (mcp/handlers.ts, import-agent-core.ts) can
// catch this specifically without re-running detection.
// ---------------------------------------------------------------------------

export class LicenseDetectionRejectedError extends Error {
  readonly code = "LICENSE_DETECTION_REJECTED";
  constructor(public readonly reason: LicenseRejectReason, message?: string) {
    super(
      message ?? (reason in LICENSE_ENTRY_REFUSALS
        ? LICENSE_ENTRY_REFUSALS[reason as LicenseEntryRefusal]
        : `License could not be determined (${reason}). Clarify the license upstream or use a different package.`),
    );
    this.name = "LicenseDetectionRejectedError";
  }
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
