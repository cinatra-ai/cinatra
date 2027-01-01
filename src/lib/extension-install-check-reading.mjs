// The reading of a package at an installation (cinatra#7013), over the files of its store folder,
// with the rules that refuse it. It runs in a thread of its own (extension-install-check-worker.mjs)
// with a time limit. What the application knows and the thread does not load comes in as values.

import { lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { forEachNestedObject } from "../../packages/extensions/check/src/agent-flow.mjs";
import {
  agentFilesShippedFromTree,
  connectorConnectionProblems,
  isAgentManifest,
  isAgentPack,
  loadTypeScriptParser,
  MORE_ROLE_RULES,
  packageFindings,
  packageTree,
  ScannerError,
} from "../../packages/extensions/check/src/index.mjs";

/** Reads the package. The answer is `{ refusals, signInMethods }`, or `{ failure }` where it cannot be read. */
export function readInstalledPackage(data) {
  try {
    const store = readStorePackage(data.storeDir, data.expectedKind);
    return store === null ? { refusals: [] } : { refusals: refusalsOf(store, data), signInMethods: signInMethodsOf(store) };
  } catch (thrown) {
    return { failure: failureOf(thrown) };
  }
}

/**
 * The regular files at and below `rel`, added to `out`. Every failure to read an
 * entry ends the check, so the install is refused. One list is filled file by
 * file: a list spread into a call's arguments overflows the stack on a very large
 * folder.
 */
function regularFilesUnder(storeDir, rel, sizes, out = []) {
  const st = lstatSync(path.join(storeDir, rel));
  if (st.isFile()) {
    sizes.set(rel, st.size);
    out.push(rel);
    return out;
  }
  if (!st.isDirectory()) return out;
  for (const name of readdirSync(path.join(storeDir, rel))) {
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
    throw err;
  }
  const pkg = JSON.parse(raw);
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
    // Bundled code is no code of the package.
    code: files.filter((rel) => !rel.split("/").includes("node_modules")),
  };
}

/** The files as the rules read them. A file is opened only when a rule reads it. */
function treeOf({ storeDir, files, sizes }) {
  return packageTree(
    files.map((rel) => ({
      path: rel,
      size: sizes.get(rel) ?? 0,
      get bytes() {
        return readFileSync(path.join(storeDir, rel));
      },
    })),
  );
}

/** The findings that refuse the package. */
function refusalsOf(store, data) {
  const { judged, files, code, judgedAsAgent } = store;
  const { definitionFile, passthroughUrl } = data;
  const tree = treeOf(store);
  // The shared rules use the application's own copy of the parser.
  loadTypeScriptParser(() => ts);
  const found = packageFindings(tree, judged, {
    code,
    // It reads and parses files, so it is a function: it is asked only when the rule runs.
    shipped: () => (data.wholeTree && judgedAsAgent ? agentFilesShippedFromTree(judged, files, (rel) => tree.readText(rel)) : files),
    rules: data.rules,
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
    // No installation has refused a package for the capitals of a name in an import so far
    // (cinatra#7013). The rule itself refuses for the other names it reads.
    importedNames: false,
  });
  // One fault, one finding: where the manifest rules already report a
  // definition that does not parse, the step rule does not report it again.
  const definitionReported = found.some((f) => f.rule === "manifest.agent-oas-invalid-json");
  return found
    .filter((f) => f.severity !== "advisory")
    .filter((f) => !(definitionReported && f.rule === MORE_ROLE_RULES.extensionToolStep && f.file === definitionFile && f.item === "json"))
    .map(({ rule, file, detail, item }) => ({ rule, file, detail, ...(item ? { item } : {}) }));
}

/**
 * The sign-in methods that a connector declares. The application judges them, because only it has the
 * list of those it knows. The shared manifest rule already reports a malformed list, so none is given then.
 */
function signInMethodsOf(store) {
  const signInMethods = store.kind === "connector" ? store.block?.signInMethods : undefined;
  return Array.isArray(signInMethods) && connectorConnectionProblems({ signInMethods }, undefined).length === 0 ? signInMethods : undefined;
}

/** A failure of the reading, as values: a thread hands on neither the class of an error nor its own fields. */
function failureOf(thrown) {
  try {
    return { kind: thrown instanceof ScannerError ? "scanner" : thrown instanceof RangeError ? "range" : "other", message: String(thrown.message), code: textOf(thrown.code) };
  } catch {
    return { kind: "other", message: "the package could not be read" };
  }
}
