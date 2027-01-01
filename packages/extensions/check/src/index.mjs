// The shared extension rules over one package, given as a list of files.

import { builtInRules } from "./constants.mjs";
import { fileNameCaseFindings } from "./file-name-case.mjs";
import { LICENSE_DECLARATION_RULES, licenseDeclarationFindings } from "./license-declaration.mjs";
import { LICENSE_TEXT_RULES, licenseTextFindings } from "./license-text.mjs";
import { fileListFindings } from "./list-limits.mjs";
import { manifestValueFindings } from "./manifest-values.mjs";
import { finishedPackageFindings } from "./finished-package.mjs";
import { packageTree } from "./package-files.mjs";
import {
  AGENT_FLOW_RULES,
  COMPILE_RULES,
  INPUT_STEP_RULES,
  AGENT_MANIFEST_RULES,
  CONNECTOR_WORK_RULES,
  FINISHED_PACKAGE_RULES,
  LLM_NEED_RULES,
  MANIFEST_SHAPE_RULES,
  MANIFEST_VALUE_RULES,
  README_RULES,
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
import { PINNED_MODEL_FACTS } from "./model-provider-facts.mjs";

export { builtInRules } from "./constants.mjs";
export { FILE_LIST_LIMITS, FILE_LIST_RULES, fileListFindings, isPlainPath } from "./list-limits.mjs";
export { fileNameCaseFindings } from "./file-name-case.mjs";
export { licenseDeclarationFindings };
export { manifestValueFindings } from "./manifest-values.mjs";
export { finishedPackageFindings } from "./finished-package.mjs";
export { packageTree } from "./package-files.mjs";
export * from "./conformance-rules.mjs";

/** The rules of the parts that a caller can leave out as a whole (`unusedRules`). */
export const RULES_BY_PART = Object.freeze({
  license: Object.freeze([...LICENSE_DECLARATION_RULES, ...LICENSE_TEXT_RULES]),
  readme: Object.freeze(Object.values(README_RULES)),
  connectorWork: Object.freeze(Object.values(CONNECTOR_WORK_RULES)),
  manifestValues: Object.freeze([...Object.values(MANIFEST_VALUE_RULES), ...Object.values(AGENT_MANIFEST_RULES)]),
  hostPeerImport: Object.freeze([MANIFEST_SHAPE_RULES.hostPeerValueImport]),
  sdkCopy: Object.freeze([MANIFEST_SHAPE_RULES.sdkCopy]),
  agentFlow: Object.freeze([...Object.values(AGENT_FLOW_RULES), ...Object.values(INPUT_STEP_RULES), ...Object.values(LLM_NEED_RULES), ...Object.values(COMPILE_RULES)]),
  finished: Object.freeze(Object.values(FINISHED_PACKAGE_RULES)),
});

/** A JSON object: what the check takes for a readable package.json. */
export const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const outside = (name) => (rel) => !rel.split("/").includes(name);

/**
 * The one entry of the rules: every rule about one package, in one order.
 * `tree` holds its files (`packageTree`), `pkg` is its manifest, read as the
 * caller treats the package. Whether a finding refuses is the caller's setting.
 *
 * - `unusedRules`: rule ids whose findings the caller does not want. Each part
 *   of RULES_BY_PART that has no other rule is not run, so it cannot fail either.
 * - `rules`: the values the rules compare with.
 * - `finished`: see `checkExtensionFiles`.
 * - `importedNames`: whether the rule about capitals (`fileNameCaseFindings`) also reads the
 *   names in the imports below the server entry.
 * - `listed`: the findings about the limits of the list, when the caller has them already.
 * - `onFileList`: is given the findings about the limits before any other rule runs, so a file
 *   that a later rule cannot read does not lose them.
 * - `manifest`: the manifest for the rules that report a missing `cinatra` block.
 * - `code`: the paths that the rules about imports, steps and roles read.
 * - `shipped`: the paths that the rule about program files of an agent judges, or a
 *   function that gives them; it is asked when the rule runs, so after `onFileList`.
 * - `stepReading`: which file is a flow, and how its steps are walked
 *   (`checkMoreRoleRules`).
 *
 * A file that a rule cannot read is thrown to the caller, never passed.
 *
 * @param {ReturnType<typeof packageTree>} tree
 * @param {any} pkg
 * @param {{ rules?: any, unusedRules?: ReadonlySet<string>, finished?: boolean, manifest?: any, importedNames?: boolean, listed?: any[], onFileList?: (findings: any[]) => void, code?: string[], shipped?: string[] | (() => string[]), stepReading?: any }} [options]
 */
export function packageFindings(tree, pkg, { rules = builtInRules(), unusedRules = new Set(), finished = false, manifest = pkg, importedNames = true, listed, onFileList, code, shipped = tree.paths, stepReading } = {}) {
  const all = tree.paths.filter(outside(".git"));
  const regular = all.filter(outside("node_modules"));
  const read = code ?? regular;
  const readText = (rel) => tree.readText(rel);
  // `<path>/` for each exact setup page path that is a folder.
  const setupFolders = SETUP_PAGE_FILES.filter((p) => all.some((rel) => rel.startsWith(`${p}/`))).map((p) => `${p}/`);
  const used = (part) => RULES_BY_PART[part].some((rule) => !unusedRules.has(rule));
  const ifUsed = (part, run) => (used(part) ? run() : []);

  const limits = listed ?? fileListFindings(tree.paths.map((path) => ({ path, size: tree.size(path) })));
  onFileList?.(limits);

  return [
    ...limits,
    ...fileNameCaseFindings(pkg, tree.paths, { readme: used("readme"), license: used("license"), readText: importedNames ? readText : null }),
    ...checkKindRoles(pkg, [...tree.paths, ...setupFolders].sort()),
    ...checkManifest(tree, manifest, rules, { unusedRules }),
    ...checkManifestShape(pkg, regular, rules),
    ...(pkg.cinatra && typeof pkg.cinatra === "object" ? extensionKindFindings(pkg) : []),
    ...ifUsed("license", () => [...licenseDeclarationFindings(pkg, tree.paths, readText), ...licenseTextFindings(pkg, tree.paths, readText)]),
    ...checkAgentKindRoles(pkg),
    ...ifUsed("readme", () => readmeFindings(pkg, readText)),
    ...uiImportFindings(pkg, read, readText),
    ...ifUsed("connectorWork", () => connectorWorkFindings(pkg, regular, readText)),
    ...ifUsed("manifestValues", () => manifestValueFindings(manifest, readText, rules, tree.paths)),
    ...ifUsed("hostPeerImport", () => hostPeerValueImportFindings(pkg, regular, readText)),
    ...ifUsed("sdkCopy", () => sdkCopyFindings(pkg, tree.paths)),
    ...sharingPanelsImportFindings(pkg, read, readText, SHARING_PANELS_SPECIFIERS),
    ...checkMoreRoleRules(pkg, read, readText, stepReading, PINNED_MODEL_FACTS),
    ...programFileInAgentFindings(pkg, (typeof shipped === "function" ? shipped() : shipped).map((rel) => ({ rel, link: false }))),
    ...ifUsed("agentFlow", () => agentFlowFindings(pkg, regular, readText, rules)),
    ...(finished ? ifUsed("finished", () => finishedPackageFindings(pkg, tree.paths)) : []),
  ].filter((finding) => !unusedRules.has(finding.rule));
}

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

  return { findings: packageFindings(tree, pkg, { rules, finished, listed, manifest: hasManifest ? pkg : written }) };
}
