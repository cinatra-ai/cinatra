// SPDX license detection.
//
// The decision is `decideLicenseAsync` (../check/src/license-entry.mjs), which the
// check of a package takes too (cinatra#7704); this file reads the folder for it.
// The `license` entry of package.json is judged by `judgeLicenseEntry`: every type
// of license passes, a name nobody knows included. The rules below are for a package
// WITHOUT that entry, whose SPDX-License-Identifier header is read:
// Permissive (pass): MIT, Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC, Unlicense, 0BSD
// Copyleft (warn + acknowledge): GPL-2.0, GPL-3.0, AGPL-3.0, LGPL-2.1, LGPL-3.0, MPL-2.0
//   plus prefix variants: GPL-*, AGPL-*, LGPL-*, MPL-2.0*
// Unknown / missing / ambiguous / multi-license → reject
// No legal inference. No per-file scanning. Sources checked in this order:
//   1. package.json#license field
//   2. LICENSE / LICENSE.md / COPYING with SPDX-License-Identifier header
//   3. .spdx manifest with SPDX-License-Identifier header

import { join } from "node:path";
import {
  decideLicenseAsync,
  LICENSE_ENTRY_REFUSALS,
  type LicenseDetectionResult,
  type LicenseEntryRefusal,
  type LicenseRejectReason,
} from "../check/src/license-entry.mjs";
import {
  isRegularFile,
  LicenseFileUnreadableError,
  listFolderNames,
  readLicenseFile,
  readPackageManifest,
} from "./license-files";

export { judgeLicenseEntry, licenseEntryText } from "../check/src/license-entry.mjs";
export type { LicenseDetectionResult, LicenseRejectReason } from "../check/src/license-entry.mjs";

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
    return await decideLicenseAsync({
      manifest: () => readPackageManifest(packageDir),
      names: () => listFolderNames(packageDir),
      // A link is not read: the publishers ship none.
      isFile: (name) => isRegularFile(join(/* turbopackIgnore: true */ packageDir, name)),
      bytes: (name) => readLicenseFile(packageDir, name),
    });
  } catch (error) {
    if (error instanceof LicenseFileUnreadableError) return { tier: "reject", reason: "unreadable", message: error.message };
    throw error;
  }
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
