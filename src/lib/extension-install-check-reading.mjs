// The two readings of a package at an installation (cinatra#7013), over the files of its store
// folder: first the rules that refuse, then, for a package that they do not refuse, every rule of
// the check. They run in a thread of their own (extension-install-check-worker.mjs) with a time limit.
// What the application knows and the thread does not load comes in as values.

import { lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { forEachNestedObject } from "../../packages/extensions/check/src/agent-flow.mjs";
import {
  agentFilesShippedFromTree,
  connectorConnectionProblems,
  isAgentManifest,
  isAgentPack,
  scopeOf,
  loadTypeScriptParser,
  MORE_ROLE_RULES,
  packageFindings,
  packageTree,
  ScannerError,
  SOURCE_EXTENSIONS,
} from "../../packages/extensions/check/src/index.mjs";
import { formatFindings } from "../../packages/extensions/check/src/result.mjs";
import { stripComments } from "../../scripts/audit/lib/strip-comments.mjs";

// The second reading parses what the refusing one only searches, so very large files could use up
// the time and the memory. It opens files of at most this size together.
// Measured: 4 s for 4.4 MB of dense code; the largest of the 120 pinned packages has 1.6 MB.
const MOST_BYTES_OPENED = 4 * 1024 * 1024;

/** The endings of the files in which the rules about published text look, beside each package.json. */
const TEXT_ENDINGS = [...SOURCE_EXTENSIONS, ".md"];

/**
 * Reads the package. `tell` gets each limit of the file list as `{ limit, name, version }`, and then,
 * before the second reading begins, `{ refusals, files, signInMethods }` or `{ failure }`. The answer is null where the
 * second reading does not run, else its findings, formatted, or `{ failedAt }` with the file and the
 * line of the failure where it says them.
 */
export function readInstalledPackage(data, tell) {
  let store;
  try {
    store = readStorePackage(data.storeDir, data.expectedKind);
    const refusals = store === null ? [] : refusalsOf(store, data, tell);
    tell({ refusals, files: store?.files ?? ["package.json"], signInMethods: signInMethodsOf(store) });
    if (refusals.length > 0 || !data.warnings) return null;
  } catch (thrown) {
    tell({ failure: failureOf(thrown) });
    return null;
  }
  return store === null ? { failedAt: { file: "package.json" } } : warningsOf(store, data);
}

/** What fails at an entry of the package says its path there. The file system says the path in the store, and JSON says none. */
const failedAt = (rel, failure) => Object.assign(failure, { file: rel });

function at(rel, read) {
  try {
    return read();
  } catch (err) {
    throw failedAt(rel, err);
  }
}

/**
 * The regular files at and below `rel`, added to `out`. Every failure to read an
 * entry ends the check, so the install is refused. One list is filled file by
 * file: a list spread into a call's arguments overflows the stack on a very large
 * folder.
 */
function regularFilesUnder(storeDir, rel, sizes, out = []) {
  const st = at(rel || ".", () => lstatSync(path.join(storeDir, rel)));
  if (st.isFile()) {
    sizes.set(rel, st.size);
    out.push(rel);
    return out;
  }
  if (!st.isDirectory()) return out;
  // Only the names: with the types it can fail at an entry, and the failure would say the folder.
  for (const name of at(rel || ".", () => readdirSync(path.join(storeDir, rel)))) {
    regularFilesUnder(storeDir, rel ? `${rel}/${name}` : name, sizes, out);
  }
  return out;
}

const isPlain = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const textOf = (value) => (typeof value === "string" ? value : undefined);

/**
 * The package materialized at `storeDir`, as the rules read it: its files, and its manifest
 * with the kind the product treats it as. Null without a package.json.
 */
function readStorePackage(storeDir, expectedKind) {
  let raw;
  try {
    raw = readFileSync(path.join(storeDir, "package.json"), "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw failedAt("package.json", err);
  }
  const pkg = at("package.json", () => JSON.parse(raw));
  const block = isPlain(pkg) && isPlain(pkg.cinatra) ? pkg.cinatra : null;
  // The rules read the manifest as the product treats it: with the kind the store accepted.
  const kind = expectedKind ?? textOf(block?.kind);
  // Every file of the package is listed, a `node_modules` folder too (bundled code
  // in an agent is program code). A file is read only when a rule reads it.
  const sizes = new Map();
  const files = regularFilesUnder(storeDir, "", sizes).sort();
  return {
    storeDir,
    judged: kind === undefined ? pkg : { ...pkg, cinatra: { ...(block ?? {}), kind } },
    block,
    kind,
    files,
    sizes,
    judgedAsAgent: isAgentPack(kind, files.map((rel) => ({ rel }))),
    code: files.filter(isOwn),
  };
}

/** Bundled code is no code of the package. */
function isOwn(rel) {
  return !rel.split("/").includes("node_modules");
}

/** The files as the rules read them. A file is opened only when a rule reads it, and `count` is told before. */
function treeOf({ storeDir, files, sizes }, count = () => {}) {
  const open = (rel) => {
    count(rel);
    return at(rel, () => readFileSync(path.join(storeDir, rel)));
  };
  return packageTree(
    files.map((rel) => ({
      path: rel,
      size: sizes.get(rel) ?? 0,
      get bytes() {
        return open(rel);
      },
    })),
  );
}

/** What both readings give the entry of the check as the files of its rules. */
function filesOfTheRules({ judged, files, code, judgedAsAgent }, tree, { wholeTree }) {
  // The shared rules use the application's own copy of the parser.
  loadTypeScriptParser(() => ts);
  return {
    code,
    // It reads and parses files, so it is a function: the limits are told before.
    shipped: () => (wholeTree && judgedAsAgent ? agentFilesShippedFromTree(judged, files, (rel) => tree.readText(rel)) : files),
  };
}

/** The files of the rules that only the second reading runs. */
function filesOfThePublishedRules({ judged, files }, { wholeTree }) {
  // What stands below a folder `node_modules` is no file of the package. A file of that name is one.
  const isOwnFile = (rel) => isOwn(path.posix.dirname(rel));
  const own = files.filter(isOwnFile);
  // A repository and an archive can hold files that npm would not publish: there the names in `files` say what ships.
  const packed = wholeTree ? own.filter(scopeOf(judged.files)) : own;
  // Not every file: a picture or a file of data would count for the limit of this reading.
  const isSearched = (rel) => path.posix.basename(rel) === "package.json" || TEXT_ENDINGS.some((ending) => rel.endsWith(ending));
  return { packed, searched: packed.filter(isSearched), isOwn: isOwnFile };
}

/** The findings that refuse the package. */
function refusalsOf(store, data, tell) {
  const { judged } = store;
  const { definitionFile, passthroughUrl, warnsOnly } = data;
  const tree = treeOf(store);
  const found = packageFindings(tree, judged, {
    files: filesOfTheRules(store, tree, data),
    rules: data.refusingRules,
    // The step rule reads the one flow the compiler reads, and its calls only, and only for an agent:
    // nothing compiles a definition of another kind. A call is an API step, among the components the
    // compiler walks, whose URL is the one form of the passthrough. A request to another address and a
    // payload are no call. The compiler refuses every other written form of that URL.
    stepReading: {
      isFlowFile: (rel) => isAgentManifest(judged) && rel === definitionFile,
      walkFlow: (flow, visit) =>
        forEachNestedObject(flow, (step) => {
          if (step.component_type === "ApiNode" && step.url === passthroughUrl) visit(step);
        }),
    },
    unusedRules: data.notRunAtInstall,
    onFileList: (limits) => limits.forEach(({ rule }) => tell({ limit: rule, name: textOf(judged?.name), version: textOf(judged?.version) })),
  });
  // One fault, one finding: where the manifest rules already report a
  // definition that does not parse, the step rule does not report it again.
  const definitionReported = found.some((f) => f.rule === "manifest.agent-oas-invalid-json");
  return found
    .filter((f) => f.severity !== "advisory" && !warnsOnly.has(f.rule))
    .filter((f) => !(definitionReported && f.rule === MORE_ROLE_RULES.extensionToolStep && f.file === definitionFile && f.item === "json"))
    .map(({ rule, file, detail, item }) => ({ rule, file, detail, ...(item ? { item } : {}) }));
}

/**
 * The sign-in methods that a connector declares. The application judges them, because only it has the
 * list of those it knows. The shared manifest rule already reports a malformed list, so none is given then.
 */
function signInMethodsOf(store) {
  const signInMethods = store?.kind === "connector" ? store.block?.signInMethods : undefined;
  return Array.isArray(signInMethods) && connectorConnectionProblems({ signInMethods }, undefined).length === 0 ? signInMethods : undefined;
}

/**
 * What every rule finds in a package that is not refused.
 *
 * `count` counts what the rules open: each file once, by its size and before it is read
 * (package.json, which is read already, first). A rule can take a failure for a file it cannot
 * read, so the first file that went beyond the limit decides, whatever the rules made of it.
 */
function warningsOf(store, data) {
  let tooLarge;
  try {
    const opened = new Set();
    let bytesOpened = 0;
    const count = (rel) => {
      if (!opened.has(rel)) bytesOpened += store.sizes.get(rel) ?? 0;
      opened.add(rel);
      if (bytesOpened > MOST_BYTES_OPENED) throw (tooLarge ??= failedAt(rel, new Error("the files of the package are too large for this reading")));
    };
    count("package.json");
    const tree = treeOf(store, count);
    const found = packageFindings(tree, store.judged, {
      files: { ...filesOfTheRules(store, tree, data), ...filesOfThePublishedRules(store, data) },
      rules: data.allRules,
      stripComments,
      finished: !data.wholeTree,
      // Only the refusing reading runs the step rule, with the walk of the compiler. A package that comes to
      // this one has no finding of it, and the walk that the rule has without a compiler finds others.
      stepReading: { isFlowFile: () => false },
    });
    // The entry answers at once. A promise is no answer: it is not waited for, and its failure is taken.
    void Promise.resolve(found).catch(() => {});
    if (tooLarge) throw tooLarge;
    return formatFindings(found);
  } catch (thrown) {
    return { failedAt: placeOf(tooLarge ?? thrown) };
  }
}

/** A failure of the refusing reading, as values: a thread hands on neither the class of an error nor its own fields. */
function failureOf(thrown) {
  try {
    return { ...placeOf(thrown), kind: thrown instanceof ScannerError ? "scanner" : thrown instanceof RangeError ? "range" : "other", message: String(thrown.message), code: textOf(thrown.code) };
  } catch {
    return { kind: "other", message: "the package could not be read" };
  }
}

/** What a failure says of its place. Anything can be thrown, also what cannot be read. */
function placeOf(failure) {
  try {
    const { file, line } = failure;
    return { file: typeof file === "string" ? file : undefined, line: typeof line === "number" ? line : undefined };
  } catch {
    return {};
  }
}
