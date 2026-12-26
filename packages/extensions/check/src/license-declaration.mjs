// Check for a named license and any required file. We do not judge whether
// the expression is valid or inspect the file beyond checking for non-blank text.

function licenseText(entry) {
  const text = typeof entry === "string" ? entry : entry?.type;
  return typeof text === "string" ? text.trim() : "";
}

export function licenseDeclarationFindings(pkg, paths, readText) {
  const declaration = pkg.license ?? pkg.licenses;
  const finding = (rule, detail) => [{ rule, file: "package.json", detail }];
  if (Array.isArray(declaration) && declaration.some(licenseText)) {
    return finding("manifest.license-list", 'Write the license as one text, for example "MIT OR ISC".');
  }
  const text = licenseText(declaration);
  if (!text) return finding("manifest.license-missing", "Declare a license.");

  const reference = /^see\s+licen[cs]e\s+in(?:\s+|$)/i.exec(text);
  if (reference) {
    const name = text.slice(reference[0].length).replace(/^\.\//, "");
    if (name && !name.includes("/") && !/^(?:\.env|(?:package|manifest|agent)\.json$)/i.test(name)
      && paths.includes(name) && readText(name).trim()) return [];
  } else if (/^unlicen[cs]ed$/i.test(text)) {
    if (paths.some((path) => /^(?:license(?:\.md|\.txt)?|copying)$/i.test(path) && readText(path).trim())) return [];
  } else {
    return [];
  }
  return finding("manifest.license-file-missing", "Include a non-blank license file at the top level.");
}
