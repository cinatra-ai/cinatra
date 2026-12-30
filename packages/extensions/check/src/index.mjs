// The shared extension rules over one package, given as a list of files.

import { builtInRules } from "./constants.mjs";
import { fileNameCaseFindings } from "./file-name-case.mjs";
import { licenseDeclarationFindings } from "./license-declaration.mjs";
import { licenseTextFindings } from "./license-text.mjs";
import { fileListFindings } from "./list-limits.mjs";
import { manifestValueFindings } from "./manifest-values.mjs";
import { finishedPackageFindings } from "./finished-package.mjs";
import { packageTree } from "./package-files.mjs";
import {
  SETUP_PAGE_FILES,
  SHARING_PANELS_SPECIFIERS,
  ScannerError,
  agentFlowFindings,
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
  sdkCopyFindings,
  sharingPanelsImportFindings,
  uiImportFindings,
} from "./conformance-rules.mjs";

export { builtInRules } from "./constants.mjs";
export { FILE_LIST_LIMITS, fileListFindings, isPlainPath } from "./list-limits.mjs";
export { fileNameCaseFindings } from "./file-name-case.mjs";
export { licenseDeclarationFindings };
export { manifestValueFindings } from "./manifest-values.mjs";
export { finishedPackageFindings } from "./finished-package.mjs";
export { packageTree } from "./package-files.mjs";
export * from "./conformance-rules.mjs";

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const outside = (name) => (rel) => !rel.split("/").includes(name);

/**
 * Check exactly the files that ship in the package, and only those files.
 * Each entry is `{ path, bytes }` with a path relative to the package folder.
 * The bytes of every entry are read once, at the start, and only that copy is
 * judged; a list whose bytes cannot be read is thrown to the caller.
 *
 * - `expectedKind`: the kind the caller accepted the package as.
 * - `rules`: the values the rules compare with; the written ones by
 *   default. `protectedConnectorSlugs`, the connectors whose scope the SDK
 *   fixes, is not written in: a caller that has the SDK adds it.
 * - `finished`: the files are the finished package, as it is submitted, and not
 *   the files of a repository; only then the rules of ./finished-package.mjs run.
 *
 * A list beyond the limits of a package is reported (`files.*`). One with a
 * path that is no plain path is answered with those findings alone, and no
 * other rule runs.
 *
 * A list whose package.json is spelled with other capitals is answered with
 * that finding alone (and those about the list).
 *
 * Both of these answers carry `endedEarly: true`: no rule about the package ran.
 *
 * A list the rules cannot read (no package.json, a code file that does not
 * parse) is a thrown ScannerError, never an empty result.
 */
export function checkExtensionFiles(files, { expectedKind, rules = builtInRules(), finished = false } = {}) {
  // Only this copy reaches a rule, so no rule meets a value that fails when it is read.
  // The inner `Buffer.from` of an ArrayBuffer shares its memory; the outer one copies.
  const data = files.map((file) => ({ path: file.path, bytes: Buffer.from(Buffer.from(file.bytes)) }));
  const listed = fileListFindings(data.map(({ path, bytes }) => ({ path, size: bytes.length })));
  if (listed.some((finding) => finding.rule === "files.unsafe-path")) return { findings: listed, endedEarly: true };
  const tree = packageTree(data);
  if (!tree.isFile("package.json")) {
    const misnamed = fileNameCaseFindings({}, tree.paths).filter((finding) => finding.item === "package.json");
    if (misnamed.length > 0) return { findings: [...listed, ...misnamed], endedEarly: true };
    throw new ScannerError("the file list holds no package.json");
  }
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
      ...listed,
      ...fileNameCaseFindings(pkg, tree.paths, { readme: true, license: true, readText }),
      ...checkKindRoles(pkg, [...tree.paths, ...setupFolders].sort()),
      ...checkManifest(tree, hasManifest ? pkg : written, rules),
      ...licenseDeclarationFindings(pkg, tree.paths, readText),
      ...licenseTextFindings(pkg, tree.paths, readText),
      ...checkAgentKindRoles(pkg),
      ...(pkg.cinatra && typeof pkg.cinatra === "object" ? extensionKindFindings(pkg) : []),
      ...readmeFindings(pkg, readText),
      ...uiImportFindings(pkg, regular, readText),
      ...connectorWorkFindings(pkg, regular, readText),
      ...checkManifestShape(pkg, regular, rules),
      ...manifestValueFindings(hasManifest ? pkg : written, readText, rules, tree.paths),
      ...hostPeerValueImportFindings(pkg, regular, readText),
      ...sdkCopyFindings(pkg, tree.paths),
      ...sharingPanelsImportFindings(pkg, regular, readText, SHARING_PANELS_SPECIFIERS),
      ...checkMoreRoleRules(pkg, regular, readText),
      ...programFileInAgentFindings(pkg, tree.paths.map((rel) => ({ rel, link: false }))),
      ...agentFlowFindings(pkg, regular, readText, rules),
      ...(finished ? finishedPackageFindings(pkg, tree.paths) : []),
    ],
  };
}
