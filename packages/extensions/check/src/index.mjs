// The shared extension rules over one package, given as a list of files.

import { connectorArtifactBorder } from "./connector-border.mjs";
import { builtInRules } from "./constants.mjs";
import { fileNameCaseFindings } from "./file-name-case.mjs";
import { LICENSE_DECLARATION_RULES, licenseDeclarationFindings } from "./license-declaration.mjs";
import { LICENSE_TEXT_RULES, licenseTextFindings } from "./license-text.mjs";
import { FILE_LIST_RULES, fileListFindings } from "./list-limits.mjs";
import { manifestValueFindings } from "./manifest-values.mjs";
import { finishedPackageFindings } from "./finished-package.mjs";
import { packageTree } from "./package-files.mjs";
import { contextPortFindings, fsAndEnvFindings, importFindings } from "./source-rules.mjs";
import {
  AGENT_FLOW_RULES,
  COMPILE_RULES,
  INPUT_STEP_RULES,
  AGENT_MANIFEST_RULES,
  CONNECTOR_SOURCE_RULES,
  CONNECTOR_WORK_RULES,
  FINISHED_PACKAGE_RULES,
  FLOW_STEP_RULES,
  LLM_NEED_RULES,
  MANIFEST_SHAPE_RULES,
  MANIFEST_VALUE_RULES,
  PUBLISHED_FILE_RULES,
  PUBLISHED_TEXT_RULES,
  README_RULES,
  SETUP_PAGE_FILES,
  SHARING_PANELS_SPECIFIERS,
  SOURCE_EXTENSIONS,
  SOURCE_RULES,
  ScannerError,
  agentFlowFindings,
  checkAgentKindRoles,
  checkHygiene,
  checkKindRoles,
  checkManifest,
  checkManifestShape,
  checkMoreRoleRules,
  checkPacklist,
  connectorWorkFindings,
  declaredServerEntry,
  extensionKindFindings,
  flowStepFindings,
  hostPeerValueImportFindings,
  isOwnFile,
  programFileInAgentFindings,
  publishedPaths,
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
  // More than one code of a flow finding can have the same rule.
  agentFlow: Object.freeze([...new Set(Object.values(AGENT_FLOW_RULES)), ...Object.values(INPUT_STEP_RULES), ...Object.values(LLM_NEED_RULES), ...Object.values(COMPILE_RULES)]),
  finished: Object.freeze(Object.values(FINISHED_PACKAGE_RULES)),
  source: Object.freeze(Object.values(SOURCE_RULES)),
  connectorSource: Object.freeze(Object.values(CONNECTOR_SOURCE_RULES)),
  publishedFiles: Object.freeze(Object.values(PUBLISHED_FILE_RULES)),
  publishedText: Object.freeze(Object.values(PUBLISHED_TEXT_RULES)),
  flowSteps: Object.freeze(Object.values(FLOW_STEP_RULES)),
  // No rule of its own: the rule about capitals reads the names in the imports below the server entry only with it.
  importedNames: Object.freeze(["manifest.file-name-case:imported-names"]),
});

/**
 * The rules that refuse only in the check of a repository and at a submission (cinatra#7019). An installation
 * does not run them, and the answer of an import of an agent file gives them as warnings, since it refuses
 * nothing by them.
 */
export const RULES_THAT_REFUSE_ONLY_BEFORE_AN_INSTALLATION = Object.freeze([
  ...RULES_BY_PART.agentFlow,
  "manifest.kind-retired",
  "manifest.dependency-kind-retired",
  "manifest.agent-llm-requirements-malformed",
]);

/**
 * The rules that a submission does not report, each group with its reason. This is the one list of
 * them: `checkExtensionFiles` reports what every other rule finds.
 */
export const RULES_LEFT_OUT_AT_A_SUBMISSION = Object.freeze([
  { rules: RULES_BY_PART.source, reason: "They read the source an author writes. A submitted package holds the built start file, with the code of the libraries in it." },
  { rules: RULES_BY_PART.connectorSource, reason: "They read the source an author writes, and the recorded uses of the known connectors are not at hand." },
  { rules: RULES_BY_PART.publishedFiles, reason: "They judge what npm would publish from a repository. A submitted package is packed already, and can bring the libraries that it needs." },
  { rules: RULES_BY_PART.publishedText, reason: "No submission has reported this so far, and this list adds no finding (cinatra#7013)." },
  { rules: RULES_BY_PART.flowSteps, reason: "The recorded exceptions of the known agents are not at hand." },
]);
const NOT_AT_A_SUBMISSION = new Set(RULES_LEFT_OUT_AT_A_SUBMISSION.flatMap(({ rules }) => rules));

