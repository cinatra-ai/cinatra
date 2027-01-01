// Check for a named license and any required file. We do not judge whether
// the expression is valid or inspect the file beyond checking for non-blank text.
// For an agent the check also says what the import of an agent file refuses, by
// the functions that import uses (./license-entry.mjs).

import {
  extractSpdxFromContent,
  holdsText,
  isReservedName,
  judgeLicenseEntry,
  LICENSE_ENTRY_REFUSALS,
  LICENSE_HEADER_FILES,
  LICENSE_HEADER_READ,
  NO_LICENSE_ENTRY,
  noTextMessage,
  TEXT_FILES,
} from "./license-entry.mjs";

export const LICENSE_DECLARATION_RULES = Object.freeze(["manifest.license-list", "manifest.license-missing", "manifest.license-file-missing", "manifest.license-entry-refused"]);

const REFERENCE = /^see\s+licen[cs]e\s+in(?:\s+|$)([^]*)$/i;

function licenseText(entry) {
  const text = typeof entry === "string" ? entry : entry?.type;
  return typeof text === "string" ? text.trim() : "";
}

/** The file at the top level that `license` names ("SEE LICENSE IN <file>"), or null. */
export function namedLicenseFile(pkg) {
  const reference = REFERENCE.exec(licenseText(pkg?.license ?? pkg?.licenses));
  if (!reference) return null;
  const name = reference[1].replace(/^\.\//, "");
  return name && !name.includes("/") && !/^(?:\.env|(?:package|manifest|agent)\.json$)/i.test(name) ? name : null;
}

/** Whether the old field `licenses` names a license, as one text or as a list. */
const namesOldLicense = (old) => (Array.isArray(old) ? old.some(licenseText) : licenseText(old) !== "");

/**
 * The findings about the license entry of `pkg`. `paths` are the files of the package;
 * `readBytes` is the one way a file of it is read, and gives its bytes.
 */
export function licenseDeclarationFindings(pkg, paths, readBytes) {
  const bytesOf = (path) => Buffer.from(readBytes(path));
  const readText = (path) => bytesOf(path).toString("utf8");
  const found = declarationFindings(pkg, paths, readText);
  return pkg?.cinatra?.kind === "agent" ? agentImportFindings(pkg, paths, readText, bytesOf, found) : found;
}

/** What the header of the first license file that has one says, as the import reads it. */
function headerAccepts(paths, readText) {
  for (const name of LICENSE_HEADER_FILES) {
    if (!paths.includes(name)) continue;
    const verdict = extractSpdxFromContent(readText(name).slice(0, LICENSE_HEADER_READ));
    if (verdict) return verdict.tier !== "reject";
  }
  return false;
}

/**
 * What the import of an agent file refuses (`detectSpdxLicense`,
 * packages/extensions/src/license-detection.ts). `found` are the findings of the
 * rules of every kind, which stand where they say why.
 */
function agentImportFindings(pkg, paths, readText, bytesOf, found) {
  const refused = (rule, detail) => [{ rule, file: "package.json", detail: `The import of an agent file refuses this package. ${detail}` }];
  const entry = pkg.license;
  if (entry === undefined || entry === null || entry === "") {
    // Without "license" the import reads only the header of a license file, not the old field
    // "licenses". So a header it accepts answers what the rules say about that field. A package
    // that names no license in either field is still asked for one.
    if (headerAccepts(paths, readText)) return namesOldLicense(pkg.licenses) ? [] : found;
    return found.length > 0 ? found : refused("manifest.license-missing", NO_LICENSE_ENTRY);
  }
  const verdict = judgeLicenseEntry(entry);
  if (!verdict.ok) {
    if (found.some((finding) => finding.rule !== "manifest.license-file-missing")) return found;
    return refused("manifest.license-entry-refused", LICENSE_ENTRY_REFUSALS[verdict.reason]);
  }
  if (!verdict.text) return [];
  const { file } = verdict.text;
  const counts = file === null ? (path) => TEXT_FILES.includes(path.toLowerCase()) : (path) => path === file && !isReservedName(path);
  if (paths.some((path) => counts(path) && holdsText(bytesOf(path)))) return [];
  return refused("manifest.license-file-missing", noTextMessage(file));
}

/** The rules of a package of every kind. */
function declarationFindings(pkg, paths, readText) {
  const declaration = pkg.license ?? pkg.licenses;
  const finding = (rule, detail) => [{ rule, file: "package.json", detail }];
  if (Array.isArray(declaration) && declaration.some(licenseText)) {
    return finding("manifest.license-list", 'Write the license as one text, for example "MIT OR ISC".');
  }
  const text = licenseText(declaration);
  if (!text) return finding("manifest.license-missing", "Declare a license.");

  if (REFERENCE.test(text)) {
    const name = namedLicenseFile(pkg);
    if (name !== null && paths.includes(name) && readText(name).trim()) return [];
  } else if (/^unlicen[cs]ed$/i.test(text)) {
    if (paths.some((path) => /^(?:license(?:\.md|\.txt)?|copying)$/i.test(path) && readText(path).trim())) return [];
  } else {
    return [];
  }
  return finding("manifest.license-file-missing", "Include a non-blank license file at the top level.");
}
