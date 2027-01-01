// Check for a named license and any required file. We do not judge whether
// the expression is valid or inspect the file beyond checking for non-blank text.
// For an agent the check asks the one decision of the import of an agent file
// (./license-entry.mjs), and opens no file that this decision does not open.

import { decideLicense } from "./license-entry.mjs";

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

const finding = (rule, detail) => [{ rule, file: "package.json", detail }];

/** What package.json alone shows to be wrong, for every kind. */
function declaredFindings(pkg) {
  const declaration = pkg.license ?? pkg.licenses;
  if (Array.isArray(declaration) && declaration.some(licenseText)) {
    return finding("manifest.license-list", 'Write the license as one text, for example "MIT OR ISC".');
  }
  return licenseText(declaration) ? [] : finding("manifest.license-missing", "Declare a license.");
}

/**
 * The findings about the license of `pkg`. `paths` are the files of the package; `readBytes`
 * is the one way a file of it is read, and gives its bytes. A read that fails is thrown on.
 */
export function licenseDeclarationFindings(pkg, paths, readBytes) {
  if (pkg?.cinatra?.kind === "agent") return agentFindings(pkg, paths, readBytes);
  const declared = declaredFindings(pkg);
  if (declared.length > 0) return declared;

  const text = licenseText(pkg.license ?? pkg.licenses);
  const readText = (path) => Buffer.from(readBytes(path)).toString("utf8");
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

/** The findings for an agent: none where the import of an agent file takes the package. */
function agentFindings(pkg, paths, readBytes) {
  const names = paths.filter((path) => !path.includes("/"));
  const verdict = decideLicense({
    manifest: () => pkg,
    names: () => names,
    // The list of a package holds regular files only.
    isFile: (name) => names.includes(name),
    bytes: (name) => Buffer.from(readBytes(name)),
  });
  const declared = declaredFindings(pkg);
  // A package without any license field is asked for one, also where the import takes a header.
  // The decision is taken first all the same: a file it cannot read ends the run, as it ends the import.
  if (pkg.license === undefined && pkg.licenses === undefined) return declared;
  if (verdict.tier !== "reject") return [];
  const refused = (rule) => finding(rule, `The import of an agent file refuses this package. ${verdict.message}`);
  if (verdict.reason === "no-text") return refused("manifest.license-file-missing");
  // What package.json alone shows stands where it says why.
  if (pkg.license === undefined || pkg.license === null || pkg.license === "") {
    // No license header the import takes, and it never reads the old field "licenses".
    return declared.some(({ rule }) => rule === "manifest.license-missing") ? declared : refused("manifest.license-missing");
  }
  return declared.length > 0 ? declared : refused("manifest.license-entry-refused");
}