/** A JSON object: what the check takes for a readable package.json. */
export const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isSourceFile = (rel) => SOURCE_EXTENSIONS.some((ending) => rel.endsWith(ending));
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
 * - `listed`: the findings about the limits of the list, when the caller has them already.
 * - `manifest`: the manifest for the rules that report a missing `cinatra` block.
 * - `stepReading`: which file is a flow, and how its steps are walked
 *   (`checkMoreRoleRules`).
 * - `stripComments`: takes the comments out of a source text. The parts `source` and
 *   `connectorSource` need it.
 * - `allowed`: the files that may read the file system and process.env (`fsAndEnvFindings`).
 * - `floors`, `onFloors`: the recorded uses of connectors (`connectorArtifactBorder`), and who is
 *   given what stands on them and which of them match nothing.
 * - `recordedSteps`: the recorded exceptions of the steps of flows (`flowStepFindings`).
 * - `packlist`: npm's list of the published files, `{ files, error }`, where the caller has asked npm.
 * - `repository`: the tree is a whole repository or an archive, and npm is not asked: what the package
 *   publishes is read from its manifest (`publishedPaths`). Else every file of the tree is published.
 * - `files`: paths, where a rule reads others than those of the tree:
 *   - `regular`: every rule that no other list here names;
 *   - `names`: the rule about capitals, and `publishedNames` those of them that are published;
 *   - `setupPages`: the rule about the files of a setup page;
 *   - `code`: the rules about imports, steps and roles, and `uiImports` the one about UI packages;
 *   - `published`: what npm publishes, where the caller has asked npm;
 *   - `shipped`: the rule about program files of an agent, each a path or `{ rel, link }`, or a
 *     function that gives them; it is asked when the rule runs;
 *   - `isOwn`: whether the rule about ports follows an export of the start file to this file.
 *
 * Which of the three lists a rule reads:
 *
 * | list | rules | why |
 * | --- | --- | --- |
 * | published: what npm publishes | `source`, `connectorSource` | they judge the code that leaves the repository |
 * | | `publishedFiles`, `publishedText` | they judge what npm makes public |
 * | installed: what an installation has before it; in the gate what npm publishes, else every file given | `manifestValues` | the application reads skills and migrations from the installed folder |
 * | | `sdkCopy` | a copy does harm where it is installed, in a `node_modules` folder too |
 * | | `connectorWork`, `agentFlow` | the application runs or reads these files where they are installed; the gate adds `src/` and the start file, from which a build makes what is published |
 * | every file given, for most of them without `node_modules` | `files.*`, names, setup page, `license`, `finished` | they judge the files as they are given |
 * | | manifest, manifest shape, `readme`, `hostPeerImport`, ports | they look for a file that the manifest or another file names |
 * | | UI packages, sharing panels, roles, `flowSteps` | the gate refuses these in a file that is not published too; the model rule among the roles reads `src/` and what is published |
 *
 * A file that a rule cannot read is thrown to the caller, never passed.
 *
 * @param {any} tree
 * @param {any} pkg
 * @param {{ rules?: any, unusedRules?: ReadonlySet<string>, finished?: boolean, manifest?: any, listed?: any[], stepReading?: any, stripComments?: (text: string) => string, allowed?: { fs: ReadonlySet<string>, env: ReadonlySet<string> }, floors?: any, onFloors?: (border: { floored: any[], stale: any[] }) => void, recordedSteps?: any, packlist?: { files: string[] | null, error?: any }, repository?: boolean, files?: { regular?: string[], names?: string[], publishedNames?: string[], setupPages?: string[], code?: string[], uiImports?: string[], published?: string[], shipped?: any, isOwn?: (rel: string) => boolean } }} [options]
 */
