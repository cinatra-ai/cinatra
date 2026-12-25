// The shared extension rules over one package, given as a list of files.

import { builtInRules } from "./constants.mjs";
import { licenseDeclarationFindings } from "./license-declaration.mjs";
import { packageTree } from "./package-files.mjs";
import {
  AGENT_HOST_READ_DIRS,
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
export { licenseDeclarationFindings, readLicenseMarker } from "./license-declaration.mjs";
export { packageTree } from "./package-files.mjs";
export * from "./conformance-rules.mjs";

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const outside = (name) => (rel) => !rel.split("/").includes(name);

/**
 * The findings of the shared rules for the package in `files`
 * (`[{ path, bytes }]`, paths relative to the package folder).
 *
 * - `publishedPaths`: the files that the published package holds. Without it,
 *   every file of the list ships.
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
export function checkExtensionFiles(files, { publishedPaths, expectedKind, llmProviders, rules = builtInRules() } = {}) {
  const used = llmProviders === undefined ? rules : { ...rules, llmProviders: new Set(llmProviders) };
  const tree = packageTree(files, { publishedPaths });
  if (!tree.isFile("package.json")) throw new ScannerError("the file list holds no package.json");
  let pkg;
  try {
    pkg = JSON.parse(tree.readText("package.json"));
  } catch (err) {
    throw new ScannerError(`package.json does not parse (${err.message})`);
  }
  if (expectedKind !== undefined) pkg = { ...pkg, cinatra: { ...(isObject(pkg?.cinatra) ? pkg.cinatra : {}), kind: expectedKind } };

  const all = tree.paths.filter(outside(".git"));
  const regular = all.filter(outside("node_modules"));
  const published = tree.packedFiles().files.filter((rel) => tree.isFile(rel));
  const readText = (rel) => tree.readText(rel);
  // `<path>/` for each exact setup page path that is a folder.
  const setupFolders = SETUP_PAGE_FILES.filter((p) => all.some((rel) => rel.startsWith(`${p}/`))).map((p) => `${p}/`);
  // What an agent ships, for the program file rule: the published files and
  // every file under the folders the product reads from an agent.
  const shipped = new Set(published);
  for (const rel of all) {
    if (AGENT_HOST_READ_DIRS.some((dir) => rel === dir || rel.startsWith(`${dir}/`))) shipped.add(rel);
  }

  return {
    findings: [
      ...checkKindRoles(pkg, [...new Set([...regular, ...published, ...setupFolders])].sort()),
      ...checkManifest(tree, pkg, used),
      ...licenseDeclarationFindings(pkg, published, (path) => tree.readBytes(path)),
      ...checkAgentKindRoles(pkg),
      ...(isObject(pkg?.cinatra) ? extensionKindFindings(pkg) : []),
      ...readmeFindings(pkg, readText),
      ...uiImportFindings(pkg, regular, readText),
      // The server entry must be a file that ships.
      ...checkManifestShape(pkg, regular.filter((rel) => tree.publishes(rel)), used),
      ...hostPeerValueImportFindings(pkg, regular, readText),
      ...sharingPanelsImportFindings(pkg, regular, readText, SHARING_PANELS_SPECIFIERS),
      ...checkMoreRoleRules(pkg, regular, readText),
      ...programFileInAgentFindings(pkg, [...shipped].sort().map((rel) => ({ rel, link: false }))),
    ],
  };
}
