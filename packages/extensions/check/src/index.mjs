// The shared extension rules over one package, given as a list of files.

import { builtInRules } from "./constants.mjs";
import { licenseDeclarationFindings } from "./license-declaration.mjs";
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
  connectorWorkFindings,
  extensionKindFindings,
  hostPeerValueImportFindings,
  programFileInAgentFindings,
  readmeFindings,
  sharingPanelsImportFindings,
  uiImportFindings,
} from "./conformance-rules.mjs";

export { builtInRules } from "./constants.mjs";
export { licenseDeclarationFindings };
export { packageTree } from "./package-files.mjs";
export * from "./conformance-rules.mjs";

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const outside = (name) => (rel) => !rel.split("/").includes(name);

/**
 * Check exactly the files that ship in the package, and only those files.
 * Each entry is `{ path, bytes }` with a path relative to the package folder.
 *
 * - `expectedKind`: the kind the caller accepted the package as.
 * - `llmProviders`: the names of the providers the caller knows. The package
 *   holds no list; without one, a package that declares `cinatra.llmProvider`
 *   gets the finding `manifest.llm-provider-list-not-given`.
 * - `rules`: the other values the rules compare with; the written ones by
 *   default.
 *
 * A list the rules cannot read (no package.json, a code file that does not
 * parse) is a thrown ScannerError, never an empty result.
 */
export function checkExtensionFiles(files, { expectedKind, llmProviders, rules = builtInRules() } = {}) {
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

  return {
    findings: [
      ...checkKindRoles(pkg, [...tree.paths, ...setupFolders].sort()),
      ...checkManifest(tree, hasManifest ? pkg : written, used),
      ...licenseDeclarationFindings(pkg, tree.paths, readText),
      ...checkAgentKindRoles(pkg),
      ...(pkg.cinatra && typeof pkg.cinatra === "object" ? extensionKindFindings(pkg) : []),
      ...readmeFindings(pkg, readText),
      ...uiImportFindings(pkg, regular, readText),
      ...connectorWorkFindings(pkg, regular, readText),
      ...checkManifestShape(pkg, regular, used),
      ...hostPeerValueImportFindings(pkg, regular, readText),
      ...sharingPanelsImportFindings(pkg, regular, readText, SHARING_PANELS_SPECIFIERS),
      ...checkMoreRoleRules(pkg, regular, readText),
      ...programFileInAgentFindings(pkg, tree.paths.map((rel) => ({ rel, link: false }))),
    ],
  };
}