export function packageFindings(tree, pkg, options = {}) {
  const { rules = builtInRules(), unusedRules = new Set(), finished = false, manifest = pkg, listed, stepReading, stripComments } = options;
  const { allowed = { fs: new Set(), env: new Set() }, floors = { roads: {}, objectWrites: {} }, onFloors, recordedSteps = null, files = {} } = options;
  const all = tree.paths.filter(outside(".git"));
  const { regular = all.filter(outside("node_modules")) } = files;
  const { repository = false } = options;
  const { code = regular, published = repository ? publishedPaths(pkg, tree.paths) : tree.paths, shipped = tree.paths, isOwn } = files;
  const { packlist = { files: published.filter(isOwnFile), error: null } } = options;
  // What an installation has before it: npm's list in a repository, else every file given.
  const installed = files.published ?? tree.paths;
  const isInstalled = new Set(installed);
  const readText = (rel) => tree.readText(rel);
  // cinatra#8725: with npm's list the model rule takes it and the start file for what is published, not the names in `files`.
  const modelShips = files.published ? (rel) => isInstalled.has(rel) || rel === declaredServerEntry(pkg)?.rel : undefined;
  // `<path>/` for each exact setup page path that is a folder.
  const setupFolders = () => SETUP_PAGE_FILES.filter((p) => all.some((rel) => rel.startsWith(`${p}/`))).map((p) => `${p}/`);
  const used = (part) => RULES_BY_PART[part].some((rule) => !unusedRules.has(rule));
  const ifUsed = (part, run) => (used(part) ? run() : []);
  if ((used("source") || used("connectorSource")) && !stripComments) throw new TypeError("The rules over the source text need `stripComments`.");
  // Several rules read the same source file, so each text is stripped once.
  const stripped = new Map();
  const codeOf = (text) => {
    if (!stripped.has(text)) stripped.set(text, stripComments(text));
    return stripped.get(text);
  };
  const readCode = (rel) => codeOf(readText(rel));
  // Where npm gives no list, `published` stands in.
  const source = (packlist.files ?? published).filter(isSourceFile);
  // The start file can export the files of a library: they are followed only where the caller does not leave them out.
  const followed = isOwn ? { isFile: (rel) => isOwn(rel) && tree.isFile(rel) } : tree;

  const limited = FILE_LIST_RULES.some((rule) => !unusedRules.has(rule));
  const limits = listed ?? (limited ? fileListFindings(tree.paths.map((path) => ({ path, size: tree.size(path) }))) : []);

  return [
    ...limits,
    ...fileNameCaseFindings(pkg, files.names ?? tree.paths, { published: files.publishedNames, readme: used("readme"), license: used("license"), readText: used("importedNames") ? readText : null }),
    ...checkKindRoles(pkg, files.setupPages ?? [...tree.paths, ...setupFolders()].sort()),
    ...checkManifest(tree, manifest, rules, { unusedRules }),
    ...checkManifestShape(pkg, regular, rules),
    ...(pkg.cinatra && typeof pkg.cinatra === "object" ? extensionKindFindings(pkg) : []),
    ...ifUsed("license", () => [...licenseDeclarationFindings(pkg, tree.paths, (rel) => tree.readBytes(rel)), ...licenseTextFindings(pkg, tree.paths, readText)]),
    ...checkAgentKindRoles(pkg),
    ...ifUsed("readme", () => readmeFindings(pkg, readText)),
    ...uiImportFindings(pkg, files.uiImports ?? code, readText),
    ...ifUsed("connectorWork", () => connectorWorkFindings(pkg, regular.filter((rel) => rel.startsWith("src/") || isInstalled.has(rel) || rel === declaredServerEntry(pkg)?.rel), readText)),
    ...ifUsed("manifestValues", () => manifestValueFindings(manifest, readText, rules, installed)),
    ...ifUsed("hostPeerImport", () => hostPeerValueImportFindings(pkg, regular, readText)),
    ...ifUsed("sdkCopy", () => sdkCopyFindings(pkg, installed, tree.paths)),
    ...sharingPanelsImportFindings(pkg, code, readText, SHARING_PANELS_SPECIFIERS),
    ...checkMoreRoleRules(pkg, code, readText, stepReading, PINNED_MODEL_FACTS, modelShips),
    ...programFileInAgentFindings(pkg, (typeof shipped === "function" ? shipped() : shipped).map((entry) => (typeof entry === "string" ? { rel: entry, link: false } : entry))),
    ...ifUsed("agentFlow", () => agentFlowFindings(pkg, regular.filter((rel) => isInstalled.has(rel)), readText, rules)),
    ...ifUsed("source", () => [...importFindings(pkg, source, readCode, rules), ...contextPortFindings(followed, pkg, readCode, rules), ...fsAndEnvFindings(pkg, source, readCode, allowed)]),
    ...ifUsed("publishedFiles", () => checkPacklist(pkg, packlist, () => finished || tree.exists(".npmignore"))),
    ...ifUsed("publishedText", () => publishedTextFindings(tree, packlist.files ?? [])),
    ...ifUsed("flowSteps", () => flowStepFindings(pkg, code, readText, recordedSteps)),
    ...ifUsed("connectorSource", () => {
      const border = connectorArtifactBorder(pkg, source, readText, codeOf, rules, floors);
      onFloors?.(border);
      return border.findings;
    }),
    ...(finished ? ifUsed("finished", () => finishedPackageFindings(pkg, tree.paths)) : []),
  ].filter((finding) => !unusedRules.has(finding.rule));
}

/** The private names and internal hosts in the text of these files. A file with a zero byte is no text. */
function publishedTextFindings(tree, paths) {
  // One after the other, so only one of them is in the memory.
  return paths.flatMap((rel) => {
    const bytes = Buffer.from(tree.readBytes(rel));
    return bytes.includes(0) ? [] : checkHygiene(() => bytes.toString("utf8"), [rel]);
  });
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

  return { findings: packageFindings(tree, pkg, { rules, finished, listed, manifest: hasManifest ? pkg : written, unusedRules: NOT_AT_A_SUBMISSION }) };
}
