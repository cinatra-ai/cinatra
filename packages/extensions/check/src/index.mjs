// The shared extension rules over one package, given as a list of files.

import { builtInRules } from "./constants.mjs";
import { fileListFindings } from "./list-limits.mjs";
import { packageTree } from "./package-files.mjs";
import {
  SETUP_PAGE_FILES,
  SHARING_PANELS_SPECIFIERS,
  ScannerError,
  checkAgentKindRoles,
  checkKindRoles,
  checkManifest,
  checkManifestShape,
  checkMoreRoleRules,
  extensionKindFindings,
  hostPeerValueImportFindings,
  programFileInAgentFindings,
  readmeFindings,
  sharingPanelsImportFindings,
  uiImportFindings,
} from "./conformance-rules.mjs";

export { builtInRules } from "./constants.mjs";
export { FILE_LIST_LIMITS, fileListFindings, isPlainPath } from "./list-limits.mjs";
export { packageTree } from "./package-files.mjs";
export * from "./conformance-rules.mjs";

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const outside = (name) => (rel) => !rel.split("/").includes(name);

/**
 * Check exactly the files that ship in the package, and only those files.
 * Each entry is `{ path, bytes }` with a path relative to the package folder.
 * An entry may also give its `size` in bytes. The list limits read `bytes` only
 * when the entry gives no size.
 *
 * - `expectedKind`: the kind the caller accepted the package as.
 * - `llmProviders`: the names of the providers the caller knows. The package
 *   holds no list; without one, a package that declares `cinatra.llmProvider`
 *   gets the finding `manifest.llm-provider-list-not-given`.
 * - `rules`: the other values the rules compare with; the written ones by
 *   default.
 *
 * This function does not throw for a package and never answers a package it
 * could not check with an empty result:
 *
 * - A list with a path that is no plain path is answered with the findings
 *   about the list, and no other rule runs.
 * - Anything that stops the check (no package.json, a manifest that is no
 *   object, a code file that does not parse, a list that cannot be read) is the
 *   finding `check.could-not-run`, after the findings about the list.
 */
export function checkExtensionFiles(files, options) {
  let listed = [];
  try {
    listed = fileListFindings(files.map((file) => ({ path: file.path, size: file.size ?? file.bytes.byteLength })));
    if (listed.some((finding) => finding.rule === "files.unsafe-path")) return { findings: listed };
    return { findings: [...listed, ...ruleFindings(files, options)] };
  } catch (err) {
    const detail = `The check could not read this package, so its other rules give no result: ${err?.message ?? err}`;
    return { findings: [...listed, { rule: "check.could-not-run", file: "package.json", detail }] };
  }
}

/** The findings of the rules over a list whose paths are all plain. Throws where the list cannot be read. */
function ruleFindings(files, { expectedKind, llmProviders, rules = builtInRules() } = {}) {
  const used = llmProviders === undefined ? rules : { ...rules, llmProviders: new Set(llmProviders) };
  const tree = packageTree(files);
  if (!tree.isFile("package.json")) throw new ScannerError("the file list holds no package.json");
  let pkg;
  try {
    pkg = JSON.parse(tree.readText("package.json"));
  } catch (err) {
    throw new ScannerError(`package.json does not parse (${err.message})`);
  }
  if (!isObject(pkg)) throw new ScannerError("package.json is not a JSON object");
  const written = pkg;
  const hasManifest = isObject(written.cinatra);
  if (expectedKind !== undefined) pkg = { ...written, cinatra: { ...(hasManifest ? written.cinatra : {}), kind: expectedKind } };

  const all = tree.paths.filter(outside(".git"));
  const regular = all.filter(outside("node_modules"));
  const readText = (rel) => tree.readText(rel);
  // `<path>/` for each exact setup page path that is a folder.
  const setupFolders = SETUP_PAGE_FILES.filter((p) => all.some((rel) => rel.startsWith(`${p}/`))).map((p) => `${p}/`);

  return [
    ...checkKindRoles(pkg, [...tree.paths, ...setupFolders].sort()),
    ...checkManifest(tree, hasManifest ? pkg : written, used),
    ...checkAgentKindRoles(pkg),
    ...(pkg.cinatra && typeof pkg.cinatra === "object" ? extensionKindFindings(pkg) : []),
    ...readmeFindings(pkg, readText),
    ...uiImportFindings(pkg, regular, readText),
    ...checkManifestShape(pkg, regular, used),
    ...hostPeerValueImportFindings(pkg, regular, readText),
    ...sharingPanelsImportFindings(pkg, regular, readText, SHARING_PANELS_SPECIFIERS),
    ...checkMoreRoleRules(pkg, regular, readText),
    ...programFileInAgentFindings(pkg, tree.paths.map((rel) => ({ rel, link: false }))),
  ];
}
